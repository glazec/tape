"use client";

import Link, { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  CalendarDays,
  ArrowDown,
  ArrowUp,
  History,
  LogIn,
  RotateCcw,
} from "kubai-icons-react/line";

import { EmptyState } from "@/components/empty-state";
import { MeetingBotRecoveryPanel } from "@/components/meeting-bot-recovery-panel";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  getMeetingDisplayStatus,
  type MeetingDisplayStatus,
  type MeetingRecordStatus,
  type TranscriptJobStatus,
} from "@/lib/meeting-display-status";
import { LocalDateTime } from "@/components/local-date-time";
import { MEETING_LIBRARY_TIME_ZONE_COOKIE, orderMeetingLibraryDays } from "@/lib/meeting-library-days";
import type { MeetingLibrarySort } from "@/lib/meeting-library-view-options";
import { cn } from "@/lib/utils";

type MeetingListBaseItem = {
  id: string;
  title: string;
  platform:
    | "google_meet"
    | "in_person"
    | "microsoft_teams"
    | "zoom"
    | "upload";
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number | null;
  participantCount?: number;
  participantNames?: string[];
  status: MeetingRecordStatus;
  needsSpeakerLabel?: boolean;
  botState?: string | null;
  transcriptJobStatus?: TranscriptJobStatus | null;
  hasRecallBot?: boolean;
  canRecoverBot?: boolean;
  silentRecording?: boolean;
  meetingUrl?: string | null;
  accessScope?: "workspace" | "shared";
  primaryEntity?: string | null;
};

export type MeetingListItem = MeetingListBaseItem & {
  hasMoreRelatedMeetings?: boolean;
  relatedHistoryHref?: string;
  relatedHistoryMonths?: number;
  relatedMeetings?: MeetingListRelatedItem[];
  olderRelatedMeetings?: MeetingListRelatedItem[];
};

export type MeetingListRelatedItem = MeetingListBaseItem;

type MeetingListProps = {
  dayOrderTimeZone?: string;
  emptyMessage?: string;
  meetings: MeetingListItem[];
  renderedAtMs?: number;
  sort?: MeetingLibrarySort;
  sortLinks?: Partial<
    Record<"duration" | "participantCount" | "startedAt" | "title", string>
  >;
};

const platformLabels: Record<MeetingListItem["platform"], string> = {
  google_meet: "Google Meet",
  in_person: "In person",
  microsoft_teams: "Microsoft Teams",
  zoom: "Zoom",
  upload: "Upload",
};

const statusLabels: Record<MeetingDisplayStatus, string> = {
  scheduled: "Scheduled",
  waiting_room: "In waiting room",
  recording: "Recording",
  queued: "In progress",
  transcribing: "In progress",
  processing: "In progress",
  wait_speaker_label: "Wait speaker label",
  ready: "Ready",
  failed: "Failed",
  missed: "No recording",
  cancelled: "Cancelled",
};

// Reveal the list only once browser-local day headings and times can render together.
export function MeetingLibraryResults({
  children,
  fallback,
  pagination,
}: {
  children: ReactNode;
  fallback: ReactNode;
  pagination: ReactNode;
}) {
  const isClient = useSyncExternalStore(subscribeToNothing, () => true, () => false);
  return (
    <>
      {isClient ? children : fallback}
      <div hidden={!isClient}>{pagination}</div>
    </>
  );
}

