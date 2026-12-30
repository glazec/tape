import { isSilentRecording } from "@/lib/recording-silence";
import { SILENT_RECORDING } from "@/lib/silent-transcription";
import { markTranscriptJobFailedSafely } from "@/lib/transcript-job-failure";
import { runIntelSearch } from "@/inngest/intel-search";
import { generateIntelOnTranscript, reconcileMeetingIntel } from "@/inngest/meeting-intel";
import { processRecallCalendarDelivery } from "@/inngest/recall-calendar-webhook";
import { listRecallMeetingsToReconcile, reconcileRecallMeeting } from "@/lib/recall-meeting-reconciliation";
import { z } from "zod";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { db } from "@/db/client";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";
import { transcriptJobs, transcriptSegments } from "@/db/schema";
import { inngest } from "./client";
import { reconcileMeetingEmails, sendMeetingEmail } from "./meeting-email";
import { generateMeetingFollowupOnTranscript, translateSharedFollowup } from "./meeting-followup";
import { shareMeetingWithParticipantsOnTranscript } from "./meeting-participant-sharing";
import { generatePersonProfileOnTranscript, generatePersonTimelineOnMeeting, queuePersonProfilesOnTranscript } from "./person-profile";
import { completedCurrentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";
import { convertVideoObjectToAudio } from "@/lib/media-conversion";
import { createReadUrl } from "@/lib/r2";
import {
  dispatchPendingLocationReminderSchedules,
  markLocationReminderDeliveryFailed,
  sendScheduledLocationReminder,
} from "@/lib/location-reminders";
import { ELEVENLABS_BATCH_MODEL } from "@/lib/elevenlabs-model";
import { getMeetingVocabularyKeyterms } from "@/lib/team-vocabulary";
import {
  shouldChunkTranscription,
} from "@/lib/transcript-chunking";
import {
  getPendingTranscriptSubmission,
  pendingSubmissionCondition,
  recordTranscriptSubmission,
} from "@/lib/transcript-submission";
import { completeUploadedVideoConversion } from "@/lib/transcription-records";
import { createElevenLabsTranscriptJob } from "@/lib/vendors/elevenlabs";
import {
  getStoredMeetingTranslationLanguage,
  markMeetingTranslationCompleted,
  markMeetingTranslationFailed,
  markMeetingTranslationFailedIfActive,
  markMeetingTranslationRunning,
} from "@/lib/meeting-translation-jobs";
import {
  polishTranscriptSegmentsInOriginalLanguage,
  TRANSLATION_BATCH_SIZE,
  translateTranscriptSegments,
} from "@/lib/vendors/openrouter";
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  translationLanguageSchema,
} from "@/lib/meeting-translation-language";
import {
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  scheduleRecallBot,
} from "@/lib/vendors/recall";
import { syncRecallCalendarEventsForAllConnectedUsers } from "@/lib/recall-calendar-bulk-sync";
import { listMissingCalendarHistory, repairCalendarHistoryEvent } from "@/lib/calendar-history-repair";
import { SPEAKER_INFERENCE_TIMEOUT_SECONDS } from "@/lib/manual-transcript-speaker-labels";
import { reconcileStaleMeetingJobs } from "@/lib/stale-meeting-jobs";
import { stopBotsForExhaustedWorkspaces } from "@/lib/provider-credit-enforcement";
import { dispatchQueuedUploadTranscriptions } from "@/lib/upload-transcription-dispatch";
import {
  assertMeetingHasProviderCredit,
  assertWorkspaceHasProviderCredit,
  ProviderCreditExhaustedError,
} from "@/lib/provider-credit";
import {
  markEmptyTranscriptRecoveryFailed,
  prepareEmptyTranscriptRecovery,
} from "@/lib/empty-transcript-recovery";

const appUrlSchema = z.string().trim().url();

