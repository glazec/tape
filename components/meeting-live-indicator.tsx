import { cn } from "@/lib/utils";
import type { MeetingRecordStatus } from "@/lib/meeting-display-status";

export type MeetingLiveRecorder = {
  userId: string;
  name: string | null;
  email?: string | null;
};

export type MeetingLiveRecordingSource =
  | "bot"
  | "local"
  | "bot_and_local"
  | null;

export type MeetingLiveState =
  | {
      kind: "recording";
      source: MeetingLiveRecordingSource;
      localRecorders: MeetingLiveRecorder[];
    }
  | { kind: "waiting_room" }
  | { kind: "in_call_not_recording" }
  | { kind: "joining" };

type LivePartInput = {
  activeLocalRecorders?: MeetingLiveRecorder[];
  botState?: string | null;
  hasRecallBot?: boolean;
  status: MeetingRecordStatus;
};

function isNonRecordingBotState(botState?: string | null) {
  return (
    botState === "waiting_room" ||
    botState === "joining" ||
    botState === "in_call"
  );
}

export function getMeetingLiveState(
  parts: LivePartInput[],
): MeetingLiveState | null {
  const localRecorders = [
    ...new Map(
      parts
        .flatMap((part) => part.activeLocalRecorders ?? [])
        .map((recorder) => [recorder.userId, recorder]),
    ).values(),
  ];

  // A retained bot ID alone cannot establish simultaneous cloud capture.
  const hasBotRecording = parts.some(
    (part) =>
      part.status === "recording" &&
      !isNonRecordingBotState(part.botState) &&
      part.hasRecallBot === true &&
      (part.botState === "recording" || !part.activeLocalRecorders?.length),
  );
  const hasExplicitLocalRecording =
    localRecorders.length > 0 ||
    parts.some(
      (part) =>
        part.status === "recording" &&
        !isNonRecordingBotState(part.botState) &&
        part.hasRecallBot === false,
    );
  const hasUnattributedRecording = parts.some(
    (part) =>
      part.status === "recording" &&
      !isNonRecordingBotState(part.botState) &&
      part.hasRecallBot === undefined &&
      (part.activeLocalRecorders?.length ?? 0) === 0,
  );

  if (hasBotRecording || hasExplicitLocalRecording || hasUnattributedRecording) {
    const source: MeetingLiveRecordingSource =
      hasBotRecording && hasExplicitLocalRecording
        ? "bot_and_local"
        : hasBotRecording
          ? "bot"
          : hasExplicitLocalRecording
            ? "local"
            : null;

    return {
      kind: "recording",
      source,
      localRecorders,
    };
  }

  if (
    parts.some(
      (part) =>
        part.botState === "waiting_room" &&
        (part.status === "scheduled" || part.status === "recording"),
    )
  ) {
    return { kind: "waiting_room" };
  }

  if (
    parts.some(
      (part) =>
        part.botState === "in_call" &&
        (part.status === "scheduled" || part.status === "recording"),
    )
  ) {
    return { kind: "in_call_not_recording" };
  }

  if (
    parts.some(
      (part) =>
        part.botState === "joining" &&
        (part.status === "scheduled" || part.status === "recording"),
    )
  ) {
    return { kind: "joining" };
  }

  return null;
}

const WAVE_BARS = [
  { heightClassName: "h-2", delay: "0ms" },
  { heightClassName: "h-3.5", delay: "160ms" },
  { heightClassName: "h-2.5", delay: "320ms" },
  { heightClassName: "h-3.5", delay: "120ms" },
  { heightClassName: "h-2", delay: "260ms" },
] as const;

const RECORDING_PILL_CLASS =
  "border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/70 dark:text-rose-200";
const WAITING_PILL_CLASS =
  "border-amber-200 bg-amber-50/90 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/70 dark:text-amber-200";

function formatRecorderDisplayName(
  recorder: MeetingLiveRecorder,
  currentUserId?: string,
) {
  if (currentUserId && recorder.userId === currentUserId) {
    return "You";
  }

  const trimmedName = recorder.name?.trim();
  if (trimmedName) {
    return trimmedName.split(/\s+/)[0] || trimmedName;
  }

  const emailLocalPart = recorder.email?.trim().split("@")[0];
  if (emailLocalPart) {
    return emailLocalPart;
  }

  return null;
}

function formatLocalRecordersSummary(
  recorders: MeetingLiveRecorder[],
  currentUserId?: string,
) {
  const ordered = currentUserId
    ? [...recorders].sort((left, right) => {
        if (left.userId === currentUserId && right.userId !== currentUserId) {
          return -1;
        }
        if (right.userId === currentUserId && left.userId !== currentUserId) {
          return 1;
        }
        return 0;
      })
    : recorders;

  const labels = ordered
    .map((recorder) => formatRecorderDisplayName(recorder, currentUserId))
    .filter((label): label is string => Boolean(label));

  if (labels.length === 0) {
    return recorders.length > 1 ? `${recorders.length} recorders` : null;
  }

  if (labels.length < recorders.length) {
    return `${labels[0]} +${recorders.length - 1}`;
  }

  if (labels.length === 1) {
    return labels[0];
  }

  if (labels.length === 2) {
    return `${labels[0]}, ${labels[1]}`;
  }

  return `${labels[0]} +${labels.length - 1}`;
}

