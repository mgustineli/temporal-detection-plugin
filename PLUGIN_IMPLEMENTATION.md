# Video Detection Chart — Plugin Implementation Guide

## Overview

A hybrid Python + JS FiftyOne plugin that renders interactive per-frame temporal charts in the modal view, with **bidirectional sync**. Supports two data models:

1. **Native video datasets** — frame-level data under `frames[]`
2. **Dynamically grouped image datasets** — e.g., NuScenes scenes played back as video via ImaVid (fields are top-level, not under `frames[]`)

Dynamic groups support all three navigation modes: **pagination**, **carousel**, and **video** (ImaVid).

Five chart types render different field types:

| Field type | Chart | Mode |
|---|---|---|
| `FloatField` / `IntField` | SVG line chart with area fill (floats auto-formatted to 2 dp) | `count` |
| `ListField` (e.g., `Detections`) | Count line chart, label timeline heatmap, or instance track heatmap | `count` / `labels` / `tracks` |
| `BooleanField` | Event chart — horizontal track shaded where True | `event` |
| `StringField` | Caption ribbon — colored segment per unique caption span + current-frame text strip + hover tooltip | `caption` |

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│ FiftyOne App (Browser)                                           │
│                                                                  │
│ ┌─────────────────┐   Recoil atoms    ┌────────────────────────┐ │
│ │ Video Player    │ ─(modalLooker)──▶ │ JS Panel               │ │
│ │ / ImaVid        │ ─(imaVidState)──▶ │ (index.umd.js)         │ │
│ │ / Carousel      │ ─(modalSampleId)▶ │                        │ │
│ │                 │                   │ ── useVideoState()     │ │
│ │                 │ ◀── getVideo() ── │ ── SVGChart            │ │
│ │                 │ ◀── drawFrame() ─ │ ── Field selector      │ │
│ │                 │ ◀── modalSelector │ ── Status bar          │ │
│ └─────────────────┘                   └────────────┬───────────┘ │
│                                                    │             │
│                                          useOperatorExecutor()   │
│                                                    │             │
│ ┌──────────────────────────────────────────────────▼───────────┐ │
│ │ Python Operators (__init__.py)                               │ │
│ │ ── GetTemporalFields: discovers plottable fields             │ │
│ │ ── GetFrameValues: per-frame data + sample_ids               │ │
│ │ ── GetDetectionCounts: legacy wrapper                        │ │
│ └──────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────┘
```

## File Structure

```
plugin/
├── __init__.py      # Python operators (+ FrameDataPlot reference panel, disabled)
├── index.umd.js     # JS panel (hand-written UMD, no build step)
├── fiftyone.yml     # Plugin manifest (1 panel, 3 operators)
└── package.json     # Points FiftyOne to index.umd.js
```

## Key Components

### 1. Python Operators (`__init__.py`)

**`GetTemporalFields`** — discovers plottable fields (`FloatField`, `IntField`, `ListField`, `BooleanField`, `StringField`). Returns `dataset_name` for per-dataset localStorage persistence:

```python
# Branches on ctx.view._is_dynamic_groups
if _is_dynamic_groups(ctx):
    schema = ctx.view.get_field_schema(flat=True, ftype=ftypes)
else:
    schema = ctx.view.get_frame_field_schema(flat=True, ftype=ftypes)

# Response includes dataset_name for localStorage key
return {"fields": fields, "dataset_name": ctx.dataset.name}
```

**`GetFrameValues`** — fetches per-frame values for any field:

```python
if _is_dynamic_groups(ctx):
    group = ctx.view.get_dynamic_group(group_key)
    values = group.values(expr)
    frame_numbers = list(range(1, len(values) + 1))
    sample_ids = [str(s) for s in group.values("id")]  # for carousel sync
else:
    view = fov.make_optimized_select_view(ctx.view, [sample_id])
    frame_numbers, values = view.values(["frames[].frame_number", expr])
