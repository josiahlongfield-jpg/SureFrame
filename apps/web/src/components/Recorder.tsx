"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVideoFrame } from "@/lib/videoFrame";
import { useRouter } from "next/navigation";
import MicLevel from "./MicLevel";
import ConfirmDialog from "./ConfirmDialog";
import * as store from "@/lib/recorder/store";
import { fingerprint, frameSealer, generateKey, wrapKey } from "@/lib/e2e/crypto";
import { browserTimeZone } from "@/lib/schedule";
import { thumbFromTrack } from "@/lib/thumb";
import { ChunkedUploader, FatalUploadError, keepLeftover, lockName, mayRecover, readyIn, recoverInterrupted, type UploadState } from "@/lib/recorder/uploader";
import { listLeftovers, removeLeftover, saveLeftover } from "@/lib/recorder/leftover";
import { useLeaveGuard } from "@/lib/recorder/leaving";
import { reportClientError } from "@/lib/clientError";
import {
  bitrateFor,
  canRecord,
  getCamera,
  blockedBySystem,
  getCameraAndMic,
  getMic,
  getScreen,
  mixAudio,
  openCameraBubble,
  type BubbleControls,
  pickMimeType,
  stopAll,
  type CameraPick,
  type Facing,
  type Mode,
  type Quality,
} from "@/lib/recorder/media";
import { CAMERA_CORNERS, CIRCLE, canComposeCamera, composeCamera, type CameraCorner } from "@/lib/recorder/compose";
import { cameraSides, hasFrontAndBack, isPhone } from "@/lib/recorder/cameras";
import { bubbleRecording, watchExtension, type BubbleHealth } from "@/lib/recorder/extension";
import ExtensionPrompt, { extensionPromptSkipped, extensionUrl } from "./ExtensionPrompt";

type Phase = "setup" | "countdown" | "recording" | "paused" | "finishing";

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "screen+camera", label: "Screen + Camera", hint: "Your screen, with your camera in a circle in the corner" },
  { id: "screen", label: "Screen only", hint: "Just your screen and voice" },
  { id: "camera", label: "Camera only", hint: "A face-to-camera message" },
];

const fmt = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The extension's page in the browser's store, once it's published. */
const EXTENSION_URL = process.env.NEXT_PUBLIC_EXTENSION_URL;

const NO_CAMERA = "No camera found on this device. If you've just plugged one in, it will appear here once your computer finds it.";
const CAMERA_BUSY = "Your camera is being used by another app, such as a video-call app or the Camera app. Close it and come back to this page.";
const CAMERA_PERMISSION = "Camera permission is needed for this mode. Allow it in your browser's address bar, or choose Screen only.";
const CAMERA_ERRORS = [NO_CAMERA, CAMERA_BUSY, CAMERA_PERMISSION];
/** Pressing Start with the microphone (or, in Camera only, the camera) blocked in the browser. */
const MIC_BLOCKED = "Microphone permission is needed to record. Allow it in your browser's address bar, then press Start again.";
const CAMERA_MIC_BLOCKED = "Camera and microphone permission is needed to record. Allow both in your browser's address bar, then press Start again.";
const NO_UPLOAD: UploadState = { uploadedBytes: 0, bufferedBytes: 0, retrying: false };

/**
 * The microphones to choose from. Browsers also list their own "default" (and on Windows "communications") entry, the
 * same microphone again under another name; "Default microphone" already is that choice, so they're left out (V73).
 */
const realMics = (all: MediaDeviceInfo[]) => all.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications");