const scheduleMeetingBotDataSchema = z.object({
  meetingUrl: z.url(),
  startAt: z.iso.datetime().optional(),
  teamId: z.uuid(),
});
const deleteRecallBotDataSchema = z.object({
  botId: z.string().trim().min(1),
});
const deleteRecallCalendarEventBotDataSchema = z.object({
  calendarEventId: z.string().trim().min(1),
});

const transcribeAudioDataSchema = z.union([
  z.object({
    audioUrl: z.url(),
    meetingId: z.uuid(),
    mediaAssetId: z.uuid().optional(),
    recordingId: z.uuid().optional(),
    transcriptJobId: z.uuid().optional(),
  }),
  z.object({
    objectKey: z.string().min(1),
    meetingId: z.uuid(),
    mediaAssetId: z.uuid().optional(),
    recordingId: z.uuid().optional(),
    transcriptJobId: z.uuid().optional(),
  }),
]);
const TRANSCRIBE_AUDIO_RETRIES = 4;
const EMPTY_TRANSCRIPT_RECOVERY_RETRIES = 4;
const emptyTranscriptRecoveryDataSchema = z.object({
  meetingId: z.uuid(),
  objectKey: z.string().trim().min(1).optional(),
  recordingId: z.uuid().optional(),
  transcriptJobId: z.uuid(),
});

const convertVideoToAudioDataSchema = z.object({
  meetingId: z.uuid(),
  sourceMediaAssetId: z.uuid(),
  sourceObjectKey: z.string().min(1),
  audioMediaAssetId: z.uuid(),
  audioObjectKey: z.string().min(1),
  recordingId: z.uuid().optional(),
  transcriptJobId: z.uuid(),
});
const CONVERT_VIDEO_TO_AUDIO_RETRIES = 2;

const enrichTranscriptDataSchema = z.object({
  meetingId: z.uuid(),
  transcriptJobId: z.uuid().optional(),
  translateTranscript: z.boolean().optional(),
  translationLanguage: translationLanguageSchema.optional(),
  translateToChinese: z.boolean().optional(),
});
const ENRICH_TRANSCRIPT_RETRIES = 4;
const SEND_LOCATION_REMINDER_RETRIES = 4;
const locationReminderDataSchema = z.object({
  reminderId: z.uuid(),
  scheduleVersion: z.number().int().positive(),
  scheduledFor: z.iso.datetime(),
});

function getAppUrl() {
  return appUrlSchema.parse(process.env.NEXT_PUBLIC_APP_URL);
}

export const scheduleMeetingBot = inngest.createFunction(
  { id: "schedule-meeting-bot", triggers: [{ event: "meeting/schedule.bot" }] },
  async ({ event }) => {
    const data = scheduleMeetingBotDataSchema.parse(event.data);
    const appUrl = getAppUrl();
    await assertWorkspaceHasProviderCredit(data.teamId);

    return scheduleRecallBot({
      meetingUrl: data.meetingUrl,
      startAt: data.startAt,
      webhookUrl: `${appUrl}/api/recall/webhook`,
    });
  },
);

export const deleteRecallBot = inngest.createFunction(
  {
    id: "delete-recall-bot",
    retries: 4,
    triggers: [{ event: "meeting/delete.recall-bot" }],
  },
  async ({ event }) => {
    const data = deleteRecallBotDataSchema.parse(event.data);

    return deleteScheduledRecallBot({ botId: data.botId });
  },
);

export const deleteRecallCalendarEventBotJob = inngest.createFunction(
  {
    id: "delete-recall-calendar-event-bot",
    retries: 4,
    triggers: [{ event: "meeting/delete.recall-calendar-event-bot" }],
  },
  async ({ event }) => {
    const data = deleteRecallCalendarEventBotDataSchema.parse(event.data);

    return deleteRecallCalendarEventBot({
      calendarEventId: data.calendarEventId,
    });
  },
);

