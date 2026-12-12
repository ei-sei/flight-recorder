import {
  formatTimer,
  formatDuration,
  renderStars,
  autosizeTextarea,
  formatResponseDelay,
  formatWpm,
  formatPauses,
  formatLongestPause,
  formatLongestStretch,
  formatPaceRange,
  formatSpeakingRatio,
  formatFillers,
  countFillers,
  watermarkDateStamp,
  enableTabIndent,
  formatBytes,
} from "./util.js";
import {
  getWpmEnabled,
  setWpmEnabled,
  getTranscriptPromptEnabled,
  setTranscriptPromptEnabled,
  getTranscriptPromptText,
  setTranscriptPromptText,
  getRecordingSettings,
  saveRecordingSettings,
  getPrepNotesCollapsed,
  setPrepNotesCollapsed,
  getPrepNotesHeight,
  setPrepNotesHeight,
} from "./store.js";
import { resolveVideoPath } from "./attempts.js";
import { convertFileSrc, listen, whisperModelPresent, downloadWhisperModel } from "./platform.js";
import { showConfirm, showAlert, setModalProgress, finishModal } from "./modal.js";

const previewEl = document.getElementById("preview");
const viewfinderMetaEl = document.getElementById("viewfinder-meta");
const viewfinderMetaInfoEl = document.getElementById("viewfinder-meta-info");
const viewfinderMetaStarsEl = document.getElementById("viewfinder-meta-stars");
const viewfinderEl = document.querySelector(".viewfinder");
const recorderPanelEl = document.querySelector(".recorder-panel");
const viewfinderEmptyEl = document.getElementById("viewfinder-empty");
const recIndicatorEl = document.getElementById("rec-indicator");
const recDotEl = document.getElementById("rec-dot");
const recLabelEl = document.getElementById("rec-label");
const reviewIndicatorEl = document.getElementById("review-indicator");
const timerEl = document.getElementById("timer");
const recordControlsEl = document.querySelector(".record-controls");
const cameraToggleRowEl = document.querySelector(".camera-toggle-row");
const cameraToggleBtn = document.getElementById("camera-toggle-btn");
const cameraToggleSwitch = document.getElementById("camera-toggle-switch");
const recordBtn = document.getElementById("record-btn");
const backToLiveBtn = document.getElementById("back-to-live-btn");
const currentQuestionEl = document.getElementById("current-question");
const prepNotesRow = document.getElementById("prep-notes-row");
const prepNotesInput = document.getElementById("prep-notes-input");
const prepNotesToggleBtn = document.getElementById("prep-notes-toggle");
const prepNotesBodyEl = document.getElementById("prep-notes-body");
const prepNotesResizeHandleEl = document.getElementById("prep-notes-resize-handle");
const reviewNotesRow = document.getElementById("review-notes-row");
const reviewNotesInput = document.getElementById("review-notes-input");
const reviewStatsRow = document.getElementById("review-stats-row");
const reviewDelayEl = document.getElementById("review-delay");
const reviewTranscriptRow = document.getElementById("review-transcript-row");
const reviewTranscriptWrap = document.getElementById("review-transcript-wrap");
const reviewTranscriptText = document.getElementById("review-transcript-text");
const reviewTranscriptCopyBtn = document.getElementById("review-transcript-copy-btn");
const reviewTranscriptEmpty = document.getElementById("review-transcript-empty");
const reviewTranscriptEmptyText = document.getElementById("review-transcript-empty-text");
const reviewTranscriptSettingsBtn = document.getElementById("review-transcript-settings-btn");
const liveReadoutsEl = document.getElementById("live-readouts");
const waveformCanvasEl = document.getElementById("voice-waveform");
const waveformCtx = waveformCanvasEl.getContext("2d");
const readoutDelayEl = document.getElementById("readout-delay");
const wpmToggleInput = document.getElementById("wpm-toggle-input");
const wpmToggleHint = document.getElementById("wpm-toggle-hint");
const transcriptPromptToggleInput = document.getElementById("transcript-prompt-toggle-input");
const transcriptPromptTextInput = document.getElementById("transcript-prompt-text");


// Absolute mic levels vary hugely between a close headset and a laptop's
// built-in array - more so with auto gain control off, but a fixed
// threshold was never reliable even with it on. Track the noise floor
// instead and require speech to sit well clear of it.
//
// Was 4 until real recordings made after auto gain control and noise
// suppression came off (see acquireStream) proved it too demanding. Five
// attempts recorded that way were simulated tick-by-tick against the exact
// algorithm below: four showed 0% speakingRatio and a null response delay -
// total detection failure on recordings whisper transcribed as fluent,
// complete answers - and the fifth showed only 3.4%. The common cause: with
// processing off, ordinary speech in a normal room often sits at only 2-3x
// the local noise floor, not the 4x this required. 3 and 2.5 were tried
// first and both still left some of those five recordings badly broken (one
// showed a 176-second "response delay"); only 2 resolved all five into
// plausible figures. Checked against a recording from before this
// regression too, where the algorithm was already working correctly (65%
// speakingRatio, sane pause structure) - at 2 its numbers barely move,
// confirming this isn't just trading one failure mode for another.
const SPEECH_NOISE_MULTIPLIER = 2;
// Still needs an absolute floor: in a silent room the tracked floor tends to
// zero, and any multiple of nearly-zero is nearly-zero.
const SPEECH_RMS_FLOOR = 0.01;
const SPEECH_SUSTAIN_MS = 150;
// Below the speech threshold for this long counts as a pause worth showing.
// Shorter gaps are ordinary between-sentence breathing, not hesitation.
const PAUSE_MIN_MS = 1200;
// How long the level has to stay down before a run of speech is considered
// over. Covers the dips between syllables and words.
const SILENCE_HOLD_MS = 400;
// Minimising the window (or fully covering it) suspends requestAnimationFrame
// outright and clamps timers to roughly 1Hz in every target webview. Neither
// loop below can hold its cadence through that, so every figure derived from
// the mic level is measured against wall-clock time that partly wasn't
// sampled. Past this much hidden time those figures are withheld rather than
// reported as if nothing had happened - see finaliseSpeechAnalysis.
const HIDDEN_TOLERANCE_MS = 1000;

// Decibels are what microphone levels are discussed in, and they're what the
// Settings control offers; the Web Audio gain node wants a plain multiplier.
function dbToGain(db) {
  return 10 ** (db / 20);
}

let stream = null;
let mediaRecorder = null;
let chunks = [];
let recordStartTs = 0;
let timerInterval = null;
let hasSelection = false;
let currentQuestion = null;
let onRecordingComplete = () => {};
let onPrepNotesChange = () => {};
let getSelectedQuestion = () => null;

let audioCtx = null;
let analyser = null;
let micGainNode = null;
let gainedAudioDestination = null;
let micGainDb = 18;
let volumeData = null;
let volumeTimerId = null;
let speechAboveThresholdSinceTs = null;
let responseDelayMs = null;
let noiseFloorRms = null;
let isSpeaking = false;
let speechStartTs = null;
let lastSpeechEndTs = null;
let belowThresholdSinceTs = null;
let speakingMs = 0;
let pauseCount = 0;
let longestPauseMs = 0;
let longestStretchMs = 0;
let stretchStartTs = null;
// Speech runs as [startMs, endMs] offsets from recordStartTs. Handed to
// transcription so whisper's segments can be checked against times the mic
// actually registered speech, then thrown away - useful for a few seconds,
// far too bulky to keep on every attempt forever.
let speechIntervals = [];
// How much of the current recording elapsed with the window hidden, and when
// the open hidden span started. Only the mic-derived figures care.
let hiddenDuringRecordingMs = 0;
let hiddenSinceTs = null;
let waveformStrokeStyle = "#4c7cf6";

let wpmEnabled = false;
let transcriptPromptEnabled = false;
let transcriptPromptText = "";
let prepNotesCollapsed = false;
let prepNotesHeight = 0;

let isReviewing = false;
let onExitReview = () => {};
let onNotesChange = () => {};
let onScoreChange = () => {};
let onOpenSettings = () => {};

let currentQuality = "720";
let cameraEnabled = false;
let cameraWasEnabledBeforeReview = false;
// Bumped by every path that acquires a stream. getUserMedia takes a real
// moment to negotiate, and two overlapping acquisitions both used to assign
// `stream`, leaving the loser's tracks running - camera light on, device
// busy, nothing holding a reference to stop it.
let streamGeneration = 0;

// These numbers were originally tuned for VP9. When recording switched to
// H.264 everywhere (see RECORDING_FORMAT_CANDIDATES), both presets kept
// their VP9-era bitrate - H.264 needs roughly 25% more bits than VP9 for
// the same picture, so both were quietly under-delivering quality relative
// to before, not just 480p's separate resolution/fps retuning. Confirmed by
// real testing: recordings looked visibly worse than the old defaults.
// Bumped ~+25% at both tiers to actually match. 24fps (see WATERMARK_FPS)
// still claws some of that back.
const QUALITY_PRESETS = {
  480: { width: 854, height: 480, bitrate: 1_600_000 },
  720: { width: 1280, height: 720, bitrate: 3_200_000 },
};

// Every preset is 16:9, and the recording is held to it - a camera that only
// offers 4:3 gets centre-cropped to fit rather than squashed into it. Also
// drives the viewfinder's box shape, so the preview matches what's saved.
const VIEWFINDER_ASPECT = 16 / 9;

