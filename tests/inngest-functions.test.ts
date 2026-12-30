import { afterEach, describe, expect, it, vi } from "vitest";

const silence = vi.hoisted(() => ({ check: vi.fn(), skip: vi.fn() }));
vi.mock("@/lib/recording-silence", () => ({ isSilentRecording: silence.check }));
vi.mock("@/lib/transcript-job-failure", () => ({ markTranscriptJobFailedSafely: silence.skip }));

const recallRecovery = vi.hoisted(() => ({ list: vi.fn(), reconcile: vi.fn() }));
vi.mock("@/lib/recall-meeting-reconciliation", () => ({
  listRecallMeetingsToReconcile: recallRecovery.list,
  reconcileRecallMeeting: recallRecovery.reconcile,
}));

const {
  listMissingCalendarHistory,
  repairCalendarHistoryEvent,
  assertMeetingHasProviderCredit,
  assertWorkspaceHasProviderCredit,
  createElevenLabsTranscriptJob,
  completeUploadedVideoConversion,
  convertVideoObjectToAudio,
  createReadUrl,
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  dispatchPendingLocationReminderSchedules,
  getStoredMeetingTranslationLanguage,
  getMeetingVocabularyKeyterms,
  getPendingTranscriptSubmission,
  markMeetingTranslationCompleted,
  markMeetingTranslationFailed,
  markMeetingTranslationFailedIfActive,
  markMeetingTranslationRunning,
  markEmptyTranscriptRecoveryFailed,
  markLocationReminderDeliveryFailed,
  polishTranscriptSegmentsInOriginalLanguage,
  prepareEmptyTranscriptRecovery,
  scheduleRecallBot,
  select,
  sendScheduledLocationReminder,
  stopBotsForExhaustedWorkspaces,
  syncRecallCalendarEventsForAllConnectedUsers,
  translateTranscriptSegments,
  update,
} = vi.hoisted(() => ({
  listMissingCalendarHistory: vi.fn(),
  repairCalendarHistoryEvent: vi.fn(),
  assertMeetingHasProviderCredit: vi.fn(),
  assertWorkspaceHasProviderCredit: vi.fn(),
  createElevenLabsTranscriptJob: vi.fn(),
  completeUploadedVideoConversion: vi.fn(),
  convertVideoObjectToAudio: vi.fn(),
  createReadUrl: vi.fn(),
  deleteRecallCalendarEventBot: vi.fn(),
  deleteScheduledRecallBot: vi.fn(),
  dispatchPendingLocationReminderSchedules: vi.fn(),
  getStoredMeetingTranslationLanguage: vi.fn(),
  getMeetingVocabularyKeyterms: vi.fn().mockResolvedValue([]),
  getPendingTranscriptSubmission: vi.fn().mockResolvedValue({ durationMs: 30 * 60 * 1_000 }),
  markMeetingTranslationCompleted: vi.fn(),
  markMeetingTranslationFailed: vi.fn(),
  markMeetingTranslationFailedIfActive: vi.fn(),
  markMeetingTranslationRunning: vi.fn(),
  markEmptyTranscriptRecoveryFailed: vi.fn(),
  markLocationReminderDeliveryFailed: vi.fn(),
  polishTranscriptSegmentsInOriginalLanguage: vi.fn(),
  prepareEmptyTranscriptRecovery: vi.fn(),
  scheduleRecallBot: vi.fn(),
  select: vi.fn(),
  sendScheduledLocationReminder: vi.fn(),
  stopBotsForExhaustedWorkspaces: vi.fn(),
  syncRecallCalendarEventsForAllConnectedUsers: vi.fn(),
  translateTranscriptSegments: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/provider-credit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provider-credit")>()),
  assertMeetingHasProviderCredit,
  assertWorkspaceHasProviderCredit,
}));

vi.mock("@/lib/empty-transcript-recovery", () => ({
  markEmptyTranscriptRecoveryFailed,
  prepareEmptyTranscriptRecovery,
}));

vi.mock("@/db/client", () => ({
  db: {
    select,
    update,
  },
}));