export const transcribeAudio = inngest.createFunction(
  {
    id: "transcribe-audio",
    retries: TRANSCRIBE_AUDIO_RETRIES,
    triggers: [{ event: "meeting/transcribe.audio" }],
  },
  async ({ event, step, attempt = 0 }) => {
    const data = transcribeAudioDataSchema.parse(event.data);

    try {
      const jobId = data.transcriptJobId;
      const submission = jobId
        ? await getPendingTranscriptSubmission(data.meetingId, jobId, data.recordingId)
        : null;
      if (jobId && !submission) {
        return { action: "skipped", reason: "submission_no_longer_pending" };
      }
      if (jobId && (event.id?.startsWith("recall-transcription:") || event.id?.startsWith("local-recorder-transcribe-"))) {
        const silent = await step.run("check-recording-silence", async () => {
          const url = "audioUrl" in data ? data.audioUrl : await createReadUrl({ key: data.objectKey });
          return isSilentRecording(url, jobId);
        });
        if (silent) {
          return step.run("skip-silent-recording", () => markTranscriptJobFailedSafely({
            meetingId: data.meetingId,
            transcriptJobId: jobId,
            errorMessage: SILENT_RECORDING,
          }));
        }
      }
      await assertMeetingHasProviderCredit(data.meetingId);

      const keyterms = await getMeetingVocabularyKeyterms(data.meetingId);

      if (jobId && submission && shouldChunkTranscription(submission.durationMs)) {
        const updated = await db
          .update(transcriptJobs)
          .set({
            billingKeytermsUsed: keyterms.length > 0,
            status: "running",
            updatedAt: new Date(),
          })
          .where(pendingSubmissionCondition(data.meetingId, jobId));
        if (updated.rowCount === 0) {
          return { action: "skipped", reason: "submission_no_longer_pending" };
        }

        return step.sendEvent("queue-chunked-transcription", {
          id: `chunked-transcription:${data.transcriptJobId}`,
          name: "meeting/transcribe.audio-in-chunks",
          data: {
            ...data,
            keyterms,
            model: ELEVENLABS_BATCH_MODEL,
          },
        });
      }

      const appUrl = getAppUrl();
      const audioUrl =
        "audioUrl" in data
          ? data.audioUrl
          : await createReadUrl({ key: data.objectKey });

      const response = await step.run(
        "create-elevenlabs-transcript-job",
        () =>
          createElevenLabsTranscriptJob({
            audioUrl,
            webhookUrl: new URL("/api/elevenlabs/webhook", appUrl).href,
            keyterms,
            metadata: buildTranscriptMetadata(data),
          }),
      );

      if (jobId && submission) {
        await recordTranscriptSubmission({
          meetingId: data.meetingId, transcriptJobId: jobId, recordingId: submission.recordingId,
          keytermsUsed: keyterms.length > 0, response,
        });
      }

      return response;
    } catch (error) {
      if (error instanceof ProviderCreditExhaustedError) {
        if (data.transcriptJobId) {
          await markSubmissionFailed(data.meetingId, data.transcriptJobId, error);
        }

        return { action: "skipped", reason: "credit_exhausted" };
      }

      if (data.transcriptJobId && attempt >= TRANSCRIBE_AUDIO_RETRIES) {
        await markSubmissionFailed(data.meetingId, data.transcriptJobId, error);
      }
      throw error;
    }
  },
);

export const recoverEmptyTranscript = inngest.createFunction(
  {
    id: "recover-empty-transcript",
    retries: EMPTY_TRANSCRIPT_RECOVERY_RETRIES,
    triggers: [{ event: "meeting/recover.empty-transcript" }],
  },
  async ({ event, step, attempt = 0 }) => {
    const data = emptyTranscriptRecoveryDataSchema.parse(event.data);

    try {
      const recovery = await step.run(
        "prepare-empty-transcript-recovery",
        () => prepareEmptyTranscriptRecovery(data),
      );

      return step.sendEvent("queue-empty-transcript-chunked-recovery", {
        id: `empty-transcript-chunked:${data.transcriptJobId}`,
        name: "meeting/transcribe.audio-in-chunks",
        data: recovery,
      });
    } catch (error) {
      if (attempt >= EMPTY_TRANSCRIPT_RECOVERY_RETRIES) {
        await markEmptyTranscriptRecoveryFailed({
          error,
          meetingId: data.meetingId,
          transcriptJobId: data.transcriptJobId,
        });
      }

      throw error;
    }
  },
);

