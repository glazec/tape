import type {
  MeetingListItem,
  MeetingListRelatedItem,
} from "@/components/meeting-list";
import { normalizeEmailAddress } from "@/lib/email-domains";
import { getMeetingDisplayStatus } from "@/lib/meeting-display-status";
import { orderMeetingLibraryDays } from "@/lib/meeting-library-days";
import {
  parseMeetingLibrarySort,
  parseMeetingLibraryStatusFilter,
  type MeetingLibrarySearchScope,
  type MeetingLibrarySort,
  type MeetingLibraryStatusFilter,
} from "@/lib/meeting-library-view-options";
import { formatNameFromEmail } from "@/lib/speaker-labels";
import { getMeetingAudienceKey } from "@/lib/meeting-intelligence";
import {
  EMPTY_MEETING_RELATION_OVERRIDES,
  getMeetingIdsExcludedFromTitleFolding,
  resolveRelatedMeetingGroups,
  type MeetingRelationOverrides,
} from "@/lib/meeting-relation-graph";
import { getTranscriptDurationMs } from "@/lib/meeting-query-fields";

const MEETING_LIBRARY_PAGE_SIZE = 50;
const RELATED_RECORDING_START_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS = 6;
export const DEFAULT_RELATED_MEETING_HISTORY_MONTHS = 2;
export const MEETING_LIBRARY_HISTORY_MONTH_STEP = 6;
export const MAX_MEETING_LIBRARY_HISTORY_MONTHS = 60;
const genericMeetingGroupTitles = new Set([
  "google meet",
  "google meet recording",
  "meeting",
  "recording",
  "untitled meeting",
  "uploaded audio",
  "zoom",
  "zoom meeting",
  "zoom recording",
]);

export type MeetingLibraryPage = {
  meetings: MeetingListItem[];
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  hasOlderMeetings: boolean;
  historyMonths: number;
  relatedHistoryMonths: number;
};

export type MeetingLibraryPageOptions = {
  now?: Date;
  page?: number;
  pageSize?: number;
  historyMonths?: number;
  query?: string;
  relatedHistoryMonths?: number;
  relationOverrides?: MeetingRelationOverrides;
  searchScope?: MeetingLibrarySearchScope;
  sort?: MeetingLibrarySort;
  status?: MeetingLibraryStatusFilter;
  timeZone?: string;
};

