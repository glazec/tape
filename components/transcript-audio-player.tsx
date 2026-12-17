import {
  type ChangeEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Pause, Play, RotateCcw, RotateCw } from "kubai-icons-react/line";
import { Button } from "@/components/ui/button";
import { normalizeAudioPeaks, resampleAudioPeaks } from "@/lib/audio-waveform";
import { captureClientAction } from "@/lib/telemetry/client";
import { cn } from "@/lib/utils";
import {
  type TranscriptSegment,
  getSegmentTimelineDuration,
  clamp,
  countTranscriptWords,
} from "@/components/transcript-timing";
import {
  getWaveformSpeakerColor,
  formatEmotionName,
  getSegmentSpeakerKey,
  formatEmotionLabel,
} from "@/components/transcript-speakers";

const WAVEFORM_DESKTOP_BAR_COUNT = 120;
const WAVEFORM_MOBILE_BAR_COUNT = 56;
const WAVEFORM_MOBILE_QUERY = "(max-width: 640px)";
const WAVEFORM_AUDIO_DECODE_MAX_SECONDS = 45 * 60;
const WPM_GRAPH_MAX = 260;
const WPM_GRAPH_WINDOW_SECONDS = 30;
const WPM_GRAPH_MAX_WINDOW_SECONDS = 90;
const WPM_GRAPH_MIN_SAMPLE_SECONDS = 8;
const TRANSCRIPT_WAVEFORM_REFERENCE_WPM = 180;
const TRANSCRIPT_WAVEFORM_SMOOTHING_RADIUS = 2;

type WaveformSection = {
  speakerKey: string;
  emotionLabel: TranscriptSegment["emotionLabel"];
  id: string;
  label: string;
  left: number;
  speaker: string | null;
  speakerLabel: string;
  width: number;
};

type WpmSample = {
  endSecond: number;
  startSecond: number;
  wordCount: number;
};

