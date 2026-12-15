import {
  isCleanSpeakerFullName,
  isEmailLikeSpeakerLabel,
} from "@/lib/speaker-labels";
import { type TranscriptSegment, getSegmentDisplayEndMs } from "@/components/transcript-timing";

export type SpeakerSuggestion = {
  id?: string;
  email: string;
  name: string;
};

export type EditingSpeaker = {
  meetingSpeakerId?: string | null;
  speakerRevision?: number;
  allowSegmentScope: boolean;
  currentSpeaker: string | null;
  speakerAliases: string[];
  segmentId: string;
  speakerKey: string;
};

export type SpeakerApplyScope = "matching_speaker" | "segment";

export function matchesSpeakerSuggestion(
  suggestion: SpeakerSuggestion,
  query: string,
  initialSpeaker: string,
) {
  const normalizedQuery = query.trim().toLowerCase();

  return (
    normalizedQuery.length === 0 ||
    normalizedQuery === initialSpeaker.trim().toLowerCase() ||
    [suggestion.name, suggestion.email].some((text) =>
      text.toLowerCase().includes(normalizedQuery),
    )
  );
}

const WAVEFORM_SECTION_COLORS = [
  "#2563eb",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#dc2626",
  "#0891b2",
];

export type SpeakerStat = {
  aliases: string[];
  lineCount: number;
  meetingSpeakerId: string | null;
  personId: string | null;
  percent: number;
  previewStartMs: number;
  speaker: string | null;
  speakerKey: string;
  totalMs: number;
};

type SpeakerStatDraft = {
  aliases: Map<string, { index: number; lineCount: number; totalMs: number }>;
  lineCount: number;
  meetingSpeakerId: string | null;
  personId: string | null;
  previewStartMs: number;
  speaker: string | null;
  speakerKey: string;
  totalMs: number;
};

export type SpeakerPreviewClip = {
  endMs: number;
  startMs: number;
};

export type SpeakerPreviewState = {
  clips: SpeakerPreviewClip[];
  index: number;
};

export type SpeakerPreviewTransition =
  | { type: "continue" }
  | { clip: SpeakerPreviewClip; index: number; type: "jump" }
  | { type: "done" };

export function getSpeakerRenameSuggestions(
  speakerSuggestions: SpeakerSuggestion[],
) {
  return [...speakerSuggestions];
}

export function getSpeakerPreviewClips(
  segments: TranscriptSegment[],
  speaker: string | null,
  aliases: string[],
  groupKey?: string,
) {
  const speakerKeys = new Set([speaker, ...aliases].map(getSpeakerKey));
  const clips = segments.flatMap((segment, index) => {
    if (groupKey ? getSegmentSpeakerKey(segment) !== groupKey : !speakerKeys.has(getSpeakerKey(segment.speaker))) {
      return [];
    }

    return [
      {
        endMs: getSegmentDisplayEndMs(segment, segments, index),
        startMs: segment.startMs,
      },
    ];
  });

  return normalizeSpeakerPreviewClips(clips);
}

export function normalizeSpeakerPreviewClips(clips: SpeakerPreviewClip[]) {
  return clips
    .filter(
      (clip) =>
        Number.isFinite(clip.startMs) &&
        Number.isFinite(clip.endMs) &&
        clip.endMs > clip.startMs,
    )
    .toSorted((left, right) => left.startMs - right.startMs);
}

export function getSpeakerPreviewTransition(
  clips: SpeakerPreviewClip[],
  currentIndex: number,
  currentMs: number,
): SpeakerPreviewTransition {
  const currentClip = clips[currentIndex];

  if (!currentClip) {
    return { type: "done" };
  }

  if (currentMs < currentClip.endMs) {
    return { type: "continue" };
  }

  const nextIndex = currentIndex + 1;
  const nextClip = clips[nextIndex];

  if (!nextClip) {
    return { type: "done" };
  }

  return { clip: nextClip, index: nextIndex, type: "jump" };
}

