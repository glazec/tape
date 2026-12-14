import { silentTranscriptJobId } from "@/lib/silent-transcription";
import { meetingStatusFields, speakerLabelCounts } from "@/lib/meeting-status-fields";
import {
  currentAudioAssetPriority,
  currentRecordingCondition,
  currentVisualAssetCondition,
} from "@/lib/current-audio-asset";
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { databaseSql, db } from "@/db/client";
import { getExcludedCalendarEventKind } from "@/lib/calendar-event-filter";
import {
  calendarEvents,
  mediaAssets,
  meetingAccessSources,
  meetingAttendees,
  meetingEntities,
  meetingSpeakerChanges,
  meetingParticipantTimeline,
  meetings,
  recordings,
  teamMemberships,
  transcriptJobs,
  transcriptSegments,
  users,
} from "@/db/schema";
import type {
  MeetingListItem,
  MeetingListRelatedItem,
} from "@/components/meeting-list";
import type {
  SpeakerSuggestion,
  TranscriptSegment,
} from "@/components/transcript-viewer";
import type { SessionUser } from "@/lib/auth";
import {
  countDashboardTranscriptWords,
  getDashboardUserSpeakerAliases,
  getDashboardWorkflowSummary,
  type DashboardWorkflowSegmentStats,
  type DashboardWorkflowSummaryModel,
} from "@/lib/dashboard-workflow-summary";
import {
  activeTranscriptJobIdsSubquery,
  currentTranscriptJobIdsSubquery,
} from "@/lib/current-transcript-job";
import { normalizeEmailAddress } from "@/lib/email-domains";
import {
  getMeetingDisplayStatus,
  needsMoreSpeakerLabels,
  type SpeakerLabelCounts,
  type TranscriptJobStatus,
} from "@/lib/meeting-display-status";
import { isRecentFailedMeetingBotRecoveryEligible } from "@/lib/meeting-bot-recovery-policy";
import { orderMeetingLibraryDays } from "@/lib/meeting-library-days";
import {
  parseMeetingLibrarySearchScope,
  parseMeetingLibrarySort,
  parseMeetingLibraryStatusFilter,
  type MeetingLibrarySearchScope,
  type MeetingLibrarySort,
  type MeetingLibraryStatusFilter,
} from "@/lib/meeting-library-view-options";
import {
  buildMeetingTranslationSummary,
  type MeetingTranslationSummary,
} from "@/lib/meeting-translation-status";
import {
  normalizeTranslationLanguage,
  type TranslationLanguage,
} from "@/lib/meeting-translation-language";
import {
  formatNameFromEmail,
  getUniqueFullNameByFirstName,
  getUniqueFullNameForFirstNameAlias,
} from "@/lib/speaker-labels";
import {
  applySpeakerAliasesToSegments,
  type SpeakerAlias,
} from "@/lib/speaker-alias-normalization";
import { attachSpeakerIdentities } from "@/lib/speaker-identity";
import { listMeetingSpeakerAliases } from "@/lib/speaker-aliases";
import { getTrustEligibleSegments, type FollowupSource } from "@/lib/meeting-followup";
import {
  getOrCreateWorkspaceForSessionUser,
  type WorkspaceContext,
} from "@/lib/workspace";
import {
  buildSmartMeetingTitle,
  getExternalParticipantKeys,
  getMeetingAudienceKey,
} from "@/lib/meeting-intelligence";
import {
  EMPTY_MEETING_RELATION_OVERRIDES,
  getMeetingIdsExcludedFromTitleFolding,
  getRelatedMeetingIds,
  resolveRelatedMeetingGroups,
  type MeetingRelationOverrides,
} from "@/lib/meeting-relation-graph";
import { loadReadableMeetingRelationNodes, loadTeamMeetingRelationOverrides } from "@/lib/meeting-relations";
import { getCalendarSeriesKey } from "@/lib/meeting-sharing";
import {
  getMeetingAccessScope,
  getPersonalReadableMeetingsCondition,
  getReadableMeetingsCondition,
} from "@/lib/meeting-access-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";

const uuidSchema = z.uuid();
const MEETING_LIBRARY_PAGE_SIZE = 50;
const RELATED_RECORDING_START_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS = 6;
export const DEFAULT_RELATED_MEETING_HISTORY_MONTHS = 2;
export const MEETING_LIBRARY_HISTORY_MONTH_STEP = 6;
export const MAX_MEETING_LIBRARY_HISTORY_MONTHS = 60;
const MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT = 60;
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

export type MeetingTranscript = {
  aiFollowup?: unknown;
  followupSource?: FollowupSource;
  speakerLabelCounts?: SpeakerLabelCounts;
  lastSpeakerEditMs?: number;
  attributionRevision?: number;
  id: string;
  title: string;
  platform: MeetingListItem["platform"];
  meetingUrl: string | null;
  status: MeetingListItem["status"];
  botState?: string | null;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  silentJobId?: string | null;
  transcriptQuotaExhausted?: boolean;
  transcriptJobStatus: TranscriptJobStatus | null;
  translationLanguage: TranslationLanguage;
  translationSummary: MeetingTranslationSummary;
  audioUrl: string | null;
  recordingParts: MeetingRecordingPart[];
  lastRecordingEndedAt?: string | null;
  scheduledEndedAt: string | null;
  scheduledStartedAt: string | null;
  visualAssets: MeetingVisualAsset[];
  segments: TranscriptSegment[];
  speakerAliases: SpeakerAlias[];
  speakerSuggestions: SpeakerSuggestion[];
  accessScope: "workspace" | "shared";
  canDelete: boolean;
  canManage: boolean;
  accessPeople: MeetingAccessPerson[];
  entities: MeetingTranscriptEntity[];
};

export type MeetingFollowupRecord = {
  aiFollowup?: unknown;
  followupSource: FollowupSource;
  lastSpeakerEditMs?: number;
  lastRecordingEndedAt?: string | null;
  attributionRevision?: number;
  id: string;
  title: string;
  status: MeetingListItem["status"];
  startedAt: string | null;
  updatedAt: string;
  transcriptJobStatus: TranscriptJobStatus | null;
  segments: Array<{
    id: string;
    speaker: string | null;
    sourceSpeaker: string | null;
    meetingSpeakerId: string | null;
    personId: string | null;
    speakerRevision: number;
    startMs: number;
    text: string;
  }>;
  canManage: boolean;
};

export type MeetingRecordingPart = {
  audioUrl: string;
  durationMs: number | null;
  endedAt: string | null;
  id: string;
  startedAt: string | null;
};

type MeetingVisualAsset = {
  id: string;
  capturedAt: string | null;
  timestampMs: number | null;
  url: string;
};

type MeetingTranscriptEntity = {
  aliases: string[];
  normalizedValue: string;
  type: string;
  value: string;
};

type MeetingDetailRelatedTranscriptSegment = {
  id: string;
  speaker: string | null;
  startMs: number;
  text: string;
};

export type MeetingDetailRelatedMeeting = {
  id: string;
  title: string;
  startedAt: string;
  transcriptPreview: MeetingDetailRelatedTranscriptSegment[];
  hasMoreTranscriptSegments: boolean;
};

export type ShareRecipient = {
  organization?: string | null;
  email: string;
  name: string | null;
};

export type MeetingAccessPerson = {
  email: string;
  name: string | null;
};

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