export function TranscriptAudioPlayer({
  activeSegmentId,
  allowAudioWaveform,
  audioRef,
  audioUrl,
  currentTime,
  duration,
  hasPlaybackError,
  isPlaying,
  playbackRate,
  segments,
  speakerColorByKey,
  onAudioTimeUpdate,
  onDurationChange,
  onEnded,
  onPlaybackRateChange,
  onPlaybackError,
  onPlaybackReady,
  onSeek,
  onSkipBy,
  onTogglePlayback,
  setIsPlaying,
}: {
  activeSegmentId: string | null;
  allowAudioWaveform: boolean;
  audioRef: RefObject<HTMLAudioElement | null>;
  audioUrl: string;
  currentTime: number;
  duration: number;
  hasPlaybackError: boolean;
  isPlaying: boolean;
  playbackRate: number;
  segments: TranscriptSegment[];
  speakerColorByKey: ReadonlyMap<string, string>;
  onAudioTimeUpdate: (audio: HTMLAudioElement) => void;
  onDurationChange: (duration: number) => void;
  onEnded: () => void;
  onPlaybackRateChange: (playbackRate: number) => void;
  onPlaybackError: (audio: HTMLAudioElement) => void;
  onPlaybackReady: (audio: HTMLAudioElement) => void;
  onSeek: (timeSecond: number) => void;
  onSkipBy: (seconds: number) => void;
  onTogglePlayback: () => void;
  setIsPlaying: (value: boolean) => void;
}) {
  const [audioWaveform, setAudioWaveform] = useState<{
    audioUrl: string;
    peaks: number[];
  } | null>(null);
  const [failedWaveformAudioUrl, setFailedWaveformAudioUrl] = useState<
    string | null
  >(null);
  const [hoveredWpmSnapshot, setHoveredWpmSnapshot] = useState<{
    leftPercent: number;
    timeSecond: number;
    wpmLabel: string;
  } | null>(null);
  const waveformBarCount = useWaveformBarCount();
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const segmentDuration = useMemo(() => getSegmentTimelineDuration(segments), [
    segments,
  ]);
  const timelineDuration = safeDuration || segmentDuration;
  const progressValue = safeDuration ? currentTime : 0;
  const serverWaveformUrl =
    allowAudioWaveform && /^\/api\/meetings\/[^/]+\/audio(?:\?|$)/.test(audioUrl)
      ? `${audioUrl}${audioUrl.includes("?") ? "&" : "?"}waveform=1`
      : null;
  const audioWaveformPeaks =
    allowAudioWaveform &&
    (serverWaveformUrl || shouldDecodeAudioWaveform({
      duration: safeDuration,
      timelineDuration,
    })) &&
    audioWaveform?.audioUrl === audioUrl
      ? audioWaveform.peaks
      : null;
  const hasAudioWaveform = Boolean(audioWaveformPeaks?.length);
  const waveformValues = useMemo(() => {
    if (audioWaveformPeaks?.length) {
      return normalizeAudioPeaks(resampleAudioPeaks(audioWaveformPeaks, waveformBarCount));
    }

    return buildFallbackWaveform(segments, waveformBarCount);
  }, [audioWaveformPeaks, segments, waveformBarCount]);
  const sectionMarkers = useMemo(
    () => buildWaveformSections(segments, timelineDuration),
    [segments, timelineDuration],
  );
  const wpmSamples = useMemo(
    () => buildWaveformWpmSamples(segments, timelineDuration),
    [segments, timelineDuration],
  );
  const wpmLinePoints = useMemo(
    () =>
      buildWaveformWpmLinePoints(
        wpmSamples,
        timelineDuration,
        waveformBarCount,
      ),
    [timelineDuration, waveformBarCount, wpmSamples],
  );
  const activeWaveformWpm = useMemo(
    () => calculateSmoothedWpmAtSecond(wpmSamples, currentTime, timelineDuration),
    [currentTime, timelineDuration, wpmSamples],
  );
  const activeWaveformSection =
    sectionMarkers.find((section) => section.id === activeSegmentId) ?? null;
  const activeWpmLabel =
    activeWaveformWpm > 0 ? formatWpmLabel(activeWaveformWpm) : null;
  const wpmTooltipLabel = hoveredWpmSnapshot?.wpmLabel ?? activeWpmLabel;
  const activeWaveformLabel = activeWaveformSection
    ? activeWpmLabel
      ? `${activeWaveformSection.label}, ${activeWpmLabel}`
      : activeWaveformSection.label
    : null;
  const wpmTooltipPositionStyle = {
    left: hoveredWpmSnapshot
      ? `${hoveredWpmSnapshot.leftPercent}%`
      : "0.25rem",
    opacity: hoveredWpmSnapshot ? 1 : undefined,
    transform: hoveredWpmSnapshot
      ? getWaveformHoverTooltipTransform(hoveredWpmSnapshot.leftPercent)
      : undefined,
  };
  const progressPercent = timelineDuration
    ? clamp((currentTime / timelineDuration) * 100, 0, 100)
    : 0;
  const shouldLoadAudioWaveform =
    Boolean(
      serverWaveformUrl ||
      shouldDecodeAudioWaveform({
        duration: safeDuration,
        timelineDuration,
      }),
    ) && allowAudioWaveform;
  const waveformAccessibleName = shouldLoadAudioWaveform && failedWaveformAudioUrl !== audioUrl
    ? "Audio waveform"
    : "Transcript activity waveform";
  const isResolvingAudioWaveform =
    shouldLoadAudioWaveform &&
    !hasAudioWaveform &&
    failedWaveformAudioUrl !== audioUrl;

  useEffect(() => {
    if (!shouldLoadAudioWaveform) {
      return;
    }

    let isCancelled = false;
    const controller = new AbortController();
    const idleWindow = window as typeof window & {
      cancelIdleCallback?: (handle: number) => void;
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number;
    };
    let idleHandle: number | null = null;
    let timeoutHandle: number | null = null;

    async function loadWaveform(canRetry = Boolean(serverWaveformUrl)) {
      let retryable = true;
      try {
        const response = await fetch(serverWaveformUrl ?? getWaveformAudioUrl(audioUrl), {
          credentials: "include",
          signal: controller.signal,
        });

        retryable = response.status === 503;
        if (serverWaveformUrl && response.status === 422) {
          if (!isCancelled) setFailedWaveformAudioUrl(audioUrl);
          return;
        }
        if (!response.ok) {
          throw new Error("Audio waveform request failed");
        }

        if (serverWaveformUrl) {
          const data = (await response.json()) as { peaks?: unknown };
          if (
            !Array.isArray(data.peaks) ||
            !data.peaks.length ||
            data.peaks.some(
              (peak) =>
                typeof peak !== "number" ||
                !Number.isFinite(peak) ||
                peak < 0 ||
                peak > 1,
            )
          ) {
            throw new Error("Audio waveform response is invalid");
          }
          if (!isCancelled) {
            setFailedWaveformAudioUrl(null);
            setAudioWaveform({ audioUrl, peaks: data.peaks });
          }
          return;
        }
        const arrayBuffer = await response.arrayBuffer();
        const AudioContextConstructor =
          window.AudioContext ??
          (window as typeof window & {
            webkitAudioContext?: typeof AudioContext;
          }).webkitAudioContext;

        if (!AudioContextConstructor) {
          throw new Error("AudioContext is unavailable");
        }

        const audioContext = new AudioContextConstructor();

        try {
          const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
          const peaks = buildAudioPeaks(audioBuffer, 1200);

          if (!isCancelled) {
            setFailedWaveformAudioUrl(null);
            setAudioWaveform({ audioUrl, peaks });
          }
        } finally {
          void audioContext.close();
        }
      } catch {
        if (isCancelled) return;
        if (canRetry && retryable) {
          timeoutHandle = window.setTimeout(() => void loadWaveform(false), 500);
          return;
        }
        setFailedWaveformAudioUrl(audioUrl);
        captureClientAction("recording_waveform_failed");
      }
    }

    if (idleWindow.requestIdleCallback) {
      idleHandle = idleWindow.requestIdleCallback(
        () => {
          void loadWaveform();
        },
        { timeout: 2000 },
      );
    } else {
      timeoutHandle = window.setTimeout(() => {
        void loadWaveform();
      }, 1000);
    }

    return () => {
      isCancelled = true;
      controller.abort();

      if (idleHandle !== null && idleWindow.cancelIdleCallback) {
        idleWindow.cancelIdleCallback(idleHandle);
      }

      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
      }
    };
  }, [audioUrl, serverWaveformUrl, shouldLoadAudioWaveform]);

  function seek(event: ChangeEvent<HTMLInputElement>) {
    const nextTime = Number(event.currentTarget.value);

    onSeek(nextTime);
  }

  function seekFromWaveform(event: MouseEvent<HTMLButtonElement>) {
    if (!timelineDuration || event.detail === 0) {
      return;
    }

    const bounds = event.currentTarget.getBoundingClientRect();
    const position = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
    const nextTime = position * timelineDuration;

    onSeek(nextTime);
  }

  function updateWpmHover(event: PointerEvent<HTMLSpanElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();

    setHoveredWpmSnapshot(
      getWaveformHoverSnapshot({
        boundsLeft: bounds.left,
        boundsWidth: bounds.width,
        clientX: event.clientX,
        samples: wpmSamples,
        timelineDuration,
      }),
    );
  }

  function changePlaybackRate(event: ChangeEvent<HTMLSelectElement>) {
    const nextRate = Number(event.currentTarget.value);

    onPlaybackRateChange(nextRate);
  }

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur" data-persistent-player>
      <audio
        onLoadedMetadata={(event) => onPlaybackReady(event.currentTarget)}
        onCanPlay={(event) => onPlaybackReady(event.currentTarget)}
        onDurationChange={(event) =>
          onDurationChange(event.currentTarget.duration || 0)
        }
        onEnded={onEnded}
        onPause={() => setIsPlaying(false)}
        onError={(event) => onPlaybackError(event.currentTarget)}
        onPlay={(event) => {
          event.currentTarget.playbackRate = playbackRate;
          void onPlaybackReady(event.currentTarget);
          setIsPlaying(true);
        }}
        onTimeUpdate={(event) => onAudioTimeUpdate(event.currentTarget)}
        preload="metadata"
        ref={audioRef}
        src={
          audioUrl.startsWith("/api/meetings/")
            ? getWaveformAudioUrl(audioUrl)
            : audioUrl
        }
      />
      <div className="mx-auto flex max-w-4xl flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:gap-4 sm:px-6">
        <div className="order-2 flex shrink-0 items-center justify-center gap-1 sm:order-none">
          <Button
            className="min-w-9 rounded-full px-2"
            aria-label="Skip back 5 seconds"
            onClick={() => onSkipBy(-5)}
            title="Back 5 seconds"
            size="sm"
            type="button"
            variant="ghost"
          >
            <RotateCcw className="size-4" />
          </Button>
          <Button
            aria-label={hasPlaybackError ? "Retry audio" : isPlaying ? "Pause audio" : "Play audio"}
            className="size-9 rounded-full bg-foreground text-background hover:bg-foreground/85"
            onClick={onTogglePlayback}
            size="icon"
            type="button"
          >
            {isPlaying ? <Pause /> : <Play />}
          </Button>
          <Button
            className="min-w-9 rounded-full px-2"
            aria-label="Skip forward 5 seconds"
            onClick={() => onSkipBy(5)}
            title="Forward 5 seconds"
            size="sm"
            type="button"
            variant="ghost"
          >
            <RotateCw className="size-4" />
          </Button>
        </div>
        <div className="order-1 min-w-0 flex-1 sm:order-none">
        <button
          aria-busy={false}
          title={hasAudioWaveform ? "Audio volume" : isResolvingAudioWaveform ? "Loading audio levels" : "Transcript activity, not audio volume"}
          aria-label={
            activeWaveformLabel
              ? `${waveformAccessibleName}, ${activeWaveformLabel}`
              : waveformAccessibleName
          }
          className="group/wave relative h-12 w-full overflow-hidden rounded-md px-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 sm:px-1"
          onClick={seekFromWaveform}
          type="button"
        >
          <span
            aria-hidden="true"
            className="absolute inset-x-2 top-0 z-40 h-6 sm:inset-x-1"
          >
            <span className="pointer-events-none absolute inset-x-0 top-1 h-1 rounded-full bg-muted" />
            {sectionMarkers.map((section) => {
              const tooltipAlignClass = getWaveformTooltipAlignClass(
                section.left,
                section.width,
              );

              return (
                <span
                  className="group/rail absolute inset-y-0"
                  key={`${section.id}-speaker`}
                  style={{
                    left: `${section.left}%`,
                    width: `${section.width}%`,
                  }}
                  title={section.speakerLabel}
                >
                  <span
                    className="absolute inset-x-0 top-1 h-1 rounded-full"
                    style={{
                      backgroundColor: getWaveformSpeakerColor(
                        section.speakerKey,
                        speakerColorByKey,
                      ),
                      opacity: section.id === activeSegmentId ? 0.96 : 0.78,
                    }}
                  />
                  <span
                    className={cn(
                      "pointer-events-none absolute top-6 z-50 whitespace-nowrap rounded-sm border bg-background px-1.5 py-1 text-[0.65rem] font-medium leading-none text-foreground opacity-0 shadow-sm ring-1 ring-border transition-opacity group-hover/rail:opacity-100",
                      tooltipAlignClass,
                    )}
                  >
                    Speaker: {section.speakerLabel}
                  </span>
                </span>
              );
            })}
          </span>
          <span
            aria-hidden="true"
            className="absolute inset-x-2 bottom-1 top-4 z-0 flex items-center gap-[2px] sm:inset-x-1 sm:gap-px"
          >
            {waveformValues.map((peak, index) => {
              const barPercent =
                ((index + 0.5) / waveformValues.length) * 100;
              const isPast = barPercent <= progressPercent;

              return (
                <span
                  className={cn(
                    "min-w-0 flex-1 rounded-[2px] transition-colors",
                    isResolvingAudioWaveform &&
                      "animate-pulse motion-reduce:animate-none",
                    isPast ? "bg-foreground/75" : "bg-muted-foreground/30",
                  )}
                  key={index}
                  style={{
                    height: `${Math.round(2 + peak * 27)}px`,
                  }}
                />
              );
            })}
          </span>
          {wpmLinePoints ? (
            <span
              aria-hidden="true"
              className="group/wpm absolute inset-x-2 bottom-1 top-4 z-10 sm:inset-x-1"
              onPointerLeave={() => setHoveredWpmSnapshot(null)}
              onPointerMove={updateWpmHover}
            >
              <svg
                className="h-full w-full"
                preserveAspectRatio="none"
                viewBox="0 0 100 100"
              >
                <polyline
                  fill="none"
                  points={wpmLinePoints}
                  pointerEvents="stroke"
                  stroke="transparent"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="16"
                  vectorEffect="non-scaling-stroke"
                />
                <polyline
                  fill="none"
                  points={wpmLinePoints}
                  stroke="var(--background)"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="3.5"
                  vectorEffect="non-scaling-stroke"
                />
                <polyline
                  fill="none"
                  points={wpmLinePoints}
                  stroke="var(--primary)"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity="0.4"
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              <span
                className="pointer-events-none absolute top-1 z-50 whitespace-nowrap rounded-sm border bg-background px-1.5 py-1 text-[0.65rem] font-medium leading-none text-foreground opacity-0 shadow-sm ring-1 ring-border transition-opacity group-hover/wpm:opacity-100"
                style={wpmTooltipPositionStyle}
              >
                WPM trend{wpmTooltipLabel ? `: ${wpmTooltipLabel}` : null}
              </span>
            </span>
          ) : null}
          {wpmLinePoints ? (
            <span className="sr-only">Words per minute trend</span>
          ) : null}
          <span
            aria-hidden="true"
            className="absolute bottom-1 top-1 z-30 w-0.5 rounded-full bg-foreground shadow-[0_0_0_1px_var(--background)]"
            style={{ left: `${progressPercent}%` }}
          />
          {activeWaveformSection ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-2 top-3 z-30 flex max-w-[calc(100%-1rem)] flex-wrap justify-end gap-1.5 text-[0.65rem] leading-none opacity-0 transition-opacity group-hover/wave:opacity-100 group-focus-visible/wave:opacity-100 sm:right-1"
            >
              <span className="rounded-sm border bg-background/95 px-1.5 py-1 font-medium text-foreground shadow-sm ring-1 ring-border">
                Speaker: {activeWaveformSection.speakerLabel}
              </span>
              <span className="rounded-sm border bg-background/95 px-1.5 py-1 font-medium text-foreground shadow-sm ring-1 ring-border">
                Emotion: {formatEmotionName(activeWaveformSection.emotionLabel)}
              </span>
              {activeWpmLabel ? (
                <span className="rounded-sm border bg-background/95 px-1.5 py-1 font-medium text-foreground shadow-sm ring-1 ring-border">
                  WPM: {activeWpmLabel}
                </span>
              ) : null}
            </span>
          ) : null}
          <span aria-live="polite" className="sr-only">
            {activeWaveformLabel
              ? `Current section: ${activeWaveformLabel}`
              : hasAudioWaveform
                ? "Audio waveform ready"
                : "Transcript activity waveform"}
          </span>
        </button>
        <input
          aria-label="Audio progress"
          className="mt-0.5 block h-1 w-full cursor-pointer accent-[var(--foreground)] opacity-50 transition-opacity hover:opacity-100 focus-visible:opacity-100"
          max={safeDuration || 0}
          min={0}
          onChange={seek}
          step="0.1"
          type="range"
          value={progressValue}
        />
        {hasPlaybackError ? (
          <p
            className="text-center text-xs font-medium text-destructive"
            role="alert"
          >
            Recording could not be played. Try playing it again.
          </p>
        ) : null}
        </div>
        <div className="order-3 flex shrink-0 items-center justify-between gap-3 sm:order-none sm:justify-end">
          <p className="text-xs tabular-nums text-muted-foreground">
            {formatPlayerTime(currentTime)}
            <span className="text-muted-foreground/60">
              {" / "}
              {formatPlayerTime(safeDuration)}
            </span>
          </p>
          <label className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <span className="sr-only">Playback speed</span>
            <select
              className="h-7 cursor-pointer appearance-none rounded-md bg-transparent px-2 text-xs font-medium tabular-nums text-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
              onChange={changePlaybackRate}
              value={playbackRate}
            >
              <option value={0.75}>0.75x</option>
              <option value={1}>1x</option>
              <option value={1.25}>1.25x</option>
              <option value={1.5}>1.5x</option>
              <option value={2}>2x</option>
            </select>
          </label>
        </div>
      </div>
    </div>
  );
}