export function buildMeetingLibraryPage(
  meetingsForLibrary: (MeetingListItem & {
    externalParticipantKeys?: string[];
    calendarSeriesKey?: string | null;
  })[],
  options: MeetingLibraryPageOptions = {},
): MeetingLibraryPage {
  const relationOverrides =
    options.relationOverrides ?? EMPTY_MEETING_RELATION_OVERRIDES;
  const now = options.now ?? new Date();
  const nowTime = now.getTime();
  const sort = parseMeetingLibrarySort(options.sort);
  const status = parseMeetingLibraryStatusFilter(options.status);
  const historyMonths = normalizeHistoryMonths(options.historyMonths);
  const relatedHistoryMonths = normalizeRelatedHistoryMonths(
    options.relatedHistoryMonths,
  );
  const historyCutoff = subtractMonths(now, historyMonths);
  const relatedHistoryCutoff = subtractMonths(now, relatedHistoryMonths);
  const upcomingCutoffTime = nowTime + 2 * 24 * 60 * 60 * 1000;
  const activeMeetingsForLibrary = meetingsForLibrary.filter(
    (meeting) =>
      meeting.status !== "cancelled" &&
      (meeting.status !== "scheduled" ||
        new Date(meeting.startedAt).getTime() < upcomingCutoffTime),
  );
  const scheduledBotMeetingIds = new Set(
    activeMeetingsForLibrary
      .filter((meeting) => isFutureScheduledBotMeeting(meeting, nowTime))
      .sort(
        (left, right) =>
          new Date(left.startedAt).getTime() -
          new Date(right.startedAt).getTime(),
      )
      .slice(0, 3)
      .map((meeting) => meeting.id),
  );
  const eligibleMeetingsForLibrary = activeMeetingsForLibrary.filter(
    (meeting) =>
      shouldShowMeetingInLibrary(meeting, scheduledBotMeetingIds, nowTime) &&
      matchesMeetingLibraryStatus(meeting, status),
  );
  const visibleMeetingsForLibrary = eligibleMeetingsForLibrary.filter(
    (meeting) => isMeetingInsideHistoryWindow(meeting, historyCutoff),
  );
  const relatedMeetingsForLibrary = eligibleMeetingsForLibrary.filter(
    (meeting) => isMeetingInsideHistoryWindow(meeting, relatedHistoryCutoff),
  );
  const relatedMeetingsByRoot = getRelatedMeetingsByRoot(
    relatedMeetingsForLibrary,
    { includeTitleKeys: sort === "smart", nowTime, relationOverrides },
  );
  const allRelatedMeetingsByRoot = getRelatedMeetingsByRoot(
    eligibleMeetingsForLibrary,
    { includeTitleKeys: sort === "smart", nowTime, relationOverrides },
  );
  const hasMoreRelatedMeetingByRoot = new Map(
    Array.from(allRelatedMeetingsByRoot, ([meetingId, relatedMeetings]) => [
      meetingId,
      relatedMeetings.some(
        (meeting) =>
          !isMeetingInsideHistoryWindow(meeting, relatedHistoryCutoff),
      ),
    ]),
  );
  const meetingsForVisibleWindow = visibleMeetingsForLibrary
    .filter((meeting) => allRelatedMeetingsByRoot.has(meeting.id))
    .map((meeting) =>
      toLibraryRootMeeting({
        meeting,
        hasMoreRelatedMeetings:
          hasMoreRelatedMeetingByRoot.get(meeting.id) ?? false,
        relatedMeetings: relatedMeetingsByRoot.get(meeting.id) ?? [],
        olderRelatedMeetings: (allRelatedMeetingsByRoot.get(meeting.id) ?? []).filter(
          (related) => !isMeetingInsideHistoryWindow(related, relatedHistoryCutoff),
        ),
      }),
    );
  const allRootMeetings = eligibleMeetingsForLibrary
    .filter((meeting) => allRelatedMeetingsByRoot.has(meeting.id))
    .map((meeting) =>
      toLibraryRootMeeting({
        meeting,
        hasMoreRelatedMeetings: false,
        relatedMeetings: allRelatedMeetingsByRoot.get(meeting.id) ?? [],
      }),
    );
  const compareMeetings = (left: MeetingListItem, right: MeetingListItem) =>
    compareMeetingLibraryItems(left, right, scheduledBotMeetingIds, sort);
  const sortedMeetings = meetingsForVisibleWindow.toSorted(compareMeetings);
  const hasOlderMeetings = allRootMeetings.some(
    (meeting) => !isMeetingInsideHistoryWindow(meeting, historyCutoff),
  );
  const visibleMeetings = sort === "smart"
    ? foldSimilarMeetings(
        sortedMeetings,
        new Map(eligibleMeetingsForLibrary.map((meeting) => [
          meeting.id,
          getMeetingAudienceKey(meeting.externalParticipantKeys),
        ])),
        nowTime,
        getMeetingIdsExcludedFromTitleFolding(relationOverrides),
      )
        .map((meeting) =>
          preferReadyMeetingInGroup(meeting, historyCutoff, relatedHistoryCutoff),
        )
        .sort(compareMeetings)
    : sortedMeetings;
  const orderedMeetings = sort === "smart"
    ? orderMeetingLibraryDays(visibleMeetings, now, options.timeZone ?? "UTC")
    : visibleMeetings;
  const page = normalizePage(options.page);
  const pageSize = normalizePageSize(options.pageSize);
  const start = (page - 1) * pageSize;

  return {
    meetings: orderedMeetings.slice(start, start + pageSize).map((meeting) => {
      const related = mergeRelatedMeetings(meeting.relatedMeetings, meeting.olderRelatedMeetings ?? []);
      return {
        ...meeting,
        relatedMeetings: related.filter((item) => isMeetingInsideHistoryWindow(item, relatedHistoryCutoff)),
        olderRelatedMeetings: related.filter((item) => !isMeetingInsideHistoryWindow(item, relatedHistoryCutoff)),
      };
    }),
    page,
    pageSize,
    hasNextPage: start + pageSize < orderedMeetings.length,
    hasPreviousPage: page > 1,
    hasOlderMeetings,
    historyMonths,
    relatedHistoryMonths,
  };
}

