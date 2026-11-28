"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import * as store from "@/lib/recorder/store";
import { ChunkedUploader, FatalUploadError, lockName, mayRecover, type UploadState } from "@/lib/recorder/uploader";
import { useLeaveGuard } from "@/lib/recorder/leaving";
import { reportClientError } from "@/lib/clientError";
import { bitrateFor, canRecord, getCameraAndMic, getMic, pickMimeType, stopAll, type CameraPick, type Facing } from "@/lib/recorder/media";
import { cameraSides, hasFrontAndBack } from "@/lib/recorder/cameras";
import { encryptText, frameSealer, generateKey, wrapKey } from "@/lib/e2e/crypto";
import type { ReplyDTO } from "@/lib/replies";
import { HELD_REPLY_DAYS } from "@/lib/heldReplies";
import MicLevel from "./MicLevel";
import MediaPlayer from "./MediaPlayer";
import ConfirmDialog from "./ConfirmDialog";
import { useVideoFrame } from "@/lib/videoFrame";

type Mode = "TEXT" | "VIDEO" | "AUDIO";
/**
 * A video or voice reply goes preview (camera/mic on) → recording → review (played back on this device
 * while its upload finishes; nobody else can see it yet) → sent. Re-record and Discard delete it.
 */
type Phase = "idle" | "preview" | "recording" | "review" | "sending" | "sent";

/** AAC first, as it plays everywhere (see CANDIDATE_TYPES in media.ts). */
const AUDIO_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/mp4", "audio/webm"];

function pickAudioType() {
  return AUDIO_TYPES.find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) ?? "audio/webm";
}

const fmt = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Discard or Re-record couldn't delete the recording from the server: it's still there unsent, where a reload shows it. */
const NOT_DELETED = "The recording couldn't be deleted just now, so it's kept as an unsent reply. Reload this page to delete it.";

/** Said when another reply tab is tapped mid-recording or mid-review. Each is about that step only (see the effect that clears them). */
const STOP_FIRST = "Stop the recording first, then send or discard it.";
const SEND_FIRST = "Send or discard this recording first.";

/** Deletes one of the viewer's own replies (and its recording) from the conversation. */
export async function deleteReply(videoId: string, replyId: string) {
  const res = await fetch(`/api/videos/${videoId}/replies/${replyId}`, { method: "DELETE" }).catch(() => null);
  return !!res && (res.ok || res.status === 404);
}

