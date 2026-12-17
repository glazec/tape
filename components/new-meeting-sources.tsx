"use client";

import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, CalendarDays, ChevronDown, Clock, FileText, Mic, CloudUpload as UploadCloud } from "kubai-icons-react/line";
import { format } from "date-fns";

import { MeetingLinkForm } from "@/components/meeting-link-form";
import { UploadDropzone } from "@/components/upload-dropzone";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { organizationHeaders } from "@/lib/organization-request";
import { localTimeToIso } from "@/lib/recording-file-time";
import {
  transcriptUploadAccept,
  transcriptUploadFormatsLabel,
} from "@/lib/upload-media";
import { cn } from "@/lib/utils";

export type MeetingSource = "link" | "recording" | "transcript" | "phone";

const sourceOptions = [
  {
    description: "Tape joins a live Google Meet or Zoom call now, or schedules one for later.",
    icon: Bot,
    label: "Meeting link",
    value: "link" as const,
  },
  {
    description: "Upload audio or video for transcription",
    icon: UploadCloud,
    label: "Recording file",
    value: "recording" as const,
  },
  {
    description: `Paste text or upload ${transcriptUploadFormatsLabel}`,
    icon: FileText,
    label: "Transcript",
    value: "transcript" as const,
  },
  {
    description: "Use this phone as the recorder",
    icon: Mic,
    label: "Record on phone",
    value: "phone" as const,
  },
];

