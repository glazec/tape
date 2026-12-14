import * as Sentry from "@sentry/nextjs";

type Playback = {
  source: string;
  state: "pending" | "playing" | "failed" | "interrupted" | "cancelled";
  retry: boolean;
  continuation?: boolean;
};

const playback = new WeakMap<HTMLAudioElement, Playback>();

function report(
  operation: "audio_preload" | "audio_playback" | "audio_interruption",
  outcome: "success" | "failure",
  retry: boolean,
  reason: string,
) {
  try {
    if (!Sentry.isEnabled()) return;
    Sentry.logger.info("tape.operation", {
      "tape.operation": operation,
      "tape.result": outcome,
      "tape.retry": retry,
      "tape.reason": reason,
    });
  } catch {
    return;
  }
}

function mediaReason(audio: HTMLAudioElement) {
  switch (audio.error?.code) {
    case 2: return "network";
    case 3: return "decode";
    case 4: return "unsupported";
    default: return "unknown";
  }
}

export function captureAudioError(
  audio: HTMLAudioElement,
  intent: "preload" | "play" | "continuation" = "preload",
) {
  if (audio.error?.code === 1) return;
  const current = playback.get(audio);
  if (!current || current.source !== audio.src) {
    playback.set(audio, { source: audio.src, state: "failed", retry: false });
    const operation = intent === "play" ? "audio_playback" : intent === "continuation" ? "audio_interruption" : "audio_preload";
    report(operation, "failure", false, mediaReason(audio));
  } else if (current.state === "pending") {
    current.state = "failed";
    report(current.continuation ? "audio_interruption" : "audio_playback", "failure", current.retry, mediaReason(audio));
  } else if (current.state === "playing") {
    current.state = "interrupted";
    report("audio_interruption", "failure", false, mediaReason(audio));
  }
}

export async function playWithTelemetry(
  audio: HTMLAudioElement,
  retry = false,
  continuation = false,
) {
  const previous = playback.get(audio);
  if (!retry && (!audio.paused || (previous?.source === audio.src && previous.state === "pending"))) {
    return audio.play();
  }
  const attempt: Playback = { source: audio.src, state: "pending", retry, continuation };
  playback.set(audio, attempt);
  const pending = () => playback.get(audio) === attempt && attempt.source === audio.src && attempt.state === "pending";
  try {
    await audio.play();
    if (pending()) {
      attempt.state = "playing";
      if (!continuation) report("audio_playback", "success", retry, "none");
    }
  } catch (error) {
    if (pending()) {
      if (error instanceof Error && error.name === "AbortError") {
        attempt.state = "cancelled";
      } else {
        attempt.state = "failed";
        const reason = error instanceof Error && error.name === "NotAllowedError" ? "blocked" : mediaReason(audio);
        report(continuation ? "audio_interruption" : "audio_playback", "failure", retry, reason);
      }
    }
    throw error;
  }
}
