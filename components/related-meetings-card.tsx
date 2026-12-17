"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileText, Layers, LoaderCircle as Loader2, Plus, Search, X } from "kubai-icons-react/line";
import { useEffect, useId, useState } from "react";

import { LocalDateTime } from "@/components/local-date-time";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { MeetingDetailRelatedMeeting } from "@/lib/meeting-queries";
import type {
  RelatedMeetingPickerOption,
  RelatedSeriesPickerOption,
} from "@/lib/meeting-relations";
import { cn } from "@/lib/utils";

type RelatedMeetingsCardProps = {
  meetings: MeetingDetailRelatedMeeting[];
  meetingId?: string;
  canEdit?: boolean;
};

export function RelatedMeetingsCard({
  meetings,
  meetingId,
  canEdit = false,
}: RelatedMeetingsCardProps) {
  const router = useRouter();
  const [overrideState, setOverrideState] = useState<{
    propMeetings: MeetingDetailRelatedMeeting[];
    items: MeetingDetailRelatedMeeting[];
  } | null>(null);
  const [activeMeetingId, setActiveMeetingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();
  const editable = Boolean(canEdit && meetingId);
  const items =
    overrideState?.propMeetings === meetings ? overrideState.items : meetings;

  function setItems(
    next:
      | MeetingDetailRelatedMeeting[]
      | ((
          current: MeetingDetailRelatedMeeting[],
        ) => MeetingDetailRelatedMeeting[]),
  ) {
    setOverrideState((current) => {
      const base =
        current?.propMeetings === meetings ? current.items : meetings;
      return {
        propMeetings: meetings,
        items: typeof next === "function" ? next(base) : next,
      };
    });
  }

  async function handleRemove(targetMeetingId: string) {
    if (!meetingId || removingId) return;
    setRemovingId(targetMeetingId);
    setError(null);
    try {
      const response = await fetch(
        `/api/meetings/${encodeURIComponent(meetingId)}/related`,
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetMeetingId }),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        relatedMeetings?: MeetingDetailRelatedMeeting[];
      };
      if (!response.ok) {
        throw new Error(body.error ?? "Could not remove related meeting");
      }
      if (Array.isArray(body.relatedMeetings)) {
        setItems(body.relatedMeetings);
      } else {
        setItems((current) =>
          current.filter((item) => item.id !== targetMeetingId),
        );
      }
      setActiveMeetingId((current) =>
        current === targetMeetingId ? null : current,
      );
      router.refresh();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not remove related meeting",
      );
    } finally {
      setRemovingId(null);
    }
  }

  if (items.length === 0) {
    if (!editable) {
      return null;
    }

    return (
      <>
        <button
          className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-sm text-sm text-muted-foreground underline decoration-border underline-offset-4 outline-none transition-colors hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
          onClick={() => setIsPickerOpen(true)}
          type="button"
        >
          <Plus aria-hidden="true" className="size-3.5" />
          <span>Add related meetings</span>
        </button>
        {meetingId ? (
          <AddRelatedMeetingsDialog
            meetingId={meetingId}
            onOpenChange={setIsPickerOpen}
            onUpdated={(nextMeetings) => {
              setItems(nextMeetings);
              router.refresh();
            }}
            open={isPickerOpen}
          />
        ) : null}
      </>
    );
  }

  return (
    <>
      <details className="group relative inline-block overflow-visible">
        <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-sm text-sm text-muted-foreground underline decoration-border underline-offset-4 outline-none transition-colors hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 [&::-webkit-details-marker]:hidden">
          <span className="tabular-nums">{items.length}</span>
          <span id="related-meetings-title">Related meetings</span>
        </summary>
        <section
          aria-labelledby="related-meetings-title"
          className="absolute left-0 z-30 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-lg border bg-popover p-1.5 text-popover-foreground shadow-lg"
          onMouseLeave={() => setActiveMeetingId(null)}
        >
          {/* The list scrolls on its own; previews live outside it so the
              scroll box never clips them or scrolls sideways to reach them. */}
          <ul className="flex max-h-80 flex-col overflow-x-hidden overflow-y-auto overscroll-contain">
            {items.map((meeting) => (
              <RelatedMeetingItem
                canEdit={editable}
                isActive={activeMeetingId === meeting.id}
                isRemoving={removingId === meeting.id}
                key={meeting.id}
                meeting={meeting}
                onActivate={() => setActiveMeetingId(meeting.id)}
                onDeactivate={() =>
                  setActiveMeetingId((current) =>
                    current === meeting.id ? null : current,
                  )
                }
                onRemove={() => handleRemove(meeting.id)}
                previewId={`${baseId}-${meeting.id}`}
              />
            ))}
          </ul>
          {error ? (
            <p
              className="px-2.5 py-1.5 text-xs text-destructive"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {editable ? (
            <div className="mt-1 border-t border-border pt-1">
              <button
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setIsPickerOpen(true)}
                type="button"
              >
                <Plus aria-hidden="true" className="size-3.5" />
                <span>Add meetings or series</span>
              </button>
            </div>
          ) : null}
          {items.map((meeting) => (
            <RelatedMeetingPreview
              isOpen={activeMeetingId === meeting.id}
              key={meeting.id}
              meeting={meeting}
              previewId={`${baseId}-${meeting.id}`}
            />
          ))}
        </section>
      </details>
      {editable && meetingId ? (
        <AddRelatedMeetingsDialog
          meetingId={meetingId}
          onOpenChange={setIsPickerOpen}
          onUpdated={(nextMeetings) => {
            setItems(nextMeetings);
            router.refresh();
          }}
          open={isPickerOpen}
        />
      ) : null}
    </>
  );
}