/** Sends a video or voice reply its author has reviewed. */
export async function sendHeldReply(videoId: string, replyId: string): Promise<{ reply?: ReplyDTO; error?: string }> {
  const res = await fetch(`/api/videos/${videoId}/replies/${replyId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ send: true }),
  }).catch(() => null);
  const data = await res?.json().catch(() => ({}));
  if (!res?.ok) return { error: data?.error ?? "Couldn't send your reply. Check your connection and try again." };
  return { reply: data.reply };
}

export type ReplyComposerHandle = {
  /** Stops and throws away a recording in progress (closing the conversation mid-recording). */
  discard: () => Promise<void>;
  /** Puts keyboard focus in the reply box (after a reply above it is sent or deleted). */
  focus: () => void;
  /** Closes the "Discard this reply?" question, when another question opens elsewhere (one at a time, C31). */
  cancelAsk: () => void;
};

/** Where keyboard focus goes after a button that disappears (Record, Stop, Send, Discard…), so it never drops to the page top. */
type FocusTarget = "stop" | "send" | "another" | "text" | "record" | "keep";

type Props = {
  videoId: string;
  /** The conversation's video key: seals text replies and wraps each reply's media key. */
  conversationKey: CryptoKey;
  currentTimeMs: () => number | undefined;
  onReplied: (r: ReplyDTO) => void;
  /** Told when a voice/video reply starts and stops recording, so it isn't closed away without asking. */
  onBusyChange?: (busy: boolean) => void;
  /** The composer is out of sight (the phone conversation sheet is closed): let go of the camera and mic unless recording. */
  offscreen?: boolean;
  /** What "Sent" means for this viewer: who sees it now, and whether anyone is told (true to what the server does). */
  sentNote: string;
  /** Told when the "Discard this reply?" question opens, so any other question on the page closes. */
  onAsk?: () => void;
  /** Told when a recorded reply is waiting to be sent or discarded, so the page can say so while the box is closed (C34). */
  onReviewChange?: (waiting: boolean) => void;
  /**
   * The longest video or voice reply this viewer can record, in minutes (lib/plans.ts replyMaxMinutes), so the note
   * before recording is right from the start. Left out, it's a client's limit; the server's answer still decides.
   */
  maxMinutes?: number;
  /** True for the business's own team, who reopen the video from their Library; a client opens their link again. */
  byTeam?: boolean;
};

const ReplyComposer = forwardRef<ReplyComposerHandle, Props>(function ReplyComposer(
  { videoId, conversationKey, currentTimeMs, onReplied, onBusyChange, offscreen = false, sentNote, onAsk, onReviewChange, maxMinutes = 15, byTeam = false },
  ref,
) {
  const [mode, setMode] = useState<Mode>("TEXT");
  // The open camera/mic stream, so the microphone level bar can follow it.
  const [liveStream, setLiveStream] = useState<MediaStream | null>(null);
  const [text, setText] = useState("");
  const [textBusy, setTextBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  // Which camera and microphone (Decision 14), as the recorder picks them (lib/recorder/cameras.ts): a phone or tablet
  // flips between its front and rear camera; a computer chooses from its cameras and microphones.
  const [frontBack, setFrontBack] = useState(false);
  useEffect(() => setFrontBack(hasFrontAndBack()), []);
  const [facing, setFacing] = useState<Facing>("user");
  const [cams, setCams] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [camId, setCamId] = useState<string>();
  const [micId, setMicId] = useState<string>();
  const [elapsed, setElapsed] = useState(0);
  const [upload, setUpload] = useState<UploadState>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [maxMs, setMaxMs] = useState(maxMinutes * 60_000);
  const [session, setSession] = useState(0);
  // The recording under review: played back from this device's own copy while its upload finishes.
  // `failed`: the upload stopped for good or for now (the reason is shown), so there's nothing to send yet.
  // It's then offered as a file to save from this device's own copy, which may be the only whole one: the server may
  // have finished it early from only what had uploaded (REC-2).
  const [review, setReview] = useState<{ url: string; kind: "VIDEO" | "AUDIO"; uploaded: boolean; failed?: boolean } | null>(null);
  // A link inside the app pressed while recording: asks before the page is left (lib/recorder/leaving.ts).
  const [leaveAsk, setLeaveAsk] = useState(false);
  // A text reply just went: said under the box, like "Sent" for voice and video, until the next one is typed.
  const [textSent, setTextSent] = useState(false);
  // Discarding a reviewed recording asks first, in the page (as deleting an unsent reply does).
  const [askDiscard, setAskDiscard] = useState(false);
  // Phones and tablets: Enter makes a new line, as on their keyboards, and the Send button sends.
  const [touch, setTouch] = useState(false);
  useEffect(() => setTouch(window.matchMedia("(hover: none) and (pointer: coarse)").matches), []);
  const root = useRef<HTMLDivElement>(null);
  const focusNext = useRef<FocusTarget | null>(null);

  const preview = useRef<HTMLVideoElement>(null);
  // The camera preview takes the camera's own shape (portrait on most phones), so it fills its frame. On a phone it
  // also leaves room for the reply tabs, the sound bar and the Record button below it, which would otherwise be pushed
  // out of the conversation panel. svh: the height with the browser's own bars showing.
  // Hidden until the picture fills it, and drawn fresh if it changes size while showing (see Recorder).
  const frame = useVideoFrame("max(9rem, min(55vh, 100svh - 29rem))", { remember: "sureframe.cameraShape", onNewSize: () => setPreviewKey((k) => k + 1) });
  const frameRef = frame.ref;
  const previewRef = useCallback(
    (v: HTMLVideoElement | null) => {
      preview.current = v;
      // A new element for each new camera stream (previewKey). Pictures only: the stream also carries the mic.
      if (v && stream.current && !v.srcObject) {
        v.srcObject = new MediaStream(stream.current.getVideoTracks());
        // Started here too: autoplay alone sometimes leaves a new preview paused on a blank frame.
        v.play().catch(() => {});
      }
      frameRef(v);
    },
    [frameRef],
  );
  const stream = useRef<MediaStream | null>(null);
  /**
   * A new preview <video> for each new camera stream. Safari keeps drawing a replaced stream at the old one's size
   * (after flipping the camera, a small picture with a wide border), so the preview is drawn fresh instead.
   */
  const [previewKey, setPreviewKey] = useState(0);
  /** The latest ask for the camera; the next waits for it, so the camera is never opened twice at once. */
  const cameraAsk = useRef<Promise<unknown>>(Promise.resolve());
  const live = useRef<{
    recorder: MediaRecorder;
    uploader: ChunkedUploader;
    mediaId: string;
    replyId: string;
    startedAt: number;
    release: () => void;
    sealing: Promise<void>;
    /** What was recorded, unencrypted and only on this device, for playing it back before sending. */
    raw: Blob[];
    /** The upload finishing, once stopped: true when it's all on the server. */
    finishing?: Promise<boolean>;
    discarded?: boolean;
    /** stop() has begun, so it runs once (also when the browser stopped the recorder by itself). */
    stopping?: boolean;
  } | null>(null);

  // Live camera/mic preview while a media mode is selected.
  // Re-acquired when the mode or camera changes, and after each sent or re-recorded reply.
  useEffect(() => {
    if (mode === "TEXT") return;
    let cancelled = false;
    setPhase("idle");
    setError(undefined);
    // Let go of the camera before asking again (the other camera, or after a reply), once any earlier ask has settled.
    // A camera still open is shared with the new request, which gets its picture cut to the old size; phones also
    // cope badly with the camera opened twice at once.
    const asked = cameraAsk.current.then(() => {
      if (cancelled) return null;
      stopAll(stream.current);
      stream.current = null;
      // The closed camera's last picture goes too: the frame stays empty until the new one fills it.
      setPreviewKey((k) => k + 1);
      const cam: CameraPick = frontBack ? { facing } : camId ? { deviceId: camId } : undefined;
      return mode === "VIDEO" ? getCameraAndMic(cam, micId, 1080) : getMic(micId);
    });
    cameraAsk.current = asked.catch(() => {});
    asked
      .then((s) => {
        if (!s) return;
        if (cancelled) return stopAll(s);
        stopAll(stream.current);
        stream.current = s;
        setLiveStream(s);
        setPreviewKey((k) => k + 1);
        setPhase("preview");
        // The lists of cameras and microphones are only complete (with names) once access is allowed.
        navigator.mediaDevices.enumerateDevices().then(
          (d) => {
            if (cancelled) return;
            setCams(d.filter((x) => x.kind === "videoinput" && x.deviceId));
            setMics(d.filter((x) => x.kind === "audioinput" && x.deviceId));
          },
          () => {},
        );
      })
      .catch(() => {
        if (cancelled) return;
        // A chosen camera or microphone that's gone (unplugged): back to the browser's own choice.
        if (camId || micId) {
          setCamId(undefined);
          setMicId(undefined);
          return;
        }
        setError(`Allow ${mode === "VIDEO" ? "camera and microphone" : "microphone"} access in your browser to record a reply.`);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, facing, camId, micId, frontBack, session]);

  const releaseCamera = useCallback(() => {
    stopAll(stream.current);
    stream.current = null;
    setLiveStream(null);
  }, []);

  // Leaving the page from inside the app (a link in the header, the Back button) doesn't close the tab, so nothing
  // else would finish a reply that's being recorded: it would sit unfinished, holding its lock. It's stopped and its
  // upload finished the normal way, and it then waits unsent, as after a closed page. Declared before the effect that
  // lets go of the camera, so this runs first and the recorder hands over its last piece.
  const gone = useRef(false);
  const stopNow = useRef(stop);
  useEffect(() => {
    stopNow.current = stop;
  });
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      void stopNow.current();
    };
  }, []);
  useLeaveGuard(phase === "recording", () => setLeaveAsk(true));

  // Release the camera when leaving media modes or unmounting.
  useEffect(() => {
    if (mode === "TEXT") {
      releaseCamera();
      setPhase("idle");
    }
  }, [mode, releaseCamera]);
  useEffect(() => () => stopAll(stream.current), []);
  // Let go of a review's copy only when it's replaced or the composer goes: an update that keeps the same copy
  // ("uploaded", "failed") must not take it from the player under the person's eyes.
  const reviewUrl = review?.url;
  useEffect(() => () => void (reviewUrl && URL.revokeObjectURL(reviewUrl)), [reviewUrl]);

  const recording = phase === "recording";
  useEffect(() => onBusyChange?.(recording), [recording, onBusyChange]);
  const waiting = phase === "review" || phase === "sending";
  useEffect(() => onReviewChange?.(waiting), [waiting, onReviewChange]);
  // Hidden away with only a camera preview open: back to text, which turns the camera and mic off.
  // A recording under review stays, ready to send when they come back.
  useEffect(() => {
    if (offscreen && (phase === "preview" || phase === "idle" || phase === "sent")) setMode("TEXT");
  }, [offscreen, phase]);

  useEffect(() => {
    if (phase !== "recording") return;
    let saved = 0;
    const t = setInterval(() => {
      const ms = performance.now() - (live.current?.startedAt ?? performance.now());
      setElapsed(ms);
      // Kept with the local copy, so a reply cut short by a closed browser comes back the right length.
      if (live.current && ms - saved > 5000) {
        saved = ms;
        void store.updateSession(live.current.mediaId, { durationMs: Math.round(ms) }).catch(() => {});
      }
      if (ms >= maxMs) void stop();
    }, 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, maxMs]);

  // While recording: warn before the page is closed (what's recorded so far is kept and comes back either way),
  // and save the latest seconds the moment the page is hidden, the step before a phone closes a tab.
  useEffect(() => {
    if (phase !== "recording") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const hidden = () => {
      const r = live.current?.recorder;
      if (document.visibilityState === "hidden" && r?.state === "recording") r.requestData();
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [phase]);

  // Enter submits the form even while the button is greyed out, so two quick presses would send the text twice.
  const sendingText = useRef(false);
  async function sendText(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || sendingText.current) return;
    sendingText.current = true;
    setTextBusy(true);
    setError(undefined);
    let res: Response | null = null;
    let data: { error?: string; reply?: ReplyDTO } | undefined;
    try {
      res = await fetch(`/api/videos/${videoId}/replies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "TEXT", body: await encryptText(text, conversationKey), encrypted: true, timestampMs: currentTimeMs() }),
      }).catch(() => null);
      data = await res?.json().catch(() => ({}));
    } finally {
      sendingText.current = false;
      setTextBusy(false);
    }
    if (!res?.ok) return setError(data?.error ?? "Couldn't send your reply. Check your connection and try again.");
    setText("");
    setTextSent(true);
    focusNext.current = "text";
    onReplied(data?.reply as ReplyDTO);
  }

  // Record stays enabled until the phase changes, several awaits into begin(): a double press in that gap would
  // start two recordings on one camera and leave a stray unsent reply. Only one start runs at a time.
  const starting = useRef(false);
  async function start() {
    if (starting.current) return;
    starting.current = true;
    try {
      await begin();
    } finally {
      starting.current = false;
    }
  }

  async function begin() {
    if (!stream.current) return;
    setError(undefined);
    setNotice(undefined);
    setLeaveAsk(false);
    // A browser without what recording needs (very old iPhones and iPads): said now, before a reply is made on the
    // server that could never be recorded.
    if (!canRecord()) return setError("This browser can't record a reply. Try another up-to-date browser, or send a text reply.");
    const kind = mode === "VIDEO" ? "VIDEO" : "AUDIO";
    const mimeType = kind === "VIDEO" ? pickMimeType() : pickAudioType();
    const mediaKey = await generateKey();
    const res = await fetch(`/api/videos/${videoId}/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Held for review: nobody else sees it until they press Send.
      body: JSON.stringify({ kind, mimeType, parentKeyWrap: await wrapKey(mediaKey, conversationKey), review: true }),
    }).catch(() => null);
    const data = await res?.json().catch(() => ({}));
    if (!res?.ok) return setError(data?.error ?? "Couldn't start your reply. Check your connection and try again.");
    setMaxMs(data.maxDurationMin * 60_000);
    const limitMs: number = data.maxDurationMin * 60_000;
    const mediaId: string = data.mediaId;

    let release = () => {};
    try {
      // The lock first, then the local record: another tab's recovery never sees this recording without its lock.
      await new Promise<void>((held) => {
        navigator.locks.request(lockName(mediaId), () => new Promise<void>((r) => {
          release = r;
          held();
        }));
      });
      await store.putSession({
        videoId: mediaId,
        title: "Reply",
        mimeType,
        startedAt: Date.now(),
        nextPart: 1,
        durationMs: 0,
        stopped: false,
        uploadToken: data.uploadToken,
        replyTo: videoId,
        pieces: true,
      });
      // The camera or microphone may have been let go while the server answered.
      const source = stream.current;
      if (!source) throw new Error("The camera or microphone is no longer open");

      const began = performance.now();
      const uploader = new ChunkedUploader(mediaId, { uploadToken: data.uploadToken, duration: () => performance.now() - began }, setUpload);
      const recorder = new MediaRecorder(source, {
        mimeType,
        ...(kind === "VIDEO" ? { videoBitsPerSecond: bitrateFor(1080) } : { audioBitsPerSecond: 128_000 }),
      });
      // Each chunk is sealed with its place in the reply, so the stored file can't be reordered unnoticed.
      const sealChunk = frameSealer(mediaKey);
      recorder.ondataavailable = (e) => {
        const l = live.current;
        if (!l || l.discarded || e.data.size === 0) return;
        l.raw.push(e.data);
        // Encrypted on this device, in order, before it is saved or sent.
        l.sealing = l.sealing
          .then(() => sealChunk(e.data))
          .then((frame) => uploader.push(new Blob([frame as BlobPart])))
          .catch((err) => {
            // A gap would spoil the recording, so it ends here and what came before is kept.
            console.error("Reply chunk failed", err);
            void stop();
          });
        // The page's timer runs late in a background tab or on a locked phone, while pieces keep coming: the length
        // limit is checked here too, so a reply can't run on well past it unnoticed.
        if (performance.now() - l.startedAt >= limitMs) void stop();
      };
      // A camera or microphone that stops by itself mid-recording (unplugged, a flat battery, a phone call) ends the
      // recording there and says why, instead of showing "Recording" with nothing going in. Turning them off
      // ourselves doesn't fire these, and stop() and Discard are already under way when they stop the recorder.
      const stoppedItself = `Your ${kind === "VIDEO" ? "camera or microphone" : "microphone"} stopped, so the recording ended here. What was recorded has been kept.`;
      recorder.addEventListener("stop", () => {
        const l = live.current;
        if (!l || l.recorder !== recorder || l.stopping) return;
        setNotice(stoppedItself);
        void stop();
      });
      const lost = () => {
        const l = live.current;
        if (!l || l.recorder !== recorder || l.stopping) return;
        setNotice(stoppedItself);
        // A recorder already stopped (nothing left to record from) finishes from its own stop event, after its last piece.
        if (recorder.state !== "inactive") void stop();
      };
      for (const t of source.getTracks()) t.addEventListener("ended", lost, { once: true });
      live.current = { recorder, uploader, mediaId, replyId: data.reply.id, startedAt: performance.now(), release, sealing: Promise.resolve(), raw: [] };
      recorder.start(2000);
    } catch (err) {
      // Couldn't start after all (the browser refused its storage, or the recording format): nothing half-made is
      // left here or on the server, and the person is told, rather than Record seeming to do nothing.
      console.error("Reply recording couldn't start", err);
      reportClientError("reply-start", err);
      live.current = null;
      release();
      await store.removeSession(mediaId).catch(() => {});
      await deleteReply(videoId, data.reply.id);
      return setError("Couldn't start recording on this device. Try another browser, or send a text reply.");
    }
    setElapsed(0);
    focusNext.current = "stop";
    setPhase("recording");
  }

  /** Stops recording and shows it for review; the upload finishes meanwhile. */
  async function stop() {
    const l = live.current;
    if (!l || l.stopping) return;
    l.stopping = true;
    const durationMs = Math.round(performance.now() - l.startedAt);
    // A recorder the browser has already stopped by itself is finished off the same way.
    if (l.recorder.state !== "inactive") {
      const stopped = new Promise<void>((r) => l.recorder.addEventListener("stop", () => r(), { once: true }));
      l.recorder.stop();
      await stopped;
    }
    await l.sealing;
    if (l.discarded) return;
    releaseCamera();
    // Not once the page has been left (stopped from the clean-up above): there's no review to show, only the upload to finish.
    if (!gone.current) {
      setReview({ url: URL.createObjectURL(new Blob(l.raw, { type: l.recorder.mimeType.split(";")[0] })), kind: mode === "VIDEO" ? "VIDEO" : "AUDIO", uploaded: false });
      if (focusInside()) focusNext.current = "send";
      setPhase("review");
    }
    l.finishing = (async () => {
      try {
        await store.updateSession(l.mediaId, { durationMs, stopped: true }).catch(() => {});
        await l.uploader.finish(durationMs);
        if (!l.discarded && live.current === l) setReview((r) => r && { ...r, uploaded: true });
        return true;
      } catch (err) {
        if (!l.discarded) {
          // Said under the player too, and Send is held back: there's nothing on the server to send (see send()).
          if (live.current === l) setReview((r) => r && { ...r, failed: true });
          setError(
            // Too big for one reply. A client has no plan, so the server's wording about plans doesn't fit here.
            err instanceof FatalUploadError && err.status === 413
              ? "This reply is too large to upload. Record a shorter one, or send it in two parts."
              : err instanceof FatalUploadError && err.finishedElsewhere
                ? // The uploader's own wording is for the team's recorder (a library, a pause); a reply has neither.
                  "This reply was offline for a while, so it was finished from what had already uploaded and is kept as an unsent reply. To keep all of it, save it as a file first, then reload this page to send or delete it."
                : err instanceof FatalUploadError && !mayRecover(err)
                  ? (err as Error).message
                  : `${(err as Error).message}. Your recording is kept in this browser and finishes uploading next time you open this page here. You'll be asked then whether to send it.`,
          );
        }
        return false;
      } finally {
        l.release();
      }
    })();
  }

  /** Saves the reply as recorded, from this device's own copy, to this device (nothing is sent anywhere). */
  function saveReply() {
    const l = live.current;
    if (!l) return;
    const type = l.recorder.mimeType.split(";")[0];
    const url = URL.createObjectURL(new Blob(l.raw, { type }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `Reply.${type.split("/")[1] || "webm"}` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** Sends the reviewed reply once its upload has finished. */
  async function send() {
    const l = live.current;
    if (!l?.finishing) return;
    setPhase("sending");
    // An upload that failed has already said why (stop() above): that stays on screen, and there's nothing to send.
    if (!(await l.finishing)) return setPhase("review");
    setError(undefined);
    const { reply, error: failed } = await sendHeldReply(videoId, l.replyId);
    if (!reply) {
      setError(failed);
      return setPhase("review");
    }
    onReplied(reply);
    live.current = null;
    setReview(null);
    setUpload(undefined);
    focusNext.current = "another";
    setPhase("sent");
  }

  /** Throws the recording away: from the server, and from this device. */
  const throwAway = useCallback(async () => {
    const l = live.current;
    if (!l) return true;
    l.discarded = true;
    live.current = null;
    if (l.recorder.state !== "inactive") {
      const stopped = new Promise<void>((r) => l.recorder.addEventListener("stop", () => r(), { once: true }));
      l.recorder.stop();
      await stopped;
    }
    setReview(null);
    setUpload(undefined);
    setError(undefined);
    const deleted = await deleteReply(videoId, l.replyId);
    // Deleted: nothing more of it is sent, and a piece that was on its way isn't reported as a failed upload.
    if (deleted) l.uploader.cancel();
    // Any upload still going stops at its next part (the server no longer has it); then nothing is kept here.
    void (l.finishing ?? l.uploader.finish(0))
      .catch(() => {})
      .finally(() => {
        l.release();
        void store.removeSession(l.mediaId).catch(() => {});
      });
    // False when the delete didn't get through (no connection, say): the recording is then still on the server,
    // unsent, and whoever asked says so rather than "deleted".
    return deleted;
  }, [videoId]);

  async function rerecord() {
    setPhase("sending");
    if (!(await throwAway())) setNotice(NOT_DELETED);
    focusNext.current = "record";
    setSession((n) => n + 1);
  }

  const discard = useCallback(async () => {
    setAskDiscard(false);
    setPhase("sending");
    const deleted = await throwAway();
    setNotice(deleted ? "Recording deleted. Nothing was sent." : `Nothing was sent. ${NOT_DELETED}`);
    focusNext.current = "text";
    setMode("TEXT");
    setPhase("idle");
  }, [throwAway]);

  /** Whether keyboard focus is in the reply box (or nowhere), so moving it on doesn't pull it from elsewhere. */
  function focusInside() {
    const at = document.activeElement;
    return !at || at === document.body || !!root.current?.contains(at);
  }

  // Focus follows the step: Stop once recording, Send once it's ready to review, and so on.
  useEffect(() => {
    const want = focusNext.current;
    if (!want || !root.current) return;
    const el = root.current.querySelector<HTMLElement>(`[data-focus-target="${want}"]:not([disabled])`);
    if (!el) return;
    focusNext.current = null;
    el.focus();
  });

  useImperativeHandle(
    ref,
    () => ({
      discard,
      focus: () => {
        const box = root.current?.querySelector<HTMLElement>("textarea, [data-focus-target]:not([disabled])");
        box?.focus();
      },
      cancelAsk: () => setAskDiscard(false),
    }),
    [discard],
  );

  const tabs: { id: Mode; label: string }[] = [
    { id: "TEXT", label: "Text" },
    { id: "VIDEO", label: "Video" },
    { id: "AUDIO", label: "Voice" },
  ];
  // A recording in progress or under review keeps its tab until it's sent or thrown away.
  const locked = phase === "recording" || phase === "review" || phase === "sending";
  const noun = mode === "VIDEO" ? "video" : "voice";

  // "Stop the recording first" is over once they have stopped, and "Send or discard" once it's sent: neither stays
  // under the next step (it used to sit under "Sent"). Other notices, such as a camera that stopped, are kept.
  useEffect(() => setNotice((n) => (n === STOP_FIRST || n === SEND_FIRST ? undefined : n)), [phase]);

  function pickTab(id: Mode) {
    // Tapping another tab mid-recording says why nothing happens, rather than doing nothing.
    if (locked) {
      if (id !== mode) setNotice(phase === "recording" ? STOP_FIRST : SEND_FIRST);
      return;
    }
    if (textBusy) return;
    setNotice(undefined);
    setTextSent(false);
    setMode(id);
  }

  return (
    <div ref={root} className="max-h-[85svh] shrink-0 overflow-y-auto border-t border-line p-4" data-testid="reply-composer">
      <div
        role="tablist"
        aria-label="Reply type"
        className="mb-3 grid grid-cols-3 gap-1 rounded-lg bg-surface-2 p-1 text-sm"
        onKeyDown={(e) => {
          // Arrow keys move between the tabs, as a keyboard user expects of tabs.
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const i = tabs.findIndex((t) => t.id === mode);
          const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
          pickTab(next.id);
          if (!locked) e.currentTarget.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)?.focus();
        }}
      >
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            data-tab={t.id}
            aria-selected={mode === t.id}
            tabIndex={mode === t.id ? 0 : -1}
            aria-disabled={locked || textBusy || undefined}
            onClick={() => pickTab(t.id)}
            className={`rounded-md px-2 py-1.5 font-medium transition aria-disabled:opacity-50 ${mode === t.id ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink"}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {mode === "TEXT" ? (
        <form onSubmit={sendText}>
          <textarea
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setTextSent(false);
            }}
            onKeyDown={(e) => {
              // On a computer Enter sends and Shift+Enter starts a new line (the hint below says so); on a phone Enter is a new line.
              if (!touch && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="Write a reply…"
            aria-label="Reply"
            aria-describedby={`${videoId}-enter-hint`}
            enterKeyHint={touch ? "enter" : "send"}
            data-focus-target="text"
            rows={3}
            className="w-full resize-none rounded-lg border border-line-strong px-3 py-2 text-sm focus:border-primary"
          />
          {/* Each says what Enter does there, so someone who uses both a phone and a computer isn't caught out (C51). */}
          <p id={`${videoId}-enter-hint`} className="mt-1 text-xs text-dim" data-testid="enter-hint">
            {touch ? "Enter starts a new line. Tap Send reply to send." : "Enter sends. Shift+Enter starts a new line."}
          </p>
          <button disabled={textBusy || !text.trim()} className="mt-2 w-full rounded-lg bg-primary px-3 py-2.5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50">
            {textBusy ? "Sending…" : "Send reply"}
          </button>
          {textSent && (
            <p role="status" data-testid="text-sent" className="mt-2 text-xs text-ok-fg">
              <span className="font-semibold">Sent.</span> {sentNote}
            </p>
          )}
        </form>
      ) : phase === "sent" ? (
        <div role="status" data-testid="reply-sent" className="rounded-lg border border-ok-line bg-ok-bg px-4 py-4 text-center text-sm text-ok-fg">
          <p className="font-semibold">Sent</p>
          <p className="mt-1">{sentNote}</p>
          <button
            onClick={() => {
              focusNext.current = "record";
              setSession((n) => n + 1);
            }}
            data-focus-target="another"
            className="mt-3 rounded-lg border border-line-strong bg-surface px-3 py-1.5 font-medium text-ink hover:bg-hover"
          >
            Record another
          </button>
        </div>
      ) : review ? (
        <div data-testid="reply-review">
          <p className="mb-2 text-sm font-medium text-ink">Play it back, then send it. Nobody else can see it yet.</p>
          <p className="mb-2 text-xs text-dim" data-testid="reply-review-expiry">If you leave it unsent, it&apos;s kept for you for {HELD_REPLY_DAYS} days, then deleted.</p>
          <MediaPlayer src={review.url} kind={review.kind} />
          <p className="mt-2 text-xs text-dim" role="status">
            {review.uploaded
              ? "Ready to send."
              : review.failed
                ? "This reply didn't finish uploading, so it can't be sent. The reason is below."
                : upload?.retrying
                  ? "Connection lost. It's saved on this device and keeps uploading when you're back online."
                  : "Uploading securely…"}
          </p>
          {review.failed && (
            <button onClick={saveReply} data-testid="reply-save-file" className="mt-2 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm font-medium text-ink hover:bg-hover">
              Save as a file
            </button>
          )}
          <button
            onClick={send}
            disabled={phase === "sending" || !!review.failed}
            data-focus-target="send"
            className="mt-2 w-full rounded-lg bg-primary px-3 py-2.5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50"
          >
            {phase === "sending" ? "Sending…" : `Send ${noun} reply`}
          </button>
          {askDiscard ? (
            <div className="mt-2 rounded-lg border border-line bg-surface-2 p-2.5 text-sm text-ink" data-testid="discard-confirm">
              <p className="text-xs">Discard this {noun} reply? It was never sent, so nobody else has seen it. This can&apos;t be undone.</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    setAskDiscard(false);
                    focusNext.current = "send";
                  }}
                  data-focus-target="keep"
                  className="rounded-lg border border-line-strong bg-surface px-3 py-2 font-medium hover:bg-hover"
                >
                  Keep it
                </button>
                <button onClick={discard} disabled={phase === "sending"} data-testid="discard-yes" className="rounded-lg bg-red-600 px-3 py-2 font-semibold text-white hover:bg-red-700 disabled:opacity-50">
                  Discard
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button onClick={rerecord} disabled={phase === "sending"} className="rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink hover:bg-hover disabled:opacity-50">
                Re-record
              </button>
              <button
                onClick={() => {
                  setAskDiscard(true);
                  onAsk?.();
                  focusNext.current = "keep";
                }}
                disabled={phase === "sending"}
                className="rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-danger-fg hover:bg-hover disabled:opacity-50"
              >
                Discard
              </button>
            </div>
          )}
        </div>
      ) : (
        <div>
          {mode === "VIDEO" ? (
            <div style={frame.style} className="relative mx-auto overflow-hidden rounded-lg bg-solid">
              <video
                key={previewKey}
                ref={previewRef}
                autoPlay
                muted
                playsInline
                className={`absolute inset-0 h-full w-full object-cover ${frontBack && facing === "environment" ? "" : "-scale-x-100"} ${frame.ready ? "" : "opacity-0"}`}
              />
              {!frame.ready && (
                <p className="absolute inset-0 grid place-items-center text-xs text-dim" data-testid="camera-starting">
                  Starting camera…
                </p>
              )}
              {/* Phones and tablets: front or rear, on the picture itself (C26). */}
              {phase === "preview" && frontBack && cameraSides(cams).length > 1 && (
                <button
                  onClick={() => setFacing((f) => (f === "user" ? "environment" : "user"))}
                  aria-label={facing === "user" ? "Flip camera: use the rear camera" : "Flip camera: use the front camera"}
                  data-testid="reply-flip-camera"
                  className="absolute right-2 top-2 rounded-full bg-black/60 px-3 py-1 text-xs font-medium text-white"
                >
                  Flip camera
                </button>
              )}
              {phase === "recording" && <RecBadge ms={elapsed} />}
            </div>
          ) : (
            <div className="relative grid h-20 place-items-center rounded-lg bg-canvas text-sm text-dim">
              {phase === "recording" ? <RecBadge ms={elapsed} inline /> : "Tap record and start talking"}
            </div>
          )}
          {/* Record (or Stop) straight under the recording window, where a phone shows it without scrolling (C27, C64). */}
          {phase === "recording" ? (
            <button onClick={stop} data-focus-target="stop" className="mt-2 w-full rounded-lg bg-red-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-red-700">
              Stop recording
            </button>
          ) : (
            <button
              onClick={start}
              disabled={phase !== "preview"}
              data-focus-target="record"
              className="mt-2 w-full rounded-lg bg-primary px-3 py-2.5 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50"
            >
              {phase === "sending" ? "One moment…" : `Record ${noun} reply`}
            </button>
          )}
          {liveStream && (phase === "preview" || phase === "recording") && (
            <div className="mt-2">
              <MicLevel stream={liveStream} />
            </div>
          )}
          {/* Computers: which camera and microphone, under Record so it stays right below the picture (C54). */}
          {phase === "preview" && !frontBack && ((mode === "VIDEO" && cams.length > 1) || mics.length > 1) && (
            <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2" data-testid="reply-devices">
              {/* A picker on its own takes the whole row, so its name isn't cut short beside an empty half. */}
              {mode === "VIDEO" && cams.length > 1 && (
                <label className={`grid min-w-0 gap-1 ${mics.length > 1 ? "" : "sm:col-span-2"}`}>
                  <span className="font-medium text-muted">Camera</span>
                  <select
                    value={camId ?? ""}
                    onChange={(e) => setCamId(e.target.value || undefined)}
                    className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-sm"
                    data-testid="reply-camera-select"
                  >
                    <option value="">Default camera</option>
                    {cams.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || "Camera"}</option>)}
                  </select>
                </label>
              )}
              {mics.length > 1 && (
                <label className={`grid min-w-0 gap-1 ${mode === "VIDEO" && cams.length > 1 ? "" : "sm:col-span-2"}`}>
                  <span className="font-medium text-muted">Microphone</span>
                  <select
                    value={micId ?? ""}
                    onChange={(e) => setMicId(e.target.value || undefined)}
                    className="w-full min-w-0 rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-sm"
                    data-testid="reply-mic-select"
                  >
                    <option value="">Default microphone</option>
                    {mics.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || "Microphone"}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
          {phase === "preview" && (
            // Said once, before recording (not again while recording, C28).
            <div className="mt-2 grid gap-1 text-xs text-muted" data-testid="reply-notes">
              <p data-testid="reply-limit-note">Replies can be up to {Math.round(maxMs / 60_000)} minutes; recording stops by itself at the limit, and you can play it back before sending.</p>
              <p data-testid="reply-crash-note">
                Your reply is saved as you record. If this page closes, {byTeam ? "reopen this video" : "open the link again"} and it&rsquo;s ready to send within about 90 seconds.
              </p>
            </div>
          )}
        </div>
      )}
      {notice && <p role="status" className="mt-2 text-sm text-muted">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-danger-fg">{error}</p>}
      {leaveAsk && phase === "recording" && (
        <ConfirmDialog
          title="You're still recording"
          body={<p>Leaving this page stops the recording. Stop it first, then play it back and send or discard it.</p>}
          confirmLabel="Stop recording"
          cancelLabel="Keep recording"
          onConfirm={() => {
            setLeaveAsk(false);
            void stop();
          }}
          onCancel={() => setLeaveAsk(false)}
          testId="reply-leave-confirm"
        />
      )}
    </div>
  );
});

export default ReplyComposer;

function RecBadge({ ms, inline = false }: { ms: number; inline?: boolean }) {
  return (
    <span className={`${inline ? "" : "absolute left-2 top-2 "}flex items-center gap-2 rounded-full bg-black/70 px-3 py-1 text-xs font-medium text-white`}>
      <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" /> Recording · {fmt(ms)}
    </span>
  );
}