export function MeetingList({
  dayOrderTimeZone,
  emptyMessage = "No meetings found",
  meetings,
  renderedAtMs,
  sort = "smart",
  sortLinks,
}: MeetingListProps) {
  // Series start collapsed: the library reads as one timeline, and a
  // series opens only when someone asks for its history.
  const [expandedMeetingIds, setExpandedMeetingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const router = useRouter();
  const isClient = useSyncExternalStore(subscribeToNothing, () => true, () => false);
  const [mountedAt] = useState(() => new Date());
  const now = renderedAtMs === undefined ? mountedAt : new Date(renderedAtMs);
  const orderedMeetings = isClient && sort === "smart"
    ? orderMeetingLibraryDays(meetings, now)
    : meetings;
  const upcoming = sort === "smart" && isClient
    ? orderedMeetings.filter(m => m.status === "scheduled" && Date.parse(m.startedAt) >= now.getTime())
    : [];
  const visibleMeetings = upcoming.length
    ? [...upcoming, ...orderedMeetings.filter(m => !upcoming.includes(m))]
    : orderedMeetings;
  const dayLabels = isClient && groupableSorts.has(sort)
    ? [...upcoming.map((_, i) => i === 0 ? "Coming up" : null), ...getDayGroupLabels(visibleMeetings.slice(upcoming.length), now)]
    : null;

  const requestedTimeZone = useRef<string | null>(null);
  useEffect(() => {
    if (sort !== "smart" || dayOrderTimeZone === undefined) return;
    const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (localTimeZone === dayOrderTimeZone) {
      requestedTimeZone.current = null;
      return;
    }
    if (requestedTimeZone.current === localTimeZone) return;
    requestedTimeZone.current = localTimeZone;

    const cookie = `${MEETING_LIBRARY_TIME_ZONE_COOKIE}=${localTimeZone}`;
    const hasTimeZoneCookie = () => document.cookie.split("; ").includes(cookie);
    if (!hasTimeZoneCookie()) {
      document.cookie = `${cookie}; Path=/dashboard; Max-Age=31536000; SameSite=Lax`;
    }
    if (hasTimeZoneCookie()) router.refresh();
  }, [dayOrderTimeZone, router, sort]);

  const [visibleRelatedCounts, setVisibleRelatedCounts] = useState<Record<string, number>>({});

  function toggleMeeting(meetingId: string) {
    setExpandedMeetingIds((current) => {
      const next = new Set(current);

      if (next.has(meetingId)) {
        next.delete(meetingId);
      } else {
        next.add(meetingId);
      }

      return next;
    });
  }

  return (
    <div>
      <Table className="max-md:block [&_tbody]:max-md:block">
        {/* The rows describe themselves; headers stay for screen readers and
            keep their sort links reachable by keyboard. */}
        <TableHeader className="sr-only focus-within:not-sr-only">
          <TableRow className="border-0 hover:bg-transparent">
            <TableHead
              aria-sort={getHeaderAriaSort("title", sort)}
              className="text-xs font-normal text-muted-foreground"
            >
              <SortableHeader
                activeDirection={getSortDirection("title", sort)}
                href={sortLinks?.title}
                label="Meeting"
              />
            </TableHead>
            <TableHead className="w-28 pr-4 text-right text-xs font-normal text-muted-foreground">
              Status
            </TableHead>
            <TableHead
              aria-sort={getHeaderAriaSort("startedAt", sort)}
              className="w-24 text-right text-xs font-normal text-muted-foreground"
            >
              <SortableHeader
                activeDirection={getSortDirection("startedAt", sort)}
                href={sortLinks?.startedAt}
                label="Time"
              />
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {meetings.length === 0 ? (
            <TableRow className="border-0 hover:bg-transparent">
              <TableCell colSpan={3} className="p-0 whitespace-normal">
                <EmptyState title={emptyMessage} />
              </TableCell>
            </TableRow>
          ) : (
            visibleMeetings.map((meeting, index) => {
              const recentMeetings = meeting.relatedMeetings ?? [];
              const relatedMeetings = [...recentMeetings, ...(meeting.olderRelatedMeetings ?? [])];
              const visibleCount = visibleRelatedCounts[meeting.id] ?? Math.min(3, recentMeetings.length);
              const hasMore = visibleCount < relatedMeetings.length;
              const isExpanded = expandedMeetingIds.has(meeting.id);
              const groupLabel = dayLabels?.[index] ?? null;

              return (
                <Fragment key={meeting.id}>
                  {groupLabel ? (
                    <TableRow className="border-0 hover:bg-transparent max-md:block">
                      <TableCell
                        className={cn("pb-2 pl-0", index === 0 ? "pt-4" : "pt-10")}
                        colSpan={3}
                        scope="rowgroup"
                      >
                        <span className={groupLabel === "Coming up" ? "text-lg font-semibold tracking-tight" : "text-sm font-medium text-muted-foreground"}>{groupLabel}</span>
                      </TableCell>
                    </TableRow>
                  ) : null}
                  <MeetingTableRow
                    grouped={dayLabels !== null && index >= upcoming.length}
                    isExpanded={isExpanded}
                    meeting={meeting}
                    moreAction={
                      !isExpanded ? null : hasMore ? (
                        <button
                          aria-label={`Load more meetings for ${meeting.title}`}
                          className="rounded-sm text-xs text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() =>
                            setVisibleRelatedCounts((counts) => ({
                              ...counts,
                              [meeting.id]: visibleCount + 4,
                            }))
                          }
                          type="button"
                        >
                          Show more
                        </button>
                      ) : meeting.hasMoreRelatedMeetings &&
                        !meeting.olderRelatedMeetings &&
                        meeting.relatedHistoryHref ? (
                        <RelatedHistoryLink
                          href={meeting.relatedHistoryHref}
                          months={meeting.relatedHistoryMonths}
                        />
                      ) : null
                    }
                    onToggle={() => toggleMeeting(meeting.id)}
                    relatedCount={relatedMeetings.length || (meeting.hasMoreRelatedMeetings ? 1 : 0)}
                    renderedAtMs={renderedAtMs}
                    rowIndex={index}
                  />
                  {isExpanded
                    ? [
                        ...relatedMeetings.slice(0, visibleCount).map((relatedMeeting, relatedIndex) => (
                          <MeetingTableRow
                            isChild
                            key={relatedMeeting.id}
                            meeting={relatedMeeting}
                            renderedAtMs={renderedAtMs}
                            rowIndex={relatedIndex}
                          />
                        )),
                      ]
                    : null}
                </Fragment>
              );
            })
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function RelatedHistoryLink({
  href,
  months,
}: {
  href: string;
  months?: number;
}) {
  return (
    <Link
      className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground hover:decoration-foreground"
      href={href}
      scroll={false}
      title={`Search before last ${months ?? 6} months`}
    >
      <History aria-hidden="true" className="size-3" />
      Earlier
      <span className="sr-only">
        : Load more meetings. Search before last {months ?? 6} months
      </span>
    </Link>
  );
}

function MeetingTableRow({
  grouped = false,
  isChild = false,
  isExpanded = false,
  meeting,
  moreAction = null,
  onToggle,
  relatedCount = 0,
  renderedAtMs,
  rowIndex = 0,
}: {
  grouped?: boolean;
  isChild?: boolean;
  isExpanded?: boolean;
  meeting: MeetingListBaseItem;
  moreAction?: ReactNode;
  onToggle?: () => void;
  relatedCount?: number;
  renderedAtMs?: number;
  rowIndex?: number;
}) {
  const displayStatus = getMeetingDisplayStatus({
    botState: meeting.botState,
    meetingStatus: meeting.status,
    needsSpeakerLabel: meeting.needsSpeakerLabel,
    transcriptJobStatus: meeting.transcriptJobStatus,
  });
  return (
    <TableRow
      aria-expanded={relatedCount > 0 ? isExpanded : undefined}
      className={cn(
        // Rows separate by spacing and a hover tone, never a resting rule.
        "group/meeting-row meeting-row border-0 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:rounded-xl",
        isChild && "tape-row-enter",
        "[&>td:first-child]:rounded-l-xl [&>td:last-child]:rounded-r-xl",
        !isChild && displayStatus === "scheduled" && "bg-muted/60",
      )}
      style={{ "--tape-row-index": rowIndex } as CSSProperties}
    >
      <TableCell className={cn("min-w-0 whitespace-normal max-md:row-span-2", isChild ? "py-2" : "py-3")}>
        <MeetingTitleCell
          isChild={isChild}
          isExpanded={isExpanded}
          meeting={meeting}
          moreAction={moreAction}
          onToggle={onToggle}
          relatedCount={relatedCount}
          renderedAtMs={renderedAtMs}
        />
      </TableCell>
      <TableCell className={cn("w-px px-0 align-middle text-right max-md:col-start-2 max-md:row-start-2 max-md:w-auto max-md:pt-0 max-md:pr-2", displayStatus === "ready" && "max-md:sr-only")}>
        {displayStatus === "failed" && meeting.silentRecording ? (
          <span className="text-sm text-muted-foreground">Silent recording</span>
        ) : displayStatus === "failed" && meeting.canRecoverBot ? (
          <FailedMeetingAction meeting={meeting} />
        ) : displayStatus === "scheduled" &&
        meeting.hasRecallBot &&
        meeting.accessScope !== "shared" ? (
          <ScheduledMeetingAction meeting={meeting} />
        ) : (
          <MeetingStatusLabel status={displayStatus} />
        )}
      </TableCell>
      <TableCell className={cn("w-px pr-3 text-right align-middle text-xs whitespace-nowrap text-muted-foreground tabular-nums max-md:col-start-2 max-md:row-start-1 max-md:w-auto max-md:pr-2", displayStatus === "ready" && "max-md:row-span-2")}>
        <LocalDateTime timeOnly={grouped && !isChild} value={meeting.startedAt} />
      </TableCell>
    </TableRow>
  );
}

function FailedMeetingAction({ meeting }: { meeting: MeetingListBaseItem }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [complete, setComplete] = useState(false);
  const [joining, setJoining] = useState(false);
  const doneRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (complete) {
      doneRef.current?.focus();
    }
  }, [complete]);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && joining) {
      return;
    }

    setOpen(nextOpen);
    if (!nextOpen) {
      if (complete) {
        router.refresh();
      }
      setComplete(false);
    }
  }

  return (
    <span className="inline-grid w-[5.625rem] items-center justify-items-end">
      <span className="meeting-join-badge col-start-1 row-start-1 hidden transition-opacity">
        <MeetingStatusLabel status="failed" />
      </span>
      <Button
        aria-haspopup="dialog"
        aria-label={`Rejoin ${meeting.title}`}
        className="meeting-join-action col-start-1 row-start-1 h-5 w-[5.625rem] bg-background px-2 py-0.5 text-xs shadow-none relative [@media(hover:none)]:h-7 after:absolute after:inset-x-0 after:-inset-y-2"
        data-state="idle"
        onClick={() => setOpen(true)}
        ref={triggerRef}
        size="xs"
        type="button"
        variant="outline"
      >
        <RotateCcw aria-hidden="true" />
        Rejoin
      </Button>
      <Dialog onOpenChange={handleOpenChange} open={open}>
        {open ? (
          <DialogContent finalFocus={triggerRef}>
            <DialogTitle>Continue this meeting</DialogTitle>
            <DialogDescription className="mt-2">
              {meeting.meetingUrl
                ? "Tape did not capture a usable record. Send the bot back to the same call or use a new Google Meet or Zoom link."
                : "Tape did not capture a usable record. Enter a new Google Meet or Zoom link to continue under this meeting record."}
            </DialogDescription>
            <div className="mt-5">
              <MeetingBotRecoveryPanel
                meetingId={meeting.id}
                meetingUrl={meeting.meetingUrl ?? null}
                onComplete={() => setComplete(true)}
                onStateChange={(state) => setJoining(state === "joining")}
                presentation="dialog"
                refreshOnComplete={false}
              />
            </div>
            <div className="mt-5 flex justify-end">
              <DialogClose
                className={buttonVariants({
                  className: "min-h-11",
                  variant: complete ? "default" : "ghost",
                })}
                disabled={joining}
                ref={doneRef}
                type="button"
              >
                {complete ? "Done" : "Cancel"}
              </DialogClose>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </span>
  );
}

function ScheduledMeetingAction({ meeting }: { meeting: MeetingListBaseItem }) {
  const endpoint = `/api/meetings/${meeting.id}/join`;
  const [state, setState] = useState<"idle" | "joining" | "joined" | "error">(
    "idle",
  );

  async function handleJoinNow() {
    setState("joining");

    try {
      const response = await fetch(endpoint, { method: "POST" });

      if (!response.ok) {
        throw new Error("Meeting bot could not join");
      }

      setState("joined");
    } catch {
      setState("error");
    }
  }

  const announcement =
    state === "joined"
      ? `Bot is joining ${meeting.title} and should appear within about 30 seconds`
      : state === "error"
        ? `Bot could not join ${meeting.title}`
        : state === "joining"
          ? `Asking the bot to join ${meeting.title}`
          : "";

  return (
    <span className="inline-grid w-[5.625rem] items-center justify-items-end">
      {state === "idle" ? (
        <span className="meeting-join-badge col-start-1 row-start-1 hidden transition-opacity">
          <MeetingStatusLabel status="scheduled" />
        </span>
      ) : null}
      <Button
        aria-busy={state === "joining"}
        aria-label={`Join ${meeting.title} now`}
        className={cn(
          "meeting-join-action col-start-1 row-start-1 h-5 w-[5.625rem] bg-background px-2 py-0.5 text-xs shadow-none relative [@media(hover:none)]:h-7 after:absolute after:inset-x-0 after:-inset-y-2",
          state === "error" &&
            "border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive",
        )}
        data-endpoint={endpoint}
        data-state={state}
        disabled={state === "joining" || state === "joined"}
        onClick={handleJoinNow}
        size="xs"
        title="Send the bot to this meeting now"
        type="button"
        variant="outline"
      >
        <LogIn aria-hidden="true" />
        {state === "joining"
          ? "Joining..."
          : state === "joined"
            ? "Bot joining"
            : state === "error"
              ? "Try again"
              : "Join now"}
      </Button>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </span>
  );
}

function MeetingTitleCell({
  isChild,
  isExpanded,
  meeting,
  moreAction,
  onToggle,
  relatedCount,
  renderedAtMs,
}: {
  isChild: boolean;
  isExpanded: boolean;
  meeting: MeetingListBaseItem;
  moreAction: ReactNode;
  onToggle?: () => void;
  relatedCount: number;
  renderedAtMs?: number;
}) {
  const displayStatus = getMeetingDisplayStatus({
    botState: meeting.botState,
    meetingStatus: meeting.status,
    needsSpeakerLabel: meeting.needsSpeakerLabel,
    transcriptJobStatus: meeting.transcriptJobStatus,
  });
  const shouldDimMeetingCopy =
    displayStatus === "failed" || displayStatus === "missed";

  return (
    <div
      className={cn(
        "flex min-w-0 items-start",
        isChild &&
          "pl-4",
      )}
    >
      {!isChild && (
        <span aria-hidden="true" className="mr-3 hidden size-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.055] text-base text-muted-foreground sm:flex">
          {displayStatus === "scheduled" ? <CalendarDays className="size-4" /> : Array.from(meeting.title.trim())[0]?.toUpperCase()}
        </span>
      )}
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Link
            className={cn(
              "transition-opacity duration-150 active:opacity-70 has-[[data-meeting-opening]]:underline has-[[data-meeting-opening]]:decoration-dotted",
              isChild ? "text-sm hover:underline" : "text-sm font-medium leading-5 hover:underline",
              shouldDimMeetingCopy
                ? "text-muted-foreground hover:text-foreground"
                : "text-foreground",
            )}
            aria-label={meeting.title}
            href={`/meetings/${meeting.id}`}
          >
            {meeting.title}
            <MeetingOpeningStatus />
          </Link>
        </div>
        <MeetingMeta
          displayStatus={displayStatus}
          meeting={meeting}
          renderedAtMs={renderedAtMs}
          related={
            relatedCount > 0 ? (
              <>
                <button
                  aria-expanded={isExpanded}
                  aria-label={`${isExpanded ? "Collapse" : "Expand"} ${meeting.title}`}
                  className="rounded-sm tabular-nums underline decoration-border underline-offset-4 transition-colors duration-150 hover:text-foreground hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={onToggle}
                  type="button"
                >
                  {relatedCount === 1 ? "1 related" : `${relatedCount} related`}
                </button>
                {moreAction ? <span className="ml-1.5">{moreAction}</span> : null}
              </>
            ) : null
          }
        />
      </div>
    </div>
  );
}

function MeetingOpeningStatus() {
  const { pending } = useLinkStatus();

  return (
    <span className="sr-only" data-meeting-opening={pending || undefined} role="status">
      {pending ? "Opening meeting…" : null}
    </span>
  );
}

function SortableHeader({
  activeDirection,
  href,
  label,
}: {
  activeDirection: "asc" | "desc" | null;
  href?: string;
  label: string;
}) {
  const content = (
    <>
      {label}
      {activeDirection === "asc" ? (
        <ArrowUp aria-hidden="true" />
      ) : activeDirection === "desc" ? (
        <ArrowDown aria-hidden="true" />
      ) : null}
    </>
  );

  if (!href) {
    return <span className="inline-flex items-center gap-1">{content}</span>;
  }

  return (
    <Link
      className="inline-flex items-center gap-1 hover:text-primary hover:underline"
      href={href}
    >
      {content}
    </Link>
  );
}

function getHeaderAriaSort(columnId: string, sort: MeetingLibrarySort) {
  const direction = getSortDirection(columnId, sort);

  if (direction === "asc") {
    return "ascending";
  }

  if (direction === "desc") {
    return "descending";
  }

  return undefined;
}

function getSortDirection(columnId: string, sort: MeetingLibrarySort) {
  if (columnId === "title") {
    return sort === "title_asc" ? "asc" : sort === "title_desc" ? "desc" : null;
  }

  if (columnId === "participantCount") {
    return sort === "participants_asc"
      ? "asc"
      : sort === "participants_desc"
        ? "desc"
        : null;
  }

  if (columnId === "duration") {
    return sort === "duration_asc"
      ? "asc"
      : sort === "duration_desc"
        ? "desc"
        : null;
  }

  if (columnId === "startedAt") {
    return sort === "time_asc" ? "asc" : sort === "time_desc" ? "desc" : null;
  }

  return null;
}

function getMeetingCoverageNote({
  accessScope,
  displayStatus,
  hasRecallBot,
  platform,
}: {
  accessScope?: "workspace" | "shared";
  displayStatus: MeetingDisplayStatus;
  hasRecallBot?: boolean;
  platform: MeetingListBaseItem["platform"];
}) {
  if (accessScope === "shared") {
    return "Shared with you";
  }

  if (displayStatus === "scheduled") {
    // "Bot scheduled" would repeat the Scheduled status beside it.
    return hasRecallBot
      ? null
      : platform === "microsoft_teams" || platform === "in_person"
        ? "Local recording planned"
        : "No bot linked";
  }

  if (displayStatus === "recording") {
    return platform === "in_person" || platform === "microsoft_teams"
      ? "Recording locally"
      : "Bot in meeting";
  }

  // Failed and missed meetings say so in the status column.
  return null;
}

/**
 * Platform, people, and length read as one quiet line under the title, so the
 * row carries one subject instead of four equal-weight columns. Facts that are
 * not known are left out rather than printed as "Unknown".
 */
function MeetingMeta({
  displayStatus,
  meeting,
  related = null,
  renderedAtMs,
}: {
  displayStatus: MeetingDisplayStatus;
  meeting: MeetingListBaseItem;
  related?: ReactNode;
  renderedAtMs?: number;
}) {
  const duration = formatMeetingDuration({
    durationMs: meeting.durationMs,
    endedAt: meeting.endedAt,
    startedAt: meeting.startedAt,
    status: meeting.status,
    renderedAtMs,
  });
  const coverageNote = getMeetingCoverageNote({
    accessScope: meeting.accessScope,
    displayStatus,
    hasRecallBot: meeting.hasRecallBot,
    platform: meeting.platform,
  });
  const parts: ReactNode[] = [
    <span key="platform">{platformLabels[meeting.platform]}</span>,
  ];

  if (typeof meeting.participantCount === "number") {
    parts.push(
      <ParticipantCount
        count={meeting.participantCount}
        key="people"
        names={meeting.participantNames}
      />,
    );
  }

  if (duration) {
    parts.push(
      <span className="tabular-nums" key="duration">
        {duration}
      </span>,
    );
  }

  if (coverageNote) {
    parts.push(<span key="coverage">{coverageNote}</span>);
  }

  if (related) {
    parts.push(<span key="related">{related}</span>);
  }

  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      {parts.map((part, index) => (
        <span key={index} className="inline-flex items-center gap-1.5">
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          {part}
        </span>
      ))}
    </span>
  );
}

const statusDotClassNames: Partial<Record<MeetingDisplayStatus, string>> = {
  wait_speaker_label: "bg-amber-500",
  queued: "bg-amber-500 tape-working-dot",
  transcribing: "bg-amber-500 tape-working-dot",
  processing: "bg-amber-500 tape-working-dot",
  waiting_room: "bg-amber-500 tape-working-dot",
  recording: "bg-rose-500 text-rose-500 tape-live-dot",
};

/**
 * One status, said once. Ready is the normal state of a past meeting, so it
 * stays silent; live work gets a dot; a failure is the only red text.
 */
function MeetingStatusLabel({ status }: { status: MeetingDisplayStatus }) {
  if (status === "ready") {
    return (
      <span className="sr-only" data-status={status}>
        {statusLabels[status]}
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs whitespace-nowrap",
        status === "failed" || status === "missed"
          ? "bg-destructive/10 text-destructive"
          : "bg-muted text-muted-foreground",
      )}
      data-status={status}
    >
      {statusDotClassNames[status] ? (
        <span
          aria-hidden="true"
          className={cn("size-1.5 rounded-full", statusDotClassNames[status])}
        />
      ) : null}
      {status === "missed" ? (
        <>
          No recording
          <span className="sr-only"> ({statusLabels[status]})</span>
        </>
      ) : (
        statusLabels[status]
      )}
    </span>
  );
}