export function NewMeetingSources({
  initialSource = null,
  teamId,
}: {
  initialSource?: MeetingSource | null;
  teamId?: string;
} = {}) {
  const [source, setSource] = useState<MeetingSource | null>(initialSource);
  const formRef = useRef<HTMLDivElement>(null);

  const centerInput = useCallback(() => {
    const input = formRef.current?.querySelector<HTMLElement>(
      source === "recording"
        ? "#meeting-audio-browse"
        : source === "transcript"
          ? "textarea"
          : "input:not([type=hidden])",
    );
    input?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
      block: "center",
    });
  }, [source]);

  useEffect(() => {
    centerInput();
  }, [centerInput]);

  return (
    <div className="space-y-5">
      <div
        aria-label="Meeting source"
        className="flex flex-wrap gap-1 rounded-lg bg-muted/60 p-1"
        role="group"
      >
        {sourceOptions.map((option) => {
          const Icon = option.icon;
          const selected = source === option.value;

          return (
            <button
              aria-pressed={selected}
              className={cn(
                "inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-md px-3 text-sm whitespace-nowrap outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 sm:min-h-8",
                selected
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
                // The phone recorder only makes sense on a phone.
                option.value === "phone" &&
                  !selected &&
                  "[@media(hover:hover)_and_(pointer:fine)]:hidden",
              )}
              key={option.value}
              onClick={() => {
                if (source === option.value) centerInput();
                else setSource(option.value);
              }}
              title={option.description}
              type="button"
            >
              <Icon aria-hidden="true" className="size-4" />
              {option.label}
            </button>
          );
        })}
      </div>
      {source ? (
        <p className="-mt-2 text-sm text-muted-foreground">
          {sourceOptions.find((option) => option.value === source)?.description}
        </p>
      ) : null}

      {source ? (
        <div className="pb-[50svh]" ref={formRef}>
          {source === "link" ? <MeetingLinkForm /> : null}
          {source === "recording" ? <UploadDropzone teamId={teamId} /> : null}
          {source === "transcript" ? <NewTranscriptForm teamId={teamId} /> : null}
          {source === "phone" ? <PhoneRecordingForm teamId={teamId} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function formatMeetingDateTime(date: Date, time: string) {
  const match = time.match(/^(\d{2}):(\d{2})$/);
  if (!match) {
    return format(date, "PP");
  }

  return format(
    new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      Number(match[1]),
      Number(match[2]),
    ),
    "PPp",
  );
}

function NewTranscriptForm({ teamId }: { teamId?: string }) {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [meetingDate, setMeetingDate] = useState<Date>();
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [startTime, setStartTime] = useState("");
  const [transcriptText, setTranscriptText] = useState("");
  const [transcriptFile, setTranscriptFile] = useState<File | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  const formattedMeetingDate = meetingDate
    ? formatMeetingDateTime(meetingDate, startTime)
    : null;

  function changeText(event: ChangeEvent<HTMLTextAreaElement>) {
    setTranscriptText(event.currentTarget.value);
    if (event.currentTarget.value && transcriptFile) {
      setTranscriptFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (!transcriptText.trim() && (!transcriptFile || transcriptFile.size === 0)) {
      setState("error");
      setError("Paste transcript text or choose a transcript file");
      return;
    }

    const date = meetingDate
      ? localTimeToIso(`${format(meetingDate, "yyyy-MM-dd")}T${startTime || "12:00"}`, Intl.DateTimeFormat().resolvedOptions().timeZone)
      : {};
    if (date.error) {
      setState("error");
      setError("Choose a valid meeting date and time in your local time zone.");
      return;
    }

    setState("saving");

    try {
      const meetingId = await createManualMeeting(title || "Transcript upload", teamId, date.iso);
      const formData = new FormData();
      if (transcriptText.trim()) {
        formData.set("transcriptText", transcriptText.trim());
      }
      if (transcriptFile) {
        formData.set("transcript-file", transcriptFile);
      }

      const response = await fetch(`/api/meetings/${meetingId}/uploads/transcript`, {
        body: formData,
        method: "POST",
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        await fetch(`/api/meetings/${encodeURIComponent(meetingId)}`, {
          method: "DELETE",
        }).catch(() => null);
        setState("error");
        setError(body?.error ?? "Transcript could not be added. Try again.");
        return;
      }

      router.push(`/meetings/${meetingId}`);
      router.refresh();
    } catch {
      setState("error");
      setError("Transcript could not be added. Try again.");
    }
  }

  return (
    <div>
        <h2 className="sr-only">Add a transcript</h2>
        <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-2">
            <Label htmlFor="new-transcript-title">Meeting title</Label>
            <Input
              className="min-h-11"
              id="new-transcript-title"
              maxLength={100}
              onChange={(event) => setTitle(event.currentTarget.value)}
              placeholder="Meeting title"
              value={title}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-transcript-date">Meeting date</Label>
            <Popover
              open={calendarOpen}
              onOpenChange={(open) => {
                if (open && !meetingDate) {
                  setStartTime(format(new Date(), "HH:mm"));
                }
                setCalendarOpen(open);
              }}
            >
              <PopoverTrigger
                disabled={state === "saving"}
                id="new-transcript-date"
                render={
                  <Button
                    className="min-h-11 w-full justify-between rounded-lg border-input px-3 font-normal"
                    variant="outline"
                  />
                }
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <CalendarDays aria-hidden="true" className="size-4 text-muted-foreground" />
                  {formattedMeetingDate ? (
                    <span>{formattedMeetingDate}</span>
                  ) : (
                    <span>
                      Now <span className="text-muted-foreground">· upload time</span>
                    </span>
                  )}
                </span>
                <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground" />
              </PopoverTrigger>
              <PopoverContent align="start" aria-label="Meeting date and time" className="w-auto p-0">
                <Calendar
                  autoFocus
                  captionLayout="dropdown"
                  defaultMonth={meetingDate}
                  mode="single"
                  onSelect={(day) => {
                    if (!day) return;
                    setMeetingDate(day);
                    if (!startTime) {
                      setStartTime(format(new Date(), "HH:mm"));
                    }
                  }}
                  selected={meetingDate}
                />
                <div className="flex flex-col gap-2 border-t p-3">
                  <div className="flex items-center gap-2">
                    <Label
                      className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                      htmlFor="new-transcript-start"
                    >
                      <Clock aria-hidden="true" className="size-3.5" />
                      Time
                    </Label>
                    <Input
                      className="h-9 flex-1"
                      disabled={state === "saving"}
                      id="new-transcript-start"
                      onChange={(event) => {
                        const nextTime = event.currentTarget.value;
                        setStartTime(nextTime);
                        if (nextTime && !meetingDate) {
                          setMeetingDate(new Date());
                        }
                      }}
                      type="time"
                      value={startTime}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <Button
                      disabled={state === "saving" || !meetingDate}
                      onClick={() => {
                        setMeetingDate(undefined);
                        setStartTime("");
                        setCalendarOpen(false);
                      }}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      Use now
                    </Button>
                    <Button
                      disabled={state === "saving"}
                      onClick={() => setCalendarOpen(false)}
                      size="sm"
                      type="button"
                    >
                      Done
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-transcript-text">Transcript text</Label>
            <textarea
              className="min-h-36 w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-sm leading-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              id="new-transcript-text"
              onChange={changeText}
              placeholder="Paste transcript text"
              value={transcriptText}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-transcript-file">Or choose a file</Label>
            <Input
              className="min-h-11"
              accept={transcriptUploadAccept}
              id="new-transcript-file"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                setTranscriptFile(file);
                if (file) {
                  setTranscriptText("");
                }
              }}
              ref={fileInputRef}
              type="file"
            />
          </div>
          <Button className="min-h-11" disabled={state === "saving"} type="submit">
            <FileText data-icon="inline-start" />
            {state === "saving" ? "Adding transcript" : "Add transcript"}
          </Button>
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>Could not add transcript</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </form>
    </div>
  );
}

function PhoneRecordingForm({ teamId }: { teamId?: string }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "error">("idle");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setState("saving");

    try {
      const meetingId = await createManualMeeting(title || "Phone recording", teamId);
      router.push(`/meetings/${meetingId}/record`);
    } catch {
      setState("error");
    }
  }

  return (
    <div>
        <h2 className="sr-only">Record on this phone</h2>
        <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-2">
            <Label htmlFor="phone-recording-title">Meeting title</Label>
            <Input
              className="min-h-11"
              id="phone-recording-title"
              maxLength={100}
              onChange={(event) => setTitle(event.currentTarget.value)}
              placeholder="Meeting title"
              value={title}
            />
          </div>
          <Button className="min-h-11" disabled={state === "saving"} type="submit">
            <Mic data-icon="inline-start" />
            {state === "saving" ? "Opening recorder" : "Open phone recorder"}
          </Button>
          {state === "error" ? (
            <Alert variant="destructive">
              <AlertTitle>Recorder unavailable</AlertTitle>
              <AlertDescription>The meeting could not be created. Try again.</AlertDescription>
            </Alert>
          ) : null}
        </form>
    </div>
  );
}

async function createManualMeeting(title: string, teamId?: string, startedAt?: string) {
  const response = await fetch("/api/meetings/manual", {
    body: JSON.stringify({ title, startedAt }),
    headers: { "content-type": "application/json", ...organizationHeaders(teamId) },
    method: "POST",
  });
  const body = (await response.json().catch(() => null)) as {
    meetingId?: string;
  } | null;

  if (!response.ok || !body?.meetingId) {
    throw new Error("Meeting creation failed");
  }

  return body.meetingId;
}
