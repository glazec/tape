"use client";

import { FormEvent, useEffect, useState } from "react";
import { z } from "zod";
import {
  CircleAlert as AlertCircle,
  BuildingOffice as Building2,
  CircleCheck as CheckCircle2,
  Send,
  Share2,
  UserRound,
  Users,
  X,
} from "kubai-icons-react/line";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { Label } from "@/components/ui/label";
import type {
  MeetingAccessPerson,
  ShareRecipient,
} from "@/lib/meeting-queries";
import type {
  ActiveMeetingShare,
  MeetingShareScope,
} from "@/lib/meeting-share-service";
import { captureClientAction } from "@/lib/telemetry/client";

type ShareAudienceOption = {
  memberCount: number;
  name: string;
};

type ShareDialogProps = {
  allowRelated?: boolean;
  canRemoveAccess?: boolean;
  customAudience?: ShareAudienceOption | null;
  initialAccessPeople?: MeetingAccessPerson[];
  initialShares?: ActiveMeetingShare[];
  instanceId: string;
  meetingId: string;
  teamMembers: ShareRecipient[];
};

type ShareState = "idle" | "loading" | "success" | "error" | "series-error";

const recipientAddress = z.email().max(320);

function shareError(status?: number, detail?: string) {
  switch (status) {
    case 401:
      return "Sign in again to share this meeting.";
    case 403:
    case 404:
      return "You may no longer have access. Ask the meeting owner to check your permissions.";
    case 409:
      return "The owner removed this person’s access. Ask the owner to restore it.";
    case 400:
      return detail ?? "Check the recipient and sharing options.";
    case 429:
      return "Too many requests. Wait a moment before trying again.";
    default:
      return detail ? `${detail} Try again in a moment.` : "Could not share right now. Try again.";
  }
}

type SharePreview = {
  meetingId: string;
  email: string;
  meetingCount: number;
  meetings: Array<{ id: string; title: string }>;
};

type ShareRecipientOption = {
  description: string;
  kind: "organization" | "person" | "team_group";
  label: string;
  value: string;
};

function shouldPreserveRecipientDraft({
  currentValue,
  event,
  nextValue,
  reason,
}: {
  currentValue: string;
  event: Event;
  nextValue: string;
  reason: string;
}) {
  const isTextInputEvent =
    typeof InputEvent !== "undefined" && event instanceof InputEvent;

  return (
    currentValue.trim() !== "" &&
    nextValue === "" &&
    reason === "input-clear" &&
    !isTextInputEvent
  );
}

/**
 * Sharing is an occasional action, so the meeting page keeps it behind one
 * button instead of a permanent side panel competing with the transcript.
 */
