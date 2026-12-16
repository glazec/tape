import { z } from "zod";

import { ELEVENLABS_BATCH_MODEL } from "@/lib/elevenlabs-model";
import { deliverMeetingTasks } from "@/lib/meeting-outbox";
import { persistRecallMeetingVideoFrames } from "@/lib/meeting-video-frames";
import {
  cleanupCompletedTranscriptChunks,
  type CompletedTranscriptChunk,
  markChunkedTranscriptJobFailed,
  persistCompletedTranscriptChunks,
  prepareTranscriptAudioChunks,
  transcribePreparedTranscriptChunk,
} from "@/lib/transcript-chunk-worker";
import { imageWorkerInngest } from "@/services/image-worker/client";

const extractionDataSchema = z.object({
  meetingId: z.uuid(),
  recallBotId: z.string().trim().min(1).optional(),
  recallRecordingId: z.string().trim().min(1),
});
const chunkedTranscriptionDataSchema = z
  .object({
    audioUrl: z.url().optional(),
    keyterms: z.array(z.string().trim().min(1)).default([]),
    meetingId: z.uuid(),
    model: z.enum(["scribe_v2", ELEVENLABS_BATCH_MODEL]).default("scribe_v2"),
    objectKey: z.string().trim().min(1).optional(),
    recallBotId: z.string().trim().min(1).optional(),
    recallRecordingId: z.string().trim().min(1).optional(),
    recordingId: z.uuid().optional(),
    transcriptJobId: z.uuid(),
  })
  .refine(
    (value) =>
      Boolean(
        value.audioUrl ||
          value.objectKey ||
          value.recallBotId ||
          value.recallRecordingId,
      ),
    { message: "Transcript media is required" },
  );

export const extractMeetingVideoFrames = imageWorkerInngest.createFunction(
  {
    concurrency: 1,
    id: "extract-meeting-video-frames",
    retries: 2,
    triggers: [{ event: "meeting/extract.video-frames" }],
  },
  async ({ event }) => {
    const data = extractionDataSchema.parse(event.data);

    return persistRecallMeetingVideoFrames(data);
  },
);

const CHUNKED_TRANSCRIPTION_RETRIES = 2;

export const transcribeMeetingInChunks = imageWorkerInngest.createFunction(
  {
    concurrency: 1,
    id: "transcribe-meeting-in-chunks",
    retries: CHUNKED_TRANSCRIPTION_RETRIES,
    onFailure: async ({ event, error }) => {
      const data = chunkedTranscriptionDataSchema.parse(event.data.event.data);
      await markChunkedTranscriptJobFailed({
        error,
        meetingId: data.meetingId,
        transcriptJobId: data.transcriptJobId,
      });
    },
    triggers: [{ event: "meeting/transcribe.audio-in-chunks" }],
  },
  async ({ event, step, attempt = 0 }) => {
    const data = chunkedTranscriptionDataSchema.parse(event.data);
    let transcriptPersisted = false;

    try {
      const chunks = await step.run("prepare-audio-chunks", () =>
        prepareTranscriptAudioChunks(data),
      );
      const completedChunks: CompletedTranscriptChunk[] = [];

      for (const chunk of chunks) {
        completedChunks.push(
          await step.run(`transcribe-audio-chunk-${chunk.plan.index}`, () =>
            transcribePreparedTranscriptChunk({
              chunk,
              keyterms: data.keyterms,
              meetingId: data.meetingId,
              model: data.model,
              transcriptJobId: data.transcriptJobId,
            }),
          ),
        );
      }

      const result = await step.run("persist-chunked-transcript", () =>
        persistCompletedTranscriptChunks({
          chunks: completedChunks,
          meetingId: data.meetingId,
          model: data.model,
          ...(data.recordingId ? { recordingId: data.recordingId } : {}),
          transcriptJobId: data.transcriptJobId,
        }),
      );
      transcriptPersisted = true;

      if (result.meetingFinalized) {
        await step.run("queue-chunked-transcript-enrichment", () =>
          deliverMeetingTasks({
            meetingId: data.meetingId,
            transcriptJobId: data.transcriptJobId,
          }),
        );
      }
      await step.run("cleanup-transcript-chunks", () =>
        cleanupCompletedTranscriptChunks(completedChunks),
      );

      return result;
    } catch (error) {
      if (
        attempt >= CHUNKED_TRANSCRIPTION_RETRIES &&
        !transcriptPersisted
      ) {
        await markChunkedTranscriptJobFailed({
          error,
          meetingId: data.meetingId,
          transcriptJobId: data.transcriptJobId,
        });
      }

      throw error;
    }
  },
);

const archiveRecallRecordings = imageWorkerInngest.createFunction(
  {
    id: "archive-recall-recordings",
    concurrency: 1,
    retries: 2,
    triggers: [{ cron: "*/15 * * * *" }, { event: "meeting/archive.reconcile" }],
  },
  async ({ step }) => {
    const { pendingRecordingArchives, archiveRecording } = await import("@/lib/archive-recall");
    const pending = await step.run("find-recordings", pendingRecordingArchives);
    let failed = 0;
    for (const { id } of pending) {
      try {
        await step.run(`archive-${id}`, () => archiveRecording(id));
      } catch {
        failed++;
      }
    }
    if (failed) throw new Error(`Failed to archive ${failed} recordings`);
    return { checked: pending.length };
  },
);

export const functions = [
  extractMeetingVideoFrames,
  transcribeMeetingInChunks,
  archiveRecallRecordings,
];
