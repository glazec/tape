"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { isUnattributedManualTranscript } from "@/lib/manual-transcript-speaker-labels";

export type SpeakerInferenceStatus =
  | "recognizing"
  | "completed"
  | "failed"
  | null;

export const MANUAL_SPEAKER_INFERENCE_POLL_MS = 3_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

export type SpeakerInferenceSegmentCandidate = {
  emotionLabel?: string | null;
  id: string;
  personId?: string | null;
  sourceSpeaker?: string | null;
  speaker: string | null;
  speakerRevision?: number;
};

/**
 * Only check unedited and unattributed transcripts. The server confirms whether
 * the current import is eligible and whether recognition is active.
 */
export function isEligibleForManualSpeakerInference(
  meetingId: string | null,
  segments: readonly SpeakerInferenceSegmentCandidate[],
): boolean {
  if (!meetingId?.trim() || segments.length === 0) {
    return false;
  }

  return segments.every(segment => !segment.personId && (segment.speakerRevision ?? 0) === 0 && !segment.emotionLabel) &&
    isUnattributedManualTranscript(segments.flatMap(segment => [segment.speaker, segment.sourceSpeaker]));
}

export function parseSpeakerInferenceStatus(
  body: unknown,
): SpeakerInferenceStatus | undefined {
  if (
    !body ||
    typeof body !== "object" ||
    !("speakerInferenceStatus" in body)
  ) {
    return undefined;
  }

  const value = (body as { speakerInferenceStatus?: unknown })
    .speakerInferenceStatus;
  if (
    value === "recognizing" ||
    value === "completed" ||
    value === "failed" ||
    value === null
  ) {
    return value;
  }

  return undefined;
}

export function useManualSpeakerInferenceStatus({
  meetingId,
  onCompleted,
  segments,
}: {
  meetingId: string | null;
  onCompleted: () => void;
  segments: readonly SpeakerInferenceSegmentCandidate[];
}): SpeakerInferenceStatus {
  const isEligible = isEligibleForManualSpeakerInference(meetingId, segments);
  const transcriptIdentityKey =
    segments.length > 0
      ? `${segments.length}:${segments[0].id}:${segments[segments.length - 1].id}`
      : "";
  const requestKey =
    isEligible && meetingId ? `${meetingId}:${transcriptIdentityKey}` : null;

  const [state, setState] = useState<{
    key: string;
    status: SpeakerInferenceStatus;
  } | null>(null);

  const handleCompleted = useEffectEvent(onCompleted);

  useEffect(() => {
    if (!requestKey || !meetingId) {
      return;
    }

    const abortController = new AbortController();
    let cancelled = false;
    let timerId: number | null = null;
    let wasRecognizing = false;
    let consecutiveErrors = 0;

    async function poll() {
      try {
        const response = await fetch(
          `/api/meetings/${encodeURIComponent(meetingId!)}/uploads/transcript`,
          {
            cache: "no-store",
            signal: abortController.signal,
          },
        );
        if (cancelled || abortController.signal.aborted) {
          return;
        }
        if (!response) {
          return;
        }

        if (!response.ok) {
          if (
            wasRecognizing &&
            response.status >= 500 &&
            consecutiveErrors < MAX_CONSECUTIVE_POLL_ERRORS
          ) {
            consecutiveErrors += 1;
            timerId = window.setTimeout(
              () => void poll(),
              MANUAL_SPEAKER_INFERENCE_POLL_MS,
            );
            return;
          }
          if (wasRecognizing) {
            setState({ key: requestKey!, status: null });
          }
          return;
        }

        const status = parseSpeakerInferenceStatus(
          await response.json().catch(() => null),
        );
        if (cancelled || abortController.signal.aborted) {
          return;
        }

        consecutiveErrors = 0;

        if (status === undefined) {
          if (wasRecognizing) {
            setState({ key: requestKey!, status: null });
          }
          return;
        }

        setState({ key: requestKey!, status });

        if (status === "recognizing") {
          wasRecognizing = true;
          timerId = window.setTimeout(
            () => void poll(),
            MANUAL_SPEAKER_INFERENCE_POLL_MS,
          );
          return;
        }

        // If the first check already completed, the rendered segments may
        // still be the original ones from before the status changed.
        if (status === "completed") {
          handleCompleted();
        }
      } catch {
        if (cancelled || abortController.signal.aborted) {
          return;
        }
        if (
          wasRecognizing &&
          consecutiveErrors < MAX_CONSECUTIVE_POLL_ERRORS
        ) {
          consecutiveErrors += 1;
          timerId = window.setTimeout(
            () => void poll(),
            MANUAL_SPEAKER_INFERENCE_POLL_MS,
          );
          return;
        }
        if (wasRecognizing) {
          setState({ key: requestKey!, status: null });
        }
      }
    }

    void poll();

    return () => {
      cancelled = true;
      abortController.abort();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [meetingId, requestKey]);

  return requestKey && state?.key === requestKey ? state.status : null;
}
