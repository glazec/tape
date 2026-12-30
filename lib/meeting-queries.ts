import { silentTranscriptJobId } from "@/lib/silent-transcription";
import { speakerLabelCounts } from "@/lib/meeting-status-fields";
import {
  currentAudioAssetPriority,
  currentVisualAssetCondition,
} from "@/lib/current-audio-asset";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  calendarEvents,
  localRecordingAttempts,
  mediaAssets,
  meetingAttendees,
  meetingEntities,
  meetingParts,
  meetingSpeakerChanges,
  meetingParticipantTimeline,
  meetings,
  recordings,
  transcriptJobs,
  transcriptSegments,
  users,
} from "@/db/schema";
import {
  buildMeetingLiveRevision,
  sanitizeSharedRecorderName,
} from "@/lib/meeting-live-revision";
import type { MeetingListItem } from "@/components/meeting-list";
import type {
  SpeakerSuggestion,
  TranscriptSegment,
} from "@/components/transcript-viewer";
import type { SessionUser } from "@/lib/auth";
import {
  currentGenerationJobIdsSubquery,
  completedCurrentGenerationJobIdsSubquery,
} from "@/lib/current-transcript-job";
import type { SpeakerLabelCounts, TranscriptJobStatus } from "@/lib/meeting-display-status";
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
import { getRelatedMeetingIds, resolveRelatedMeetingGroups } from "@/lib/meeting-relation-graph";
import { loadReadableMeetingRelationNodes } from "@/lib/meeting-relations";
import {
  getMeetingAccessScope,
  getReadableMeetingsCondition,
} from "@/lib/meeting-access-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import { type MeetingAccessPerson, listMeetingAccessPeople } from "@/lib/meeting-access-queries";
import {
  uuidSchema,
  latestRecordingDurationMsSubquery,
  latestRecordingStartedAtSubquery,
  latestRecordingEndedAtSubquery,
  getMeetingAttendeeEmailsSnapshot,
  getMeetingDisplayTitle,
  getTranscriptDurationMs,
  loadTeamMeetingRelationOverridesSafe,
} from "@/lib/meeting-query-fields";

export {
  DEFAULT_MEETING_LIBRARY_HISTORY_MONTHS,
  DEFAULT_RELATED_MEETING_HISTORY_MONTHS,
  MEETING_LIBRARY_HISTORY_MONTH_STEP,
  MAX_MEETING_LIBRARY_HISTORY_MONTHS,
  type MeetingLibraryPage,
  type MeetingLibraryPageOptions,
  buildMeetingLibraryPage,
} from "@/lib/meeting-library-page";
export {
  type ShareRecipient,
  type MeetingAccessPerson,
  listMeetingAccessPeople,
  listWorkspaceShareRecipients,
} from "@/lib/meeting-access-queries";
export {
  listMeetingsForWorkspace,
  listMeetingLibraryPageForWorkspace,
  prepareMeetingLibraryPage,
} from "@/lib/meeting-library-query";
export { getMeetingDashboardSummaryForWorkspace } from "@/lib/meeting-dashboard-query";

const MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT = 60;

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
  hasRecallBot?: boolean;
  activeLocalRecorders?: Array<{
    userId: string;
    name: string | null;
    email: string | null;
  }>;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  silentJobId?: string | null;
  transcriptQuotaExhausted?: boolean;
  transcriptJobStatus: TranscriptJobStatus | null;
  translationLanguage: TranslationLanguage;
  followupRevision?: string | null;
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