function getRelatedMeetingsByRoot(
  meetingsForLibrary: (MeetingListItem & {
    externalParticipantKeys?: string[];
    calendarSeriesKey?: string | null;
  })[],
  options: {
    includeTitleKeys: boolean;
    nowTime: number;
    relationOverrides: MeetingRelationOverrides;
  },
) {
  const unresolved = meetingsForLibrary.filter(meeting => isUnresolvedMeeting(meeting, options.nowTime));
  const grouped = [
    ...unresolved.map(meeting => ({ ...meeting, relatedMeetings: [] })),
    ...resolveRelatedMeetingGroups(
      meetingsForLibrary.filter(meeting => !isUnresolvedMeeting(meeting, options.nowTime)),
      options.relationOverrides,
      options,
    ),
  ];
  const itemById = new Map(
    meetingsForLibrary.map((meeting) => [meeting.id, meeting]),
  );

  return new Map(
    grouped.map((meeting) => [
      meeting.id,
      meeting.relatedMeetings.flatMap((relatedMeeting) => {
        const fullMeeting = itemById.get(relatedMeeting.id);

        return fullMeeting ? [toRelatedMeeting(fullMeeting)] : [];
      }),
    ]),
  );
}

function foldSimilarMeetings(
  meetingsForLibrary: MeetingListItem[],
  audienceByMeetingId: Map<string, string>,
  nowTime: number,
  excludedMeetingIds: Set<string> = new Set(),
) {
  const roots: MeetingListItem[] = [];
  const rootByTitle = new Map<string, MeetingListItem>();

  for (const meeting of meetingsForLibrary) {
    if (
      isUnresolvedMeeting(meeting, nowTime) ||
      excludedMeetingIds.has(meeting.id)
    ) {
      roots.push(meeting);
      continue;
    }
    const title = getSimilarMeetingTitleKey(meeting.title);
    const titleKey = title
      ? JSON.stringify([audienceByMeetingId.get(meeting.id), title])
      : null;

    if (!titleKey) {
      roots.push(meeting);
      continue;
    }

    const existingRoot = rootByTitle.get(titleKey);

    if (!existingRoot) {
      const root = {
        ...meeting,
        relatedMeetings: [...(meeting.relatedMeetings ?? [])],
      };

      rootByTitle.set(titleKey, root);
      roots.push(root);
      continue;
    }

    existingRoot.relatedMeetings = mergeRelatedMeetings(
      existingRoot.relatedMeetings,
      [toRelatedMeeting(meeting), ...(meeting.relatedMeetings ?? [])],
    );
    existingRoot.olderRelatedMeetings = mergeRelatedMeetings(
      existingRoot.olderRelatedMeetings,
      meeting.olderRelatedMeetings ?? [],
    );
    existingRoot.hasMoreRelatedMeetings =
      Boolean(existingRoot.hasMoreRelatedMeetings) ||
      Boolean(meeting.hasMoreRelatedMeetings);
  }

  return roots;
}

function isUnresolvedMeeting(meeting: MeetingListItem, nowTime: number) {
  return ["recording", "processing", "failed"].includes(meeting.status) ||
    (meeting.status === "scheduled" && new Date(meeting.startedAt).getTime() <= nowTime);
}