export function buildSpeakerColorMap(speakers: SpeakerStat[]) {
  const colorByKey = new Map<string, string>();
  const usedColors = new Set<string>();

  for (const [speakerIndex, speaker] of speakers.entries()) {
    const speakerKey = speaker.speakerKey;
    const preferredIndex = getSpeakerColorHash(speakerKey) %
      WAVEFORM_SECTION_COLORS.length;
    let color = WAVEFORM_SECTION_COLORS[preferredIndex];

    if (usedColors.size < WAVEFORM_SECTION_COLORS.length) {
      for (let offset = 0; usedColors.has(color); offset += 1) {
        color = WAVEFORM_SECTION_COLORS[
          (preferredIndex + offset + 1) % WAVEFORM_SECTION_COLORS.length
        ];
      }
    } else {
      const hue = ((speakerIndex - WAVEFORM_SECTION_COLORS.length) * 137.508 + 20) %
        360;

      color = `hsl(${hue.toFixed(3)} 65% 38%)`;
    }

    usedColors.add(color);
    colorByKey.set(speakerKey, color);

  }

  return colorByKey;
}

function getSpeakerColorHash(speakerKey: string) {
  let hash = 0;

  for (let index = 0; index < speakerKey.length; index += 1) {
    hash = (hash * 31 + speakerKey.charCodeAt(index)) >>> 0;
  }

  return hash;
}

export function getWaveformSpeakerColor(
  speaker: string | null,
  speakerColorByKey: ReadonlyMap<string, string>,
) {
  const speakerKey = getSpeakerKey(speaker);

  return (
    speakerColorByKey.get(speakerKey) ??
    WAVEFORM_SECTION_COLORS[
      getSpeakerColorHash(speakerKey) % WAVEFORM_SECTION_COLORS.length
    ]
  );
}