type MeetingLibraryBaseDetails = {
  silentRecording?: boolean;
  needsSpeakerLabel?: boolean;
  attendeeEmails: unknown;
  canManage: boolean;
  createdAt: Date;
  endedAt: Date | null;
  meetingUrl: string | null;
  platform: MeetingListItem["platform"];
  startedAt: Date | null;
  status: MeetingListItem["status"];
  updatedAt: Date;
};

type MeetingLibraryRecordingStats = {
  durationMs: number | null;
  endedAt: Date | null;
  startedAt: Date | null;
};

type MeetingLibraryTranscriptStats = {
  durationMs: number | null;
  recognizedSpeakerCount: number;
  segmentCount: number;
};

export async function listMeetingsForWorkspace(
  workspace: WorkspaceContext,
  query?: string,
  options: Omit<MeetingLibraryPageOptions, "query"> = {},
): Promise<MeetingListItem[]> {
  const page = await listMeetingLibraryPageForWorkspace(workspace, {
    ...options,
    query,
  });

  return page.meetings;
}

export async function listMeetingLibraryPageForWorkspace(
  workspace: WorkspaceContext,
  options: MeetingLibraryPageOptions = {},
): Promise<MeetingLibraryPage> {
  const { loadDetails } = await prepareMeetingLibraryPage(workspace, options);
  return loadDetails();
}

export async function prepareMeetingLibraryPage(
  workspace: WorkspaceContext,
  options: MeetingLibraryPageOptions = {},
) {
  const now = options.now ?? new Date();
  const search = options.query?.trim();
  const searchScope = parseMeetingLibrarySearchScope(options.searchScope);
  const searchCondition = search
    ? getMeetingLibrarySearchCondition(search, searchScope)
    : undefined;
  const readableMeetingsCondition =
    getPersonalReadableMeetingsCondition(workspace);
  const visibleMeetingsCondition = and(
    readableMeetingsCondition,
    ne(meetings.status, "cancelled"),
    search ? undefined : sql`not exists (select 1 from meeting_parts p where p.source_meeting_id=${meetings.id}
      and app_private.can_read_meeting(p.meeting_id))`,
  );
  const where = searchCondition
    ? and(visibleMeetingsCondition, searchCondition)
    : visibleMeetingsCondition;
  const activeWorkRank = sql<number>`case
    when ${meetings.status} in ('recording', 'processing') then 0
    else 1
  end`;

  const filterBySpeakerLabels =
    options.status === "ready" || options.status === "wait_speaker_label";
  const librarySpeakerCounts = speakerLabelCounts(sql`
    select ${meetings.id} union all
    select p.source_meeting_id from meeting_parts p
    where p.meeting_id = ${meetings.id} and app_private.can_read_meeting(p.source_meeting_id)
  `);
  const storedRows = await db
    .select({
      id: meetings.id,
      teamId: meetings.teamId,
      canManage: getMeetingManagerCondition(workspace),
      title: meetings.title,
      calendarTitle: calendarEvents.title,
      connectionId: calendarEvents.connectionId,
      externalEventId: calendarEvents.externalEventId,
      platform: meetings.platform,
      ...meetingStatusFields(),
      silentRecording: sql<boolean>`case when ${meetings.status} = 'failed'
        then ${silentTranscriptJobId(meetings.id)} is not null else false end`,
      speakerLabelCounts: filterBySpeakerLabels ? librarySpeakerCounts : sql<null>`null`,
      calendarAttendeeEmails: getMeetingAttendeeEmailsSnapshot(),
      recallBotId: meetings.recallBotId,
      botState: meetings.botState,
      meetingUrl: meetings.meetingUrl,
      startedAt: meetings.startedAt,
      endedAt: meetings.endedAt,
      createdAt: meetings.createdAt,
      updatedAt: meetings.updatedAt,
    })
    .from(meetings)
    .leftJoin(calendarEvents, eq(calendarEvents.id, meetings.calendarEventId))
    .where(where)
    .orderBy(
      asc(activeWorkRank),
      desc(meetings.startedAt),
      desc(meetings.createdAt),
    );

  // Hide previously imported itineraries before grouping and pagination.
  // Keep completed and in-progress meeting records visible.
  const rows = storedRows.filter((meeting) => !(
    meeting.calendarTitle &&
    getExcludedCalendarEventKind(meeting.calendarTitle) &&
    meeting.platform === "in_person" &&
    (meeting.status === "scheduled" || meeting.status === "missed")
  ));
  const meetingIds = rows.map((meeting) => meeting.id);
  const baseDetailsByMeetingId = new Map<string, MeetingLibraryBaseDetails>();
  const baseItems: MeetingListItem[] = rows.map((meeting) => {
    const participantNames = getMeetingParticipantNames(
      meeting.calendarAttendeeEmails,
    );

    baseDetailsByMeetingId.set(meeting.id, {
      silentRecording: meeting.silentRecording,
      attendeeEmails: meeting.calendarAttendeeEmails,
      canManage: Boolean(meeting.canManage),
      createdAt: meeting.createdAt,
      endedAt: meeting.endedAt,
      meetingUrl: meeting.meetingUrl ?? null,
      platform: meeting.platform,
      startedAt: meeting.startedAt,
      status: meeting.status,
      updatedAt:
        meeting.updatedAt ??
        meeting.endedAt ??
        meeting.startedAt ??
        meeting.createdAt,
    });

    return {
      id: meeting.id,
      title: getMeetingDisplayTitle({
        title: meeting.title,
        attendeeEmails: meeting.calendarAttendeeEmails,
        workspaceDomain: workspace.domain,
        workspaceName: workspace.teamName,
      }),
      platform: meeting.platform,
      status: meeting.status,
      botState: meeting.botState,
      transcriptJobStatus: meeting.transcriptJobStatus,
      needsSpeakerLabel: needsMoreSpeakerLabels([meeting.speakerLabelCounts ?? undefined]),
      hasRecallBot: Boolean(meeting.recallBotId),
      startedAt: (meeting.startedAt ?? meeting.createdAt).toISOString(),
      endedAt: meeting.endedAt?.toISOString() ?? null,
      participantCount: getMeetingParticipantCount({
        attendeeEmails: meeting.calendarAttendeeEmails,
        status: meeting.status,
      }),
      ...(participantNames.length > 0 ? { participantNames } : {}),
      accessScope: getMeetingAccessScope(Boolean(meeting.canManage)),
      externalParticipantKeys: getExternalParticipantKeys(
        meeting.calendarAttendeeEmails,
        workspace.domain,
      ),
      calendarSeriesKey: getCalendarSeriesKey(
        meeting.connectionId,
        meeting.externalEventId,
      ),
    };
  });
  const sort = parseMeetingLibrarySort(options.sort);
  const needsRecordingStatsForPaging = isMeetingLibraryDurationSort(sort);
  const needsTranscriptStatsForPaging =
    needsRecordingStatsForPaging || isMeetingLibraryParticipantSort(sort);
  let recordingStatsByMeetingId = new Map<
    string,
    MeetingLibraryRecordingStats
  >();
  let transcriptStatsByMeetingId = new Map<
    string,
    MeetingLibraryTranscriptStats
  >();

  if (needsTranscriptStatsForPaging) {
    [recordingStatsByMeetingId, transcriptStatsByMeetingId] =
      await Promise.all([
        getMeetingLibraryRecordingStats(
          needsRecordingStatsForPaging ? meetingIds : [],
        ),
        getMeetingLibraryTranscriptStats(meetingIds),
      ]);
  }

  const itemsForPaging = needsTranscriptStatsForPaging
    ? baseItems.map((meeting) =>
        enrichMeetingLibraryItem({
          baseDetailsByMeetingId,
          meeting,
          now,
          recordingStatsByMeetingId,
          transcriptStatsByMeetingId,
        }),
      )
    : baseItems;
  const relationOverrides =
    options.relationOverrides ??
    (baseItems.length > 0
      ? await loadTeamMeetingRelationOverridesSafe(workspace.teamId)
      : EMPTY_MEETING_RELATION_OVERRIDES);
  const page = buildMeetingLibraryPage(itemsForPaging, {
    ...options,
    now,
    relationOverrides,
  });
  return { page, loadDetails };

  async function loadDetails(): Promise<MeetingLibraryPage> {
    const pageMeetingIds = getMeetingLibraryPageMeetingIds(page.meetings);
    const readyPageIds = filterBySpeakerLabels ? [] : pageMeetingIds.filter(
      (id) => baseDetailsByMeetingId.get(id)?.status === "ready",
    );
    const [pageRecordingStatsByMeetingId, pageTranscriptStatsByMeetingId, speakerRows] =
      await Promise.all([
        getMeetingLibraryRecordingStats(
          needsRecordingStatsForPaging ? [] : pageMeetingIds,
        ),
        getMeetingLibraryTranscriptStats(
          needsTranscriptStatsForPaging ? [] : pageMeetingIds,
        ),
        readyPageIds.length
          ? db.select({ id: meetings.id, counts: librarySpeakerCounts })
              .from(meetings)
              .where(inArray(meetings.id, readyPageIds))
          : [],
      ]);

    for (const row of speakerRows) {
      const details = baseDetailsByMeetingId.get(row.id);
      if (details) details.needsSpeakerLabel = needsMoreSpeakerLabels([row.counts]);
    }

    for (const [meetingId, stats] of pageRecordingStatsByMeetingId) {
      recordingStatsByMeetingId.set(meetingId, stats);
    }

    for (const [meetingId, stats] of pageTranscriptStatsByMeetingId) {
      transcriptStatsByMeetingId.set(meetingId, stats);
    }

    return {
      ...page,
      meetings: page.meetings.map((meeting) =>
        enrichMeetingLibraryItem({
          baseDetailsByMeetingId,
          meeting,
          now,
          recordingStatsByMeetingId,
          transcriptStatsByMeetingId,
        }),
      ),
    };
  }
}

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