function getQualityPreset() {
  return QUALITY_PRESETS[currentQuality] ?? QUALITY_PRESETS["480"];
}

async function acquireStream(cameraId, micId, quality) {
  const preset = QUALITY_PRESETS[quality] ?? QUALITY_PRESETS["480"];
  const constraints = {
    video: {
      deviceId: cameraId ? { exact: cameraId } : undefined,
      width: { ideal: preset.width },
      height: { ideal: preset.height },
    },
    audio: {
      deviceId: micId ? { exact: micId } : undefined,
      // All three off, which is what Windows' own Sound Recorder does. Any
      // one of them engages Chromium's WebRTC processing chain, which is
      // tuned for telephony intelligibility rather than fidelity: it
      // high-pass filters, gates room tone, and normalises level. Recordings
      // came out audibly thinner and flatter than the same microphone
      // captured natively, which defeats the point of an app for reviewing
      // your own delivery.
      //
      // The trade is real and deliberate: room tone, fan noise and breaths
      // are now audible, because they were always there and the processing
      // was hiding them.
      //
      // autoGainControl in particular was ON for a hard-won reason - without
      // it, quiet microphones recorded quietly enough that Whisper
      // transcribed nothing at all, with no error to explain it. What makes
      // switching it off safe now is normaliseForTranscription() in util.js,
      // which levels the copy of the audio Whisper is given while leaving the
      // saved recording untouched. THE TWO ARE COUPLED: if that
      // normalisation is ever removed, autoGainControl has to come back on.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  };

  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (cameraId || micId) {
      console.error("Failed to use selected device, falling back to default", err);
      constraints.video.deviceId = undefined;
      constraints.audio.deviceId = undefined;
      return navigator.mediaDevices.getUserMedia(constraints);
    }
    throw err;
  }
}

// getUserMedia's error names cover three different real situations, and
// "denied or unavailable" used to flatten them into one useless message -
// which on Windows sent a user chasing an app permission that was never the
// problem, when Windows itself couldn't see any camera (a driver issue after
// a fresh Windows 11 install, in one case). This is what Chromium actually
// throws for each on every platform; NotAllowedError is the only one that's
// ever about this app's own permission, since security.js grants "media" to
// app:// unconditionally otherwise.
function describeCameraError(err) {
  const onWindows = window.flightRecorder?.platform === "win32";
  switch (err?.name) {
    case "NotFoundError":
    case "OverconstrainedError":
      return onWindows
        ? "Windows can't find a camera or microphone. Check Device Manager and the manufacturer's drivers - a fresh Windows install often lacks one."
        : "No camera or microphone was found.";
    case "NotReadableError":
      return "The camera or microphone is already in use by another app, or isn't responding.";
    case "NotAllowedError":
      return onWindows
        ? "Camera or microphone access is off. Check Settings → Privacy & security → Camera/Microphone → “Let desktop apps access”."
        : "Camera or microphone access was denied.";
    default:
      return "Camera access denied or unavailable.";
  }
}

// The camera never turns on out of nowhere on its own - the only paths in
// here are the toggle button, and initRecorder() restoring a state the user
// already chose (and already granted permission for) in a previous session.
// A first-time user, with no prior state to restore, still only ever sees
// the permission prompt after clicking the toggle themselves.
async function enableCamera() {
  // Flip the switch and swap the empty-state copy immediately, before
  // awaiting anything - getUserMedia's own hardware negotiation already
  // takes a real, unavoidable moment, and the toggle looked stuck when it
  // only updated after that whole chain resolved.
  cameraToggleBtn.disabled = true;
  cameraToggleBtn.classList.add("active");
  cameraToggleSwitch.classList.add("checked");
  viewfinderEmptyEl.textContent = "Turning on camera…";
  viewfinderEmptyEl.hidden = false;

  const generation = ++streamGeneration;
  const settings = await getRecordingSettings();
  currentQuality = settings.quality;
  // Read before the gain chain is built, so the first recording of a session
  // already uses the saved level rather than the default.
  micGainDb = settings.micGainDb;

  try {
    const acquiredStream = await acquireStream(settings.cameraId, settings.micId, currentQuality);
    // enableCamera() is called fire-and-forget from exitReviewMode() to
    // restore the camera; if review mode was re-entered while this was
    // still negotiating (e.g. rapidly switching between attempts), the
    // review video is already showing again by the time we get here -
    // release this stream instead of clobbering previewEl.srcObject.
    // The generation check covers the same shape of race against another
    // acquisition rather than against review mode.
    if (isReviewing || generation !== streamGeneration) {
      for (const track of acquiredStream.getTracks()) track.stop();
      return;
    }
    stream = acquiredStream;
    previewEl.srcObject = stream;
    viewfinderEmptyEl.hidden = true;
    cameraEnabled = true;
    saveRecordingSettings({ cameraEnabled: true });
    startWaveformMonitoring();
  } catch (err) {
    viewfinderEmptyEl.textContent = describeCameraError(err);
    viewfinderEmptyEl.hidden = false;
    console.error("Failed to access camera/microphone", err);
  } finally {
    // In a finally, not after the try, so the early return above also
    // re-enables the toggle button this function disabled on entry. Every
    // path that can overtake this one happens to call these itself today,
    // but that is a fact about the callers, not something this should rely
    // on staying true.
    updateCameraToggleUI();
    updateRecordButtonState();
  }
}

function disableCamera() {
  // Invalidates any acquisition still negotiating, so a stream that arrives
  // after the user has turned the camera off releases itself rather than
  // switching the camera back on behind them.
  streamGeneration++;
  stopWaveformMonitoring();
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  previewEl.srcObject = null;
  cameraEnabled = false;
  saveRecordingSettings({ cameraEnabled: false });
  viewfinderEmptyEl.textContent = "Camera is off.";
  viewfinderEmptyEl.hidden = false;
  updateCameraToggleUI();
  updateRecordButtonState();
}

function updateCameraToggleUI() {
  // Hidden rather than just disabled while reviewing - the camera isn't
  // shown then (the recorded clip is), so the toggle has nothing to act on.
  cameraToggleRowEl.hidden = isReviewing;
  cameraToggleBtn.disabled = mediaRecorder && mediaRecorder.state === "recording";
  cameraToggleBtn.classList.toggle("active", cameraEnabled);
  cameraToggleSwitch.classList.toggle("checked", cameraEnabled);
}

function toggleCamera() {
  if (cameraEnabled) {
    disableCamera();
  } else {
    enableCamera();
  }
}

export async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return {
    cameras: devices.filter((d) => d.kind === "videoinput"),
    mics: devices.filter((d) => d.kind === "audioinput"),
  };
}

export async function applyRecordingSettings({ cameraId, micId, quality }) {
  currentQuality = quality;
  await saveRecordingSettings({ cameraId, micId, quality });

  if (mediaRecorder && mediaRecorder.state === "recording") {
    return; // don't disrupt an in-progress recording; takes effect on the next one
  }

  if (!cameraEnabled) return; // changing settings shouldn't turn the camera on by itself

  // The analyser is bound to the old stream's source node, so it has to be
  // torn down and rebuilt against the replacement stream.
  stopWaveformMonitoring();
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }

  // All three Settings selects call this on change, so changing camera and
  // then quality in quick succession runs two acquisitions at once. Only the
  // newest one is allowed to install itself; an overtaken one releases its
  // own hardware instead of leaking it.
  const generation = ++streamGeneration;
  const acquired = await acquireStream(cameraId, micId, quality);
  if (generation !== streamGeneration) {
    for (const track of acquired.getTracks()) track.stop();
    return;
  }

  stream = acquired;
  previewEl.srcObject = stream;
  viewfinderEmptyEl.hidden = true;
  startWaveformMonitoring();
  updateRecordButtonState();
}

function updateRecordButtonState() {
  const recording = mediaRecorder && mediaRecorder.state === "recording";
  recordBtn.disabled = isReviewing || (!recording && (!hasSelection || !stream));
}

function updateTimer() {
  timerEl.textContent = formatTimer(Date.now() - recordStartTs);
}

// Normal speech only swings a small fraction of the mic's full -1..1
// range, so the raw samples render as a nearly flat line - gain them up so
// the wave actually visibly reacts to a normal speaking voice, clamping so
// louder moments don't just draw off the edge of the canvas.
const WAVEFORM_GAIN = 5;
// Downsampled to a handful of points, not one per raw sample (2048 of
// them) - fewer points drawn as a smoothed curve reads as a soft, "cute"
// wave rather than a jagged oscilloscope trace of the literal signal.
const WAVEFORM_POINTS = 28;
const WAVEFORM_FPS = 30;

function sizeWaveformCanvas() {
  // Backing size is set explicitly (rather than relying on CSS size) so the
  // line draws crisply instead of being stretched.
  const dpr = window.devicePixelRatio || 1;
  waveformCanvasEl.width = waveformCanvasEl.clientWidth * dpr;
  waveformCanvasEl.height = waveformCanvasEl.clientHeight * dpr;
}

function strokeWaveformPoints(points) {
  const { width, height } = waveformCanvasEl;
  waveformCtx.clearRect(0, 0, width, height);
  waveformCtx.beginPath();
  waveformCtx.moveTo(points[0].x, points[0].y);
  // Quadratic-curve through the midpoint of each pair of points, rather
  // than straight lineTo segments between them - that's what actually
  // softens the line into a smooth curve instead of a jagged zig-zag.
  for (let i = 0; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    waveformCtx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
  }
  const last = points[points.length - 1];
  waveformCtx.quadraticCurveTo(last.x, last.y, last.x, last.y);

  waveformCtx.strokeStyle = waveformStrokeStyle;
  waveformCtx.lineWidth = 2;
  waveformCtx.lineJoin = "round";
  waveformCtx.lineCap = "round";
  waveformCtx.stroke();
}