function formatParticipantCount(count: number | undefined) {
  if (typeof count !== "number") {
    return "Unknown";
  }

  return count === 1 ? "1 person" : `${count} people`;
}

function ParticipantCount({
  count,
  names,
}: {
  count: number | undefined;
  names?: string[];
}) {
  const [isOpen, setIsOpen] = useState(false);
  const label = formatParticipantCount(count);
  const participantNames =
    names?.map((name) => name.trim()).filter(Boolean).slice(0, 50) ?? [];

  if (participantNames.length === 0) {
    return <span>{label}</span>;
  }

  const namesText = participantNames.join(", ");

  return (
    <span
      aria-label={`Participants: ${namesText}`}
      className="relative inline-flex cursor-default"
      onBlur={() => setIsOpen(false)}
      onFocus={() => setIsOpen(true)}
      onMouseEnter={() => setIsOpen(true)}
      onMouseLeave={() => setIsOpen(false)}
      tabIndex={0}
    >
      <span>{label}</span>
      <span
        className={cn(
          "pointer-events-none absolute left-0 top-full z-50 mt-2 min-w-48 max-w-72 rounded-lg border bg-popover px-3 py-2 text-left text-xs leading-5 whitespace-normal text-popover-foreground shadow-lg",
          isOpen ? "block" : "hidden",
        )}
      >
        {participantNames.map((name) => (
          <span className="block" key={name}>
            {name}
          </span>
        ))}
      </span>
    </span>
  );
}

