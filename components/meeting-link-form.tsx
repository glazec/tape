"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert as AlertCircle, CalendarPlus, CircleCheck as CheckCircle2 } from "kubai-icons-react/line";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

import type { MeetingBotChoice } from "@/lib/meeting-bot-selection";

type FormState = "idle" | "saving" | "scheduled" | "joining" | "notice" | "error";
type MeetingChoice = {
  action: "join" | "resume" | "schedule";
  endedAt: string | null;
  id: string;
  kind: "calendar" | "recent";
  startedAt: string;
  timing: "current" | "future" | "past";
  title: string;
};

// The dialog title already says the call has a bot, so each status line says
// only where that bot is and what, if anything, the host still needs to do.
const existingBotMessages = {
  waiting_room: "It's in the waiting room. The host needs to admit it.",
  joining: "It's joining the call.",
  in_call: "It's in the call but not recording yet. The host may need to allow recording.",
  recording: "It's recording.",
  scheduled: "It's scheduled to join when the meeting starts.",
} as const;

const existingBotAccessMessages = {
  owner: "Its notes and recording are already in your meetings.",
  shared: "You now have access to its notes and recording.",
} as const;

const addAnotherUnavailableMessages = {
  scheduled: "You can add another bot after this one joins.",
  multiple_bots: "This call already has more than one bot, so you can't add another here.",
} as const;

type ExistingBot = {
  meetingId: string;
  status: keyof typeof existingBotMessages;
  canAddAnother: boolean;
  access: keyof typeof existingBotAccessMessages;
  addAnotherUnavailable: keyof typeof addAnotherUnavailableMessages | null;
};

type MeetingDestination = {
  calendarEventId?: string;
  createSeparateMeeting?: boolean;
  recoveryMeetingId?: string;
  confirmAdditionalBotFor?: string;
};

function parseExistingBot(value: unknown): ExistingBot | null {
  if (typeof value !== "object" || value === null) return null;
  const bot = value as Record<string, unknown>;
  if (typeof bot.meetingId !== "string" || !bot.meetingId ||
      typeof bot.status !== "string" || !Object.hasOwn(existingBotMessages, bot.status) ||
      typeof bot.canAddAnother !== "boolean") return null;

  const unavailable = typeof bot.addAnotherUnavailable === "string" &&
    Object.hasOwn(addAnotherUnavailableMessages, bot.addAnotherUnavailable)
    ? bot.addAnotherUnavailable as ExistingBot["addAnotherUnavailable"]
    : null;

  return {
    meetingId: bot.meetingId,
    status: bot.status as ExistingBot["status"],
    canAddAnother: bot.canAddAnother,
    access: bot.access === "owner" ? "owner" : "shared",
    addAnotherUnavailable: bot.canAddAnother ? null : unavailable,
  };
}

// Explains why a confirmed Add another bot did not add one.
function describeExistingBotChange(previous: ExistingBot | null, next: ExistingBot) {
  if (previous && previous.meetingId !== next.meetingId) {
    return "Another bot is now handling this call. No bot was added.";
  }
  if (next.addAnotherUnavailable === "multiple_bots") {
    return "Another bot joined this call. No bot was added.";
  }
  return "This bot's status changed. No bot was added.";
}

