"use client";

import { pollMeetingStatus } from "@/lib/poll-meeting-status";
import { useEffect } from "react";
import { useRouter } from "next/navigation";

import {
  isTranslationActive,
  type MeetingTranslationStatus,
} from "@/lib/meeting-translation-status";
import {
  getMeetingDisplayStatus,
  type MeetingRecordStatus,
  type TranscriptJobStatus,
} from "@/lib/meeting-display-status";

const MEETING_AUTO_REFRESH_INTERVAL_MS = 5000;

type MeetingAutoRefreshProps = {
  botState?: string | null;
  hasLiveActivity?: boolean;
  liveRevision?: string | null;
  meetingStatus: MeetingRecordStatus;
  segmentCount: number;
  transcriptJobStatus?: TranscriptJobStatus | null;
  translationStatus?: MeetingTranslationStatus | null;
  watchLiveRecordingUntil?: number;
};

export function MeetingAutoRefresh(
  props: MeetingAutoRefreshProps & { meetingId: string; updatedAt: string },
) {
  const router = useRouter();
  const watchUntil = shouldAutoRefreshMeeting(props)
    ? undefined
    : props.watchLiveRecordingUntil ?? 0;
  const {
    meetingId,
    updatedAt,
    botState,
    liveRevision,
    meetingStatus,
    transcriptJobStatus,
    translationStatus,
  } = props;

  useEffect(() => {
    if (watchUntil !== undefined && !liveRevision && watchUntil <= Date.now()) return;
    return pollMeetingStatus(
      meetingId,
      MEETING_AUTO_REFRESH_INTERVAL_MS,
      (status) =>
        status.updatedAt !== updatedAt ||
        // Composed child viewers receive presentation statuses. The parent
        // compares raw capture state for every part through its revision.
        (liveRevision !== undefined && status.meetingStatus !== meetingStatus) ||
        (botState !== undefined && (status.botState ?? null) !== botState) ||
        (liveRevision !== undefined &&
          (status.liveRevision ?? null) !== (liveRevision ?? null)) ||
        status.transcriptJobStatus !== (transcriptJobStatus ?? null) ||
        (translationStatus && isTranslationActive(translationStatus)
          ? status.translationStatus !== translationStatus
          : false),
      () => router.refresh(),
      watchUntil,
    );
  }, [
    router,
    watchUntil,
    meetingId,
    updatedAt,
    botState,
    liveRevision,
    meetingStatus,
    transcriptJobStatus,
    translationStatus,
  ]);

  return null;
}

export function shouldAutoRefreshMeeting({
  hasLiveActivity,
  meetingStatus,
  transcriptJobStatus,
  translationStatus,
}: MeetingAutoRefreshProps) {
  if (hasLiveActivity) {
    return true;
  }

  if (translationStatus && isTranslationActive(translationStatus)) {
    return true;
  }

  const displayStatus = getMeetingDisplayStatus({
    meetingStatus,
    transcriptJobStatus,
  });

  return !["ready", "failed", "missed", "cancelled"].includes(displayStatus);
}
