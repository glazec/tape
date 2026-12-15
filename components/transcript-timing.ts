import type { MouseEvent } from "react";
import type { TranslationLanguage } from "@/lib/meeting-translation-language";

export type TranscriptSegment = {
  translationCopies?: Partial<Record<TranslationLanguage, string>> | null;
  id: string;
  speaker: string | null;
  meetingSpeakerId?: string | null;
  personId?: string | null;
  sourceSpeaker?: string | null;
  participantEmail?: string | null;
  speakerRevision?: number;
  startMs: number;
  endMs: number | null;
  text: string;
  polishedText?: string | null;
  translatedText?: string | null;
  emotionLabel?: "hard" | "chill" | "neutral" | null;
  emotionReason?: string | null;
};

const TRANSCRIPT_FALLBACK_WORD_PATTERN = /[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)?/g;
const TRANSCRIPT_CJK_CHARACTER_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/g;

export type TranscriptTextToken = {
  isWordLike: boolean;
  text: string;
  wordIndex: number | null;
};

export function formatTimestamp(startMs: number) {
  const totalSeconds = Math.floor(startMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function countTranscriptWords(text: string) {
  const trimmedText = text.trim();

  if (!trimmedText) {
    return 0;
  }

  const latinWordCount =
    trimmedText
      .replace(TRANSCRIPT_CJK_CHARACTER_PATTERN, " ")
      .match(TRANSCRIPT_FALLBACK_WORD_PATTERN)?.length ?? 0;
  const cjkCharacterCount =
    trimmedText.match(TRANSCRIPT_CJK_CHARACTER_PATTERN)?.length ?? 0;

  return latinWordCount + cjkCharacterCount;
}

export function getTranscriptTextTokens(text: string): TranscriptTextToken[] {
  if (!text) {
    return [];
  }

  let wordIndex = 0;

  return (text.match(/\s+|[^\s]+/g) ?? [text]).map((part) => {
    const isWordLike = /[A-Za-z0-9\u3400-\u9fff\uf900-\ufaff]/.test(part);
    const token: TranscriptTextToken = {
      isWordLike,
      text: part,
      wordIndex: isWordLike ? wordIndex : null,
    };

    if (isWordLike) {
      wordIndex += 1;
    }

    return token;
  });
}

function getTranscriptWordCount(tokens: TranscriptTextToken[]) {
  return tokens.reduce(
    (count, token) => (token.isWordLike ? count + 1 : count),
    0,
  );
}

export function getActiveWordIndex(
  startMs: number,
  endMs: number,
  tokens: TranscriptTextToken[],
  currentMs: number,
) {
  const wordCount = getTranscriptWordCount(tokens);

  if (wordCount === 0) {
    return null;
  }

  if (endMs <= startMs) {
    return 0;
  }

  const progress = clamp((currentMs - startMs) / (endMs - startMs), 0, 0.999);

  return Math.min(wordCount - 1, Math.floor(progress * wordCount));
}

export function getEstimatedWordStartMs(
  startMs: number,
  endMs: number,
  tokens: TranscriptTextToken[],
  wordIndex: number,
) {
  const wordCount = getTranscriptWordCount(tokens);

  if (wordCount <= 1 || endMs <= startMs) {
    return startMs;
  }

  const boundedWordIndex = clamp(wordIndex, 0, wordCount - 1);
  const progress = boundedWordIndex / wordCount;

  return Math.floor(startMs + (endMs - startMs) * progress);
}

export function getTranscriptWordIndex(event: MouseEvent<HTMLButtonElement>) {
  const target = event.target;

  if (!(target instanceof HTMLElement)) {
    return null;
  }

  const wordNode = target.closest<HTMLElement>("[data-transcript-word-index]");

  if (!wordNode || !event.currentTarget.contains(wordNode)) {
    return null;
  }

  const wordIndex = Number(wordNode.dataset.transcriptWordIndex);

  return Number.isInteger(wordIndex) ? wordIndex : null;
}

export function getSegmentDisplayEndMs(
  segment: TranscriptSegment,
  segments: TranscriptSegment[],
  index: number,
) {
  const nextSegment = segments[index + 1];

  return segment.endMs ?? nextSegment?.startMs ?? segment.startMs;
}

export function getSegmentTimelineDuration(segments: TranscriptSegment[]) {
  const lastSegment = segments.at(-1);

  if (!lastSegment) {
    return 0;
  }

  return Math.max(lastSegment.endMs ?? lastSegment.startMs, 0) / 1000;
}

function findSegmentAtTime(segments: TranscriptSegment[], currentMs: number) {
  return (
    segments.find((segment, index) => {
      const nextSegment = segments[index + 1];
      const endMs =
        segment.endMs ?? nextSegment?.startMs ?? Number.POSITIVE_INFINITY;

      return currentMs >= segment.startMs && currentMs < endMs;
    }) ?? null
  );
}

export function findNearestSegmentAtTime(
  segments: TranscriptSegment[],
  currentMs: number,
) {
  const directSegment = findSegmentAtTime(segments, currentMs);

  if (directSegment) {
    return directSegment;
  }

  return segments.reduce<TranscriptSegment | null>((closest, segment) => {
    const endMs = segment.endMs ?? segment.startMs;
    const distance =
      currentMs < segment.startMs
        ? segment.startMs - currentMs
        : Math.max(0, currentMs - endMs);

    if (!closest) {
      return segment;
    }

    const closestEndMs = closest.endMs ?? closest.startMs;
    const closestDistance =
      currentMs < closest.startMs
        ? closest.startMs - currentMs
        : Math.max(0, currentMs - closestEndMs);

    return distance < closestDistance ? segment : closest;
  }, null);
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}
