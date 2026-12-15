import { and, eq, ne, sql } from "drizzle-orm";
import { databaseSql, db } from "@/db/client";
import { meetings, transcriptJobs } from "@/db/schema";
import {
  countDashboardTranscriptWords,
  getDashboardUserSpeakerAliases,
  getDashboardWorkflowSummary,
  type DashboardWorkflowSegmentStats,
  type DashboardWorkflowSummaryModel,
} from "@/lib/dashboard-workflow-summary";
import type { TranscriptJobStatus } from "@/lib/meeting-display-status";
import type { WorkspaceContext } from "@/lib/workspace";
import {
  latestRecordingDurationMsSubquery,
  latestRecordingStartedAtSubquery,
  latestRecordingEndedAtSubquery,
  getTranscriptDurationMs,
} from "@/lib/meeting-query-fields";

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
