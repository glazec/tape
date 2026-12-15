import type { MeetingTranslationSummary } from "@/lib/meeting-translation-status";

export function shouldShowTranslationPanel(
  summary: MeetingTranslationSummary,
  translationTargetChanged: boolean,
) {
  return (
    summary.totalSegments > 0 &&
    (summary.status !== "completed" || translationTargetChanged)
  );
}

export function shouldShowTranslationAction(
  summary: MeetingTranslationSummary,
  translationTargetChanged: boolean,
) {
  return (
    translationTargetChanged ||
    summary.status === "not_started" ||
    summary.status === "partial" ||
    summary.status === "not_needed" ||
    summary.status === "failed"
  );
}

export function getTranslationStatusTitle(summary: MeetingTranslationSummary) {
  if (summary.status === "queued") {
    return "Translation queued";
  }

  if (summary.status === "running") {
    return "Translation in progress";
  }

  if (summary.status === "partial") {
    return "Translation partially available";
  }

  if (summary.status === "failed") {
    return "Translation did not finish";
  }

  if (summary.status === "not_needed") {
    return "Translation not needed";
  }

  return "Translation not started";
}

export function getTranslationStatusBody(
  summary: MeetingTranslationSummary,
  translationLanguageLabel: string,
) {
  if (summary.status === "queued") {
    return " Waiting for translation to start. You can read the original now.";
  }

  if (summary.status === "running") {
    return ` ${translationLanguageLabel} view will appear here automatically.`;
  }

  if (summary.status === "partial") {
    return " You can read the translated lines or switch to the original.";
  }

  if (summary.status === "failed") {
    return " Original transcript is still available.";
  }

  if (summary.status === "not_needed") {
    return ` This transcript already appears to be ${translationLanguageLabel}.`;
  }

  return ` Start ${translationLanguageLabel} translation when you need it.`;
}
