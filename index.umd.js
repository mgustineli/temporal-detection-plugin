// ============================================================
// TemporalDataExplorer — JS Panel for @mgustineli/temporal-detection
//
// SVG line chart of per-frame temporal data with bidirectional
// video sync:
//   - Video → Chart: vertical blue line tracks current frame
//   - Chart → Video: click/drag on chart seeks the video
//
// Supports multiple charts with add/remove/reorder and
// per-dataset localStorage persistence.
//
// Hand-written UMD (no build step). Uses FiftyOne globals:
//   __fos__ (state), __foo__ (operators), __fop__ (plugins),
//   __fopb__ (scene clock + timeline, 2.26+), __mui__ (MUI), React, recoil
// ============================================================

(function () {
  "use strict";

  // --- Globals ---
  var React = window.React;
  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useRef = React.useRef;
  var useCallback = React.useCallback;
  var memo = React.memo;

  var useRecoilValue = window.recoil.useRecoilValue;
  var useSetRecoilState = window.recoil.useSetRecoilState;

  var fos = window.__fos__;
  var foo = window.__foo__;
  var fop = window.__fop__;
  var mui = window.__mui__;
  var fol = window.__fol__ || null; // @fiftyone/looker (class identity)
  var fopb = window.__fopb__ || null; // @fiftyone/scene + @fiftyone/timeline

  // FiftyOne 2.26+ draws the sample page without lookers: `fos.modalLooker`
  // is always null. A shared clock plays the sample, the footer's timeline
  // host takes seek requests from anywhere (`requestTimelineSeek`), and it
  // publishes every committed frame to the default timeline that
  // `useFrameNumber()` reads — the path the App's own Plot tile uses. Native
  // video and dynamic groups (paginated or on the timeline) all run on it.
  // Older versions keep the looker path below. Decided once at load, so the
  // panel's hook order never changes.
  var HAS_CLOCK = !!(
    fopb &&
    typeof fopb.requestTimelineSeek === "function" &&
    typeof fopb.useFrameNumber === "function" &&
    typeof fopb.useDefaultTimelineName === "function" &&
    typeof fopb.getPlayheadStateAtom === "function" &&
    typeof fopb.getTimelineConfigAtom === "function"
  );

  // Re-fetching the App's operator list without a page reload (decided once
  // at load, like HAS_CLOCK, so hook order never changes).
  var USE_REFRESH_OPERATORS = !!(
    foo && typeof foo.useRefreshOperators === "function"
  );
  // Waits before each re-fetch while the plugin's operators are missing
  // (about a minute in all); then the panel says so and offers Retry.
  var TDP_OPERATOR_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

  // An executor is usable unless its operator didn't resolve. Versions
  // without `loadResult` count as usable (the behavior before 1.1.1).
  function tdpExecutorReady(executor) {
    if (!executor) return false;
    return executor.loadResult === undefined || executor.loadResult === "SUCCESS";
  }

  // jotai is NOT externalized to plugins — never bundle it. fos.jotaiStore is
  // the app's module-global default store, so a plugin reading through it sees
  // the same values the app does. Used here only to read `fos.modalMode`.
  var jotaiStore = (fos && fos.jotaiStore) || null;

  var Box = mui.Box;
  var Typography = mui.Typography;
  var CircularProgress = mui.CircularProgress;

  var LOG_PREFIX = "[TemporalDataExplorer]";

  // Stable selector reference for "Use frame number" app config
  // Created once at module level so Recoil can properly subscribe to changes
  var useFrameNumberSelector = (fos && fos.appConfigOption)
    ? fos.appConfigOption({ modal: true, key: "useFrameNumber" })
    : null;

  // --- Constants ---
  var CHART_HEIGHT = 350;
  var MARGIN = { top: 35, right: 30, bottom: 50, left: 65 };

  // --- Label Timeline Constants ---
  var LT_MARGIN = { top: 35, right: 30, bottom: 30, left: 140 };
  var LT_ROW_HEIGHT = 14;
  var LT_ROW_GAP = 1;
  var LT_DEFAULT_MAX_LABELS = 15;

  // --- Event chart (boolean) constants ---
  var EVT_MARGIN = { top: 20, right: 30, bottom: 30, left: 65 };
  var EVT_TRACK_HEIGHT = 28;
  var EVT_TOTAL_HEIGHT = EVT_MARGIN.top + EVT_TRACK_HEIGHT + EVT_MARGIN.bottom;
  var EVT_COLOR = "#FF6D04";

  // --- Caption ribbon (string) constants ---
  var CAP_MARGIN = { top: 20, right: 30, bottom: 30, left: 65 };
  var CAP_RIBBON_HEIGHT = 22;
  var CAP_TEXT_STRIP_HEIGHT = 36;
  var CAP_TOTAL_HEIGHT =
    CAP_MARGIN.top +
    CAP_RIBBON_HEIGHT +
    CAP_TEXT_STRIP_HEIGHT +
    CAP_MARGIN.bottom;

  var LABEL_COLORS = [
    "#FF6D04", "#4FC3F7", "#81C784", "#FFB74D", "#BA68C8",
    "#4DD0E1", "#AED581", "#FF8A65", "#9575CD", "#FFD54F",
    "#F06292", "#26A69A", "#DCE775", "#7986CB", "#A1887F",
    "#90A4AE", "#CE93D8", "#80CBC4", "#FFAB91", "#80DEEA",
  ];

  function hashString(str) {
    var hash = 5381;
    for (var i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash) + str.charCodeAt(i);
      hash = hash & hash;
    }
    return Math.abs(hash);
  }

  function labelColor(label) {
    return LABEL_COLORS[hashString(label) % LABEL_COLORS.length];
  }

  function chartKey(field, type) {
    return field + ":" + (type || "count");
  }

  // Format frame number as timestamp (M:SS.ss or H:MM:SS.ss). Hundredths by
  // default, matching the App's timeline readout ("0:01.65"); axis ticks pass 1.
  function formatTimestamp(frame, fps, decimals) {
    if (!fps || fps <= 0) return String(frame);
    var d = decimals === undefined ? 2 : decimals;
    var seconds = (frame - 1) / fps;
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    if (h > 0) {
      return h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s.toFixed(d);
    }
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(d);
  }

  // Format for tick labels (less precision)
  function formatTimestampTick(frame, fps) {
    if (!fps || fps <= 0) return String(frame);
    var seconds = (frame - 1) / fps;
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = Math.floor(seconds % 60);
    if (h > 0) {
      return h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
    }
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  // X-axis ticks: about `divisions` steps from frame 1, ending on the last
  // frame. A last step shorter than half a step replaces the tick before it,
  // so two labels never print on top of each other.
  function buildXTicks(totalFrames, divisions) {
    var total = Math.max(totalFrames, 1);
    var step = Math.max(1, Math.floor(total / divisions));
    var ticks = [];
    for (var f = 1; f <= total; f += step) ticks.push(f);
    var last = ticks[ticks.length - 1];
    if (last !== total) {
      if (ticks.length > 1 && total - last < step / 2) {
        ticks[ticks.length - 1] = total;
      } else {
        ticks.push(total);
      }
    }
    return { ticks: ticks, step: step };
  }

  // Tick label: frame number, or a timestamp with tenths when ticks are
  // under a second apart (whole seconds would repeat: "0:00 0:00 0:01").
  function formatTick(frame, fps, stepFrames, useFrameNumber) {
    if (useFrameNumber) return String(frame);
    if (fps > 0 && stepFrames / fps < 1) return formatTimestamp(frame, fps, 1);
    return formatTimestampTick(frame, fps);
  }

  // Index of the entry in sorted `frames` closest to `frame`.
  function nearestIndex(frames, frame) {
    var lo = 0;
    var hi = frames.length - 1;
    if (hi < 0) return -1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (frames[mid] < frame) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && frame - frames[lo - 1] <= frames[lo] - frame) return lo - 1;
    return lo;
  }

  // Tooltip values keep their precision (a signal around 0.0012 must not
  // read 0.00), trimmed to 5 significant digits.
  function formatTooltipValue(v) {
    if (v === null || v === undefined) return "—";
    if (typeof v !== "number") return String(v);
    if (Number.isInteger(v)) return String(v);
    return String(parseFloat(v.toPrecision(5)));
  }

  // "Frame 57", or "0:01.9 · frame 57" when the App shows timestamps.
  function formatHoverFrame(frame, fps, useFrameNumber) {
    if (useFrameNumber) return "Frame " + frame;
    return formatTimestamp(frame, fps) + " · frame " + frame;
  }

  // A click or drag on a chart: every position seeks with scrubbing=true,
  // and the release settles on the last one (scrubbing=false).
  function beginSeekDrag(e, svgEl, frameFromMouseX, onFrameSeek) {
    if (!svgEl) return;
    e.preventDefault();
    var last = frameFromMouseX(e.clientX, svgEl);
    onFrameSeek(last, true);
    var move = function (ev) {
      last = frameFromMouseX(ev.clientX, svgEl);
      onFrameSeek(last, true);
    };
    var up = function () {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      onFrameSeek(last, false);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  // Floating tooltip, portaled to <body> so it overlays the other charts.
  function hoverTooltip(clientX, clientY, rows) {
    return window.ReactDOM.createPortal(
      h(
        "div",
        {
          style: {
            position: "fixed",
            left: clientX + 12 + "px",
            top: clientY - 10 + "px",
            backgroundColor: "rgba(0,0,0,0.92)",
            border: "1px solid #404040",
            borderRadius: "4px",
            padding: "6px 10px",
            pointerEvents: "none",
            zIndex: 99999,
            whiteSpace: "nowrap",
            fontFamily: "monospace",
          },
        },
        rows,
      ),
      document.body,
    );
  }

  // Subscribe to a jotai atom through the app's store (no jotai dependency).
  function useJotaiAtomValue(atom) {
    var _s = useState(function () {
      try {
        return atom && jotaiStore ? jotaiStore.get(atom) : undefined;
      } catch (e) {
        return undefined;
      }
    });
    var value = _s[0];
    var setValue = _s[1];
    useEffect(
      function () {
        if (!atom || !jotaiStore || typeof jotaiStore.sub !== "function") return;
        var read = function () {
          try {
            setValue(jotaiStore.get(atom));
          } catch (e) {}
        };
        read();
        return jotaiStore.sub(atom, read);
      },
      [atom],
    );
    return value;
  }

  // ==========================================================
  // Hook: useClockVideoState (FiftyOne 2.26+)
  // The page's default timeline gets every frame the clock commits, playing
  // or paused, for native video and dynamic groups alike. It reads -1 until
  // the timeline is up, which every chart already treats as "no playhead".
  // ==========================================================
  function useClockVideoState() {
    var name = fopb.useDefaultTimelineName();
    var frameNumber = fopb.useFrameNumber();
    var playhead = useJotaiAtomValue(fopb.getPlayheadStateAtom(name));
    var config = useJotaiAtomValue(fopb.getTimelineConfigAtom(name));
    var isDynamicGroup = useRecoilValue(fos.isDynamicGroup);
    var openSampleId = useRecoilValue(fos.nullableModalSampleId);

    var initialized = !!(config && config.__internal_IsTimelineInitialized);
    __tdpLive.timelineName = name;
    __tdpLive.timelineInitialized = initialized;
    __tdpLive.openSampleId = openSampleId;
    __tdpLive.ts = Date.now();
    return {
      playing: playhead === "playing",
      frameNumber: initialized ? frameNumber : -1,
      // The clock's frame count can exceed the frames that carry data (a
      // 119-frame clip plays as 120), so charts span the larger of the two.
      clockTotalFrames: initialized ? config.totalFrames || 0 : 0,
      modalLooker: null,
      isImaVid: false,
      isDynamicGroup: isDynamicGroup,
      isCarousel: false,
      setDynamicGroupIndex: function () {},
      setImaVidFrameNumber: function () {},
      isNative: !isDynamicGroup,
      syncStatus: "ok",
      openSampleId: openSampleId,
    };
  }

  // ==========================================================
  // Hook: useLookerVideoState (before FiftyOne 2.26)
  // Reads video playback state per mode:
  //   ImaVid / pagination / carousel -> recoil atoms (unchanged)
  //   native video -> the supported @fiftyone/playback timeline
  // ==========================================================
  function useLookerVideoState() {
    var isImaVid = useRecoilValue(fos.shouldRenderImaVidLooker(true));
    var imaVidFrameNumber = useRecoilValue(
      fos.imaVidLookerState("currentFrameNumber"),
    );
    var imaVidPlaying = useRecoilValue(fos.imaVidLookerState("playing"));
    var modalLooker = useRecoilValue(fos.modalLooker);

    // Dynamic group state — controls which sample is displayed
    var isDynamicGroup = useRecoilValue(fos.isDynamicGroup);
    var dynamicGroupIndex = useRecoilValue(fos.dynamicGroupCurrentElementIndex);
    var setDynamicGroupIndex = useSetRecoilState(
      fos.dynamicGroupCurrentElementIndex,
    );

    // Detect carousel vs pagination mode in dynamic groups
    var dynamicGroupsViewMode = useRecoilValue(
      fos.dynamicGroupsViewMode(true),
    );
    var isCarousel = isDynamicGroup && dynamicGroupsViewMode === "carousel";

    // ImaVid frame setter — directly controls the ImaVid player's current frame
    var setImaVidFrameNumber = useSetRecoilState(
      fos.imaVidLookerState("currentFrameNumber"),
    );

    var stateRef = useRef({ playing: false, frameNumber: 1 });
    var _s = useState(0);
    var forceUpdate = _s[1];

    // ---- native-video sync inputs ----
    // These hooks are UNCONDITIONAL so hook order is identical in all modes.
    var openSampleId = useRecoilValue(fos.nullableModalSampleId);

    // Annotate mode renders a Lighter surface that creates no looker at all,
    // so gate on the mode rather than inferring it from a missing looker.
    var modalMode = useJotaiAtomValue((fos && fos.modalMode) || null);

    var isNative = !isImaVid && !isDynamicGroup;

    // Why the frame is read from the looker and not the playback timeline:
    // `looker.subscribeToState` is a direct subscription that works whenever a
    // live VideoLooker exists. The timeline atom only receives frames from
    // VideoLooker.postProcess() when `config.enableTimeline` is true, which adds
    // a dependency without buying anything here — the looker has to exist for
    // seeking anyway. Validating the looker (below) is what actually fixed the
    // silent failures, not changing where the frame is read from.
    var _sync = useState("ok");
    var nativeStatus = _sync[0];
    var setNativeStatus = _sync[1];

    // Keep the module-level snapshot fresh for the imperative seek path.
    __tdpLive.looker = modalLooker;
    __tdpLive.openSampleId = openSampleId;
    __tdpLive.ts = Date.now();
    __tdpLive.mounted = true;
    useEffect(function () {
      return function () {
        __tdpLive.mounted = false;
      };
    }, []);

    useEffect(
      function () {
        // Path 1: Dynamic group in VIDEO mode — uses ImaVid looker
        if (isDynamicGroup && isImaVid) {
          stateRef.current = {
            playing: imaVidPlaying,
            frameNumber: imaVidFrameNumber,
          };
          forceUpdate(function (n) {
            return n + 1;
          });
          return;
        }

        // Path 2: Dynamic group in PAGINATION mode (carousel handled by panel)
        if (isDynamicGroup && !isCarousel) {
          var dgFrame = (dynamicGroupIndex || 0) + 1;
          stateRef.current = {
            playing: false,
            frameNumber: dgFrame,
          };
          forceUpdate(function (n) {
            return n + 1;
          });
          return;
        }

        // Path 3: ImaVid mode (non-dynamic-group, if it ever applies)
        if (isImaVid) {
          stateRef.current = {
            playing: imaVidPlaying,
            frameNumber: imaVidFrameNumber,
          };
          forceUpdate(function (n) {
            return n + 1;
          });
          return;
        }

        // Path 4: native video — subscribe to looker state, but ONLY to a
        // looker that is verified live for the open sample. Subscribing to
        // anything with a `subscribeToState` method is what let a stale
        // (often destroyed, sometimes ImaVid) looker drive a phantom playhead.
        if (modalMode === "annotate") {
          // No looker exists on this surface; don't show a stale frame.
          setNativeStatus("unsupported-surface");
          stateRef.current = { playing: false, frameNumber: -1 };
          forceUpdate(function (n) {
            return n + 1;
          });
          return;
        }

        var verdict = tdpClassifyLooker(modalLooker, openSampleId);
        if (!verdict.ok) {
          setNativeStatus(
            verdict.severity === "transient" ? "waiting" : "no-looker",
          );
          stateRef.current = { playing: false, frameNumber: -1 };
          forceUpdate(function (n) {
            return n + 1;
          });
          return;
        }

        setNativeStatus("ok");
        stateRef.current = {
          playing: modalLooker.state.playing,
          frameNumber: modalLooker.state.frameNumber,
        };
        forceUpdate(function (n) {
          return n + 1;
        });

        var unsub1 = modalLooker.subscribeToState("playing", function (v) {
          stateRef.current = {
            playing: v,
            frameNumber: stateRef.current.frameNumber,
          };
          forceUpdate(function (n) {
            return n + 1;
          });
        });

        var unsub2 = modalLooker.subscribeToState("frameNumber", function (v) {
          stateRef.current = {
            playing: stateRef.current.playing,
            frameNumber: v,
          };
          forceUpdate(function (n) {
            return n + 1;
          });
        });

        return function () {
          unsub1();
          unsub2();
        };
      },
      [isDynamicGroup, isCarousel, dynamicGroupIndex, isImaVid, imaVidFrameNumber, imaVidPlaying, modalLooker, openSampleId, modalMode],
    );

    return {
      playing: stateRef.current.playing,
      frameNumber: stateRef.current.frameNumber,
      modalLooker: modalLooker,
      isImaVid: isImaVid,
      isDynamicGroup: isDynamicGroup,
      isCarousel: isCarousel,
      setDynamicGroupIndex: setDynamicGroupIndex,
      setImaVidFrameNumber: setImaVidFrameNumber,
      isNative: isNative,
      syncStatus: isNative ? nativeStatus : "ok",
      openSampleId: openSampleId,
      clockTotalFrames: 0,
    };
  }

  var useVideoState = HAS_CLOCK ? useClockVideoState : useLookerVideoState;

  // ==========================================================
  // tdpClockSeek — the 2.26+ seek path, for every mode.
  // The timeline host moves the clock as its own ruler does: it pauses
  // (`pauses` defaults to true), snaps to the frame, and clamps past the end.
  // A drag sends scrubbing=true per new frame; the release settles.
  // ==========================================================
  var __tdpScrubFrame = null;

  function tdpClockSeek(frame, scrubbing) {
    var f = Math.max(1, Math.round(frame));
    if (scrubbing) {
      if (f === __tdpScrubFrame) return;
      __tdpScrubFrame = f;
      fopb.requestTimelineSeek({ frame: f, scrubbing: true });
      return;
    }
    __tdpScrubFrame = null;
    fopb.requestTimelineSeek({ frame: f });
    window.__TDP_LAST_SEEK = { frame: f, status: "sent", code: "CLOCK" };
  }

  // ==========================================================
  // Diagnostics (off by default)
  // Set window.__TDP_DEBUG = true in the console to trace sync.
  // ==========================================================
  function tdpLog() {
    if (!window.__TDP_DEBUG) return;
    try {
      console.log.apply(console, ["[TDP]"].concat([].slice.call(arguments)));
    } catch (e) {}
  }

  // Reason-code hints, shown in the panel notice and console.
  var TDP_HINTS = {
    OK: null,
    NO_MODAL_OPEN: "Open a sample to seek from the chart.",
    ANNOTATE_SURFACE:
      "Chart seeking needs Explore mode — the Annotate viewer has no video player the panel can drive.",
    LOOKER_NULL:
      "No video player is registered for this sample yet. Click the video once, or reopen the sample.",
    LOOKER_UNINITIALIZED: "Waiting for the video player to finish loading…",
    LOOKER_DESTROYED:
      "The video player for this sample was torn down. Reopen the sample.",
    LOOKER_DETACHED:
      "The video player is no longer on screen. Reopen the sample.",
    LOOKER_STALE_SAMPLE:
      "The registered video player belongs to a different sample. Reopen the sample.",
    LOOKER_WRONG_CLASS_IMAVID:
      "This sample renders as an image sequence — the panel took the wrong sync path.",
    LOOKER_WRONG_CLASS_OTHER: "The open sample is not a native video player.",
    NO_VIDEO_ELEMENT: "Could not find the modal's video element.",
    MISSING_UPDATER:
      "This FiftyOne version changed the video player API — chart seeking is disabled.",
    UPDATE_BAILED: "The video player rejected the seek (not ready).",
    SEEK_NO_EFFECT: "The seek did not take effect — the video player ignored it.",
  };

  // ==========================================================
  // Small helpers
  // ==========================================================
  function tdpIsFn(o, k) {
    try {
      return !!o && typeof o[k] === "function";
    } catch (e) {
      return false;
    }
  }

  function tdpHasOwn(o, k) {
    try {
      return !!o && Object.prototype.hasOwnProperty.call(o, k);
    } catch (e) {
      return false;
    }
  }

  // Modal sample ids can carry a "-modal" suffix (fos recoil/modal.ts).
  function tdpNormId(id) {
    if (typeof id !== "string") return null;
    return id.slice(-6) === "-modal" ? id.slice(0, -6) : id;
  }

  function tdpSampleIdOf(sample) {
    if (!sample || typeof sample !== "object") return null;
    return tdpNormId(sample._id || sample.id || null);
  }

  function tdpIsAnnotateMode() {
    try {
      if (!fos || !fos.jotaiStore || !fos.modalMode) return false;
      var m = fos.jotaiStore.get(fos.modalMode);
      return m === "annotate";
    } catch (e) {
      return false;
    }
  }

  // VideoLooker.getVideo() is just lookerElement.children[0].element.
  // We walk it ourselves so a renamed/absent getVideo cannot gate the seek.
  // NOTE: the <video> is NEVER in the DOM — VideoElement.renderSelf always
  // returns null, so it is a detached decode source drawn onto a canvas.
  // A document.querySelector fallback is therefore impossible.
  function tdpFindVideoInLooker(looker) {
    try {
      var le = looker.lookerElement;
      if (!le || !le.children || !le.children.length) return null;
      for (var i = 0; i < le.children.length; i++) {
        var c = le.children[i];
        var el = c && c.element;
        if (el && el.tagName === "VIDEO") return el;
      }
    } catch (e) {}
    return null;
  }

  // ==========================================================
  // tdpClassifyLooker — is this the LIVE looker for the open sample?
  // Never throws. Never seeks. Returns a verdict + reason code.
  // ==========================================================
  function tdpClassifyLooker(looker, openSampleId) {
    var v = {
      ok: false,
      code: null,
      severity: "fatal",
      warnings: [],
      looker: null,
      video: null,
      state: null,
      frameRate: null,
      duration: null,
      detail: {},
    };

    if (!openSampleId) {
      v.code = "NO_MODAL_OPEN";
      return v;
    }
    // Checked before the null test: it explains WHY the atom is null.
    if (tdpIsAnnotateMode()) {
      v.code = "ANNOTATE_SURFACE";
      return v;
    }
    if (!looker) {
      v.code = "LOOKER_NULL";
      return v;
    }

    var st = null;
    try {
      st = looker.state;
    } catch (e) {}
    if (!st || typeof st !== "object" || !st.config) {
      v.code = "LOOKER_UNINITIALIZED";
      v.severity = "transient";
      return v;
    }
    v.state = st;
    try {
      v.detail.lookerUuid = looker.uuid || null;
    } catch (e) {}

    // 1. destroyed — two independent signals
    var aborted = false;
    try {
      aborted = !!(
        looker.abortController &&
        looker.abortController.signal &&
        looker.abortController.signal.aborted
      );
    } catch (e) {}
    if (st.destroyed === true || aborted) {
      v.code = "LOOKER_DESTROYED";
      v.detail.stateDestroyed = st.destroyed === true;
      v.detail.aborted = aborted;
      return v;
    }

    // 2. detached from the document
    var rootEl = null;
    try {
      rootEl = looker.lookerElement && looker.lookerElement.element;
    } catch (e) {}
    if (rootEl && rootEl.ownerDocument && !rootEl.ownerDocument.contains(rootEl)) {
      v.code = "LOOKER_DETACHED";
      return v;
    }

    // 3. sample identity. looker.sample is authoritative; config.sampleId is
    // set once at construction and never refreshed, so a mismatch there alone
    // is only a warning.
    var lookerSampleId = null;
    try {
      lookerSampleId = tdpSampleIdOf(looker.sample);
    } catch (e) {}
    var cfgSampleId = tdpNormId(st.config.sampleId);
    if (lookerSampleId === null) {
      if (cfgSampleId && cfgSampleId !== openSampleId) {
        v.code = "LOOKER_STALE_SAMPLE";
        v.detail.via = "config.sampleId";
        v.detail.lookerSampleId = cfgSampleId;
        v.detail.openSampleId = openSampleId;
        return v;
      }
      v.code = "LOOKER_UNINITIALIZED";
      v.severity = "transient";
      return v;
    }
    if (lookerSampleId !== openSampleId) {
      v.code = "LOOKER_STALE_SAMPLE";
      v.detail.via = "looker.sample";
      v.detail.lookerSampleId = lookerSampleId;
      v.detail.configSampleId = cfgSampleId;
      v.detail.openSampleId = openSampleId;
      return v;
    }
    if (cfgSampleId && cfgSampleId !== openSampleId) {
      v.warnings.push("CONFIG_SAMPLE_ID_STALE");
    }

    // 4. class, by state shape (constructor.name is minified to junk).
    //
    // POSITIVE identification wins. VideoLooker.getInitialState (video.ts:143-165)
    // always seeds buffers + lockedToSupport + hasPoster + frameNumber, and
    // ImaVidState has none of those. Testing ImaVid first would misclassify a
    // real VideoLooker if anything ever planted an ImaVid-ish key on its state.
    var instOk = null;
    try {
      if (fol && typeof fol.VideoLooker === "function") {
        instOk = looker instanceof fol.VideoLooker;
      }
    } catch (e) {}
    v.detail.instanceofVideoLooker = instOk;

    var looksVideo =
      tdpHasOwn(st, "buffers") &&
      tdpHasOwn(st, "lockedToSupport") &&
      tdpHasOwn(st, "hasPoster") &&
      tdpHasOwn(st, "frameNumber");

    if (!looksVideo && instOk !== true) {
      // Not a video looker. Distinguish ImaVid so a routing bug is obvious.
      var looksImaVid =
        tdpHasOwn(st, "currentFrameNumber") || tdpHasOwn(st, "bufferManager");
      v.code = looksImaVid
        ? "LOOKER_WRONG_CLASS_IMAVID"
        : "LOOKER_WRONG_CLASS_OTHER";
      try {
        v.detail.stateKeys = Object.keys(st).sort().slice(0, 40);
      } catch (e) {}
      return v;
    }

    // 5. the one capability we actually need
    if (!tdpIsFn(looker, "updater")) {
      v.code = "MISSING_UPDATER";
      return v;
    }
    if (!tdpIsFn(looker, "subscribeToState")) {
      v.warnings.push("NO_SUBSCRIBE_TO_STATE");
    }

    // 6. the <video> (weak hint only — never a gate)
    var video = null;
    if (tdpIsFn(looker, "getVideo")) {
      try {
        video = looker.getVideo();
      } catch (e) {}
    }
    if (!video || video.tagName !== "VIDEO") {
      video = tdpFindVideoInLooker(looker);
      if (video) v.warnings.push("GETVIDEO_MISSING");
    }
    if (!video) {
      v.code = "NO_VIDEO_ELEMENT";
      return v;
    }

    v.ok = true;
    v.severity = "ok";
    v.code = "OK";
    v.looker = looker;
    v.video = video;
    v.frameRate = st.config.frameRate;
    v.duration = typeof st.duration === "number" ? st.duration : null;
    if (v.duration === null) v.warnings.push("VIDEO_METADATA_PENDING");
    return v;
  }

  // ==========================================================
  // Reporting — one console line per distinct problem, plus an
  // in-panel notice. A 60-event drag must not emit 60 warnings.
  // ==========================================================
  var __tdpWarnedOnce = {};

  function tdpResetWarnDedupe() {
    __tdpWarnedOnce = {};
  }

  function tdpMakeReport(setNotice) {
    return {
      fail: function (code, detail) {
        var key =
          code +
          "|" +
          (__tdpLive.openSampleId || "-") +
          "|" +
          ((detail && detail.lookerUuid) || "-");
        if (!__tdpWarnedOnce[key]) {
          __tdpWarnedOnce[key] = true;
          var payload = {
            code: code,
            openSampleId: __tdpLive.openSampleId,
            detail: detail || {},
            hint: TDP_HINTS[code] || null,
          };
          try {
            console.warn("[TDP] seek unavailable: " + code, payload);
          } catch (e) {}
          try {
            window.__TDP_LAST_FAILURE = payload;
          } catch (e) {}
        }
        if (typeof setNotice === "function") {
          setNotice({ code: code, text: TDP_HINTS[code] || code });
        }
      },
      clear: function () {
        if (typeof setNotice === "function") setNotice(null);
      },
    };
  }

  // ==========================================================
  // Live-looker snapshot, refreshed by the panel every render.
  // Read imperatively at seek time so no stale closure is captured.
  // ==========================================================
  var __tdpLive = {
    looker: null,
    openSampleId: null,
    fps: null,
    ts: 0,
    mounted: false,
  };
  var __tdpSeekToken = 0;
  var TDP_RETRY_DELAYS_MS = [0, 120, 400];

  // ==========================================================
  // seekNativeVideoToFrame — the ONLY native-video seek path.
  //
  // Uses looker.updater({frameNumber}) and NOTHING else:
  // VideoElement.renderSelf is the sole writer of video.currentTime and
  // owns its own frameNumber cache. Writing currentTime ourselves would
  // (a) use the wrong epsilon/frameRate, (b) double-decode, (c) poison
  // that cache so later syncs no-op, and (d) let the next postProcess()
  // republish the old frame into the timeline atom our playhead reads.
  // ==========================================================
  function tdpApplySeek(v, requestedFrame, report) {
    var looker = v.looker;
    var target = requestedFrame;
    var preLoaded = false;
    try {
      preLoaded = !!looker.state.loaded;
    } catch (e) {}

    // Pause FIRST so the play loop cannot clobber the frame we write.
    if (tdpIsFn(looker, "pause")) {
      try {
        looker.pause();
      } catch (e) {}
    }

    var applied = false;
    try {
      looker.updater(
        function (s) {
          var fr = s.config.frameRate;
          var n = Math.round(requestedFrame);
          if (typeof s.duration === "number" && s.duration > 0 && fr > 0) {
            var count =
              fol && typeof fol.getFrameNumber === "function"
                ? fol.getFrameNumber(s.duration, s.duration, fr)
                : Math.floor(s.duration * fr + 1);
            n = Math.min(Math.max(1, n), count);
          } else if (n < 1) {
            n = 1;
          }
          target = n;
          var patch = { frameNumber: n, seeking: false, playing: false };
          // mirror seekFn's support handling for clip views
          if (s.config.support && s.config.support.length === 2) {
            patch.lockedToSupport =
              s.lockedToSupport &&
              n >= s.config.support[0] &&
              n <= s.config.support[1];
          }
          return patch;
        },
        function () {
          applied = true;
        },
      );
    } catch (e) {
      report.fail("MISSING_UPDATER", { threw: String(e && e.message) });
      return null;
    }

    // postUpdate not firing has specific causes (makeUpdate bails before
    // lookerElement.render(), which is what sets currentTime). The !loaded
    // case is benign: it renders and returns.
    if (!applied && preLoaded) {
      var s2 = {};
      try {
        s2 = looker.state || {};
      } catch (e) {}
      report.fail("UPDATE_BAILED", {
        flag: s2.destroyed
          ? "destroyed"
          : s2.disabled
            ? "disabled"
            : !s2.overlaysPrepared
              ? "overlaysPrepared"
              : !s2.windowBBox
                ? "windowBBox"
                : "unknown",
      });
      return null;
    }
    return { target: target, sawPostUpdate: applied };
  }

  // Post-hoc verification — catches a silent no-op in one click.
  function tdpVerifySeek(v, target, token, report) {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        setTimeout(function () {
          if (token !== __tdpSeekToken) return; // a newer seek owns the player
          var st = null;
          try {
            st = v.looker.state;
          } catch (e) {}
          if (!st || st.destroyed) return; // teardown, not a failure
          if (st.playing) return; // user hit play; ownership released
          if (st.frameNumber === target) {
            report.clear();
            return;
          }
          var fr = st.config && st.config.frameRate;
          report.fail("SEEK_NO_EFFECT", {
            target: target,
            stateFrameNumber: st.frameNumber,
            currentTime: v.video ? v.video.currentTime : null,
            expectedTime: fr > 0 ? (target - 1 + 0.01) / fr : null,
            frameRate: fr,
            loaded: st.loaded,
            buffering: st.buffering,
          });
        }, 200);
      });
    });
  }

  // Acquire with a bounded retry: setModalLooker runs in a post-paint
  // effect and Suspense can widen that window arbitrarily.
  function seekNativeVideoToFrame(requestedFrame, report) {
    var token = ++__tdpSeekToken;
    var expectedSampleId = __tdpLive.openSampleId;
    var attempt = 0;

    function step() {
      if (token !== __tdpSeekToken) return; // superseded by a newer click
      if (__tdpLive.openSampleId !== expectedSampleId) return; // navigated away
      var v = tdpClassifyLooker(__tdpLive.looker, expectedSampleId);
      if (v.ok) {
        if (v.warnings.length) tdpLog("seek warnings:", v.warnings, v.detail);
        var res = tdpApplySeek(v, requestedFrame, report);
        if (res) {
          window.__TDP_LAST_SEEK = {
            frame: res.target,
            status: "sent",
            code: "OK",
          };
          tdpLog("seek ->", res.target);
          tdpVerifySeek(v, res.target, token, report);
        }
        return;
      }
      if (
        v.severity === "transient" &&
        attempt < TDP_RETRY_DELAYS_MS.length - 1
      ) {
        attempt++;
        setTimeout(step, TDP_RETRY_DELAYS_MS[attempt]);
        return;
      }
      window.__TDP_LAST_SEEK = {
        frame: requestedFrame,
        status: "refused",
        code: v.code,
      };
      report.fail(v.code, v.detail);
    }

    step();
  }

  // ==========================================================
  // window.__tdpSeekDoctor() — read-only console self-test.
  // Reports whether the panel COULD seek right now, and which
  // precondition fails if not.
  // ==========================================================
  window.__tdpSeekDoctor = function () {
    var out = { checks: [], verdict: null };
    function chk(name, pass, info) {
      out.checks.push({ check: name, pass: !!pass, info: info });
      return !!pass;
    }

    if (HAS_CLOCK) {
      out.mode = "clock";
      chk("globals.__fopb__.requestTimelineSeek", true);
      chk("panel.rendered", !!__tdpLive.ts, {
        lastRenderAgeMs: __tdpLive.ts ? Date.now() - __tdpLive.ts : null,
      });
      chk("modal.open", !!__tdpLive.openSampleId, {
        openSampleId: __tdpLive.openSampleId,
      });
      chk("timeline.initialized", !!__tdpLive.timelineInitialized, {
        timelineName: __tdpLive.timelineName,
      });
      out.verdict = __tdpLive.timelineInitialized ? "OK" : "TIMELINE_NOT_UP";
      out.canSeek = !!__tdpLive.timelineInitialized;
      out.lastSeek = window.__TDP_LAST_SEEK || null;
      try {
        console.table(out.checks);
        console.log("[TDP] doctor verdict:", out.verdict, out);
      } catch (e) {}
      return out;
    }

    if (!chk("globals.__fos__", !!fos) || !chk("globals.__fol__", !!fol)) {
      out.verdict = "GLOBALS_MISSING";
      try {
        console.table(out.checks);
      } catch (e) {}
      return out;
    }
    chk("state.jotaiStore", !!jotaiStore);

    var age = __tdpLive.ts ? Date.now() - __tdpLive.ts : null;
    if (!chk("panel.mounted", !!__tdpLive.mounted, { lastRenderAgeMs: age })) {
      out.verdict = "PANEL_NOT_MOUNTED";
      try {
        console.table(out.checks);
      } catch (e) {}
      return out;
    }
    chk("modal.open", !!__tdpLive.openSampleId, {
      openSampleId: __tdpLive.openSampleId,
    });
    chk("modal.exploreMode", !tdpIsAnnotateMode());
    chk("atom.modalLooker", !!__tdpLive.looker);

    var v = tdpClassifyLooker(__tdpLive.looker, __tdpLive.openSampleId);
    out.verdict = v.code;
    out.canSeek = v.ok;
    out.warnings = v.warnings;
    out.detail = v.detail;
    out.hint = TDP_HINTS[v.code] || null;

    var L = __tdpLive.looker;
    if (L) {
      var st = null;
      try {
        st = L.state;
      } catch (e) {}
      out.looker = {
        sampleId: (function () {
          try {
            return tdpSampleIdOf(L.sample);
          } catch (e) {
            return null;
          }
        })(),
        configSampleId: st && st.config ? st.config.sampleId : null,
        destroyed: st ? st.destroyed : null,
        loaded: st ? st.loaded : null,
        duration: st ? st.duration : null,
        frameNumber: st ? st.frameNumber : undefined,
        currentFrameNumber: st ? st.currentFrameNumber : undefined,
        frameRate: st && st.config ? st.config.frameRate : null,
        methods: {
          getVideo: typeof L.getVideo,
          updater: typeof L.updater,
          pause: typeof L.pause,
          subscribeToState: typeof L.subscribeToState,
        },
        videoFromWalk: !!tdpFindVideoInLooker(L),
      };
    }
    out.lastSeek = window.__TDP_LAST_SEEK || null;
    out.lastFailure = window.__TDP_LAST_FAILURE || null;
    try {
      console.table(out.checks);
      console.log("[TDP] doctor verdict:", out.verdict, out);
    } catch (e) {}
    return out;
  };

  // ==========================================================
  // Utility: seekImaVidToFrame
  // Dispatches a timeline CustomEvent to seek the ImaVid player.
  // This is the same mechanism FiftyOne's built-in set_frame_number
  // operator and seek bar use. It updates:
  //   - The canvas (via renderFrame → drawFrameNoAnimation)
  //   - The Jotai frame number atom (resume point for playback)
  //   - The status indicator ("30/38" counter)
  //   - The seek bar position
  // ==========================================================
  function seekImaVidToFrame(frameNumber) {
    var params = new URLSearchParams(window.location.search);
    var sampleId = params.get("id");
    var groupId = params.get("groupId");

    if (!sampleId && !groupId) return;

    var timelineName = groupId
      ? "timeline-" + groupId
      : "timeline-" + sampleId;

    window.dispatchEvent(
      new CustomEvent("set-frame-number-" + timelineName, {
        detail: { frameNumber: Math.max(frameNumber, 1) },
      }),
    );
  }

  // ==========================================================
  // localStorage helpers for chart persistence
  // ==========================================================
  var LS_PREFIX = "@mgustineli/temporal-detection:fields:";

  function saveChartFields(datasetName, charts) {
    if (!datasetName) return;
    try {
      var entries = charts.map(function (c) {
        return { field: c.field, type: c.type || "count" };
      });
      localStorage.setItem(LS_PREFIX + datasetName, JSON.stringify(entries));
    } catch (e) { /* quota errors etc */ }
  }

  function loadChartFields(datasetName) {
    if (!datasetName) return null;
    try {
      var raw = localStorage.getItem(LS_PREFIX + datasetName);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.length) return null;
      // Migration: old format was string array of field paths
      if (typeof parsed[0] === "string") {
        return parsed.map(function (f) {
          return { field: f, type: "count" };
        });
      }
      return parsed;
    } catch (e) { return null; }
  }

  // ==========================================================
  // Component: SVGChart
  // Pure SVG line chart with current-frame indicator and
  // click/drag-to-seek.
  // ==========================================================
  function SVGChart(props) {
    var frames = props.frames;
    var counts = props.counts;
    var currentFrame = props.currentFrame;
    var totalFrames = props.totalFrames;
    var onFrameSeek = props.onFrameSeek;
    var width = props.width;
    var yAxisTitle = props.yAxisTitle || "Detection Count";
    var useFrameNumber = props.useFrameNumber !== false;
    var fps = props.fps || 30;

    // Hooks before any early return, so hook order never changes.
    var svgRef = useRef(null);
    var _hover = useState(null);
    var hover = _hover[0];
    var setHover = _hover[1];

    var plotWidth = width - MARGIN.left - MARGIN.right;
    var plotHeight = CHART_HEIGHT - MARGIN.top - MARGIN.bottom;

    if (plotWidth <= 0 || plotHeight <= 0) return null;

    var maxCount = 1;
    var isIntegerData = true;
    for (var i = 0; i < counts.length; i++) {
      var cv = counts[i];
      if (cv > maxCount) maxCount = cv;
      if (cv !== null && cv !== undefined && !Number.isInteger(cv)) {
        isIntegerData = false;
      }
    }
    // Add 10% headroom. For integer data, ceil to a clean integer so y-ticks
    // land on round counts. For floats, keep precision so sub-1 ranges aren't
    // collapsed (e.g. salt_and_pepper values in [0, 1]).
    var yMax = isIntegerData
      ? Math.max(Math.ceil(maxCount * 1.1), 1)
      : maxCount * 1.1;

    var formatChartValue = function (v) {
      if (v === null || v === undefined) return "";
      if (typeof v !== "number") return String(v);
      if (Number.isInteger(v)) return String(v);
      return v.toFixed(2);
    };

    // --- Scale functions ---
    var xScale = function (frame) {
      return (
        MARGIN.left + ((frame - 1) / Math.max(totalFrames - 1, 1)) * plotWidth
      );
    };
    var yScale = function (count) {
      return MARGIN.top + plotHeight - (count / yMax) * plotHeight;
    };

    // --- Frame seek from mouse position ---
    var frameFromMouseX = function (clientX, svgEl) {
      var rect = svgEl.getBoundingClientRect();
      var clickX = clientX - rect.left;
      if (clickX < MARGIN.left) clickX = MARGIN.left;
      if (clickX > width - MARGIN.right) clickX = width - MARGIN.right;
      var fraction = (clickX - MARGIN.left) / plotWidth;
      var frame = Math.round(fraction * (totalFrames - 1)) + 1;
      return Math.max(1, Math.min(totalFrames, frame));
    };

    // --- Click + drag seeking ---
    var handleMouseDown = function (e) {
      beginSeekDrag(e, svgRef.current, frameFromMouseX, onFrameSeek);
    };

    // --- Hover: snap to the nearest frame that has data ---
    var handleHover = function (e) {
      if (!svgRef.current || frames.length === 0) return;
      var idx = nearestIndex(frames, frameFromMouseX(e.clientX, svgRef.current));
      setHover({ idx: idx, x: e.clientX, y: e.clientY });
    };
    var handleHoverEnd = function () {
      setHover(null);
    };

    // --- Build SVG children ---
    var children = [];

    // Background
    children.push(
      h("rect", {
        key: "bg",
        width: width,
        height: CHART_HEIGHT,
        fill: "#18191A",
        rx: 6,
      }),
    );

    // Y axis gridlines + labels
    var yTickCount = 5;
    for (var t = 0; t <= yTickCount; t++) {
      var rawTickVal = (yMax / yTickCount) * t;
      var tickVal = isIntegerData ? Math.round(rawTickVal) : rawTickVal;
      var y = yScale(tickVal);
      children.push(
        h("line", {
          key: "yg-" + t,
          x1: MARGIN.left,
          y1: y,
          x2: width - MARGIN.right,
          y2: y,
          stroke: "#1E1F20",
          strokeWidth: 1,
          strokeDasharray: "4,4",
        }),
      );
      children.push(
        h(
          "text",
          {
            key: "yl-" + t,
            x: MARGIN.left - 10,
            y: y + 4,
            fill: "#8F8D8B",
            fontSize: 12,
            textAnchor: "end",
            fontFamily: "monospace",
          },
          formatChartValue(tickVal),
        ),
      );
    }

    // X axis tick labels
    var xt = buildXTicks(totalFrames, 8);
    var xTicks = xt.ticks;
    for (var xi = 0; xi < xTicks.length; xi++) {
      var xv = xTicks[xi];
      children.push(
        h(
          "text",
          {
            key: "xl-" + xi,
            x: xScale(xv),
            y: CHART_HEIGHT - MARGIN.bottom + 20,
            fill: "#8F8D8B",
            fontSize: 12,
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          formatTick(xv, fps, xt.step, useFrameNumber),
        ),
      );
      // Small tick mark
      children.push(
        h("line", {
          key: "xt-" + xi,
          x1: xScale(xv),
          y1: MARGIN.top + plotHeight,
          x2: xScale(xv),
          y2: MARGIN.top + plotHeight + 5,
          stroke: "#404040",
          strokeWidth: 1,
        }),
      );
    }

    // Axis lines
    children.push(
      h("line", {
        key: "xaxis",
        x1: MARGIN.left,
        y1: MARGIN.top + plotHeight,
        x2: width - MARGIN.right,
        y2: MARGIN.top + plotHeight,
        stroke: "#404040",
        strokeWidth: 1,
      }),
    );
    children.push(
      h("line", {
        key: "yaxis",
        x1: MARGIN.left,
        y1: MARGIN.top,
        x2: MARGIN.left,
        y2: MARGIN.top + plotHeight,
        stroke: "#404040",
        strokeWidth: 1,
      }),
    );

    // Area fill under line
    if (frames.length > 1) {
      var areaD = "M " + xScale(frames[0]) + "," + (MARGIN.top + plotHeight);
      for (var ai = 0; ai < frames.length; ai++) {
        areaD += " L " + xScale(frames[ai]) + "," + yScale(counts[ai]);
      }
      areaD +=
        " L " +
        xScale(frames[frames.length - 1]) +
        "," +
        (MARGIN.top + plotHeight) +
        " Z";
      children.push(
        h("path", {
          key: "area",
          d: areaD,
          fill: "rgba(255, 109, 4, 0.10)",
        }),
      );
    }

    // Data line
    if (frames.length > 0) {
      var pts = "";
      for (var li = 0; li < frames.length; li++) {
        if (li > 0) pts += " ";
        pts += xScale(frames[li]) + "," + yScale(counts[li]);
      }
      children.push(
        h("polyline", {
          key: "line",
          points: pts,
          fill: "none",
          stroke: "#FF6D04",
          strokeWidth: 1.5,
          strokeLinejoin: "round",
          strokeLinecap: "round",
        }),
      );
    }

    // Current frame indicator
    if (currentFrame >= 1 && currentFrame <= totalFrames) {
      var cx = xScale(currentFrame);

      // Vertical line
      children.push(
        h("line", {
          key: "vline",
          x1: cx,
          y1: MARGIN.top,
          x2: cx,
          y2: MARGIN.top + plotHeight,
          stroke: "#86B5F6",
          strokeWidth: 2,
          opacity: 0.85,
        }),
      );

      // Frame label above chart
      children.push(
        h(
          "text",
          {
            key: "vlabel",
            x: cx,
            y: MARGIN.top - 10,
            fill: "#86B5F6",
            fontSize: 14,
            fontWeight: "bold",
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          useFrameNumber ? "Frame " + currentFrame : formatTimestamp(currentFrame, fps),
        ),
      );

      // Dot at data point (if frame exists in data)
      var dataIdx = -1;
      for (var di = 0; di < frames.length; di++) {
        if (frames[di] === currentFrame) {
          dataIdx = di;
          break;
        }
      }
      if (dataIdx >= 0) {
        children.push(
          h("circle", {
            key: "vdot",
            cx: cx,
            cy: yScale(counts[dataIdx]),
            r: 5,
            fill: "#86B5F6",
            stroke: "#FFF9F5",
            strokeWidth: 2,
          }),
        );
        // Count label next to dot
        children.push(
          h(
            "text",
            {
              key: "vcount",
              x: cx + 10,
              y: yScale(counts[dataIdx]) - 8,
              fill: "#86B5F6",
              fontSize: 12,
              fontWeight: "bold",
              fontFamily: "monospace",
            },
            formatChartValue(counts[dataIdx]),
          ),
        );
      }
    }

    // Y axis title
    children.push(
      h(
        "text",
        {
          key: "ytitle",
          x: 16,
          y: CHART_HEIGHT / 2,
          fill: "#6E6C6A",
          fontSize: 14,
          textAnchor: "middle",
          transform: "rotate(-90, 16, " + CHART_HEIGHT / 2 + ")",
          fontFamily: "sans-serif",
        },
        yAxisTitle,
      ),
    );

    // X axis title
    children.push(
      h(
        "text",
        {
          key: "xtitle",
          x: width / 2,
          y: CHART_HEIGHT - 5,
          fill: "#6E6C6A",
          fontSize: 14,
          textAnchor: "middle",
          fontFamily: "sans-serif",
        },
        useFrameNumber ? "Frame Number" : "Time",
      ),
    );

    // Hover guide + dot on the hovered data point (under the overlay)
    var tooltip = null;
    if (hover && hover.idx >= 0 && hover.idx < frames.length) {
      var hFrame = frames[hover.idx];
      var hValue = counts[hover.idx];
      var hx = xScale(hFrame);
      children.push(
        h("line", {
          key: "hline",
          x1: hx,
          y1: MARGIN.top,
          x2: hx,
          y2: MARGIN.top + plotHeight,
          stroke: "#C1BFBD",
          strokeWidth: 1,
          strokeDasharray: "3,3",
          opacity: 0.6,
        }),
      );
      if (typeof hValue === "number") {
        children.push(
          h("circle", {
            key: "hdot",
            cx: hx,
            cy: yScale(hValue),
            r: 4,
            fill: "#FF6D04",
            stroke: "#FFF9F5",
            strokeWidth: 1.5,
          }),
        );
      }
      tooltip = hoverTooltip(hover.x, hover.y, [
        h(
          "div",
          {
            key: "f",
            style: { color: "#86B5F6", fontSize: "12px", marginBottom: "4px" },
          },
          formatHoverFrame(hFrame, fps, useFrameNumber),
        ),
        h(
          "div",
          { key: "v", style: { color: "#EAEAEA", fontSize: "12px" } },
          h("span", { style: { color: "#8F8D8B" } }, yAxisTitle + ": "),
          formatTooltipValue(hValue),
        ),
      ]);
    }

    // Transparent overlay for click/drag + hover — on top of everything
    children.push(
      h("rect", {
        key: "overlay",
        x: MARGIN.left,
        y: MARGIN.top,
        width: plotWidth,
        height: plotHeight,
        fill: "transparent",
        cursor: "crosshair",
        onMouseDown: handleMouseDown,
        onMouseMove: handleHover,
        onMouseLeave: handleHoverEnd,
      }),
    );

    return h(
      "div",
      { style: { position: "relative" } },
      h(
        "svg",
        {
          ref: svgRef,
          width: width,
          height: CHART_HEIGHT,
          style: { display: "block", userSelect: "none" },
        },
        children,
      ),
      tooltip,
    );
  }

  // ==========================================================
  // Component: LabelTimelineChart
  // Swim lane heatmap showing per-label detection counts.
  // ==========================================================
  function LabelTimelineChart(props) {
    var frames = props.frames;
    var labels = props.labels;
    var timeline = props.timeline;
    var colorKeyMap = props.colorKeyMap || null; // maps label → color key (for instance tracks)
    var currentFrame = props.currentFrame;
    var totalFrames = props.totalFrames;
    var onFrameSeek = props.onFrameSeek;
    var width = props.width;
    var useFrameNumber = props.useFrameNumber !== false;
    var fps = props.fps || 30;

    var _expanded = useState(false);
    var expanded = _expanded[0];
    var setExpanded = _expanded[1];

    var _hoverInfo = useState(null);
    var hoverInfo = _hoverInfo[0];
    var setHoverInfo = _hoverInfo[1];

    // Label filter: null = show all, array = selected labels
    var _labelFilter = useState(null);
    var labelFilter = _labelFilter[0];
    var setLabelFilter = _labelFilter[1];

    // Filter dropdown open state
    var _filterOpen = useState(false);
    var filterOpen = _filterOpen[0];
    var setFilterOpen = _filterOpen[1];

    var svgRef = useRef(null);
    var wrapRef = useRef(null);
    var filterBtnRef = useRef(null);

    if (!labels || labels.length === 0) {
      return h(
        Box,
        {
          sx: {
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            height: 200,
            bgcolor: "#18191A",
          },
        },
        h(Typography, { sx: { color: "#8F8D8B" } }, "No label data available"),
      );
    }

    // Toggle a label in the filter
    var handleFilterToggle = function (label) {
      setLabelFilter(function (prev) {
        if (!prev) {
          // Currently showing all → show all except this one
          return labels.filter(function (l) { return l !== label; });
        }
        var idx = prev.indexOf(label);
        if (idx >= 0) {
          var next = prev.filter(function (l) { return l !== label; });
          return next.length === 0 || next.length === labels.length ? null : next;
        }
        return prev.concat([label]);
      });
    };

    var filteredLabels = labelFilter
      ? labels.filter(function (l) { return labelFilter.indexOf(l) >= 0; })
      : labels;
    var visibleLabels = expanded ? filteredLabels : filteredLabels.slice(0, LT_DEFAULT_MAX_LABELS);
    var hiddenCount = filteredLabels.length - LT_DEFAULT_MAX_LABELS;
    var showExpander = !expanded && hiddenCount > 0;
    var showCollapser = expanded && filteredLabels.length > LT_DEFAULT_MAX_LABELS;

    var plotWidth = width - LT_MARGIN.left - LT_MARGIN.right;
    var heatmapHeight = visibleLabels.length * (LT_ROW_HEIGHT + LT_ROW_GAP);
    var expanderHeight = (showExpander || showCollapser) ? 24 : 0;
    var chartHeight = LT_MARGIN.top + heatmapHeight + expanderHeight + LT_MARGIN.bottom;

    if (plotWidth <= 0) return null;

    // Find per-label max count for opacity scaling
    // Each label is scaled against its own peak, so every row
    // independently shows where that label is most/least active
    var labelMax = {};
    for (var li = 0; li < visibleLabels.length; li++) {
      var lm = 1;
      var arr = timeline[visibleLabels[li]];
      if (arr) {
        for (var fi = 0; fi < arr.length; fi++) {
          if (arr[fi] > lm) lm = arr[fi];
        }
      }
      labelMax[visibleLabels[li]] = lm;
    }

    // Frame binning: when plotWidth / totalFrames < 2px
    var binSize = 1;
    var binnedFrameCount = frames.length;
    if (frames.length > 0 && plotWidth / frames.length < 2) {
      binSize = Math.ceil(frames.length / (plotWidth / 2));
      binnedFrameCount = Math.ceil(frames.length / binSize);
    }

    // Bin timeline data if needed
    var displayTimeline = timeline;
    if (binSize > 1) {
      displayTimeline = {};
      for (var bi = 0; bi < visibleLabels.length; bi++) {
        var lbl = visibleLabels[bi];
        var src = timeline[lbl] || [];
        var binned = [];
        for (var bj = 0; bj < src.length; bj += binSize) {
          var maxVal = 0;
          for (var bk = bj; bk < Math.min(bj + binSize, src.length); bk++) {
            if (src[bk] > maxVal) maxVal = src[bk];
          }
          binned.push(maxVal);
        }
        displayTimeline[lbl] = binned;
      }
    }

    var cellWidth = plotWidth / binnedFrameCount;

    // Scale function
    var xScale = function (frame) {
      return LT_MARGIN.left + ((frame - 1) / Math.max(totalFrames - 1, 1)) * plotWidth;
    };

    var frameFromMouseX = function (clientX, svgEl) {
      var rect = svgEl.getBoundingClientRect();
      var clickX = clientX - rect.left;
      if (clickX < LT_MARGIN.left) clickX = LT_MARGIN.left;
      if (clickX > width - LT_MARGIN.right) clickX = width - LT_MARGIN.right;
      var fraction = (clickX - LT_MARGIN.left) / plotWidth;
      var frame = Math.round(fraction * (totalFrames - 1)) + 1;
      return Math.max(1, Math.min(totalFrames, frame));
    };

    // Click + drag seeking (a plain handler: a hook here would run after the
    // early returns above and change the hook order)
    var handleMouseDown = function (e) {
      beginSeekDrag(e, svgRef.current, frameFromMouseX, onFrameSeek);
    };

    // Hover handler
    var handleHover = function (e) {
      if (!svgRef.current || !wrapRef.current) return;
      var wrapRect = wrapRef.current.getBoundingClientRect();
      var svgRect = svgRef.current.getBoundingClientRect();
      var mouseX = e.clientX - svgRect.left;
      var binIdx = Math.max(
        0,
        Math.min(binnedFrameCount - 1, Math.floor((mouseX - LT_MARGIN.left) / cellWidth)),
      );

      var entries = [];
      for (var ti = 0; ti < visibleLabels.length; ti++) {
        var hl = visibleLabels[ti];
        var val = displayTimeline[hl] ? (displayTimeline[hl][binIdx] || 0) : 0;
        if (val > 0) entries.push({ label: hl, count: val, color: labelColor(colorKeyMap ? colorKeyMap[hl] || hl : hl) });
      }

      if (entries.length === 0) {
        setHoverInfo(null);
        return;
      }

      var frameStart = binIdx * binSize + 1;
      var frameEnd = Math.min((binIdx + 1) * binSize, totalFrames);
      var hoverFrame = frameFromMouseX(e.clientX, svgRef.current);
      var frameLabel;
      if (useFrameNumber) {
        frameLabel = binSize > 1
          ? "Frames " + frameStart + "\u2013" + frameEnd
          : "Frame " + hoverFrame;
      } else {
        frameLabel = binSize > 1
          ? formatTimestampTick(frameStart, fps) + "\u2013" + formatTimestampTick(frameEnd, fps)
          : formatTimestamp(hoverFrame, fps);
      }

      setHoverInfo({
        x: e.clientX,
        y: e.clientY,
        frameLabel: frameLabel,
        entries: entries,
      });
    };

    var handleMouseLeave = function () {
      setHoverInfo(null);
    };

    // Build SVG children
    var children = [];

    // Background
    children.push(
      h("rect", {
        key: "bg",
        width: width,
        height: chartHeight,
        fill: "#18191A",
        rx: 6,
      }),
    );

    // Heatmap cells
    for (var ri = 0; ri < visibleLabels.length; ri++) {
      var lbl = visibleLabels[ri];
      var color = labelColor(colorKeyMap ? colorKeyMap[lbl] || lbl : lbl);
      var rowY = LT_MARGIN.top + ri * (LT_ROW_HEIGHT + LT_ROW_GAP);
      var vals = displayTimeline[lbl] || [];

      for (var ci = 0; ci < vals.length; ci++) {
        if (vals[ci] === 0) continue;
        var opacity = 0.2 + 0.8 * (vals[ci] / labelMax[lbl]);
        children.push(
          h("rect", {
            key: "c-" + ri + "-" + ci,
            x: LT_MARGIN.left + ci * cellWidth,
            y: rowY,
            width: Math.max(cellWidth - 0.5, 1),
            height: LT_ROW_HEIGHT,
            fill: color,
            opacity: opacity,
          }),
        );
      }

      // Color swatch
      children.push(
        h("rect", {
          key: "sw-" + ri,
          x: LT_MARGIN.left - 18,
          y: rowY + 3,
          width: 8,
          height: 8,
          fill: color,
          rx: 1,
        }),
      );

      // Label name (truncated with SVG title tooltip)
      var displayName = lbl.length > 16 ? lbl.substring(0, 15) + "\u2026" : lbl;
      children.push(
        h(
          "text",
          {
            key: "ln-" + ri,
            x: LT_MARGIN.left - 22,
            y: rowY + LT_ROW_HEIGHT / 2 + 4,
            fill: "#C1BFBD",
            fontSize: 11,
            textAnchor: "end",
            fontFamily: "monospace",
          },
          lbl.length > 16 ? h("title", null, lbl) : null,
          displayName,
        ),
      );
    }

    // Frame indicator (blue vertical line)
    if (currentFrame >= 1 && currentFrame <= totalFrames) {
      var cx = xScale(currentFrame);
      children.push(
        h("line", {
          key: "vline",
          x1: cx,
          y1: LT_MARGIN.top,
          x2: cx,
          y2: LT_MARGIN.top + heatmapHeight,
          stroke: "#86B5F6",
          strokeWidth: 2,
          opacity: 0.85,
        }),
      );
      children.push(
        h(
          "text",
          {
            key: "vlabel",
            x: cx,
            y: LT_MARGIN.top - 10,
            fill: "#86B5F6",
            fontSize: 14,
            fontWeight: "bold",
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          useFrameNumber ? "Frame " + currentFrame : formatTimestamp(currentFrame, fps),
        ),
      );
    }

    // X axis ticks
    var ltTicks = buildXTicks(totalFrames, 6);
    var xAxisY = LT_MARGIN.top + heatmapHeight + expanderHeight;
    var xTicks = ltTicks.ticks;
    for (var xi = 0; xi < xTicks.length; xi++) {
      children.push(
        h(
          "text",
          {
            key: "xl-" + xi,
            x: xScale(xTicks[xi]),
            y: xAxisY + 16,
            fill: "#8F8D8B",
            fontSize: 11,
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          formatTick(xTicks[xi], fps, ltTicks.step, useFrameNumber),
        ),
      );
    }

    // "Show N more…" expander / "Show less" collapser
    if (showExpander) {
      children.push(
        h(
          "text",
          {
            key: "expander",
            x: width / 2,
            y: LT_MARGIN.top + heatmapHeight + 18,
            fill: "#4FC3F7",
            fontSize: 12,
            textAnchor: "middle",
            fontFamily: "sans-serif",
            cursor: "pointer",
            onClick: function () {
              setExpanded(true);
            },
          },
          "Show " + hiddenCount + " more\u2026 \u25BC",
        ),
      );
    } else if (showCollapser) {
      children.push(
        h(
          "text",
          {
            key: "collapser",
            x: width / 2,
            y: LT_MARGIN.top + heatmapHeight + 18,
            fill: "#4FC3F7",
            fontSize: 12,
            textAnchor: "middle",
            fontFamily: "sans-serif",
            cursor: "pointer",
            onClick: function () {
              setExpanded(false);
            },
          },
          "Show less \u25B2",
        ),
      );
    }

    // Transparent overlay for click/drag + hover
    children.push(
      h("rect", {
        key: "overlay",
        x: LT_MARGIN.left,
        y: LT_MARGIN.top,
        width: plotWidth,
        height: heatmapHeight,
        fill: "transparent",
        cursor: "crosshair",
        onMouseDown: handleMouseDown,
        onMouseMove: handleHover,
        onMouseLeave: handleMouseLeave,
      }),
    );

    // Tooltip — rendered via portal to body so it floats above all charts
    var tooltip = null;
    if (hoverInfo) {
      var tipEl = h(
        "div",
        {
          style: {
            position: "fixed",
            left: hoverInfo.x + 12 + "px",
            top: hoverInfo.y - 10 + "px",
            backgroundColor: "rgba(0,0,0,0.92)",
            border: "1px solid #404040",
            borderRadius: "4px",
            padding: "6px 10px",
            pointerEvents: "none",
            zIndex: 99999,
            whiteSpace: "nowrap",
          },
        },
        h(
          "div",
          {
            style: {
              color: "#86B5F6",
              fontSize: "12px",
              fontFamily: "monospace",
              marginBottom: "4px",
            },
          },
          hoverInfo.frameLabel,
        ),
        hoverInfo.entries.map(function (entry, i) {
          return h(
            "div",
            {
              key: i,
              style: {
                display: "flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "11px",
                fontFamily: "monospace",
              },
            },
            h("span", {
              style: {
                display: "inline-block",
                width: "8px",
                height: "8px",
                backgroundColor: entry.color,
                borderRadius: "1px",
                flexShrink: 0,
              },
            }),
            h(
              "span",
              { style: { color: "#C1BFBD" } },
              entry.count + "\u00D7 " + entry.label,
            ),
          );
        }),
      );
      tooltip = window.ReactDOM.createPortal(tipEl, document.body);
    }

    // Filter bar
    var filterBar = h(
      "div",
      {
        style: {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          padding: "4px 8px",
          backgroundColor: "#111213",
          borderBottom: "1px solid #2A2A2A",
        },
      },
      h(
        "button",
        {
          ref: filterBtnRef,
          onClick: function () { setFilterOpen(function (v) { return !v; }); },
          style: {
            background: labelFilter ? "#1A2A3A" : "none",
            border: labelFilter ? "1px solid #4FC3F7" : "1px solid #404040",
            color: labelFilter ? "#4FC3F7" : "#8F8D8B",
            cursor: "pointer",
            padding: "2px 8px",
            fontSize: "11px",
            borderRadius: "3px",
            fontFamily: "sans-serif",
          },
        },
        "\u25BC Filter labels" + (labelFilter ? " (" + labelFilter.length + "/" + labels.length + ")" : ""),
      ),
      labelFilter
        ? h(
            "button",
            {
              onClick: function () { setLabelFilter(null); },
              style: {
                background: "none",
                border: "none",
                color: "#4FC3F7",
                cursor: "pointer",
                padding: "2px 6px",
                fontSize: "11px",
                fontFamily: "sans-serif",
              },
            },
            "Show all",
          )
        : null,
    );

    // Dropdown panel — rendered via portal to overlay other charts
    var filterDropdown = null;
    if (filterOpen && filterBtnRef.current) {
      var btnRect = filterBtnRef.current.getBoundingClientRect();
      filterDropdown = window.ReactDOM.createPortal(
        h(
          "div",
          {
            style: {
              position: "fixed",
              top: btnRect.bottom + 2 + "px",
              left: btnRect.left + "px",
              zIndex: 99999,
              backgroundColor: "#1E1F20",
              border: "1px solid #404040",
              borderRadius: "4px",
              padding: "6px 0",
              maxHeight: "300px",
              overflowY: "auto",
              minWidth: "220px",
              boxShadow: "0 4px 12px rgba(0,0,0,0.5)",
            },
          },
          // Select all / Clear all
          h(
            "div",
            {
              style: {
                display: "flex",
                gap: "12px",
                padding: "2px 12px 6px",
                borderBottom: "1px solid #333",
                marginBottom: "4px",
              },
            },
            h(
              "span",
              {
                onClick: function () { setLabelFilter(null); },
                style: { color: "#4FC3F7", fontSize: "11px", cursor: "pointer", fontFamily: "sans-serif" },
              },
              "Select all",
            ),
            h(
              "span",
              {
                onClick: function () { setLabelFilter([]); },
                style: { color: "#4FC3F7", fontSize: "11px", cursor: "pointer", fontFamily: "sans-serif" },
              },
              "Clear all",
            ),
          ),
          // Label checkboxes
          labels.map(function (lbl) {
            var isChecked = !labelFilter || labelFilter.indexOf(lbl) >= 0;
            return h(
              "label",
              {
                key: lbl,
                style: {
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  padding: "3px 12px",
                  cursor: "pointer",
                  fontSize: "11px",
                  fontFamily: "monospace",
                  color: isChecked ? "#C1BFBD" : "#666",
                },
                onMouseEnter: function (e) { e.currentTarget.style.backgroundColor = "#2A2A2A"; },
                onMouseLeave: function (e) { e.currentTarget.style.backgroundColor = "transparent"; },
              },
              h("input", {
                type: "checkbox",
                checked: isChecked,
                onChange: function () { handleFilterToggle(lbl); },
                style: { accentColor: labelColor(colorKeyMap ? colorKeyMap[lbl] || lbl : lbl), cursor: "pointer" },
              }),
              h("span", {
                style: {
                  display: "inline-block",
                  width: "8px",
                  height: "8px",
                  backgroundColor: labelColor(colorKeyMap ? colorKeyMap[lbl] || lbl : lbl),
                  borderRadius: "1px",
                  flexShrink: 0,
                  opacity: isChecked ? 1 : 0.3,
                },
              }),
              lbl,
            );
          }),
        ),
        document.body,
      );
    }

    return h(
      "div",
      { ref: wrapRef, style: { position: "relative" } },
      filterBar,
      h(
        "svg",
        {
          ref: svgRef,
          width: width,
          height: chartHeight,
          style: { display: "block", userSelect: "none" },
        },
        children,
      ),
      tooltip,
      filterDropdown,
    );
  }

  // ==========================================================
  // Component: EventChart (boolean)
  // Horizontal track showing colored segments where value is True.
  // Pure SVG, click/drag-to-seek, vertical frame indicator.
  // ==========================================================
  function EventChart(props) {
    var frames = props.frames;
    var segments = props.segments || [];
    var currentFrame = props.currentFrame;
    var totalFrames = props.totalFrames;
    var onFrameSeek = props.onFrameSeek;
    var width = props.width;
    var useFrameNumber = props.useFrameNumber !== false;
    var fps = props.fps || 30;
    var color = props.color || EVT_COLOR;
    var values = props.values || [];

    var svgRef = useRef(null);
    var _hover = useState(null);
    var hover = _hover[0];
    var setHover = _hover[1];

    var plotWidth = width - EVT_MARGIN.left - EVT_MARGIN.right;
    if (plotWidth <= 0) return null;

    var maxFrame = Math.max(totalFrames, 1);

    var xScale = function (frame) {
      return (
        EVT_MARGIN.left + ((frame - 1) / Math.max(maxFrame - 1, 1)) * plotWidth
      );
    };

    var frameFromMouseX = function (clientX, svgEl) {
      var rect = svgEl.getBoundingClientRect();
      var x = clientX - rect.left;
      if (x < EVT_MARGIN.left) x = EVT_MARGIN.left;
      if (x > width - EVT_MARGIN.right) x = width - EVT_MARGIN.right;
      var fraction = (x - EVT_MARGIN.left) / plotWidth;
      var frame = Math.round(fraction * (maxFrame - 1)) + 1;
      return Math.max(1, Math.min(maxFrame, frame));
    };

    var handleMouseDown = function (e) {
      beginSeekDrag(e, svgRef.current, frameFromMouseX, onFrameSeek);
    };

    var handleHover = function (e) {
      if (!svgRef.current) return;
      var frame = frameFromMouseX(e.clientX, svgRef.current);
      var idx = frames && frames.length ? nearestIndex(frames, frame) : -1;
      setHover({
        frame: idx >= 0 ? frames[idx] : frame,
        value: idx >= 0 ? values[idx] : null,
        x: e.clientX,
        y: e.clientY,
      });
    };

    var children = [];

    children.push(
      h("rect", {
        key: "bg",
        width: width,
        height: EVT_TOTAL_HEIGHT,
        fill: "#18191A",
        rx: 6,
      }),
    );

    // Empty/baseline track
    children.push(
      h("rect", {
        key: "baseline",
        x: EVT_MARGIN.left,
        y: EVT_MARGIN.top,
        width: plotWidth,
        height: EVT_TRACK_HEIGHT,
        fill: "#1E1F20",
        rx: 3,
      }),
    );

    // Segments where True
    for (var si = 0; si < segments.length; si++) {
      var seg = segments[si];
      var sx = xScale(seg.start);
      var ex = xScale(seg.end);
      // ensure minimum 2px width for visibility
      var segW = Math.max(ex - sx + (plotWidth / Math.max(maxFrame - 1, 1)), 2);
      children.push(
        h("rect", {
          key: "seg-" + si,
          x: sx,
          y: EVT_MARGIN.top,
          width: segW,
          height: EVT_TRACK_HEIGHT,
          fill: color,
          opacity: 0.85,
          rx: 2,
        }),
      );
    }

    // X axis tick labels
    var evTicks = buildXTicks(maxFrame, 8);
    var xTicks = evTicks.ticks;
    for (var xi = 0; xi < xTicks.length; xi++) {
      var xv = xTicks[xi];
      children.push(
        h(
          "text",
          {
            key: "xl-" + xi,
            x: xScale(xv),
            y: EVT_MARGIN.top + EVT_TRACK_HEIGHT + 18,
            fill: "#8F8D8B",
            fontSize: 12,
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          formatTick(xv, fps, evTicks.step, useFrameNumber),
        ),
      );
    }

    // Frame indicator
    if (currentFrame >= 1 && currentFrame <= maxFrame) {
      var cx = xScale(currentFrame);
      children.push(
        h("line", {
          key: "frameline",
          x1: cx,
          y1: EVT_MARGIN.top - 4,
          x2: cx,
          y2: EVT_MARGIN.top + EVT_TRACK_HEIGHT + 4,
          stroke: "#86B5F6",
          strokeWidth: 2,
        }),
      );
    }

    // Click overlay (transparent rect on top)
    children.push(
      h("rect", {
        key: "click",
        x: EVT_MARGIN.left,
        y: EVT_MARGIN.top - 4,
        width: plotWidth,
        height: EVT_TRACK_HEIGHT + 8,
        fill: "transparent",
        style: { cursor: "pointer" },
        onMouseDown: handleMouseDown,
        onMouseMove: handleHover,
        onMouseLeave: function () {
          setHover(null);
        },
      }),
    );

    var tooltip = null;
    if (hover) {
      var hv = hover.value;
      tooltip = hoverTooltip(hover.x, hover.y, [
        h(
          "div",
          {
            key: "f",
            style: { color: "#86B5F6", fontSize: "12px", marginBottom: "4px" },
          },
          formatHoverFrame(hover.frame, fps, useFrameNumber),
        ),
        h(
          "div",
          { key: "v", style: { color: "#EAEAEA", fontSize: "12px" } },
          hv === 1 ? "True" : hv === 0 ? "False" : "— (no value)",
        ),
      ]);
    }

    return h(
      "div",
      { style: { position: "relative" } },
      h(
        "svg",
        {
          ref: svgRef,
          width: width,
          height: EVT_TOTAL_HEIGHT,
          style: { display: "block", userSelect: "none" },
        },
        children,
      ),
      tooltip,
    );
  }

  // ==========================================================
  // Component: CaptionRibbon (string)
  // Horizontal ribbon with one colored segment per unique caption
  // run, plus a text strip below showing the caption at the
  // current frame. Hover tooltip shows the full segment text.
  // ==========================================================
  function CaptionRibbon(props) {
    var frames = props.frames;
    var values = props.values || [];
    var segments = props.segments || [];
    var currentFrame = props.currentFrame;
    var totalFrames = props.totalFrames;
    var onFrameSeek = props.onFrameSeek;
    var width = props.width;
    var useFrameNumber = props.useFrameNumber !== false;
    var fps = props.fps || 30;

    var _hover = useState(null);
    var hover = _hover[0];
    var setHover = _hover[1];
    var svgRef = useRef(null);

    var plotWidth = width - CAP_MARGIN.left - CAP_MARGIN.right;
    if (plotWidth <= 0) return null;

    var maxFrame = Math.max(totalFrames, 1);

    var xScale = function (frame) {
      return (
        CAP_MARGIN.left + ((frame - 1) / Math.max(maxFrame - 1, 1)) * plotWidth
      );
    };

    var frameFromMouseX = function (clientX, svgEl) {
      var rect = svgEl.getBoundingClientRect();
      var x = clientX - rect.left;
      if (x < CAP_MARGIN.left) x = CAP_MARGIN.left;
      if (x > width - CAP_MARGIN.right) x = width - CAP_MARGIN.right;
      var fraction = (x - CAP_MARGIN.left) / plotWidth;
      var frame = Math.round(fraction * (maxFrame - 1)) + 1;
      return Math.max(1, Math.min(maxFrame, frame));
    };

    var handleMouseDown = function (e) {
      beginSeekDrag(e, svgRef.current, frameFromMouseX, onFrameSeek);
    };

    // Resolve the caption at the current frame by linear scan.
    var currentText = "";
    for (var ci = 0; ci < segments.length; ci++) {
      var s = segments[ci];
      if (currentFrame >= s.start && currentFrame <= s.end) {
        currentText = String(s.value);
        break;
      }
    }

    var children = [];

    children.push(
      h("rect", {
        key: "bg",
        width: width,
        height: CAP_TOTAL_HEIGHT,
        fill: "#18191A",
        rx: 6,
      }),
    );

    // Empty/baseline ribbon
    children.push(
      h("rect", {
        key: "baseline",
        x: CAP_MARGIN.left,
        y: CAP_MARGIN.top,
        width: plotWidth,
        height: CAP_RIBBON_HEIGHT,
        fill: "#1E1F20",
        rx: 3,
      }),
    );

    // Caption segments
    for (var sgi = 0; sgi < segments.length; sgi++) {
      var seg = segments[sgi];
      var sx = xScale(seg.start);
      var ex = xScale(seg.end);
      var segW = Math.max(ex - sx + (plotWidth / Math.max(maxFrame - 1, 1)), 2);
      var col = labelColor(String(seg.value));
      children.push(
        h("rect", {
          key: "seg-" + sgi,
          x: sx,
          y: CAP_MARGIN.top,
          width: segW,
          height: CAP_RIBBON_HEIGHT,
          fill: col,
          opacity: 0.85,
          rx: 2,
          style: { cursor: "pointer" },
          onMouseEnter: (function (text) {
            return function () {
              setHover(text);
            };
          })(String(seg.value)),
          onMouseLeave: function () {
            setHover(null);
          },
        }),
      );
    }

    // X axis tick labels (under ribbon)
    var capTicksY = CAP_MARGIN.top + CAP_RIBBON_HEIGHT + 14;
    var capTicks = buildXTicks(maxFrame, 8);
    var xTicks = capTicks.ticks;
    for (var xi = 0; xi < xTicks.length; xi++) {
      var xv = xTicks[xi];
      children.push(
        h(
          "text",
          {
            key: "xl-" + xi,
            x: xScale(xv),
            y: capTicksY,
            fill: "#8F8D8B",
            fontSize: 11,
            textAnchor: "middle",
            fontFamily: "monospace",
          },
          formatTick(xv, fps, capTicks.step, useFrameNumber),
        ),
      );
    }

    // Text strip background
    var stripY = CAP_MARGIN.top + CAP_RIBBON_HEIGHT + 18;
    children.push(
      h("rect", {
        key: "stripbg",
        x: CAP_MARGIN.left,
        y: stripY,
        width: plotWidth,
        height: CAP_TEXT_STRIP_HEIGHT - 4,
        fill: "#1E1F20",
        rx: 3,
      }),
    );

    // Current-frame caption text (foreignObject for native ellipsis on overflow)
    children.push(
      h(
        "foreignObject",
        {
          key: "stripfo",
          x: CAP_MARGIN.left + 8,
          y: stripY + 4,
          width: Math.max(plotWidth - 16, 0),
          height: CAP_TEXT_STRIP_HEIGHT - 12,
        },
        h(
          "div",
          {
            xmlns: "http://www.w3.org/1999/xhtml",
            style: {
              color: currentText ? "#EAEAEA" : "#8F8D8B",
              fontSize: "13px",
              fontFamily: "system-ui, sans-serif",
              fontStyle: currentText ? "normal" : "italic",
              lineHeight: "1.3",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              width: "100%",
            },
            title: currentText || "",
          },
          currentText || "(no caption at this frame)",
        ),
      ),
    );

    // Frame indicator (over ribbon)
    if (currentFrame >= 1 && currentFrame <= maxFrame) {
      var cx = xScale(currentFrame);
      children.push(
        h("line", {
          key: "frameline",
          x1: cx,
          y1: CAP_MARGIN.top - 4,
          x2: cx,
          y2: CAP_MARGIN.top + CAP_RIBBON_HEIGHT + 4,
          stroke: "#86B5F6",
          strokeWidth: 2,
        }),
      );
    }

    // Click overlay covering ribbon area only (so text strip stays selectable)
    children.push(
      h("rect", {
        key: "click",
        x: CAP_MARGIN.left,
        y: CAP_MARGIN.top - 4,
        width: plotWidth,
        height: CAP_RIBBON_HEIGHT + 8,
        fill: "transparent",
        style: { cursor: "pointer" },
        onMouseDown: handleMouseDown,
      }),
    );

    var svgEl = h(
      "svg",
      {
        ref: svgRef,
        width: width,
        height: CAP_TOTAL_HEIGHT,
        style: { display: "block" },
      },
      children,
    );

    // Hover tooltip (positioned absolutely above the ribbon)
    var tooltip = null;
    if (hover) {
      tooltip = h(
        Box,
        {
          sx: {
            position: "absolute",
            top: -2,
            left: "50%",
            transform: "translateX(-50%)",
            bgcolor: "rgba(20, 20, 20, 0.95)",
            color: "#EAEAEA",
            border: "1px solid #404040",
            borderRadius: "4px",
            padding: "6px 10px",
            fontSize: "12px",
            maxWidth: "80%",
            zIndex: 10,
            pointerEvents: "none",
            whiteSpace: "normal",
            wordBreak: "break-word",
          },
        },
        hover,
      );
    }

    return h(
      Box,
      { sx: { position: "relative" } },
      svgEl,
      tooltip,
    );
  }

  // ==========================================================
  // Component: ChartCard
  // Wraps a single chart with header (label + action buttons)
  // and handles loading/error/data states.
  // ==========================================================
  var CARD_BTN_STYLE = {
    background: "none",
    border: "none",
    color: "#8F8D8B",
    cursor: "pointer",
    padding: "2px 6px",
    fontSize: "12px",
    lineHeight: "1",
    borderRadius: "3px",
    fontFamily: "sans-serif",
  };

  function ChartCard(props) {
    var field = props.field;
    var chartType = props.chartType || "count";
    var label = props.label;
    var data = props.data;
    var loading = props.loading;
    var error = props.error;
    var chartIndex = props.chartIndex;
    var totalCharts = props.totalCharts;
    var onRemove = props.onRemove;
    var onMoveUp = props.onMoveUp;
    var onMoveDown = props.onMoveDown;
    var currentFrame = props.currentFrame;
    var totalFrames = props.totalFrames;
    var onFrameSeek = props.onFrameSeek;
    var width = props.width;
    var useFrameNumber = props.useFrameNumber !== false;
    var fps = props.fps || 30;

    var placeholderHeight;
    if (chartType === "labels") {
      placeholderHeight = 200;
    } else if (chartType === "event") {
      placeholderHeight = EVT_TOTAL_HEIGHT;
    } else if (chartType === "caption") {
      placeholderHeight = CAP_TOTAL_HEIGHT;
    } else {
      placeholderHeight = CHART_HEIGHT;
    }

    var body;
    if (loading) {
      body = h(
        Box,
        {
          sx: {
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: placeholderHeight,
            bgcolor: "#18191A",
            gap: 1,
          },
        },
        h(CircularProgress, { size: 28, sx: { color: "#FF6D04" } }),
        h(
          Typography,
          { variant: "body2", sx: { color: "#8F8D8B" } },
          "Loading " + field + "\u2026",
        ),
      );
    } else if (error) {
      body = h(
        Box,
        {
          sx: {
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: placeholderHeight,
            bgcolor: "#18191A",
            gap: 1,
          },
        },
        h(
          Typography,
          { sx: { color: "#FF6767", fontSize: "13px" } },
          "Error: " + error,
        ),
      );
    } else if (chartType === "tracks" && data && data.tracks) {
      body = h(LabelTimelineChart, {
        frames: data.frames,
        labels: data.track_names,
        timeline: data.tracks,
        colorKeyMap: data.track_labels,
        currentFrame: currentFrame,
        totalFrames: totalFrames,
        onFrameSeek: onFrameSeek,
        width: width,
        useFrameNumber: useFrameNumber,
        fps: fps,
      });
    } else if (chartType === "event" && data && data.segments) {
      body = h(EventChart, {
        frames: data.frames,
        values: data.values,
        segments: data.segments,
        currentFrame: currentFrame,
        totalFrames: totalFrames,
        onFrameSeek: onFrameSeek,
        width: width,
        useFrameNumber: useFrameNumber,
        fps: fps,
      });
    } else if (chartType === "caption" && data && data.segments) {
      body = h(CaptionRibbon, {
        frames: data.frames,
        values: data.values,
        segments: data.segments,
        currentFrame: currentFrame,
        totalFrames: totalFrames,
        onFrameSeek: onFrameSeek,
        width: width,
        useFrameNumber: useFrameNumber,
        fps: fps,
      });
    } else if (chartType === "labels" && data && data.timeline) {
      body = h(LabelTimelineChart, {
        frames: data.frames,
        labels: data.labels,
        timeline: data.timeline,
        currentFrame: currentFrame,
        totalFrames: totalFrames,
        onFrameSeek: onFrameSeek,
        width: width,
        useFrameNumber: useFrameNumber,
        fps: fps,
      });
    } else if (data && data.frames && data.frames.length > 0) {
      body = h(SVGChart, {
        frames: data.frames,
        counts: data.counts,
        currentFrame: currentFrame,
        totalFrames: totalFrames,
        onFrameSeek: onFrameSeek,
        width: width,
        yAxisTitle: label,
        useFrameNumber: useFrameNumber,
        fps: fps,
      });
    } else {
      body = h(
        Box,
        {
          sx: {
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            height: placeholderHeight,
            bgcolor: "#18191A",
          },
        },
        h(
          Typography,
          { sx: { color: "#8F8D8B" } },
          "No data available for this field",
        ),
      );
    }

    return h(
      "div",
      {
        style: {
          marginBottom: "4px",
          borderRadius: "6px",
          overflow: "hidden",
          backgroundColor: "#18191A",
        },
      },
      // Header bar
      h(
        "div",
        {
          style: {
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "4px 8px",
            backgroundColor: "#111213",
            borderBottom: "1px solid #2A2A2A",
          },
        },
        h(
          "span",
          {
            style: {
              color: "#C1BFBD",
              fontSize: "12px",
              fontFamily: "monospace",
            },
          },
          label,
        ),
        h(
          "div",
          { style: { display: "flex", gap: "2px" } },
          // Move up
          h(
            "button",
            {
              onClick: function () { onMoveUp(chartIndex); },
              disabled: chartIndex === 0,
              style: Object.assign(
                {},
                CARD_BTN_STYLE,
                chartIndex === 0 ? { opacity: 0.3, cursor: "default" } : {},
              ),
              title: "Move up",
            },
            "\u25B2",
          ),
          // Move down
          h(
            "button",
            {
              onClick: function () { onMoveDown(chartIndex); },
              disabled: chartIndex === totalCharts - 1,
              style: Object.assign(
                {},
                CARD_BTN_STYLE,
                chartIndex === totalCharts - 1 ? { opacity: 0.3, cursor: "default" } : {},
              ),
              title: "Move down",
            },
            "\u25BC",
          ),
          // Remove
          h(
            "button",
            {
              onClick: function () { onRemove(chartIndex); },
              style: Object.assign({}, CARD_BTN_STYLE, { color: "#FF6767" }),
              title: "Remove chart",
            },
            "\u2715",
          ),
        ),
      ),
      // Body
      body,
    );
  }

  // ==========================================================
  // Main Panel Component
  // ==========================================================
  function DetectionCountPlotPanel() {
    // --- Multi-chart state ---
    var _charts = useState([]);
    var charts = _charts[0];
    var setCharts = _charts[1];

    var _chartStatus = useState({});
    var chartStatus = _chartStatus[0];
    var setChartStatus = _chartStatus[1];

    var dataStoreRef = useRef({});

    // --- Load queue ---
    var loadQueueRef = useRef([]);
    var loadingFieldRef = useRef(null);
    var processedResultRef = useRef(null);
    var nextIdRef = useRef(1);
    var datasetNameRef = useRef("");

    // --- Field discovery state ---
    var _fields = useState([]);
    var fields = _fields[0];
    var setFields = _fields[1];

    var _fieldsLoading = useState(true);
    var fieldsLoading = _fieldsLoading[0];
    var setFieldsLoading = _fieldsLoading[1];

    var _width = useState(800);
    var containerWidth = _width[0];
    var setContainerWidth = _width[1];

    var containerRef = useRef(null);
    var prevSampleRef = useRef(null);

    // --- Recoil state ---
    var modalSampleId;
    try {
      modalSampleId = useRecoilValue(fos.modalSampleId);
    } catch (e) {
      console.warn(LOG_PREFIX, "fos.modalSampleId failed, trying fallback", e);
      modalSampleId = null;
    }

    // --- Carousel navigation: set modal sample to navigate carousel ---
    var setModalSample = useSetRecoilState(fos.modalSelector);

    // --- Video state ---
    // Read "Use frame number" setting — combines app config default with
    // runtime checkbox override from savedLookerOptions (same merge logic
    // as FiftyOne's lookerOptions selector in looker.ts)
    var useFrameNumberSetting = true;
    try {
      var configVal = useFrameNumberSelector
        ? useRecoilValue(useFrameNumberSelector)
        : true;
      var savedOpts = fos.savedLookerOptions
        ? useRecoilValue(fos.savedLookerOptions)
        : {};
      useFrameNumberSetting = (savedOpts && savedOpts.useFrameNumber !== undefined)
        ? savedOpts.useFrameNumber
        : configVal;
    } catch (e) {
      // Fallback: default to frame numbers if atoms not available
    }

    var videoState = useVideoState();
    var frameNumber = videoState.frameNumber;
    var playing = videoState.playing;
    var modalLooker = videoState.modalLooker;
    var isImaVid = videoState.isImaVid;
    var isDynamicGroup = videoState.isDynamicGroup;
    var isCarousel = videoState.isCarousel;
    var setDynamicGroupIndex = videoState.setDynamicGroupIndex;
    var setImaVidFrameNumber = videoState.setImaVidFrameNumber;
    var isNative = videoState.isNative;
    var syncStatus = videoState.syncStatus;

    // --- Sync notice (fail loudly instead of silently doing nothing) ---
    var _notice = useState(null);
    var seekNotice = _notice[0];
    var setSeekNotice = _notice[1];
    var seekReport = React.useMemo(
      function () {
        return tdpMakeReport(setSeekNotice);
      },
      [setSeekNotice],
    );
    // Clear stale notices when the open sample changes.
    useEffect(
      function () {
        setSeekNotice(null);
        tdpResetWarnDedupe();
      },
      [videoState.openSampleId],
    );

    // --- Carousel mode state ---
    var _carouselFrame = useState(1);
    var carouselFrame = _carouselFrame[0];
    var setCarouselFrame = _carouselFrame[1];
    var sampleIdToFrame = useRef(null);
    var frameToSampleId = useRef(null);

    // --- Operator executors ---
    var fieldsExecutor = null;
    var dataExecutor = null;
    if (foo && typeof foo.useOperatorExecutor === "function") {
      fieldsExecutor = foo.useOperatorExecutor(
        "@mgustineli/temporal-detection/get_temporal_fields",
      );
      dataExecutor = foo.useOperatorExecutor(
        "@mgustineli/temporal-detection/get_frame_values",
      );
    } else {
      console.error(
        LOG_PREFIX,
        "foo.useOperatorExecutor not available — cannot load data",
      );
    }

    // --- Python operators available? ---
    // An executor whose operator isn't in the App's operator list reports
    // loadResult "NOT_FOUND", and calling execute() on it makes the hook
    // throw on the next render, which takes the whole panel down. That
    // happens for a minute or so right after the plugin is installed or
    // updated: the JS is served at once, the Python operators register a
    // little later. So never execute until both are found, and meanwhile
    // re-fetch the operator list (no page reload needed).
    var operatorsReady =
      tdpExecutorReady(fieldsExecutor) && tdpExecutorReady(dataExecutor);

    var refreshOperators = USE_REFRESH_OPERATORS
      ? foo.useRefreshOperators()
      : null;
    var datasetName = null;
    try {
      datasetName = fos.datasetName ? useRecoilValue(fos.datasetName) : null;
    } catch (e) {}
    var datasetHeadName = null;
    try {
      datasetHeadName = fos.datasetHeadName
        ? useRecoilValue(fos.datasetHeadName)
        : null;
    } catch (e) {}

    var _opAttempts = useState(0);
    var opAttempts = _opAttempts[0];
    var setOpAttempts = _opAttempts[1];
    var opRetrying =
      !operatorsReady &&
      !!refreshOperators &&
      !!datasetName &&
      opAttempts < TDP_OPERATOR_RETRY_DELAYS_MS.length;

    useEffect(
      function () {
        if (!opRetrying) return;
        var cancelled = false;
        var timer = setTimeout(function () {
          Promise.resolve()
            .then(function () {
              return refreshOperators(datasetName, datasetHeadName || undefined);
            })
            .catch(function () {})
            .then(function () {
              // re-render: the executors re-resolve their operators
              if (!cancelled) setOpAttempts(function (n) { return n + 1; });
            });
        }, TDP_OPERATOR_RETRY_DELAYS_MS[opAttempts]);
        return function () {
          cancelled = true;
          clearTimeout(timer);
        };
      },
      [opRetrying, opAttempts, datasetName, datasetHeadName],
    );

    useEffect(
      function () {
        if (operatorsReady && opAttempts > 0) {
          console.log(LOG_PREFIX, "Operators available after", opAttempts, "refresh(es)");
        }
      },
      [operatorsReady],
    );

    // --- Process queue: load fields one at a time ---
    var processQueue = function () {
      if (loadingFieldRef.current) return;
      if (loadQueueRef.current.length === 0) return;
      if (!dataExecutor || !modalSampleId || !operatorsReady) return;

      var entry = loadQueueRef.current.shift();
      var key = chartKey(entry.field, entry.type);
      loadingFieldRef.current = key;

      setChartStatus(function (prev) {
        var next = Object.assign({}, prev);
        next[key] = { loading: true, error: null };
        return next;
      });

      console.log(LOG_PREFIX, "Loading field", entry.field, "mode", entry.type);
      dataExecutor.execute({
        sample_id: modalSampleId,
        field: entry.field,
        mode: entry.type || "count",
      });
    };
    var processQueueRef = useRef(processQueue);
    processQueueRef.current = processQueue;

    // --- Dynamic group guard ---
    var groupDataLoadedRef = useRef(false);

    // --- Load fields when sample changes (once the operators are there) ---
    useEffect(
      function () {
        if (!modalSampleId || !fieldsExecutor || !operatorsReady) return;

        // Dynamic group: only load once; subsequent sample changes are
        // from chart-click navigation within the same group.
        if (isDynamicGroup && groupDataLoadedRef.current) return;

        if (modalSampleId === prevSampleRef.current) return;
        prevSampleRef.current = modalSampleId;

        setFieldsLoading(true);

        // Clear data cache and queue
        dataStoreRef.current = {};
        sampleIdToFrame.current = null;
        frameToSampleId.current = null;
        loadQueueRef.current = [];
        loadingFieldRef.current = null;
        processedResultRef.current = null;

        console.log(LOG_PREFIX, "Discovering fields for sample", modalSampleId);
        fieldsExecutor.execute({ sample_id: modalSampleId });
      },
      [modalSampleId, operatorsReady],
    );

    // --- Watch fields result → initialize charts → queue data loads ---
    useEffect(
      function () {
        if (!fieldsExecutor) return;
        if (fieldsExecutor.isExecuting) return;

        if (fieldsExecutor.error) {
          setFieldsLoading(false);
          return;
        }

        var result = fieldsExecutor.result;
        if (!result) return;

        var payload = result.result || result;

        if (payload.error) {
          setFieldsLoading(false);
          return;
        }

        if (!payload.fields || payload.fields.length === 0) {
          setFields([]);
          setFieldsLoading(false);
          return;
        }

        setFields(payload.fields);
        setFieldsLoading(false);

        // Store dataset name for localStorage key
        if (payload.dataset_name) {
          datasetNameRef.current = payload.dataset_name;
        }

        var availablePaths = payload.fields.map(function (f) { return f.path; });
        var initialEntries = null;

        // 1. If we already have charts (sample change), keep them filtered
        if (charts.length > 0) {
          var surviving = charts.filter(function (c) {
            return availablePaths.indexOf(c.field) >= 0;
          });
          if (surviving.length > 0) {
            initialEntries = surviving.map(function (c) {
              return { field: c.field, type: c.type || "count" };
            });
          }
        }

        // 2. Try localStorage
        if (!initialEntries) {
          var saved = loadChartFields(datasetNameRef.current);
          if (saved && saved.length > 0) {
            var valid = saved.filter(function (e) {
              return availablePaths.indexOf(e.field) >= 0;
            });
            if (valid.length > 0) {
              initialEntries = valid;
            }
          }
        }

        // 3. Default: prefer labels type for first label-capable field
        if (!initialEntries) {
          var defaultEntry = null;
          for (var i = 0; i < payload.fields.length; i++) {
            if (payload.fields[i].path === "detections.detections" && payload.fields[i].has_labels) {
              defaultEntry = { field: "detections.detections", type: "labels" };
              break;
            }
          }
          if (!defaultEntry) {
            for (var i = 0; i < payload.fields.length; i++) {
              if (payload.fields[i].has_labels) {
                defaultEntry = { field: payload.fields[i].path, type: "labels" };
                break;
              }
            }
          }
          if (!defaultEntry) {
            defaultEntry = { field: payload.fields[0].path, type: "count" };
          }
          initialEntries = [defaultEntry];
        }

        // Create chart entries
        nextIdRef.current = 1;
        var newCharts = initialEntries.map(function (e) {
          return { id: nextIdRef.current++, field: e.field, type: e.type || "count" };
        });
        setCharts(newCharts);

        // Initialize status and queue all for loading
        var statusInit = {};
        for (var si = 0; si < initialEntries.length; si++) {
          var sKey = chartKey(initialEntries[si].field, initialEntries[si].type);
          statusInit[sKey] = { loading: true, error: null };
        }
        setChartStatus(statusInit);

        loadQueueRef.current = initialEntries.map(function (e) {
          return { field: e.field, type: e.type || "count" };
        });
        setTimeout(function () {
          processQueueRef.current();
        }, 0);
      },
      [
        fieldsExecutor && fieldsExecutor.isExecuting,
        fieldsExecutor && fieldsExecutor.result,
      ],
    );

    // --- Watch data result → stash in cache → advance queue ---
    useEffect(
      function () {
        if (!dataExecutor) return;
        if (dataExecutor.isExecuting) return;

        var result = dataExecutor.result;
        if (!result || result === processedResultRef.current) return;
        processedResultRef.current = result;

        var key = loadingFieldRef.current;
        if (!key) return;

        var payload = result.result || result;
        var stashOk = false;

        if (dataExecutor.error) {
          setChartStatus(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = { loading: false, error: String(dataExecutor.error) };
            return next;
          });
        } else if (payload.error) {
          setChartStatus(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = { loading: false, error: payload.error };
            return next;
          });
        } else if (payload.tracks) {
          // Instance track data
          dataStoreRef.current[key] = {
            frames: payload.frames,
            track_names: payload.track_names,
            tracks: payload.tracks,
            track_labels: payload.track_labels,
            fps: payload.fps,
            total_frames: payload.total_frames,
          };
          stashOk = true;
          console.log(LOG_PREFIX, "Loaded", payload.track_names.length, "instance tracks for", key);
        } else if (payload.timeline) {
          // Label timeline data
          dataStoreRef.current[key] = {
            frames: payload.frames,
            labels: payload.labels,
            timeline: payload.timeline,
            fps: payload.fps,
            total_frames: payload.total_frames,
          };
          stashOk = true;
          console.log(LOG_PREFIX, "Loaded label timeline for", key);
        } else if (payload.segments) {
          // Event (bool) or caption (string) segment data
          dataStoreRef.current[key] = {
            frames: payload.frames,
            values: payload.values,
            segments: payload.segments,
            fps: payload.fps,
            total_frames: payload.total_frames,
          };
          stashOk = true;
          console.log(LOG_PREFIX, "Loaded", payload.segments.length, "segments for", key);
        } else if (payload.frames && payload.values) {
          // Count data
          dataStoreRef.current[key] = {
            frames: payload.frames,
            counts: payload.values,
            fps: payload.fps,
            total_frames: payload.total_frames,
          };
          stashOk = true;
          console.log(LOG_PREFIX, "Loaded", payload.frames.length, "frames for", key);
        }

        if (stashOk) {
          // Build sample ID ↔ frame number mappings (from first chart with sample_ids)
          if (
            payload.sample_ids &&
            payload.sample_ids.length > 0 &&
            !sampleIdToFrame.current
          ) {
            var s2f = {};
            var f2s = {};
            for (var mi = 0; mi < payload.sample_ids.length; mi++) {
              var mFrame = payload.frames[mi] || mi + 1;
              s2f[payload.sample_ids[mi]] = mFrame;
              f2s[mFrame] = payload.sample_ids[mi];
            }
            sampleIdToFrame.current = s2f;
            frameToSampleId.current = f2s;
            if (isCarousel && modalSampleId && s2f[modalSampleId]) {
              setCarouselFrame(s2f[modalSampleId]);
            }
          }

          if (isDynamicGroup) {
            groupDataLoadedRef.current = true;
          }

          setChartStatus(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = { loading: false, error: null };
            return next;
          });
        }

        loadingFieldRef.current = null;

        // Process next in queue
        setTimeout(function () {
          processQueueRef.current();
        }, 0);
      },
      [
        dataExecutor && dataExecutor.isExecuting,
        dataExecutor && dataExecutor.result,
      ],
    );

    // --- Carousel → Chart sync: watch modalSampleId changes ---
    useEffect(
      function () {
        if (!isCarousel || !modalSampleId || !sampleIdToFrame.current) return;
        var frame = sampleIdToFrame.current[modalSampleId];
        if (frame !== undefined) {
          setCarouselFrame(frame);
        }
      },
      [modalSampleId, isCarousel],
    );

    // --- Container resize ---
    useEffect(function () {
      if (!containerRef.current) return;
      var obs = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          setContainerWidth(entries[i].contentRect.width);
        }
      });
      obs.observe(containerRef.current);
      return function () {
        obs.disconnect();
      };
    }, []);

    // --- Save charts to localStorage when they change ---
    useEffect(
      function () {
        if (datasetNameRef.current) {
          saveChartFields(datasetNameRef.current, charts);
        }
      },
      [charts],
    );

    // --- Add chart handler ---
    var handleAddChart = useCallback(
      function (e) {
        var rawValue = e.target.value;
        if (!rawValue) return;
        e.target.value = "";

        var lastColon = rawValue.lastIndexOf(":");
        var newField = rawValue.substring(0, lastColon);
        var newType = rawValue.substring(lastColon + 1);
        var key = chartKey(newField, newType);

        setCharts(function (prev) {
          return prev.concat([{ id: nextIdRef.current++, field: newField, type: newType }]);
        });

        if (dataStoreRef.current[key]) {
          // Already cached — mark as loaded
          setChartStatus(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = { loading: false, error: null };
            return next;
          });
        } else {
          // Queue for loading
          loadQueueRef.current.push({ field: newField, type: newType });
          setChartStatus(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = { loading: true, error: null };
            return next;
          });
          setTimeout(function () {
            processQueueRef.current();
          }, 0);
        }
      },
      [],
    );

    // --- Remove chart handler ---
    var handleRemoveChart = useCallback(function (index) {
      setCharts(function (prev) {
        return prev.filter(function (_, i) {
          return i !== index;
        });
      });
    }, []);

    // --- Move handlers ---
    var handleMoveUp = useCallback(function (index) {
      if (index <= 0) return;
      setCharts(function (prev) {
        var next = prev.slice();
        var temp = next[index - 1];
        next[index - 1] = next[index];
        next[index] = temp;
        return next;
      });
    }, []);

    var handleMoveDown = useCallback(function (index) {
      setCharts(function (prev) {
        if (index >= prev.length - 1) return prev;
        var next = prev.slice();
        var temp = next[index + 1];
        next[index + 1] = next[index];
        next[index] = temp;
        return next;
      });
    }, []);

    // --- Display frame rate (timestamps only; seeking needs no fps) ---
    // Prefer the App's own value — it is exactly what the looker uses as
    // config.frameRate — and fall back to the Python operator's metadata.
    var appFrameRate = null;
    try {
      if (window.recoil && window.recoil.useRecoilValueLoadable && fos.modalSample) {
        var msL = window.recoil.useRecoilValueLoadable(fos.modalSample);
        if (msL && msL.state === "hasValue" && msL.contents) {
          appFrameRate = msL.contents.frameRate || null;
        }
      }
    } catch (e) {}

    var pyFps = 30;
    for (var fi = 0; fi < charts.length; fi++) {
      var fData = dataStoreRef.current[chartKey(charts[fi].field, charts[fi].type)];
      if (fData) {
        pyFps = fData.fps || 30;
        break;
      }
    }
    var displayFps = appFrameRate || pyFps;

    // `scrubbing`: true while a click/drag is down, false on its release.
    var handleFrameSeek = useCallback(
      function (frame, scrubbing) {
        if (HAS_CLOCK) {
          // 2.26+: one path for native video and dynamic groups
          tdpClockSeek(frame, scrubbing);
          return;
        }
        // The looker paths below seek on every move; the release adds nothing.
        if (scrubbing === false) return;
        if (isDynamicGroup && isImaVid) {
          // Video mode: dispatch timeline event (handles canvas, jotai atoms, and resume point)
          seekImaVidToFrame(frame);
        } else if (isCarousel) {
          // Carousel mode: navigate via modalSelector
          var targetSampleId =
            frameToSampleId.current && frameToSampleId.current[frame];
          if (targetSampleId && setModalSample) {
            setModalSample(function (current) {
              return current
                ? Object.assign({}, current, { id: targetSampleId })
                : current;
            });
          }
          setCarouselFrame(frame);
        } else if (isDynamicGroup) {
          // Pagination mode: navigate via group element index
          setDynamicGroupIndex(frame - 1);
        } else if (isImaVid) {
          // ImaVid (non-dynamic-group)
          seekImaVidToFrame(frame);
        } else {
          // Native video — validated looker + updater(), never currentTime.
          seekNativeVideoToFrame(frame, seekReport);
        }
      },
      [isDynamicGroup, isCarousel, isImaVid, setDynamicGroupIndex, setModalSample, seekReport],
    );

    // --- Derive display info from first loaded chart ---
    // On 2.26+ the clock can count one frame more than the data (a 119-frame
    // clip plays as 120); span the larger so the playhead never drops off.
    var clockTotalFrames = videoState.clockTotalFrames || 0;
    var firstData = null;
    var statusTotalFrames = clockTotalFrames;
    for (var di = 0; di < charts.length; di++) {
      var dd = dataStoreRef.current[chartKey(charts[di].field, charts[di].type)];
      if (dd) {
        firstData = dd;
        statusTotalFrames = Math.max(
          dd.total_frames || dd.frames.length,
          clockTotalFrames,
        );
        break;
      }
    }
    var effectiveFrame = isCarousel ? carouselFrame : frameNumber;

    // --- Sync status → user-visible notice ---
    // A seek failure (seekNotice) outranks a passive read-side status.
    var syncNoticeText = null;
    if (seekNotice) {
      syncNoticeText = seekNotice.text;
    } else if (isNative && syncStatus === "unsupported-surface") {
      syncNoticeText = TDP_HINTS.ANNOTATE_SURFACE;
    } else if (isNative && syncStatus === "waiting") {
      syncNoticeText = "Waiting for the video player…";
    } else if (isNative && syncStatus === "no-looker") {
      syncNoticeText = TDP_HINTS.LOOKER_NULL;
    }

    // --- Render: plugin operators not (yet) available on the server ---
    if (!operatorsReady && fieldsExecutor && dataExecutor) {
      return h(
        Box,
        {
          ref: containerRef,
          sx: {
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: CHART_HEIGHT,
            bgcolor: "#18191A",
            borderRadius: 1.5,
            gap: 2,
            px: 4,
            textAlign: "center",
          },
        },
        opRetrying
          ? h(CircularProgress, { size: 36, sx: { color: "#FF6D04" } })
          : null,
        h(
          Typography,
          { variant: "body2", sx: { color: "#C1BFBD", maxWidth: 520 } },
          opRetrying
            ? "Waiting for the plugin's operators on the server…"
            : "The plugin's operators aren't available to you on this deployment yet.",
        ),
        h(
          Typography,
          { variant: "body2", sx: { color: "#8F8D8B", fontSize: "12px", maxWidth: 520 } },
          opRetrying
            ? "This takes up to a minute right after the plugin is installed or updated."
            : "Right after the plugin is installed or updated this clears within a minute: retry, or reload the page. " +
              "If it persists, an admin can check in Settings → Plugins that the plugin and its operators are enabled for your role.",
        ),
        !opRetrying
          ? h(
              "button",
              {
                onClick: function () {
                  if (USE_REFRESH_OPERATORS && datasetName) setOpAttempts(0);
                  else window.location.reload();
                },
                style: Object.assign({}, CARD_BTN_STYLE, {
                  border: "1px solid #404040",
                  padding: "4px 12px",
                  color: "#C1BFBD",
                }),
              },
              USE_REFRESH_OPERATORS && datasetName ? "Retry" : "Reload the page to retry",
            )
          : null,
      );
    }

    // --- Render: Field discovery loading ---
    if (fieldsLoading) {
      return h(
        Box,
        {
          ref: containerRef,
          sx: {
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            height: CHART_HEIGHT,
            bgcolor: "#18191A",
            borderRadius: 1.5,
            gap: 2,
          },
        },
        h(CircularProgress, { size: 36, sx: { color: "#FF6D04" } }),
        h(
          Typography,
          { variant: "body2", sx: { color: "#8F8D8B" } },
          "Discovering fields\u2026",
        ),
      );
    }

    // --- Render: No fields ---
    if (fields.length === 0) {
      return h(
        Box,
        {
          ref: containerRef,
          sx: {
            padding: 3,
            bgcolor: "#18191A",
            borderRadius: 1.5,
            textAlign: "center",
          },
        },
        h(
          Typography,
          { sx: { color: "#8F8D8B" } },
          "No plottable fields found for this sample",
        ),
      );
    }

    // --- Build "Add chart" options (fields not already in charts) ---
    var usedKeys = {};
    for (var ui = 0; ui < charts.length; ui++) {
      usedKeys[chartKey(charts[ui].field, charts[ui].type)] = true;
    }
    var addOptions = [];
    for (var oi = 0; oi < fields.length; oi++) {
      var af = fields[oi];
      if (af.type === "bool") {
        if (!usedKeys[chartKey(af.path, "event")]) {
          addOptions.push({ value: af.path + ":event", label: af.path + " (event)" });
        }
      } else if (af.type === "string") {
        if (!usedKeys[chartKey(af.path, "caption")]) {
          addOptions.push({ value: af.path + ":caption", label: af.path + " (caption)" });
        }
      } else if (af.has_labels) {
        if (!usedKeys[chartKey(af.path, "labels")]) {
          addOptions.push({ value: af.path + ":labels", label: af.path + " (labels)" });
        }
        if (af.has_tracks && !usedKeys[chartKey(af.path, "tracks")]) {
          addOptions.push({ value: af.path + ":tracks", label: af.path + " (tracks)" });
        }
        if (!usedKeys[chartKey(af.path, "count")]) {
          addOptions.push({ value: af.path + ":count", label: af.label });
        }
      } else {
        if (af.has_tracks && !usedKeys[chartKey(af.path, "tracks")]) {
          addOptions.push({ value: af.path + ":tracks", label: af.path + " (tracks)" });
        }
        if (!usedKeys[chartKey(af.path, "count")]) {
          addOptions.push({ value: af.path + ":count", label: af.label });
        }
      }
    }

    // --- Render: Multi-chart UI ---
    return h(
      Box,
      {
        ref: containerRef,
        sx: { width: "100%", height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" },
      },
      // Toolbar with "Add chart" dropdown
      h(
        "div",
        {
          style: {
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "6px 12px",
            backgroundColor: "#0D0D0D",
            borderTopLeftRadius: "6px",
            borderTopRightRadius: "6px",
          },
        },
        h(
          "select",
          {
            value: "",
            onChange: handleAddChart,
            disabled: addOptions.length === 0,
            style: {
              backgroundColor: "#18191A",
              color: "#C1BFBD",
              border: "1px solid #404040",
              borderRadius: "4px",
              padding: "4px 24px 4px 8px",
              fontSize: "12px",
              fontFamily: "monospace",
              outline: "none",
              cursor: addOptions.length > 0 ? "pointer" : "default",
              minWidth: "180px",
              appearance: "none",
              WebkitAppearance: "none",
              backgroundImage:
                "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M0 0l5 6 5-6z' fill='%238F8D8B'/%3E%3C/svg%3E\")",
              backgroundRepeat: "no-repeat",
              backgroundPosition: "right 8px center",
              opacity: addOptions.length === 0 ? 0.5 : 1,
            },
          },
          h(
            "option",
            { value: "" },
            addOptions.length > 0 ? "Add chart\u2026" : "All fields added",
          ),
          addOptions.map(function (opt) {
            return h("option", { key: opt.value, value: opt.value }, opt.label);
          }),
        ),
      ),
      // Sync notice — says plainly why playback sync is unavailable
      syncNoticeText
        ? h(
            "div",
            {
              style: {
                display: "flex",
                alignItems: "center",
                gap: "8px",
                padding: "5px 12px",
                backgroundColor: "#2A1F0A",
                borderBottom: "1px solid #4A3813",
                fontSize: "11px",
                fontFamily: "monospace",
                color: "#FFB74D",
              },
            },
            h("span", { style: { flex: 1 } }, syncNoticeText),
            seekNotice
              ? h(
                  "span",
                  {
                    onClick: function () {
                      setSeekNotice(null);
                    },
                    style: { cursor: "pointer", padding: "0 4px", opacity: 0.8 },
                    title: "Dismiss",
                  },
                  "✕",
                )
              : null,
          )
        : null,
      // Scrollable chart container
      h(
        "div",
        {
          style: {
            overflowY: "auto",
            flex: 1,
            minHeight: 0,
          },
        },
        charts.length === 0
          ? h(
              Box,
              {
                sx: {
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  height: CHART_HEIGHT,
                  bgcolor: "#18191A",
                },
              },
              h(
                Typography,
                { sx: { color: "#8F8D8B" } },
                "Add a chart to get started",
              ),
            )
          : charts.map(function (chart, idx) {
              var cKey = chartKey(chart.field, chart.type);
              var fieldData = dataStoreRef.current[cKey];
              var status = chartStatus[cKey] || { loading: true, error: null };
              var chartTotalFrames = fieldData
                ? Math.max(
                    fieldData.total_frames || fieldData.frames.length,
                    clockTotalFrames,
                  )
                : statusTotalFrames;

              // Find label for this field
              var label = chart.field;
              for (var li = 0; li < fields.length; li++) {
                if (fields[li].path === chart.field) {
                  if (chart.type === "labels") {
                    label = chart.field + " (labels)";
                  } else if (chart.type === "tracks") {
                    label = chart.field + " (tracks)";
                  } else if (chart.type === "event") {
                    label = chart.field + " (event)";
                  } else if (chart.type === "caption") {
                    label = chart.field + " (caption)";
                  } else {
                    label = fields[li].label;
                  }
                  break;
                }
              }

              return h(ChartCard, {
                key: chart.id,
                field: chart.field,
                chartType: chart.type,
                label: label,
                data: fieldData,
                loading: status.loading,
                error: status.error,
                chartIndex: idx,
                totalCharts: charts.length,
                onRemove: handleRemoveChart,
                onMoveUp: handleMoveUp,
                onMoveDown: handleMoveDown,
                currentFrame: effectiveFrame,
                totalFrames: chartTotalFrames,
                onFrameSeek: handleFrameSeek,
                width: containerWidth,
                useFrameNumber: isDynamicGroup ? true : useFrameNumberSetting,
                fps: displayFps,
              });
            }),
      ),
      // Status bar
      h(
        Box,
        {
          sx: {
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            px: 2,
            py: 1,
            bgcolor: "#0D0D0D",
            borderBottomLeftRadius: 6,
            borderBottomRightRadius: 6,
          },
        },
        h(
          Typography,
          { variant: "body2", sx: { color: "#8F8D8B", fontFamily: "monospace" } },
          effectiveFrame < 1
            ? "Frame \u2014 / " + (statusTotalFrames || "?")
            : (isDynamicGroup || useFrameNumberSetting)
              ? "Frame " + effectiveFrame + " / " + (statusTotalFrames || "?")
              : formatTimestamp(effectiveFrame, displayFps) + " / " + formatTimestamp(statusTotalFrames || 1, displayFps),
        ),
        h(
          Typography,
          { variant: "body2", sx: { color: "#8F8D8B", fontFamily: "monospace" } },
          (displayFps ? Math.round(displayFps * 1000) / 1000 : "?") +
            " FPS \u00B7 " +
            charts.length +
            (charts.length === 1 ? " chart" : " charts"),
        ),
        h(
          Typography,
          {
            variant: "body2",
            sx: {
              color: playing ? "#FF6D04" : "#8F8D8B",
              fontFamily: "monospace",
              fontWeight: playing ? "bold" : "normal",
            },
          },
          playing ? "\u25B6 Playing" : "\u23F8 Paused",
        ),
      ),
    );
  }

  // ==========================================================
  // Icon Component — line chart icon
  // ==========================================================
  var ChartIcon = memo(function ChartIcon(props) {
    var size = props.size || "1rem";
    return h(
      "svg",
      {
        xmlns: "http://www.w3.org/2000/svg",
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        style: props.style,
      },
      h("polyline", { points: "22 12 18 12 15 21 9 3 6 12 2 12" }),
    );
  });

  // ==========================================================
  // Register Panel
  // ==========================================================
  console.log(LOG_PREFIX, "Registering TemporalDataExplorer panel");

  fop.registerComponent({
    name: "TemporalDataExplorer",
    label: "Temporal Data Explorer",
    component: DetectionCountPlotPanel,
    type: fop.PluginComponentType.Panel,
    Icon: ChartIcon,
    panelOptions: { surfaces: "modal" },
  });

  console.log(LOG_PREFIX, "Registration complete");
})();