export default function Recorder({
  maxResolution,
  maxDurationMin,
  freeVideos,
  teamKey,
  recordedBefore = false,
}: {
  maxResolution: Quality;
  maxDurationMin: number;
  /** Free: how many of the plan's videos in total are left. */
  freeVideos: { left: number; limit: number } | null;
  teamKey: CryptoKey;
  /** This person has recorded before: the camera position, camera, microphone and quality start folded away (D12). */
  recordedBefore?: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("screen+camera");
  const [quality, setQuality] = useState<Quality>(Math.min(1080, maxResolution) as Quality);
  const [cams, setCams] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [camId, setCamId] = useState<string>();
  // Phones and tablets pick Front or Rear camera rather than one of every lens they list.
  const [frontBack, setFrontBack] = useState(false);
  const [facing, setFacing] = useState<Facing>("user");
  const camPick = useMemo<CameraPick>(() => (frontBack ? { facing } : camId ? { deviceId: camId } : undefined), [frontBack, facing, camId]);
  const [micId, setMicId] = useState<string>();
  const [phase, setPhase] = useState<Phase>("setup");
  const [count, setCount] = useState(3);
  const [elapsed, setElapsed] = useState(0);
  const [upload, setUpload] = useState<UploadState>(NO_UPLOAD);
  const [error, setError] = useState<string>();
  // The plan's videos are used up: the error links to the plans.
  const [upgrade, setUpgrade] = useState(false);
  // A recording holds a place from the moment it starts; one deleted before it finished gives it back.
  const [freeLeft, setFreeLeft] = useState(freeVideos?.left ?? null);
  const placeBack = () => setFreeLeft((n) => (n === null ? n : n + 1));
  const [notice, setNotice] = useState<string>();
  // Set once we know there's no camera: camera options then flash the notice instead of retrying.
  const [noCamera, setNoCamera] = useState(false);
  // Bumped to ask for the camera again (one was plugged in, or another app let go of it).
  const [camRetry, setCamRetry] = useState(0);
  const [flash, setFlash] = useState(0);
  const [recovered, setRecovered] = useState<string[]>([]);
  const [recovering, setRecovering] = useState<number | null>(null);
  // "Discard and start over" asks first; the recording is paused meanwhile, and carries on if they keep it.
  const [confirmDiscard, setConfirmDiscard] = useState<{ wasRecording: boolean } | null>(null);
  const [bubbleOpen, setBubbleOpen] = useState(false);
  // Recording the whole screen with the camera drawn in: no floating window, it would be recorded too.
  const [wholeScreen, setWholeScreen] = useState(false);
  // The SureFrame browser extension's version, when it's installed: its floating bubble is then the camera in a
  // screen recording, on every web page, with Pause and Stop beside it (lib/recorder/extension.ts).
  const [extension, setExtension] = useState<string | null>(null);
  useEffect(() => watchExtension(setExtension), []);
  // A computer browser the extension is for (Chrome, Edge, Brave and the like), where it isn't installed yet.
  const [extensionBrowser, setExtensionBrowser] = useState(false);
  useEffect(() => setExtensionBrowser(!!EXTENSION_URL && canComposeCamera() && !isPhone()), []);
  // Pressing Start for a Screen + Camera recording without the extension first asks to add it (ExtensionPrompt).
  // Screen only has no camera bubble, so it just starts (O47).
  const [extensionAsk, setExtensionAsk] = useState(false);
  function requestStart() {
    if (mode === "screen+camera" && extensionBrowser && !extension && canShareScreen && !extensionPromptSkipped()) setExtensionAsk(true);
    else void start();
  }
  // With the extension: the camera circle is drawn into the video right now, because the bubble isn't on screen.
  const [circleNow, setCircleNow] = useState(false);
  // Screen + Camera with the extension, sharing one window: the bubble can't be inside another app's window, so the
  // camera is the corner circle in the video and the bubble shows just Pause and Stop (Josiah 2026-10-21).
  // The same when the whole screen is shared on a computer with more than one screen ("screens").
  const [windowShare, setWindowShare] = useState<"window" | "screens" | null>(null);
  const bubbleLink = useRef<ReturnType<typeof bubbleRecording> | null>(null);
  // Phones and tablets can't share their screen from a browser, so they only get camera mode.
  const [canShareScreen, setCanShareScreen] = useState(true);
  // On a phone the screen modes are shown greyed, with why, even where the browser claims it could.
  const [phone, setPhone] = useState(false);
  // Firefox can neither draw the camera into the video nor float it over other windows.
  const [cameraWithScreen, setCameraWithScreen] = useState(true);
  // Safari floats the camera in a bubble but can't draw it into the video: it's only in the video when the whole screen is shared.
  const [composes, setComposes] = useState(true);
  // Whether this browser can float the camera in its own small window (not Firefox).
  const [canBubble, setCanBubble] = useState(true);
  // Where the camera circle sits in a Screen + camera recording: bottom left unless the
  // person drags it or picks another corner, before or while recording. Remembered in this browser.
  const [corner, setCorner] = useState<CameraCorner>("bottom-left");
  const cornerNow = useRef(corner);
  const composer = useRef<{ move: (c: CameraCorner) => void } | null>(null);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(CORNER_KEY) as CameraCorner | null;
      if (saved && CAMERA_CORNERS.includes(saved)) setCorner(saved);
    } catch {}
  }, []);
  useEffect(() => {
    cornerNow.current = corner;
    composer.current?.move(corner);
    try {
      localStorage.setItem(CORNER_KEY, corner);
    } catch {}
  }, [corner]);
  useEffect(() => {
    setCameraWithScreen(canComposeCamera() || "documentPictureInPicture" in window || document.pictureInPictureEnabled === true);
    setComposes(canComposeCamera());
    setCanBubble("documentPictureInPicture" in window || document.pictureInPictureEnabled === true);
  }, []);
  useEffect(() => {
    setFrontBack(hasFrontAndBack());
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setCanShareScreen(false);
      setMode("camera");
      // Phones record 720p: lighter on memory and battery, and plenty for a phone screen.
      setQuality(720);
    } else if (isPhone()) {
      // A phone whose browser offers screen sharing still records with the camera: phone browsers can't record the screen in practice.
      setMode("camera");
      setPhone(true);
    }
  }, []);

  const preview = useRef<HTMLVideoElement>(null);
  // The camera preview takes the camera's own shape (portrait on most phones), so it fills its frame.
  // Hidden until the picture fills it, starting in the shape the camera had last time, and drawn fresh if it changes
  // size while showing, so it's never a small picture inside the frame.
  const frame = useVideoFrame("70vh", { remember: "sureframe.cameraShape", onNewSize: () => setPreviewKey((k) => k + 1) });
  const frameRef = frame.ref;
  const previewRef = useCallback(
    (v: HTMLVideoElement | null) => {
      preview.current = v;
      // The preview moves between the big frame and the small circle while recording, and is a new element for each
      // new stream (previewKey). Pictures only: when recording, the stream also carries the mic.
      if (v && camStream.current && !v.srcObject) {
        v.srcObject = new MediaStream(camStream.current.getVideoTracks());
        // Started here too: autoplay alone sometimes leaves a new preview paused on a blank frame.
        v.play().catch(() => {});
      }
      frameRef(v);
    },
    [frameRef],
  );
  const camStream = useRef<MediaStream | null>(null);
  /**
   * A new preview <video> for each new camera stream. Safari keeps drawing a replaced stream at the old one's size
   * (after another quality or camera, a small picture with a wide border, all through the recording), so the preview
   * is drawn fresh instead: previewRef gives the new element the stream and the frame measures its shape again.
   */
  const [previewKey, setPreviewKey] = useState(0);
  /** Camera only: the preview stream, which also carries the mic, for the level meter (see the preview effect). */
  const [previewMic, setPreviewMic] = useState<MediaStream | null>(null);
  /** The latest ask for the camera preview; the next waits for it, so the camera is never opened twice at once. */
  const cameraAsk = useRef<Promise<unknown>>(Promise.resolve());
  /** Why a recording ended on its own, if it did. */
  const failure = useRef<string>(undefined);
  /** Cancel pressed during the countdown. */
  const cancelled = useRef(false);
  const live = useRef<{
    recorder: MediaRecorder;
    uploader: ChunkedUploader;
    streams: MediaStream[];
    closeAudio: () => void;
    closeBubble: () => void;
    releaseLock: () => void;
    /** With the extension: tells its bubble where the recording is up to. */
    tellBubble?: () => void;
    videoId: string;
    startedAt: number;
    accumulated: number;
    /** Chunks are encrypted in order before they are saved or uploaded. */
    sealing: Promise<void>;
    /** The recorder has been started (after the countdown). */
    started?: boolean;
    /** stop() has begun, so it runs once. */
    finishing?: boolean;
    /** How long the recording was when its latest piece came: its length if the browser stops the recorder by itself. */
    lastMs?: number;
  } | null>(null);

  // Leaving this page from inside the app (a link in the header, the Back button) doesn't close the tab, so nothing
  // else would finish a take that's under way: it would sit unfinished, holding its lock, or carry on unseen. A take
  // still counting down is called off (start() removes it again); one under way is finished the normal way. Declared
  // before the effect that lets go of the camera, so this runs first and the recorder hands over its last piece.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      cancelled.current = true;
      void actions.current.stop();
    };
  }, []);
  // A link inside the app pressed while recording asks first. If they go ahead, the recording is finished and saved,
  // and then the page they asked for opens.
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const leaveAfter = useRef<string | null>(null);
  useLeaveGuard(phase === "recording" || phase === "paused", setLeaveTo);

  // Finish anything a previous crash left behind.
  // Bumped when a part of a recording the server finished early may have been kept here, to offer it (LeftoverNotice).
  const [leftoverCheck, setLeftoverCheck] = useState(0);
  useEffect(() => {
    recoverInterrupted((id, s) => setRecovered((r) => [...r, s.replyTo ?? id]), setRecovering)
      .catch(() => {})
      .finally(() => setLeftoverCheck((n) => n + 1));
  }, []);

  const loadDevices = useCallback(async () => {
    const all = await navigator.mediaDevices.enumerateDevices();
    setCams(all.filter((d) => d.kind === "videoinput"));
    setMics(realMics(all));
  }, []);

  // Camera preview while setting up.
  useEffect(() => {
    if (phase !== "setup" || mode === "screen") {
      if (phase === "setup") {
        setError(undefined);
        stopAll(camStream.current);
        camStream.current = null;
      }
      return;
    }
    let cancelled = false;
    // Let go of the camera before asking again (another quality or camera), once any earlier ask has settled. A
    // camera that's still open is shared with the new request, which gets the picture it's already making cut to
    // the new size: smaller, and on a phone no longer upright. Opened fresh, it starts at the new size the way it
    // did the first time. Phones also cope badly with the camera opened twice at once.
    // Camera only opens the mic with the camera, and recording uses this very stream: opened again when recording
    // started, a phone's camera sometimes came back a different size and the picture shrank in its frame. Without
    // the mic (not allowed yet), the camera still shows and the mic is asked for again when recording starts.
    const asked = cameraAsk.current.then(() => {
      if (cancelled) return null;
      stopAll(camStream.current);
      camStream.current = null;
      // The closed camera's last picture goes too: the frame stays empty until the new one fills it.
      setPreviewKey((k) => k + 1);
      setPreviewMic(null);
      return mode === "camera" ? getCameraAndMic(camPick, micId, quality).catch(() => getCamera(camPick, quality)) : getCamera(camPick, quality);
    });
    cameraAsk.current = asked.catch(() => {});
    asked
      .then(async (s) => {
        if (!s) return;
        if (cancelled) return stopAll(s);
        stopAll(camStream.current);
        camStream.current = s;
        setPreviewKey((k) => k + 1);
        setPreviewMic(s.getAudioTracks().length ? s : null);
        setError((e) => (e && (CAMERA_ERRORS.includes(e) || e === blockedBySystem("camera or microphone")) ? undefined : e));
        await loadDevices();
      })
      .catch((err: Error) => {
        if (cancelled) return;
        // No camera at all (common on desktop computers): fall back to recording the screen.
        if (err.name === "NotFoundError" && canShareScreen) {
          setMode("screen");
          setNoCamera(true);
          setNotice("No camera found, so Screen only is selected. You can still talk over your screen.");
          return;
        }
        setError(
          err.name === "NotFoundError"
            ? NO_CAMERA
            : err.name === "NotReadableError" || err.name === "AbortError"
              ? CAMERA_BUSY
              : // The computer's own settings, not the browser's (macOS Privacy & Security): the address bar can't help.
                err.name === "NotAllowedError" && /system/i.test(err.message)
                ? blockedBySystem("camera or microphone")
                : CAMERA_PERMISSION,
        );
      });
    return () => {
      cancelled = true;
    };
    // The mic only matters to this request in Camera only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, camPick, quality, phase, loadDevices, canShareScreen, camRetry, mode === "camera" ? micId : undefined]);

  // A camera plugged in (or freed by another app) after the page opened: pick it up without a reload.
  useEffect(() => {
    if (phase !== "setup") return;
    const cameraDown = () => {
      const track = camStream.current?.getVideoTracks()[0];
      return !track || track.readyState === "ended";
    };
    const onDeviceChange = async () => {
      const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const found = all.filter((d) => d.kind === "videoinput");
      setCams(found);
      setMics(realMics(all));
      setCamId((id) => (id && !found.some((d) => d.deviceId === id) ? undefined : id));
      if (found.length > 0 && noCamera) {
        setNoCamera(false);
        setMode("screen+camera");
        setNotice("Camera found, so Screen + Camera is selected again.");
      } else if (mode !== "screen" && cameraDown()) {
        setCamRetry((n) => n + 1);
      }
    };
    // Coming back to the tab after closing another app that had the camera.
    const onFocus = () => {
      if (mode !== "screen" && cameraDown()) setCamRetry((n) => n + 1);
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    window.addEventListener("focus", onFocus);
    return () => {
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      window.removeEventListener("focus", onFocus);
    };
  }, [phase, mode, noCamera]);

  useEffect(() => {
    // In turn with the camera: a phone mutes a mic that's already open when another is opened.
    const ask = cameraAsk.current.then(() => getMic(undefined));
    cameraAsk.current = ask.then(stopAll, () => {});
    ask
      .then(() => loadDevices())
      .catch((err: Error) =>
        setError(
          err?.name === "NotAllowedError" && /system/i.test(err.message)
            ? blockedBySystem("camera or microphone")
            : "Microphone permission is needed to record. Allow it in your browser's address bar.",
        ),
      );
    return () => stopAll(camStream.current);
  }, [loadDevices]);

  // Timer + plan duration limit.
  useEffect(() => {
    if (phase !== "recording") return;
    const t = setInterval(() => {
      const l = live.current;
      if (!l) return;
      const ms = l.accumulated + (performance.now() - l.startedAt);
      setElapsed(ms);
      if (ms >= maxDurationMin * 60_000) void stop();
    }, 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, maxDurationMin]);

  // Warn before closing the tab mid-recording (recovery still has the data).
  useEffect(() => {
    if (phase === "setup") return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [phase]);

  // The latest seconds are saved the moment the page is hidden, the step before a phone closes a tab.
  useEffect(() => {
    if (phase !== "recording") return;
    const hidden = () => {
      const r = live.current?.recorder;
      if (document.visibilityState === "hidden" && r?.state === "recording") r.requestData();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, [phase]);

  // Nothing is sent while paused, so to the server a long pause looks like a recording that was left behind, which
  // it finishes by itself once SureFrame is opened somewhere else (lib/pieces.ts). A small "still here" every 30
  // seconds keeps it open. Its answer doesn't matter: a recording already finished is refused at the next piece.
  useEffect(() => {
    if (phase !== "paused") return;
    const t = setInterval(() => {
      const l = live.current;
      if (l) void fetch(`/api/videos/${l.videoId}/pieces`, { method: "POST" }).catch(() => {});
    }, 30_000);
    return () => clearInterval(t);
  }, [phase]);

  function durationNow() {
    const l = live.current;
    if (!l) return 0;
    const ms = l.accumulated + (l.recorder.state === "recording" ? performance.now() - l.startedAt : 0);
    // A recorder the browser stopped by itself (the camera or microphone went away) isn't "recording" any more:
    // the length is then what it was at its last piece, not just the time before the last pause.
    return Math.round(l.recorder.state === "inactive" ? Math.max(ms, l.lastMs ?? 0) : ms);
  }

  async function start() {
    setError(undefined);
    // A browser without what recording needs: said now, before anything is asked for or set up.
    if (!canRecord()) return setError("This browser can't record here. Update it, or use another up-to-date browser.");
    // Nor does the last take's upload count (or its error) show at the start of this one.
    setUpload(NO_UPLOAD);
    setLeaveTo(null);
    leaveAfter.current = null;
    // The "finished uploading" note is from before; it doesn't stay up during the next recording.
    setRecovered([]);
    setWholeScreen(false);
    setCircleNow(false);
    setWindowShare(null);
    // Setup notices (no camera, camera found) don't carry into the recording.
    if (!noCamera) setNotice(undefined);
    setUpgrade(false);
    failure.current = undefined;
    cancelled.current = false;
    const streams: MediaStream[] = [];
    let bubble: (() => void) | null = null;
    let composed: { close: () => void; bubbleSeen: (seen: boolean) => void } | null = null;
    // With the extension, its bubble and bar on every web page instead of the browser's floating window.
    const ext = mode !== "camera" && extension ? bubbleLink : null;
    let health: (h: BubbleHealth) => void = () => {};
    // The shared screen itself: sharing stopped before recording begins means there's nothing to record.
    let shared: MediaStreamTrack | undefined;
    // Set once the server has a video for this take, so a failed start can remove it again.
    let made: { videoId: string; releaseLock: () => void } | undefined;
    // The browser has the microphone or camera blocked: Start says so, as nothing else would. Cancelling the screen
    // picker has the same error name and stays silent; the computer's own settings are worded in the catch below.
    const allowed = <T,>(ask: Promise<T>, blocked: string) =>
      ask.catch((err: Error) => {
        throw err?.name === "NotAllowedError" && !/system/i.test(err.message) ? new Error(blocked) : err;
      });
    try {
      let video: MediaStreamTrack;
      if (mode === "camera") {
        // The preview's own stream when it has the mic, so the picture stays exactly as it was set up.
        const ready = camStream.current;
        const on = (t?: MediaStreamTrack) => t?.readyState === "live";
        let both: MediaStream;
        if (ready && on(ready.getVideoTracks()[0]) && on(ready.getAudioTracks()[0])) both = ready;
        else {
          // Otherwise one request for both, replacing the preview (see getCameraAndMic).
          await cameraAsk.current;
          stopAll(camStream.current);
          both = await allowed(getCameraAndMic(camPick, micId, quality), CAMERA_MIC_BLOCKED);
          camStream.current = both;
          // A fresh preview for the new stream.
          setPreviewKey((k) => k + 1);
        }
        streams.push(new MediaStream(both.getAudioTracks()));
        video = both.getVideoTracks()[0];
      } else {
        if (ext) {
          // The extension's bubble shows straight away, so you can see yourself while you pick what to share.
          ext.current?.end();
          ext.current = bubbleRecording(
            { id: crypto.randomUUID(), mode: mode === "screen+camera" && camStream.current ? "screen+camera" : "screen", cameraLabel: camStream.current?.getVideoTracks()[0]?.label },
            { command: (action) => void actions.current[action](), health: (h) => health(h), hello: () => live.current?.tellBubble?.() },
          );
          bubble = () => {
            ext.current?.end();
            ext.current = null;
          };
          setBubbleOpen(true);
        } else if (mode === "screen+camera" && camStream.current) {
          // The bubble first, while the click still counts: browsers won't open one after the screen picker.
          bubble = await openCameraBubble(camStream.current, () => setBubbleOpen(false), bubbleControls);
          setBubbleOpen(!!bubble);
        } else if (mode === "screen") {
          // Screen only: just the floating Pause/Stop bar, so the recording can be run from any window.
          bubble = await openCameraBubble(null, () => setBubbleOpen(false), bubbleControls);
          setBubbleOpen(!!bubble);
        }
        streams.push(await allowed(getMic(micId), MIC_BLOCKED));
        const screen = await getScreen(quality);
        streams.push(screen);
        video = screen.getVideoTracks()[0];
        shared = video;
        // The browser's own "Stop sharing" button ends the recording cleanly.
        video.addEventListener("ended", () => void stop());
        // Screen only, whole screen: the floating bar would be recorded too, so it closes (this tab has the buttons).
        // The extension's bar stays: it's small, can be tucked away, and is what lets you stop from anywhere.
        if (mode === "screen" && !ext && (video.getSettings() as { displaySurface?: string }).displaySurface === "monitor") {
          bubble?.();
          bubble = null;
          setBubbleOpen(false);
        }
        // The camera goes into the video as a circle in the chosen corner, whatever was shared.
        const camTrack = camStream.current?.getVideoTracks()[0];
        if (mode === "screen+camera" && camTrack && canComposeCamera()) {
          const surface = (shared.getSettings() as { displaySurface?: string }).displaySurface;
          // One window shared: the circle is the camera the whole way through, and the bubble keeps just its bar. The
          // same for a whole screen on a computer with more than one: the extension can't tell which screen the
          // bubble is on, so it can't tell whether the bubble is in the video (REC-15).
          const barOnly = !!ext && (surface === "window" || (surface === "monitor" && (window.screen as Screen & { isExtended?: boolean }).isExtended === true));
          if (barOnly) {
            ext.current?.setMode("screen");
            setWindowShare(surface === "window" ? "window" : "screens");
          }
          // One tab shared: the bubble is in the video only when it's showing on that tab. The browser brings a picked
          // tab to the front, so the extension is told now, as soon as it's picked, to note the tab that comes to the
          // front (lib/recorder/extension.ts recordedTab), before the countdown leaves time to switch to another.
          const tabShare = !!ext && !barOnly && surface === "browser";
          if (tabShare) ext?.current?.recordedTab();
          const c = composeCamera(
            video,
            camTrack,
            cornerNow.current,
            () => setNotice("Your camera stopped, so the recording carries on with your screen only."),
            // With the extension, the bubble on screen is the camera in the video. The circle is drawn in only while
            // the bubble isn't on what's being recorded: for a shared tab, while that tab doesn't show it; for the
            // whole screen, while another app (or a page the bubble can't go on) is in front.
            ext && !barOnly ? { bubble: true, onCircle: setCircleNow } : {},
          );
          composed = c;
          composer.current = c;
          video = c.track;
          // An extension from before 1.0.12 can't say which tab shows the bubble: then any tab showing it counts.
          if (ext && !barOnly) health = (h) => c.bubbleSeen(surface === "browser" ? (h.recorded ?? h.anywhere) : h.onScreen);
          // A whole-screen share would also record the floating window, title bar and all, so the camera
          // showed twice. The circle drawn into the video is the camera then, and you see yourself on this tab.
          else if (!ext && surface === "monitor") {
            bubble?.();
            bubble = null;
            setBubbleOpen(false);
            setWholeScreen(true);
          }
        }
      }
      const audio = mixAudio(streams);
      const tracks = [video, ...(audio.track ? [audio.track] : [])];
      const mimeType = pickMimeType();
      // A fresh key for this recording; the server only gets it wrapped with the team key.
      const videoKey = await generateKey();

      const res = await fetch("/api/videos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mimeType,
          // Named in the recorder's own time, not the server's.
          title: `Recording ${new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`,
          timeZone: browserTimeZone(),
          teamKeyWrap: await wrapKey(videoKey, teamKey),
          keyFingerprint: await fingerprint(teamKey),
        }),
      }).catch(() => null);
      // No answer, or one that isn't ours (an error page): a plain sentence, not the browser's own error text.
      const data = (await res?.json().catch(() => null)) ?? {};
      if (res?.status === 402) {
        setUpgrade(true);
        setFreeLeft((n) => (n === null ? n : 0));
      }
      if (!res?.ok) throw new Error(data.error ?? "Couldn't start recording. Check your connection and try again.");
      const videoId: string = data.video.id;
      setFreeLeft((n) => (n === null ? n : Math.max(0, n - 1)));

      made = { videoId, releaseLock: () => {} };
      // The lock first, then the local record: another tab's recovery never sees this recording without its lock.
      let releaseLock = () => {};
      await new Promise<void>((held) => {
        navigator.locks.request(lockName(videoId), () => new Promise<void>((release) => {
          releaseLock = release;
          held();
        }));
      });
      made.releaseLock = releaseLock;
      await store.putSession({ videoId, title: data.video.title, mimeType, startedAt: Date.now(), nextPart: 1, durationMs: 0, stopped: false, pieces: true });

      const closeBubble = bubble ?? (() => {});
      const tellBubble = () => {
        const r = live.current?.recorder;
        if (!r) return;
        ext?.current?.update(!live.current?.started ? "starting" : r.state === "paused" ? "paused" : "recording", durationNow());
      };

      const uploader: ChunkedUploader = new ChunkedUploader(videoId, { duration: durationNow }, (s) => {
        setUpload(s);
        // The server finished this recording from its own copy (it had heard nothing for too long) and takes no more
        // of it: stop here, with the reason shown, rather than keep recording into nothing.
        if (s.closed && live.current?.uploader === uploader) void stop();
      });
      const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType, videoBitsPerSecond: bitrateFor(mode === "camera" ? (Math.min(quality, 1080) as Quality) : quality) });
      // Each chunk is sealed with its place in the recording, so the stored file can't be reordered unnoticed.
      const sealChunk = frameSealer(videoKey);
      recorder.ondataavailable = (e) => {
        const l = live.current;
        if (!l || e.data.size === 0) return;
        l.lastMs = durationNow();
        // Encrypt on this device before the chunk is stored or sent anywhere.
        l.sealing = l.sealing
          .then(() => sealChunk(e.data))
          .then((frame) => uploader.push(new Blob([frame as BlobPart])))
          .then(() => store.updateSession(videoId, { durationMs: durationNow() }).catch(() => {}))
          // Each saved piece also tells the extension's bubble the recording is still going (never a reason to stop).
          .then(() => {
            try {
              live.current?.tellBubble?.();
            } catch {}
          })
          .catch((err) => {
            // A chunk that can't be sealed would leave a gap, so the recording ends here and what came before is kept.
            console.error("Recording chunk failed", err);
            failure.current = "This browser hit a problem, so the recording stopped. What was recorded before that has been kept.";
            void stop();
          });
        // The page's timer runs late in a background tab or on a sleeping computer, while pieces keep coming: the
        // plan's length limit is checked here too, so a recording can't run on well past it unnoticed.
        if (l.lastMs >= maxDurationMin * 60_000) void stop();
      };
      recorder.onerror = () => {
        failure.current = "The browser stopped the recorder. What was recorded before that has been kept.";
        void stop();
      };
      // The browser stopped the recorder by itself (everything it was recording from went away): finish with what
      // there is, and say so. Stop and Discard set `finishing` before they stop it, so this leaves those alone.
      recorder.addEventListener("stop", () => {
        const l = live.current;
        if (!l || l.recorder !== recorder || l.finishing) return;
        failure.current ??= "The recording stopped by itself. What was recorded before that has been kept.";
        void stop();
      });
      // A microphone or camera that stops by itself mid-recording (unplugged, a flat battery, a phone call): the
      // recording ends there and says why, instead of showing "Recording" with nothing going in. Turning them off
      // ourselves doesn't fire this. The screen ending and the camera circle's camera are handled above.
      const lost = (what: "microphone" | "camera") => () => {
        const l = live.current;
        if (!l || l.recorder !== recorder || !l.started || l.finishing) return;
        failure.current ??= `Your ${what} stopped, so the recording ended here. What was recorded has been kept.`;
        // A recorder already stopped (nothing left to record from) finishes from its own stop event, after its last piece.
        if (recorder.state !== "inactive") void stop();
      };
      streams[0]?.getAudioTracks()[0]?.addEventListener("ended", lost("microphone"), { once: true });
      if (mode === "camera") video.addEventListener("ended", lost("camera"), { once: true });

      live.current = { recorder, uploader, streams, closeAudio: () => {
        audio.close();
        composed?.close();
        composer.current = null;
      }, closeBubble, releaseLock, videoId, startedAt: 0, accumulated: 0, sealing: Promise.resolve(), tellBubble };

      setPhase("countdown");
      for (let n = 3; n > 0; n--) {
        setCount(n);
        await new Promise((r) => setTimeout(r, 1000));
        if (cancelled.current || shared?.readyState === "ended") throw new DOMException("Cancelled during the countdown", "AbortError");
      }
      recorder.start(2000);
      live.current.started = true;
      live.current.startedAt = performance.now();
      tellBubble();
      setPhase("recording");
      // The library still, from a moment into the recording; if this misses, opening the video makes one.
      const still = video;
      setTimeout(() => {
        if (still.readyState === "live") void thumbFromTrack(videoId, still, videoKey).catch(() => {});
      }, 1500);
    } catch (err) {
      stopAll(...streams);
      composed?.close();
      composer.current = null;
      bubble?.();
      setBubbleOpen(false);
      cleanup();
      live.current = null;
      // Nothing was recorded: don't leave an empty "Incomplete upload" behind.
      if (made) {
        const removed = await fetch(`/api/videos/${made.videoId}`, { method: "DELETE" }).catch(() => null);
        // Forgotten here once the server has removed it. If that didn't get through, the local record stays, marked
        // as discarded, and the next page to open in this browser finishes the delete (recoverInterrupted) rather
        // than the server later finishing an empty recording.
        if (removed && (removed.ok || removed.status === 404)) await store.removeSession(made.videoId).catch(() => {});
        else await store.updateSession(made.videoId, { discarding: true }).catch(() => {});
        if (removed?.ok) placeBack();
        made.releaseLock();
      }
      setPhase("setup");
      const { name, message } = (err ?? {}) as Error;
      // A refusal by the computer's own settings, not the person: say so rather than nothing happening (see getScreen).
      if (name === "NotAllowedError" && /system/i.test(message)) setError(blockedBySystem("camera or microphone"));
      // Our own messages and the server's are plain sentences already.
      else if (name === "Error") setError(message);
      else if (name !== "NotAllowedError" && name !== "AbortError") {
        // Anything else is the browser's own wording ("Cannot read properties of undefined"), which means nothing
        // to the person recording: it goes to the support console, and they get a sentence they can act on.
        reportClientError("recorder-start", err);
        setError(
          name === "NotFoundError" || name === "NotReadableError" || name === "OverconstrainedError"
            ? "Couldn't start recording. Check that your microphone and camera are plugged in and not being used by another app, then try again."
            : "Couldn't start recording on this device. Reload the page and try again, or use another browser.",
        );
      }
    }
  }

  function pause() {
    const l = live.current;
    if (!l || l.recorder.state !== "recording") return;
    l.recorder.pause();
    l.accumulated += performance.now() - l.startedAt;
    l.tellBubble?.();
    setPhase("paused");
  }

  function resume() {
    const l = live.current;
    if (!l || l.recorder.state !== "paused") return;
    l.recorder.resume();
    l.startedAt = performance.now();
    l.tellBubble?.();
    setPhase("recording");
  }

  async function stop() {
    const l = live.current;
    // Not started yet: during the countdown there's nothing to finish (start() handles a share that ends then).
    if (!l || !l.started || l.finishing) return;
    l.finishing = true;
    const durationMs = durationNow();
    setPhase("finishing");
    // A recorder the browser has already stopped (after an error) is finished off the same way.
    if (l.recorder.state !== "inactive") {
      const stopped = new Promise<void>((r) => l.recorder.addEventListener("stop", () => r(), { once: true }));
      l.recorder.stop();
      await stopped;
    }
    await l.sealing;
    cleanup();
    try {
      await store.updateSession(l.videoId, { durationMs, stopped: true }).catch(() => {});
      await l.uploader.finish(durationMs);
      if (failure.current) {
        setError(`${failure.current} You'll find it in your library.`);
        setPhase("setup");
        // Not once this page has been left (the recording was finished from the clean-up above): they're elsewhere now.
      } else if (!gone.current) router.push(leaveAfter.current ?? `/v/${l.videoId}?new=1`);
    } catch (err) {
      setError(
        err instanceof FatalUploadError && !mayRecover(err)
          ? (err as Error).message
          : `${(err as Error).message}. Your recording is kept in this browser and will finish uploading next time you open SureFrame here.`,
      );
      setPhase("setup");
      // Finished early by the server: what's still here never got there, so it's offered as a file to save.
      if (err instanceof FatalUploadError && err.finishedElsewhere)
        void keepLeftover({ videoId: l.videoId, startedAt: Date.now() })
          .catch(() => {})
          .then(() => setLeftoverCheck((n) => n + 1));
    } finally {
      l.releaseLock();
      live.current = null;
    }
  }

  async function discard() {
    setConfirmDiscard(null);
    const l = live.current;
    if (!l || l.finishing) return;
    // From here Stop, and the recorder stopping just below, don't finish and upload what's being thrown away.
    l.finishing = true;
    l.recorder.ondataavailable = null;
    if (l.recorder.state !== "inactive") l.recorder.stop();
    // Nothing more of it is kept here or sent, and a piece on its way isn't reported as a failed upload.
    l.uploader.cancel();
    cleanup();
    const removed = await fetch(`/api/videos/${l.videoId}`, { method: "DELETE" }).catch(() => null);
    // Forgotten here once the server has deleted it. If that didn't get through, the local record stays, marked as
    // discarded, and the next page to open in this browser finishes the delete (recoverInterrupted): the server
    // then never finishes a recording that was thrown away.
    if (removed && (removed.ok || removed.status === 404)) await store.removeSession(l.videoId).catch(() => {});
    else await store.updateSession(l.videoId, { discarding: true }).catch(() => {});
    if (removed?.ok) placeBack();
    l.releaseLock();
    live.current = null;
    setElapsed(0);
    setPhase("setup");
  }

  function askDiscard() {
    const wasRecording = phase === "recording";
    if (wasRecording) pause();
    setConfirmDiscard({ wasRecording });
    // Closing the browser with this question open counts as discarding: recovery deletes it rather than uploading it.
    const l = live.current;
    if (l) void store.updateSession(l.videoId, { discarding: true }).catch(() => {});
  }

  function keepRecording() {
    if (confirmDiscard?.wasRecording) resume();
    setConfirmDiscard(null);
    const l = live.current;
    if (l) void store.updateSession(l.videoId, { discarding: false }).catch(() => {});
  }

  function cleanup() {
    const l = live.current;
    if (!l) return;
    stopAll(...l.streams);
    l.closeAudio();
    l.closeBubble();
    setBubbleOpen(false);
  }

  // The floating window's buttons run the same Pause, Resume and Stop as this page (always the latest ones).
  const actions = useRef({ pause, resume, stop });
  actions.current = { pause, resume, stop };
  const bubbleControls: BubbleControls = {
    pause: () => actions.current.pause(),
    resume: () => actions.current.resume(),
    stop: () => void actions.current.stop(),
    state: () => {
      const l = live.current;
      return l?.started ? { paused: l.recorder.state === "paused", ms: durationNow() } : null;
    },
  };

  async function popOutBubble() {
    if (!camStream.current || !live.current) return;
    const close = await openCameraBubble(camStream.current, () => setBubbleOpen(false), bubbleControls);
    if (!close) return;
    live.current.closeBubble = close;
    setBubbleOpen(true);
  }

  const recordingish = phase === "recording" || phase === "paused";
  const micCheck = phase === "setup" ? (mode !== "camera" ? <MicLevel deviceId={micId} /> : previewMic ? <MicLevel key={previewKey} stream={previewMic} /> : null) : null;
  // Only Camera only shows the camera full size. Screen + camera shows it where the video will: a circle in its corner.
  const bigCamera = mode === "camera";
  // Shown like a mirror, except the rear camera, which shows what's in front of you the right way round.
  const mirror = frontBack && facing === "environment" ? "" : "-scale-x-100";
  const sides = cameraSides(cams);
  const allowedQualities = ([720, 1080, 2160] as Quality[]).filter((q) => q <= maxResolution);
  // Where the words in the screen panel sit on a narrow screen: away from the camera circle's corner.
  const hintEdge =
    phase === "setup" && mode === "screen+camera"
      ? corner.startsWith("top") ? "justify-end pb-4 sm:justify-center sm:pb-0" : "justify-start pt-4 sm:justify-center sm:pt-0"
      : "justify-center";

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_21.25rem]">
      {/* The recording window, with the notes nobody should miss straight under it, as wide as the window. */}
      <div className="mx-auto w-full min-w-0" style={bigCamera ? { width: frame.style.width } : undefined}>
        <div
          style={bigCamera ? frame.style : undefined}
          className={`relative mx-auto overflow-hidden rounded-2xl border border-line bg-solid shadow-sm ${bigCamera ? "" : "aspect-video w-full"}`}
        >
          {bigCamera ? (
            <>
              <video key={previewKey} ref={previewRef} autoPlay muted playsInline className={`absolute inset-0 h-full w-full ${mirror} object-cover ${frame.ready ? "" : "opacity-0"}`} />
              {!frame.ready && (
                <p className="absolute inset-0 grid place-items-center text-sm text-on-solid/80" data-testid="camera-starting">
                  Starting camera…
                </p>
              )}
            </>
          ) : (
            // Light text on the dark panel (the dim grey was too faint to read). On a narrow screen the picture is
            // left out and, before recording, the words sit at the far edge from the camera circle so it doesn't cover them.
            <div className={`flex h-full flex-col items-center ${hintEdge} gap-3 px-6 text-center text-on-solid/80`} data-testid="screen-panel">
              <svg className="max-sm:hidden" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="4" width="20" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></svg>
              <p className="text-sm">
                {phase === "setup"
                  ? mode === "screen+camera"
                    ? extension
                      ? "You\u2019ll pick a screen, window or tab when you start. Your camera floats in a bubble over your web pages, and that\u2019s how it shows in the video. Wherever the bubble can\u2019t go, or if you share just one window, it\u2019s in this circle instead: drag it to any corner."
                      : composes
                        ? "You\u2019ll pick a screen, window or tab when you start. Your camera goes in the circle: drag it to any corner."
                        : "You\u2019ll pick a screen or window when you start. Your camera shows in a floating bubble, so it\u2019s only in the video when you share your whole screen."
                    : "You\u2019ll pick a screen, window or tab when you start."
                  : mode === "screen"
                    ? extension
                      ? "Recording your screen. Pause and Stop float on your web pages and show in the video: tuck them into a small dot with the arrow."
                      : bubbleOpen
                        ? "Recording your screen. Pause and Stop also float in a small window over your other windows."
                        : "Recording your screen."
                    : extension && bubbleOpen && windowShare
                      ? windowShare === "window"
                        ? "Recording a window. Your camera is in the circle in the corner of the video, and Pause and Stop float on your web pages."
                        : "Recording your whole screen. With more than one screen, your camera is in the circle in the corner of the video, and Pause and Stop float on your web pages."
                    : extension && bubbleOpen
                      ? circleNow
                        ? "Recording your screen. Your camera bubble isn\u2019t on screen right now, so your camera is in the circle in the corner of the video."
                        : "Recording your screen. Your camera is the floating bubble: drag it anywhere, and use the size button on its bar, or drag its corner, to resize it."
                      : wholeScreen
                      ? "Recording your whole screen. Your camera is in the circle in the corner of the video. Drag it to move it. Come back to this tab to pause or stop."
                      : bubbleOpen
                        ? canComposeCamera()
                          ? "Recording your screen. Your camera is in the circle in the corner of the video; the floating bubble shows you, with Pause and Stop."
                          : "Recording your screen. Your camera is in the floating bubble."
                        : canComposeCamera()
                          ? "Recording your screen. Pop out the camera bubble to show your camera, with Pause and Stop, over your other windows."
                          : "Recording your screen. Pop out the camera bubble to show your camera over your other windows."}
              </p>
            </div>
          )}
          {mode === "screen+camera" && (
            <CameraCircle corner={corner} onCorner={setCorner} movable={composes}>
              <video key={previewKey} ref={previewRef} autoPlay muted playsInline className={`h-full w-full ${mirror} rounded-full object-cover ${frame.ready ? "" : "opacity-0"}`} />
            </CameraCircle>
          )}
          {phase === "countdown" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-6 bg-black/60 text-white">
              {/* Nothing is recorded during the countdown: say so, so nobody starts talking early (O30). */}
              <span className="text-sm font-medium" data-testid="countdown-note">Recording starts in</span>
              <span className="text-8xl font-semibold">{count}</span>
              <button onClick={() => (cancelled.current = true)} className="rounded-lg bg-white/15 px-4 py-2 text-sm font-medium hover:bg-white/25">Cancel</button>
            </div>
          )}
          {recordingish && (
            // Out of the camera's way when it sits top left.
            <div className={`absolute top-4 flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-sm font-medium text-white ${mode === "screen+camera" && corner === "top-left" ? "right-4" : "left-4"}`}>
              <span className={`h-2.5 w-2.5 rounded-full ${phase === "recording" ? "animate-pulse bg-red-500" : "bg-amber-400"}`} />
              {phase === "paused" ? "Paused" : "Recording"} · {fmt(elapsed)}
            </div>
          )}
        </div>
        {(phase === "setup" || recordingish) && (
          // Said before Start, not only once recording: how long a video can be, what happens at the limit, and
          // that a closed page loses nothing. Under the window, where it can't be missed.
          <div className="mt-4 grid gap-1.5 text-sm text-muted" data-testid="recording-notes">
            <p data-testid="length-limit">
              Videos on your plan can be up to {limitText(maxDurationMin)}. At {limitClock(maxDurationMin)} the recording stops and is saved by itself.
            </p>
            <p data-testid="upload-note">
              Your recording uploads while you talk, and a copy is kept in this browser until it&rsquo;s safely up. If the page closes, reopen
              SureFrame: in this browser it carries on straight away, and on another device it&rsquo;s ready within about 90 seconds.
            </p>
          </div>
        )}
      </div>

      <aside className="flex min-w-0 flex-col gap-5">
        {recovering !== null && !recovered.length && phase === "setup" && (
          <p role="status" data-testid="recorder-recovering" className="rounded-xl border border-line bg-surface p-3 text-sm text-muted">
            Finishing a recording that was interrupted. It&rsquo;ll be ready {readyIn(recovering)}.
          </p>
        )}
        {recovered.length > 0 && phase === "setup" && (
          <div className="flex items-start gap-3 rounded-xl border border-ok-line bg-ok-bg p-3 text-sm text-ok-fg" data-testid="recorder-recovered">
            <p className="min-w-0 flex-1">
              {recovered.length === 1 ? "We finished uploading a recording that was interrupted." : `We finished uploading ${recovered.length} recordings that were interrupted.`}{" "}
              <a className="font-medium underline" href={recovered.length === 1 ? `/v/${recovered[0]}` : "/library"}>{recovered.length === 1 ? "View it" : "See your library"}</a>
            </p>
            <button onClick={() => setRecovered([])} aria-label="Dismiss" className="shrink-0">✕</button>
          </div>
        )}
        {error && (
          <div role="alert" className="rounded-xl border border-danger-line bg-danger-bg p-3 text-sm text-danger-fg">
            {error}
            {upgrade && (
              <>
                {" "}
                <a href="/pricing" className="font-medium underline">See plans</a>
              </>
            )}
          </div>
        )}
        {phase === "setup" && <LeftoverNotice teamKey={teamKey} check={leftoverCheck} />}
        {notice && !error && (phase === "setup" || recordingish) && (
          <div key={flash} className={`rounded-xl border border-line bg-canvas p-3 text-sm text-muted ${flash ? "notice-flash" : ""}`}>{notice}</div>
        )}

        {phase === "setup" && (
          <>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-sm font-semibold text-ink">What do you want to record?</legend>
              {MODES.map((m) => {
                // Phones (and browsers without screen sharing) show the screen modes greyed, so it's plain why there's only one.
                const off = m.id !== "camera" && (phone || !canShareScreen);
                return (
                  <label
                    key={m.id}
                    aria-disabled={off || undefined}
                    data-testid={`mode-${m.id}`}
                    className={`rounded-xl border p-3 transition ${off ? "cursor-not-allowed border-line opacity-50" : "cursor-pointer"} ${!off && noCamera && m.id !== "screen" ? "opacity-60 " : ""}${mode === m.id ? "border-primary bg-primary-soft ring-1 ring-primary" : off ? "" : "border-line hover:border-line-strong"}`}
                  >
                    <input type="radio" name="mode" className="sr-only" disabled={off} checked={mode === m.id} onChange={() => (noCamera && m.id !== "screen" ? setFlash((n) => n + 1) : setMode(m.id))} />
                    <span className="block text-sm font-medium text-ink">{m.label}</span>
                    <span className="block text-xs text-dim">{m.hint}</span>
                  </label>
                );
              })}
              {(phone || !canShareScreen) && (
                <p className="text-xs text-dim" data-testid="screen-modes-note">Recording your screen needs a computer. On a phone or tablet, record with your camera.</p>
              )}
              {mode === "screen+camera" && !cameraWithScreen && (
                <p className="text-xs text-warn-fg">This browser can&rsquo;t put your camera in a screen recording. Use Chrome, Edge or Brave, or choose Camera only.</p>
              )}
              {mode === "screen+camera" && extensionBrowser && !extension && canShareScreen && (
                <p className="text-xs text-dim" data-testid="get-extension">
                  Want your camera bubble in the video wherever you drag it, on any web page you show?{" "}
                  <a href={extensionUrl()} target="_blank" rel="noopener" className="font-medium text-accent underline underline-offset-2">
                    Add the free SureFrame extension
                  </a>
                  .
                </p>
              )}
            </fieldset>
            <SettingsFold folded={recordedBefore}>
            {mode === "screen+camera" && composes && <CornerPicker corner={corner} onCorner={setCorner} />}

            <div className="grid gap-3 text-sm">
              {mode !== "screen" && (!frontBack || sides.length > 1) && (
                <label className="grid gap-1">
                  <span className="font-medium text-muted">Camera</span>
                  {frontBack ? (
                    // One camera per side: the browser picks that side's main camera, so the picture is sized as usual.
                    <select className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 py-2" value={facing} onChange={(e) => setFacing(e.target.value as Facing)} data-testid="camera-select">
                      <option value="user">Front camera</option>
                      <option value="environment">Rear camera</option>
                    </select>
                  ) : (
                    <select className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 py-2" value={camId ?? ""} onChange={(e) => setCamId(e.target.value || undefined)} data-testid="camera-select">
                      <option value="">Default camera</option>
                      {cams.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || "Camera"}</option>)}
                    </select>
                  )}
                </label>
              )}
              <label className="grid gap-1">
                <span className="font-medium text-muted">Microphone</span>
                <select className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 py-2" value={micId ?? ""} onChange={(e) => setMicId(e.target.value || undefined)}>
                  <option value="">Default microphone</option>
                  {mics.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || "Microphone"}</option>)}
                </select>
              </label>
              {/* Camera only measures the mic already open with the camera: opening it twice mutes one on a phone. */}
              {!recordedBefore && micCheck}
              {allowedQualities.length > 1 ? (
                <label className="grid gap-1">
                  <span className="font-medium text-muted">Quality</span>
                  <select className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 py-2" value={quality} onChange={(e) => setQuality(Number(e.target.value) as Quality)}>
                    {allowedQualities.map((q) => <option key={q} value={q}>{q === 2160 ? "4K" : `${q}p`}</option>)}
                  </select>
                </label>
              ) : (
                // Only one choice on Free, so no dropdown: just what it records in.
                <p className="text-xs text-dim" data-testid="quality-note">
                  {maxResolution}p on Free. <a href="/pricing" className="font-medium text-accent hover:underline">Upgrade to a paid plan</a> for 1080p, and 4K for your screen.
                </p>
              )}
            </div>
            </SettingsFold>
            {/* Folded away, the sound check still shows: it's worth a glance before every recording. */}
            {recordedBefore && <div className="text-sm">{micCheck}</div>}

            {extensionAsk ? (
              <ExtensionPrompt
                installed={!!extension}
                cameraOn={mode === "screen+camera"}
                onStart={() => {
                  setExtensionAsk(false);
                  void start();
                }}
                onCancel={() => setExtensionAsk(false)}
              />
            ) : (
              <button onClick={requestStart} className="rounded-xl bg-primary px-4 py-3 font-semibold text-on-primary shadow-sm hover:bg-primary-hover">
                Start recording
              </button>
            )}
            {freeVideos && freeLeft !== null && (
              <p className="text-sm text-muted" data-testid="free-videos-left">
                {freeLeft} of {freeVideos.limit} free videos left.{" "}
                {freeLeft <= 5 && <a href="/pricing" className="font-medium text-accent hover:underline">See plans</a>}
              </p>
            )}
          </>
        )}

        {recordingish && (
          <>
            <div className="flex gap-2">
              {phase === "recording" ? (
                <button onClick={pause} className="flex-1 rounded-xl border border-line-strong px-4 py-3 font-medium hover:bg-hover">Pause</button>
              ) : (
                <button onClick={resume} className="flex-1 rounded-xl border border-line-strong px-4 py-3 font-medium hover:bg-hover">Resume</button>
              )}
              <button onClick={stop} className="flex-1 rounded-xl bg-red-600 px-4 py-3 font-semibold text-white hover:bg-red-700">Stop</button>
            </div>
            {mode === "screen+camera" && composes && <CornerPicker corner={corner} onCorner={setCorner} />}
            {mode === "screen+camera" && !bubbleOpen && !wholeScreen && canBubble && (
              <button onClick={popOutBubble} className="rounded-xl border border-line-strong px-4 py-2 text-sm hover:bg-hover">Pop out camera bubble</button>
            )}
            <button onClick={askDiscard} className="text-sm text-dim underline-offset-2 hover:underline">Discard and start over</button>
            <UploadBadge s={upload} />
            {confirmDiscard && (
              <ConfirmDialog
                title="Discard this recording?"
                body={
                  <p>
                    What you&rsquo;ve recorded so far is deleted and can&rsquo;t be brought back.
                    {freeVideos ? " It doesn't count towards your free videos." : ""}
                  </p>
                }
                confirmLabel="Discard recording"
                cancelLabel="Keep recording"
                danger
                onConfirm={() => void discard()}
                onCancel={keepRecording}
                testId="discard-confirm"
              />
            )}
            {leaveTo !== null && !confirmDiscard && (
              <ConfirmDialog
                title="You're still recording"
                body={<p>Leaving this page stops the recording here. It&rsquo;s saved to your library first.</p>}
                confirmLabel="Stop and leave"
                cancelLabel="Keep recording"
                onConfirm={() => {
                  leaveAfter.current = leaveTo;
                  setLeaveTo(null);
                  void stop();
                }}
                onCancel={() => setLeaveTo(null)}
                testId="leave-confirm"
              />
            )}
          </>
        )}

        {phase === "finishing" && (
          <>
            <div className="flex items-center gap-3 rounded-xl border border-line p-4 text-sm">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
              Finishing upload… your link will open in a moment.
            </div>
            {/* The upload keeps trying for as long as it takes: say why it's waiting, and that nothing is lost. */}
            {upload.retrying && (
              <p className="text-sm text-warn-fg" data-testid="finishing-waiting">
                {upload.unsaved
                  ? "Waiting for your connection. Keep this page open; the upload finishes when you're back online."
                  : "Waiting for your connection. Your recording is safe in this browser and will finish as soon as you're back online; you can also close this page and reopen SureFrame later."}
              </p>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

const CORNER_KEY = "sureframe.cameraCorner";
const CORNER_LABEL: Record<CameraCorner, string> = { "top-left": "Top left", "top-right": "Top right", "bottom-left": "Bottom left", "bottom-right": "Bottom right" };

/**
 * The camera preview in Screen + camera: the same size and corner as the circle drawn into the video
 * (lib/recorder/compose.ts), on a 16:9 panel, so the inset across is the inset down times 9/16. Drag it and it
 * snaps to the nearest corner when let go; the recording follows from the next frame.
 */
function CameraCircle({ corner, onCorner, movable, children }: { corner: CameraCorner; onCorner: (c: CameraCorner) => void; movable: boolean; children: ReactNode }) {
  const [drag, setDrag] = useState<{ x0: number; y0: number; dx: number; dy: number } | null>(null);
  const inset = CIRCLE.inset * 100;
  const place = {
    [corner.startsWith("top") ? "top" : "bottom"]: `${inset}%`,
    [corner.endsWith("left") ? "left" : "right"]: `${(inset * 9) / 16}%`,
  };
  return (
    <div
      role="img"
      // Only where the circle goes into the video can it be moved (Safari and Firefox show the camera in a bubble instead).
      aria-label={movable ? `Your camera, ${CORNER_LABEL[corner].toLowerCase()}. Drag to move it.` : "Your camera"}
      title={movable ? "Drag to move your camera" : undefined}
      data-testid="camera-circle"
      data-corner={corner}
      style={{ height: `${CIRCLE.size * 100}%`, ...place, transform: drag ? `translate(${drag.dx}px, ${drag.dy}px)` : undefined }}
      className={`absolute z-10 aspect-square touch-none select-none rounded-full ring-2 ring-white/90 ${!movable ? "" : drag ? "cursor-grabbing" : "cursor-grab transition-[top,bottom,left,right] duration-200"}`}
      onPointerDown={(e) => {
        if (!movable) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag({ x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 });
      }}
      onPointerMove={(e) => drag && setDrag({ ...drag, dx: e.clientX - drag.x0, dy: e.clientY - drag.y0 })}
      onPointerUp={(e) => {
        if (!drag) return;
        // The corner nearest where the middle of the circle was let go.
        const panel = e.currentTarget.parentElement!.getBoundingClientRect();
        const me = e.currentTarget.getBoundingClientRect();
        const cx = me.left + me.width / 2 - panel.left, cy = me.top + me.height / 2 - panel.top;
        onCorner(`${cy < panel.height / 2 ? "top" : "bottom"}-${cx < panel.width / 2 ? "left" : "right"}`);
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
    >
      {children}
    </div>
  );
}

/** The same choice without dragging: four corners, also while recording. */
function CornerPicker({ corner, onCorner }: { corner: CameraCorner; onCorner: (c: CameraCorner) => void }) {
  return (
    <div className="grid gap-1 text-sm" role="group" aria-labelledby="corner-label" data-testid="corner-picker">
      <span id="corner-label" className="font-medium text-muted">Camera position</span>
      <div className="grid grid-cols-2 gap-1.5">
        {(["top-left", "top-right", "bottom-left", "bottom-right"] as const).map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={corner === c}
            onClick={() => onCorner(c)}
            data-testid={`corner-${c}`}
            className={`rounded-lg border px-2 py-1.5 text-xs ${corner === c ? "border-primary bg-primary-soft font-medium text-ink ring-1 ring-primary" : "border-line-strong text-muted hover:bg-hover"}`}
          >
            {CORNER_LABEL[c]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** "5 minutes", "4 hours" */
const limitText = (min: number) => (min % 60 === 0 && min >= 60 ? `${min / 60} hour${min === 60 ? "" : "s"}` : `${min} minutes`);
/** "5:00" as the recording's clock shows it; "4 hours" for the long ones. */
const limitClock = (min: number) => (min >= 60 ? limitText(min) : `${min}:00`);

function UploadBadge({ s }: { s: UploadState }) {
  if (s.error) return <p className="text-sm text-danger-fg">{s.error}</p>;
  if (s.retrying)
    return (
      <p className="text-sm text-warn-fg">
        {s.unsaved
          ? "Connection lost and this browser's storage is full. Keep this page open; the upload resumes when you're back online."
          : "Connection lost. Still recording and saving locally; upload resumes automatically."}
      </p>
    );
  return (
    <p className="text-sm text-ok-fg">
      Uploaded: {(s.uploadedBytes / 1024 / 1024).toFixed(1)} MB
      {s.bufferedBytes > 0 && <span className="text-dim"> (+{(s.bufferedBytes / 1024 / 1024).toFixed(1)} MB on device)</span>}
      {s.uploadedBytes === 0 && <span className="block text-xs text-dim">It goes up every few seconds while you record, and is kept safe in this browser until it&rsquo;s up.</span>}
    </p>
  );
}

/**
 * The last part of a recording the server finished early, kept only in this browser (lib/recorder/leftover.ts): saved
 * to this device as one file with the rest of the recording, or removed. One at a time, the latest first.
 */
function LeftoverNotice({ teamKey, check }: { teamKey: CryptoKey; check: number }) {
  const [held, setHeld] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [askRemove, setAskRemove] = useState(false);
  const [listed, setListed] = useState(0);
  useEffect(() => {
    let off = false;
    listLeftovers()
      .then((l) => !off && setHeld(l[0]?.videoId ?? null))
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [check, listed]);
  if (!held) return null;
  const id = held;
  async function done() {
    await removeLeftover(id).catch(() => {});
    setAskRemove(false);
    setState("idle");
    setListed((n) => n + 1);
  }
  async function save() {
    setState("saving");
    try {
      // The library's copy had it all after all: nothing to save.
      if ((await saveLeftover(id, teamKey)) === "nothing") return void (await done());
      setState("saved");
    } catch (err) {
      console.warn("Couldn't save the rest of the recording", err);
      setState("failed");
    }
  }
  return (
    <div className="rounded-xl border border-warn-line bg-warn-bg p-3 text-sm text-warn-fg" data-testid="recorder-leftover">
      <p>
        {state === "saved"
          ? "Saved. Look in your browser’s downloads: the file is the whole recording. You can now remove the copy kept in this browser."
          : "SureFrame finished a recording early from what had uploaded, so its last part isn’t in your library. That part is kept in this browser. Save the whole recording to this device as a file to keep it."}
      </p>
      {state === "failed" && <p className="mt-1">Couldn&rsquo;t put the file together. Check your connection and try again.</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {state !== "saved" && (
          <button onClick={save} disabled={state === "saving"} className="rounded-lg bg-primary px-3 py-1.5 font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50">
            {state === "saving" ? "Saving…" : "Save as a file"}
          </button>
        )}
        <button
          onClick={() => (state === "saved" ? void done() : setAskRemove(true))}
          disabled={state === "saving"}
          className="rounded-lg border border-line-strong bg-surface px-3 py-1.5 font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          Remove
        </button>
      </div>
      {askRemove && (
        <ConfirmDialog
          title="Remove the rest of this recording?"
          body={<p>It&rsquo;s only in this browser, so it can&rsquo;t be brought back. The part in your library stays.</p>}
          confirmLabel="Remove"
          cancelLabel="Keep it"
          danger
          onConfirm={() => void done()}
          onCancel={() => setAskRemove(false)}
          testId="leftover-remove-confirm"
        />
      )}
    </div>
  );
}

/** After a first recording, the less-used settings fold away under one line, leaving the mode and Start (D12). */
function SettingsFold({ folded, children }: { folded: boolean; children: ReactNode }) {
  if (!folded) return <>{children}</>;
  return (
    <details className="group rounded-xl border border-line p-3 text-sm" data-testid="recorder-settings">
      <summary className="cursor-pointer font-medium text-muted">Camera, microphone and quality</summary>
      <div className="mt-3 grid gap-5">{children}</div>
    </details>
  );
}