export function formatEmotionLabel(label: NonNullable<TranscriptSegment["emotionLabel"]>) {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function formatEmotionName(emotionLabel?: TranscriptSegment["emotionLabel"]) {
  if (emotionLabel && emotionLabel !== "neutral") {
    return formatEmotionLabel(emotionLabel);
  }

  return "None";
}

export function buildSpeakerStats(segments: TranscriptSegment[]): SpeakerStat[] {
  const drafts: SpeakerStatDraft[] = [];
  let allSpeakerMs = 0;

  segments.forEach((segment, index) => {
    const durationMs = Math.max(
      1,
      (segment.endMs ?? segment.startMs) - segment.startMs,
    );
    const matchingDraft = drafts.find(draft => draft.speakerKey === getSegmentSpeakerKey(segment));
    const draft = matchingDraft ?? createSpeakerStatDraft(segment.speaker, segment.startMs, index);
    draft.speakerKey = getSegmentSpeakerKey(segment);

    if (!matchingDraft) {
      drafts.push(draft);
    }

    draft.meetingSpeakerId ??= segment.meetingSpeakerId ?? null;
    draft.personId ??= segment.personId ?? null;
    draft.totalMs += durationMs;
    draft.lineCount += 1;
    draft.previewStartMs = Math.min(draft.previewStartMs, segment.startMs);
    allSpeakerMs += durationMs;

    if (segment.speaker) {
      const alias = segment.speaker.trim();
      const currentAlias = draft.aliases.get(alias) ?? {
        index,
        lineCount: 0,
        totalMs: 0,
      };

      currentAlias.lineCount += 1;
      currentAlias.totalMs += durationMs;
      draft.aliases.set(alias, currentAlias);
      draft.speaker = chooseSpeakerDisplay(draft);

    }
  });

  return drafts
    .map((draft) => ({
      aliases: Array.from(draft.aliases.keys()).filter(
        (alias) => alias !== draft.speaker,
      ),
      lineCount: draft.lineCount,
      meetingSpeakerId: draft.meetingSpeakerId,
      personId: draft.personId,
      percent: allSpeakerMs
        ? Math.round((draft.totalMs / allSpeakerMs) * 100)
        : 0,
      previewStartMs: draft.previewStartMs,
      speaker: draft.speaker,
      speakerKey: draft.speakerKey,
      totalMs: draft.totalMs,
    }))
    .sort((left, right) => right.totalMs - left.totalMs);
}

function createSpeakerStatDraft(
  speaker: string | null,
  previewStartMs: number,
  index: number,
): SpeakerStatDraft {
  const aliases = new Map<
    string,
    { index: number; lineCount: number; totalMs: number }
  >();
  const trimmedSpeaker = speaker?.trim() || null;

  if (trimmedSpeaker) {
    aliases.set(trimmedSpeaker, { index, lineCount: 0, totalMs: 0 });
  }

  return {
    aliases,
    lineCount: 0,
    meetingSpeakerId: null,
    personId: null,
    previewStartMs,
    speaker: trimmedSpeaker,
    speakerKey: getSpeakerKey(trimmedSpeaker),
    totalMs: 0,
  };
}

function chooseSpeakerDisplay(draft: SpeakerStatDraft) {
  const candidates = Array.from(draft.aliases.entries());

  if (candidates.length === 0) {
    return draft.speaker;
  }

  return candidates
    .toSorted(([leftLabel, left], [rightLabel, right]) => {
      const qualityDifference =
        getSpeakerLabelQuality(rightLabel) - getSpeakerLabelQuality(leftLabel);

      if (qualityDifference !== 0) {
        return qualityDifference;
      }

      if (right.totalMs !== left.totalMs) {
        return right.totalMs - left.totalMs;
      }

      if (right.lineCount !== left.lineCount) {
        return right.lineCount - left.lineCount;
      }

      return left.index - right.index;
    })[0]?.[0] ?? draft.speaker;
}

function getSpeakerLabelQuality(label: string) {
  if (isCleanSpeakerFullName(label)) {
    return 2;
  }

  if (isEmailLikeSpeakerLabel(label) || isNoisySpeakerHandle(label)) {
    return 0;
  }

  return 1;
}

export function applySpeakerUpdateToSegments(
  segments: TranscriptSegment[],
  editingSpeaker: EditingSpeaker,
  speakerApplyScope: SpeakerApplyScope,
  speaker: string,
) {
  return segments.map((segment) =>
    shouldApplySpeakerUpdate(segment, editingSpeaker, speakerApplyScope)
      ? { ...segment, speaker }
      : segment,
  );
}

export function shouldApplySpeakerUpdate(
  segment: TranscriptSegment,
  editingSpeaker: EditingSpeaker,
  speakerApplyScope: SpeakerApplyScope,
) {
  if (speakerApplyScope === "segment") return segment.id === editingSpeaker.segmentId;
  if (editingSpeaker.meetingSpeakerId) return segment.meetingSpeakerId === editingSpeaker.meetingSpeakerId;
  return !segment.meetingSpeakerId && segment.speaker === editingSpeaker.currentSpeaker;
}

function isNoisySpeakerHandle(label: string) {
  const trimmed = label.trim();

  return (
    !/\s/.test(trimmed) &&
    (/\d/.test(trimmed) ||
      /(desktop|home|ipad|iphone|macbook|phone|work)$/i.test(trimmed))
  );
}

export function formatLineCount(count: number) {
  return count === 1 ? "1 line" : `${count} lines`;
}

export function getSpeakerKey(speaker: string | null) {
  return speaker ?? "__unknown__";
}

export function getSegmentSpeakerKey(segment: TranscriptSegment) {
  return segment.meetingSpeakerId ?? getSpeakerKey(segment.sourceSpeaker ?? segment.speaker);
}

export function getFullParticipantEmail(value: string | null) {
  const email = value?.trim().toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}