function drawIdleWaveform() {
  const { width, height } = waveformCanvasEl;
  const points = [];
  for (let i = 0; i < WAVEFORM_POINTS; i++) {
    points.push({ x: (i / (WAVEFORM_POINTS - 1)) * width, y: height / 2 });
  }
  strokeWaveformPoints(points);
}

function drawWaveform() {
  const { width, height } = waveformCanvasEl;
  const bucketSize = Math.floor(volumeData.length / WAVEFORM_POINTS) || 1;
  const points = [];
  for (let i = 0; i < WAVEFORM_POINTS; i++) {
    // Peak-per-bucket, keeping its sign - preserves the wave's up/down
    // shape instead of collapsing to a one-sided envelope.
    let peak = 0;
    const start = i * bucketSize;
    const end = Math.min(start + bucketSize, volumeData.length);
    for (let j = start; j < end; j++) {
      if (Math.abs(volumeData[j]) > Math.abs(peak)) peak = volumeData[j];
    }
    const amplified = Math.max(-1, Math.min(1, peak * WAVEFORM_GAIN));
    points.push({ x: (i / (WAVEFORM_POINTS - 1)) * width, y: (0.5 + amplified * 0.5) * height });
  }
  strokeWaveformPoints(points);
}

function isRecordingActive() {
  return Boolean(mediaRecorder && mediaRecorder.state === "recording");
}

// Driven by an interval, not requestAnimationFrame. rAF stops completely
// while the window is minimised or occluded, which used to take the response
// delay, the pause figures and speechIntervals down with it - silently, and
// worst of all for speechIntervals, whose gaps then made the hallucination
// filter discard a perfectly good transcript. A timer is clamped in that
// state rather than stopped, so the measurements degrade instead of ending.
// 30Hz is the same rate the rAF throttle allowed anyway.
function sampleVolume() {
  analyser.getFloatTimeDomainData(volumeData);
  // Drawing is the only part of this worth skipping while nobody can see it.
  // Everything below is a measurement, so it stays outside the check.
  if (!document.hidden) drawWaveform();

  const rms = computeRms();
  // Tracked whenever the mic is live, not only while recording, so the floor
  // is already settled by the time Record is pressed - otherwise the first
  // couple of seconds of every attempt would be measured against nothing.
  trackNoiseFloor(rms);

  // Everything below is relative to an actual recording's start time. The
  // analyser itself runs continuously whenever the camera/mic is on, well
  // before (and after) any given recording.
  if (!isRecordingActive()) return;

  const now = Date.now();
  const speaking = rms > speechRmsThreshold();

  if (responseDelayMs === null) {
    if (speaking) {
      if (speechAboveThresholdSinceTs === null) {
        speechAboveThresholdSinceTs = now;
      } else if (now - speechAboveThresholdSinceTs >= SPEECH_SUSTAIN_MS) {
        responseDelayMs = speechAboveThresholdSinceTs - recordStartTs;
        readoutDelayEl.textContent = formatResponseDelay(responseDelayMs);
      }
    } else {
      speechAboveThresholdSinceTs = null;
    }
  }

  trackPauses(speaking, now);
}

function computeRms() {
  let sumSquares = 0;
  for (let i = 0; i < volumeData.length; i++) {
    sumSquares += volumeData[i] * volumeData[i];
  }
  return Math.sqrt(sumSquares / volumeData.length);
}

// Drops quickly but climbs very slowly, so moving somewhere quieter is picked
// up within a second or two while sustained speech can never drag the floor
// up to meet itself and silence the detector.
function trackNoiseFloor(rms) {
  if (noiseFloorRms === null) noiseFloorRms = rms;
  else if (rms < noiseFloorRms) noiseFloorRms = noiseFloorRms * 0.8 + rms * 0.2;
  else noiseFloorRms = noiseFloorRms * 0.999 + rms * 0.001;
}

function speechRmsThreshold() {
  return Math.max((noiseFloorRms ?? 0) * SPEECH_NOISE_MULTIPLIER, SPEECH_RMS_FLOOR);
}

// RMS dips between syllables, so a bare threshold crossing would register
// dozens of "pauses" per sentence. Speech is treated as continuing until the
// level has stayed down for SILENCE_HOLD_MS, and the pause is measured from
// where it actually went quiet rather than from where we noticed.
function trackPauses(speaking, now) {
  // Only after the first word. The gap before it is the response delay,
  // already measured on its own - counting it here too would make it the
  // longest pause of nearly every attempt.
  if (responseDelayMs === null) return;

  if (speaking) {
    belowThresholdSinceTs = null;
    if (!isSpeaking) {
      if (lastSpeechEndTs !== null) {
        const gap = now - lastSpeechEndTs;
        if (gap >= PAUSE_MIN_MS) {
          pauseCount++;
          longestPauseMs = Math.max(longestPauseMs, gap);
          // A real pause ends the current unbroken run. Shorter gaps don't -
          // that's the difference between drawing breath and stopping.
          closeCurrentStretch(lastSpeechEndTs);
        }
      }
      isSpeaking = true;
      speechStartTs = now;
      if (stretchStartTs === null) stretchStartTs = now;
    }
    return;
  }

  if (!isSpeaking) return;
  if (belowThresholdSinceTs === null) {
    belowThresholdSinceTs = now;
    return;
  }
  if (now - belowThresholdSinceTs < SILENCE_HOLD_MS) return;

  isSpeaking = false;
  speakingMs += belowThresholdSinceTs - speechStartTs;
  speechIntervals.push([speechStartTs - recordStartTs, belowThresholdSinceTs - recordStartTs]);
  lastSpeechEndTs = belowThresholdSinceTs;
  belowThresholdSinceTs = null;
}

function closeCurrentStretch(endTs) {
  if (stretchStartTs === null) return;
  longestStretchMs = Math.max(longestStretchMs, endTs - stretchStartTs);
  stretchStartTs = null;
}

function resetSpeechAnalysis() {
  isSpeaking = false;
  speechStartTs = null;
  lastSpeechEndTs = null;
  belowThresholdSinceTs = null;
  speakingMs = 0;
  pauseCount = 0;
  longestPauseMs = 0;
  longestStretchMs = 0;
  stretchStartTs = null;
  speechIntervals = [];
  hiddenDuringRecordingMs = 0;
  hiddenSinceTs = document.hidden ? Date.now() : null;
}

// The sampling loop can't keep its cadence while the window is hidden, so the
// time spent that way is accumulated and used to decide whether the figures
// built from it are worth reporting at all.
function handleVisibilityChange() {
  if (!isRecordingActive()) return;
  if (document.hidden) {
    hiddenSinceTs = Date.now();
    return;
  }
  if (hiddenSinceTs !== null) {
    hiddenDuringRecordingMs += Date.now() - hiddenSinceTs;
    hiddenSinceTs = null;
  }
}

// Closes off a run of speech still open when the recording stopped, so the
// last sentence counts towards speaking time like every other one.
function finaliseSpeechAnalysis() {
  const now = Date.now();
  if (isSpeaking && speechStartTs !== null) {
    speakingMs += now - speechStartTs;
    speechIntervals.push([speechStartTs - recordStartTs, now - recordStartTs]);
    isSpeaking = false;
  }
  closeCurrentStretch(now);
  // Stopping while still hidden never fires visibilitychange, so the open
  // span is closed here instead.
  if (hiddenSinceTs !== null) {
    hiddenDuringRecordingMs += now - hiddenSinceTs;
    hiddenSinceTs = null;
  }
}

// Everything derived from the mic level, or nulls if the window spent long
// enough hidden that the sampling loop can't be trusted to have kept up.
// Showing a "12% talking" built from a loop that ran at 1Hz for half the
// recording would be inventing a metric, which is exactly what this app is
// meant not to do.
function collectSpeechMetrics(durationMs) {
  if (hiddenDuringRecordingMs > HIDDEN_TOLERANCE_MS) {
    return {
      responseDelayMs: null,
      pauseCount: null,
      longestPauseMs: null,
      longestStretchMs: null,
      speakingRatio: null,
      // Passed to transcription, where a sparse set would make the
      // hallucination filter throw away real words. Empty means "no measured
      // speech to check against", which that filter already handles by
      // keeping every segment.
      speechIntervals: [],
      measurementInterrupted: true,
    };
  }
  return {
    responseDelayMs,
    pauseCount,
    longestPauseMs,
    longestStretchMs,
    // Voiced time over total time. Measured from mic level, so it works on
    // every platform - unlike anything derived from a transcript.
    speakingRatio: durationMs > 0 ? Math.min(1, speakingMs / durationMs) : null,
    speechIntervals,
    measurementInterrupted: false,
  };
}