```

For `ListField` types (like detections), plots `F(expr).length()` (count). For scalar fields (float/int), plots the value directly. Returns `sample_ids` for dynamic groups to enable carousel mode bidirectional sync.

For `BooleanField` and `StringField`, dispatches to `_get_event_data` / `_get_caption_data` which return per-frame values plus pre-computed segments via a shared `_compute_segments(values, frame_numbers, drop_falsy)` helper that collapses adjacent equal values into `[{start, end, value}]` spans. Booleans drop `False`/`None`; captions drop empty/`None`. The JS chart components render directly from these segments rather than the raw values.

### 2. JS Panel — `DetectionCountPlotInteractive` (`index.umd.js`)

Hand-written UMD module (no JSX, no build step). Uses `React.createElement` directly. Accesses FiftyOne internals via window globals:

| Global | Purpose |
|--------|---------|
| `__fos__` | Recoil atoms — `modalSampleId`, `modalLooker`, `isDynamicGroup`, `dynamicGroupsViewMode`, `imaVidLookerState`, `modalSelector` |
| `__foo__` | Operator execution — `useOperatorExecutor()` |
| `__fop__` | Plugin registration — `registerComponent()` |
| `__mui__` | MUI components — `Box`, `Typography`, `CircularProgress` |

#### Component Hierarchy

```
DetectionCountPlotPanel (main component)
├── useVideoState()          — reads frame number + playing state for all modes
├── useOperatorExecutor()    — discovers fields, loads per-frame data
├── Multi-chart state        — charts[], chartStatus{}, dataStoreRef (cache)
├── Sequential load queue    — loadQueueRef, loadingFieldRef, processQueue()
├── "Add chart" toolbar      — <select> showing fields not yet added
├── Scrollable container     — maps charts[] → ChartCard components
│   └── ChartCard            — header (label + ▲/▼/✕) + dispatches to the right chart component
├── SVGChart                 — line + area fill (float/int/count); auto-detects int vs float ticks
├── LabelTimelineChart       — swim-lane heatmap (labels / tracks)
├── EventChart               — boolean field; track shaded where True
├── CaptionRibbon            — string field; ribbon segments + current-text strip + hover tooltip
├── localStorage persistence — saves/restores chart selections per dataset
├── Carousel sync            — sampleId ↔ frame mapping, modalSelector navigation
└── Status Bar               — frame counter, FPS, chart count, play/pause
```

## Bidirectional Sync — How It Works

There are two sync paths, chosen once when the plugin loads (`HAS_CLOCK`), so the
panel's hook order never changes:

- **FiftyOne Enterprise 2.26+ — the clock path** (next section). The App draws the
  sample page without lookers, so every looker-based technique below stops working there.
- **Earlier versions — the looker path** (the rest of this chapter), unchanged.

### FiftyOne 2.26+ — the clock path

**What changed in the App.** From 2.26 the sample page has no lookers. `fos.modalLooker`
is kept only as a deprecated alias that **always returns `null`**, and
`shouldRenderImaVidLooker` always returns `false`; carousel mode is retired and a
dynamic group pages or plays on the same clock as a video. A shared scene clock plays
the sample, and the footer's timeline host carries out seek requests from anywhere on
the page. On 2.26+ the looker path would only ever report `LOOKER_NULL` ("No video
player is registered for this sample yet").

**Detection.** All of these must exist on `window.__fopb__` (`@fiftyone/scene` +
`@fiftyone/timeline`): `requestTimelineSeek`, `useFrameNumber`,
`useDefaultTimelineName`, `getPlayheadStateAtom`, `getTimelineConfigAtom`.

**Video → Chart** — `useClockVideoState()`:

```js
var name = fopb.useDefaultTimelineName();          // the open sample's timeline
var frameNumber = fopb.useFrameNumber();           // -1 until the timeline is up
var playhead = useJotaiAtomValue(fopb.getPlayheadStateAtom(name));   // "playing" | "paused"
var config = useJotaiAtomValue(fopb.getTimelineConfigAtom(name));    // totalFrames, initialized
```

The footer mounts `ClockDefaultTimeline`, which publishes every frame the clock commits
(playing or paused) to the default timeline, and the page publishes that timeline's name
for "operators and panels outside the page". This is the same feed a Python panel's
`FrameLoaderView` reads. The playhead state comes from the same timeline.

**Chart → Video** — `tdpClockSeek()`:

```js
fopb.requestTimelineSeek({ frame: f, scrubbing: true });  // each new frame while dragging
fopb.requestTimelineSeek({ frame: f });                   // on release: settle
```

The request goes over the App's event bus to the footer's timeline host, which moves
the clock exactly as its own ruler does: it pauses (`pauses` defaults to `true`), snaps
to the frame and clamps past the end. Frames are 1-based, matching `frame_number`. The
App's Plot tile and built-in `seek_to_frame` operator use the same request. No frame
rate math happens in the plugin.

**Frame count.** The clock can count one frame more than the frames that carry data (a
clip with 119 frames of labels plays as 120 on the timeline), so every chart spans
`max(data frames, timeline totalFrames)`. Otherwise the playhead would disappear on the
last frame.

**Modes.** The same path serves native video and dynamic groups (timeline or
pagination): both footers mount the timeline host and `ClockDefaultTimeline`. Annotate
mode uses the same footer, so sync works there too, unlike the looker path. Verified on
FiftyOne Enterprise 2.27.1 with native video in Inspect and Annotate; dynamic groups are
not yet tested on 2.26+.

**What it relies on.** `requestTimelineSeek` and `useFrameNumber` are the documented
ways for code outside the timeline to seek and to follow the frame. `getPlayheadStateAtom`,
`getTimelineConfigAtom` and the config's `__internal_IsTimelineInitialized` flag are
exported but undocumented; if they change, the play/pause indicator and the frame count
are what break, not seeking.

**Diagnosis.** `window.__tdpSeekDoctor()` reports `mode: "clock"`, the timeline name and
whether it is initialized; `window.__TDP_LAST_SEEK` holds the last settled seek.

### Mode Detection (looker path)

```js
var isImaVid = useRecoilValue(fos.shouldRenderImaVidLooker(true));
var isDynamicGroup = useRecoilValue(fos.isDynamicGroup);
var dynamicGroupsViewMode = useRecoilValue(fos.dynamicGroupsViewMode(true));
var isCarousel = isDynamicGroup && dynamicGroupsViewMode === "carousel";
```

### Native Video — Bidirectional Sync

> **Corrected 2026-07-29.** An earlier revision of this section claimed the old
> implementation "broke sync on real FOE deployments." **That was the wrong root
> cause** — the same species of error as the three corrected in "Why other
> approaches don't work" below, so it is called out plainly here.
>
> What actually happened: sync was reported broken on a deployment while working
> locally. The deployment's modal was in **Annotate** mode, which renders
> `VideoAnnotationSurface` (Lighter/PIXI) and **creates no looker at all**. Because
> nothing ever clears `fos.modalLooker`, the atom still held a **stale
> `ImaVidLooker` from earlier NuScenes testing** — betrayed by `config.frameRate: 30`,
> the `dynamicGroupsTargetFrameRate ?? 30` default (`state/src/recoil/selectors.ts:182`,
> applied at `useCreateLooker.ts:263`), where the real video sample is `29.667`.
> `updater()` is a generic state merge, so writing `{frameNumber}` onto that ImaVid
> looker (which uses `currentFrameNumber`) mutated state while nothing rendered —
> a silent no-op that looked like a code bug.
>
> The original read/seek code was fine **in Explore mode** and is what this section
> still describes. What changed is that the looker is now **validated before use**
> and failures are **reported**, so this class of problem announces itself instead
> of failing silently.

**Video → Chart** — `subscribeToState` on a **validated** looker:

```js
var verdict = tdpClassifyLooker(modalLooker, openSampleId);
if (!verdict.ok) { /* show notice, frameNumber = -1 */ }
else {
  modalLooker.subscribeToState("frameNumber", …);
  modalLooker.subscribeToState("playing", …);
}
```

The validation is the point. Previously the plugin subscribed to *anything* with a
`subscribeToState` method, so a stale looker drove a phantom playhead.

When sync is unavailable, `frameNumber` is `-1`: every chart already guards on
`currentFrame >= 1`, so the playhead hides rather than lying about frame 1.

> **Considered and reverted:** reading the frame from the playback timeline
> (`__fopb__.useFrameNumber()`, which `SchemaIO/FrameLoaderView.tsx:86-99` uses).
> It works, but it adds a dependency on `config.enableTimeline` being true — the
> frame only reaches that atom via `VideoLooker.postProcess()`
> (`lookers/video.ts:382-387`) — without buying anything, since a live looker has to
> exist for seeking regardless. Direct subscription is fewer moving parts.

**Chart → Video** — `updater({ frameNumber })` and nothing else:

```js
looker.pause();                     // public; stops the rAF loop clobbering the write
looker.updater(function (s) {       // functional: clamp against the looker's own state
  return { frameNumber: n, seeking: false, playing: false };
});
```

**Never write `video.currentTime` yourself.** `VideoElement.renderSelf` is the sole
writer (`looker/src/elements/video.ts:749-752`) and owns a private `this.frameNumber`
cache. An external write (a) uses the wrong epsilon — FiftyOne uses
`getTime = (f - 1 + 0.01) / frameRate` (`elements/util.ts:107`), and the `+0.01`
exists because the inverse is `Math.floor(time*rate + 1)`, so a boundary value can
floor one frame early; (b) double-decodes; and (c) poisons that cache — `renderSelf`
only re-syncs when `this.frameNumber !== frameNumber`, so an external write can leave
the two in agreement and the element never gets pulled back.

Passing a **frame number** removes frame-rate conversion from the plugin entirely.

> **Not a real bug, for the record:** an earlier revision also claimed a frame-rate
> mismatch here (operator `29.667` vs looker `30`). The `30` came from the stale
> ImaVid looker described above, not from a live video looker. Both values trace to
> `metadata.frame_rate`, so there was never a mismatch for a correctly-identified
> sample.

**Every seek is validated first** (`tdpClassifyLooker`) and **verified after**
(2×rAF, then compare `state.frameNumber` to the target). A failure produces a reason
code, one deduped console warning, and a visible panel notice — never a silent no-op.
`window.__tdpSeekDoctor()` reports which precondition fails right now.

### Why `modalLooker` cannot be trusted

Verified in `fiftyone-teams` @ develop:

- `state/src/recoil/modal.ts:28-32` — `default: null`, no effects, no cleanup.
- Only two writers (`Modal/use-looker.ts:132-134`, `Modal/ImaVidLooker.tsx:86-91`);
  **neither ever writes `null`**, and nothing clears it (`useClearModal.ts:22-47`
  never touches it). `use-looker.ts:96-98` calls `looker.destroy()` on unmount, so
  the atom retains a **destroyed** looker indefinitely.
- `VideoAnnotationSurface` (annotate mode), `LighterSampleRenderer`, and
  `ModalSampleRenderer` never write it at all (`ModalLooker.tsx:106-131`) — the
  annotate package contains zero `@fiftyone/looker` imports.
- `abstract.ts:914-947` (`loadSample`) never refreshes `state.config.sampleId`, so a
  looker that survives a sample change reports the original id forever. Treat
  `looker.sample._id` as identity and a `config.sampleId` mismatch as a warning.
- `setModalLooker` runs in a post-paint `useEffect` and `Suspense` widens the gap, so
  there is a window where the atom points at the previous sample's looker. Hence the
  bounded retry (`0/120/400ms`) on transient codes.
- `modalMode` is a jotai atom persisted to **localStorage per dataset**
  (`state/src/jotai/modal.ts:24-28`), so Annotate mode is sticky across reloads, and
  Annotate is reachable for plain video (`utilities/src/media.ts:26-30`).

Because `updater()` is a **generic state merge**, `updater({frameNumber})` writes a
phantom `frameNumber` onto *any* looker — including `ImaVidLooker`, which actually
uses `currentFrameNumber` (`looker/src/state.ts:431`). State appears to change while
nothing renders. That is why the classifier fingerprints the state shape
(`buffers`+`lockedToSupport`+`hasPoster` = Video; `currentFrameNumber`+`bufferManager`
= ImaVid) rather than trusting `constructor.name`, which the production bundle
minifies to a single letter.

### ImaVid (Video Mode) — Bidirectional Sync

ImaVid treats a sequence of images as a "video" — there is no `<video>` element. Individual images are loaded into a frame store and painted onto an HTML canvas.

**Video → Chart**: Reads from the ImaVid Recoil state atoms:

```js
var imaVidFrameNumber = useRecoilValue(fos.imaVidLookerState("currentFrameNumber"));
var imaVidPlaying = useRecoilValue(fos.imaVidLookerState("playing"));
```

**Chart → Video**: Calls `drawFrameNoAnimation` directly on the `ImaVidElement`, matching FiftyOne's own `renderFrame` pattern in `ImaVidLookerReact`:

```js
function seekImaVidToFrame(frameNumber, modalLooker) {
    // Access ImaVidElement via lookerElement.children[0]
    // Matches ImaVidLooker.element getter: this.lookerElement.children[0]
    var el = modalLooker.lookerElement &&
             modalLooker.lookerElement.children &&
             modalLooker.lookerElement.children[0];

    if (el && typeof el.drawFrameNoAnimation === "function") {
        el.drawFrameNoAnimation(frameNumber);
    }
    // drawFrameNoAnimation handles: image retrieval from frame store,
    // canvas painting, state update, and retry if frame isn't buffered yet
}
```

**Why `updater()` alone doesn't work for ImaVid**: `ImaVidElement.renderSelf()` in modal mode never calls `drawFrameNoAnimation()` during seeking — it has a `thumbnail` guard (`if (!playing && !seeking && thumbnail)`) that is false in modal. So `updater({currentFrameNumber: N})` updates overlays but the canvas retains the old frame.

### Pagination Mode — Bidirectional Sync

**Image → Chart**: Reads the dynamic group element index:

```js
var dynamicGroupIndex = useRecoilValue(fos.dynamicGroupCurrentElementIndex);
var frameNumber = (dynamicGroupIndex || 0) + 1;
```

**Chart → Image**: Sets the index directly:

```js
setDynamicGroupIndex(frame - 1);
```

### Carousel Mode — Bidirectional Sync

Carousel mode required a fundamentally different approach because:
- `dynamicGroupCurrentElementIndex` does NOT update when carousel thumbnails are clicked
- The carousel does not react to `dynamicGroupCurrentElementIndex` changes — it only reacts to `modalSelector` changes

**Carousel → Chart**: Watches `modalSampleId` (which changes on thumbnail click) and resolves to frame number via a mapping built from the operator response:

```js
// Build mapping from operator response (sample_ids field)
var sampleIdToFrame = {};  // { "abc123": 1, "def456": 2, ... }