export async function ensureSessionWorkspaceAndReadMeetingTranscript(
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
            and recording_job.id in ${currentGenerationJobIdsSubquery(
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
          and recording_job.id in ${currentGenerationJobIdsSubquery(meetingId)}
        order by recording_job.created_at, recording_job.id
        limit 1
      ))`,
      sql`(
        select recording_job.created_at
        from ${transcriptJobs} recording_job
        where recording_job.recording_id = ${recordings.id}
          and recording_job.id in ${currentGenerationJobIdsSubquery(
            meetingId,
          )}
        order by recording_job.created_at, recording_job.id
        limit 1
      )`,
      sql`(
        select recording_job.id
        from ${transcriptJobs} recording_job
        where recording_job.recording_id = ${recordings.id}
          and recording_job.id in ${currentGenerationJobIdsSubquery(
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

// Keep the outer meetings.id qualified even when Drizzle selects from a single table.
const latestTranscriptStatus = sql<TranscriptJobStatus | null>`(
  select ${transcriptJobs.status}
  from ${transcriptJobs}
  where ${eq(transcriptJobs.meetingId, meetings.id)}
  order by ${transcriptJobs.createdAt} desc
  limit 1
)`;
const followupRevision = sql<string | null>`md5(${meetings.aiFollowup}::text)`;

const activeAttempt = sql`${localRecordingAttempts.meetingId} = ${meetings.id}
  and ${localRecordingAttempts.attemptState} = 'started'
  and ${localRecordingAttempts.expiresAt} > now()`;

const liveFields = {
  id: meetings.id,
  status: meetings.status,
  botState: meetings.botState,
  hasRecallBot: sql<boolean>`${meetings.recallBotId} is not null`,
  activeLocalRecorders: sql<{ userId: string }[]>`(
    select coalesce(jsonb_agg(jsonb_build_object('userId', ${localRecordingAttempts.userId})), '[]'::jsonb)
    from ${localRecordingAttempts} where ${activeAttempt}
  )`,
};

export async function getMeetingRefreshStatus(workspace: WorkspaceContext, meetingId: string) {
  const [row] = await db.select({
    ...liveFields,
    updatedAt: meetings.updatedAt,
    transcriptJobStatus: latestTranscriptStatus,
    translationStatus: meetings.translationStatus,
    followupRevision,
  }).from(meetings).where(and(
    eq(meetings.id, meetingId),
    getReadableMeetingsCondition(workspace),
  )).limit(1);
  if (!row) return undefined;

  // Match listReadableMeetingSources, including its ordering and visibility cap.
  const composedSources = await db
    .select(liveFields)
    .from(meetingParts)
    .innerJoin(meetings, eq(meetings.id, meetingParts.sourceMeetingId))
    .where(
      and(
        eq(meetingParts.meetingId, meetingId),
        getReadableMeetingsCondition(workspace),
      ),
    )
    .orderBy(asc(meetingParts.sortOrder), asc(meetings.startedAt), asc(meetings.createdAt), asc(meetings.id))
    .limit(20);

  const liveRevision = buildMeetingLiveRevision([row, ...composedSources]);
  return {
    meetingStatus: row.status,
    botState: row.botState,
    liveRevision,
    updatedAt: row.updatedAt,
    transcriptJobStatus: row.transcriptJobStatus,
    translationStatus: row.translationStatus,
    followupRevision: row.followupRevision,
  };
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
          and ${transcriptSegments.jobId} in ${completedCurrentGenerationJobIdsSubquery(meetings.id)}
      )`,
      speakerLabelCounts: speakerLabelCounts(sql`select ${meetings.id}`),
      aiFollowup: meetings.aiFollowup,
      lastSpeakerEditMs: sql<number>`(select extract(epoch from max(${meetingSpeakerChanges.createdAt})) * 1000
        from ${meetingSpeakerChanges} where ${meetingSpeakerChanges.meetingId} = ${meetings.id})`.mapWith(Number),
      attributionRevision: meetings.attributionRevision,
      recordedDurationMs: latestRecordingDurationMsSubquery(meetings.id),
      recordedStartedAt: latestRecordingStartedAtSubquery(meetings.id),
      recordedEndedAt: latestRecordingEndedAtSubquery(meetings.id),
      transcriptJobStatus: latestTranscriptStatus,
      followupRevision,
      silentJobId: silentTranscriptJobId(meetings.id),
      transcriptQuotaExhausted: sql<boolean>`exists (
        select 1 from ${transcriptJobs}
        where ${transcriptJobs.id} in ${currentGenerationJobIdsSubquery(meetings.id)}
          and ${transcriptJobs.status} = 'failed'
          and ${transcriptJobs.provider} = 'elevenlabs'
          and ${transcriptJobs.errorMessage} ~* '(^|[^a-z0-9_])quota_exceeded([^a-z0-9_]|$)'
      )`,
      audioObjectKey: mediaAssets.objectKey,
      calendarAttendeeEmails: getMeetingAttendeeEmailsSnapshot(),
      hasRecallBot: liveFields.hasRecallBot,
      activeLocalRecorders: sql<MeetingTranscript["activeLocalRecorders"]>`(
        select jsonb_agg(jsonb_build_object(
          'userId', ${localRecordingAttempts.userId}, 'name', ${users.name}, 'email', ${users.email}
        ) order by ${localRecordingAttempts.claimedAt}, ${localRecordingAttempts.createdAt})
        from ${localRecordingAttempts}
        left join ${users} on ${users.id} = ${localRecordingAttempts.userId}
        where ${activeAttempt}
      )`,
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
            completedCurrentGenerationJobIdsSubquery(meeting.id),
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
            and visual_job.id in ${currentGenerationJobIdsSubquery(meeting.id)}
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
    hasRecallBot: meeting.hasRecallBot,
    activeLocalRecorders: (meeting.activeLocalRecorders ?? []).map((recorder) =>
      accessScope === "workspace" ? recorder : {
        userId: recorder.userId,
        name: sanitizeSharedRecorderName(recorder.name),
        email: null,
      },
    ),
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
    followupRevision: meeting.followupRevision,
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
      transcriptJobStatus: latestTranscriptStatus,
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
            completedCurrentGenerationJobIdsSubquery(meeting.id),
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

  const times = await db.select({
    id: meetings.id,
    startedAt: latestRecordingStartedAtSubquery(meetings.id),
  }).from(meetings).where(and(
    inArray(meetings.id, relatedMeetingIds),
    getReadableMeetingsCondition(workspace),
  ));
  const recordingTimes = new Map(times.map(row => [row.id, row.startedAt?.toISOString()]));
  const visibleIds = relatedMeetingIds.filter(id => recordingTimes.has(id));

  const transcriptPreviewEntries = await Promise.all(
    visibleIds.map(async (relatedMeetingId) => {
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
              completedCurrentGenerationJobIdsSubquery(relatedMeetingId),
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

  return visibleIds.flatMap((relatedMeetingId) => {
    const meeting = itemById.get(relatedMeetingId);

    if (!meeting) {
      return [];
    }

    const segments = transcriptPreviewByMeetingId.get(relatedMeetingId) ?? [];

    return [
      {
        id: meeting.id,
        title: meeting.title,
        startedAt: recordingTimes.get(meeting.id) ?? meeting.startedAt,
        transcriptPreview: segments.slice(
          0,
          MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT,
        ),
        hasMoreTranscriptSegments:
          segments.length > MEETING_DETAIL_RELATED_TRANSCRIPT_SEGMENT_LIMIT,
      },
    ];
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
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

function normalizeEmotionLabel(value: string | null) {
  return value === "hard" || value === "chill" || value === "neutral"
    ? value
    : null;
}