// Tied to the camera/mic being on, not to active recording - the waveform
// should react to your voice as soon as the mic is live, not just once you
// hit Record.
function startWaveformMonitoring() {
  // Idempotent - re-entering without a teardown would leak the previous
  // AudioContext and leave two rAF loops drawing over each other.
  stopWaveformMonitoring();
  sizeWaveformCanvas();
  waveformStrokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#4c7cf6";

  // A different mic (or the same one without AGC) sits at a completely
  // different level, so the old floor would be meaningless here.
  noiseFloorRms = null;

  audioCtx = new AudioContext();
  const source = audioCtx.createMediaStreamSource(stream);

  // Makeup gain, and the reason it exists: capture no longer applies auto
  // gain control, and AGC was what made recordings loud. This restores the
  // loudness without the flattening, because it is one constant multiplier
  // for the whole recording rather than a level that rides up and down.
  micGainNode = audioCtx.createGain();
  micGainNode.gain.value = dbToGain(micGainDb);
  source.connect(micGainNode);

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  volumeData = new Float32Array(analyser.fftSize);
  // Deliberately AFTER the gain, not straight off the source. SPEECH_RMS_FLOOR
  // and the waveform's own gain were tuned against AGC-processed audio, and
  // raw unprocessed speech sits close enough to that floor that quieter
  // passages would stop registering - taking the pause counts and response
  // delay down with them. Reading the gained signal puts the levels back in
  // the range those constants expect, and means what gets analysed is exactly
  // what gets recorded. The trade is that turning gain off also makes speech
  // detection less sensitive, which is at least honest: there is genuinely
  // less signal to work with.
  micGainNode.connect(analyser);

  // The recording taps the same gained signal. Kept as its own destination
  // rather than reusing the mic track directly, which is what carries the
  // gain into the file.
  gainedAudioDestination = audioCtx.createMediaStreamDestination();
  micGainNode.connect(gainedAudioDestination);

  volumeTimerId = setInterval(sampleVolume, 1000 / WAVEFORM_FPS);
}

// Applies a new gain immediately, without re-acquiring the camera - changing
// a number should not make the preview blink. Ramped rather than jumped so it
// can't click if it happens while something is listening.
export async function applyMicGain(db) {
  micGainDb = db;
  if (micGainNode && audioCtx) {
    micGainNode.gain.setTargetAtTime(dbToGain(db), audioCtx.currentTime, 0.02);
  }
  await saveRecordingSettings({ micGainDb: db });
}

function stopWaveformMonitoring() {
  if (volumeTimerId !== null) {
    clearInterval(volumeTimerId);
    volumeTimerId = null;
  }
  if (audioCtx) {
    audioCtx.close();
    audioCtx = null;
  }
  micGainNode = null;
  gainedAudioDestination = null;
  drawIdleWaveform();
}

function resetResponseDelayTracking() {
  responseDelayMs = null;
  speechAboveThresholdSinceTs = null;
  readoutDelayEl.textContent = "delay —";
  resetSpeechAnalysis();
}

// MP4/H.264/AAC first, on every platform. It's the only combination all
// three target webviews can *play*, and the library folder is meant to be
// portable - a WebM recorded on Windows won't open after the folder is
// copied to a Mac, which defeats the point. Chromium gained MP4 recording
// support, so this is no longer a Safari-only option.
//
// Profile order is High -> Main -> Baseline: High is ~10% more efficient and
// every decoder from the last decade handles it, but not every *encoder*
// will emit it. Audio is AAC (mp4a.40.2) wherever the engine can encode it -
// Safari won't play Opus in an MP4.
//
// Chromium on Linux has an H.264 encoder but no AAC one, so there the Opus
// variants are what match. Asked for by name, and before the bare
// "video/mp4": left to choose for itself, Chromium puts VP9 in the MP4.
// The app's own player is Chromium everywhere under Electron, so an Opus
// recording plays back on every platform in the app.
//
// WebM stays on the end as a genuine fallback for an engine with no H.264
// encoder at all. It no longer costs the WPM feature: transcription decodes
// through the webview now, which reads Opus as happily as AAC.
const RECORDING_FORMAT_CANDIDATES = [
  // Hex digits uppercase - that's the convention in the spec's own examples,
  // and not every engine's parser is case-insensitive about it.
  { mimeType: "video/mp4;codecs=avc1.640028,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1.4D401F,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1.42E01F,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1.640028,opus", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1.4D401F,opus", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1.42E01F,opus", extension: "mp4" },
  { mimeType: "video/mp4", extension: "mp4" },
  { mimeType: "video/webm;codecs=vp9,opus", extension: "webm" },
  { mimeType: "video/webm;codecs=vp8,opus", extension: "webm" },
  { mimeType: "video/webm", extension: "webm" },
];

const BLIND_FALLBACK_FORMAT = { mimeType: "", extension: "webm" };

// Walks the ladder by *construction*, not by asking isTypeSupported: whether
// the constructor accepts the type is what actually commits the engine to
// it. (WebKitGTK, which the app used to run on under Linux, answered false
// to isTypeSupported for types it recorded perfectly well.)
function createRecorder(recordingStream, options) {
  for (const candidate of RECORDING_FORMAT_CANDIDATES) {
    try {
      return {
        recorder: new MediaRecorder(recordingStream, { ...options, mimeType: candidate.mimeType }),
        extension: candidate.extension,
      };
    } catch (err) {
      // NotSupportedError - try the next one down the ladder.
    }
  }
  // Nothing explicit was accepted. Let the engine pick its own default, and
  // rely on reading back what it chose once it's actually running.
  return { recorder: new MediaRecorder(recordingStream, options), extension: BLIND_FALLBACK_FORMAT.extension };
}

// The extension has to describe what's really in the file, not what we asked
// for - a .webm that's actually an MP4 breaks playback everywhere and makes
// the portable library folder worse, not better.
function extensionForMimeType(mimeType, fallback) {
  if (!mimeType) return fallback;
  const type = mimeType.toLowerCase();
  if (type.startsWith("video/mp4")) return "mp4";
  if (type.startsWith("video/webm")) return "webm";
  if (type.startsWith("video/x-matroska")) return "mkv";
  return fallback;
}

let currentRecordingFormat = null;

// There used to be an isTranscribableFormat() gate here, blocking WebM
// recordings because the backend's demuxer had no Opus decoder. The decode
// moved into the webview (see extractPcmForTranscription in attempts.js),
// which decodes whatever it recorded, so no format needs excluding any more.

// Burns the date/timer into the saved video, camcorder-style - the on-screen
// badge is a UI overlay only and was never part of the recorded pixels.
// Composites the live preview frame onto a hidden canvas each tick and
// records THAT canvas's stream (recombined with the mic's audio track)
// instead of the raw camera stream.
// 24, not 30. Gesture and fidgeting are what you're reading back on the
// video side, and 24 carries those fine while needing ~15% fewer bits.
// Don't drop it further - below 24 the delivery starts to look stilted,
// which is the opposite of useful when you're judging your own cadence.
const WATERMARK_FPS = 24;
const WATERMARK_FONT = 'ui-monospace, "Cascadia Code", "SF Mono", Consolas, "Liberation Mono", monospace';
const watermarkCanvas = document.createElement("canvas");
const watermarkCtx = watermarkCanvas.getContext("2d");
let watermarkStream = null;
let watermarkTimerId = null;

// Centre-crops the source frame to the canvas's shape instead of stretching
// it, matching the preview's object-fit: cover. Only bites when the camera's
// own aspect ratio isn't 16:9 (a 4:3 webcam loses a sliver off each side).
function drawCoverFrame(ctx, source, width, height) {
  const srcW = source.videoWidth;
  const srcH = source.videoHeight;
  if (!srcW || !srcH) return;

  const dstAspect = width / height;
  let sw = srcW;
  let sh = srcW / dstAspect;
  if (sh > srcH) {
    sh = srcH;
    sw = srcH * dstAspect;
  }
  ctx.drawImage(source, (srcW - sw) / 2, (srcH - sh) / 2, sw, sh, 0, 0, width, height);
}

// Also on an interval rather than rAF, and for a worse reason than the volume
// loop: captureStream keeps re-sending whatever was last drawn here, so when
// rAF stopped on a hidden window the recording carried on writing that one
// still frame for as long as the window stayed hidden. A clamped timer gives
// a low frame rate instead of a frozen picture.
function compositeWatermarkFrame() {
  const { width, height } = watermarkCanvas;
  drawCoverFrame(watermarkCtx, previewEl, width, height);

  const text = `${watermarkDateStamp()}  ${formatTimer(Date.now() - recordStartTs)}`;
  const fontSize = Math.round(height * 0.032);
  watermarkCtx.font = `${fontSize}px ${WATERMARK_FONT}`;
  const paddingX = fontSize * 0.6;
  const paddingY = fontSize * 0.45;
  const boxX = fontSize * 0.5;
  const boxY = fontSize * 0.5;
  const boxWidth = watermarkCtx.measureText(text).width + paddingX * 2;
  const boxHeight = fontSize + paddingY * 2;

  watermarkCtx.fillStyle = "rgba(5, 7, 10, 0.65)";
  watermarkCtx.fillRect(boxX, boxY, boxWidth, boxHeight);

  watermarkCtx.fillStyle = "#eef2f7";
  watermarkCtx.textBaseline = "middle";
  watermarkCtx.fillText(text, boxX + paddingX, boxY + boxHeight / 2);
}

// The preset is a ceiling the recording is actually held to, not a hint.
// This used to size the canvas off the camera's negotiated resolution, which
// meant a webcam with no 480p mode handed back 720p and we recorded 720p
// pixels against a 480p bitrate - worse picture than either setting, and the
// quality control silently did nothing. Cropping (not stretching) is handled
// by drawCoverFrame, and the source still caps it, so we never upscale.
function computeRecordingSize(preset) {
  const srcW = previewEl.videoWidth || preset.width;
  const srcH = previewEl.videoHeight || preset.height;

  // The tallest 16:9 region this camera can actually fill.
  const availableHeight = Math.min(srcH, srcW / VIEWFINDER_ASPECT);
  const height = Math.min(preset.height, Math.floor(availableHeight));
  const width = Math.round(height * VIEWFINDER_ASPECT);

  // H.264 encoders reject odd dimensions.
  return { width: width - (width % 2), height: height - (height % 2) };
}