// Watch for navigation
useEffect(function () {
    if (!isCarousel || !modalSampleId) return;
    var frame = sampleIdToFrame[modalSampleId];
    if (frame !== undefined) setCarouselFrame(frame);
}, [modalSampleId, isCarousel]);
```

**Chart → Carousel**: Maps frame to sample ID, then navigates via `fos.modalSelector`:

```js
var targetSampleId = frameToSampleId[frame];
if (targetSampleId) {
    setModalSample(function (current) {
        return current ? Object.assign({}, current, { id: targetSampleId }) : current;
    });
}
```

### Why other approaches don't work (native video)

> Three entries below were **wrong** in earlier revisions of this document and have
> been corrected against `fiftyone-teams` @ develop. The corrected reasons matter,
> because the old ones pointed at fixes that cannot work.

| Approach | Why it fails |
|----------|-------------|
| `fopb.seekTo()` via `useTimelineVizUtils` | **Not** a store-isolation problem — plugins share the app's single jotai default store (`fos.jotaiStore`, which `VideoLooker` itself imports). It fails because it only writes `setFrameNumberAtom`, and **no `VideoLooker` subscriber exists** to render the result. |
| `fopb.dispatchTimelineSetFrameNumberEvent()` (and the built-in `set_frame_number` operator) | The listener **is** active (`use-create-timeline.ts:429-445`). It pauses the playhead and sets the frame atom, but `Modal/VideoLooker.tsx:57-80` calls `useCreateTimeline({optOutOfAnimation: true})` and **never** `subscribe()` / `registerOnSeekCallbacks`, so nothing reaches the video. Worse than a no-op: it moves our own playhead while the picture stays put, and a playing video overwrites the atom on the next frame. |
| `document.querySelector("video")` | Returns `null`, but not because of "canvas rendering". `VideoElement.renderSelf` returns `null` on **every** path (`elements/video.ts:695,700,710,722,754`) and `elements/base.ts:90-101` only appends children whose `renderSelf` returned an element — so the `<video>` is **never inserted into the DOM** at all. It exists only as a detached decode source drawn onto a canvas. Walking `lookerElement.children` still reaches it. |
| `modalLooker.updateOptions({frameNumber})` | Updates viewer options (zoom, pan, etc.), not playback state. |

### Supported vs unsupported surface

On **2.26+** both directions use the supported surface: `requestTimelineSeek` to seek and
`useFrameNumber` to read (see "the clock path" above). The table below is the
**looker path** (earlier versions).

| Direction | Status | What we use |
|---|---|---|
| Read current frame / play state | public method on an internal object | `looker.subscribeToState()` (`abstract.ts:253`) on a validated looker. A supported alternative exists — `__fopb__.useFrameNumber()`, per `SchemaIO/FrameLoaderView.tsx:86-99` — deliberately not used; see the note above. |
| Seek ImaVid | **Supported** | `dispatchTimelineSetFrameNumberEvent` — ImaVid *does* subscribe with `renderFrame` |
| **Seek native video** | **UNSUPPORTED** | no public API exists; we use `looker.updater()`, declared `protected` (`lookers/abstract.ts:118`). `VideoLooker` has no public `seek()`/`setFrameNumber`. |
| Any sync in **Annotate** mode | **IMPOSSIBLE** | `VideoAnnotationSurface` creates no looker and registers no timeline seek callbacks. The panel detects this (`fos.modalMode`) and says so. |

**Known FOE gap:** native video is the only modal surface whose timeline is
*write-only* — ImaVid registers `renderFrame` + seek callbacks, native video doesn't.
So FiftyOne's own `set_frame_number` operator is silently inert on native video. Worth
a FOEPD ticket; until it's fixed, the seek path here depends on one `protected`
internal, guarded with `typeof` checks and a visible failure notice.

### Internals this plugin still depends on

| Internal | Used for | If it breaks |
|---|---|---|
| `getPlayheadStateAtom`, `getTimelineConfigAtom` (2.26+, exported, undocumented) | play/pause indicator, timeline frame count | the status bar and the last-frame span are wrong; reading and seeking still work |
| `looker.updater` (`protected`) | the seek | `MISSING_UPDATER` notice; seeking disabled |
| `looker.lookerElement` (`protected`) | liveness + `<video>` walk | falls back to `config.sampleId` comparison |
| `fos.modalLooker` | read + seek target | every use validated first; refusal is visible, never silent |
| `looker.state.{destroyed,loaded,config,buffers,…}` | classification | over/under-strict validation → one notice state |
| `fos.modalMode` (jotai) | Annotate-mode detection | gate is lost, so Annotate degrades to a generic "no looker" notice |

## Data Flow

1. **Panel opens** in modal → reads `fos.modalSampleId` from Recoil
2. **Discovers fields** via `useOperatorExecutor("video-detection-chart/get_temporal_fields")` — response includes `dataset_name`
3. **Initializes charts**: restores from localStorage (keyed by `dataset_name`) → filters to available fields → falls back to default (prefers `detections.detections`)
4. **Sequential load queue**: fields are queued and loaded one at a time through the single `dataExecutor` — `processQueue()` pops next field, calls `execute()`, stashes result in `dataStoreRef`, advances
5. **Python operator** returns one of several shapes, branching on `mode`:
   - `count` / scalar — `{frames, values, fps, total_frames, field, sample_ids}`
   - `labels` — `{frames, labels, timeline, ...}` (per-label count arrays)
   - `tracks` — `{frames, track_names, tracks, track_labels, ...}` (binary instance presence)
   - `event` / `caption` — `{frames, values, segments, ...}` where `segments` is `[{start, end, value}]`
6. **Builds sample ID mappings** (for carousel mode) from first chart's `sample_ids` in the response
7. **ChartCard components render** — each with its own loading/error/data state, SVG chart, and header with move/remove buttons
8. **localStorage saves** on every chart change (add/remove/reorder) — persisted per dataset
9. **During playback/navigation**: frame state updates → blue vertical line moves on ALL charts simultaneously
10. **On chart click/drag**: `mouseDown` handler calculates frame → dispatches to mode-specific seek function → ALL charts update
11. **On sample change**: data cache clears, chart selections persist, all fields re-queued for loading

## Multi-Chart System

The panel supports viewing multiple temporal fields simultaneously. Users can add, remove, and reorder charts.

### State Model

```js
var charts = [{id: 1, field: "detections.detections", type: "labels"}, ...];  // ordering + (field, type) binding
var chartStatus = {"detections.detections:labels": {loading: false, error: null}, ...};  // per-chart status, composite key
var dataStoreRef = useRef({});  // cache: field:type → {frames, ...} (shape depends on mode)
```

The cache value shape is mode-dependent: line charts store `counts`, label heatmaps store `timeline`, instance tracks store `tracks`/`track_names`, and event/caption charts store `segments`.

- `charts` (useState) — drives rendering order and localStorage saves
- `chartStatus` (useState) — per-field loading/error state, triggers re-renders
- `dataStoreRef` (useRef) — data cache keyed by field path (ref because it's a cache, not a render trigger)

### Sequential Load Queue

Only one `dataExecutor` exists (hook limitation). Fields are queued and loaded one at a time:

```js
loadQueueRef = ["field_a", "field_b"]    // fields waiting
loadingFieldRef = "field_a"               // currently loading