export function MeetingShareButton({
  note,
  ...props
}: ShareDialogProps & { note?: string }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        data-telemetry-action="meeting_share_opened"
        onClick={() => setOpen(true)}
        size="sm"
        type="button"
        variant="outline"
      >
        <Share2 data-icon="inline-start" />
        Share
      </Button>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogContent
          aria-labelledby={`${props.instanceId}-share-title`}
          className="max-w-md border-0 bg-transparent p-0 shadow-xl max-sm:max-h-[calc(var(--tape-visible-height,100dvh)-0.5rem)] max-sm:overscroll-contain"
        >
          <ShareDialog {...props} />
          {note ? (
            <p className="mt-2 rounded-lg bg-background px-4 py-3 text-xs leading-5 text-muted-foreground">
              {note}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ShareDialog({
  allowRelated = true,
  canRemoveAccess = true,
  customAudience = null,
  initialAccessPeople = [],
  instanceId,
  initialShares = [],
  meetingId,
  teamMembers,
}: ShareDialogProps) {
  const [accessPeople, setAccessPeople] = useState(initialAccessPeople);
  const [email, setEmail] = useState("");
  const [scope, setScope] = useState<MeetingShareScope>("single");
  const [state, setState] = useState<ShareState>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<SharePreview | null>(null);
  const [shares, setShares] = useState<ActiveMeetingShare[]>(initialShares);
  const [listState, setListState] = useState<"idle" | "loading" | "error">("idle");
  const busy = state === "loading" || listState === "loading";
  const encodedMeetingId = encodeURIComponent(meetingId);
  const titleId = `${instanceId}-share-title`;
  const emailId = `${instanceId}-share-email`;

  useEffect(() => {
    if (state !== "success" || !message) {
      return;
    }

    const timeout = window.setTimeout(() => setMessage(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [message, state]);

  async function loadShares() {
    setListState("loading");
    try {
      const response = await fetch(`/api/meetings/${encodedMeetingId}/share`);
      const body = response.ok ? await response.json() : null;
      if (!Array.isArray(body?.shares)) {
        setListState("error");
        return;
      }
      setShares(body.shares);
      setListState("idle");
    } catch {
      setListState("error");
    }
  }

  async function submitShare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const submittedRecipient = getSubmittedRecipient(
      event.currentTarget,
      email,
    );

    setEmail(submittedRecipient);
    const audience = getSelectedAudience(submittedRecipient, customAudience);

    if (audience) {
      captureClientAction("meeting_share_requested");
      await requestAudience(audience);
      return;
    }

    if (!recipientAddress.safeParse(submittedRecipient.trim()).success) {
      setState("error");
      setMessage("Enter a valid email address or choose a colleague or group from the list.");
      return;
    }
    captureClientAction("meeting_share_requested");
    await requestShare(scope === "related", submittedRecipient);
  }

  async function requestShare(previewOnly: boolean, recipientEmail = email, targetId = meetingId): Promise<void> {
    setState("loading");
    setMessage(null);

    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(targetId)}/share`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: recipientEmail.trim(),
          includeRelated: scope === "related",
          preview: previewOnly,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        email?: string;
        code?: string;
        error?: string;
        calendarMeetingId?: string;
        futureMeetings?: boolean;
        meetingCount?: number;
        meetings?: Array<{ id: string; title: string }>;
        pending?: boolean;
      } | null;

      if (response.ok && previewOnly && targetId === meetingId && body?.calendarMeetingId && body.calendarMeetingId !== meetingId) {
        return requestShare(true, recipientEmail, body.calendarMeetingId);
      }

      if (!response.ok || !body?.email) {
        captureClientAction("meeting_share_failed");
        if (scope === "related" && (response.status === 403 || body?.code === "series_unavailable")) {
          setPreview(null);
          setState("series-error");
          setMessage(response.status === 403
            ? "Only the meeting owner or a workspace administrator can share the whole series."
            : "We couldn’t identify a single calendar series for this meeting.");
          return;
        }
        setState("error");
        setMessage(shareError(response.status, body?.error));
        return;
      }

      if (previewOnly) {
        captureClientAction("meeting_share_previewed");
        setPreview({
          meetingId: targetId,
          email: body.email,
          meetingCount: body.meetingCount ?? 1,
          meetings: body.meetings ?? [],
        });
        setState("idle");
        return;
      }

      const copied = await copyMeetingLink(targetId);
      setPreview(null);
      captureClientAction("meeting_share_completed");
      setState("success");
      setEmail("");
      const shareMessage =
        body.futureMeetings
          ? `Shared ${body.meetingCount ?? 1} meetings. Future related meetings are included.`
          : body.pending
            ? `Invite saved for ${body.email}.`
            : `Shared with ${body.email}.`;
      setMessage(
        `${shareMessage} ${copied ? "Meeting link copied." : "Could not copy the meeting link."}`,
      );
      await loadShares();
    } catch {
      captureClientAction("meeting_share_failed");
      setState("error");
      setMessage(shareError());
    }
  }

  async function removeRecipient(recipientEmail: string) {
    setState("loading");
    setMessage(null);

    const relatedShareIds = shares
      .filter(
        (share) =>
          share.email === recipientEmail && share.scope === "related",
      )
      .map((share) => share.id);

    for (const shareId of relatedShareIds) {
      const policyResponse = await fetch(
        `/api/meetings/${encodedMeetingId}/share?shareId=${encodeURIComponent(shareId)}`,
        { method: "DELETE" },
      ).catch(() => null);
      const policyBody = (await policyResponse?.json().catch(() => null)) as {
        error?: string;
      } | null;

      if (!policyResponse?.ok) {
        setState("error");
        setMessage(
          policyResponse?.status === 401
            ? "Sign in to manage access."
            : policyBody?.error ??
                "Could not remove access right now. Try again.",
        );
        return;
      }
    }

    const response = await fetch(
      `/api/meetings/${encodedMeetingId}/share?email=${encodeURIComponent(recipientEmail)}`,
      { method: "DELETE" },
    ).catch(() => null);
    const body = (await response?.json().catch(() => null)) as {
      error?: string;
    } | null;

    if (!response?.ok) {
      captureClientAction("meeting_access_removal_failed");
      setState("error");
      setMessage(
        response?.status === 401
          ? "Sign in to manage access."
          : body?.error ?? "Could not remove access right now. Try again.",
      );
      return;
    }

    setAccessPeople((people) =>
      people.filter((person) => person.email !== recipientEmail),
    );
    setShares((currentShares) =>
      currentShares.filter((share) => share.email !== recipientEmail),
    );
    setState("success");
    captureClientAction("meeting_access_removed");
    setMessage("Access removed.");
    await loadShares();
  }

  async function requestAudience(audience: "organization" | "team_group") {
    setState("loading");
    setMessage(null);

    const response = await fetch(`/api/meetings/${encodedMeetingId}/share`, {
      body: JSON.stringify({ audience }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }).catch(() => null);
    const body = (await response?.json().catch(() => null)) as {
      error?: string;
      recipientCount?: number;
    } | null;

    if (!response?.ok || typeof body?.recipientCount !== "number") {
      captureClientAction("meeting_share_failed");
      setState("error");
      setMessage(shareError(response?.status, body?.error));
      return;
    }

    const copied = await copyMeetingLink(meetingId);
    captureClientAction("meeting_share_completed");
    setState("success");
    setEmail("");
    setScope("single");
    const shareMessage =
      audience === "organization"
        ? `Shared with ${body?.recipientCount ?? 0} organization members.`
        : `Shared with ${body?.recipientCount ?? customAudience?.memberCount ?? 0} ${customAudience?.name ?? "group"} members.`;
    setMessage(
      `${shareMessage} ${copied ? "Meeting link copied." : "Could not copy the meeting link."}`,
    );
    await loadShares();
  }

  const peopleWithAccess = buildPeopleWithAccess({
    accessPeople,
    shares,
    teamMembers,
  });
  const selectedAudience = getSelectedAudience(email, customAudience);
  const recipientOptions = buildRecipientOptions(
    teamMembers,
    customAudience,
    email,
  );
  const selectedRecipient =
    recipientOptions.find(
      (option) => option.value.toLowerCase() === email.trim().toLowerCase(),
    ) ?? null;

  return (
    <Card aria-labelledby={titleId} size="sm">
      <CardHeader>
        <CardTitle id={titleId}>Share</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {preview ? (
          <SharePreviewPanel
            busy={busy}
            onBack={() => {
              setPreview(null);
              setMessage(null);
              setState("idle");
            }}
            calendarSeriesOnly={preview.meetingId !== meetingId}
            onConfirm={() => void requestShare(false, preview.email, preview.meetingId)}
            preview={preview}
          />
        ) : (
          <form className="flex flex-col gap-3" onSubmit={submitShare}>
            <div className="flex flex-col gap-2">
              <Label htmlFor={emailId}>Colleague or group</Label>
              <Combobox
                autoHighlight
                disabled={busy}
                filter={(option, query) =>
                  [option.value, option.label, option.description].some(
                    (text) =>
                      text.toLowerCase().includes(query.trim().toLowerCase()),
                  )
                }
                inputValue={email}
                isItemEqualToValue={(option, value) =>
                  option.value === value.value
                }
                items={recipientOptions}
                itemToStringLabel={(option) => option.value}
                itemToStringValue={(option) => option.value}
                onInputValueChange={(value, eventDetails) => {
                  if (
                    shouldPreserveRecipientDraft({
                      currentValue: email,
                      event: eventDetails.event,
                      nextValue: value,
                      reason: eventDetails.reason,
                    })
                  ) {
                    return;
                  }

                  setEmail(value);
                  setState("idle");
                  setMessage(null);
                }}
                onValueChange={(option) => {
                  if (option) {
                    setEmail(option.value);
                    setState("idle");
                    setMessage(null);
                  }
                }}
                value={selectedRecipient}
              >
                <ComboboxInput
                  autoComplete="off"
                  className="h-10"
                  id={emailId}
                  name="email"
                  placeholder={
                    customAudience
                      ? `Email, whole organization, or ${customAudience.name}`
                      : "Email or whole organization"
                  }
                  required
                />
                <ComboboxContent>
                  <ComboboxEmpty>
                    No matching colleague or group. You can still share with
                    this email.
                  </ComboboxEmpty>
                  <ComboboxList className="max-sm:max-h-[min(9rem,var(--available-height),calc(var(--tape-visible-height,100dvh)*0.35))]">
                    {(option: ShareRecipientOption) => (
                      <ComboboxItem key={option.value} value={option}>
                        <RecipientOptionIcon kind={option.kind} />
                        <span className="min-w-0">
                          <span className="block truncate font-medium">
                            {option.label}
                          </span>
                          <span className="block whitespace-normal text-xs leading-4 text-muted-foreground">
                            {option.description}
                          </span>
                        </span>
                      </ComboboxItem>
                    )}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            </div>

            {!selectedAudience && allowRelated ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2.5 text-sm">
                <input
                  checked={scope === "related"}
                  disabled={busy}
                  className="size-4"
                  onChange={(event) => {
                    setScope(
                      event.currentTarget.checked ? "related" : "single",
                    );
                    setMessage(null);
                    setState("idle");
                  }}
                  type="checkbox"
                />
                <span>Include past and future related meetings</span>
              </label>
            ) : null}

            <Button
              className="min-h-10 w-full"
              data-telemetry-action="meeting_share_submitted"
              disabled={busy}
              type="submit"
            >
              <Send data-icon="inline-start" />
              {state === "loading"
                ? "Working…"
                : !selectedAudience && scope === "related"
                  ? "Review share"
                  : "Share meeting"}
            </Button>
          </form>
        )}

        {message ? (
          state === "success" ? (
            <ShareToast message={message} />
          ) : (
            <ShareMessage message={message} state={state} />
          )
        ) : null}

        {state === "series-error" ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setScope("single");
              setState("idle");
              setMessage(null);
            }}
          >
            Use this meeting only
          </Button>
        ) : null}

        <div className="border-t pt-3">
          {listState === "error" ? (
            <div role="alert" className="mb-2 flex items-center justify-between gap-2 text-xs">
              The access list may be out of date.
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void loadShares()}>
                Refresh list
              </Button>
            </div>
          ) : null}
          <p className="text-xs font-medium text-muted-foreground">
            Participants and recipients · {peopleWithAccess.length}
          </p>
          {peopleWithAccess.length > 0 ? (
            <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto">
              {peopleWithAccess.map((person) => (
                <li
                  className="flex items-center justify-between gap-3 rounded-lg bg-muted/60 px-3 py-2"
                  key={person.email}
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {person.name ?? person.email}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {person.name ? `${person.email} · ` : ""}
                      {person.detail}
                    </p>
                  </div>
                  {canRemoveAccess ? (
                    <Button
                      aria-label={`Remove ${person.email}`}
                      disabled={busy}
                      data-telemetry-action="meeting_access_remove_clicked"
                      onClick={() => void removeRecipient(person.email)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <X />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              No additional recipients have been added.
            </p>
          )}
        </div>

        <p className="text-xs leading-5 text-muted-foreground">
          Workspace administrators retain access to this meeting.
        </p>
        <p className="text-xs leading-5 text-muted-foreground">
          {canRemoveAccess
            ? "Eligible internal participants receive access automatically. Remove access above or share manually with external guests."
            : "Eligible internal participants receive access automatically. Share manually with external guests."}
        </p>
      </CardContent>
    </Card>
  );
}

async function copyMeetingLink(meetingId: string) {
  if (!navigator.clipboard?.writeText) {
    return false;
  }

  const meetingUrl = new URL(
    `/meetings/${encodeURIComponent(meetingId)}`,
    window.location.origin,
  ).toString();

  try {
    await navigator.clipboard.writeText(meetingUrl);
    return true;
  } catch {
    return false;
  }
}

function buildPeopleWithAccess({
  accessPeople,
  shares,
  teamMembers,
}: {
  accessPeople: MeetingAccessPerson[];
  shares: ActiveMeetingShare[];
  teamMembers: ShareRecipient[];
}) {
  const people = new Map<
    string,
    { detail: string; email: string; name: string | null }
  >();
  const knownPeople = new Map(
    teamMembers.map((person) => [person.email, person]),
  );

  for (const person of accessPeople) {
    people.set(person.email, { ...person, detail: "Meeting participant" });
  }

  for (const share of shares) {
    const knownPerson = knownPeople.get(share.email);

    people.set(share.email, {
      detail: share.pending
        ? "Invite pending"
        : share.scope === "related"
          ? "Related meetings"
          : "This meeting",
      email: share.email,
      name: knownPerson?.name ?? people.get(share.email)?.name ?? null,
    });
  }

  return Array.from(people.values()).sort((left, right) =>
    (left.name ?? left.email).localeCompare(right.name ?? right.email),
  );
}

function getSelectedAudience(
  value: string,
  customAudience: ShareAudienceOption | null,
): "organization" | "team_group" | null {
  const normalizedValue = value.trim().toLowerCase();

  if (
    normalizedValue === "whole organization" ||
    normalizedValue === "organization"
  ) {
    return "organization";
  }

  if (
    customAudience &&
    normalizedValue === customAudience.name.trim().toLowerCase()
  ) {
    return "team_group";
  }

  return null;
}

function getSubmittedRecipient(form: HTMLFormElement, fallback: string) {
  const submitted = new FormData(form).get("email");

  return typeof submitted === "string" && submitted.trim()
    ? submitted
    : fallback;
}

function buildRecipientOptions(
  teamMembers: ShareRecipient[],
  customAudience: ShareAudienceOption | null,
  draft: string,
): ShareRecipientOption[] {
  const address = draft.trim().toLowerCase();
  return [
    ...(recipientAddress.safeParse(address).success &&
    !teamMembers.some((member) => member.email.toLowerCase() === address)
      ? [{
          description: "Anyone with this email can sign in to view",
          kind: "person" as const,
          label: `Share with ${address}`,
          value: address,
        }]
      : []),
    {
      description: "Everyone in this workspace",
      kind: "organization",
      label: "Whole organization",
      value: "Whole organization",
    },
    ...(customAudience
      ? [
          {
            description: `${customAudience.memberCount} configured members`,
            kind: "team_group" as const,
            label: customAudience.name,
            value: customAudience.name,
          },
        ]
      : []),
    ...teamMembers.map((member) => ({
      description: member.organization
        ? `${member.email} · ${member.organization}`
        : member.email,
      kind: "person" as const,
      label: member.name ?? member.email,
      value: member.email,
    })),
  ];
}

function RecipientOptionIcon({
  kind,
}: {
  kind: ShareRecipientOption["kind"];
}) {
  const className = "mt-0.5 size-4 shrink-0 text-muted-foreground";

  if (kind === "organization") {
    return <Building2 className={className} />;
  }

  if (kind === "team_group") {
    return <Users className={className} />;
  }

  return <UserRound className={className} />;
}

function SharePreviewPanel({
  busy,
  calendarSeriesOnly,
  onBack,
  onConfirm,
  preview,
}: {
  busy: boolean;
  calendarSeriesOnly: boolean;
  onBack: () => void;
  onConfirm: () => void;
  preview: SharePreview;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="text-sm font-semibold">
          Share {preview.meetingCount} meeting{preview.meetingCount === 1 ? "" : "s"}?
        </p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {calendarSeriesOnly && "You are sharing the calendar series. This manual recording has separate access. "}
          Future related meetings will also be shared with {preview.email}.
        </p>
      </div>
      {preview.meetings.length > 0 ? (
        <ul className="max-h-36 space-y-1 overflow-y-auto rounded-lg bg-muted/60 p-3 text-xs">
          {preview.meetings.map((meeting) => (
            <li className="truncate" key={meeting.id}>
              {meeting.title}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <Button
          data-telemetry-action="meeting_share_preview_cancelled"
          disabled={busy}
          onClick={onBack}
          type="button"
          variant="outline"
        >
          Back
        </Button>
        <Button
          data-telemetry-action="meeting_share_confirmed"
          disabled={busy}
          onClick={onConfirm}
          type="button"
        >
          {busy ? "Sharing…" : "Confirm"}
        </Button>
      </div>
    </div>
  );
}

function ShareMessage({
  message,
  state,
}: {
  message: string;
  state: ShareState;
}) {
  const failed = state === "error" || state === "series-error";

  return (
    <div
      aria-live="polite"
      className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs leading-5 ${
        failed
          ? "bg-destructive/10 text-destructive"
          : "bg-muted text-foreground"
      }`}
      role={failed ? "alert" : "status"}
    >
      {failed ? (
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
      ) : (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
      )}
      <span>{message}</span>
    </div>
  );
}

function ShareToast({ message }: { message: string }) {
  return (
    <div
      aria-live="polite"
      className="fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] items-start gap-2 rounded-lg bg-card px-4 py-3 text-sm text-card-foreground shadow-lg ring-1 ring-border sm:min-w-80"
      role="status"
    >
      <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
      <span>{message}</span>
    </div>
  );
}