function getIndicatorPresentation(
  state: MeetingLiveState,
  currentUserId?: string,
) {
  if (state.kind === "recording") {
    const recorderSummary = formatLocalRecordersSummary(
      state.localRecorders,
      currentUserId,
    );

    if (state.source === "bot") {
      return {
        label: "Bot recording",
        detail: null,
        detailAlwaysVisible: false,
        title: "The meeting bot is recording this call in the cloud.",
        pillClassName: RECORDING_PILL_CLASS,
        detailClassName: "text-rose-700/80 dark:text-rose-300/80",
      };
    }

    if (state.source === "bot_and_local") {
      return {
        label: "Bot & local recording",
        detail: recorderSummary,
        detailAlwaysVisible: true,
        title: recorderSummary
          ? `The meeting bot and local recording (${recorderSummary}) are active.`
          : "The meeting bot and a local recorder are both active.",
        pillClassName: RECORDING_PILL_CLASS,
        detailClassName: "text-rose-700/80 dark:text-rose-300/80",
      };
    }

    if (state.source === "local") {
      return {
        label: "Recording locally",
        detail: recorderSummary,
        detailAlwaysVisible: true,
        title: recorderSummary
          ? recorderSummary === "You"
            ? "You are recording this meeting locally."
            : `${recorderSummary} recording this meeting locally.`
          : "This meeting is being recorded locally.",
        pillClassName: RECORDING_PILL_CLASS,
        detailClassName: "text-rose-700/80 dark:text-rose-300/80",
      };
    }

    return {
      label: "Recording",
      detail: null,
      detailAlwaysVisible: false,
      title: "This meeting is currently being recorded.",
      pillClassName: RECORDING_PILL_CLASS,
      detailClassName: "text-rose-700/80 dark:text-rose-300/80",
    };
  }

  if (state.kind === "waiting_room") {
    return {
      label: "Bot in waiting room",
      detail: "Admit bot",
      detailAlwaysVisible: false,
      title: "The meeting bot is in the waiting room. Admit it to start recording.",
      pillClassName: WAITING_PILL_CLASS,
      detailClassName: "text-amber-700/80 dark:text-amber-300/80",
    };
  }

  if (state.kind === "in_call_not_recording") {
    return {
      label: "Bot waiting to record",
      detail: "Allow recording",
      detailAlwaysVisible: false,
      title: "The meeting bot is in the call. The host may need to allow recording.",
      pillClassName: WAITING_PILL_CLASS,
      detailClassName: "text-amber-700/80 dark:text-amber-300/80",
    };
  }

  return {
    label: "Bot joining call",
    detail: null,
    detailAlwaysVisible: false,
    title: "The meeting bot is joining the call.",
    pillClassName: WAITING_PILL_CLASS,
    detailClassName: "text-amber-700/80 dark:text-amber-300/80",
  };
}

export function MeetingLiveIndicator({
  state,
  currentUserId,
  className,
}: {
  state: MeetingLiveState;
  currentUserId?: string;
  className?: string;
}) {
  const presentation = getIndicatorPresentation(state, currentUserId);

  return (
    <div
      aria-live="polite"
      className={cn(
        "inline-flex h-10 max-w-full min-w-0 items-center gap-2 rounded-full border px-3.5 text-sm font-medium whitespace-nowrap sm:h-9",
        presentation.pillClassName,
        className,
      )}
      data-live-meeting-state={state.kind}
      data-live-recording-source={
        state.kind === "recording" ? (state.source ?? "unknown") : undefined
      }
      role="status"
      title={presentation.title}
    >
      {state.kind === "recording" ? (
        <span
          aria-hidden="true"
          className="inline-flex h-3.5 shrink-0 items-center gap-[2.5px]"
        >
          {WAVE_BARS.map((bar, index) => (
            <span
              className={cn(
                "w-[2.5px] rounded-full bg-rose-500 dark:bg-rose-400 tape-wave-bar",
                bar.heightClassName,
              )}
              key={index}
              style={{ animationDelay: bar.delay }}
            />
          ))}
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full bg-amber-500 tape-working-dot"
        />
      )}
      <span className="shrink-0">{presentation.label}</span>
      {presentation.detail ? (
        <span
          className={cn(
            "min-w-0 truncate text-xs font-normal",
            presentation.detailAlwaysVisible ? "inline" : "hidden sm:inline",
            presentation.detailClassName,
          )}
        >
          · {presentation.detail}
        </span>
      ) : null}
    </div>
  );
}
