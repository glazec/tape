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
  meetingStatus: MeetingRecordStatus;
  segmentCount: number;
  transcriptJobStatus?: TranscriptJobStatus | null;
  translationStatus?: MeetingTranslationStatus | null;
};

export function MeetingAutoRefresh(
  props: MeetingAutoRefreshProps & { meetingId: string; updatedAt: string },
) {
  const router = useRouter();
  const shouldRefresh = shouldAutoRefreshMeeting(props);
  const {
    meetingId,
    updatedAt,
    meetingStatus,
    transcriptJobStatus,
    translationStatus,
  } = props;

  useEffect(() => {
    if (!shouldRefresh) return;
    return pollMeetingStatus(
      meetingId,
      MEETING_AUTO_REFRESH_INTERVAL_MS,
      (status) =>
        status.updatedAt !== updatedAt ||
        status.meetingStatus !== meetingStatus ||
        status.transcriptJobStatus !== (transcriptJobStatus ?? null) ||
        (translationStatus && isTranslationActive(translationStatus)
          ? status.translationStatus !== translationStatus
          : false),
      () => router.refresh(),
    );
  }, [
    router,
    shouldRefresh,
    meetingId,
    updatedAt,
    meetingStatus,
    transcriptJobStatus,
    translationStatus,
  ]);

  return null;
}

export function shouldAutoRefreshMeeting({
  meetingStatus,
  transcriptJobStatus,
  translationStatus,
}: MeetingAutoRefreshProps) {
  if (translationStatus && isTranslationActive(translationStatus)) {
    return true;
  }

  const displayStatus = getMeetingDisplayStatus({
    meetingStatus,
    transcriptJobStatus,
  });

  return !["ready", "failed", "missed", "cancelled"].includes(displayStatus);
}