function preferReadyMeetingInGroup(
  meeting: MeetingListItem,
  historyCutoff: Date,
  relatedHistoryCutoff: Date,
): MeetingListItem {
  if (meeting.status !== "missed" || !meeting.relatedMeetings?.length) {
    return meeting;
  }

  const title = normalizeMeetingTitleGroupingKey(meeting.title);
  const startedAt = Date.parse(meeting.startedAt);
  const relatedMeetings = meeting.relatedMeetings.toSorted((left, right) =>
    right.startedAt.localeCompare(left.startedAt),
  );
  const readyMeeting = relatedMeetings.find(
    (related) =>
      related.status === "ready" &&
      normalizeMeetingTitleGroupingKey(related.title) === title &&
      Math.abs(Date.parse(related.startedAt) - startedAt) < RELATED_RECORDING_START_WINDOW_MS &&
      isMeetingInsideHistoryWindow(related, historyCutoff) &&
      isMeetingInsideHistoryWindow(related, relatedHistoryCutoff),
  );

  if (!readyMeeting) {
    return meeting;
  }

  return toLibraryRootMeeting({
    meeting: readyMeeting,
    hasMoreRelatedMeetings: Boolean(meeting.hasMoreRelatedMeetings),
    relatedMeetings: [
      toRelatedMeeting(meeting),
      ...relatedMeetings.filter((related) => related.id !== readyMeeting.id),
    ],
    olderRelatedMeetings: meeting.olderRelatedMeetings,
  });
}

function shouldShowMeetingInLibrary(
  meeting: MeetingListItem,
  scheduledBotMeetingIds: Set<string>,
  nowTime: number,
) {
  return (
    meeting.status !== "scheduled" ||
    meeting.platform === "in_person" ||
    new Date(meeting.startedAt).getTime() <= nowTime ||
    scheduledBotMeetingIds.has(meeting.id)
  );
}

function subtractMonths(date: Date, months: number) {
  const copy = new Date(date);
  copy.setMonth(copy.getMonth() - months);

  return copy;
}

function isMeetingInsideHistoryWindow(meeting: MeetingListItem, cutoff: Date) {
  return new Date(meeting.startedAt).getTime() >= cutoff.getTime();
}

function getSimilarMeetingTitleKey(title: string) {
  const normalized = normalizeMeetingTitleGroupingKey(title);

  if (!normalized || genericMeetingGroupTitles.has(normalized)) {
    return null;
  }

  return normalized;
}