export function MeetingLinkForm() {
  const router = useRouter();
  const [botChoices, setBotChoices] = useState<MeetingBotChoice[]>([]);
  const [selectedBot, setSelectedBot] = useState<MeetingBotChoice | null>(null);
  const [pendingDestination, setPendingDestination] = useState<MeetingDestination>({});
  const [state, setState] = useState<FormState>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [messageTitle, setMessageTitle] = useState<string | null>(null);
  const [signInRequired, setSignInRequired] = useState(false);
  const [pendingMeetingUrl, setPendingMeetingUrl] = useState("");
  const [potentialMeetings, setPotentialMeetings] = useState<MeetingChoice[]>(
    [],
  );
  const [pendingChoiceId, setPendingChoiceId] = useState<string | null>(null);
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const [existingBot, setExistingBot] = useState<ExistingBot | null>(null);
  const [existingBotNotice, setExistingBotNotice] = useState<string | null>(null);
  const choiceReturnFocusRef = useRef<HTMLElement | null>(null);
  const addBotButtonRef = useRef<HTMLButtonElement>(null);
  const openMeetingButtonRef = useRef<HTMLButtonElement>(null);
  const focusOpenMeetingRef = useRef(false);

  // After a refused confirmation, Add another bot may disappear and Open
  // meeting is disabled until the request settles. Move focus once it can.
  useEffect(() => {
    if (!focusOpenMeetingRef.current || state === "saving" || !existingBot) return;
    focusOpenMeetingRef.current = false;
    openMeetingButtonRef.current?.focus();
  }, [existingBot, existingBotNotice, state]);

  function showNotice(title: string, text: string) {
    setState("notice");
    setMessageTitle(title);
    setMessage(text);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const meetingUrl = String(formData.get("meeting-link") ?? "").trim();

    if (!meetingUrl) {
      setState("error");
      setMessage("Enter a Google Meet or Zoom link");
      return;
    }

    await scheduleMeeting(meetingUrl);
  }

  async function scheduleMeeting(
    meetingUrl: string,
    choice: MeetingDestination = {},
    bot: MeetingBotChoice | null = selectedBot,
  ) {
    const isConfirmingChoice = Object.keys(choice).length > 0;
    const shownBot = existingBot;
    setState("saving");
    setMessage(null);
    setMessageTitle(null);
    setSignInRequired(false);
    setChoiceError(null);

    try {
      const response = await fetch("/api/meetings/link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ meetingUrl, showExistingBot: true, ...choice, ...(bot ? { teamId: bot.teamId, organizationDomain: bot.organizationDomain } : {}) }),
      });

      if (response.status === 401) {
        setSignInRequired(true);
        if (isConfirmingChoice) {
          setState("idle");
          setChoiceError("Your session expired. Sign in, then try again.");
        } else {
          setState("error");
          setMessage("Sign in to schedule a meeting bot");
        }
        return;
      }

      const responseBody = (await response.json().catch(() => null)) as {
        code?: unknown;
        error?: unknown;
        activeBot?: unknown;
        meetingId?: unknown;
        potentialMeetings?: unknown;
        botChoices?: MeetingBotChoice[];
        status?: unknown;
      } | null;

      if (response.status === 409 && responseBody?.code === "bot_organization_required" && responseBody.botChoices?.length) {
        choiceReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPendingMeetingUrl(meetingUrl);
        setPendingDestination(choice);
        setBotChoices(responseBody.botChoices);
        setState("idle");
        return;
      }

      if (response.status === 409 && responseBody?.code === "existing_meeting_bot") {
        const active = parseExistingBot(responseBody.activeBot);
        if (active) {
          setPotentialMeetings([]);
          setPendingChoiceId(null);
          setPendingMeetingUrl(meetingUrl);
          if (choice.confirmAdditionalBotFor && shownBot) {
            setExistingBotNotice(describeExistingBotChange(shownBot, active));
            focusOpenMeetingRef.current = true;
          } else {
            setExistingBotNotice(null);
          }
          setExistingBot(active);
          setState("idle");
          return;
        }
      }

      if (response.status === 409 && responseBody?.code === "existing_bot_ended" &&
          typeof responseBody.error === "string") {
        setExistingBot(null);
        setExistingBotNotice(null);
        showNotice("Other bot left", responseBody.error);
        return;
      }

      if (response.status === 409 && typeof responseBody?.error === "string") {
        if (isConfirmingChoice) {
          setState("idle");
          setChoiceError(responseBody.error);
        } else if (responseBody.code === "meeting_bot_busy") {
          showNotice("Try again shortly", responseBody.error);
        } else if (responseBody.code === "existing_meeting_bot_private") {
          showNotice("Meeting not shared", responseBody.error);
        } else {
          setState("error");
          setMessage(responseBody.error);
        }
        return;
      }

      const detectedMeetings = parsePotentialMeetings(
        responseBody?.potentialMeetings,
      );

      if (
        response.status === 409 &&
        responseBody?.code === "potential_meetings_detected" &&
        detectedMeetings.length > 0
      ) {
        choiceReturnFocusRef.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        setPendingMeetingUrl(meetingUrl);
        setPotentialMeetings(detectedMeetings);
        setPendingChoiceId(null);
        setState("idle");
        return;
      }

      if (!response.ok) {
        if (
          response.status === 402 &&
          typeof responseBody?.error === "string"
        ) {
          if (isConfirmingChoice) {
            setChoiceError(responseBody.error);
            setState("idle");
          } else {
            setState("error");
            setMessage(responseBody.error);
          }
          return;
        }

        if (
          typeof responseBody?.error === "string" &&
          responseBody.error.toLowerCase().includes("join")
        ) {
          setState("error");
          setMessage("Bot could not join. Try again.");
          if (isConfirmingChoice) {
            setChoiceError("Bot could not join. Try again.");
            setState("idle");
          }
          return;
        }

        throw new Error("Meeting bot request failed");
      }

      if (responseBody?.status === "joining") {
        setState("joining");
        setMessage("The bot should appear within about 30 seconds.");
      } else {
        setState("scheduled");
        setMessage("Meeting bot scheduled");
      }
      setPotentialMeetings([]);
      setExistingBot(null);
      setExistingBotNotice(null);
      setSelectedBot(null);
      setPendingChoiceId(null);
      if (typeof responseBody?.meetingId === "string" && responseBody.meetingId) {
        router.push(`/meetings/${encodeURIComponent(responseBody.meetingId)}`);
      }
    } catch {
      if (isConfirmingChoice) {
        setState("idle");
        setChoiceError("Meeting bot could not be scheduled. Try again.");
        setPendingChoiceId(null);
      } else {
        setState("error");
        setMessage("Meeting bot could not be scheduled");
      }
    }
  }

  function mergePotentialMeeting(potentialMeeting: MeetingChoice) {
    setPendingChoiceId(`${potentialMeeting.kind}:${potentialMeeting.id}`);
    void scheduleMeeting(
      pendingMeetingUrl,
      potentialMeeting.kind === "calendar"
        ? { calendarEventId: potentialMeeting.id }
        : { recoveryMeetingId: potentialMeeting.id },
    );
  }

  function keepMeetingSeparate() {
    setPendingChoiceId("new");
    void scheduleMeeting(pendingMeetingUrl, { createSeparateMeeting: true });
  }

  return (
    <div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="meeting-link">Meeting link</Label>
            <Input
              id="meeting-link"
              name="meeting-link"
              type="url"
              placeholder="https://meet.google.com/example"
              className="min-h-11 bg-background"
              aria-invalid={state === "error"}
            />
          </div>
          {selectedBot ? <div className="flex items-center gap-2 text-sm">
            <span>{selectedBot.botName}</span>
            <Button type="button" variant="ghost" size="sm" disabled={state === "saving"} onClick={() => {
              setSelectedBot(null); setMessage(null); setState("idle");
            }}>Change bot</Button>
          </div> : null}
          <Button
            ref={addBotButtonRef}
            type="submit"
            disabled={state === "saving"}
            className="min-h-11 w-fit"
            variant="ink"
          >
            <CalendarPlus data-icon="inline-start" />
            {state === "saving" ? "Checking meeting" : "Add meeting bot"}
          </Button>
            {message ? (
            <Alert
              role={state === "scheduled" || state === "joining" ? "status" : "alert"}
              variant={state === "error" ? "destructive" : "default"}
            >
              {state === "error" || state === "notice" ? <AlertCircle /> : <CheckCircle2 />}
              <AlertTitle>
                {state === "notice" && messageTitle
                  ? messageTitle
                  : state === "error"
                    ? message?.startsWith("Bot could not join")
                      ? "Bot could not join"
                      : "Meeting not scheduled"
                    : state === "joining"
                      ? "Bot joining"
                      : "Bot scheduled"}
              </AlertTitle>
              <AlertDescription>
                {message}
                {signInRequired ? (
                  <>
                    {" "}
                    <a href="/auth/sign-in">Sign in</a>
                  </>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}
        </form>
      <Dialog
        open={existingBot !== null}
        onOpenChange={(open) => {
          if (!open && state !== "saving") {
            setExistingBot(null);
            setExistingBotNotice(null);
            focusOpenMeetingRef.current = false;
            setChoiceError(null);
          }
        }}
      >
        {existingBot ? (
          <DialogContent initialFocus={openMeetingButtonRef} finalFocus={addBotButtonRef}>
            <DialogTitle>This call already has a bot</DialogTitle>
            {/* The description carries the status, access, and whether another
                bot is possible, so screen readers hear the separate recording
                consequence before reaching Add another bot. */}
            <DialogDescription className="mt-1 space-y-1" render={<div />}>
              <p className="font-medium text-foreground">{existingBotMessages[existingBot.status]}</p>
              <p>{existingBotAccessMessages[existingBot.access]}</p>
              {existingBot.canAddAnother ? (
                <p>Adding another bot creates a separate recording of the same call.</p>
              ) : existingBot.addAnotherUnavailable ? (
                <p>{addAnotherUnavailableMessages[existingBot.addAnotherUnavailable]}</p>
              ) : null}
            </DialogDescription>

            {/* Mounted with the dialog so a refused confirmation is announced. */}
            <p
              aria-atomic="true"
              aria-live="polite"
              className={existingBotNotice ? "mt-3 text-sm font-medium text-foreground" : "sr-only"}
              role="status"
            >
              {existingBotNotice}
            </p>
            {choiceError ? (
              <Alert className="mt-3" role="alert" variant="destructive">
                <AlertCircle aria-hidden="true" />
                <AlertDescription>
                  {choiceError}
                  {signInRequired ? <> <a href="/auth/sign-in">Sign in</a></> : null}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <DialogClose
                className={buttonVariants({ variant: "ghost", className: "min-h-11" })}
                type="button"
                disabled={state === "saving"}
              >
                Cancel
              </DialogClose>
              {existingBot.canAddAnother ? (
                <Button
                  className="min-h-11"
                  data-telemetry-action="meeting_add_another_bot"
                  disabled={state === "saving"}
                  onClick={() => void scheduleMeeting(pendingMeetingUrl, {
                    confirmAdditionalBotFor: existingBot.meetingId,
                  })}
                  type="button"
                  variant="outline"
                >
                  {state === "saving" ? "Adding bot" : "Add another bot"}
                </Button>
              ) : null}
              <Button
                ref={openMeetingButtonRef}
                className="min-h-11"
                data-telemetry-action="meeting_open_existing_bot"
                disabled={state === "saving"}
                onClick={() => router.push(`/meetings/${encodeURIComponent(existingBot.meetingId)}`)}
                type="button"
                variant="ink"
              >
                Open meeting
              </Button>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
      <Dialog open={botChoices.length > 0} onOpenChange={(open) => {
        if (!open) { setBotChoices([]); setSelectedBot(null); }
      }}>
        {botChoices.length ? <DialogContent finalFocus={choiceReturnFocusRef}>
          <DialogTitle>Which bot should join?</DialogTitle>
          <DialogDescription>Choose the organization for this meeting.</DialogDescription>
          <div className="space-y-2">
            {botChoices.map((bot) => <button
              className="flex min-h-16 w-full flex-col rounded-lg border bg-background px-3 py-2 text-left hover:border-primary focus-visible:ring-3 focus-visible:ring-ring/50"
              key={`${bot.teamId}:${bot.organizationDomain}`}
              type="button"
              onClick={() => {
                setSelectedBot(bot); setBotChoices([]);
                void scheduleMeeting(pendingMeetingUrl, pendingDestination, bot);
              }}
            >
              <span className="font-medium">{bot.botName}</span>
              <span className="text-sm text-muted-foreground">{bot.teamName}{bot.organizationDomain ? ` · ${bot.organizationDomain}` : ""}</span>
            </button>)}
          </div>
          <DialogClose className={buttonVariants({ variant: "ghost" })}>Cancel</DialogClose>
        </DialogContent> : null}
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!open && state !== "saving") {
            setPotentialMeetings([]);
            setSelectedBot(null);
            setPendingChoiceId(null);
            setChoiceError(null);
          }
        }}
        open={potentialMeetings.length > 0}
      >
        {potentialMeetings.length > 0 ? (
          <DialogContent
            className="flex max-h-[calc(100dvh-2rem)] max-w-lg flex-col overflow-hidden p-0"
            finalFocus={choiceReturnFocusRef}
          >
            <div className="px-5 pt-5 pb-4">
              <DialogTitle>Which meeting uses this link?</DialogTitle>
              <DialogDescription className="mt-2">
                Choose a nearby meeting to update, or keep this meeting
                separate.
              </DialogDescription>
            </div>

            <div className="min-h-0 space-y-2 overflow-y-auto border-y bg-muted/20 px-5 py-4">
              {potentialMeetings.map((meeting) => {
                const value = `${meeting.kind}:${meeting.id}`;

                return (
                  <button
                    aria-label={`${getMeetingActionLabel(meeting.action)} for ${meeting.title}, ${getMeetingTimingLabel(meeting.timing)}, ${formatMeetingTimeRange(meeting)}`}
                    className="group flex min-h-16 w-full items-center gap-3 rounded-lg border bg-background px-3 py-2.5 text-left outline-none transition-colors hover:border-primary/45 hover:bg-primary/5 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60"
                    disabled={state === "saving"}
                    key={value}
                    onClick={() => mergePotentialMeeting(meeting)}
                    type="button"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {getMeetingTimingLabel(meeting.timing)}
                      </span>
                      <span className="mt-0.5 line-clamp-2 block font-medium leading-snug">
                        {meeting.title}
                      </span>
                      <span className="mt-1 block text-sm text-muted-foreground tabular-nums">
                        {formatMeetingTimeRange(meeting)}
                      </span>
                    </span>
                    <span className="shrink-0 text-sm font-medium text-primary">
                      {state === "saving" && pendingChoiceId === value
                        ? "Adding bot"
                        : getMeetingActionLabel(meeting.action)}
                    </span>
                  </button>
                );
              })}
            </div>

            {choiceError ? (
              <div className="px-5 pb-4">
                <Alert role="alert" variant="destructive">
                  <AlertCircle />
                  <AlertTitle>Meeting bot unavailable</AlertTitle>
                  <AlertDescription>
                    {choiceError}
                    {signInRequired ? (
                      <>
                        {" "}
                        <a href="/auth/sign-in">Sign in</a>
                      </>
                    ) : null}
                  </AlertDescription>
                </Alert>
              </div>
            ) : null}

            <div className="flex flex-col-reverse gap-2 px-5 py-4 sm:flex-row sm:justify-end">
              <DialogClose
                className={buttonVariants({
                  className: "min-h-11",
                  variant: "ghost",
                })}
                disabled={state === "saving"}
                type="button"
              >
                Cancel
              </DialogClose>
              <Button
                className="min-h-11"
                disabled={state === "saving"}
                onClick={keepMeetingSeparate}
                variant="outline"
                type="button"
              >
                {state === "saving" && pendingChoiceId === "new"
                  ? "Creating meeting"
                  : "Keep separate"}
              </Button>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

function formatMeetingTimeRange(meeting: MeetingChoice) {
  const start = new Date(meeting.startedAt);
  const end = meeting.endedAt ? new Date(meeting.endedAt) : null;

  if (Number.isNaN(start.getTime())) {
    return "Time unavailable";
  }

  const startLabel = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(start);

  if (!end || Number.isNaN(end.getTime())) {
    return startLabel;
  }

  const endLabel = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
  }).format(end);

  return `${startLabel} to ${endLabel}`;
}

function getMeetingTimingLabel(timing: MeetingChoice["timing"]) {
  return timing === "past"
    ? "Previous"
    : timing === "current"
      ? "Happening now"
      : "Next";
}

function getMeetingActionLabel(action: MeetingChoice["action"]) {
  return action === "resume"
    ? "Continue recording"
    : action === "join"
      ? "Add bot now"
      : "Schedule bot";
}

function parsePotentialMeetings(value: unknown): MeetingChoice[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }

    const candidate = entry as Record<string, unknown>;

    return typeof candidate.id === "string" &&
      (candidate.action === "join" ||
        candidate.action === "resume" ||
        candidate.action === "schedule") &&
      (candidate.kind === "calendar" || candidate.kind === "recent") &&
      (candidate.endedAt === null || typeof candidate.endedAt === "string") &&
      typeof candidate.startedAt === "string" &&
      (candidate.timing === "current" ||
        candidate.timing === "future" ||
        candidate.timing === "past") &&
      typeof candidate.title === "string"
      ? [candidate as MeetingChoice]
      : [];
  });
}