// The gained audio if the Web Audio chain is up, the bare microphone track if
// it isn't. Falling back matters more than the gain does: a recording with
// quiet audio is a minor annoyance, a recording with no audio at all is a
// lost attempt, and startWaveformMonitoring is not guaranteed to have run.
function recordingAudioTracks() {
  const gained = gainedAudioDestination?.stream.getAudioTracks() ?? [];
  if (gained.length > 0) return gained;
  console.warn("Mic gain chain unavailable; recording the microphone directly");
  return stream.getAudioTracks();
}

function startWatermarkCompositing() {
  const size = computeRecordingSize(getQualityPreset());
  watermarkCanvas.width = size.width;
  watermarkCanvas.height = size.height;
  // Drawn once up front so the very first captured frame is a real one rather
  // than the blank canvas, since the interval below only fires a tick later.
  compositeWatermarkFrame();
  watermarkTimerId = setInterval(compositeWatermarkFrame, 1000 / WATERMARK_FPS);

  watermarkStream = watermarkCanvas.captureStream(WATERMARK_FPS);
  return new MediaStream([...watermarkStream.getVideoTracks(), ...recordingAudioTracks()]);
}

function stopWatermarkCompositing() {
  if (watermarkTimerId !== null) {
    clearInterval(watermarkTimerId);
    watermarkTimerId = null;
  }
  if (watermarkStream) {
    for (const track of watermarkStream.getTracks()) track.stop();
    watermarkStream = null;
  }
}

function startRecording() {
  if (!stream) return;

  chunks = [];
  // Set before starting the watermark loop - it reads recordStartTs on its
  // very first drawn frame, which would otherwise show a garbage elapsed
  // time computed against the stale value from the previous recording.
  recordStartTs = Date.now();
  const recordingStream = startWatermarkCompositing();
  const { recorder, extension } = createRecorder(recordingStream, {
    videoBitsPerSecond: getQualityPreset().bitrate,
    audioBitsPerSecond: 128_000,
  });
  mediaRecorder = recorder;
  mediaRecorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  mediaRecorder.onstop = handleStop;
  mediaRecorder.start();

  // Read back only after start() - some engines leave mimeType empty until
  // the encoder is actually running, and it's the authoritative answer for
  // what the file should be called.
  const negotiated = mediaRecorder.mimeType;
  currentRecordingFormat = {
    mimeType: negotiated || "",
    extension: extensionForMimeType(negotiated, extension),
  };

  recDotEl.hidden = false;
  recLabelEl.hidden = false;
  timerEl.textContent = "00:00.0";
  timerInterval = setInterval(updateTimer, 100);
  recordBtn.textContent = "Stop";
  recordBtn.classList.add("recording");
  viewfinderEl.classList.add("recording");

  liveReadoutsEl.hidden = false;
  updatePrepNotesVisibility();
  resetResponseDelayTracking();
  updateCameraToggleUI();
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
}

async function handleStop() {
  clearInterval(timerInterval);
  stopWatermarkCompositing();
  recDotEl.hidden = true;
  recLabelEl.hidden = true;
  liveReadoutsEl.hidden = true;
  updatePrepNotesVisibility();
  timerEl.textContent = "00:00.0";
  recordBtn.textContent = "Record";
  recordBtn.classList.remove("recording");
  viewfinderEl.classList.remove("recording");
  updateRecordButtonState();
  updateCameraToggleUI();

  const durationMs = Date.now() - recordStartTs;
  finaliseSpeechAnalysis();
  const format = currentRecordingFormat ?? BLIND_FALLBACK_FORMAT;
  const blob = new Blob(chunks, { type: format.mimeType || `video/${format.extension}` });
  const question = getSelectedQuestion();
  if (question) {
    await onRecordingComplete({
      blob,
      extension: format.extension,
      durationMs,
      question,
      // responseDelayMs, the pause figures, speakingRatio, speechIntervals and
      // measurementInterrupted. speechIntervals is not stored on the attempt -
      // it only sanity-checks transcription against times the mic actually
      // heard something.
      ...collectSpeechMetrics(durationMs),
      // Always null at this point - transcription happens after the file is
      // written, not during the recording. saveAttempt() kicks it off in the
      // background and patches the attempt when it lands.
      wpm: null,
      transcript: null,
      needsWhisperTranscription: wpmEnabled,
      transcriptError: null,
    });
  }

  // The blob is on disk now. Without this, chunks pins the whole recording
  // (~120MB for ten minutes at 480p) in memory until the next one starts,
  // which may be never.
  chunks = [];
}

function toggleRecording() {
  if (mediaRecorder && mediaRecorder.state === "recording") {
    stopRecording();
  } else {
    startRecording();
  }
}

// Renamed from setRecordEnabled(enabled) - now also carries the question
// itself, so its prep notes can be shown alongside enabling the button.
export function setActiveQuestion(question) {
  hasSelection = Boolean(question);
  updateRecordButtonState();

  currentQuestion = question;
  prepNotesInput.value = question?.prepNotes ?? "";
  updatePrepNotesVisibility();
}

function updatePrepNotesVisibility() {
  // Shown whenever a question is picked, including while recording - only
  // reviewing hides it (that has its own separate, after-the-fact notes
  // field instead).
  prepNotesRow.hidden = !currentQuestion || isReviewing;
  // Drops the panel's bottom padding while the drawer is there, so it sits
  // flush without the drawer needing a negative margin to cancel that padding
  // out. Set before updateViewfinderSize, which measures the padding.
  recorderPanelEl.classList.toggle("has-prep-notes", !prepNotesRow.hidden);
  // The drawer's own visibility changes how much height the player gets.
  updateViewfinderSize();
}

function renderReviewStars(attemptId, score) {
  renderStars(viewfinderMetaStarsEl, score, (newScore) => {
    onScoreChange(attemptId, newScore);
    renderReviewStars(attemptId, newScore);
  });
}

// Renders label/values pairs straight into the grid, no wrapper elements -
// the two columns are what keep the labels aligned across rows. A group with
// nothing measured is skipped entirely rather than showing a bare label.
function renderReviewStats(groups) {
  reviewStatsRow.innerHTML = "";
  let rendered = 0;

  for (const group of groups) {
    const values = group.values.filter(Boolean);
    if (values.length === 0) continue;

    const label = document.createElement("span");
    label.className = "review-stat-label";
    label.textContent = group.label;

    const text = document.createElement("span");
    text.textContent = values.join(" · ");

    reviewStatsRow.append(label, text);
    rendered++;
  }

  reviewStatsRow.hidden = rendered === 0;
}

// Streamed straight off disk through the media:// protocol (convertFileSrc),
// with Range requests for seeking, rather than reading the whole video into
// memory first - for a long recording that upfront read made review take a
// noticeable moment to start.
function loadReviewVideo(videoPath) {
  previewEl.addEventListener(
    "error",
    () => console.error("Couldn't load the recording for review", previewEl.error),
    { once: true }
  );
  previewEl.src = convertFileSrc(videoPath);
  // Also rejects when playback is merely interrupted - another attempt
  // picked, review closed - which isn't worth reporting; real load failures
  // arrive through the error event above.
  previewEl.play().catch(() => {});
}

export async function enterReviewMode(attempt, attemptNumber) {
  if (mediaRecorder && mediaRecorder.state === "recording") return;

  const wasAlreadyReviewing = isReviewing;
  isReviewing = true;

  // Turn the camera off while reviewing - it's not shown (the recorded clip
  // is), so leaving it running just keeps the camera light on and the
  // device busy for no reason. Restored in exitReviewMode() only if it was
  // actually on before review started.
  //
  // Only snapshot this on the first transition into review, not on every
  // switch between attempts while already reviewing - the previous attempt's
  // exit may have fired an in-flight (fire-and-forget) camera restore that
  // hasn't resolved yet, and re-snapshotting here would misread that
  // still-off camera as "was off", permanently forgetting it should come
  // back once the user actually returns to the live view.
  if (!wasAlreadyReviewing) {
    cameraWasEnabledBeforeReview = cameraEnabled;
  }
  // Same reason as disableCamera: an acquisition still in flight must not
  // install itself over the review video.
  streamGeneration++;
  stopWaveformMonitoring();
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  cameraEnabled = false;

  // srcObject has to be cleared before src is set - per spec srcObject wins
  // when both are present, so assigning src first would rely on clearing it
  // afterwards to re-trigger resource selection.
  previewEl.srcObject = null;
  previewEl.muted = false;
  previewEl.controls = true;
  loadReviewVideo(await resolveVideoPath(attempt.videoRelativePath));

  viewfinderEmptyEl.hidden = true;
  viewfinderEl.classList.add("reviewing");
  reviewIndicatorEl.hidden = false;
  recIndicatorEl.hidden = true;
  recordBtn.hidden = true;
  backToLiveBtn.hidden = false;
  updatePrepNotesVisibility();
  currentQuestionEl.textContent = `Reviewing: “${attempt.questionText}”`;

  const dateLabel = new Date(attempt.date).toLocaleDateString("en-GB");
  viewfinderMetaInfoEl.textContent = `Attempt ${attemptNumber} · ${dateLabel} · ${attempt.category} · Duration: ${formatDuration(attempt.durationMs)}`;
  renderReviewStars(attempt.id, attempt.score);
  viewfinderMetaEl.hidden = false;

  renderReviewDetails(attempt);

  reviewNotesRow.hidden = false;
  reviewNotesInput.value = attempt.notes;
  autosizeTextarea(reviewNotesInput);
  reviewNotesInput.onblur = () => onNotesChange(attempt.id, reviewNotesInput.value);
  reviewNotesInput.oninput = () => autosizeTextarea(reviewNotesInput);

  updateRecordButtonState();
  updateCameraToggleUI();
  updateViewfinderSize();
}