function normalizeMeetingTitleGroupingKey(title: string) {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function toRelatedMeeting(meeting: MeetingListItem): MeetingListRelatedItem {
  return {
    id: meeting.id,
    title: meeting.title,
    platform: meeting.platform,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt,
    durationMs: meeting.durationMs,
    participantCount: meeting.participantCount,
    ...(meeting.participantNames?.length
      ? { participantNames: meeting.participantNames }
      : {}),
    status: meeting.status,
    transcriptJobStatus: meeting.transcriptJobStatus,
    needsSpeakerLabel: meeting.needsSpeakerLabel,
    hasRecallBot: meeting.hasRecallBot,
    accessScope: meeting.accessScope,
    primaryEntity: meeting.primaryEntity,
  };
}

function toLibraryRootMeeting(input: {
  meeting: MeetingListItem;
  hasMoreRelatedMeetings: boolean;
  relatedMeetings: MeetingListRelatedItem[];
  olderRelatedMeetings?: MeetingListRelatedItem[];
}): MeetingListItem {
  return {
    id: input.meeting.id,
    title: input.meeting.title,
    platform: input.meeting.platform,
    status: input.meeting.status,
    transcriptJobStatus: input.meeting.transcriptJobStatus,
    needsSpeakerLabel: input.meeting.needsSpeakerLabel,
    hasRecallBot: input.meeting.hasRecallBot,
    startedAt: input.meeting.startedAt,
    endedAt: input.meeting.endedAt,
    ...(typeof input.meeting.durationMs === "number"
      ? { durationMs: input.meeting.durationMs }
      : {}),
    participantCount: input.meeting.participantCount,
    ...(input.meeting.participantNames?.length
      ? { participantNames: input.meeting.participantNames }
      : {}),
    accessScope: input.meeting.accessScope,
    ...(input.meeting.primaryEntity
      ? { primaryEntity: input.meeting.primaryEntity }
      : {}),
    ...(input.hasMoreRelatedMeetings ? { hasMoreRelatedMeetings: true } : {}),
    relatedMeetings: input.relatedMeetings,
    ...(input.olderRelatedMeetings ? { olderRelatedMeetings: input.olderRelatedMeetings } : {}),
  };
}

function mergeRelatedMeetings(
  existing: MeetingListRelatedItem[] | undefined,
  incoming: MeetingListRelatedItem[],
) {
  const merged: MeetingListRelatedItem[] = [];
  const seenIds = new Set<string>();

  for (const meeting of [...(existing ?? []), ...incoming]) {
    if (seenIds.has(meeting.id)) {
      continue;
    }

    seenIds.add(meeting.id);
    merged.push(meeting);
  }

  return merged;
}

function isFutureScheduledBotMeeting(
  meeting: MeetingListItem,
  nowTime: number,
) {
  return (
    meeting.status === "scheduled" &&
    Boolean(meeting.hasRecallBot) &&
    new Date(meeting.startedAt).getTime() >= nowTime
  );
}

function compareMeetingLibraryItems(
  left: MeetingListItem,
  right: MeetingListItem,
  scheduledBotMeetingIds: Set<string>,
  sort: MeetingLibrarySort,
) {
  if (sort !== "smart") {
    const explicitSortResult = compareMeetingLibraryItemsBySort(
      left,
      right,
      sort,
    );

    if (explicitSortResult !== 0) {
      return explicitSortResult;
    }
  }

  const rankDifference =
    getMeetingLibraryRank(left, scheduledBotMeetingIds) -
    getMeetingLibraryRank(right, scheduledBotMeetingIds);

  if (rankDifference !== 0) {
    return rankDifference;
  }

  if (
    scheduledBotMeetingIds.has(left.id) &&
    scheduledBotMeetingIds.has(right.id)
  ) {
    return (
      new Date(left.startedAt).getTime() - new Date(right.startedAt).getTime()
    );
  }

  return (
    new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime()
  );
}

function compareMeetingLibraryItemsBySort(
  left: MeetingListItem,
  right: MeetingListItem,
  sort: MeetingLibrarySort,
) {
  if (sort === "time_asc") {
    return compareNumbers(
      new Date(left.startedAt).getTime(),
      new Date(right.startedAt).getTime(),
      "asc",
    );
  }

  if (sort === "time_desc") {
    return compareNumbers(
      new Date(left.startedAt).getTime(),
      new Date(right.startedAt).getTime(),
      "desc",
    );
  }

  if (sort === "duration_asc" || sort === "duration_desc") {
    return compareNumbers(
      getMeetingDurationMs(left),
      getMeetingDurationMs(right),
      sort === "duration_asc" ? "asc" : "desc",
    );
  }

  if (sort === "participants_asc" || sort === "participants_desc") {
    return compareNumbers(
      left.participantCount ?? null,
      right.participantCount ?? null,
      sort === "participants_asc" ? "asc" : "desc",
    );
  }

  if (sort === "title_asc") {
    return left.title.localeCompare(right.title);
  }

  if (sort === "title_desc") {
    return right.title.localeCompare(left.title);
  }

  return 0;
}

function compareNumbers(
  left: number | null,
  right: number | null,
  direction: "asc" | "desc",
) {
  if (left === null && right === null) {
    return 0;
  }

  if (left === null) {
    return 1;
  }

  if (right === null) {
    return -1;
  }

  return direction === "asc" ? left - right : right - left;
}

function getMeetingDurationMs(meeting: MeetingListItem) {
  return getTranscriptDurationMs(meeting.durationMs) ?? null;
}

function matchesMeetingLibraryStatus(
  meeting: MeetingListItem,
  status: MeetingLibraryStatusFilter,
) {
  if (status === "all") {
    return true;
  }

  const displayStatus = getMeetingDisplayStatus({
    botState: meeting.botState,
    needsSpeakerLabel: meeting.needsSpeakerLabel,
    meetingStatus: meeting.status,
    transcriptJobStatus: meeting.transcriptJobStatus,
  });

  if (status === "in_progress") {
    return (
      displayStatus === "waiting_room" ||
      displayStatus === "recording" ||
      displayStatus === "queued" ||
      displayStatus === "transcribing" ||
      displayStatus === "processing"
    );
  }

  return displayStatus === status;
}

function getMeetingLibraryRank(
  meeting: MeetingListItem,
  scheduledBotMeetingIds: Set<string>,
) {
  if (meeting.status === "recording" || meeting.status === "processing") {
    return 0;
  }

  if (scheduledBotMeetingIds.has(meeting.id)) {
    return 1;
  }

  return 2;
}

function normalizePage(page: number | undefined) {
  if (!page || !Number.isFinite(page)) {
    return 1;
  }

  return Math.max(1, Math.floor(page));
}

function normalizePageSize(pageSize: number | undefined) {
  if (!pageSize || !Number.isFinite(pageSize)) {
    return MEETING_LIBRARY_PAGE_SIZE;
  }

  return Math.max(1, Math.min(100, Math.floor(pageSize)));
}

function normalizeHistoryMonths(months: number | undefined) {
  if (!months || !Number.isFinite(months)) {
    return DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS;
  }

  return Math.max(
    DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS,
    Math.min(MAX_MEETING_LIBRARY_HISTORY_MONTHS, Math.floor(months)),
  );
}

function normalizeRelatedHistoryMonths(months: number | undefined) {
  if (!months || !Number.isFinite(months)) {
    return DEFAULT_RELATED_MEETING_HISTORY_MONTHS;
  }

  return Math.max(
    DEFAULT_RELATED_MEETING_HISTORY_MONTHS,
    Math.min(MAX_MEETING_LIBRARY_HISTORY_MONTHS, Math.floor(months)),
  );
}

export function getMeetingParticipantCount(input: {
  attendeeEmails: unknown;
  recognizedSpeakerCount?: number | null;
  transcriptSegmentCount?: number | null;
  status: MeetingListItem["status"];
}) {
  const attendeeCount = getAttendeeCount(input.attendeeEmails);

  if (
    input.status === "ready" &&
    typeof input.recognizedSpeakerCount === "number" &&
    input.recognizedSpeakerCount > 0
  ) {
    return input.recognizedSpeakerCount;
  }

  if (typeof attendeeCount === "number" && attendeeCount > 0) {
    return attendeeCount;
  }

  if (
    input.status === "ready" &&
    typeof input.transcriptSegmentCount === "number" &&
    input.transcriptSegmentCount > 0
  ) {
    return 1;
  }

  return attendeeCount;
}

export function getMeetingParticipantNames(attendeeEmails: unknown) {
  if (!Array.isArray(attendeeEmails)) {
    return [];
  }

  const seen = new Set<string>();
  const names: string[] = [];

  for (const rawEmail of attendeeEmails) {
    if (typeof rawEmail !== "string") {
      continue;
    }

    const email = normalizeEmailAddress(rawEmail);

    if (!email) {
      continue;
    }

    const name = formatNameFromEmail(email);
    const key = name.trim().toLowerCase();

    if (!key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    names.push(name);
  }

  return names;
}

function getAttendeeCount(attendeeEmails: unknown) {
  if (!Array.isArray(attendeeEmails)) {
    return undefined;
  }

  const count = attendeeEmails.filter(
    (email): email is string =>
      typeof email === "string" && email.trim().length > 0,
  ).length;

  return count > 0 ? count : undefined;
}
