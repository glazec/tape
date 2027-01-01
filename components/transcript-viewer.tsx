"use client";

import { captureAmplitudeClientEvent } from "@/lib/amplitude/client";
import type { ImageEntry } from "@/lib/telemetry/meeting-images";
import { SectionSubheading } from "@/components/section-subheading";
import type { MeetingDisplayStatus } from "@/lib/meeting-display-status";
import {
  type MouseEvent,
  type ReactNode,
  Fragment,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Languages, LoaderCircle, Pencil, Play } from "kubai-icons-react/line";
import { PersonLink } from "@/components/person-link";
import { inferredSpeakerName, personNameKey } from "@/lib/person-names";
import { Button } from "@/components/ui/button";
import { SPEAKER_LABELS_CHANGED } from "@/lib/meeting-connections";
import { captureAudioError, playWithTelemetry } from "@/lib/telemetry/audio-outcomes";
import {
  getAudioPlaylistDurationSeconds,
  getAudioPlaylistPartOffsetSeconds,
  getAudioPlaylistPosition,
  type AudioPlaylistPart,
} from "@/lib/audio-playlist";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  getTranslationProgressLabel,
  type MeetingTranslationSummary,
} from "@/lib/meeting-translation-status";
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  translationLanguageLabels,
  type TranslationLanguage,
} from "@/lib/meeting-translation-language";
import type { SpeakerAlias } from "@/lib/speaker-alias-normalization";
import { NOTE_MOMENT_NAVIGATE, NOTE_PLAYBACK_POSITION, type NoteMomentNavigation } from "@/lib/note-moments";
import { cn } from "@/lib/utils";
import {
  SpeakerPersonEditor,
  type SpeakerDirectoryParticipant,
  type SpeakerDirectoryPerson,
  type SpeakerEditDecision,
  type SpeakerLinkedPerson,
} from "@/components/speaker-person-editor";
import { useManualSpeakerInferenceStatus } from "@/components/use-manual-speaker-inference-status";
import {
  type TranscriptSegment,
  findNearestSegmentAtTime,
  type TranscriptTextToken,
  getTranscriptWordIndex,
  getEstimatedWordStartMs,
  getTranscriptTextTokens,
  getSegmentDisplayEndMs,
  getActiveWordIndex,
  formatTimestamp,
} from "@/components/transcript-timing";
import {
  type SpeakerSuggestion,
  type EditingSpeaker,
  type SpeakerPreviewState,
  buildSpeakerStats,
  buildSpeakerColorMap,
  type SpeakerStat,
  getSpeakerRenameSuggestions,
  type SpeakerPreviewClip,
  normalizeSpeakerPreviewClips,
  getSpeakerPreviewTransition,
  getSegmentSpeakerKey,
  applySpeakerUpdateToSegments,
  shouldApplySpeakerUpdate,
  getSpeakerPreviewClips,
  getWaveformSpeakerColor,
  getFullParticipantEmail,
  formatLineCount,
  getSpeakerKey,
} from "@/components/transcript-speakers";
import {
  type MeetingVisualAsset,
  getVisualAssetPlacements,
  INLINE_VISUAL_ASSET_LIMIT,
  formatVisualAssetTimestamp,
  MeetingVisualTimeline,
  MeetingVisualGalleryOverview,
  MeetingVisualLightbox,
} from "@/components/transcript-visual-assets";
import {
  shouldShowTranslationPanel,
  getTranslationStatusBody,
  getTranslationStatusTitle,
  shouldShowTranslationAction,
} from "@/components/transcript-translation";
import { TranscriptAudioPlayer } from "@/components/transcript-audio-player";

export type { TranscriptSegment } from "@/components/transcript-timing";
export {
  type SpeakerSuggestion,
  type EditingSpeaker,
  type SpeakerApplyScope,
  matchesSpeakerSuggestion,
  type SpeakerPreviewClip,
  type SpeakerPreviewTransition,
  getSpeakerRenameSuggestions,
  getSpeakerPreviewClips,
  getSpeakerPreviewTransition,
  applySpeakerUpdateToSegments,
} from "@/components/transcript-speakers";
export {
  type MeetingVisualAsset,
  type VisualAssetPlacements,
  getVisualAssetPlacements,
  MeetingVisualGalleryOverview,
  MeetingVisualLightbox,
} from "@/components/transcript-visual-assets";
export {
  shouldDecodeAudioWaveform,
  getWaveformHoverSnapshot,
} from "@/components/transcript-audio-player";

const NO_DIRECTORY_PEOPLE: SpeakerDirectoryPerson[] = [];

type TranscriptViewerProps = {
  audioParts?: AudioPlaylistPart[];
  audioUrl?: string | null;
  meetingStatus?: MeetingDisplayStatus;
  meetingId?: string | null;
  navigationMeetingId?: string;
  mobileAfterSpeakers?: ReactNode;
  /** Workspace members can open a speaker's person page. */
  canOpenPeople?: boolean;
  /** Shown under Speakers at every width, e.g. what the meeting mentioned. */
  afterSpeakers?: ReactNode;
  /** Keep the Transcript heading for screen readers only, when a tab already names the view. */
  hideHeading?: boolean;
  preferredTranslationLanguage?: TranslationLanguage;
  translationMeetingId?: string;
  segments: TranscriptSegment[];
  speakerAliases?: SpeakerAlias[];
  speakerSuggestions?: SpeakerSuggestion[];
  translationLanguage?: TranslationLanguage;
  translationSummary?: MeetingTranslationSummary;
  visualAssets?: MeetingVisualAsset[];
};

const transcriptStyleOptions = [
  { label: "Polished", value: "polished" },
  { label: "Raw", value: "raw" },
] as const;

type TranscriptSelectOption = {
  label: string;
  value: string;
};

const VISIBLE_SPEAKER_COUNT = 4;

function emptyTranscriptMessage(status: MeetingDisplayStatus | undefined, hasAudio: boolean) {
  switch (status) {
    case "waiting_room":
      return "The meeting bot is in the waiting room. Admit it to start recording.";
    case "recording":
      return "Recording in progress. The transcript will appear here after processing.";
    case "queued":
      return "Starting transcription. The transcript will appear here automatically.";
    case "transcribing":
      return "Transcribing the recording. The transcript will appear here automatically.";
    case "processing":
      return hasAudio ? "Preparing transcript…" : "Preparing recording…";
    case "failed":
      return "Transcript unavailable.";
    default:
      return "No transcript text yet.";
  }
}