function useWaveformBarCount() {
  const [barCount, setBarCount] = useState(WAVEFORM_DESKTOP_BAR_COUNT);

  useEffect(() => {
    const mediaQuery = window.matchMedia(WAVEFORM_MOBILE_QUERY);
    const updateBarCount = () => {
      setBarCount(
        mediaQuery.matches
          ? WAVEFORM_MOBILE_BAR_COUNT
          : WAVEFORM_DESKTOP_BAR_COUNT,
      );
    };

    updateBarCount();
    mediaQuery.addEventListener("change", updateBarCount);

    return () => {
      mediaQuery.removeEventListener("change", updateBarCount);
    };
  }, []);

  return barCount;
}

function formatPlayerTime(value: number) {
  if (!Number.isFinite(value) || value <= 0) {
    return "00:00";
  }

  const totalSeconds = Math.floor(value);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds
      .toString()
      .padStart(2, "0")}`;
  }

  return `${minutes.toString().padStart(2, "0")}:${seconds
    .toString()
    .padStart(2, "0")}`;
}

function getWaveformAudioUrl(audioUrl: string) {
  const separator = audioUrl.includes("?") ? "&" : "?";

  return `${audioUrl}${separator}proxy=1`;
}

export function shouldDecodeAudioWaveform(input: {
  duration: number;
  timelineDuration: number;
}) {
  const knownDuration = Math.max(
    Number.isFinite(input.duration) ? input.duration : 0,
    Number.isFinite(input.timelineDuration) ? input.timelineDuration : 0,
  );

  return (
    knownDuration <= 0 || knownDuration <= WAVEFORM_AUDIO_DECODE_MAX_SECONDS
  );
}

function buildAudioPeaks(audioBuffer: AudioBuffer, count: number) {
  const channelCount = Math.min(audioBuffer.numberOfChannels, 2);
  const samplesPerPeak = Math.max(1, Math.round((audioBuffer.sampleRate || 44100) * 0.1));
  const windowCount = Math.ceil(audioBuffer.length / samplesPerPeak);
  const peaks: number[] = [];

  for (let peakIndex = 0; peakIndex < windowCount; peakIndex += 1) {
    const start = peakIndex * samplesPerPeak;
    const end = Math.min(start + samplesPerPeak, audioBuffer.length);
    let sum = 0;
    let sampleCount = 0;

    for (let channelIndex = 0; channelIndex < channelCount; channelIndex += 1) {
      const samples = audioBuffer.getChannelData(channelIndex);

      for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
        sum += samples[sampleIndex] ** 2;
        sampleCount += 1;
      }
    }

    peaks.push(Math.sqrt(sum / Math.max(1, sampleCount)));
  }

  return resampleAudioPeaks(peaks, count);
}

function buildFallbackWaveform(segments: TranscriptSegment[], count: number) {
  if (segments.length === 0) {
    return Array.from({ length: count }, () => 0.18);
  }

  const totalMs = getSegmentTimelineDuration(segments) * 1000;

  if (!totalMs) {
    return Array.from({ length: count }, () => 0.18);
  }

  const bucketDurationMs = totalMs / count;
  const timedSegments = segments.map((segment) => ({
    ...segment,
    wordCount: countTranscriptWords(segment.text),
  }));
  const activity = Array.from({ length: count }, (_, index) => {
    const bucketStartMs = index * bucketDurationMs;
    const bucketEndMs = bucketStartMs + bucketDurationMs;
    let activeMs = 0;
    let wordCount = 0;

    for (const segment of timedSegments) {
      const segmentEndMs = segment.endMs ?? segment.startMs;

      if (
        segmentEndMs <= bucketStartMs ||
        segment.startMs >= bucketEndMs
      ) {
        continue;
      }

      const overlapMs = Math.max(
        0,
        Math.min(segmentEndMs, bucketEndMs) -
          Math.max(segment.startMs, bucketStartMs),
      );
      const segmentDurationMs = Math.max(
        1,
        segmentEndMs - segment.startMs,
      );

      activeMs += overlapMs;
      wordCount +=
        segment.wordCount * (overlapMs / segmentDurationMs);
    }

    const activityRatio = clamp(activeMs / bucketDurationMs, 0, 1);
    const wordsPerMinute = wordCount / (bucketDurationMs / 60_000);

    return (
      activityRatio * 0.55 +
      clamp(wordsPerMinute / TRANSCRIPT_WAVEFORM_REFERENCE_WPM, 0, 1) * 0.45
    );
  });

  const smoothedActivity = activity.map((_, index) => {
    let weightedActivity = 0;
    let totalWeight = 0;

    for (
      let offset = -TRANSCRIPT_WAVEFORM_SMOOTHING_RADIUS;
      offset <= TRANSCRIPT_WAVEFORM_SMOOTHING_RADIUS;
      offset += 1
    ) {
      const sampleIndex = clamp(index + offset, 0, activity.length - 1);
      const weight =
        TRANSCRIPT_WAVEFORM_SMOOTHING_RADIUS + 1 - Math.abs(offset);

      weightedActivity += activity[sampleIndex] * weight;
      totalWeight += weight;
    }

    return weightedActivity / totalWeight;
  });

  return normalizeTranscriptActivity(smoothedActivity);
}

function normalizeTranscriptActivity(activity: number[]) {
  const sortedActivity = [...activity].sort((left, right) => left - right);
  const lowerBound =
    sortedActivity[Math.round((sortedActivity.length - 1) * 0.05)] ?? 0;
  const upperBound =
    sortedActivity[Math.round((sortedActivity.length - 1) * 0.95)] ?? 1;
  const spread = upperBound - lowerBound;

  if (spread < 0.08) {
    return activity.map((value) => clamp(0.12 + value * 0.88, 0.08, 1));
  }

  return activity.map((value) =>
    clamp(0.12 + clamp((value - lowerBound) / spread, 0, 1) * 0.88, 0.08, 1),
  );
}

function buildWaveformSections(
  segments: TranscriptSegment[],
  timelineDuration: number,
): WaveformSection[] {
  if (!timelineDuration) {
    return [];
  }

  return segments
    .map((segment, index) => {
      const endMs = getWaveformSegmentEndMs(
        segment,
        index,
        segments,
        timelineDuration,
      );
      const left = clamp((segment.startMs / 1000 / timelineDuration) * 100, 0, 100);
      const width = clamp(
        ((endMs - segment.startMs) / 1000 / timelineDuration) * 100,
        0.4,
        100 - left,
      );
      const speakerLabel = segment.speaker ?? "Unknown speaker";

      return {
        emotionLabel: segment.emotionLabel,
        id: segment.id,
        label: formatWaveformSectionLabel(
          segment.speaker,
          segment.emotionLabel,
        ),
        left,
        speaker: segment.speaker,
        speakerLabel,
        speakerKey: getSegmentSpeakerKey(segment),
        width,
      };
    })
    .filter((section) => section.width > 0);
}

function buildWaveformWpmSamples(
  segments: TranscriptSegment[],
  timelineDuration: number,
): WpmSample[] {
  if (!timelineDuration) {
    return [];
  }

  return segments
    .map((segment, index) => {
      const endMs = getWaveformSegmentEndMs(
        segment,
        index,
        segments,
        timelineDuration,
      );
      const startSecond = segment.startMs / 1000;
      const endSecond = Math.max(startSecond, endMs / 1000);

      return {
        endSecond,
        startSecond,
        wordCount: countTranscriptWords(segment.text),
      };
    })
    .filter(
      (sample) =>
        sample.wordCount > 0 && sample.endSecond > sample.startSecond,
    );
}

function buildWaveformWpmLinePoints(
  samples: WpmSample[],
  timelineDuration: number,
  pointCount: number,
) {
  if (samples.length === 0 || !timelineDuration || pointCount < 2) {
    return "";
  }

  let hasPace = false;
  const points = Array.from({ length: pointCount }, (_, index) => {
    const x = (index / (pointCount - 1)) * 100;
    const currentSecond = (x / 100) * timelineDuration;
    const wpm = calculateSmoothedWpmAtSecond(
      samples,
      currentSecond,
      timelineDuration,
    );
    const normalizedWpm = clamp(wpm / WPM_GRAPH_MAX, 0, 1);
    const y = 92 - normalizedWpm * 76;

    if (wpm > 0) {
      hasPace = true;
    }

    return `${formatChartCoordinate(x)},${formatChartCoordinate(y)}`;
  }).join(" ");

  return hasPace ? points : "";
}

function getWaveformSegmentEndMs(
  segment: TranscriptSegment,
  index: number,
  segments: TranscriptSegment[],
  timelineDuration: number,
) {
  const nextSegment = segments[index + 1];

  return segment.endMs ?? nextSegment?.startMs ?? timelineDuration * 1000;
}

function calculateSmoothedWpmAtSecond(
  samples: WpmSample[],
  currentSecond: number,
  timelineDuration: number,
) {
  if (samples.length === 0 || !timelineDuration) {
    return 0;
  }

  const windowSeconds = getWpmSmoothingWindowSeconds(timelineDuration);
  const windowStart = clamp(currentSecond - windowSeconds / 2, 0, timelineDuration);
  const windowEnd = clamp(currentSecond + windowSeconds / 2, 0, timelineDuration);
  let spokenSeconds = 0;
  let wordCount = 0;

  for (const sample of samples) {
    const overlapStart = Math.max(sample.startSecond, windowStart);
    const overlapEnd = Math.min(sample.endSecond, windowEnd);
    const overlapSeconds = Math.max(0, overlapEnd - overlapStart);

    if (!overlapSeconds) {
      continue;
    }

    const sampleSeconds = sample.endSecond - sample.startSecond;

    spokenSeconds += overlapSeconds;
    wordCount += sample.wordCount * (overlapSeconds / sampleSeconds);
  }

  if (spokenSeconds < WPM_GRAPH_MIN_SAMPLE_SECONDS) {
    return 0;
  }

  return Math.round(wordCount / (spokenSeconds / 60));
}

export function getWaveformHoverSnapshot({
  boundsLeft,
  boundsWidth,
  clientX,
  samples,
  timelineDuration,
}: {
  boundsLeft: number;
  boundsWidth: number;
  clientX: number;
  samples: WpmSample[];
  timelineDuration: number;
}) {
  if (!boundsWidth || !timelineDuration) {
    return null;
  }

  const leftPercent = clamp(((clientX - boundsLeft) / boundsWidth) * 100, 0, 100);
  const timeSecond = (leftPercent / 100) * timelineDuration;
  const wpm = calculateSmoothedWpmAtSecond(
    samples,
    timeSecond,
    timelineDuration,
  );

  if (!wpm) {
    return null;
  }

  return {
    leftPercent,
    timeSecond,
    wpmLabel: formatWpmLabel(wpm),
  };
}

function getWpmSmoothingWindowSeconds(timelineDuration: number) {
  return Math.min(
    WPM_GRAPH_MAX_WINDOW_SECONDS,
    Math.max(WPM_GRAPH_WINDOW_SECONDS, timelineDuration / 20),
  );
}

function formatWaveformSectionLabel(
  speaker: string | null,
  emotionLabel?: TranscriptSegment["emotionLabel"],
) {
  const speakerLabel = speaker ?? "Unknown speaker";

  if (emotionLabel && emotionLabel !== "neutral") {
    return `${speakerLabel} · ${formatEmotionLabel(emotionLabel)}`;
  }

  return speakerLabel;
}

function getWaveformTooltipAlignClass(left: number, width: number) {
  const midpoint = left + width / 2;

  if (midpoint < 12) {
    return "left-0";
  }

  if (midpoint > 88) {
    return "right-0";
  }

  return "left-1/2 -translate-x-1/2";
}

function getWaveformHoverTooltipTransform(leftPercent: number) {
  if (leftPercent < 12) {
    return "translateX(0)";
  }

  if (leftPercent > 88) {
    return "translateX(-100%)";
  }

  return "translateX(-50%)";
}

function formatWpmLabel(wpm: number) {
  return `${wpm} wpm`;
}

function formatChartCoordinate(value: number) {
  return Number(value.toFixed(2)).toString();
}