export const convertVideoToAudio = inngest.createFunction(
  {
    id: "convert-video-to-audio",
    retries: CONVERT_VIDEO_TO_AUDIO_RETRIES,
    triggers: [{ event: "meeting/convert.video-to-audio" }],
  },
  async ({ event, step, attempt = 0 }) => {
    const data = convertVideoToAudioDataSchema.parse(event.data);

    try {
      await convertVideoObjectToAudio({
        sourceObjectKey: data.sourceObjectKey,
        audioObjectKey: data.audioObjectKey,
      });

      const transcription = await completeUploadedVideoConversion({
        meetingId: data.meetingId,
        audioMediaAssetId: data.audioMediaAssetId,
        audioObjectKey: data.audioObjectKey,
        recordingId: data.recordingId,
        transcriptJobId: data.transcriptJobId,
      });

      return step.sendEvent("queue-audio-transcription", {
        id: `upload-transcription:${data.transcriptJobId}`,
        name: "meeting/transcribe.audio",
        data: transcription,
      });
    } catch (error) {
      if (attempt >= CONVERT_VIDEO_TO_AUDIO_RETRIES) {
        await markSubmissionFailed(data.meetingId, data.transcriptJobId, error);
      }
      throw error;
    }
  },
);

export const enrichTranscript = inngest.createFunction(
  {
    id: "enrich-transcript",
    concurrency: { limit: 1, key: "event.data.meetingId" },
    onFailure: async ({ event, error }) => {
      const data = enrichTranscriptDataSchema.parse(event.data.event.data);
      const shouldTranslate =
        data.translateTranscript ?? data.translateToChinese ?? true;

      if (shouldTranslate && data.transcriptJobId) {
        const failed = await markMeetingTranslationFailedIfActive(
          data.meetingId,
          error,
          data.transcriptJobId,
        );
        if (failed) captureProcessingOutcome("translation", event.data.run_id, "failure", error);
      }
    },
    retries: ENRICH_TRANSCRIPT_RETRIES,
    triggers: [{ event: "meeting/enrich.transcript" }],
  },
  async ({ event, step, runId, attempt = 0 }) => {
    const data = enrichTranscriptDataSchema.parse(event.data);
    const shouldTranslate =
      data.translateTranscript ?? data.translateToChinese ?? true;
    const translationLanguage =
      data.translationLanguage ?? DEFAULT_TRANSLATION_LANGUAGE;
    const loadSnapshot = async () => {
      const rows = await db
        .select({
          id: transcriptSegments.id,
          jobId: transcriptSegments.jobId,
          text: transcriptSegments.text,
          recognizing: sql<boolean>`exists (
            select 1 from transcript_jobs manual_job
            where manual_job.meeting_id = ${data.meetingId}
              and manual_job.id = ${data.transcriptJobId ?? null}::uuid
              and manual_job.provider = 'manual'
              and manual_job.speaker_inference_status = 'recognizing'
              and manual_job.updated_at >= now() - make_interval(secs => ${SPEAKER_INFERENCE_TIMEOUT_SECONDS})
          )`,
        })
        .from(transcriptSegments)
        .where(
          and(
            eq(transcriptSegments.meetingId, data.meetingId),
            data.transcriptJobId
              ? sql`${data.transcriptJobId} in ${completedCurrentGenerationJobIdsSubquery(data.meetingId)}`
              : event.ts
                ? sql`not exists (
                    select 1 from transcript_jobs replacement
                    where replacement.meeting_id = ${data.meetingId}
                      and replacement.mode = 'replace'
                      and replacement.created_at > ${new Date(event.ts)}
                  )`
                : undefined,
            inArray(
              transcriptSegments.jobId,
              completedCurrentGenerationJobIdsSubquery(data.meetingId),
            ),
          ),
        )
        .orderBy(
          asc(transcriptSegments.startMs),
          asc(transcriptSegments.endMs),
          asc(transcriptSegments.id),
        );
      if (rows[0]?.recognizing) return null;
      return {
        transcriptJobId: data.transcriptJobId ?? rows[0]?.jobId ?? null,
        segments: rows.map(({ id, text }) => ({ id, text })),
      };
    };
    let snapshot = await step.run("load-transcript-enrichment-generation", loadSnapshot);
    for (let poll = 0; !snapshot; poll += 1) {
      await step.sleep(`wait-for-manual-speakers-${poll}`, "5s");
      snapshot = await step.run(`reload-transcript-after-speakers-${poll}`, loadSnapshot);
    }
    if (!snapshot.transcriptJobId || snapshot.segments.length === 0) {
      return { action: "skipped", reason: "transcript_superseded" };
    }
    const { segments, transcriptJobId } = snapshot;
    const generationCondition = sql`${transcriptJobId} in ${completedCurrentGenerationJobIdsSubquery(data.meetingId)}`;
    try {
      await assertMeetingHasProviderCredit(data.meetingId);
      let newTranslatedCount = 0;

      if (shouldTranslate) {
        await step.run("prepare-transcript-translation", async () => {
          const storedTranslationLanguage =
            await getStoredMeetingTranslationLanguage(data.meetingId);

          if (storedTranslationLanguage !== translationLanguage) {
            await db
              .update(transcriptSegments)
              .set({ translatedText: sql`${transcriptSegments.translationCopies}->>${translationLanguage}`, updatedAt: new Date() })
              .where(
                and(
                  eq(transcriptSegments.meetingId, data.meetingId),
                  generationCondition,
                  inArray(
                    transcriptSegments.jobId,
                    completedCurrentGenerationJobIdsSubquery(data.meetingId),
                  ),
                ),
              );
          }

          const currentSegments = await db
            .select({
              translatedText: transcriptSegments.translatedText,
            })
            .from(transcriptSegments)
            .where(
              and(
                eq(transcriptSegments.meetingId, data.meetingId),
                generationCondition,
                inArray(
                  transcriptSegments.jobId,
                  completedCurrentGenerationJobIdsSubquery(data.meetingId),
                ),
              ),
            );

          if (
            currentSegments.some(
              (segment) => !segment.translatedText?.trim(),
            )
          ) {
            await markMeetingTranslationRunning(
              data.meetingId,
              translationLanguage,
              transcriptJobId,
            );
          }
        });

        for (
          let index = 0;
          index < segments.length;
          index += TRANSLATION_BATCH_SIZE
        ) {
          const batch = segments.slice(
            index,
            index + TRANSLATION_BATCH_SIZE,
          );
          const batchNumber = index / TRANSLATION_BATCH_SIZE;

          newTranslatedCount += await step.run(
            `translate-transcript-batch-${batchNumber}`,
            async () => {
              const currentSegments = await db
                .select({
                  id: transcriptSegments.id,
                  translatedText: transcriptSegments.translatedText,
                })
                .from(transcriptSegments)
                .where(
                  and(
                    eq(transcriptSegments.meetingId, data.meetingId),
                    generationCondition,
                    inArray(
                      transcriptSegments.jobId,
                      completedCurrentGenerationJobIdsSubquery(data.meetingId),
                    ),
                    inArray(
                      transcriptSegments.id,
                      batch.map((segment) => segment.id),
                    ),
                  ),
                );
              const translatedById = new Map(
                currentSegments.map((segment) => [
                  segment.id,
                  segment.translatedText,
                ]),
              );
              const pendingSegments = batch.filter(
                (segment) =>
                  translatedById.has(segment.id) &&
                  !translatedById.get(segment.id)?.trim(),
              );

              if (pendingSegments.length === 0) {
                return 0;
              }

              const translations = await translateTranscriptSegments(
                pendingSegments,
                {
                  batchSize: TRANSLATION_BATCH_SIZE,
                  meetingId: data.meetingId,
                  onTranslated: async (translatedRows) => {
                    for (const translation of translatedRows) {
                      await db
                        .update(transcriptSegments)
                        .set({
                          translatedText: translation.text,
                          translationCopies: sql`coalesce(${transcriptSegments.translationCopies}, '{}'::jsonb) || jsonb_build_object(${translationLanguage}::text, ${translation.text}::text)`,
                          updatedAt: new Date(),
                        })
                        .where(
                          and(
                            eq(transcriptSegments.id, translation.id),
                            generationCondition,
                          ),
                        );
                    }
                  },
                  targetLanguage: translationLanguage,
                },
              );

              return translations.length;
            },
          );
        }

        await step.run(
          "complete-transcript-translation",
          async () => {
            const currentSegments = await db
              .select({
                translatedText: transcriptSegments.translatedText,
              })
              .from(transcriptSegments)
              .where(
                and(
                  eq(transcriptSegments.meetingId, data.meetingId),
                  generationCondition,
                  inArray(
                    transcriptSegments.jobId,
                    completedCurrentGenerationJobIdsSubquery(data.meetingId),
                  ),
                ),
              );
            const completedCount = currentSegments.filter((segment) =>
              segment.translatedText?.trim(),
            ).length;

            if (currentSegments.length === 0) return 0;

            if (completedCount < segments.length) {
              throw new Error(
                `Translation incomplete: ${completedCount} of ${segments.length} lines translated`,
              );
            }

            const completed = await markMeetingTranslationCompleted(
              data.meetingId,
              translationLanguage,
              transcriptJobId,
            );
            if (completed) captureProcessingOutcome("translation", runId, "success");
            return completedCount;
          },
        );
      }

      let newPolishedCount = 0;

      for (
        let index = 0;
        index < segments.length;
        index += TRANSLATION_BATCH_SIZE
      ) {
        const batch = segments.slice(
          index,
          index + TRANSLATION_BATCH_SIZE,
        );
        const batchNumber = index / TRANSLATION_BATCH_SIZE;

        newPolishedCount += await step.run(
          `polish-transcript-batch-${batchNumber}`,
          async () => {
            const currentSegments = await db
              .select({
                id: transcriptSegments.id,
                polishedText: transcriptSegments.polishedText,
              })
              .from(transcriptSegments)
              .where(
                and(
                  eq(transcriptSegments.meetingId, data.meetingId),
                  generationCondition,
                  inArray(
                    transcriptSegments.jobId,
                    completedCurrentGenerationJobIdsSubquery(data.meetingId),
                  ),
                  inArray(
                    transcriptSegments.id,
                    batch.map((segment) => segment.id),
                  ),
                ),
              );
            const polishedById = new Map(
              currentSegments.map((segment) => [
                segment.id,
                segment.polishedText,
              ]),
            );
            const pendingSegments = batch.filter(
              (segment) =>
                polishedById.has(segment.id) &&
                !polishedById.get(segment.id)?.trim(),
            );

            if (pendingSegments.length === 0) {
              return 0;
            }

            const polishedSegments =
              await polishTranscriptSegmentsInOriginalLanguage(
                pendingSegments,
                {
                  batchSize: TRANSLATION_BATCH_SIZE,
                  meetingId: data.meetingId,
                },
              );

            for (const polishedSegment of polishedSegments) {
              await db
                .update(transcriptSegments)
                .set({
                  polishedText: polishedSegment.text,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(transcriptSegments.id, polishedSegment.id),
                    generationCondition,
                  ),
                );
            }

            return polishedSegments.length;
          },
        );
      }

      await step.run("complete-transcript-polish", async () => {
        const currentSegments = await db
          .select({
            polishedText: transcriptSegments.polishedText,
          })
          .from(transcriptSegments)
          .where(
            and(
              eq(transcriptSegments.meetingId, data.meetingId),
              generationCondition,
              inArray(
                transcriptSegments.jobId,
                completedCurrentGenerationJobIdsSubquery(data.meetingId),
              ),
            ),
          );
        const polishedCount = currentSegments.filter((segment) =>
          segment.polishedText?.trim(),
        ).length;

        if (currentSegments.length === 0) return 0;

        if (polishedCount < segments.length) {
          throw new Error(
            `Original polish incomplete: ${polishedCount} of ${segments.length} lines polished`,
          );
        }

        return polishedCount;
      });

      return {
        polishedCount: newPolishedCount,
        translatedCount: newTranslatedCount,
      };
    } catch (error) {
      if (error instanceof ProviderCreditExhaustedError) {
        if (shouldTranslate) {
          const failed = await markMeetingTranslationFailed(data.meetingId, error, transcriptJobId);
          if (failed) captureProcessingOutcome("translation", runId, "failure", error);
        }

        return { action: "skipped", reason: "credit_exhausted" };
      }

      if (shouldTranslate && attempt >= ENRICH_TRANSCRIPT_RETRIES) {
        const failed = await markMeetingTranslationFailedIfActive(
          data.meetingId,
          error,
          transcriptJobId,
        );
        if (failed) captureProcessingOutcome("translation", runId, "failure", error);
      }
      throw error;
    }
  },
);