processQueue():
  if nothing loading and queue not empty:
    pop next field → set status to loading → call dataExecutor.execute()

on executor complete:
  stash result in dataStoreRef[field] → set status to loaded → call processQueue()
```

A `processedResultRef` tracks the last processed executor result to prevent duplicate processing when React re-fires effects.

### ChartCard Component

Each chart renders as a `ChartCard` with:
- **Header bar**: field label (left), move up/down/remove buttons (right)
- **Body**: SVGChart when loaded, CircularProgress when loading, error message on failure
- All charts share the same `handleFrameSeek` callback and `effectiveFrame` — clicking any chart seeks the video, and the frame indicator syncs across all charts

### localStorage Persistence

- **Key**: `"video-detection-chart:fields:" + datasetName`
- **Value**: JSON array of field paths `["detections.detections", "some_float_field"]`
- **Save**: useEffect watching `charts` array
- **Restore**: on field discovery — filter saved fields to available ones, fall back to default

### Sample Change Handling

When `modalSampleId` changes: data cache clears, chart selections (field list) persist, all chart fields are re-queued for loading. The `groupDataLoadedRef` guard prevents unnecessary reloads during intra-group navigation in dynamic groups.

## SVG Chart Details

The chart is pure SVG (no charting library). Key elements:

- **Data line**: `<polyline>` connecting values per frame
- **Area fill**: `<path>` with low-opacity fill under the line
- **Gridlines**: dashed horizontal lines with Y-axis labels
- **Frame indicator**: blue vertical `<line>` + `<circle>` dot + value label
- **Click overlay**: transparent `<rect>` on top capturing `mouseDown` and hover
- **Drag support**: `beginSeekDrag()` (shared by every chart) registers `mousemove`/`mouseup` on `document`; each position seeks with `scrubbing = true`, and the release seeks once more with `scrubbing = false` so the timeline settles (the looker path ignores the release)
- **Hover**: a dashed guide and a dot snapped to the nearest frame with data (`nearestIndex()`), plus a tooltip portaled to `<body>` with the frame (`0:01.65 · frame 50`, hundredths like the App's timeline) and the value at up to 5 significant digits. Event charts show True/False.
- **Hooks**: every chart calls its hooks before any early return, so a chart that renders `null` at zero width never changes its hook order

Timestamps show hundredths (matching the App's timeline readout); x-axis ticks show tenths
when they are under a second apart, and whole seconds otherwise (`buildXTicks()`,
`formatTick()`).

## Deployment

```bash
# Zip the plugin
rm -f plugin.zip && zip -r plugin.zip __init__.py fiftyone.yml index.umd.js package.json

