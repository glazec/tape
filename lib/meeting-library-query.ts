import { silentTranscriptJobId } from "@/lib/silent-transcription";
import { meetingStatusFields, speakerLabelCounts } from "@/lib/meeting-status-fields";
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { databaseSql, db } from "@/db/client";
import { getExcludedCalendarEventKind } from "@/lib/calendar-event-filter";
import { calendarEvents, meetings, recordings } from "@/db/schema";
import type { MeetingListItem } from "@/components/meeting-list";
import { needsMoreSpeakerLabels } from "@/lib/meeting-display-status";
import { isRecentFailedMeetingBotRecoveryEligible } from "@/lib/meeting-bot-recovery-policy";
import {
  parseMeetingLibrarySearchScope,
  parseMeetingLibrarySort,
  type MeetingLibrarySearchScope,
  type MeetingLibrarySort,
} from "@/lib/meeting-library-view-options";
import type { WorkspaceContext } from "@/lib/workspace";
import { getExternalParticipantKeys } from "@/lib/meeting-intelligence";
import { EMPTY_MEETING_RELATION_OVERRIDES } from "@/lib/meeting-relation-graph";
import { getCalendarSeriesKey } from "@/lib/meeting-share-matching";
import {
  getMeetingAccessScope,
  getPersonalReadableMeetingsCondition,
} from "@/lib/meeting-access-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import {
  type MeetingLibraryPageOptions,
  type MeetingLibraryPage,
  getMeetingParticipantNames,
  getMeetingParticipantCount,
  buildMeetingLibraryPage,
} from "@/lib/meeting-library-page";
import {
  getMeetingAttendeeEmailsSnapshot,
  getMeetingDisplayTitle,
  loadTeamMeetingRelationOverridesSafe,
  getTranscriptDurationMs,
} from "@/lib/meeting-query-fields";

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