vi.mock("@/lib/meeting-translation-jobs", () => ({
  getStoredMeetingTranslationLanguage,
  markMeetingTranslationCompleted,
  markMeetingTranslationFailed,
  markMeetingTranslationFailedIfActive,
  markMeetingTranslationRunning,
}));

vi.mock("@/lib/vendors/openrouter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vendors/openrouter")>()),
  polishTranscriptSegmentsInOriginalLanguage,
  translateTranscriptSegments,
}));

vi.mock("@/lib/r2", () => ({
  createReadUrl,
}));

vi.mock("@/lib/media-conversion", () => ({
  convertVideoObjectToAudio,
}));

vi.mock("@/lib/transcription-records", () => ({
  completeUploadedVideoConversion,
}));

vi.mock("@/lib/vendors/elevenlabs", () => ({
  createElevenLabsTranscriptJob,
}));

vi.mock("@/lib/vendors/recall", () => ({
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  scheduleRecallBot,
}));

vi.mock("@/lib/calendar-history-repair", () => ({ listMissingCalendarHistory, repairCalendarHistoryEvent }));

vi.mock("@/lib/recall-calendar-bulk-sync", () => ({
  syncRecallCalendarEventsForAllConnectedUsers,
}));

vi.mock("@/lib/provider-credit-enforcement", () => ({
  stopBotsForExhaustedWorkspaces,
}));

vi.mock("@/lib/location-reminders", () => ({
  dispatchPendingLocationReminderSchedules,
  markLocationReminderDeliveryFailed,
  sendScheduledLocationReminder,
}));

vi.mock("@/lib/team-vocabulary", () => ({
  getMeetingVocabularyKeyterms,
}));

vi.mock("@/lib/transcript-submission", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/transcript-submission")>(),
  getPendingTranscriptSubmission,
}));

type RunnableInngestFunction = {
  fn: (input?: unknown) => Promise<unknown>;
};