export function TranscriptViewer({
  audioParts,
  audioUrl,
  meetingStatus,
  meetingId,
  navigationMeetingId,
  mobileAfterSpeakers,
  canOpenPeople = false,
  afterSpeakers,
  hideHeading = false,
  preferredTranslationLanguage,
  segments: initialSegments,
  speakerSuggestions = [],
  translationLanguage = DEFAULT_TRANSLATION_LANGUAGE,
  translationMeetingId,
  translationSummary,
  visualAssets = [],
}: TranscriptViewerProps) {
  const router = useRouter();
  const playbackParts = useMemo<AudioPlaylistPart[]>(
    () =>
      audioParts && audioParts.length > 0
        ? audioParts
        : audioUrl
          ? [{ audioUrl, durationMs: null, id: "meeting-audio" }]
          : [],
    [audioParts, audioUrl],
  );
  const playlistDuration = useMemo(
    () => getAudioPlaylistDurationSeconds(playbackParts),
    [playbackParts],
  );
  const [segments, setSegments] = useState(initialSegments);
  const [syncedInitialSegments, setSyncedInitialSegments] =
    useState(initialSegments);
  // Fresh server segments (translation / polish progress) replace local state
  // in place, so a background refresh never remounts the audio player.
  if (syncedInitialSegments !== initialSegments) {
    setSyncedInitialSegments(initialSegments);
    setSegments(initialSegments);
  }
  const [editingSpeaker, setEditingSpeaker] = useState<EditingSpeaker | null>(
    null,
  );
  const [editingName, setEditingName] = useState("");
  const [editingPerson, setEditingPerson] = useState<SpeakerLinkedPerson | null>(null);
  const [speakerDirectory, setSpeakerDirectory] = useState<{ people: SpeakerDirectoryPerson[]; participants: SpeakerDirectoryParticipant[] } | null>(null);
  const directoryRequestRef = useRef(0);
  const [speakerError, setSpeakerError] = useState<string | null>(null);
  const [savingSpeakerKey, setSavingSpeakerKey] = useState<string | null>(null);
  const [errorSpeakerKey, setErrorSpeakerKey] = useState<string | null>(null);
  const [isRequestingTranslation, setIsRequestingTranslation] = useState(false);
  const [translationRequest, setTranslationRequest] = useState<{
    snapshot: string;
    error: string | null;
  } | null>(null);
  const translationSnapshot = JSON.stringify([
    translationMeetingId ?? meetingId,
    translationLanguage,
    preferredTranslationLanguage,
    translationSummary?.status,
    translationSummary?.translatedSegments,
    translationSummary?.errorMessage,
  ]);
  if (translationRequest && translationRequest.snapshot !== translationSnapshot) {
    setTranslationRequest(null);
  }
  const translationRequestQueued = translationRequest?.error === null;
  const translationRequestError = translationRequest?.error;
  const audioRef = useRef<HTMLAudioElement>(null);
  const segmentRefs = useRef(new Map<string, HTMLLIElement>());
  const pendingPlaybackRef = useRef<{
    localTimeSeconds: number;
    shouldPlay: boolean;
    continuation?: boolean;
  } | null>(null);
  const playbackRetryRef = useRef<{ audioUrl: string; resumeAt: number | null } | null>(null);
  const [activeAudioPartIndex, setActiveAudioPartIndex] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [noteMomentSegmentId, setNoteMomentSegmentId] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [failedPlaybackAudioUrl, setFailedPlaybackAudioUrl] = useState<
    string | null
  >(null);
  const speakerPreviewRef = useRef<SpeakerPreviewState | null>(null);
  const activeAudioPart = playbackParts[activeAudioPartIndex] ?? null;
  const activeAudioUrl = activeAudioPart?.audioUrl ?? null;
  const playbackDuration = playbackParts.length > 1 ? playlistDuration : duration;
  const canEditSpeakers = Boolean(meetingId);
  const speakerInferenceStatus = useManualSpeakerInferenceStatus({
    meetingId: meetingId ?? translationMeetingId ?? navigationMeetingId ?? null,
    onCompleted: () => router.refresh(),
    segments,
  });
  const hasTranslations = useMemo(
    () => segments.some((segment) => Boolean(segment.translatedText?.trim())),
    [segments],
  );
  const hasOriginalPolish = useMemo(
    () => segments.some((segment) => Boolean(segment.polishedText?.trim())),
    [segments],
  );
  const displayTranslationSummary =
    translationSummary && translationRequestQueued
      ? {
          ...translationSummary,
          errorMessage: null,
          status: "queued" as const,
        }
      : translationSummary;
  const effectivePreferredTranslationLanguage =
    preferredTranslationLanguage ?? translationLanguage;
  const storedTranslationLanguageLabel =
    translationLanguageLabels[translationLanguage];
  const preferredTranslationLanguageLabel =
    translationLanguageLabels[effectivePreferredTranslationLanguage];
  const translationTargetChanged = Boolean(
    displayTranslationSummary &&
      displayTranslationSummary.hasTranslations &&
      displayTranslationSummary.status !== "queued" &&
      displayTranslationSummary.status !== "running" &&
      displayTranslationSummary.status !== "failed" &&
      translationLanguage !== effectivePreferredTranslationLanguage,
  );
  const translationNotNeeded =
    displayTranslationSummary?.status === "not_needed" &&
    displayTranslationSummary.totalSegments > 0 &&
    !translationTargetChanged;
  const activeTranslationLanguageLabel =
    translationRequestQueued
      ? preferredTranslationLanguageLabel
      : storedTranslationLanguageLabel;
  const transcriptLanguageOptions = [
    { label: "Original language", value: "original" },
    { label: storedTranslationLanguageLabel, value: "translated" },
  ] as const;
  const defaultTranscriptLanguage =
    hasTranslations && (preferredTranslationLanguage || !hasOriginalPolish)
      ? "translated"
      : "original";
  const defaultTextVersion =
    hasOriginalPolish || hasTranslations ? "polished" : "raw";
  const [transcriptLanguage, setTranscriptLanguage] = useState<
    "original" | "translated"
  >(defaultTranscriptLanguage);
  const [textVersion, setTextVersion] = useState<"polished" | "raw">(
    defaultTextVersion,
  );
  const [hasChosenTextView, setHasChosenTextView] = useState(false);
  // Until the reader picks a view, follow the defaults as translation and
  // polish land, the way a remount used to.
  if (!hasChosenTextView && transcriptLanguage !== defaultTranscriptLanguage) {
    setTranscriptLanguage(defaultTranscriptLanguage);
  }
  if (!hasChosenTextView && textVersion !== defaultTextVersion) {
    setTextVersion(defaultTextVersion);
  }
  const canSeekTranscript = Boolean(activeAudioUrl);
  const hasPlaybackError = Boolean(
    activeAudioUrl && failedPlaybackAudioUrl === activeAudioUrl,
  );
  const rawDisplaySegments = useMemo(
    () =>
      getTranscriptDisplaySegments(segments),
    [segments],
  );
  const speakerStats = useMemo(
    () => buildSpeakerStats(rawDisplaySegments),
    [rawDisplaySegments],
  );
  const speakerColorByKey = useMemo(
    () => buildSpeakerColorMap(speakerStats),
    [speakerStats],
  );
  const speakerStatByRawKey = useMemo(() => {
    const statsByRawKey = new Map<string, SpeakerStat>();

    for (const speaker of speakerStats) statsByRawKey.set(speaker.speakerKey, speaker);
    return statsByRawKey;
  }, [speakerStats]);
  const fallbackParticipants = useMemo(
    () => getSpeakerRenameSuggestions(speakerSuggestions).map(suggestion => ({ name: suggestion.name, email: suggestion.email })),
    [speakerSuggestions],
  );
  const editorPeople = speakerDirectory?.people ?? NO_DIRECTORY_PEOPLE;
  const editorParticipants = speakerDirectory?.participants ?? fallbackParticipants;
  const displaySegments = rawDisplaySegments;
  const hasUntimedSpeakerSuggestions = rawDisplaySegments.some(segment => inferredSpeakerName(segment.sourceSpeaker ?? segment.speaker)) &&
    !rawDisplaySegments.some(segment => (segment.endMs ?? segment.startMs) > segment.startMs);
  const activeSegmentId = useMemo(() => {
    const currentMs = currentTime * 1000;

    return (
      displaySegments.find((segment, index) => {
        const nextSegment = displaySegments[index + 1];
        const endMs =
          segment.endMs ?? nextSegment?.startMs ?? Number.POSITIVE_INFINITY;

        return currentMs >= segment.startMs && currentMs < endMs;
      })?.id ?? null
    );
  }, [currentTime, displaySegments]);

  const visualAssetPlacements = useMemo(
    () => getVisualAssetPlacements(displaySegments, visualAssets),
    [displaySegments, visualAssets],
  );
  const [lightboxAssetIndex, setLightboxAssetIndex] = useState<number | null>(
    null,
  );
  const [imageEntry, setImageEntry] = useState<ImageEntry>("inline");
  const [visitId] = useState(() => crypto.randomUUID?.());
  const reportedImages = useRef(false);
  useEffect(() => {
    if (visualAssets.length === 0 || reportedImages.current) return;
    reportedImages.current = true;
    captureAmplitudeClientEvent("tape_images_available", {
      visit_id: visitId,
      image_count: visualAssets.length,
    });
  }, [visitId, visualAssets.length]);
  const [showAllSpeakers, setShowAllSpeakers] = useState(false);
  const [isGalleryOverviewOpen, setIsGalleryOverviewOpen] = useState(false);
  const [returnToGalleryOverview, setReturnToGalleryOverview] =
    useState(false);

  function scrollTranscriptToTime(timeSecond: number) {
    const targetSegment = findNearestSegmentAtTime(
      displaySegments,
      timeSecond * 1000,
    );
    const targetNode = targetSegment
      ? segmentRefs.current.get(targetSegment.id)
      : null;

    if (!targetNode) {
      return;
    }

    const topOffset = 96;
    const targetTop =
      targetNode.getBoundingClientRect().top + window.scrollY - topOffset;

    window.scrollTo({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      top: Math.max(0, targetTop),
    });
  }


  function openOverview() {
    captureAmplitudeClientEvent("tape_image_overview_opened", { visit_id: visitId, image_count: visualAssets.length });
    setIsGalleryOverviewOpen(true);
  }

  function openImage(index: number, entry: ImageEntry) {
    setImageEntry(entry);
    setLightboxAssetIndex(index);
  }

  function openAssetFromGalleryOverview(assetIndex: number) {
    setIsGalleryOverviewOpen(false);
    setReturnToGalleryOverview(true);
    openImage(assetIndex, "overview");
  }

  function closeVisualLightbox() {
    setLightboxAssetIndex(null);

    if (returnToGalleryOverview) {
      setIsGalleryOverviewOpen(true);
      setReturnToGalleryOverview(false);
    }
  }

  function showAssetInTranscript(asset: MeetingVisualAsset) {
    if (asset.timestampMs === null) {
      return;
    }

    setLightboxAssetIndex(null);
    setIsGalleryOverviewOpen(false);
    setReturnToGalleryOverview(false);
    scrollTranscriptToTime(asset.timestampMs / 1000);
  }

  // The legend stays one line: the main speakers, then "N more". The one
  // being renamed always stays visible.
  const visibleSpeakerStats = showAllSpeakers
    ? speakerStats
    : speakerStats.filter(
        (speaker, index) =>
          (index < VISIBLE_SPEAKER_COUNT && speaker.percent > 0) ||
          editingSpeaker?.speakerKey === speaker.speakerKey,
      );
  const hiddenSpeakerCount = speakerStats.length - visibleSpeakerStats.length;

  function renderInlineVisualAssets(assetIndexes: number[], rowKey: string) {
    return (
      <li
        className="grid grid-cols-[3rem_minmax(0,1fr)] gap-4 pr-3 sm:-ml-16"
        key={rowKey}
      >
        <span aria-hidden="true" />
        <div className="flex flex-wrap gap-2">
          {/* A long screen share produces dozens of near-identical frames.
              Show a few inline and send the rest to the lightbox. */}
          {assetIndexes.slice(0, INLINE_VISUAL_ASSET_LIMIT).map((assetIndex) => {
            const asset = visualAssets[assetIndex];

            if (!asset) {
              return null;
            }

            return (
              <button
                aria-label={`Open image from ${formatVisualAssetTimestamp(asset)}`}
                className="h-16 overflow-hidden rounded-md border bg-muted outline-none transition-opacity hover:opacity-85 focus-visible:ring-3 focus-visible:ring-ring/50"
                key={asset.id}
                onClick={() => openImage(assetIndex, "inline")}
                type="button"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- protected image routes need browser auth cookies */}
                <img
                  alt=""
                  className="h-full w-auto object-cover"
                  loading="lazy"
                  src={asset.url}
                />
              </button>
            );
          })}
          {assetIndexes.length > INLINE_VISUAL_ASSET_LIMIT ? (
            <button
              aria-label={`Open ${assetIndexes.length - INLINE_VISUAL_ASSET_LIMIT} more images from this moment`}
              className="flex h-16 min-w-16 items-center justify-center rounded-md border bg-muted/50 px-3 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              onClick={() =>
                openImage(
                  assetIndexes[INLINE_VISUAL_ASSET_LIMIT] ?? assetIndexes[0],
                  "inline_more",
                )
              }
              type="button"
            >
              +{assetIndexes.length - INLINE_VISUAL_ASSET_LIMIT}
            </button>
          ) : null}
        </div>
      </li>
    );
  }

  function clearSpeakerPreview() {
    speakerPreviewRef.current = null;
  }

  async function setPlaybackPosition(
    timeSeconds: number,
    options: { preservePreview?: boolean; preserveNoteMoment?: boolean; shouldPlay: boolean },
  ) {
    if (!options.preserveNoteMoment) setNoteMomentSegmentId(null);
    const position = getAudioPlaylistPosition(playbackParts, timeSeconds);
    const audio = audioRef.current;

    if (!position || !audio) {
      return;
    }

    if (!options.preservePreview) {
      clearSpeakerPreview();
    }

    setCurrentTime(position.globalTimeSeconds);
    publishNotePlaybackPosition(position.globalTimeSeconds);

    if (position.partIndex !== activeAudioPartIndex) {
      pendingPlaybackRef.current = {
        localTimeSeconds: position.localTimeSeconds,
        shouldPlay: options.shouldPlay,
        continuation: !audio.paused,
      };
      setActiveAudioPartIndex(position.partIndex);
      return;
    }

    const retry = playbackRetryRef.current;
    if (retry && retry.audioUrl === activeAudioUrl) retry.resumeAt = null;

    if (audio.readyState === 0) {
      pendingPlaybackRef.current = {
        localTimeSeconds: position.localTimeSeconds,
        shouldPlay: options.shouldPlay,
      };
      return;
    }

    audio.currentTime = position.localTimeSeconds;

    if (!options.shouldPlay) {
      return;
    }

    try {
      await playWithTelemetry(audio);
      setIsPlaying(true);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setFailedPlaybackAudioUrl(activeAudioUrl);
      setIsPlaying(false);
    }
  }

  async function handlePlaybackReady(audio: HTMLAudioElement) {
    if (audio.readyState === 0) return;

    setFailedPlaybackAudioUrl(null);
    audio.playbackRate = playbackRate;
    const pendingPlayback = pendingPlaybackRef.current;
    const retry = playbackRetryRef.current;
    if (retry && retry.audioUrl === activeAudioUrl && retry.resumeAt !== null) {
      if (!pendingPlayback) audio.currentTime = retry.resumeAt;
      retry.resumeAt = null;
    }

    if (!pendingPlayback) {
      return;
    }

    pendingPlaybackRef.current = null;
    audio.currentTime = pendingPlayback.localTimeSeconds;

    if (!pendingPlayback.shouldPlay) {
      return;
    }

    try {
      await playWithTelemetry(audio, false, pendingPlayback.continuation);
      setIsPlaying(true);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setFailedPlaybackAudioUrl(activeAudioUrl);
      setIsPlaying(false);
    }
  }

  async function togglePlayback() {
    const audio = audioRef.current;
    if (!audio || !activeAudioUrl || playbackRetryRef.current?.audioUrl === activeAudioUrl) {
      return;
    }

    clearSpeakerPreview();

    if (audio.paused || hasPlaybackError) {
      const retry = hasPlaybackError ? { audioUrl: activeAudioUrl, resumeAt: audio.currentTime } : null;
      try {
        // Start play in the click handler so Safari retains user activation.
        if (retry) {
          playbackRetryRef.current = retry;
          audio.load();
        }
        await playWithTelemetry(audio, Boolean(retry));
        setIsPlaying(true);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setFailedPlaybackAudioUrl(activeAudioUrl);
        setIsPlaying(false);
      } finally {
        if (retry && playbackRetryRef.current === retry) playbackRetryRef.current = null;
      }
      return;
    }

    audio.pause();
    setIsPlaying(false);
  }

  function seekPlayback(timeSeconds: number) {
    void setPlaybackPosition(timeSeconds, { shouldPlay: isPlaying });
  }

  function skipPlayback(seconds: number) {
    const upperBound = playbackDuration || audioRef.current?.duration || 0;
    const nextTime = Math.min(Math.max(currentTime + seconds, 0), upperBound);

    seekPlayback(nextTime);
  }

  function changePlaybackRate(nextRate: number) {
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }

    setPlaybackRate(nextRate);
  }

  function handleAudioEnded() {
    const nextPartIndex = activeAudioPartIndex + 1;

    if (nextPartIndex < playbackParts.length) {
      pendingPlaybackRef.current = {
        localTimeSeconds: 0,
        shouldPlay: true,
        continuation: true,
      };
      setCurrentTime(
        getAudioPlaylistPartOffsetSeconds(playbackParts, nextPartIndex),
      );
      setActiveAudioPartIndex(nextPartIndex);
      return;
    }

    clearSpeakerPreview();
    setIsPlaying(false);
  }

  async function playSpeakerPreview(clips: SpeakerPreviewClip[]) {
    const playableClips = normalizeSpeakerPreviewClips(clips);
    const firstClip = playableClips[0];

    if (!firstClip) {
      return;
    }

    speakerPreviewRef.current = { clips: playableClips, index: 0 };
    await setPlaybackPosition(firstClip.startMs / 1000, {
      preservePreview: true,
      shouldPlay: true,
    });
  }

  function handleAudioTimeUpdate(audio: HTMLAudioElement) {
    // Source changes and seeks can emit timeupdate for the previous position.
    if (pendingPlaybackRef.current || audio.seeking) return;

    const nextTime =
      getAudioPlaylistPartOffsetSeconds(
        playbackParts,
        activeAudioPartIndex,
      ) + audio.currentTime;

    setNoteMomentSegmentId(null);
    setCurrentTime(nextTime);
    publishNotePlaybackPosition(nextTime);

    const preview = speakerPreviewRef.current;

    if (!preview) {
      return;
    }

    const transition = getSpeakerPreviewTransition(
      preview.clips,
      preview.index,
      nextTime * 1000,
    );

    if (transition.type === "continue") {
      return;
    }

    if (transition.type === "done") {
      clearSpeakerPreview();
      audio.pause();
      setIsPlaying(false);
      return;
    }

    speakerPreviewRef.current = {
      clips: preview.clips,
      index: transition.index,
    };
    void setPlaybackPosition(transition.clip.startMs / 1000, {
      preservePreview: true,
      shouldPlay: !audio.paused,
    });
  }

  function startEditing(speaker: string | null, segmentId?: string, groupKey?: string) {
    const anchor = segments.find(segment => segmentId ? segment.id === segmentId : getSegmentSpeakerKey(segment) === groupKey);
    if (!anchor) return;
    const speakerKey = getSegmentSpeakerKey(anchor);
    setEditingSpeaker({ allowSegmentScope: Boolean(segmentId), currentSpeaker: anchor.speaker, speakerAliases: [], segmentId: anchor.id, speakerKey, meetingSpeakerId: anchor.meetingSpeakerId, speakerRevision: anchor.speakerRevision });
    setEditingName(anchor.speaker ?? "");
    setEditingPerson(anchor.personId ? { id: anchor.personId, name: anchor.speaker ?? "", email: anchor.participantEmail ?? null } : null);
    setSpeakerError(null);
    setErrorSpeakerKey(null);
    setSpeakerDirectory(null);
    const request = ++directoryRequestRef.current;
    if (anchor.meetingSpeakerId && meetingId) {
      void fetch(`/api/meetings/${encodeURIComponent(meetingId)}/speakers/people`)
        .then(response => response.ok ? response.json() : null)
        .then(data => {
          if (!data || request !== directoryRequestRef.current) return;
          setSpeakerDirectory({
            people: (data.people ?? []).map((person: { id: string; name: string; emails: string[]; inMeeting?: boolean }) => ({ id: person.id, name: person.name, emails: person.emails ?? [], inMeeting: Boolean(person.inMeeting) })),
            participants: (data.participants ?? []).map((participant: { name: string | null; email: string }) => ({ name: participant.name?.trim() || participant.email, email: participant.email })),
          });
        }).catch(() => {});
    }
  }

  async function saveSpeaker(decision: SpeakerEditDecision & { moveTo?: { id: string; revision: number } }) {
    const { speaker, applyTo } = decision;

    if (!meetingId || !editingSpeaker || savingSpeakerKey) {
      return;
    }

    const speakerKey = editingSpeaker.speakerKey;

    setSavingSpeakerKey(speakerKey);
    setErrorSpeakerKey(null);

    let returnedSegments: TranscriptSegment[] | undefined;
    try {
      const response = await fetch(
        `/api/meetings/${encodeURIComponent(meetingId)}/speakers`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...decision,
            currentSpeaker: editingSpeaker.currentSpeaker,
            segmentId: editingSpeaker.segmentId,
            meetingSpeakerId: editingSpeaker.meetingSpeakerId,
            expectedRevision: editingSpeaker.speakerRevision,
          }),
        },
      );
      if (response.status === 409) {
        router.refresh();
        throw new Error("This speaker changed. Cancel and reopen the editor to use the latest version.");
      }
      if (!response.ok) throw new Error("Speaker name could not be saved. Try again.");
      returnedSegments = (await response.json().catch(() => null))?.segments;
    } catch (error) {
      setErrorSpeakerKey(speakerKey);
      setSpeakerError(error instanceof Error ? error.message : "Speaker name could not be saved. Try again.");
      return;
    } finally {
      setSavingSpeakerKey(null);
    }

    const updates = returnedSegments ?? applySpeakerUpdateToSegments(segments.filter(segment => shouldApplySpeakerUpdate(segment, editingSpeaker, applyTo)), editingSpeaker, applyTo, speaker);
    const byId = new Map(updates.map(segment => [segment.id, segment]));
    setSegments(current => current.map(segment => byId.has(segment.id) ? { ...segment, ...byId.get(segment.id) } : segment));
    window.dispatchEvent(new CustomEvent(SPEAKER_LABELS_CHANGED, { detail: updates.map(({ id, speaker, meetingSpeakerId, personId, sourceSpeaker, participantEmail, speakerRevision }) => ({ id, speaker, meetingSpeakerId, personId, sourceSpeaker, participantEmail, speakerRevision })) }));
    setEditingSpeaker(null);
    router.refresh();
  }

  const hasTranslationSource = Boolean(translationSummary?.totalSegments);
  useEffect(() => {
    if ((translationMeetingId ?? meetingId) && hasTranslationSource && displayTranslationSummary && !translationRequestError && !translationRequestQueued &&
      (translationTargetChanged || ["not_started", "partial"].includes(displayTranslationSummary.status))) {
      void requestTranslation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translationMeetingId, meetingId, effectivePreferredTranslationLanguage, translationTargetChanged, hasTranslationSource]);

  useEffect(() => {
    if (!translationRequestQueued) return;
    // The event may still be waiting for a worker when the first refresh arrives.
    const timer = setInterval(() => router.refresh(), 5000);
    const timeout = setTimeout(() => {
      setTranslationRequest({
        snapshot: translationSnapshot,
        error: "No translation update yet. Refresh to check before trying again.",
      });
    }, 90_000);
    return () => {
      clearInterval(timer);
      clearTimeout(timeout);
    };
  }, [router, translationRequestQueued, translationSnapshot]);

  async function requestTranslation() {
    if (!(translationMeetingId ?? meetingId) || isRequestingTranslation) {
      return;
    }

    setIsRequestingTranslation(true);
    setTranslationRequest(null);

    try {
      const response = await fetch(
        `/api/meetings/${encodeURIComponent(translationMeetingId ?? meetingId!)}/translation`,
        { method: "POST" },
      );

      if (!response.ok) {
        setTranslationRequest({ snapshot: translationSnapshot, error: "Could not start translation." });
        return;
      }

      setTranslationRequest({ snapshot: translationSnapshot, error: null });
      router.refresh();
    } catch {
      setTranslationRequest({ snapshot: translationSnapshot, error: "Could not start translation." });
    } finally {
      setIsRequestingTranslation(false);
    }
  }

  function renderSpeakerEditor({
    hasError,
    isSaving,
    previewClips,
    showScope,
  }: {
    hasError: boolean;
    isSaving: boolean;
    previewClips: SpeakerPreviewClip[];
    showScope: boolean;
  }) {
    const inferredName = inferredSpeakerName(editingSpeaker?.currentSpeaker);
    const canMove = showScope && Boolean(inferredName || editingSpeaker?.currentSpeaker === "Unknown speaker" ||
      inferredSpeakerName(segments.find(segment => segment.id === editingSpeaker?.segmentId)?.sourceSpeaker));
    const moveOptions = new Map<string, { speaker: string; revision: number }>();
    if (canMove) {
      for (const segment of segments) {
        if (segment.meetingSpeakerId && segment.meetingSpeakerId !== editingSpeaker?.meetingSpeakerId && segment.speaker &&
            segment.speakerRevision !== undefined && inferredSpeakerName(segment.sourceSpeaker ?? segment.speaker)) {
          moveOptions.set(segment.meetingSpeakerId, { speaker: segment.speaker, revision: segment.speakerRevision });
        }
      }
    }
    return (
      <>
      {inferredName && !showScope ? (
        <Button type="button" variant="secondary" size="sm" disabled={isSaving} className="mb-2"
          onClick={() => void saveSpeaker({ speaker: inferredName, applyTo: "matching_speaker", linkAction: "preserve" })}>
          Confirm {inferredName}
        </Button>
      ) : null}
      {moveOptions.size ? (
        <select aria-label="Move this turn to another speaker" className="mb-2 block max-w-full rounded-md border bg-background px-2 py-1 text-sm"
          disabled={isSaving} value="" onChange={event => {
            const id = event.target.value;
            const target = moveOptions.get(id);
            if (target) void saveSpeaker({ speaker: target.speaker, applyTo: "segment", linkAction: "preserve", moveTo: { id, revision: target.revision } });
          }}>
          <option value="" disabled>Move this turn</option>
          {Array.from(moveOptions, ([id, option]) => <option value={id} key={id}>{option.speaker}</option>)}
        </select>
      ) : null}
      <SpeakerPersonEditor
        canPreview={previewClips.length > 0 && canSeekTranscript}
        initialName={editingName}
        initialPerson={editingPerson}
        isSaving={isSaving}
        key={`${editingSpeaker?.speakerKey}:${editingSpeaker?.segmentId}:${editingSpeaker?.allowSegmentScope}`}
        onCancel={() => setEditingSpeaker(null)}
        onPreview={() => playSpeakerPreview(previewClips)}
        onSubmit={decision => void saveSpeaker(decision)}
        participants={editorParticipants}
        people={editorPeople}
        serverError={hasError ? speakerError ?? "Speaker name could not be saved. Try again." : null}
        showScope={showScope}
      />
      </>
    );
  }

  function publishNotePlaybackPosition(timeSeconds: number) {
    if (navigationMeetingId) window.dispatchEvent(new CustomEvent(NOTE_PLAYBACK_POSITION, { detail: { meetingId: navigationMeetingId, timestampMs: Math.round(timeSeconds * 1000) } }));
  }

  const navigateNoteMoment = useEffectEvent((event: Event) => {
    const detail = (event as CustomEvent<NoteMomentNavigation>).detail;
    if (!navigationMeetingId || detail?.meetingId !== navigationMeetingId || !Number.isFinite(detail.timestampMs) || detail.timestampMs < 0) return;
    const target = findNearestSegmentAtTime(displaySegments, detail.timestampMs);
    if (!target) return;
    detail.handled = true;
    setNoteMomentSegmentId(target.id);
    const reveal = () => {
      segmentRefs.current.get(target.id)?.focus({ preventScroll: true });
      scrollTranscriptToTime(detail.timestampMs / 1000);
    };
    // If a view switch has not revealed the transcript yet, let it land first.
    if (segmentRefs.current.get(target.id)?.closest("[data-state=inactive]")) requestAnimationFrame(reveal);
    else reveal();
    void setPlaybackPosition(detail.timestampMs / 1000, { shouldPlay: true, preserveNoteMoment: true });
  });
  useEffect(() => {
    window.addEventListener(NOTE_MOMENT_NAVIGATE, navigateNoteMoment);
    return () => window.removeEventListener(NOTE_MOMENT_NAVIGATE, navigateNoteMoment);
  }, []);

  async function seekTo(startMs: number) {
    await setPlaybackPosition(startMs / 1000, { shouldPlay: true });
  }

  async function seekToTranscriptWord(
    event: MouseEvent<HTMLButtonElement>,
    segment: TranscriptSegment,
    tokens: TranscriptTextToken[],
    segmentEndMs: number,
  ) {
    const wordIndex = getTranscriptWordIndex(event);
    const seekMs =
      wordIndex === null
        ? segment.startMs
        : getEstimatedWordStartMs(
            segment.startMs,
            segmentEndMs,
            tokens,
            wordIndex,
          );

    await seekTo(seekMs);
  }


  return (
    <>
      <section data-transcript-content>
        <header className={hideHeading && !(hasOriginalPolish || hasTranslations || translationNotNeeded) ? undefined : "mb-5"}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <h2 className={hideHeading ? "sr-only" : "text-lg font-semibold tracking-[-0.01em]"}>Transcript</h2>
            {hasOriginalPolish || hasTranslations || translationNotNeeded ? (
              <div className="flex flex-wrap items-center gap-2">
                {translationNotNeeded && meetingId ? (
                  <Button
                    aria-label="Translate anyway"
                    className="text-muted-foreground"
                    disabled={isRequestingTranslation}
                    onClick={requestTranslation}
                    size="sm"
                    title={`Already ${activeTranslationLanguageLabel}`}
                    type="button"
                    variant="ghost"
                  >
                    <Languages aria-hidden="true" />
                    Translate
                  </Button>
                ) : null}
                {hasTranslations ? (
                  <TranscriptControlSelect
                    ariaLabel="Transcript language"
                    onChange={(value) => {
                      const language =
                        value === "translated" ? "translated" : "original";

                      setHasChosenTextView(true);
                      setTranscriptLanguage(language);
                      if (language === "translated") {
                        setTextVersion("polished");
                      } else if (!hasOriginalPolish) {
                        setTextVersion("raw");
                      }
                    }}
                    options={transcriptLanguageOptions}
                    value={transcriptLanguage}
                  />
                ) : null}
                {transcriptLanguage === "original" && hasOriginalPolish ? (
                  <TranscriptControlSelect
                    ariaLabel="Transcript style"
                    onChange={(value) => {
                      setHasChosenTextView(true);
                      setTextVersion(value === "raw" ? "raw" : "polished");
                    }}
                    options={transcriptStyleOptions}
                    value={textVersion}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        </header>

        {displaySegments.length === 0 ? (
          <>
            <MeetingVisualTimeline
              onOpenGallery={openOverview}
              visualAssets={visualAssets}
            />
            <p className="py-8 text-sm text-muted-foreground" role="status">
              {emptyTranscriptMessage(meetingStatus, playbackParts.length > 0)}
            </p>
          </>
        ) : (
          <>
            {displayTranslationSummary &&
            shouldShowTranslationPanel(
              displayTranslationSummary,
              translationTargetChanged,
            ) ? (
              displayTranslationSummary.status === "not_needed" &&
              !translationTargetChanged ? (
                <>
                  <p className="sr-only">
                    Translation not needed.{" "}
                    {getTranslationStatusBody(
                      displayTranslationSummary,
                      activeTranslationLanguageLabel,
                    ).trim()}
                  </p>
                  {translationRequestError ? (
                    <p className="mb-5 text-xs font-medium text-destructive">
                      {translationRequestError}
                    </p>
                  ) : null}
                </>
              ) : (
              <div className="mb-5 rounded-lg border bg-muted/30 p-4">
                <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0" role="status">
                    <p className="flex items-center gap-2 text-sm font-semibold">
                      {displayTranslationSummary.status === "running" ? (
                        <LoaderCircle aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
                      ) : displayTranslationSummary.status === "failed" ? (
                        <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
                      ) : (
                        <Languages aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      {translationTargetChanged
                        ? "Translation language changed"
                        : getTranslationStatusTitle(displayTranslationSummary)}
                    </p>
                    <p className="mt-1 text-sm leading-6 text-muted-foreground">
                      {translationTargetChanged ? (
                        `This meeting is translated into ${storedTranslationLanguageLabel}. Your default is now ${preferredTranslationLanguageLabel}.`
                      ) : (
                        <>
                          {getTranslationProgressLabel(
                            displayTranslationSummary,
                          )}
                          .
                          {getTranslationStatusBody(
                            displayTranslationSummary,
                            activeTranslationLanguageLabel,
                          )}
                        </>
                      )}
                    </p>
                    {translationRequestError ? (
                      <p className="mt-1 text-xs font-medium text-destructive">
                        {translationRequestError}
                      </p>
                    ) : null}
                  </div>
                  {(translationMeetingId ?? meetingId) &&
                  shouldShowTranslationAction(
                    displayTranslationSummary,
                    translationTargetChanged,
                  ) ? (
                    <Button
                      disabled={isRequestingTranslation}
                      onClick={requestTranslation}
                      type="button"
                      variant="outline"
                    >
                      {translationTargetChanged
                        ? `Translate to ${preferredTranslationLanguageLabel}`
                        : displayTranslationSummary.status === "failed" || translationRequestError
                        ? "Retry translation"
                        : displayTranslationSummary.status === "not_needed"
                          ? "Translate anyway"
                        : "Start translation"}
                    </Button>
                  ) : null}
                </div>
              </div>
              )
            ) : null}
            <MeetingVisualTimeline
              onOpenGallery={openOverview}
              visualAssets={visualAssets}
            />
            <div className="mb-5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <SectionSubheading>Speakers</SectionSubheading>
                {speakerInferenceStatus === "recognizing" ? (
                  <p
                    aria-live="polite"
                    className="inline-flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
                    role="status"
                  >
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0 motion-safe:animate-spin"
                    />
                    <span>Identifying speakers…</span>
                    <span>You can read the transcript now.</span>
                  </p>
                ) : null}
              </div>
              <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                {visibleSpeakerStats.map((speaker) => {
                  const speakerLabel = speaker.speaker ?? "Unknown speaker";
                  const speakerKey = speaker.speakerKey;
                  const previewClips = getSpeakerPreviewClips(
                    displaySegments,
                    speaker.speaker,
                    speaker.aliases,
                    speaker.speakerKey,
                  );
                  const isSummaryEditing =
                    editingSpeaker?.speakerKey === speakerKey &&
                    !editingSpeaker.allowSegmentScope;
                  const isSaving = savingSpeakerKey === speakerKey;
                  const hasError = errorSpeakerKey === speakerKey;

                  if (canEditSpeakers && isSummaryEditing) {
                    return (
                      <div className="w-full" key={speakerKey}>
                        {renderSpeakerEditor({
                          hasError,
                          isSaving,
                          previewClips,
                          showScope: false,
                        })}
                      </div>
                    );
                  }

                  return (
                    <div
                      className="group/speaker flex min-w-0 items-center gap-1"
                      key={speakerKey}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="size-2.5 rounded-full"
                          style={{
                            backgroundColor: getWaveformSpeakerColor(
                              speaker.speakerKey,
                              speakerColorByKey,
                            ),
                          }}
                        />
                        <p
                          className="min-w-0 truncate text-sm"
                          title={hasUntimedSpeakerSuggestions ? undefined : `${speaker.percent > 0 ? `${speaker.percent}%` : "<1%"} of the conversation`}
                        >
                          {canOpenPeople ? (
                            <PersonLink
                              meetingId={meetingId ?? undefined}
                              open={canEditSpeakers && speaker.meetingSpeakerId && (personNameKey(speaker.speaker) || getFullParticipantEmail(speaker.speaker)) ? { meetingSpeakerId: speaker.meetingSpeakerId } : null}
                              personId={speaker.personId}
                              title={`Open ${speakerLabel}`}
                            >
                              {speakerLabel}
                            </PersonLink>
                          ) : speakerLabel}{" "}
                          {!hasUntimedSpeakerSuggestions ? <span className="text-muted-foreground tabular-nums">
                            {speaker.percent > 0 ? `${speaker.percent}%` : "<1%"}
                          </span> : null}
                          <span className="sr-only">
                            <span>
                              {" "}
                              · {formatLineCount(speaker.lineCount)}
                            </span>
                          </span>
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/speaker:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                        {canSeekTranscript && previewClips.length > 0 ? (
                          <Button
                            aria-label={`Preview ${speakerLabel}`}
                            onClick={() => playSpeakerPreview(previewClips)}
                            size="icon-xs"
                            title={`Preview ${speakerLabel}`}
                            type="button"
                            variant="ghost"
                          >
                            <Play className="size-3" />
                          </Button>
                        ) : null}
                        {canEditSpeakers ? (
                          <Button
                            aria-label={`Rename ${speakerLabel} everywhere`}
                            onClick={() => startEditing(speaker.speaker, undefined, speaker.speakerKey)}
                            size="icon-xs"
                            title={`Rename ${speakerLabel} everywhere`}
                            type="button"
                            variant="ghost"
                          >
                            <Pencil className="size-3" />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
                {hiddenSpeakerCount > 0 ? (
                  <button
                    className="text-sm text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground hover:decoration-foreground"
                    onClick={() => setShowAllSpeakers(true)}
                    type="button"
                  >
                    {hiddenSpeakerCount} more
                  </button>
                ) : null}
              </div>
              {speakerInferenceStatus === "failed" ? (
                <p
                  aria-live="polite"
                  className="mt-2 flex items-start gap-1.5 text-xs text-destructive"
                  role="status"
                >
                  <CircleAlert
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0"
                  />
                  <span>
                    {canEditSpeakers
                      ? "Could not identify speakers automatically. You can rename speakers manually."
                      : "Could not identify speakers automatically."}
                  </span>
                </p>
              ) : null}
            </div>
            {afterSpeakers ? <div className="mb-5">{afterSpeakers}</div> : null}
            {mobileAfterSpeakers ? (
              <div className="mb-8 space-y-6 lg:hidden [&>:first-child]:mt-0">
                {mobileAfterSpeakers}
              </div>
            ) : null}
            <ol>
              {visualAssetPlacements.leading.length > 0
                ? renderInlineVisualAssets(
                    visualAssetPlacements.leading,
                    "leading-images",
                  )
                : null}
              {displaySegments.map((segment, index) => {
                const speakerStat = speakerStatByRawKey.get(
                  getSegmentSpeakerKey(segment),
                );
                const displaySpeaker = speakerStat?.speaker ?? segment.speaker;
                const speakerLabel = displaySpeaker ?? "Unknown speaker";
                const speakerKey =
                  speakerStat?.speakerKey ?? getSpeakerKey(segment.speaker);
                const isEditing =
                  editingSpeaker?.allowSegmentScope &&
                  editingSpeaker.segmentId === segment.id;
                const isSaving = savingSpeakerKey === speakerKey;
                const hasError = errorSpeakerKey === speakerKey;
                const isActive = noteMomentSegmentId
                  ? noteMomentSegmentId === segment.id
                  : activeSegmentId === segment.id;
                const polishedText = segment.polishedText?.trim();
                const translatedText = segment.translatedText?.trim();
                const shouldShowTranslation =
                  transcriptLanguage === "translated" &&
                  Boolean(translatedText);
                const shouldShowOriginalPolish =
                  transcriptLanguage === "original" &&
                  textVersion === "polished" &&
                  Boolean(polishedText);
                const displayedText = shouldShowTranslation
                  ? translatedText ?? ""
                  : shouldShowOriginalPolish
                    ? polishedText ?? ""
                  : segment.text;
                const shouldShowRawTooltip =
                  displayedText.trim() !== segment.text.trim();
                const textTokens = getTranscriptTextTokens(
                  trimLeadingPunctuation(displayedText),
                );
                const segmentEndMs = getSegmentDisplayEndMs(
                  segment,
                  displaySegments,
                  index,
                );
                const previewClips = normalizeSpeakerPreviewClips([
                  { endMs: segmentEndMs, startMs: segment.startMs },
                ]);
                const activeWordIndex = isActive
                  ? getActiveWordIndex(
                      segment.startMs,
                      segmentEndMs,
                      textTokens,
                      currentTime * 1000,
                    )
                  : null;
                const inlineAssetIndexes =
                  visualAssetPlacements.bySegmentId.get(segment.id);
                const previousSegment =
                  index > 0 ? displaySegments[index - 1] : null;
                // A run of lines from one speaker reads as one block: only the
                // first line carries the avatar and name. Images placed after
                // the previous line break the run so the header returns.
                const isContinuation =
                  !isEditing &&
                  previousSegment !== null &&
                  getSegmentSpeakerKey(previousSegment) ===
                    getSegmentSpeakerKey(segment) &&
                  !visualAssetPlacements.bySegmentId.has(previousSegment.id);

                return (
                  <Fragment key={segment.id}>
                  <li
                    id={segment.id}
                    tabIndex={-1}
                    data-note-moment-active={noteMomentSegmentId === segment.id ? "true" : undefined}
                    ref={(node) => {
                      if (node) {
                        for (const id of segment.sourceIds) segmentRefs.current.set(id, node);
                        return;
                      }

                      for (const id of segment.sourceIds) segmentRefs.current.delete(id);
                    }}
                    className={cn(
                      "group/line relative has-[:target]:bg-primary/5 grid grid-cols-[3rem_minmax(0,1fr)] gap-4 rounded-lg pr-3 transition-colors duration-150 ease-(--tape-ease-out) sm:-ml-16",
                      isContinuation ? "py-0.5" : "mt-2 pt-2.5 pb-0.5",
                      isActive ? "bg-primary/5" : "hover:bg-muted/35",
                    )}
                  >
                    {segment.sourceIds.filter(id => id !== segment.id).map(id => <span key={id} id={id} tabIndex={-1} className="absolute size-px" aria-label="Transcript source" />)}
                    {isContinuation ? (
                      <span
                        aria-hidden="true"
                        className="pt-1.5 text-right text-[0.6875rem] tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/line:opacity-100"
                      >
                        {formatTimestamp(segment.startMs)}
                      </span>
                    ) : canSeekTranscript ? (
                      // One fixed gutter keeps every turn's time on the same
                      // edge, whatever the speaker's name length.
                      <button
                        aria-label={`Play from ${formatTimestamp(segment.startMs)}`}
                        className={cn(
                          "h-7 justify-self-end rounded-sm text-right text-[0.6875rem] tabular-nums text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50",
                          // On phones the editor covers the gutter.
                          isEditing && "max-sm:invisible",
                        )}
                        onClick={() => seekTo(segment.startMs)}
                        type="button"
                      >
                        {formatTimestamp(segment.startMs)}
                      </button>
                    ) : (
                      <span className={cn("flex h-7 items-center justify-end text-[0.6875rem] tabular-nums text-muted-foreground", isEditing && "max-sm:invisible")}>
                        {formatTimestamp(segment.startMs)}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div
                        className={cn(
                          "flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1",
                          isContinuation && "sr-only",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn("size-2 shrink-0 rounded-full", isEditing && "hidden")}
                          style={{
                            backgroundColor: getWaveformSpeakerColor(
                              getSegmentSpeakerKey(segment),
                              speakerColorByKey,
                            ),
                          }}
                        />
                        {isEditing ? (
                          // On phones the editor spans the timestamp gutter too.
                          <div className="-ml-16 w-[calc(100%+4rem)] sm:ml-0 sm:w-full">
                            {renderSpeakerEditor({
                              hasError,
                              isSaving,
                              previewClips,
                              showScope: true,
                            })}
                          </div>
                        ) : canEditSpeakers ? (
                          <button
                            aria-label={`Edit speaker ${speakerLabel}`}
                            className="group inline-flex min-h-8 items-center gap-2 rounded-lg px-0 text-left text-sm font-semibold text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                            onClick={() =>
                              startEditing(segment.speaker, segment.id)
                            }
                            type="button"
                          >
                            <span>
                              {speakerLabel}
                            </span>
                            <Pencil className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                          </button>
                        ) : (
                          <p className="text-sm font-semibold text-foreground">
                            {speakerLabel}
                          </p>
                        )}
                      </div>
                      <div className="group/original relative inline-block max-w-full">
                        {canSeekTranscript ? (
                          <button
                            aria-describedby={
                              shouldShowRawTooltip
                                ? `${segment.id}-original-text`
                                : undefined
                            }
                            aria-label={`Play transcript from ${formatTimestamp(segment.startMs)}`}
                            className="block max-w-full rounded-md text-left text-[0.95rem] leading-7 text-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50"
                            onClick={(event) =>
                              seekToTranscriptWord(
                                event,
                                segment,
                                textTokens,
                                segmentEndMs,
                              )
                            }
                            type="button"
                          >
                            <TranscriptText
                              activeWordIndex={activeWordIndex}
                              isInteractive
                              tokens={textTokens}
                            />
                          </button>
                        ) : (
                          <p
                            aria-describedby={
                              shouldShowRawTooltip
                                ? `${segment.id}-original-text`
                                : undefined
                            }
                            className="text-[0.95rem] leading-7 text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                            tabIndex={shouldShowRawTooltip ? 0 : undefined}
                          >
                            <TranscriptText
                              activeWordIndex={null}
                              isInteractive={false}
                              tokens={textTokens}
                            />
                          </p>
                        )}
                        {shouldShowRawTooltip ? (
                          <div
                            className="pointer-events-none absolute left-0 top-full z-30 mt-2 w-[min(32rem,calc(100vw-6rem))] translate-y-1 rounded-md border bg-background p-3 text-sm text-foreground opacity-0 shadow-lg ring-1 ring-border transition group-hover/original:translate-y-0 group-hover/original:opacity-100 group-focus-within/original:translate-y-0 group-focus-within/original:opacity-100 sm:w-[min(32rem,calc(100vw-3rem))]"
                            id={`${segment.id}-original-text`}
                            role="tooltip"
                          >
                            <p className="leading-6">{segment.text}</p>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </li>
                  {inlineAssetIndexes
                    ? renderInlineVisualAssets(
                        inlineAssetIndexes,
                        `${segment.id}-images`,
                      )
                    : null}
                  </Fragment>
                );
              })}
            </ol>
          </>
        )}
      </section>

      {isGalleryOverviewOpen ? (
        <MeetingVisualGalleryOverview
          onClose={() => setIsGalleryOverviewOpen(false)}
          onOpenAsset={openAssetFromGalleryOverview}
          visualAssets={visualAssets}
        />
      ) : null}

      {lightboxAssetIndex !== null && visualAssets[lightboxAssetIndex] ? (
        <MeetingVisualLightbox
          assetIndex={lightboxAssetIndex}
          onClose={closeVisualLightbox}
          entry={imageEntry}
          visitId={visitId}
          onNavigate={(index) => {
            if (index !== lightboxAssetIndex) openImage(index, "navigation");
          }}
          onShowInTranscript={showAssetInTranscript}
          visualAssets={visualAssets}
        />
      ) : null}

      {activeAudioUrl ? (
        <TranscriptAudioPlayer
          activeSegmentId={activeSegmentId}
          allowAudioWaveform={playbackParts.length === 1}
          audioRef={audioRef}
          audioUrl={activeAudioUrl}
          currentTime={currentTime}
          duration={playbackDuration}
          hasPlaybackError={hasPlaybackError}
          isPlaying={isPlaying}
          playbackRate={playbackRate}
          segments={displaySegments}
          speakerColorByKey={speakerColorByKey}
          onAudioTimeUpdate={handleAudioTimeUpdate}
          onDurationChange={(audioDuration) => {
            if (playbackParts.length === 1) {
              setDuration(audioDuration);
            }
          }}
          onEnded={handleAudioEnded}
          onPlaybackRateChange={changePlaybackRate}
          onPlaybackError={(audio) => {
            const pending = pendingPlaybackRef.current;
            captureAudioError(audio, pending?.shouldPlay ? pending.continuation ? "continuation" : "play" : "preload");
            setFailedPlaybackAudioUrl(activeAudioUrl);
            setIsPlaying(false);
          }}
          onPlaybackReady={handlePlaybackReady}
          onSeek={seekPlayback}
          onSkipBy={skipPlayback}
          onTogglePlayback={togglePlayback}
          setIsPlaying={setIsPlaying}
        />
      ) : null}
    </>
  );
}

function TranscriptControlSelect({
  ariaLabel,
  onChange,
  options,
  value,
}: {
  ariaLabel: string;
  onChange: (value: string) => void;
  options: readonly TranscriptSelectOption[];
  value: string;
}) {
  return (
    <Select
      items={options}
      onValueChange={(nextValue) => {
        if (nextValue) {
          onChange(nextValue);
        }
      }}
      value={value}
    >
      <SelectTrigger aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function getTranscriptDisplaySegments(segments: TranscriptSegment[]) {
  const displaySegments: Array<TranscriptSegment & { sourceIds: string[] }> = [];
  const seenSegmentKeys = new Map<string, number>();

  for (const segment of segments) {
    const keys = getTranscriptDisplayKeys(segment);
    const existingIndex = keys
      .map((key) => seenSegmentKeys.get(key))
      .find((index) => index !== undefined);

    if (existingIndex === undefined) {
      for (const key of keys) {
        seenSegmentKeys.set(key, displaySegments.length);
      }

      displaySegments.push({ ...segment, sourceIds: [segment.id] });
      continue;
    }

    const existing = displaySegments[existingIndex];
    if (!existing.sourceIds.includes(segment.id)) existing.sourceIds.push(segment.id);

    for (const key of keys) {
      seenSegmentKeys.set(key, existingIndex);
    }

    if (
      !existing.polishedText?.trim() &&
      !existing.translatedText?.trim() &&
      !segment.polishedText?.trim() &&
      !segment.translatedText?.trim()
    ) {
      continue;
    }

    displaySegments[existingIndex] = {
      ...existing,
      polishedText: existing.polishedText?.trim()
        ? existing.polishedText
        : segment.polishedText,
      translatedText: existing.translatedText?.trim()
        ? existing.translatedText
        : segment.translatedText,
    };
  }

  return displaySegments;
}

function getTranscriptDisplayKeys(segment: TranscriptSegment) {
  const baseParts = [
    getSegmentSpeakerKey(segment),
    formatTimestamp(segment.startMs),
    getDisplayedEmotionKey(segment.emotionLabel),
  ];
  const keys = [
    [...baseParts, normalizeTranscriptDisplayText(segment.text)].join("\u0000"),
  ];
  const polishedText = segment.polishedText?.trim();

  if (polishedText) {
    keys.push(
      [...baseParts, normalizeTranscriptDisplayText(polishedText)].join(
        "\u0000",
      ),
    );
  }

  const translatedText = segment.translatedText?.trim();

  if (translatedText) {
    keys.push(
      [...baseParts, normalizeTranscriptDisplayText(translatedText)].join(
        "\u0000",
      ),
    );
  }

  return keys;
}

function getDisplayedEmotionKey(label: TranscriptSegment["emotionLabel"]) {
  if (!label || label === "neutral") {
    return "";
  }

  return label;
}

function normalizeTranscriptDisplayText(text: string) {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function TranscriptText({
  activeWordIndex,
  isInteractive,
  tokens,
}: {
  activeWordIndex: number | null;
  isInteractive: boolean;
  tokens: TranscriptTextToken[];
}) {
  return (
    <>
      {tokens.map((token, index) =>
        token.isWordLike ? (
          <span
            className={cn(
              "rounded-[3px] transition-colors",
              token.wordIndex === activeWordIndex
                ? "bg-primary text-primary-foreground"
                : isInteractive
                ? "hover:bg-primary/15"
                : undefined,
            )}
            data-transcript-word-index={token.wordIndex}
            key={`${index}:${token.text}`}
          >
            {token.text}
          </span>
        ) : (
          <span key={`${index}:${token.text}`}>{token.text}</span>
        ),
      )}
    </>
  );
}

/**
 * Speech recognition sometimes starts a line with the comma that closed the
 * previous one. Drop it for reading; the stored text is untouched.
 */
function trimLeadingPunctuation(text: string) {
  const trimmed = text.replace(/^[\s,，、。.;；:：]+/, "");

  return trimmed.length > 0 ? trimmed : text;
}