export const sendLocationReminder = inngest.createFunction(
  {
    id: "send-location-reminder",
    retries: SEND_LOCATION_REMINDER_RETRIES,
    triggers: [{ event: "meeting/send.location-reminder" }],
  },
  async ({ event, step, attempt = 0 }) => {
    const data = locationReminderDataSchema.parse(event.data);

    await step.sleepUntil(
      "wait-for-location-reminder",
      new Date(data.scheduledFor),
    );

    try {
      return await step.run("deliver-location-reminder", () =>
        sendScheduledLocationReminder(data),
      );
    } catch (error) {
      if (attempt >= SEND_LOCATION_REMINDER_RETRIES) {
        await markLocationReminderDeliveryFailed({
          error,
          reminderId: data.reminderId,
          scheduleVersion: data.scheduleVersion,
        });
      }
      throw error;
    }
  },
);

export const reconcileLocationReminderSchedules = inngest.createFunction(
  {
    id: "reconcile-location-reminder-schedules",
    triggers: [
      { event: "meeting/reconcile.location-reminder-schedules" },
      { cron: "5 * * * *" },
    ],
  },
  async () => dispatchPendingLocationReminderSchedules(),
);

export const syncRecallCalendarsHourly = inngest.createFunction(
  {
    id: "sync-recall-calendars-hourly",
    triggers: [{ cron: "0 * * * *" }],
  },
  async () => syncRecallCalendarEventsForAllConnectedUsers(),
);