describe("Inngest functions", () => {
  it.each(["recall-transcription:", "local-recorder-transcribe-"])("skips silent %s before both provider paths", async prefix => {
    const { transcribeAudio } = await import("@/inngest/functions");
    const transcriptJobId = "22222222-2222-4222-8222-222222222222";
    const meetingId = "11111111-1111-4111-8111-111111111111";
    const source = prefix.startsWith("recall") ? { audioUrl: "https://example.com/audio.raw" } : { objectKey: "desktop.m4a" };
    silence.check.mockResolvedValueOnce(true);
    const sendEvent = vi.fn();
    await (transcribeAudio as unknown as RunnableInngestFunction).fn({
      event: { id: prefix + transcriptJobId, data: { meetingId, transcriptJobId, ...source } },
      step: { run: (_name: string, fn: () => unknown) => fn(), sendEvent },
    });
    expect(silence.skip).toHaveBeenCalledWith({ meetingId, transcriptJobId, errorMessage: expect.stringContaining("silent recording") });
    expect(createElevenLabsTranscriptJob).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.clearAllMocks();
    assertMeetingHasProviderCredit.mockReset();
    assertWorkspaceHasProviderCredit.mockReset();
    getStoredMeetingTranslationLanguage.mockReset();
    getPendingTranscriptSubmission.mockReset().mockResolvedValue({ durationMs: 30 * 60 * 1_000 });
    markMeetingTranslationCompleted.mockReset();
    markMeetingTranslationFailed.mockReset();
    markMeetingTranslationFailedIfActive.mockReset();
    markMeetingTranslationRunning.mockReset();
    markEmptyTranscriptRecoveryFailed.mockReset();
    polishTranscriptSegmentsInOriginalLanguage.mockReset();
    prepareEmptyTranscriptRecovery.mockReset();
    select.mockReset();
    translateTranscriptSegments.mockReset();
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("registers background workers and their triggers", async () => {
    const { functions } = await import("@/inngest/functions");

    expect(
      functions.map((fn) => ({
        id: fn.opts.id,
        triggers: fn.opts.triggers,
      })),
    ).toEqual([
      { id: "sync-meeting-research", triggers: [{ cron: "* * * * *" }] },
      { id: "generate-meeting-intel", triggers: [{ event: "meeting/enrich.transcript" }, { event: "meeting/intel.generate" }] },
      { id: "reconcile-meeting-intel", triggers: [{ cron: "17 * * * *" }] },
      { id: "run-intel-search", triggers: [{ event: "intel/search.requested" }] },
      {
        id: "schedule-meeting-bot",
        triggers: [{ event: "meeting/schedule.bot" }],
      },
      {
        id: "delete-recall-bot",
        triggers: [{ event: "meeting/delete.recall-bot" }],
      },
      {
        id: "delete-recall-calendar-event-bot",
        triggers: [{ event: "meeting/delete.recall-calendar-event-bot" }],
      },
      {
        id: "transcribe-audio",
        triggers: [{ event: "meeting/transcribe.audio" }],
      },
      {
        id: "recover-empty-transcript",
        triggers: [{ event: "meeting/recover.empty-transcript" }],
      },
      {
        id: "convert-video-to-audio",
        triggers: [{ event: "meeting/convert.video-to-audio" }],
      },
      {
        id: "enrich-transcript",
        triggers: [{ event: "meeting/enrich.transcript" }],
      },
      {
        id: "send-meeting-email",
        triggers: [{ event: "meeting/enrich.transcript" }, { event: "meeting/send.completion-email" }],
      },
      {
        id: "reconcile-meeting-emails",
        triggers: [{ cron: "*/5 * * * *" }],
      },
      {
        id: "generate-meeting-followup",
        triggers: [{ event: "meeting/enrich.transcript" }],
      },
      { id: "translate-shared-followup", triggers: [{ event: "meeting/translate.followup" }] },
      {
        id: "share-meeting-with-participants",
        triggers: [{ event: "meeting/enrich.transcript" }],
      },
      {
        id: "queue-person-profiles-on-transcript",
        triggers: [{ event: "meeting/enrich.transcript" }],
      },
      {
        id: "generate-person-profile-on-transcript",
        triggers: [{ event: "person/profile.generate" }],
      },
      {
        id: "generate-person-timeline-on-meeting",
        triggers: [{ event: "person/profile.generate" }, { event: "person/timeline.generate" }],
      },
      {
        id: "send-location-reminder",
        triggers: [{ event: "meeting/send.location-reminder" }],
      },
      {
        id: "reconcile-location-reminder-schedules",
        triggers: [
          { event: "meeting/reconcile.location-reminder-schedules" },
          { cron: "5 * * * *" },
        ],
      },
      {
        id: "process-recall-calendar-delivery",
        triggers: [{ event: "calendar/recall.delivery" }],
      },
      {
        id: "sync-recall-calendars-hourly",
        triggers: [{ cron: "0 * * * *" }],
      },
      {
        id: "repair-calendar-history",
        triggers: [{ event: "calendar/history.repair" }],
      },
      {
        id: "enforce-provider-credit",
        triggers: [{ cron: "*/5 * * * *" }],
      },
      {
        id: "reconcile-stale-meeting-jobs",
        triggers: [{ cron: "*/15 * * * *" }],
      },
      { id: "retry-meeting-deliveries", triggers: [{ cron: "* * * * *" }, { event: "meeting/cleanup.deleted" }] },
      {
        id: "reconcile-recall-meetings",
        triggers: [{ cron: "*/5 * * * *" }, { event: "meeting/reconcile.recall" }],
      },
    ]);
  });

  it("checks other Recall meetings after one fails and leaves the run retryable", async () => {
    recallRecovery.list.mockResolvedValue([{ id: "a", recall_bot_id: "bot-a" }, { id: "b", recall_bot_id: "bot-b" }]);
    recallRecovery.reconcile.mockRejectedValueOnce(new Error("temporary provider failure")).mockResolvedValueOnce({ action: "update" });
    const { reconcileRecallMeetings } = await import("@/inngest/functions");
    const run = vi.fn(async (_name, callback) => callback());
    const worker = reconcileRecallMeetings as unknown as RunnableInngestFunction;
    await expect(worker.fn({ event: { data: {} }, step: { run } })).rejects.toThrow("1 meetings");
    expect(recallRecovery.reconcile).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([name]) => name)).toEqual(["find-recall-meetings", "reconcile-a", "reconcile-b"]);
  });

  it("repairs history through durable per-event steps with connection-level concurrency", async () => {
    const { repairCalendarHistory } = await import("@/inngest/functions");
    const input = { connectionId: "11111111-1111-4111-8111-111111111111", teamId: "22222222-2222-4222-8222-222222222222", userId: "33333333-3333-4333-8333-333333333333", requestedAt: "2026-10-02T21:00:00.000Z" };
    listMissingCalendarHistory.mockResolvedValue(["event-1", "event-2"]);
    repairCalendarHistoryEvent.mockResolvedValueOnce({ action: "repaired" }).mockResolvedValueOnce({ action: "skipped" });
    const run = vi.fn(async (_name, callback) => callback());
    const worker = repairCalendarHistory as unknown as RunnableInngestFunction;
    await expect(worker.fn({ event: { data: input }, step: { run } })).resolves.toEqual({ checked: 2, repaired: 1 });
    expect(run.mock.calls.map(([name]) => name)).toEqual(["find-missing-events", "repair-event-1", "repair-event-2"]);
    expect(repairCalendarHistory.opts.concurrency).toEqual({ limit: 1, key: "event.data.connectionId" });
    expect(repairCalendarHistoryEvent).toHaveBeenCalledWith(input, "event-1");
  });

  it("checks workspace credit before scheduling a background bot", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    scheduleRecallBot.mockResolvedValue({ id: "bot_123" });
    const { scheduleMeetingBot } = await import("@/inngest/functions");

    await expect(
      (scheduleMeetingBot as unknown as RunnableInngestFunction).fn({
        event: {
          data: {
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            teamId: "11111111-1111-4111-8111-111111111111",
          },
        },
      }),
    ).resolves.toEqual({ id: "bot_123" });

    expect(assertWorkspaceHasProviderCredit).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(assertWorkspaceHasProviderCredit.mock.invocationCallOrder[0]).toBeLessThan(
      scheduleRecallBot.mock.invocationCallOrder[0],
    );
  });

  it("sleeps until the reminder schedule and then delivers it", async () => {
    const sleepUntil = vi.fn().mockResolvedValue(undefined);
    const run = vi
      .fn()
      .mockImplementation(
        async (_name: string, handler: () => Promise<unknown>) => handler(),
      );
    sendScheduledLocationReminder.mockResolvedValue({ action: "sent" });
    const { sendLocationReminder } = await import("@/inngest/functions");
    const data = {
      reminderId: "33333333-3333-4333-8333-333333333333",
      scheduleVersion: 2,
      scheduledFor: "2026-07-24T19:58:00.000Z",
    };

    await expect(
      (sendLocationReminder as unknown as RunnableInngestFunction).fn({
        attempt: 0,
        event: { data },
        step: { run, sleepUntil },
      }),
    ).resolves.toEqual({ action: "sent" });

    expect(sleepUntil).toHaveBeenCalledWith(
      "wait-for-location-reminder",
      new Date(data.scheduledFor),
    );
    expect(sendScheduledLocationReminder).toHaveBeenCalledWith(data);
  });

  it("marks a reminder failed only after the final delivery attempt", async () => {
    const error = new Error("OneSignal unavailable");
    const sleepUntil = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockRejectedValue(error);
    const { sendLocationReminder } = await import("@/inngest/functions");
    const data = {
      reminderId: "33333333-3333-4333-8333-333333333333",
      scheduleVersion: 2,
      scheduledFor: "2026-07-24T19:58:00.000Z",
    };

    await expect(
      (sendLocationReminder as unknown as RunnableInngestFunction).fn({
        attempt: 4,
        event: { data },
        step: { run, sleepUntil },
      }),
    ).rejects.toThrow("OneSignal unavailable");

    expect(markLocationReminderDeliveryFailed).toHaveBeenCalledWith({
      error,
      reminderId: data.reminderId,
      scheduleVersion: data.scheduleVersion,
    });
  });

  it("reconciles reminder schedules hourly and on demand", async () => {
    dispatchPendingLocationReminderSchedules.mockResolvedValue({
      dispatchedCount: 3,
    });
    const { reconcileLocationReminderSchedules } = await import(
      "@/inngest/functions"
    );

    await expect(
      (
        reconcileLocationReminderSchedules as unknown as RunnableInngestFunction
      ).fn(),
    ).resolves.toEqual({ dispatchedCount: 3 });
  });

  it("retries deletion of a displaced Recall bot", async () => {
    deleteScheduledRecallBot.mockResolvedValue({});
    const { deleteRecallBot } = await import("@/inngest/functions");

    await expect(
      (deleteRecallBot as unknown as RunnableInngestFunction).fn({
        event: { data: { botId: "scheduled_bot" } },
      }),
    ).resolves.toEqual({});
    expect(deleteScheduledRecallBot).toHaveBeenCalledWith({
      botId: "scheduled_bot",
    });
  });

  it("runs the hourly Recall Calendar repair sync", async () => {
    const syncResult = {
      connectionCount: 2,
      failedConnectionCount: 0,
      failures: [],
      syncedConnectionCount: 2,
      syncedEventCount: 7,
    };
    syncRecallCalendarEventsForAllConnectedUsers.mockResolvedValue(syncResult);

    const { syncRecallCalendarsHourly } = await import("@/inngest/functions");

    await expect(
      (syncRecallCalendarsHourly as unknown as RunnableInngestFunction).fn(),
    ).resolves.toEqual(syncResult);
    expect(syncRecallCalendarEventsForAllConnectedUsers).toHaveBeenCalledTimes(
      1,
    );
  });

  it("removes scheduled bots after provider credit is exhausted", async () => {
    const result = { failed: 0, stopped: 2 };
    stopBotsForExhaustedWorkspaces.mockResolvedValue(result);
    const { enforceProviderCredit } = await import("@/inngest/functions");

    await expect(
      (enforceProviderCredit as unknown as RunnableInngestFunction).fn(),
    ).resolves.toEqual(result);
    expect(stopBotsForExhaustedWorkspaces).toHaveBeenCalledOnce();
  });

  it("marks the transcript job failed when the final transcription attempt fails", async () => {
    const error = new Error(
      "ElevenLabs transcript job failed with 400 Bad Request",
    );
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    update.mockReturnValue({ set });
    createReadUrl.mockResolvedValue("https://cdn.example.com/audio.mp3");
    createElevenLabsTranscriptJob.mockRejectedValue(error);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const { transcribeAudio } = await import("@/inngest/functions");

    await expect(
      (transcribeAudio as unknown as RunnableInngestFunction).fn({
        attempt: 4,
        event: {
          data: {
            meetingId: "11111111-1111-4111-8111-111111111111",
            objectKey: "users/user_123/uploads/audio.mp3",
            transcriptJobId: "22222222-2222-4222-8222-222222222222",
          },
        },
        step: {
          run: vi.fn(
            async (_name: string, handler: () => Promise<unknown>) =>
              handler(),
          ),
        },
      }),
    ).rejects.toThrow("ElevenLabs transcript job failed with 400 Bad Request");

    expect(set).toHaveBeenCalledWith({
      errorMessage: "ElevenLabs transcript job failed with 400 Bad Request",
      status: "failed",
      updatedAt: expect.any(Date),
    });
    expect(where).toHaveBeenCalledTimes(1);
  });

  it("checkpoints provider submission before persisting its job id", async () => {
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    const run = vi.fn(
      async (_name: string, handler: () => Promise<unknown>) => handler(),
    );
    update.mockReturnValue({ set });
    createReadUrl.mockResolvedValue("https://cdn.example.com/audio.mp3");
    createElevenLabsTranscriptJob.mockResolvedValue({
      request_id: "provider_job_123",
    });
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
    const { transcribeAudio } = await import("@/inngest/functions");

    await expect(
      (transcribeAudio as unknown as RunnableInngestFunction).fn({
        event: {
          data: {
            meetingId: "11111111-1111-4111-8111-111111111111",
            objectKey: "users/user_123/uploads/audio.mp3",
            transcriptJobId: "22222222-2222-4222-8222-222222222222",
          },
        },
        step: { run },
      }),
    ).resolves.toEqual({ request_id: "provider_job_123" });

    expect(run).toHaveBeenCalledWith(
      "create-elevenlabs-transcript-job",
      expect.any(Function),
    );
    expect(createElevenLabsTranscriptJob).toHaveBeenCalledWith(expect.objectContaining({
      webhookUrl: "https://app.example.com/api/elevenlabs/webhook",
    }));
    expect(run.mock.invocationCallOrder[0]).toBeLessThan(
      set.mock.invocationCallOrder[0],
    );
    expect(set).toHaveBeenCalledWith({
      billingKeytermsUsed: false,
      providerJobId: "provider_job_123",
      status: "running",
      updatedAt: expect.any(Date),
    });
  });

  it("resolves fresh media before queuing chunked empty transcript recovery", async () => {
    const recovery = {
      keyterms: ["IOSG"],
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallBotId: "recall_bot_123",
      recallRecordingId: "recall_recording_123",
      recordingId: "33333333-3333-4333-8333-333333333333",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    };
    const run = vi.fn(
      async (_name: string, handler: () => Promise<unknown>) => handler(),
    );
    const sendEvent = vi.fn().mockResolvedValue({ ids: ["chunk_recovery"] });
    prepareEmptyTranscriptRecovery.mockResolvedValue(recovery);
    const { recoverEmptyTranscript } = await import("@/inngest/functions");
    const data = {
      meetingId: recovery.meetingId,
      recordingId: recovery.recordingId,
      transcriptJobId: recovery.transcriptJobId,
    };

    await expect(
      (recoverEmptyTranscript as unknown as RunnableInngestFunction).fn({
        event: { data },
        step: { run, sendEvent },
      }),
    ).resolves.toEqual({ ids: ["chunk_recovery"] });

    expect(prepareEmptyTranscriptRecovery).toHaveBeenCalledWith(data);
    expect(sendEvent).toHaveBeenCalledWith(
      "queue-empty-transcript-chunked-recovery",
      {
        id: `empty-transcript-chunked:${recovery.transcriptJobId}`,
        name: "meeting/transcribe.audio-in-chunks",
        data: recovery,
      },
    );
  });

  it("fails empty transcript recovery only after its final retry", async () => {
    const error = new Error("Recording source is unavailable");
    prepareEmptyTranscriptRecovery.mockRejectedValue(error);
    markEmptyTranscriptRecoveryFailed.mockResolvedValue({
      jobUpdated: true,
      meetingFinalized: false,
    });
    const { recoverEmptyTranscript } = await import("@/inngest/functions");
    const data = {
      meetingId: "11111111-1111-4111-8111-111111111111",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    };

    await expect(
      (recoverEmptyTranscript as unknown as RunnableInngestFunction).fn({
        attempt: 4,
        event: { data },
        step: {
          run: vi.fn(
            async (_name: string, handler: () => Promise<unknown>) =>
              handler(),
          ),
        },
      }),
    ).rejects.toThrow(error.message);
    expect(markEmptyTranscriptRecoveryFailed).toHaveBeenCalledWith({
      error,
      meetingId: data.meetingId,
      transcriptJobId: data.transcriptJobId,
    });
  });

  it("does not start transcription after the workspace credit is exhausted", async () => {
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    update.mockReturnValue({ set });
    const { ProviderCreditExhaustedError } = await import(
      "@/lib/provider-credit"
    );
    assertMeetingHasProviderCredit.mockRejectedValue(
      new ProviderCreditExhaustedError(5_000_000),
    );
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    const { transcribeAudio } = await import("@/inngest/functions");

    await expect(
      (transcribeAudio as unknown as RunnableInngestFunction).fn({
        event: {
          data: {
            meetingId: "11111111-1111-4111-8111-111111111111",
            objectKey: "users/user_123/uploads/audio.mp3",
            transcriptJobId: "22222222-2222-4222-8222-222222222222",
          },
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      reason: "credit_exhausted",
    });

    expect(createReadUrl).not.toHaveBeenCalled();
    expect(createElevenLabsTranscriptJob).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith({
      errorMessage:
        "Your Tape credit has been used. You can still review existing meetings.",
      status: "failed",
      updatedAt: expect.any(Date),
    });
  });

  it("routes recordings over sixty minutes to the media worker", async () => {
    const where = vi.fn().mockResolvedValue({ rowCount: 1 });
    const set = vi.fn().mockReturnValue({ where });
    const sendEvent = vi.fn().mockResolvedValue({ ids: ["chunk_event"] });
    update.mockReturnValue({ set });
    getPendingTranscriptSubmission.mockResolvedValue({ durationMs: 61 * 60 * 1_000 });
    getMeetingVocabularyKeyterms.mockResolvedValue(["IOSG"]);
    const { transcribeAudio } = await import("@/inngest/functions");
    const data = {
      meetingId: "11111111-1111-4111-8111-111111111111",
      objectKey: "users/user_123/uploads/long-audio.mp3",
      recordingId: "33333333-3333-4333-8333-333333333333",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    };

    await expect(
      (transcribeAudio as unknown as RunnableInngestFunction).fn({
        event: { data },
        step: { sendEvent },
      }),
    ).resolves.toEqual({ ids: ["chunk_event"] });

    expect(createReadUrl).not.toHaveBeenCalled();
    expect(createElevenLabsTranscriptJob).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith({
      billingKeytermsUsed: true,
      status: "running",
      updatedAt: expect.any(Date),
    });
    expect(sendEvent).toHaveBeenCalledWith("queue-chunked-transcription", {
      id: `chunked-transcription:${data.transcriptJobId}`,
      name: "meeting/transcribe.audio-in-chunks",
      data: { ...data, keyterms: ["IOSG"], model: "scribe_v3" },
    });
  });

  it("converts video to audio before queuing transcription", async () => {
    const send = vi.fn().mockResolvedValue({ ids: ["evt_789"] });
    convertVideoObjectToAudio.mockResolvedValue(undefined);
    completeUploadedVideoConversion.mockResolvedValue({
      meetingId: "22222222-2222-4222-8222-222222222222",
      mediaAssetId: "44444444-4444-4444-8444-444444444444",
      objectKey:
        "teams/team_123/meetings/22222222-2222-4222-8222-222222222222/assets/44444444-4444-4444-8444-444444444444.mp3",
      transcriptJobId: "55555555-5555-4555-8555-555555555555",
    });

    const { convertVideoToAudio } = await import("@/inngest/functions");

    await expect(
      (convertVideoToAudio as unknown as RunnableInngestFunction).fn({
        event: {
          data: {
            meetingId: "22222222-2222-4222-8222-222222222222",
            sourceMediaAssetId: "33333333-3333-4333-8333-333333333333",
            sourceObjectKey: "users/user_123/uploads/video.mp4",
            audioMediaAssetId: "44444444-4444-4444-8444-444444444444",
            audioObjectKey:
              "teams/team_123/meetings/22222222-2222-4222-8222-222222222222/assets/44444444-4444-4444-8444-444444444444.mp3",
            transcriptJobId: "55555555-5555-4555-8555-555555555555",
          },
        },
        step: {
          sendEvent: send,
        },
      }),
    ).resolves.toEqual({ ids: ["evt_789"] });

    expect(convertVideoObjectToAudio).toHaveBeenCalledWith({
      sourceObjectKey: "users/user_123/uploads/video.mp4",
      audioObjectKey:
        "teams/team_123/meetings/22222222-2222-4222-8222-222222222222/assets/44444444-4444-4444-8444-444444444444.mp3",
    });
    expect(completeUploadedVideoConversion).toHaveBeenCalledWith({
      meetingId: "22222222-2222-4222-8222-222222222222",
      audioMediaAssetId: "44444444-4444-4444-8444-444444444444",
      audioObjectKey:
        "teams/team_123/meetings/22222222-2222-4222-8222-222222222222/assets/44444444-4444-4444-8444-444444444444.mp3",
      transcriptJobId: "55555555-5555-4555-8555-555555555555",
    });
    expect(send).toHaveBeenCalledWith("queue-audio-transcription", {
      id: "upload-transcription:55555555-5555-4555-8555-555555555555",
      name: "meeting/transcribe.audio",
      data: {
        meetingId: "22222222-2222-4222-8222-222222222222",
        mediaAssetId: "44444444-4444-4444-8444-444444444444",
        objectKey:
          "teams/team_123/meetings/22222222-2222-4222-8222-222222222222/assets/44444444-4444-4444-8444-444444444444.mp3",
        transcriptJobId: "55555555-5555-4555-8555-555555555555",
      },
    });
  });

  it("checkpoints long transcript enrichment in durable batches", async () => {
    const meetingId = "11111111-1111-4111-8111-111111111111";
    const segments = Array.from({ length: 12 }, (_, index) => ({
      id: `${String(index + 1).padStart(8, "0")}-1111-4111-8111-111111111111`,
      text: `Segment ${index + 1}`,
      jobId: "22222222-2222-4222-8222-222222222222",
    }));
    const selectResponses = [
      segments,
      segments.map(() => ({ translatedText: null })),
      segments.slice(0, 10).map((segment) => ({
        id: segment.id,
        translatedText: null,
      })),
      segments.slice(10).map((segment) => ({
        id: segment.id,
        translatedText: null,
      })),
      segments.map(() => ({ translatedText: "translated" })),
      segments.slice(0, 10).map((segment) => ({
        id: segment.id,
        polishedText: null,
      })),
      segments.slice(10).map((segment) => ({
        id: segment.id,
        polishedText: null,
      })),
      segments.map(() => ({ polishedText: "polished" })),
    ];
    select.mockImplementation(() => {
      const consume = () =>
        Promise.resolve(selectResponses.shift() ?? []);
      const query = {
        from: () => query,
        orderBy: () => consume(),
        then: (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => consume().then(onFulfilled, onRejected),
        where: () => query,
      };

      return query;
    });
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    update.mockReturnValue({ set });
    getStoredMeetingTranslationLanguage.mockResolvedValue("zh-CN");
    translateTranscriptSegments.mockImplementation(
      async (
        batch: Array<{ id: string; text: string }>,
        options: {
          onTranslated: (
            rows: Array<{ id: string; text: string }>,
          ) => Promise<void>;
        },
      ) => {
        const rows = batch.map((segment) => ({
          id: segment.id,
          text: `Translated ${segment.text}`,
        }));
        await options.onTranslated(rows);
        return rows;
      },
    );
    polishTranscriptSegmentsInOriginalLanguage.mockImplementation(
      async (batch: Array<{ id: string; text: string }>) =>
        batch.map((segment) => ({
          id: segment.id,
          text: `Polished ${segment.text}`,
        })),
    );
    const run = vi
      .fn()
      .mockImplementation(
        async (_name: string, handler: () => Promise<unknown>) => handler(),
      );
    const { enrichTranscript } = await import("@/inngest/functions");

    await expect(
      (enrichTranscript as unknown as RunnableInngestFunction).fn({
        attempt: 0,
        event: {
          data: {
            meetingId,
            translateTranscript: true,
            translationLanguage: "zh-CN",
          },
        },
        step: { run },
      }),
    ).resolves.toEqual({
      polishedCount: 12,
      translatedCount: 12,
    });

    expect(run.mock.calls.map(([name]) => name)).toEqual([
      "load-transcript-enrichment-generation",
      "prepare-transcript-translation",
      "translate-transcript-batch-0",
      "translate-transcript-batch-1",
      "complete-transcript-translation",
      "polish-transcript-batch-0",
      "polish-transcript-batch-1",
      "complete-transcript-polish",
    ]);
  });
});
