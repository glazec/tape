import { createHash } from "node:crypto";
import type { meetings } from "@/db/schema";
import { normalizeEmail } from "@/lib/access";
import { getExcludedCalendarEventKind } from "@/lib/calendar-event-filter";
import { detectMeetingPlatform, type MeetingLinkPlatform } from "@/lib/meeting-links";
import { buildSmartMeetingTitle } from "@/lib/meeting-intelligence";

export type CalendarConnection = {
  id: string;
  teamId: string;
  userId: string;
  accountEmail?: string | null;
  autoJoinEnabled: boolean;
  creditLimitUsdMicros?: number | null;
  workspaceDomain?: string | null;
  workspaceName?: string | null;
};

type SyncedCalendarAttendee = {
  email: string;
  responseStatus?: string | null;
};

type CalendarEventEntryPoint = {
  entryPointType?: string | null;
  uri?: string | null;
};

export type SyncedCalendarEvent = {
  externalEventId: string;
  title: string;
  startsAt: string | Date;
  endsAt?: string | Date | null;
  attendeeEmails?: string[];
  attendees?: SyncedCalendarAttendee[];
  meetingUrl?: string | null;
  location?: string | null;
  description?: string | null;
  hangoutLink?: string | null;
  isDeleted?: boolean;
  isAllDay?: boolean;
  recallCalendarEventId?: string | null;
  recallCalendarEventDeduplicationKey?: string | null;
  recallCalendarEventBots?: Array<{
    botId: string;
    deduplicationKey: string | null;
  }>;
  conferenceData?: {
    entryPoints?: CalendarEventEntryPoint[] | null;
  } | null;
};

export type AutoJoinInput = {
  connection: CalendarConnection;
  event: SyncedCalendarEvent;
  forceBotConfigRefresh?: boolean;
  repairMode?: boolean;
  historicalRepair?: boolean;
};

type MeetingPlatform = typeof meetings.$inferSelect.platform;

export type MeetingStatus = typeof meetings.$inferSelect.status;

export type ExistingMeeting = {
  botOrganizationDomain?: string | null;
  botState?: typeof meetings.$inferSelect.botState;
  id: string;
  ownerUserId: string;
  calendarEventId?: string | null;
  linkedCalendarEventMeetingUrl?: string | null;
  linkedCalendarEventTeamMeetingKey?: string | null;
  teamMeetingKey?: string | null;
  title: string;
  titleSource: string | null;
  platform: MeetingPlatform;
  recallBotId: string | null;
  recallRecordingId: string | null;
  hasRecordingWork?: boolean;
  meetingUrl: string | null;
  meetingUrlSource?: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  status: MeetingStatus;
};

export type CalendarEventRow = {
  id: string;
  teamMeetingKey?: string | null;
};

export function hasCalendarCapture(meeting: ExistingMeeting) {
  return Boolean(
    meeting.recallRecordingId ||
      meeting.hasRecordingWork ||
      meeting.status === "recording" ||
      meeting.status === "processing" ||
      meeting.status === "ready",
  );
}

export function findCalendarMeetingUrl(event: SyncedCalendarEvent) {
  if (hasPhysicalCalendarLocation(event.location)) return null;

  const structuredCandidates = [
    event.meetingUrl,
    ...getConferenceEntryPointUris(event),
    event.hangoutLink,
  ];
  const textCandidates = [
    ...extractUrls(event.location),
    ...extractUrls(event.description),
  ];

  return (
    [...structuredCandidates, ...textCandidates].find(isSupportedMeetingUrl) ??
    structuredCandidates.find(isHttpUrl) ??
    null
  );
}