const transcriptCopyIcon = reviewTranscriptCopyBtn.querySelector(".transcript-copy-icon");
const transcriptCopiedIcon = reviewTranscriptCopyBtn.querySelector(".transcript-copied-icon");
let transcriptCopiedResetTimer = null;

// A hover-revealed icon button over the transcript, the same affordance a
// code block's own copy button uses. On a real click, the icon swaps to a
// checkmark AND a small "Copied" tip pops up above the button, the same
// pairing VS Code's and GitHub's own copy buttons use - the checkmark alone
// is easy to miss, and a native title tooltip only shows up on hover after
// its own delay, which never applies here: the pointer that triggers this
// just clicked, it isn't sitting still waiting. One class (.copied, on the
// button) drives both the icon swap and the tip in CSS - see style.css.
// Prepended ahead of the transcript when Settings' "Transcript prompt"
// toggle is on - an empty prompt (the field cleared, not just the toggle
// off) copies the plain transcript too, same as if the feature didn't
// exist, rather than a stray blank line and label above it.
//
// Reads the setting fresh from the store rather than the module-level
// transcriptPromptEnabled/transcriptPromptText (which exist only to drive
// the Settings toggle and textarea themselves) - those are only ever set by
// initTranscriptPromptToggle(), an independent async init with no ordering
// guarantee relative to this. Copy is a rare, deliberate click, not a tight
// loop, so the extra read costs nothing - the same reasoning
// whisper:present is asked of the filesystem every time rather than trusted
// from a cached flag.
async function transcriptForClipboard() {
  const enabled = await getTranscriptPromptEnabled();
  const prompt = enabled ? (await getTranscriptPromptText()).trim() : "";
  if (!prompt) return reviewTranscriptText.value;
  return `${prompt}\n\nTranscript:\n${reviewTranscriptText.value}`;
}

async function copyTranscript() {
  try {
    await navigator.clipboard.writeText(await transcriptForClipboard());
  } catch (err) {
    console.error("Failed to copy transcript", err);
    return;
  }
  clearTimeout(transcriptCopiedResetTimer);
  reviewTranscriptCopyBtn.classList.add("copied");
  transcriptCopyIcon.hidden = true;
  transcriptCopiedIcon.hidden = false;
  transcriptCopiedResetTimer = setTimeout(() => {
    reviewTranscriptCopyBtn.classList.remove("copied");
    transcriptCopyIcon.hidden = false;
    transcriptCopiedIcon.hidden = true;
  }, 1500);
}

// Everything in the review pane that comes from the attempt record rather
// than the video file. Split out from enterReviewMode so transcription
// landing can refresh it in place - re-entering review would reload the
// video element and yank playback back to the start.
export function renderReviewDetails(attempt) {
  if (!isReviewing) return;

  // Delay keeps its own slot next to the button. It's the one figure here
  // that isn't about how you spoke - it measures the gap before you started.
  const delayText = formatResponseDelay(attempt.responseDelayMs);
  reviewDelayEl.textContent = delayText ?? "";
  reviewDelayEl.hidden = !delayText;

  renderReviewStats([
    // Ordered by what actually changes how you'd practise. Speaking too fast
    // is the classic interview problem, a pace that drifts catches rushing
    // the ending, and fillers are the single most common piece of feedback
    // anyone gets.
    {
      label: "Speech",
      values: [
        formatWpm(attempt.wpm),
        formatPaceRange(attempt.paceMinWpm, attempt.paceMaxWpm),
        // Only worth showing when there's a transcript to have counted it
        // from - "0 fillers" against no transcript reads as a result rather
        // than an absence of one.
        attempt.transcript ? formatFillers(countFillers(attempt.transcript)) : null,
      ],
    },
    // Diagnostic rather than directly actionable: a long unbroken run points
    // at rambling and the pause figures at hesitation, but they're read
    // alongside the video rather than acted on by themselves. Talking ratio
    // is the weakest of the lot and sits last for that reason.
    {
      label: "Rhythm",
      values: [
        formatLongestStretch(attempt.longestStretchMs),
        formatPauses(attempt.pauseCount),
        formatLongestPause(attempt.longestPauseMs),
        formatSpeakingRatio(attempt.speakingRatio),
      ],
    },
    // The Rhythm row above is empty for these attempts, and an unexplained
    // gap reads as "nothing was said". Saying why is better than either
    // showing figures the sampling loop couldn't actually measure, or
    // leaving the absence unaccounted for.
    {
      label: "Timing",
      values: [attempt.measurementInterrupted ? "not measured, window was hidden while recording" : null],
    },
  ]);

  reviewTranscriptRow.hidden = false;
  if (attempt.transcript) {
    reviewTranscriptWrap.hidden = false;
    reviewTranscriptEmpty.hidden = true;
    reviewTranscriptText.value = attempt.transcript;
    autosizeTextarea(reviewTranscriptText);
  } else {
    reviewTranscriptWrap.hidden = true;
    reviewTranscriptEmpty.hidden = false;
    // Four different reasons there's no transcript, and only one of them is
    // fixed by opening Settings. Transcription is still running (wait), it
    // failed (show why), it ran and heard nothing (nothing to do), or WPM was
    // off for this attempt (turn it on) - telling someone to enable a setting
    // that's already on, or that's mid-download, is the wrong advice twice
    // over, and telling them nothing was heard when transcription crashed is
    // worse than either.
    if (attempt.transcribing) {
      reviewTranscriptEmptyText.textContent = "Transcribing on this device…";
      reviewTranscriptSettingsBtn.hidden = true;
    } else if (attempt.transcriptError) {
      reviewTranscriptEmptyText.textContent = `Transcription failed: ${attempt.transcriptError}`;
      reviewTranscriptSettingsBtn.hidden = true;
    } else if (attempt.transcript === "") {
      reviewTranscriptEmptyText.textContent = "No speech detected in this recording.";
      reviewTranscriptSettingsBtn.hidden = true;
    } else {
      reviewTranscriptEmptyText.textContent =
        "No transcript for this attempt. Turn on Transcribe to capture one for your next recording.";
      reviewTranscriptSettingsBtn.hidden = false;
    }
    // Static text on a job with no progress to report reads as stalled. The
    // pulsing dot is the only thing telling you it's still working.
    reviewTranscriptEmpty.classList.toggle("transcribing", Boolean(attempt.transcribing));
  }

  // The stats block grows when transcription lands (the Speech row picks up
  // wpm, pace and fillers), and that block is part of the player's height
  // budget - without this the video would keep its old size and the panel
  // would start scrolling.
  updateViewfinderSize();
}

export function isReviewingNow() {
  return isReviewing;
}

// Lets main.js's global keydown handler redirect an ordinary typed character
// into the notes field without the user clicking into it first - the same
// "just start typing" shortcut a search box gets in other apps. Appends
// rather than replacing (typing is rarely the first thing written on a
// review) and reuses the review textarea's own autosize rather than waiting
// for its oninput handler, since setting .value directly doesn't fire one.
export function typeIntoReviewNotes(char) {
  if (!isReviewing) return;
  reviewNotesInput.focus();
  const end = reviewNotesInput.value.length;
  reviewNotesInput.value += char;
  reviewNotesInput.setSelectionRange(end + 1, end + 1);
  autosizeTextarea(reviewNotesInput);
}

export function exitReviewMode() {
  if (!isReviewing) return;

  isReviewing = false;
  previewEl.controls = false;
  previewEl.removeAttribute("src");
  previewEl.load();
  previewEl.muted = true;

  // The camera is always off at this point - enterReviewMode stopped it and
  // nothing restores it until the enableCamera() call at the end of this
  // function. There used to be a `previewEl.srcObject = stream` here, which
  // only ever assigned null.
  viewfinderEmptyEl.hidden = false;
  viewfinderEl.classList.remove("reviewing");
  reviewIndicatorEl.hidden = true;
  recIndicatorEl.hidden = false;
  recordBtn.hidden = false;
  backToLiveBtn.hidden = true;
  updatePrepNotesVisibility();

  reviewStatsRow.hidden = true;
  reviewDelayEl.hidden = true;
  reviewTranscriptRow.hidden = true;
  reviewNotesRow.hidden = true;
  reviewNotesInput.onblur = null;
  reviewNotesInput.oninput = null;
  viewfinderMetaEl.hidden = true;

  updateRecordButtonState();
  updateCameraToggleUI();
  updateViewfinderSize();
  onExitReview();

  // Not awaited - re-acquiring the camera shouldn't block the rest of the
  // exit-review teardown above, it can finish on its own a moment later.
  if (cameraWasEnabledBeforeReview) {
    enableCamera();
  }
}