export const repairCalendarHistory = inngest.createFunction(
  {
    id: "repair-calendar-history",
    triggers: [{ event: "calendar/history.repair" }],
    concurrency: { limit: 1, key: "event.data.connectionId" },
    retries: 3,
  },
  async ({ event, step }) => {
    const input = z.object({
      connectionId: z.uuid(), teamId: z.uuid(), userId: z.uuid(),
      requestedAt: z.iso.datetime(),
    }).parse(event.data);
    const candidates = await step.run("find-missing-events", () => listMissingCalendarHistory(input));
    let repaired = 0;
    for (const externalEventId of candidates) {
      const result = await step.run(`repair-${externalEventId}`, () =>
        repairCalendarHistoryEvent(input, externalEventId));
      if (result.action === "repaired") repaired += 1;
    }
    return { checked: candidates.length, repaired };
  },
);

export const enforceProviderCredit = inngest.createFunction(
  {
    id: "enforce-provider-credit",
    triggers: [{ cron: "*/5 * * * *" }],
  },
  async () => stopBotsForExhaustedWorkspaces(),
);

export const reconcileRecallMeetings = inngest.createFunction(
  {
    id: "reconcile-recall-meetings",
    retries: 3,
    concurrency: { limit: 1 },
    triggers: [{ cron: "*/5 * * * *" }, { event: "meeting/reconcile.recall" }],
  },
  async ({ step }) => {
    const meetings = await step.run("find-recall-meetings", listRecallMeetingsToReconcile);
    let failed = 0;
    for (const meeting of meetings) {
      try {
        await step.run(`reconcile-${meeting.id}`, () => reconcileRecallMeeting(meeting));
      } catch {
        failed += 1;
      }
    }
    if (failed) throw new Error(`Recall reconciliation failed for ${failed} meetings`);
    return { checked: meetings.length };
  },
);