export function hasPhysicalCalendarLocation(location?: string | null) {
  if (!location?.trim()) return false;

  // A conference URL or a virtual venue label is not a physical location.
  const text = location
    .replace(/https?:\/\/[^\s<>"']+/gi, "")
    .replace(/\b(?:(?:[a-z0-9-]+\.)*zoom\.us\/j\/|meet\.google\.com\/|teams\.microsoft\.com\/)[^\s<>"']+/gi, "")
    .replace(/\b(?:online|virtual|remote|zoom|google meet|microsoft teams|teams|webex|skype)(?:\s+meeting)?\b/gi, "")
    .replace(/\b(?:meeting link|join)\b/gi, "")
    .replace(/[\s:;,().\[\]\-–—/]+/g, "");

  return text.length > 0 || /https?:\/\/(?:(?:maps\.app\.goo\.gl|maps\.google\.com|maps\.apple\.com)(?:[/?#]|$)|(?:www\.)?google\.com\/maps(?:[/?#]|$))/i.test(location);
}

export function getIgnoredCalendarEventSource(
  event: SyncedCalendarEvent,
): "luma" | "partiful" | "flight" | "reservation" | null {
  const excludedKind = getExcludedCalendarEventKind(event.title);
  if (excludedKind) {
    return excludedKind;
  }

  const urls = [
    event.meetingUrl,
    event.location,
    getCalendarImportDescriptionHeader(event.description),
    event.hangoutLink,
    ...getConferenceEntryPointUris(event),
  ].flatMap((value) => extractUrls(value));

  for (const value of urls) {
    try {
      const url = new URL(value);
      const hostname = url.hostname.toLowerCase();

      if (
        url.pathname !== "/" &&
        (matchesHostname(hostname, "luma.com") ||
          matchesHostname(hostname, "lu.ma"))
      ) {
        return "luma";
      }

      if (
        /^\/e\/[^/]+/i.test(url.pathname) &&
        matchesHostname(hostname, "partiful.com")
      ) {
        return "partiful";
      }
    } catch {
      continue;
    }
  }

  return null;
}

export function detectCalendarEventPlatform(event: SyncedCalendarEvent) {
  const meetingUrl = event.isDeleted ? null : findCalendarMeetingUrl(event);

  return meetingUrl ? detectMeetingPlatform(meetingUrl) ?? "unsupported" : "none";
}

export function getCalendarMeetingTitle(
  meeting: ExistingMeeting | null | undefined,
  calendarTitle: string,
) {
  return meeting?.titleSource === "manual" ? meeting.title : calendarTitle;
}

export function getCalendarMeetingTitleSource(
  meeting: ExistingMeeting | null | undefined,
) {
  return meeting?.titleSource === "manual" ? "manual" : "calendar";
}

export function selectCurrentMeetingOccurrence(
  existing: ExistingMeeting[],
  teamMeetingKey?: string | null,
) {
  return (
    existing.slice().sort((left, right) => {
      const exactKeyDifference =
        Number(right.teamMeetingKey === teamMeetingKey) -
        Number(left.teamMeetingKey === teamMeetingKey);

      if (teamMeetingKey && exactKeyDifference !== 0) {
        return exactKeyDifference;
      }

      return (
        (right.startedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
        (left.startedAt?.getTime() ?? Number.NEGATIVE_INFINITY)
      );
    })[0] ?? null
  );
}

export function buildTeamMeetingKey(input: {
  teamId: string;
  startsAt: Date;
  meetingUrl: string;
}) {
  return [
    `team:${input.teamId}`,
    `start:${input.startsAt.toISOString()}`,
    `url:${normalizeMeetingUrlForKey(input.meetingUrl)}`,
  ].join(":");
}

export function buildParticipantMeetingKey(input: AutoJoinInput, startsAt: Date, attendees: string[]) {
  const prefix = `team:${input.connection.teamId}:start:${startsAt.toISOString()}`;
  const account = normalizeEmail(input.connection.accountEmail ?? "");
  const title = input.event.title.trim().toLowerCase().replace(/\s+/g, " ");
  if (!title || !account || !attendees.includes(account)) {
    return `${prefix}:event:${input.event.externalEventId}`;
  }
  const guests = attendees.filter((email) => email !== account);
  const identity = JSON.stringify([input.connection.userId, title, guests]);
  return `${prefix}:guests:${createHash("sha256").update(identity).digest("hex")}`;
}

export function buildLocationMeetingKey(input: {
  teamId: string;
  startsAt: Date;
  location: string;
}) {
  return [
    `team:${input.teamId}`,
    `start:${input.startsAt.toISOString()}`,
    `location:${input.location.toLowerCase().replace(/\s+/g, " ").trim()}`,
  ].join(":");
}

function normalizeMeetingUrlForKey(meetingUrl: string) {
  try {
    const url = new URL(meetingUrl);
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    url.hash = "";
    url.pathname = url.pathname.replace(/\/$/, "");

    return url.toString().replace(/\/$/, "");
  } catch {
    return meetingUrl.trim();
  }
}

export function hasScheduledBotChange(
  meeting: ExistingMeeting,
  next: { meetingUrl: string; startsAt: Date },
) {
  return (
    meeting.meetingUrl !== next.meetingUrl ||
    meeting.startedAt?.getTime() !== next.startsAt.getTime()
  );
}

export function isMeetingOwnedByActiveSiblingCalendarEvent(input: {
  currentCalendarEventId: string;
  meeting: ExistingMeeting;
  teamMeetingKey?: string | null;
}) {
  return Boolean(
    input.teamMeetingKey &&
      input.meeting.calendarEventId &&
      input.meeting.calendarEventId !== input.currentCalendarEventId &&
      input.meeting.linkedCalendarEventTeamMeetingKey ===
        input.teamMeetingKey &&
      (input.teamMeetingKey.includes(":guests:") || isSupportedMeetingUrl(input.meeting.linkedCalendarEventMeetingUrl)),
  );
}

export function isMeetingOwnedByAnotherUser(
  meeting: ExistingMeeting,
  connectionUserId: string,
) {
  return (
    typeof meeting.ownerUserId === "string" &&
    meeting.ownerUserId !== connectionUserId
  );
}

export function hasCalendarMeetingRecordChange(
  meeting: ExistingMeeting,
  next: {
    calendarEventId: string;
    clearRecallRecordingId?: boolean;
    endedAt: Date | null;
    meetingUrl: string | null;
    platform: MeetingPlatform;
    recallBotId: string | null;
    startsAt: Date;
    teamMeetingKey?: string | null;
    title: string;
    titleSource: string;
  },
) {
  return (
    meeting.calendarEventId !== next.calendarEventId ||
    meeting.teamMeetingKey !== (next.teamMeetingKey ?? null) ||
    meeting.title !== next.title ||
    meeting.titleSource !== next.titleSource ||
    meeting.platform !== next.platform ||
    meeting.meetingUrl !== next.meetingUrl ||
    meeting.startedAt?.getTime() !== next.startsAt.getTime() ||
    (meeting.endedAt?.getTime() ?? null) !==
      (next.endedAt?.getTime() ?? null) ||
    meeting.recallBotId !== next.recallBotId ||
    (next.clearRecallRecordingId === true &&
      meeting.recallRecordingId !== null)
  );
}

export function shouldRecoverCalendarMeeting(input: {
  endsAt: Date | null;
  meeting: ExistingMeeting;
  meetingUrl: string;
  startsAt: Date;
}) {
  if (!isCalendarOccurrenceActiveOrUpcoming(input.startsAt, input.endsAt)) {
    return false;
  }

  if (input.meeting.status === "failed") {
    return true;
  }

  return (
    input.meeting.status === "missed" &&
    hasScheduledBotChange(input.meeting, {
      meetingUrl: input.meetingUrl,
      startsAt: input.startsAt,
    })
  );
}

export function shouldCreateNewRecordedMeetingOccurrence(input: {
  meeting: ExistingMeeting;
  startsAt: Date;
  endsAt: Date | null;
}) {
  const previousStart = input.meeting.startedAt?.getTime();
  const nextStart = input.startsAt.getTime();
  const now = Date.now();

  return Boolean(
    input.meeting.recallRecordingId &&
      previousStart !== undefined &&
      previousStart <= now &&
      isCalendarOccurrenceActiveOrUpcoming(input.startsAt, input.endsAt) &&
      previousStart !== nextStart,
  );
}

export function isCalendarOccurrenceActiveOrUpcoming(
  startsAt: Date,
  endsAt: Date | null,
) {
  const endTime = endsAt?.getTime() ?? startsAt.getTime() + 60 * 60 * 1000;

  return endTime > Date.now();
}

function getConferenceEntryPointUris(event: SyncedCalendarEvent) {
  return (event.conferenceData?.entryPoints ?? [])
    .filter(
      (entryPoint) =>
        !entryPoint.entryPointType || entryPoint.entryPointType === "video",
    )
    .map((entryPoint) => entryPoint.uri);
}

function extractUrls(value?: string | null) {
  const urls = new Set<string>();

  for (const match of value?.matchAll(/https?:\/\/[^\s<>"']+/g) ?? []) {
    urls.add(trimUrlPunctuation(match[0]));
  }

  for (const match of value?.matchAll(
    /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*zoom\.us\/j\/[^\s<>"']+/gi,
  ) ?? []) {
    const normalized = normalizeExtractedMeetingUrl(match[0]);

    if (normalized) {
      urls.add(normalized);
    }
  }

  return Array.from(urls);
}

function getCalendarImportDescriptionHeader(value?: string | null) {
  return value?.trimStart().split(/\r?\n/, 1)[0]?.slice(0, 500) ?? null;
}

function matchesHostname(hostname: string, domain: string) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function trimUrlPunctuation(value: string) {
  return value.replace(/[),.;\]]+$/, "");
}

function normalizeExtractedMeetingUrl(value: string) {
  const candidate = trimUrlPunctuation(value);
  const withProtocol = /^https?:\/\//i.test(candidate)
    ? candidate
    : `https://${candidate}`;

  try {
    const url = new URL(withProtocol);
    url.protocol = "https:";
    url.hostname = url.hostname.toLowerCase();

    return isSupportedMeetingUrl(url.toString()) ? url.toString() : null;
  } catch {
    return null;
  }
}

export function isSupportedMeetingUrl(value?: string | null): value is string {
  return Boolean(value && detectMeetingPlatform(value));
}

function isHttpUrl(value?: string | null): value is string {
  if (!value) {
    return false;
  }

  try {
    const url = new URL(value);

    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeAttendeeEmails(attendeeEmails: string[]) {
  return Array.from(
    new Set(
      attendeeEmails
        .map(normalizeEmail)
        .filter((email) => email.includes("@")),
    ),
  );
}

export function getCalendarAttendeeEmails(event: SyncedCalendarEvent) {
  const attendeeEmails =
    event.attendeeEmails ??
    event.attendees?.map((attendee) => attendee.email) ??
    [];

  return normalizeAttendeeEmails(attendeeEmails);
}

export function isDeclinedByAllExternalAttendees(input: AutoJoinInput) {
  const workspaceDomain = normalizeWorkspaceDomain(
    input.connection.workspaceDomain,
  );

  if (!workspaceDomain || !input.event.attendees?.length) {
    return false;
  }

  const externalAttendees = input.event.attendees
    .map((attendee) => ({
      email: normalizeEmail(attendee.email),
      responseStatus: attendee.responseStatus?.trim().toLowerCase() ?? null,
    }))
    .filter((attendee) => {
      const domain = attendee.email.split("@")[1]?.trim().toLowerCase();

      return Boolean(domain && domain !== workspaceDomain);
    });

  return (
    externalAttendees.length > 0 &&
    externalAttendees.every(
      (attendee) => attendee.responseStatus === "declined",
    )
  );
}

export function isPastCalendarEvent(input: { startsAt: Date; endsAt: Date | null }) {
  const endTime = (input.endsAt ?? input.startsAt).getTime();

  return Number.isFinite(endTime) && endTime <= Date.now();
}

export function normalizeEventTitle(
  event: SyncedCalendarEvent,
  platform: MeetingLinkPlatform | null,
  workspaceDomain?: string | null,
  workspaceName?: string | null,
) {
  const title = event.title.trim();
  const attendeeDomains = (event.attendeeEmails ?? [])
    .map((email) => email.split("@")[1]?.trim().toLowerCase())
    .filter((domain): domain is string => Boolean(domain));
  const resolvedWorkspaceDomain =
    normalizeWorkspaceDomain(workspaceDomain) ?? attendeeDomains[0] ?? "";

  return buildSmartMeetingTitle({
    eventTitle:
      title ||
      (platform === "zoom"
        ? "Zoom recording"
        : platform === "microsoft_teams"
          ? "Microsoft Teams recording"
          : "Google Meet recording"),
    attendeeEmails: event.attendeeEmails ?? [],
    workspaceDomain: resolvedWorkspaceDomain,
    workspaceName,
  });
}

export function parseEventDate(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new Error("Calendar event date is invalid");
  }

  return date;
}

function normalizeWorkspaceDomain(value?: string | null) {
  const normalized = value?.trim().toLowerCase();

  if (!normalized) {
    return null;
  }

  return normalized.includes("@")
    ? (normalized.split("@")[1]?.trim() ?? null)
    : normalized;
}