// Prep notes is resizable and, unlike the transcript/review notes, is meant
// to compete with the player for space (that's the point of resizing it) -
// these keep that trade sane at both ends.
const MIN_VIDEO_HEIGHT = 160;
const PREP_NOTES_DEFAULT_HEIGHT = 90;
const PREP_NOTES_MIN_HEIGHT = 48;

// Shaved off the final computed height in updateViewfinderSize, not here -
// see the comment there for why an exact-fit computation is worth padding.
const LAYOUT_SAFETY_MARGIN = 2;

// recorderPanelEl.clientHeight is stable regardless of content - it has
// overflow-y: auto, so overflowing children scroll instead of growing the
// box. This is the space left over for the player and the notes drawer
// combined, after the chrome that should always stay visible alongside
// them. Transcript and review notes are deliberately left out here: unlike
// prep notes, they're meant to scroll with the rest of the panel instead of
// competing with the player for space.
function computeAvailableHeightForVideoAndNotes() {
  const panelStyle = getComputedStyle(recorderPanelEl);
  const verticalPadding = parseFloat(panelStyle.paddingTop) + parseFloat(panelStyle.paddingBottom);
  const gap = parseFloat(panelStyle.rowGap) || 0;

  // liveReadoutsEl isn't listed separately - it renders inline inside
  // recordControlsEl (next to the record button) rather than as its own
  // stacked row, so its height is already covered by recordControlsEl's.
  // reviewStatsRow *is* its own row, and a wrapping one, so it has to be
  // measured - it's only present in review mode, which the hidden filter
  // below handles.
  const alwaysVisible = [
    viewfinderMetaEl,
    cameraToggleRowEl,
    currentQuestionEl,
    recordControlsEl,
    reviewStatsRow,
  ].filter((el) => !el.hidden);
  // offsetHeight covers padding and border but not margin, so a margin on
  // any of these would go unbudgeted and quietly oversize the player - the
  // same mistake that let the notes drawer push the record button off-panel.
  // Measured explicitly rather than relying on nobody ever adding one.
  const chromeHeight = alwaysVisible.reduce((sum, el) => {
    const style = getComputedStyle(el);
    return sum + el.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
  }, 0);
  const gapsCount = alwaysVisible.length; // one gap between each always-visible element and the player
  return recorderPanelEl.clientHeight - verticalPadding - chromeHeight - gapsCount * gap;
}

// The drawer's fixed parts (resize handle + "Prep notes" bar), excluding the
// resizable body. Subtracting the body's live height cancels out whatever the
// collapse transition happens to be animating it to at this instant, so this
// stays correct mid-animation.
function prepNotesChromeHeight() {
  return prepNotesRow.offsetHeight - prepNotesBodyEl.offsetHeight;
}

// How tall the drawer is *going* to be, not how tall it is right now.
// .prep-notes-body transitions its height, and applyPrepNotesCollapsed()
// recalculates the layout the moment it changes it - so reading offsetHeight
// off the DOM there measures the value being animated away from. Collapsing
// read the drawer as still open and left dead space under the video;
// re-expanding read it as still collapsed, oversized the video, and pushed
// the question and record button clean out of the panel.
function prepNotesDrawerHeight() {
  if (prepNotesRow.hidden) return 0;
  return prepNotesChromeHeight() + (prepNotesCollapsed ? 0 : prepNotesHeight);
}

function updateViewfinderSize() {
  viewfinderEl.style.flex = "0 0 auto";

  const panelStyle = getComputedStyle(recorderPanelEl);
  const horizontalPadding = parseFloat(panelStyle.paddingLeft) + parseFloat(panelStyle.paddingRight);
  const gap = parseFloat(panelStyle.rowGap) || 0;
  const availableWidth = recorderPanelEl.clientWidth - horizontalPadding;

  // Measured once and passed down. reconcilePrepNotesHeight computes this
  // exact value via computeMaxPrepNotesHeight, and it cannot change between
  // the two calls - so doing it twice just doubled the forced layout passes
  // this function costs, on the code path a prep-notes drag runs per frame.
  const available = computeAvailableHeightForVideoAndNotes();
  reconcilePrepNotesHeight(available);

  let availableHeight = available;
  if (!prepNotesRow.hidden) {
    // One more gap between the player/controls and the drawer itself.
    availableHeight -= prepNotesDrawerHeight() + gap;
  }
  // This sizes the video to exactly fill what's left, and .recorder-panel's
  // overflow-y:auto turns any positive overflow into a real scrollbar - even
  // a fraction of a pixel. getComputedStyle/offsetHeight can round slightly
  // differently between platforms and display scales, so an exact-fit
  // computation that holds on one can overflow by a hair on another. A small deliberate margin costs nothing visible
  // and removes that whole class of engine-dependent scrollbar.
  availableHeight -= LAYOUT_SAFETY_MARGIN;

  if (availableWidth <= 0 || availableHeight <= 0) return;

  // Both dimensions are floored to whole pixels. Left fractional, the
  // width-bound branch below produced heights like 366.75px, and those
  // fractional positions accumulate down the panel's flex column until the
  // drawer at the bottom lands a few tenths past the padding edge - which
  // the panel reports as real scrollable overflow and Windows draws a
  // permanent scrollbar for. The height-bound branch never showed it, because
  // availableHeight is already whole.
  const widthIfHeightBound = availableHeight * VIEWFINDER_ASPECT;
  let finalWidth;
  let finalHeight;
  if (widthIfHeightBound <= availableWidth) {
    // Panel height is the binding constraint.
    finalWidth = Math.floor(widthIfHeightBound);
    finalHeight = Math.floor(availableHeight);
  } else {
    // Panel width is the binding constraint.
    finalWidth = Math.floor(availableWidth);
    finalHeight = Math.floor(finalWidth / VIEWFINDER_ASPECT);
  }
  viewfinderEl.style.width = `${finalWidth}px`;
  viewfinderEl.style.height = `${finalHeight}px`;

  // Keep the review-mode info bar, and the camera toggle/waveform row,
  // the same width as the player itself - otherwise they stretch to the
  // panel's full width (via .recorder-panel's flex stretch) and drift away
  // from the video's actual left edge whenever the panel is wider than the
  // aspect-ratio-locked, centered video (e.g. with both side panels
  // retracted).
  viewfinderMetaEl.style.width = `${finalWidth}px`;
  cameraToggleRowEl.style.width = `${finalWidth}px`;
  // Same reasoning, and fixes a real complaint: .current-question used to
  // carry a flat 560px CSS max-width with no relation to the actual video
  // width, so on a wide window with plenty of room it wrapped a long
  // question early anyway, then crowded the record button underneath it.
  // Tying it to finalWidth lets it use exactly as much width as the video
  // itself has to give before it needs a second line.
  currentQuestionEl.style.width = `${finalWidth}px`;
}

function initViewfinderSizing() {
  updateViewfinderSize();
  new ResizeObserver(() => {
    updateViewfinderSize();
    // A narrower panel wraps the same transcript/notes text into more lines,
    // but each textarea's height was fixed at whatever scrollHeight needed
    // at the width it was LAST sized for - autosizeTextarea only ever ran
    // once, when the text was first shown. Without re-running it here, the
    // extra wrapped lines a resize creates are clipped by .notes-input's
    // overflow: hidden rather than shown.
    if (!reviewTranscriptWrap.hidden) autosizeTextarea(reviewTranscriptText);
    if (!reviewNotesRow.hidden) autosizeTextarea(reviewNotesInput);
  }).observe(recorderPanelEl);
}

function syncPrepNotesBodyHeight() {
  if (prepNotesCollapsed) return;
  prepNotesBodyEl.style.height = `${prepNotesHeight}px`;
  prepNotesBodyEl.style.maxHeight = `${prepNotesHeight}px`;
}

function applyPrepNotesCollapsed() {
  prepNotesRow.classList.toggle("collapsed", prepNotesCollapsed);
  if (prepNotesCollapsed) {
    prepNotesBodyEl.style.height = "0px";
    prepNotesBodyEl.style.maxHeight = "0px";
  } else {
    syncPrepNotesBodyHeight();
  }
  // Collapsing/expanding changes how much of the panel the drawer takes up.
  updateViewfinderSize();
}

async function initPrepNotesToggle() {
  prepNotesCollapsed = await getPrepNotesCollapsed();
  applyPrepNotesCollapsed();

  prepNotesToggleBtn.addEventListener("click", () => {
    prepNotesCollapsed = !prepNotesCollapsed;
    applyPrepNotesCollapsed();
    setPrepNotesCollapsed(prepNotesCollapsed);
  });
}

// How tall the notes drawer is allowed to grow: whatever's left in the panel
// after the always-visible chrome, minus enough to keep the player at a
// sane minimum size - resizing notes shouldn't be able to squeeze the video
// down to nothing.
// `available` is passed in by callers that have already measured it, since
// each measurement is a forced layout pass over five elements.
function computeMaxPrepNotesHeight(available = computeAvailableHeightForVideoAndNotes()) {
  const gap = parseFloat(getComputedStyle(recorderPanelEl).rowGap) || 0;
  const maxForBody = available - MIN_VIDEO_HEIGHT - gap - prepNotesChromeHeight();
  return Math.max(PREP_NOTES_MIN_HEIGHT, maxForBody);
}