function RelatedMeetingItem({
  canEdit,
  isActive,
  isRemoving,
  meeting,
  onActivate,
  onDeactivate,
  onRemove,
  previewId,
}: {
  canEdit: boolean;
  isActive: boolean;
  isRemoving: boolean;
  meeting: MeetingDetailRelatedMeeting;
  onActivate: () => void;
  onDeactivate: () => void;
  onRemove: () => void;
  previewId: string;
}) {
  return (
    <li
      className="group/item relative min-w-0"
      onBlur={onDeactivate}
      onFocus={onActivate}
      onMouseEnter={onActivate}
    >
      <div
        className={cn(
          "flex items-start justify-between gap-2 rounded-md px-2.5 py-2 transition-colors hover:bg-muted/60",
          isActive && "bg-muted/60",
        )}
      >
        <div className="min-w-0 flex-1">
          <Link
            aria-controls={previewId}
            aria-describedby={`${previewId}-label`}
            aria-expanded={isActive}
            className="block truncate text-sm text-foreground after:absolute after:inset-0"
            href={`/meetings/${meeting.id}`}
            title={meeting.title}
          >
            {meeting.title}
          </Link>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {isUpcoming(meeting.startedAt) ? (
              <span className="text-foreground">Upcoming · </span>
            ) : (
              <span className="sr-only">Started </span>
            )}
            <LocalDateTime value={meeting.startedAt} />
          </p>
        </div>
        {canEdit ? (
          <button
            aria-label={`Remove ${meeting.title} from related meetings`}
            className="relative z-10 mt-0.5 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/70 opacity-70 transition-colors hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/item:opacity-100 disabled:pointer-events-none disabled:opacity-40"
            disabled={isRemoving}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onRemove();
            }}
            title="Remove from related meetings"
            type="button"
          >
            {isRemoving ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <X className="size-3.5" />
            )}
          </button>
        ) : null}
      </div>
    </li>
  );
}