function formatMeetingDuration(input: {
  durationMs?: number | null;
  endedAt?: string | null;
  startedAt: string;
  status: MeetingRecordStatus;
  renderedAtMs?: number;
}) {
  if (typeof input.durationMs === "number" && input.durationMs > 0) {
    return formatDurationMs(input.durationMs);
  }

  if (
    input.status === "scheduled" &&
    input.renderedAtMs !== undefined &&
    new Date(input.startedAt).getTime() > input.renderedAtMs &&
    input.endedAt
  ) {
    const startedTime = new Date(input.startedAt).getTime();
    const endedTime = new Date(input.endedAt).getTime();
    const durationMs = endedTime - startedTime;

    if (Number.isFinite(durationMs) && durationMs > 0) {
      return formatDurationMs(durationMs);
    }
  }

  return null;
}

function formatDurationMs(durationMs: number) {
  const totalMinutes = Math.max(1, Math.floor(durationMs / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours && minutes) {
    return `${hours}h ${minutes}m`;
  }

  if (hours) {
    return `${hours}h`;
  }

  return `${minutes}m`;
}

const groupableSorts = new Set<MeetingLibrarySort>(["smart", "time_desc", "time_asc"]);

/**
 * Day headers for a time ordered library, one per local day, including
 * Today and Tomorrow. Computed only in the browser, because day boundaries
 * depend on the viewer's timezone.
 */
function getDayGroupLabels(meetings: MeetingListItem[], now: Date) {
  const labels = meetings.map((meeting) =>
    formatDayLabel(new Date(meeting.startedAt), now),
  );

  // Only the first meeting of each run carries the header.
  return labels.map((label, index) =>
    index > 0 && labels[index - 1] === label ? null : label,
  );
}

function subscribeToNothing() {
  return () => {};
}

function formatDayLabel(date: Date, now: Date) {
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);

  if (days === 0) {
    return "Today";
  }

  if (days === -1) {
    return "Tomorrow";
  }

  if (days === 1) {
    return "Yesterday";
  }

  return new Intl.DateTimeFormat("en", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}