// The saved/dragged height is only ever checked against available space
// while actively dragging - reshrinking the window afterwards (or loading a
// height saved on a bigger window) left it stale, overflowing the panel and
// pushing the record button out of view instead of shrinking to fit. Called
// on every size recalculation so it can never go stale again. Doesn't
// persist the clamp - that would overwrite the user's real preference just
// because the window happened to be small at the time.
function reconcilePrepNotesHeight(available) {
  if (prepNotesRow.hidden || prepNotesCollapsed) return;
  const max = computeMaxPrepNotesHeight(available);
  if (prepNotesHeight > max) {
    prepNotesHeight = max;
    syncPrepNotesBodyHeight();
  }
}

async function initPrepNotesResize() {
  // initPrepNotesToggle runs right after this and applies it (collapsed or
  // not), so there's no need to touch the DOM with it here too.
  prepNotesHeight = (await getPrepNotesHeight()) ?? PREP_NOTES_DEFAULT_HEIGHT;

  prepNotesResizeHandleEl.addEventListener("mousedown", (event) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = prepNotesBodyEl.offsetHeight;
    prepNotesResizeHandleEl.classList.add("dragging");
    prepNotesBodyEl.classList.add("resizing");

    // mousemove fires faster than the display refreshes, and each
    // updateViewfinderSize is a run of forced layout passes. One resize per
    // frame is all that can be seen anyway.
    let pendingFrame = null;

    function onMove(moveEvent) {
      const deltaY = startY - moveEvent.clientY; // dragging up grows the drawer
      const max = computeMaxPrepNotesHeight();
      prepNotesHeight = Math.min(max, Math.max(PREP_NOTES_MIN_HEIGHT, startHeight + deltaY));
      syncPrepNotesBodyHeight();
      if (pendingFrame === null) {
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = null;
          updateViewfinderSize();
        });
      }
    }

    function onUp() {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      // The drag can end between frames, leaving the last move unapplied.
      if (pendingFrame !== null) {
        cancelAnimationFrame(pendingFrame);
        pendingFrame = null;
        updateViewfinderSize();
      }
      prepNotesResizeHandleEl.classList.remove("dragging");
      prepNotesBodyEl.classList.remove("resizing");
      setPrepNotesHeight(prepNotesHeight);
    }

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// Short by design: this line is restored after a download finishes, and the
// full explanation now lives in the ⓘ tooltip beside the label rather than
// as three lines of prose under the switch.
const WHISPER_WPM_HINT = "Transcribe your recording after you stop, with a speaking-pace estimate.";

async function initWpmToggle() {
  wpmToggleHint.textContent = WHISPER_WPM_HINT;
  wpmEnabled = await getWpmEnabled();

  // The setting lives in library.json, inside Videos/flight-recorder, so it
  // survives an uninstall along with the rest of the library - that folder is
  // meant to be portable and carrying your preferences is the point. The model
  // does NOT: it's app infrastructure and lives in the OS app-data directory.
  // So the two can legitimately disagree, and when they do the setting is the
  // one that's wrong. Switching WPM off here means the next time it's turned
  // on, the download is offered and consented to properly, rather than being
  // fetched silently on the next recording.
  if (wpmEnabled && !(await whisperModelPresent())) {
    wpmEnabled = false;
    await setWpmEnabled(false);
  }
  wpmToggleInput.checked = wpmEnabled;

  wpmToggleInput.addEventListener("change", async () => {
    const turningOn = wpmToggleInput.checked;
    // Asked of the filesystem every time, not of a stored flag. A stored flag
    // is exactly what let the app skip this dialog on a device where the model
    // had been removed.
    if (turningOn && !(await whisperModelPresent())) {
      // Settings and the confirm dialog share the same overlay styling/
      // z-index, so with Settings still open the confirm dialog would be
      // fully covered by it (and unclickable) - close Settings out of the
      // way first, then bring the confirm prompt forward on its own.
      document.getElementById("settings-overlay").hidden = true;
      // keepOpenOnConfirm: true - clicking Download carries this same
      // dialog through into the progress state below, rather than closing
      // it and leaving the only feedback a hint line in Settings (which is
      // exactly where the user isn't looking, since Settings just closed).
      const confirmed = await showConfirm({
        title: "Download speech model?",
        message:
          "Transcribe needs a one-time ~80MB download (a local speech-to-text model). After that, it runs fully on this device - nothing is uploaded per recording.",
        confirmLabel: "Download",
        keepOpenOnConfirm: true,
      });
      if (!confirmed) {
        wpmToggleInput.checked = false;
        return;
      }

      wpmToggleInput.disabled = true;
      wpmToggleHint.textContent = "Downloading speech model…";
      setModalProgress({
        title: "Downloading speech model…",
        message: "This happens once. It'll run fully on this device from now on.",
        percent: 0,
      });

      const unlisten = await listen("whisper-download-progress", (event) => {
        const { downloaded, total } = event.payload;
        const percent = total ? Math.round((downloaded / total) * 100) : null;
        setModalProgress({
          percent,
          detail: total ? `${formatBytes(downloaded)} / ${formatBytes(total)}` : formatBytes(downloaded),
        });
      });

      try {
        await downloadWhisperModel();
        // Nothing to record afterwards: the model file on disk is the only
        // answer to "is it downloaded", and a second copy of that answer in
        // library.json is what let the two drift apart.
        // Waited on, not fire-and-forget - the user asked to be told
        // explicitly that the download finished, not have the dialog just
        // vanish and leave them to notice the toggle is now enabled.
        await finishModal({
          title: "Speech model downloaded",
          message: "Transcribe is ready to use.",
        });
      } catch (err) {
        console.error("Failed to download speech model", err);
        // showAlert() reconfigures the same still-open dialog (title,
        // message, buttons, hides the progress bar) rather than needing a
        // separate close step first.
        await showAlert({ title: "Download failed", message: String(err?.message ?? err) });
        wpmToggleInput.checked = false;
        return;
      } finally {
        // Both branches used to repeat these three lines, and neither ran if
        // anything between the download and the dialog threw - which left a
        // progress listener attached for the rest of the session and the
        // toggle stuck disabled.
        unlisten();
        wpmToggleInput.disabled = false;
        wpmToggleHint.textContent = WHISPER_WPM_HINT;
      }
    }
    wpmEnabled = wpmToggleInput.checked;
    setWpmEnabled(wpmEnabled);
  });
}

// The toggle and the text are independent settings on purpose (see store.js)
// - flipping the toggle off never touches the saved text, so turning it back
// on doesn't mean re-typing it.
async function initTranscriptPromptToggle() {
  [transcriptPromptEnabled, transcriptPromptText] = await Promise.all([
    getTranscriptPromptEnabled(),
    getTranscriptPromptText(),
  ]);
  transcriptPromptToggleInput.checked = transcriptPromptEnabled;
  transcriptPromptTextInput.value = transcriptPromptText;
  transcriptPromptTextInput.disabled = !transcriptPromptEnabled;
  autosizeTextarea(transcriptPromptTextInput);

  transcriptPromptToggleInput.addEventListener("change", () => {
    transcriptPromptEnabled = transcriptPromptToggleInput.checked;
    transcriptPromptTextInput.disabled = !transcriptPromptEnabled;
    setTranscriptPromptEnabled(transcriptPromptEnabled);
  });
  transcriptPromptTextInput.addEventListener("input", () => autosizeTextarea(transcriptPromptTextInput));
  transcriptPromptTextInput.addEventListener("blur", () => {
    transcriptPromptText = transcriptPromptTextInput.value;
    setTranscriptPromptText(transcriptPromptText);
  });
}

export async function initRecorder(options = {}) {
  onRecordingComplete = options.onRecordingComplete ?? (() => {});
  getSelectedQuestion = options.getSelectedQuestion ?? (() => null);
  onExitReview = options.onExitReview ?? (() => {});
  onNotesChange = options.onNotesChange ?? (() => {});
  onScoreChange = options.onScoreChange ?? (() => {});
  onOpenSettings = options.onOpenSettings ?? (() => {});
  onPrepNotesChange = options.onPrepNotesChange ?? (() => {});

  recordBtn.addEventListener("click", toggleRecording);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  backToLiveBtn.addEventListener("click", exitReviewMode);
  reviewTranscriptSettingsBtn.addEventListener("click", onOpenSettings);
  reviewTranscriptCopyBtn.addEventListener("click", copyTranscript);
  cameraToggleBtn.addEventListener("click", toggleCamera);
  prepNotesInput.addEventListener("blur", () => {
    if (currentQuestion) onPrepNotesChange(currentQuestion.id, prepNotesInput.value);
  });
  enableTabIndent(prepNotesInput);
  enableTabIndent(reviewNotesInput);
  updateCameraToggleUI();
  initViewfinderSizing();
  sizeWaveformCanvas();
  waveformStrokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || waveformStrokeStyle;
  drawIdleWaveform();
  new ResizeObserver(() => {
    sizeWaveformCanvas();
    if (!mediaRecorder || mediaRecorder.state !== "recording") drawIdleWaveform();
  }).observe(waveformCanvasEl);
  // Independent store reads, so they overlap. initPrepNotesToggle stays
  // sequential after the resize init: it applies the drawer height that
  // initPrepNotesResize loads, so it has to see the loaded value.
  await Promise.all([initWpmToggle(), initTranscriptPromptToggle(), initPrepNotesResize()]);
  await initPrepNotesToggle();

  // Restore last session's camera state - but only ever from here, once, at
  // startup. Every other path to the camera turning on is still the toggle
  // button itself, so this can only ever resume a state the user themselves
  // already chose (and already granted permission for), never surprise a
  // first-time user with a cold permission prompt.
  if (options.cameraEnabled) {
    enableCamera();
  }
}