function AddRelatedMeetingsDialog({
  meetingId,
  open,
  onOpenChange,
  onUpdated,
}: {
  meetingId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (relatedMeetings: MeetingDetailRelatedMeeting[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [series, setSeries] = useState<RelatedSeriesPickerOption[]>([]);
  const [meetings, setMeetings] = useState<RelatedMeetingPickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const endpoint = `/api/meetings/${encodeURIComponent(meetingId)}/related`;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      async () => {
        setLoading(true);
        setError(null);
        try {
          const response = await fetch(
            `${endpoint}?query=${encodeURIComponent(query.trim())}`,
            { signal: controller.signal },
          );
          if (!response.ok) {
            const body = (await response.json().catch(() => ({}))) as {
              error?: string;
            };
            throw new Error(
              body.error ?? "Meetings could not be loaded. Try again.",
            );
          }
          const body = (await response.json()) as {
            series: RelatedSeriesPickerOption[];
            meetings: RelatedMeetingPickerOption[];
          };
          if (!controller.signal.aborted) {
            setSeries(body.series ?? []);
            setMeetings(body.meetings ?? []);
          }
        } catch (cause) {
          if (!controller.signal.aborted) {
            setError(
              cause instanceof Error
                ? cause.message
                : "Meetings could not be loaded. Try again.",
            );
          }
        } finally {
          if (!controller.signal.aborted) {
            setLoading(false);
          }
        }
      },
      query ? 200 : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, open, query, revision]);

  async function addMeeting(targetMeetingId: string) {
    if (busyKey) return;
    setBusyKey(`meeting:${targetMeetingId}`);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "meeting", targetMeetingId }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        relatedMeetings?: MeetingDetailRelatedMeeting[];
      };
      if (!response.ok) {
        throw new Error(body.error ?? "Could not add related meeting");
      }
      if (Array.isArray(body.relatedMeetings)) {
        onUpdated(body.relatedMeetings);
      }
      setRevision((count) => count + 1);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not add related meeting",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function addSeries(option: RelatedSeriesPickerOption) {
    if (busyKey) return;
    setBusyKey(`series:${option.id}`);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "series",
          representativeMeetingId: option.representativeMeetingId,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        relatedMeetings?: MeetingDetailRelatedMeeting[];
      };
      if (!response.ok) {
        throw new Error(body.error ?? "Could not connect meeting series");
      }
      if (Array.isArray(body.relatedMeetings)) {
        onUpdated(body.relatedMeetings);
      }
      setRevision((count) => count + 1);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not connect meeting series",
      );
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-4 overflow-hidden sm:max-w-lg">
        <div>
          <DialogTitle>Add related meetings</DialogTitle>
          <DialogDescription className="mt-1">
            Link one meeting or connect a series, including its future meetings.
          </DialogDescription>
        </div>

        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="Search meetings or series"
            className="pl-9"
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="Search meetings or series…"
            value={query}
          />
        </div>

        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
          {loading && series.length === 0 && meetings.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Loading meetings…</span>
            </div>
          ) : series.length === 0 && meetings.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {query.trim()
                ? "No matching meetings or series found."
                : "No other meetings available to link."}
            </p>
          ) : (
            <>
              {series.length > 0 ? (
                <div className="space-y-2">
                  <div>
                    <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Meeting series
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Connects all current and future meetings in the series.
                    </p>
                  </div>
                  <ul className="space-y-1.5">
                    {series.map((option) => {
                      const isBusy = busyKey === `series:${option.id}`;
                      return (
                        <li
                          className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5"
                          key={option.id}
                        >
                          <div className="flex min-w-0 items-start gap-2.5">
                            <Layers
                              aria-hidden="true"
                              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                            />
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-foreground">
                                {option.title}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {option.meetingCount}{" "}
                                {option.meetingCount === 1
                                  ? "meeting"
                                  : "meetings"}{" "}
                                · Latest{" "}
                                <LocalDateTime value={option.latestStartedAt} />
                              </p>
                            </div>
                          </div>
                          <Button
                            className="shrink-0"
                            disabled={Boolean(busyKey)}
                            onClick={() => addSeries(option)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {isBusy ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              "Add series"
                            )}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              {meetings.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Individual meetings
                  </h3>
                  <ul className="space-y-1">
                    {meetings.map((option) => {
                      const isBusy = busyKey === `meeting:${option.id}`;
                      return (
                        <li
                          className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-muted/50"
                          key={option.id}
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm text-foreground">
                              {option.title}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              <LocalDateTime value={option.startedAt} />
                              {option.seriesTitle
                                ? ` · ${option.seriesTitle}`
                                : ""}
                            </p>
                          </div>
                          <Button
                            className="shrink-0"
                            disabled={Boolean(busyKey)}
                            onClick={() => addMeeting(option.id)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            {isBusy ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              "Add"
                            )}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RelatedMeetingPreview({
  isOpen,
  meeting,
  previewId,
}: {
  isOpen: boolean;
  meeting: MeetingDetailRelatedMeeting;
  previewId: string;
}) {
  return (
    <div
      aria-labelledby={`${previewId}-label`}
      className={cn(
        "absolute left-0 top-full z-50 mt-2 w-[min(30rem,calc(100vw-2rem))] rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg overflow-visible lg:left-full lg:top-0 lg:ml-2 lg:mt-0 lg:w-80",
        isOpen ? "block" : "hidden",
      )}
      id={previewId}
      role="tooltip"
    >
      <div
        className="mb-3 flex items-center gap-2 text-sm font-semibold"
        id={`${previewId}-label`}
      >
        <FileText aria-hidden="true" className="size-4" />
        Transcript preview
      </div>
      {meeting.transcriptPreview.length > 0 ? (
        <>
          <ol className="max-h-80 space-y-3 overflow-y-auto pr-2 lg:max-h-48">
            {meeting.transcriptPreview.map((segment) => (
              <li className="text-sm leading-6" key={segment.id}>
                <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {segment.speaker?.trim() || "Unknown speaker"}
                  </span>
                  <span className="tabular-nums">
                    {formatTimestamp(segment.startMs)}
                  </span>
                </div>
                <p>{segment.text}</p>
              </li>
            ))}
          </ol>
          {meeting.hasMoreTranscriptSegments ? (
            <p className="mt-3 text-xs text-muted-foreground">
              Open the meeting for the full transcript.
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-sm leading-6 text-muted-foreground">
          Transcript is not ready yet.
        </p>
      )}
    </div>
  );
}

function formatTimestamp(startMs: number) {
  const totalSeconds = Math.floor(startMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function isUpcoming(startedAt: string) {
  return new Date(startedAt).getTime() > Date.now();
}
