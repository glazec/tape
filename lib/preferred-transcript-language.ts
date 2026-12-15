import { shouldAutoTranslateTranscript, type TranslationLanguage } from "@/lib/meeting-translation-language";
import type { MeetingTranscript } from "@/lib/meeting-queries";

export function applyPreferredTranscriptLanguage(meeting: MeetingTranscript, language: TranslationLanguage) {
  const storedLanguage = meeting.translationLanguage;
  meeting.segments = meeting.segments.map(segment => ({ ...segment,
    translatedText: segment.translationCopies?.[language] ?? (storedLanguage === language ? segment.translatedText : null),
  }));
  const translatedSegmentCount = meeting.segments.filter(segment => segment.translatedText?.trim()).length;
  const needsTranslation = shouldAutoTranslateTranscript(meeting.segments.map(segment => segment.text).join("\n"), language);
  const shouldPreserveTranslationStatus = storedLanguage === language && ["queued", "running", "failed"].includes(meeting.translationSummary.status);
  meeting.translationLanguage = language;
  meeting.translationSummary = {
    ...meeting.translationSummary,
    hasTranslations: translatedSegmentCount > 0,
    translatedSegments: translatedSegmentCount,
    status: translatedSegmentCount === meeting.segments.length && translatedSegmentCount > 0 ? "completed"
      : !needsTranslation ? "not_needed"
      : shouldPreserveTranslationStatus ? meeting.translationSummary.status : translatedSegmentCount ? "partial" : "not_started",
  };
}