function getMeetingLibrarySearchCondition(
  search: string,
  scope: MeetingLibrarySearchScope,
) {
  const pattern = `%${search}%`;
  const titleCondition = ilike(meetings.title, pattern);
  const calendarAttendeeCondition =
    sql`${calendarEvents.attendeeEmails}::text ilike ${pattern}`;

  if (scope === "title") {
    return titleCondition;
  }

  if (scope === "participants") {
    return or(
      calendarAttendeeCondition,
      getMeetingLibrarySearchMatchesCondition(pattern, {
        participants: true,
        transcript: false,
      }),
    );
  }

  if (scope === "transcript") {
    return getMeetingLibrarySearchMatchesCondition(pattern, {
      participants: false,
      transcript: true,
    });
  }

  return or(
    titleCondition,
    ilike(meetings.meetingUrl, pattern),
    calendarAttendeeCondition,
    getMeetingLibrarySearchMatchesCondition(pattern, {
      participants: true,
      transcript: true,
    }),
  );
}

// Attendee, participant timeline, and current transcript matches come from
// one security-definer call. Scanning those tables here would run their
// row-level policies, and speaker_name(), once per row, which took minutes
// for a single search. The function only returns meetings the caller can
// read, and the outer query still applies the library's own access filter.
function getMeetingLibrarySearchMatchesCondition(
  pattern: string,
  include: { participants: boolean; transcript: boolean },
) {
  return sql`${meetings.id} in (
    select search_match.meeting_id
    from app_private.meeting_library_search_matches(
      ${pattern},
      ${include.participants ? sql`true` : sql`false`},
      ${include.transcript ? sql`true` : sql`false`}
    ) as search_match
  )`;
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

function getMeetingParticipantCount(input: {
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

function getMeetingParticipantNames(attendeeEmails: unknown) {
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

function getTranscriptDurationMs(durationMs?: number | null) {
  return typeof durationMs === "number" && durationMs > 0
    ? durationMs
    : undefined;
}

function latestRecordingDurationMsSubquery(meetingId: typeof meetings.id) {
  return sql<number | null>`(
    select ${recordings.durationMs}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
      and ${recordings.durationMs} > 0
    order by ${recordings.createdAt} desc
    limit 1
  )`;
}

function latestRecordingStartedAtSubquery(meetingId: typeof meetings.id) {
  return sql<Date | null>`(
    select ${recordings.startedAt}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
    order by ${recordings.createdAt} desc
    limit 1
  )`.mapWith(recordings.startedAt);
}

function latestRecordingEndedAtSubquery(meetingId: typeof meetings.id) {
  return sql<Date | null>`(
    select ${recordings.endedAt}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
    order by ${recordings.createdAt} desc
    limit 1
  )`.mapWith(recordings.endedAt);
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

function getMeetingDisplayTitle(input: {
  title: string;
  attendeeEmails: unknown;
  workspaceDomain?: string | null;
  workspaceName?: string | null;
}) {
  if (!input.workspaceDomain) {
    return input.title;
  }

  return buildSmartMeetingTitle({
    eventTitle: input.title,
    attendeeEmails: getStringAttendeeEmails(input.attendeeEmails),
    workspaceDomain: input.workspaceDomain,
    workspaceName: input.workspaceName,
  });
}

function getStringAttendeeEmails(attendeeEmails: unknown) {
  if (!Array.isArray(attendeeEmails)) {
    return [];
  }

  return attendeeEmails.filter(
    (email): email is string =>
      typeof email === "string" && email.trim().length > 0,
  );
}

export async function getMeetingDashboardSummaryForWorkspace(
  workspace: WorkspaceContext,
  options: {
    now?: Date;
    userEmail?: string | null;
    userName?: string | null;
  } = {},
): Promise<DashboardWorkflowSummaryModel> {
  const now = options.now ?? new Date();
  const statsCutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const userAliases = [...getDashboardUserSpeakerAliases(options)];
  const [rows, segmentRows] = await Promise.all([
    db
      .select({
        id: meetings.id,
        title: meetings.title,
        status: meetings.status,
        botState: meetings.botState,
        transcriptJobStatus: sql<TranscriptJobStatus | null>`(
          select ${transcriptJobs.status}
          from ${transcriptJobs}
          where ${transcriptJobs.meetingId} = ${meetings.id}
          order by ${transcriptJobs.createdAt} desc
          limit 1
        )`,
        recallBotId: meetings.recallBotId,
        startedAt: meetings.startedAt,
        endedAt: meetings.endedAt,
        createdAt: meetings.createdAt,
        recordedDurationMs: latestRecordingDurationMsSubquery(meetings.id),
        recordedStartedAt: latestRecordingStartedAtSubquery(meetings.id),
        recordedEndedAt: latestRecordingEndedAtSubquery(meetings.id),
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.teamId, workspace.teamId),
          eq(meetings.ownerUserId, workspace.userId),
          ne(meetings.status, "cancelled"),
        ),
      ),
    getDashboardMeetingSegmentStats({
      teamId: workspace.teamId,
      ownerUserId: workspace.userId,
      windowStart: statsCutoff,
      windowEnd: now,
      userAliases,
    }),
  ]);
  const segmentStatsByMeetingId = new Map<
    string,
    DashboardWorkflowSegmentStats
  >(
    segmentRows.map((segment) => [
      segment.meeting_id,
      {
        emotionScores: {
          hard: segment.hard_emotion_score,
          chill: segment.chill_emotion_score,
          neutral: segment.neutral_emotion_score,
        },
        maxEndMs: segment.max_end_ms,
        spokenWords: segment.user_texts.reduce(
          (wordCount, text) =>
            wordCount + countDashboardTranscriptWords(text),
          0,
        ),
        totalDurationMs: segment.total_duration_ms,
        userDurationMs: segment.user_duration_ms,
      },
    ]),
  );

  return getDashboardWorkflowSummary(
    rows.map((meeting) => ({
      title: meeting.title,
      status: meeting.status,
      botState: meeting.botState,
      transcriptJobStatus: meeting.transcriptJobStatus,
      hasRecallBot: Boolean(meeting.recallBotId),
      startedAt: (
        meeting.recordedStartedAt ??
        meeting.startedAt ??
        meeting.createdAt
      ).toISOString(),
      endedAt:
        meeting.recordedEndedAt?.toISOString() ??
        meeting.endedAt?.toISOString() ??
        null,
      durationMs: getTranscriptDurationMs(meeting.recordedDurationMs),
      segmentStats: segmentStatsByMeetingId.get(meeting.id),
    })),
    now,
    {
      userEmail: options.userEmail,
      userName: options.userName,
    },
  );
}

type DashboardMeetingSegmentStatsRow = {
  chill_emotion_score: number;
  hard_emotion_score: number;
  max_end_ms: number;
  meeting_id: string;
  neutral_emotion_score: number;
  total_duration_ms: number;
  user_duration_ms: number;
  user_texts: string[];
};

// Segment totals come from one security-definer call. Aggregating
// transcript_segments here ran the row-level policies and
// app_private.speaker_name() for every segment, which took about 20 s for a
// user with 12,000 recent segments. The function checks meeting access once
// per meeting under the current claims and resolves each speaker name once.
async function getDashboardMeetingSegmentStats(input: {
  teamId: string;
  ownerUserId: string;
  windowStart: Date;
  windowEnd: Date;
  userAliases: string[];
}) {
  return (await databaseSql`
    select
      meeting_id,
      total_duration_ms,
      user_duration_ms,
      user_texts,
      max_end_ms,
      hard_emotion_score,
      chill_emotion_score,
      neutral_emotion_score
    from app_private.dashboard_meeting_segment_stats(
      ${input.teamId}::uuid,
      ${input.ownerUserId}::uuid,
      ${input.windowStart.toISOString()}::timestamptz,
      ${input.windowEnd.toISOString()}::timestamptz,
      ${input.userAliases}::text[]
    )
  `) as DashboardMeetingSegmentStatsRow[];
}

export async function getWorkspaceMeetingTranscript(
  sessionUser: SessionUser,
  meetingId: string,
): Promise<MeetingTranscript | null> {
  const workspace = await getOrCreateWorkspaceForSessionUser(sessionUser, { meetingId });

  return getMeetingTranscriptForWorkspace(workspace, meetingId);
}

function listCurrentTranscriptRecordings(meetingId: string) {
  return db
    .select({
      durationMs: recordings.durationMs,
      endedAt: recordings.endedAt,
      externalId: recordings.externalId,
      id: recordings.id,
      startedAt: recordings.startedAt,
    })
    .from(recordings)
    .where(
      and(
        eq(recordings.meetingId, meetingId),
        sql`exists (
          select 1
          from ${transcriptJobs} recording_job
          where recording_job.recording_id = ${recordings.id}
            and recording_job.id in ${activeTranscriptJobIdsSubquery(
              meetingId,
            )}
        )`,
      ),
    )
    .orderBy(
      sql`coalesce(${recordings.startedAt}, (
        select recording_job.created_at
        from ${transcriptJobs} recording_job
        where recording_job.recording_id = ${recordings.id}
          and recording_job.id in ${activeTranscriptJobIdsSubquery(meetingId)}
        order by recording_job.created_at, recording_job.id
        limit 1
      ))`,
      sql`(
        select recording_job.created_at
        from ${transcriptJobs} recording_job
        where recording_job.recording_id = ${recordings.id}
          and recording_job.id in ${activeTranscriptJobIdsSubquery(
            meetingId,
          )}
        order by recording_job.created_at, recording_job.id
        limit 1
      )`,
      sql`(
        select recording_job.id
        from ${transcriptJobs} recording_job
        where recording_job.recording_id = ${recordings.id}
          and recording_job.id in ${activeTranscriptJobIdsSubquery(
            meetingId,
          )}
        order by recording_job.created_at, recording_job.id
        limit 1
      )`,
    );
}

function getTranscriptStartedAt(
  meeting: { recordedStartedAt: Date | null; startedAt: Date | null; createdAt: Date | null },
  recordingParts: Array<{ startedAt: Date | null }>,
) {
  return (
    (recordingParts.length > 1
      ? recordingParts[0]?.startedAt
      : meeting.recordedStartedAt) ??
    meeting.startedAt ??
    meeting.createdAt
  )?.toISOString() ?? null;
}

export async function getMeetingTranscriptForWorkspace(
  workspace: WorkspaceContext,
  meetingId: string,
): Promise<MeetingTranscript | null> {
  const parsedMeetingId = uuidSchema.safeParse(meetingId);

  if (!parsedMeetingId.success) {
    return null;
  }

  const meetingRows = await db
    .select({
      id: meetings.id,
      ownerUserId: meetings.ownerUserId,
      teamId: meetings.teamId,
      title: meetings.title,
      platform: meetings.platform,
      meetingUrl: meetings.meetingUrl,
      status: meetings.status,
      botState: meetings.botState,
      startedAt: meetings.startedAt,
      endedAt: meetings.endedAt,
      createdAt: meetings.createdAt,
      updatedAt: meetings.updatedAt,
      transcriptDurationMs: sql<number | null>`(
        select max(greatest(
          ${transcriptSegments.startMs},
          coalesce(${transcriptSegments.endMs}, ${transcriptSegments.startMs})
        ))::int
        from ${transcriptSegments}
        where ${transcriptSegments.meetingId} = ${meetings.id}
          and ${transcriptSegments.jobId} in ${currentTranscriptJobIdsSubquery(meetings.id)}
      )`,
      speakerLabelCounts: speakerLabelCounts(sql`select ${meetings.id}`),
      aiFollowup: meetings.aiFollowup,
      lastSpeakerEditMs: sql<number>`(select extract(epoch from max(${meetingSpeakerChanges.createdAt})) * 1000
        from ${meetingSpeakerChanges} where ${meetingSpeakerChanges.meetingId} = ${meetings.id})`.mapWith(Number),
      attributionRevision: meetings.attributionRevision,
      recordedDurationMs: latestRecordingDurationMsSubquery(meetings.id),
      recordedStartedAt: latestRecordingStartedAtSubquery(meetings.id),
      recordedEndedAt: latestRecordingEndedAtSubquery(meetings.id),
      transcriptJobStatus: sql<TranscriptJobStatus | null>`(
        select ${transcriptJobs.status}
        from ${transcriptJobs}
        where ${transcriptJobs.meetingId} = ${meetings.id}
        order by ${transcriptJobs.createdAt} desc
        limit 1
      )`,
      silentJobId: silentTranscriptJobId(meetings.id),
      transcriptQuotaExhausted: sql<boolean>`exists (
        select 1 from ${transcriptJobs}
        where ${transcriptJobs.id} in ${activeTranscriptJobIdsSubquery(meetings.id)}
          and ${transcriptJobs.status} = 'failed'
          and ${transcriptJobs.provider} = 'elevenlabs'
          and ${transcriptJobs.errorMessage} ~* '(^|[^a-z0-9_])quota_exceeded([^a-z0-9_]|$)'
      )`,
      audioObjectKey: mediaAssets.objectKey,
      calendarAttendeeEmails: getMeetingAttendeeEmailsSnapshot(),
      recallRecordingId: meetings.recallRecordingId,
      translationErrorMessage: meetings.translationErrorMessage,
      translationLanguage: meetings.translationLanguage,
      translationStatus: meetings.translationStatus,
      canDelete: eq(meetings.ownerUserId, workspace.userId),
      canManage: getMeetingManagerCondition(workspace),
    })
    .from(meetings)
    .leftJoin(
      mediaAssets,
      and(
        eq(mediaAssets.meetingId, meetings.id),
        or(
          eq(mediaAssets.type, "synthesized_audio"),
          eq(mediaAssets.type, "audio"),
        ),
      ),
    )
    .leftJoin(calendarEvents, eq(calendarEvents.id, meetings.calendarEventId))
    .where(
      and(
        eq(meetings.id, parsedMeetingId.data),
        getReadableMeetingsCondition(workspace),
      ),
    )
    .orderBy(
      desc(currentAudioAssetPriority()),
      desc(
        sql`case when ${mediaAssets.type} = 'synthesized_audio' then 1 else 0 end`,
      ),
      desc(mediaAssets.createdAt),
    )
    .limit(1);
  const meeting = meetingRows[0];

  if (!meeting) {
    return null;
  }

  const canManage = Boolean(meeting.canManage);
  const accessScope = getMeetingAccessScope(canManage);
  const [
    segments,
    speakerSuggestions,
    accessPeople,
    entities,
    visualAssets,
    speakerAliases,
    recordingParts,
  ] = await Promise.all([
    db
      .select({
        id: transcriptSegments.id,
        speaker: transcriptSegments.speaker,
        meetingSpeakerId: transcriptSegments.meetingSpeakerId,
        startMs: transcriptSegments.startMs,
        endMs: transcriptSegments.endMs,
        text: transcriptSegments.text,
        polishedText: transcriptSegments.polishedText,
        translatedText: transcriptSegments.translatedText,
        translationCopies: transcriptSegments.translationCopies,
        emotionLabel: transcriptSegments.emotionLabel,
        emotionReason: transcriptSegments.emotionReason,
      })
      .from(transcriptSegments)
      .where(
        and(
          eq(transcriptSegments.meetingId, meeting.id),
          inArray(
            transcriptSegments.jobId,
            currentTranscriptJobIdsSubquery(meeting.id),
          ),
        ),
      )
      .orderBy(
        asc(transcriptSegments.startMs),
        asc(transcriptSegments.endMs),
        asc(transcriptSegments.id),
      ),
    canManage
      ? listMeetingSpeakerSuggestions(
          meeting.id,
          meeting.calendarAttendeeEmails,
        )
      : Promise.resolve([]),
    canManage
      ? listMeetingAccessPeople(meeting.id, meeting.ownerUserId)
      : Promise.resolve([]),
    db
      .select({
        aliases: meetingEntities.aliases,
        normalizedValue: meetingEntities.normalizedValue,
        type: meetingEntities.type,
        value: meetingEntities.value,
      })
      .from(meetingEntities)
      .where(eq(meetingEntities.meetingId, meeting.id))
      .orderBy(asc(meetingEntities.createdAt)),
    db
      .select({
        id: mediaAssets.id,
        capturedAt: mediaAssets.capturedAt,
        timestampMs: sql<number | null>`${mediaAssets.timestampMs} + case when ${mediaAssets.source} = 'local_recorder' then coalesce((
          select recording_offset_ms from transcript_jobs visual_job
          where visual_job.recording_id = ${mediaAssets.recordingId}
            and visual_job.id in ${activeTranscriptJobIdsSubquery(meeting.id)}
          order by visual_job.created_at desc limit 1
        ), 0) else 0 end`.as("timeline_timestamp_ms"),
      })
      .from(mediaAssets)
      .where(
        and(
          eq(mediaAssets.meetingId, meeting.id),
          currentVisualAssetCondition(meeting.id),
          or(
            eq(mediaAssets.type, "screenshot"),
            eq(mediaAssets.type, "video_frame"),
          ),
        ),
      )
      .orderBy(sql`timeline_timestamp_ms`, asc(mediaAssets.createdAt)),
    accessScope === "workspace"
      ? listMeetingSpeakerAliases(meeting.teamId, meeting.id)
      : Promise.resolve([]),
    listCurrentTranscriptRecordings(meeting.id),
  ]);
  const identitySegments = await attachSpeakerIdentities(meeting.id, segments, { includeEmails: canManage, workspace });
  const displaySegments = identitySegments.map(segment => segment.meetingSpeakerId ? segment
    : applySpeakerAliasesToSegments([segment], speakerAliases)[0]);

  return {
    lastSpeakerEditMs: meeting.lastSpeakerEditMs ?? 0,
    lastRecordingEndedAt: meeting.recordedEndedAt?.toISOString() ?? null,
    aiFollowup: meeting.aiFollowup,
    attributionRevision: meeting.attributionRevision ?? 0,
    followupSource: {
      title: meeting.title,
      startedAt: (meeting.startedAt ?? meeting.createdAt)?.toISOString() ?? null,
      attributionRevision: meeting.attributionRevision ?? 0,
      segments: identitySegments.map(({ id, speaker, sourceSpeaker, meetingSpeakerId, personId, speakerRevision, startMs, text }) => ({
        id, speaker, sourceSpeaker, meetingSpeakerId, personId, speakerRevision, startMs, text,
      })),
    },
    id: meeting.id,
    title: getMeetingDisplayTitle({
      title: meeting.title,
      attendeeEmails: meeting.calendarAttendeeEmails,
      workspaceDomain: workspace.domain,
      workspaceName: workspace.teamName,
    }),
    platform: meeting.platform,
    meetingUrl: meeting.meetingUrl,
    status: meeting.status,
    botState: meeting.botState,
    scheduledStartedAt: meeting.startedAt?.toISOString() ?? null,
    scheduledEndedAt: meeting.endedAt?.toISOString() ?? null,
    startedAt: getTranscriptStartedAt(meeting, recordingParts),
    endedAt:
      (recordingParts.length > 1
        ? recordingParts.at(-1)?.endedAt?.toISOString()
        : meeting.recordedEndedAt?.toISOString()) ??
      meeting.endedAt?.toISOString() ??
      null,
    updatedAt: (
      meeting.updatedAt ??
      meeting.createdAt ??
      meeting.startedAt ??
      new Date(0)
    ).toISOString(),
    durationMs:
      recordingParts.length > 1 &&
      recordingParts.every((recording) => recording.durationMs !== null)
        ? recordingParts.reduce(
            (total, recording) => total + (recording.durationMs ?? 0),
            0,
          )
        : getTranscriptDurationMs(meeting.recordedDurationMs) ??
          getTranscriptDurationMs(meeting.transcriptDurationMs) ??
          null,
    silentJobId: meeting.silentJobId,
    transcriptQuotaExhausted: meeting.transcriptQuotaExhausted,
    transcriptJobStatus: meeting.transcriptJobStatus,
    speakerLabelCounts: meeting.speakerLabelCounts,
    translationLanguage: normalizeTranslationLanguage(
      meeting.translationLanguage,
    ),
    translationSummary: buildMeetingTranslationSummary({
      errorMessage: meeting.translationErrorMessage,
      status: meeting.translationStatus,
      totalSegments: displaySegments.length,
      translatedSegments: displaySegments.filter((segment) =>
        Boolean(segment.translatedText?.trim()),
      ).length,
    }),
    audioUrl:
      recordingParts.length > 1
        ? null
        : meeting.audioObjectKey ||
            (meeting.recallRecordingId && meeting.status !== "recording")
          ? `/api/meetings/${meeting.id}/audio`
          : null,
    recordingParts: recordingParts.map((recording) => ({
      audioUrl: `/api/meetings/${meeting.id}/audio?recording=${recording.id}`,
      durationMs: recording.durationMs,
      endedAt: recording.endedAt?.toISOString() ?? null,
      id: recording.id,
      startedAt: recording.startedAt?.toISOString() ?? null,
    })),
    visualAssets: visualAssets.map((asset) => ({
      id: asset.id,
      capturedAt: asset.capturedAt?.toISOString() ?? null,
      timestampMs: asset.timestampMs,
      url: `/api/meetings/${meeting.id}/images/${asset.id}`,
    })),
    segments: displaySegments.map((segment) => ({
      ...segment,
      emotionLabel: normalizeEmotionLabel(segment.emotionLabel),
    })),
    speakerAliases,
    speakerSuggestions: speakerSuggestions.map(person => ({ ...person,
      name: speakerAliases.findLast(alias => alias.alias.trim().toLowerCase() === person.email.trim().toLowerCase())?.canonicalName ?? person.name,
    })),
    accessScope,
    canDelete: Boolean(meeting.canDelete),
    canManage: Boolean(meeting.canManage),
    accessPeople,
    entities: normalizeMeetingTranscriptEntities(entities),
  };
}

export async function getMeetingFollowupSourceForWorkspace(
  workspace: WorkspaceContext,
  meetingId: string,
): Promise<MeetingFollowupRecord | null> {
  const parsedMeetingId = uuidSchema.safeParse(meetingId);

  if (!parsedMeetingId.success) {
    return null;
  }

  const [meeting] = await db
    .select({
      id: meetings.id,
      teamId: meetings.teamId,
      ownerName: users.name,
      ownerEmail: users.email,
      recordedParticipantCount: sql<number>`(
        select count(distinct coalesce(nullif(lower(btrim(${meetingParticipantTimeline.email})), ''),
          nullif(lower(btrim(${meetingParticipantTimeline.name})), '')))
        from ${meetingParticipantTimeline}
        where ${meetingParticipantTimeline.meetingId} = ${meetings.id}
      )`.mapWith(Number),
      title: meetings.title,
      status: meetings.status,
      startedAt: meetings.startedAt,
      createdAt: meetings.createdAt,
      updatedAt: meetings.updatedAt,
      aiFollowup: meetings.aiFollowup,
      lastSpeakerEditMs: sql<number>`(select extract(epoch from max(${meetingSpeakerChanges.createdAt})) * 1000
        from ${meetingSpeakerChanges} where ${meetingSpeakerChanges.meetingId} = ${meetings.id})`.mapWith(Number),
      attributionRevision: meetings.attributionRevision,
      recordedStartedAt: latestRecordingStartedAtSubquery(meetings.id),
      recordedEndedAt: latestRecordingEndedAtSubquery(meetings.id),
      transcriptJobStatus: sql<TranscriptJobStatus | null>`(
        select ${transcriptJobs.status}
        from ${transcriptJobs}
        where ${transcriptJobs.meetingId} = ${meetings.id}
        order by ${transcriptJobs.createdAt} desc
        limit 1
      )`,
      calendarAttendeeEmails: getMeetingAttendeeEmailsSnapshot(),
      canManage: getMeetingManagerCondition(workspace),
    })
    .from(meetings)
    .leftJoin(calendarEvents, eq(calendarEvents.id, meetings.calendarEventId))
    .leftJoin(users, eq(users.id, meetings.ownerUserId))
    .where(
      and(
        eq(meetings.id, parsedMeetingId.data),
        getReadableMeetingsCondition(workspace),
      ),
    )
    .limit(1);
  if (!meeting) {
    return null;
  }

  const [rawSegments, recordingParts] = await Promise.all([
    db
      .select({
        id: transcriptSegments.id,
        speaker: transcriptSegments.speaker,
        meetingSpeakerId: transcriptSegments.meetingSpeakerId,
        startMs: transcriptSegments.startMs,
        text: transcriptSegments.text,
      })
      .from(transcriptSegments)
      .where(
        and(
          eq(transcriptSegments.meetingId, meeting.id),
          inArray(
            transcriptSegments.jobId,
            currentTranscriptJobIdsSubquery(meeting.id),
          ),
        ),
      )
      .orderBy(
        asc(transcriptSegments.startMs),
        asc(transcriptSegments.endMs),
        asc(transcriptSegments.id),
      ),
    listCurrentTranscriptRecordings(meeting.id),
  ]);

  const canManage = Boolean(meeting.canManage);
  const [identitySegments, speakerAliases] = await Promise.all([
    attachSpeakerIdentities(meeting.id, rawSegments, { includeEmails: canManage, workspace }),
    canManage && rawSegments.some((segment) => !segment.meetingSpeakerId)
      ? listMeetingSpeakerAliases(meeting.teamId, meeting.id)
      : [],
  ]);
  const trustEligible = getTrustEligibleSegments(identitySegments, {
    name: meeting.ownerName,
    email: meeting.ownerEmail,
  }, meeting.recordedParticipantCount);
  const sourceSegments = identitySegments.map(
    ({
      id,
      speaker,
      sourceSpeaker,
      meetingSpeakerId,
      personId,
      speakerRevision,
      startMs,
      text,
    }) => ({
      id,
      speaker,
      sourceSpeaker,
      meetingSpeakerId: meetingSpeakerId ?? null,
      personId,
      speakerRevision,
      ...(trustEligible.has(id) ? { trustEligible: true } : {}),
      startMs,
      text,
    }),
  );

  return {
    id: meeting.id,
    title: getMeetingDisplayTitle({
      title: meeting.title,
      attendeeEmails: meeting.calendarAttendeeEmails,
      workspaceDomain: workspace.domain,
      workspaceName: workspace.teamName,
    }),
    status: meeting.status,
    startedAt: getTranscriptStartedAt(meeting, recordingParts),
    updatedAt: (
      meeting.updatedAt ??
      meeting.createdAt ??
      meeting.startedAt ??
      new Date(0)
    ).toISOString(),
    transcriptJobStatus: meeting.transcriptJobStatus,
    aiFollowup: meeting.aiFollowup,
    lastSpeakerEditMs: meeting.lastSpeakerEditMs ?? 0,
    lastRecordingEndedAt: meeting.recordedEndedAt?.toISOString() ?? null,
    attributionRevision: meeting.attributionRevision ?? 0,
    canManage,
    segments: sourceSegments.map((segment) => segment.meetingSpeakerId
      ? segment
      : applySpeakerAliasesToSegments([segment], speakerAliases)[0]),
    followupSource: {
      title: meeting.title,
      startedAt: (meeting.startedAt ?? meeting.createdAt)?.toISOString() ?? null,
      attributionRevision: meeting.attributionRevision ?? 0,
      segments: sourceSegments,
    },
  };
}

export async function listMeetingDetailRelatedMeetingsForWorkspace(
  workspace: WorkspaceContext,
  meetingId: string,
): Promise<MeetingDetailRelatedMeeting[]> {
  const parsedMeetingId = uuidSchema.safeParse(meetingId);

  if (!parsedMeetingId.success) {
    return [];
  }

  const [meetingItems, relationOverrides] = await Promise.all([
    loadReadableMeetingRelationNodes(workspace, parsedMeetingId.data),
    loadTeamMeetingRelationOverridesSafe(workspace.teamId),
  ]);
  const itemById = new Map(meetingItems.map((meeting) => [meeting.id, meeting]));
  const groups = resolveRelatedMeetingGroups(meetingItems, relationOverrides, {
    includeTitleKeys: true,
  });
  const relatedMeetingIds = getRelatedMeetingIds(groups, relationOverrides, parsedMeetingId.data);

  if (relatedMeetingIds.length === 0) {
    return [];
  }

  const transcriptPreviewEntries = await Promise.all(
    relatedMeetingIds.map(async (relatedMeetingId) => {
      const segments = await db
        .select({
          id: transcriptSegments.id,
          speaker: transcriptSegments.speaker,
          meetingSpeakerId: transcriptSegments.meetingSpeakerId,
          startMs: transcriptSegments.startMs,
          text: transcriptSegments.text,
        })
        .from(transcriptSegments)
        .where(
          and(
            eq(transcriptSegments.meetingId, relatedMeetingId),
            inArray(
              transcriptSegments.jobId,
              currentTranscriptJobIdsSubquery(relatedMeetingId),
            ),
          ),
        )
        .orderBy(asc(transcriptSegments.startMs))
        .limit(MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT + 1);

      const resolved = await attachSpeakerIdentities(relatedMeetingId, segments, { workspace });
      return [relatedMeetingId, resolved.map(({ id, speaker, startMs, text }) => ({ id, speaker, startMs, text }))] as const;
    }),
  );
  const transcriptPreviewByMeetingId = new Map(transcriptPreviewEntries);

  return relatedMeetingIds.flatMap((relatedMeetingId) => {
    const meeting = itemById.get(relatedMeetingId);

    if (!meeting) {
      return [];
    }

    const segments = transcriptPreviewByMeetingId.get(relatedMeetingId) ?? [];

    return [
      {
        id: meeting.id,
        title: meeting.title,
        startedAt: meeting.startedAt,
        transcriptPreview: segments.slice(
          0,
          MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT,
        ),
        hasMoreTranscriptSegments:
          segments.length > MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT,
      },
    ];
  });
}

async function loadTeamMeetingRelationOverridesSafe(
  teamId: string,
): Promise<MeetingRelationOverrides> {
  try {
    return await loadTeamMeetingRelationOverrides(teamId);
  } catch {
    return EMPTY_MEETING_RELATION_OVERRIDES;
  }
}

function normalizeMeetingTranscriptEntities(rows: MeetingTranscriptEntity[]) {
  const entities: MeetingTranscriptEntity[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const normalizedValue = row.normalizedValue.trim().toLowerCase();
    const type = row.type.trim().toLowerCase();
    const value = row.value.trim();

    if (!normalizedValue || !value || !isDisplayableMeetingEntityType(type)) {
      continue;
    }

    const key = `${type}:${normalizedValue}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    entities.push({
      aliases: normalizeMeetingEntityAliases(row.aliases),
      normalizedValue,
      type,
      value,
    });
  }

  return entities;
}

function normalizeMeetingEntityAliases(aliases: string[]) {
  if (!Array.isArray(aliases)) {
    return [];
  }

  return aliases
    .filter((alias): alias is string => typeof alias === "string")
    .map((alias) => alias.trim())
    .filter(Boolean);
}

function isDisplayableMeetingEntityType(type: string) {
  return type === "organization" || type === "name" || type === "money";
}

function isMeetingLibraryDurationSort(sort: MeetingLibrarySort) {
  return sort === "duration_asc" || sort === "duration_desc";
}

function isMeetingLibraryParticipantSort(sort: MeetingLibrarySort) {
  return sort === "participants_asc" || sort === "participants_desc";
}

function getMeetingLibraryPageMeetingIds(meetingsForPage: MeetingListItem[]) {
  const meetingIds = new Set<string>();

  for (const meeting of meetingsForPage) {
    meetingIds.add(meeting.id);

    for (const relatedMeeting of [...(meeting.relatedMeetings ?? []), ...(meeting.olderRelatedMeetings ?? [])]) {
      meetingIds.add(relatedMeeting.id);
    }
  }

  return Array.from(meetingIds);
}

function enrichMeetingLibraryItem({
  baseDetailsByMeetingId,
  meeting,
  now,
  recordingStatsByMeetingId,
  transcriptStatsByMeetingId,
}: {
  baseDetailsByMeetingId: Map<string, MeetingLibraryBaseDetails>;
  meeting: MeetingListItem;
  now: Date;
  recordingStatsByMeetingId: Map<string, MeetingLibraryRecordingStats>;
  transcriptStatsByMeetingId: Map<string, MeetingLibraryTranscriptStats>;
}): MeetingListItem {
  const baseDetails = baseDetailsByMeetingId.get(meeting.id);

  if (!baseDetails) {
    return meeting;
  }

  const recordingStats = recordingStatsByMeetingId.get(meeting.id);
  const transcriptStats = transcriptStatsByMeetingId.get(meeting.id);
  const durationMs =
    getTranscriptDurationMs(recordingStats?.durationMs) ??
    getTranscriptDurationMs(transcriptStats?.durationMs);
  const canRecoverBot =
    meeting.transcriptJobStatus !== "failed" &&
    isRecentFailedMeetingBotRecoveryEligible({
      canManage: baseDetails.canManage,
      now,
      platform: baseDetails.platform,
      segmentCount: transcriptStats?.segmentCount ?? 0,
      status: baseDetails.status,
      updatedAt: baseDetails.updatedAt.toISOString(),
    });

  return {
    ...meeting,
    ...(baseDetails.silentRecording ? { silentRecording: true } : {}),
    needsSpeakerLabel: baseDetails.needsSpeakerLabel ?? meeting.needsSpeakerLabel,
    ...(canRecoverBot
      ? { canRecoverBot: true, meetingUrl: baseDetails.meetingUrl }
      : {}),
    startedAt: (
      recordingStats?.startedAt ??
      baseDetails.startedAt ??
      baseDetails.createdAt
    ).toISOString(),
    endedAt:
      recordingStats?.endedAt?.toISOString() ??
      baseDetails.endedAt?.toISOString() ??
      null,
    ...(typeof durationMs === "number" ? { durationMs } : {}),
    participantCount: getMeetingParticipantCount({
      attendeeEmails: baseDetails.attendeeEmails,
      recognizedSpeakerCount: transcriptStats?.recognizedSpeakerCount,
      transcriptSegmentCount: transcriptStats?.segmentCount,
      status: baseDetails.status,
    }),
    ...(meeting.olderRelatedMeetings ? {
      olderRelatedMeetings: meeting.olderRelatedMeetings.map((relatedMeeting) =>
        enrichMeetingLibraryItem({ baseDetailsByMeetingId, meeting: relatedMeeting, now,
          recordingStatsByMeetingId, transcriptStatsByMeetingId })),
    } : {}),
    ...(meeting.relatedMeetings
      ? {
          relatedMeetings: meeting.relatedMeetings.map((relatedMeeting) =>
            enrichMeetingLibraryItem({
              baseDetailsByMeetingId,
              meeting: relatedMeeting,
              now,
              recordingStatsByMeetingId,
              transcriptStatsByMeetingId,
            }),
          ),
        }
      : {}),
  };
}

async function getMeetingLibraryRecordingStats(
  meetingIds: string[],
): Promise<Map<string, MeetingLibraryRecordingStats>> {
  const statsByMeetingId = new Map<
    string,
    MeetingLibraryRecordingStats
  >();

  if (meetingIds.length === 0) {
    return statsByMeetingId;
  }

  const rows = await db
    .select({
      createdAt: recordings.createdAt,
      durationMs: recordings.durationMs,
      endedAt: recordings.endedAt,
      meetingId: recordings.meetingId,
      startedAt: recordings.startedAt,
    })
    .from(recordings)
    .where(inArray(recordings.meetingId, meetingIds))
    .orderBy(desc(recordings.createdAt));

  for (const row of rows) {
    const existing = statsByMeetingId.get(row.meetingId);

    if (!existing) {
      statsByMeetingId.set(row.meetingId, {
        durationMs:
          typeof row.durationMs === "number" && row.durationMs > 0
            ? row.durationMs
            : null,
        endedAt: row.endedAt,
        startedAt: row.startedAt,
      });
      continue;
    }

    if (
      existing.durationMs === null &&
      typeof row.durationMs === "number" &&
      row.durationMs > 0
    ) {
      existing.durationMs = row.durationMs;
    }
  }

  return statsByMeetingId;
}

async function getMeetingLibraryTranscriptStats(
  meetingIds: string[],
): Promise<Map<string, MeetingLibraryTranscriptStats>> {
  const statsByMeetingId = new Map<
    string,
    MeetingLibraryTranscriptStats
  >();

  if (meetingIds.length === 0) {
    return statsByMeetingId;
  }

  const rows = (await databaseSql`
    select
      meeting_id,
      duration_ms,
      recognized_speaker_count,
      segment_count
    from app_private.meeting_library_transcript_stats(
      ${meetingIds}::uuid[]
    )
  `) as Array<{
    duration_ms: number | null;
    meeting_id: string;
    recognized_speaker_count: number;
    segment_count: number;
  }>;

  for (const row of rows) {
    statsByMeetingId.set(row.meeting_id, {
      durationMs: row.duration_ms,
      recognizedSpeakerCount: row.recognized_speaker_count,
      segmentCount: row.segment_count,
    });
  }

  return statsByMeetingId;
}

async function listMeetingSpeakerSuggestions(
  meetingId: string,
  calendarAttendeeEmails: unknown,
): Promise<SpeakerSuggestion[]> {
  const [rows, participantRows] = await Promise.all([
    db
      .select({
        email: meetingAttendees.email,
        name: users.name,
      })
      .from(meetingAttendees)
      .leftJoin(users, eq(users.email, meetingAttendees.email))
      .where(eq(meetingAttendees.meetingId, meetingId))
      .orderBy(asc(meetingAttendees.email))
      .limit(100),
    db
      .select({
        email: meetingParticipantTimeline.email,
        name: meetingParticipantTimeline.name,
      })
      .from(meetingParticipantTimeline)
      .where(eq(meetingParticipantTimeline.meetingId, meetingId))
      .orderBy(asc(meetingParticipantTimeline.startMs))
      .limit(200),
  ]);
  const attendeeEmails = new Set(
    Array.isArray(calendarAttendeeEmails)
      ? calendarAttendeeEmails.filter(
          (email): email is string =>
            typeof email === "string" && email.trim().length > 0,
        )
      : [],
  );

  for (const row of rows) {
    attendeeEmails.add(row.email);
  }

  const namesByEmail = new Map(
    rows.map((row) => [row.email, row.name?.trim() || null]),
  );
  const uniqueFullNameByFirstName = getUniqueFullNameByFirstName(
    participantRows.flatMap((row) => (row.name ? [row.name] : [])),
  );

  return Array.from(attendeeEmails)
    .sort()
    .map((email) => {
      const fallbackName = formatNameFromEmail(email);

      return {
        email,
        name:
          namesByEmail.get(email) ||
          getUniqueFullNameForFirstNameAlias(
            fallbackName,
            uniqueFullNameByFirstName,
          ) ||
          fallbackName,
      };
    });
}

function getMeetingAttendeeEmailsSnapshot() {
  return sql<string[]>`coalesce(
    ${calendarEvents.attendeeEmails},
    (
      select jsonb_agg(${meetingAttendees.email} order by ${meetingAttendees.email})
      from ${meetingAttendees}
      where ${meetingAttendees.meetingId} = ${meetings.id}
    ),
    '[]'::jsonb
  )`;
}

export async function listMeetingAccessPeople(
  meetingId: string,
  ownerUserId: string,
): Promise<MeetingAccessPerson[]> {
  const rows = await db
    .select({
      email: meetingAccessSources.recipientEmail,
      id: users.id,
      name: users.name,
    })
    .from(meetingAccessSources)
    .leftJoin(
      users,
      sql`lower(${users.email}) = ${meetingAccessSources.recipientEmail}`,
    )
    .where(
      and(
        eq(meetingAccessSources.meetingId, meetingId),
        isNull(meetingAccessSources.revokedAt),
      ),
    )
    .orderBy(asc(meetingAccessSources.recipientEmail));

  return Array.from(
    new Map(
      rows
        .filter(({ id }) => id !== ownerUserId)
        .map(({ email, name }) => [email, { email, name }]),
    ).values(),
  );
}

function normalizeEmotionLabel(value: string | null) {
  return value === "hard" || value === "chill" || value === "neutral"
    ? value
    : null;
}

export async function listWorkspaceShareRecipients(
  workspace: WorkspaceContext,
): Promise<ShareRecipient[]> {
  return db
    .select({
      email: users.email,
      name: users.name,
    })
    .from(teamMemberships)
    .innerJoin(users, eq(teamMemberships.userId, users.id))
    .where(
      and(
        eq(teamMemberships.teamId, workspace.teamId),
        ne(teamMemberships.userId, workspace.userId),
        ne(teamMemberships.role, "external"),
      ),
    )
    .orderBy(asc(users.email))
    .limit(100);
}