const retryMeetingDeliveries = inngest.createFunction(
  {
    id: "retry-meeting-deliveries",
    concurrency: { limit: 4 },
    triggers: [{ cron: "* * * * *" }, { event: "meeting/cleanup.deleted" }],
  },
  async ({ event }) => {
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    return event.name === "meeting/cleanup.deleted"
      ? deliverMeetingTasks({ meetingId: z.uuid().parse(event.data.meetingId) })
      : deliverMeetingTasks();
  },
);

const reconcileStaleJobs = inngest.createFunction(
  {
    id: "reconcile-stale-meeting-jobs",
    triggers: [{ cron: "*/15 * * * *" }],
  },
  async () => {
    const dispatch = await dispatchQueuedUploadTranscriptions();
    const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
    const recovery = await recoverMissingTranscriptCallbacks();
    const reconciliation = await reconcileStaleMeetingJobs();

    return { ...dispatch, ...recovery, ...reconciliation };
  },
);

const syncResearch = inngest.createFunction(
  { id: "sync-meeting-research", concurrency: { limit: 1 }, retries: 1, triggers: [{ cron: "* * * * *" }] },
  async () => {
    if (!process.env.CAPY_API_KEY) return;
    const { syncMeetingResearch } = await import("@/lib/capy-research-results");
    const { sendReadyResearchEmails } = await import("@/lib/meeting-research-email");
    const results = await Promise.allSettled([syncMeetingResearch(), sendReadyResearchEmails()]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  },
);

export const functions = [
  syncResearch,
  generateIntelOnTranscript,
  reconcileMeetingIntel,
  runIntelSearch,
  scheduleMeetingBot,
  deleteRecallBot,
  deleteRecallCalendarEventBotJob,
  transcribeAudio,
  recoverEmptyTranscript,
  convertVideoToAudio,
  enrichTranscript,
  sendMeetingEmail,
  reconcileMeetingEmails,
  generateMeetingFollowupOnTranscript,
  translateSharedFollowup,
  shareMeetingWithParticipantsOnTranscript,
  queuePersonProfilesOnTranscript,
  generatePersonProfileOnTranscript,
  generatePersonTimelineOnMeeting,
  sendLocationReminder,
  reconcileLocationReminderSchedules,
  processRecallCalendarDelivery,
  syncRecallCalendarsHourly,
  repairCalendarHistory,
  enforceProviderCredit,
  reconcileStaleJobs,
  retryMeetingDeliveries,
  reconcileRecallMeetings,
];

function buildTranscriptMetadata(
  data: z.infer<typeof transcribeAudioDataSchema>,
) {
  const metadata: Record<string, string> = {};

  if ("objectKey" in data) {
    metadata.objectKey = data.objectKey;
  }

  metadata.meetingId = data.meetingId;

  if (data.mediaAssetId) {
    metadata.mediaAssetId = data.mediaAssetId;
  }

  if (data.recordingId) {
    metadata.recordingId = data.recordingId;
  }

  if (data.transcriptJobId) {
    metadata.transcriptJobId = data.transcriptJobId;
  }

  return metadata;
}

async function markSubmissionFailed(
  meetingId: string,
  transcriptJobId: string,
  error: unknown,
) {
  const failed = await db
    .update(transcriptJobs)
    .set({
      errorMessage: getErrorMessage(error),
      status: "failed",
      updatedAt: new Date(),
    })
    .where(pendingSubmissionCondition(meetingId, transcriptJobId));
  if (failed?.rowCount) captureProcessingOutcome("transcription", transcriptJobId, "failure", error);
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return "Transcription failed";
}