# Upload plugin.zip via FiftyOne UI (Settings → Plugins)
# Or via CLI:
# fiftyone plugins upload plugin.zip --url $FIFTYONE_API_URI --key $FIFTYONE_API_KEY

# Hard refresh browser (Cmd+Shift+R)
```

## Key Recoil Atoms

| Atom | Type | Purpose |
|------|------|---------|
| `fos.modalSampleId` | atom | Current sample ID in modal |
| `fos.modalLooker` | atom | The Looker instance (video player / ImaVid) |
| `fos.modalSelector` | atom | Set to navigate carousel (`{id: sampleId}`) |
| `fos.isDynamicGroup` | atom | Whether current view is a dynamic group |
| `fos.dynamicGroupCurrentElementIndex` | atom | Current element index in pagination mode |
| `fos.dynamicGroupsViewMode(true)` | selectorFamily | Returns `"pagination"`, `"carousel"`, or `"video"` |
| `fos.shouldRenderImaVidLooker(true)` | selectorFamily | Whether ImaVid mode is active |
| `fos.imaVidLookerState("currentFrameNumber")` | selectorFamily | ImaVid current frame number |
| `fos.imaVidLookerState("playing")` | selectorFamily | ImaVid playing state |

## Version Requirements

- FiftyOne Enterprise >= v2.26: the clock path (tested on v2.27.1)
- FiftyOne Enterprise >= v2.16.2 (OSS >= v1.13.2) for timeline sync on the looker path
- PR [#7044](https://github.com/voxel51/fiftyone/pull/7044) fixed a jotai store mismatch that prevented timeline subscribers from receiving frame updates
