import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/provider-credit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provider-credit")>()),
  assertWorkspaceHasProviderCredit: vi.fn(),
}));
vi.mock("@/lib/request-rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-rate-limit")>()),
  assertRequestRateLimit: vi.fn(),
}));

const createLocalRecorderDeviceSession = vi.fn();
const getLocalRecorderDeviceRequestContext = vi.fn();
const registerDeviceAndCreateFallbackIntents = vi.fn();
const createManualLocalRecorderIntent = vi.fn();
const pollLocalRecorderAndPrepareFallbacks = vi.fn();
const getLocalRecorderAccount = vi.fn();
const claimLocalRecorderIntent = vi.fn();
const authorizeLocalRecorderNotification = vi.fn();
const failLocalRecorderIntent = vi.fn();
const completeLocalRecorderRecordingUpload = vi.fn();
const prepareLocalRecorderRecordingUpload = vi.fn();
const createRecallDesktopSdkUploadForLocalRecorder = vi.fn();
const markRecallDesktopSdkFallback = vi.fn();
const markLocalRecorderNotificationDelivered = vi.fn();
const listLocalRecorderRecordingMeetings = vi.fn();
const setLocalRecorderRecordingTarget = vi.fn();
const finishLocalRecorderRecordingTarget = vi.fn();
const getLocalRecorderRecordingTargetStatus = vi.fn();
const LocalRecorderTargetError = vi.hoisted(() => class LocalRecorderTargetError extends Error { constructor(message: string, public status = 409) { super(message); } });
vi.mock("@/lib/local-recorder-targets", () => ({ listLocalRecorderRecordingMeetings, setLocalRecorderRecordingTarget, finishLocalRecorderRecordingTarget, getLocalRecorderRecordingTargetStatus, LocalRecorderTargetError }));
const LocalRecorderUploadError = vi.hoisted(() => class LocalRecorderUploadError extends Error {});

vi.mock("@/lib/local-recorder-auth", () => ({
  createLocalRecorderDeviceSession,
  getLocalRecorderDeviceRequestContext,
}));

vi.mock("@/lib/local-recorder-records", () => ({
  authorizeLocalRecorderNotification,
  claimLocalRecorderIntent,
  completeLocalRecorderRecordingUpload,
  createRecallDesktopSdkUploadForLocalRecorder,
  createManualLocalRecorderIntent,
  failLocalRecorderIntent,
  pollLocalRecorderAndPrepareFallbacks,
  getLocalRecorderAccount,
  registerDeviceAndCreateFallbackIntents,
  markRecallDesktopSdkFallback,
  markLocalRecorderNotificationDelivered,
  LocalRecorderUploadError,
  prepareLocalRecorderRecordingUpload,
}));

function mockSignedInDevice() {
  getLocalRecorderDeviceRequestContext.mockResolvedValue({
    appVersion: "0.2.0+abc123",
    ok: true,
    deviceId: "mac_123",
    permissionReadiness: {
      microphone: "granted",
      notifications: "granted",
      screenCapture: "granted",
      startAtLogin: "granted",
    },
    workspace: {
      teamId: "team_123",
      userId: "user_123",
    },
  });
}

describe("local recorder API routes", () => {
  beforeEach(() => vi.stubEnv("NEXT_PUBLIC_APP_URL", undefined));

  afterEach(() => {
    vi.unstubAllEnvs();
    createLocalRecorderDeviceSession.mockReset();
    getLocalRecorderDeviceRequestContext.mockReset();
    registerDeviceAndCreateFallbackIntents.mockReset();
    createManualLocalRecorderIntent.mockReset();
    pollLocalRecorderAndPrepareFallbacks.mockReset();
    getLocalRecorderAccount.mockReset();
    claimLocalRecorderIntent.mockReset();
    authorizeLocalRecorderNotification.mockReset();
    failLocalRecorderIntent.mockReset();
    completeLocalRecorderRecordingUpload.mockReset();
    prepareLocalRecorderRecordingUpload.mockReset();
    createRecallDesktopSdkUploadForLocalRecorder.mockReset();
    markRecallDesktopSdkFallback.mockReset();
    markLocalRecorderNotificationDelivered.mockReset();
    vi.resetModules();
  });

  it("searches all writable recording meetings with pagination", async () => {
    mockSignedInDevice();
    listLocalRecorderRecordingMeetings.mockResolvedValue({ meetings: [], hasMore: false });
    const { GET } = await import("@/app/api/local-recorder/recording-meetings/route");
    const response = await GET(new Request("https://app.example.com/api/local-recorder/recording-meetings?q=Old&offset=100"));
    expect(response.status).toBe(200);
    expect(listLocalRecorderRecordingMeetings).toHaveBeenCalledWith({ workspace: { teamId: "team_123", userId: "user_123" }, query: "Old", offset: 100 });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await GET(new Request("https://app.example.com/route?offset=-1"))).status).toBe(400);
  });

  it("returns upload state only to the paired authenticated device", async () => {
    mockSignedInDevice();
    getLocalRecorderRecordingTargetStatus.mockResolvedValue({ state: "completed" });
    const { POST } = await import("@/app/api/local-recorder/recording-target/status/route");
    const request = () => new Request("https://app.example.com/route", { method: "POST", body: JSON.stringify({ fallbackIntentId: "stable" }) });
    const response = await POST(request());
    await expect(response.json()).resolves.toEqual({ state: "completed" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(getLocalRecorderRecordingTargetStatus).toHaveBeenCalledWith({ fallbackIntentId: "stable", deviceId: "mac_123", workspace: { teamId: "team_123", userId: "user_123" } });
    getLocalRecorderDeviceRequestContext.mockResolvedValue({ ok: false, error: "Unauthorized", status: 401 });
    expect((await POST(request())).status).toBe(401);
  });

  it("allows active target reassignment without credit while new captures still require credit", async () => {
    mockSignedInDevice();
    const credit = await import("@/lib/provider-credit");
    const assertCredit = vi.mocked(credit.assertWorkspaceHasProviderCredit);
    assertCredit.mockReset();
    assertCredit.mockRejectedValue(new credit.ProviderCreditExhaustedError());
    setLocalRecorderRecordingTarget.mockResolvedValue({ fallbackIntentId: "active", meetingId: "11111111-1111-4111-8111-111111111111", meetingTitle: "Review", startsAt: null, endsAt: null });
    const { POST } = await import("@/app/api/local-recorder/recording-target/route");
    const request = (body: unknown) => new Request("https://app.example.com/route", { method: "POST", body: JSON.stringify(body) });
    expect((await POST(request({ fallbackIntentId: "active", meetingId: "11111111-1111-4111-8111-111111111111" }))).status).toBe(200);
    expect(assertCredit).not.toHaveBeenCalled();
    expect((await POST(request({ title: "New recording" }))).status).toBe(402);
    expect(assertCredit).toHaveBeenCalledOnce();
    assertCredit.mockReset();
  });

  it("selects and freezes a target using the paired device identity", async () => {
    mockSignedInDevice();
    const target = { fallbackIntentId: "stable", meetingId: "11111111-1111-4111-8111-111111111111", meetingTitle: "Review", startsAt: null, endsAt: null };
    setLocalRecorderRecordingTarget.mockResolvedValue(target);
    finishLocalRecorderRecordingTarget.mockResolvedValue(target);
    const { POST } = await import("@/app/api/local-recorder/recording-target/route");
    const { POST: finish } = await import("@/app/api/local-recorder/recording-target/finish/route");
    const request = (body: unknown) => new Request("https://app.example.com/route", { method: "POST", body: JSON.stringify(body) });
    await expect((await POST(request({ meetingId: target.meetingId, fallbackIntentId: "stable" }))).json()).resolves.toEqual(target);
    await expect((await finish(request({ fallbackIntentId: "stable" }))).json()).resolves.toEqual(target);
    expect(finishLocalRecorderRecordingTarget).toHaveBeenCalledWith({ fallbackIntentId: "stable", deviceId: "mac_123", workspace: { teamId: "team_123", userId: "user_123" } });
    expect((await POST(request({ meetingId: target.meetingId, title: "Ambiguous" }))).status).toBe(400);
    expect((await finish(request({}))).status).toBe(400);
    setLocalRecorderRecordingTarget.mockRejectedValueOnce(new LocalRecorderTargetError("Capture stopped"));
    expect((await POST(request({ title: "New" }))).status).toBe(409);
    getLocalRecorderDeviceRequestContext.mockResolvedValue({ ok: false, error: "Unauthorized", status: 401 });
    expect((await POST(request({}))).status).toBe(401);
    expect((await finish(request({ fallbackIntentId: "stable" }))).status).toBe(401);
  });

  it("returns eligible missed meetings for a signed in Mac device", async () => {
    mockSignedInDevice();
    registerDeviceAndCreateFallbackIntents.mockResolvedValue([
      {
        displayTimeWindow: {
          endsAt: "2026-06-30T13:00:00.000Z",
          startsAt: "2026-06-30T12:00:00.000Z",
        },
        expiresAt: "2026-06-30T13:15:00.000Z",
        fallbackIntentId: "intent_123",
        title: "Weekly sync",
      },
    ]);

    const { GET } = await import(
      "@/app/api/local-recorder/missed-meetings/route"
    );
    const response = await GET(
      new Request("https://app.example.com/api/local-recorder/missed-meetings", {
        headers: { "x-local-recorder-device-id": "mac_123" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      meetings: [
        {
          displayTimeWindow: {
            endsAt: "2026-06-30T13:00:00.000Z",
            startsAt: "2026-06-30T12:00:00.000Z",
          },
          expiresAt: "2026-06-30T13:15:00.000Z",
          fallbackIntentId: "intent_123",
          title: "Weekly sync",
        },
      ],
    });
    expect(registerDeviceAndCreateFallbackIntents).toHaveBeenCalledWith({
      appVersion: "0.2.0+abc123",
      deviceId: "mac_123",
      now: expect.any(Date),
      permissionReadiness: {
        microphone: "granted",
        notifications: "granted",
        screenCapture: "granted",
        startAtLogin: "granted",
      },
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("does not disclose an account for an invalid device session", async () => {
    getLocalRecorderDeviceRequestContext.mockResolvedValue({ ok: false, status: 401, error: "Unauthorized" });
    const { GET } = await import("@/app/api/local-recorder/monitoring/route");
    const response = await GET(new Request("https://app.example.com/api/local-recorder/monitoring"));
    expect(response.status).toBe(401);
    expect(getLocalRecorderAccount).not.toHaveBeenCalled();
  });

  it("returns monitoring status for a signed in Mac device", async () => {
    mockSignedInDevice();
    getLocalRecorderAccount.mockResolvedValue({ email: "alex@example.com", workspaceName: "Paired workspace" });
    pollLocalRecorderAndPrepareFallbacks.mockResolvedValue({
      missedMeetings: [],
      nextMeeting: {
        botStatus: "planned",
        botStatusDetail: "Bot is scheduled",
        botStatusLabel: "Planned",
        endsAt: "2026-06-30T13:00:00.000Z",
        meetingId: "meeting_123",
        startsAt: "2026-06-30T12:00:00.000Z",
        title: "Weekly sync",
      },
    });

    const { GET } = await import("@/app/api/local-recorder/monitoring/route");
    const response = await GET(
      new Request("https://app.example.com/api/local-recorder/monitoring", {
        headers: { "x-local-recorder-device-id": "mac_123" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      account: { email: "alex@example.com", workspaceName: "Paired workspace" },
      missedMeetings: [],
      nextMeeting: {
        botStatus: "planned",
        botStatusDetail: "Bot is scheduled",
        botStatusLabel: "Planned",
        endsAt: "2026-06-30T13:00:00.000Z",
        meetingId: "meeting_123",
        startsAt: "2026-06-30T12:00:00.000Z",
        title: "Weekly sync",
      },
    });
    expect(getLocalRecorderAccount).toHaveBeenCalledWith({ teamId: "team_123", userId: "user_123" });
    expect(pollLocalRecorderAndPrepareFallbacks).toHaveBeenCalledWith({
      appVersion: "0.2.0+abc123",
      deviceId: "mac_123",
      now: expect.any(Date),
      permissionReadiness: {
        microphone: "granted",
        notifications: "granted",
        screenCapture: "granted",
        startAtLogin: "granted",
      },
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("authorizes and acknowledges a delivered fallback notification", async () => {
    mockSignedInDevice();
    authorizeLocalRecorderNotification.mockResolvedValue({ allowed: true });
    markLocalRecorderNotificationDelivered.mockResolvedValue({ marked: true });
    const { POST } = await import(
      "@/app/api/local-recorder/intents/[fallbackIntentId]/notification/route"
    );
    const context = {
      params: Promise.resolve({ fallbackIntentId: "intent_123" }),
    };
    const readyResponse = await POST(
      new Request("https://app.example.com/notification", {
        body: JSON.stringify({ state: "ready" }),
        headers: { "x-local-recorder-device-id": "mac_123" },
        method: "POST",
      }),
      context,
    );
    const shownResponse = await POST(
      new Request("https://app.example.com/notification", {
        body: JSON.stringify({ state: "shown" }),
        headers: { "x-local-recorder-device-id": "mac_123" },
        method: "POST",
      }),
      context,
    );

    expect(readyResponse.status).toBe(200);
    await expect(readyResponse.json()).resolves.toEqual({ allowed: true });
    expect(shownResponse.status).toBe(200);
    await expect(shownResponse.json()).resolves.toEqual({ marked: true });
    const expected = {
      deviceId: "mac_123",
      fallbackIntentId: "intent_123",
      now: expect.any(Date),
      workspace: { teamId: "team_123", userId: "user_123" },
    };
    expect(authorizeLocalRecorderNotification).toHaveBeenCalledWith(expected);
    expect(markLocalRecorderNotificationDelivered).toHaveBeenCalledWith(
      expected,
    );
  });

  it("creates a manual recording intent for a signed in Mac device", async () => {
    mockSignedInDevice();
    createManualLocalRecorderIntent.mockResolvedValue({
      fallbackIntentId: "manual_intent_123",
      meetingTitle: "Manual recording",
    });

    const { POST } = await import(
      "@/app/api/local-recorder/manual-intents/route"
    );
    const response = await POST(
      new Request("https://app.example.com/api/local-recorder/manual-intents", {
        method: "POST",
        headers: { "x-local-recorder-device-id": "mac_123" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      fallbackIntentId: "manual_intent_123",
      meetingTitle: "Manual recording",
    });
    expect(createManualLocalRecorderIntent).toHaveBeenCalledWith({
      deviceId: "mac_123",
      now: expect.any(Date),
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("claims a fallback intent before recording starts", async () => {
    mockSignedInDevice();
    claimLocalRecorderIntent.mockResolvedValue({
      claimed: true,
      meetingTitle: "Weekly sync",
    });

    const { POST } = await import(
      "@/app/api/local-recorder/intents/[fallbackIntentId]/start/route"
    );
    const response = await POST(
      new Request(
        "https://app.example.com/api/local-recorder/intents/intent_123/start",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-local-recorder-device-id": "mac_123",
          },
          body: JSON.stringify({ explicit: false }),
        },
      ),
      { params: Promise.resolve({ fallbackIntentId: "intent_123" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      claimed: true,
      meetingTitle: "Weekly sync",
    });
    expect(claimLocalRecorderIntent).toHaveBeenCalledWith(
      expect.objectContaining({ explicit: false }),
    );
  });

  it("marks a claimed fallback intent failed when local capture cannot start", async () => {
    mockSignedInDevice();
    failLocalRecorderIntent.mockResolvedValue({
      failed: true,
    });

    const { POST } = await import(
      "@/app/api/local-recorder/intents/[fallbackIntentId]/fail/route"
    );
    const response = await POST(
      new Request(
        "https://app.example.com/api/local-recorder/intents/intent_123/fail",
        {
          method: "POST",
          body: JSON.stringify({ errorMessage: "Screen recording denied" }),
          headers: { "x-local-recorder-device-id": "mac_123" },
        },
      ),
      { params: Promise.resolve({ fallbackIntentId: "intent_123" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ failed: true });
    expect(failLocalRecorderIntent).toHaveBeenCalledWith({
      deviceId: "mac_123",
      errorMessage: "Screen recording denied",
      fallbackIntentId: "intent_123",
      now: expect.any(Date),
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("prepares direct upload URLs for all local recorder audio assets", async () => {
    mockSignedInDevice();
    prepareLocalRecorderRecordingUpload.mockResolvedValue({
      assets: {
        computerAudio: {
          assetId: "asset_computer",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/computer",
        },
        microphoneAudio: {
          assetId: "asset_microphone",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/microphone",
        },
        synthesizedAudio: {
          assetId: "asset_synthesized",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/synthesized",
        },
      },
    });

    const { POST } = await import(
      "@/app/api/local-recorder/recordings/prepare/route"
    );
    const response = await POST(
      new Request("https://app.example.com/api/local-recorder/recordings/prepare", {
        method: "POST",
        body: JSON.stringify({
          fallbackIntentId: "intent_123",
          clientRecordingId: "recording_123",
          recordingStartedAt: "2026-06-30T12:02:00.000Z",
          recordingStoppedAt: "2026-06-30T13:00:00.000Z",
          manifest: { appVersion: "0.1.0" },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      assets: {
        computerAudio: {
          assetId: "asset_computer",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/computer",
        },
        microphoneAudio: {
          assetId: "asset_microphone",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/microphone",
        },
        synthesizedAudio: {
          assetId: "asset_synthesized",
          contentType: "audio/wav",
          uploadUrl: "https://r2.example.com/synthesized",
        },
      },
    });
    expect(prepareLocalRecorderRecordingUpload).toHaveBeenCalledWith(
      {
        clientRecordingId: "recording_123",
        deviceId: "mac_123",
        fallbackIntentId: "intent_123",
        manifest: { appVersion: "0.1.0" },
        recordingStartedAt: new Date("2026-06-30T12:02:00.000Z"),
        recordingStoppedAt: new Date("2026-06-30T13:00:00.000Z"),
        workspace: {
          teamId: "team_123",
          userId: "user_123",
        },
      },
      { authorizeUpload: expect.any(Function) },
    );
  });

  it("creates a Recall Desktop SDK upload for speaker attributed local recording", async () => {
    mockSignedInDevice();
    createRecallDesktopSdkUploadForLocalRecorder.mockResolvedValue({
      fallbackIntentId: "intent_123",
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallApiUrl: "https://us-east-1.recall.ai",
      sdkUploadId: "33333333-3333-4333-8333-333333333333",
      uploadToken: "recall_upload_token_123",
    });

    const { POST } = await import(
      "@/app/api/local-recorder/recordings/sdk-upload/route"
    );
    const response = await POST(
      new Request(
        "https://app.example.com/api/local-recorder/recordings/sdk-upload",
        {
          method: "POST",
          body: JSON.stringify({
            fallbackIntentId: "intent_123",
            clientRecordingId: "recording_123",
          }),
          headers: { "x-local-recorder-device-id": "mac_123" },
        },
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      fallbackIntentId: "intent_123",
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallApiUrl: "https://us-east-1.recall.ai",
      sdkUploadId: "33333333-3333-4333-8333-333333333333",
      uploadToken: "recall_upload_token_123",
    });
    expect(createRecallDesktopSdkUploadForLocalRecorder).toHaveBeenCalledWith({
      clientRecordingId: "recording_123",
      deviceId: "mac_123",
      fallbackIntentId: "intent_123",
      requestUrl: "https://app.example.com/api/local-recorder/recordings/sdk-upload",
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("rejects invalid Recall Desktop SDK upload requests", async () => {
    mockSignedInDevice();

    const { POST } = await import(
      "@/app/api/local-recorder/recordings/sdk-upload/route"
    );
    const response = await POST(
      new Request(
        "https://app.example.com/api/local-recorder/recordings/sdk-upload",
        {
          method: "POST",
          body: JSON.stringify({
            clientRecordingId: "recording_123",
          }),
          headers: { "x-local-recorder-device-id": "mac_123" },
        },
      ),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid Recall Desktop SDK upload request",
    });
    expect(createRecallDesktopSdkUploadForLocalRecorder).not.toHaveBeenCalled();
  });

  it("marks a Recall SDK upload as replaced by local capture", async () => {
    mockSignedInDevice();
    markRecallDesktopSdkFallback.mockResolvedValue({ marked: true });
    const { POST } = await import(
      "@/app/api/local-recorder/recordings/sdk-upload/fallback/route"
    );

    const response = await POST(
      new Request(
        "https://app.example.com/api/local-recorder/recordings/sdk-upload/fallback",
        {
          method: "POST",
          body: JSON.stringify({ fallbackIntentId: "intent_123" }),
          headers: { "x-local-recorder-device-id": "mac_123" },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(markRecallDesktopSdkFallback).toHaveBeenCalledWith({
      deviceId: "mac_123",
      fallbackIntentId: "intent_123",
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("rejects an invalid Recall SDK fallback request", async () => {
    mockSignedInDevice();
    const { POST } = await import(
      "@/app/api/local-recorder/recordings/sdk-upload/fallback/route"
    );

    const response = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: "null",
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid Recall Desktop SDK fallback request",
    });
    expect(markRecallDesktopSdkFallback).not.toHaveBeenCalled();
  });

  it("completes a direct local recorder upload and queues processing", async () => {
    mockSignedInDevice();
    completeLocalRecorderRecordingUpload.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      queued: true,
    });

    const { POST } = await import(
      "@/app/api/local-recorder/recordings/complete/route"
    );
    const response = await POST(
      new Request("https://app.example.com/api/local-recorder/recordings/complete", {
        method: "POST",
        body: JSON.stringify({
          fallbackIntentId: "intent_123",
          clientRecordingId: "recording_123",
          recordingStartedAt: "2026-06-30T12:02:00.000Z",
          recordingStoppedAt: "2026-06-30T13:00:00.000Z",
          manifest: { appVersion: "0.1.0" },
          assets: {
            computerAudioAssetId: "asset_computer",
            microphoneAudioAssetId: "asset_microphone",
            synthesizedAudioAssetId: "asset_synthesized",
          },
        }),
      }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      meetingId: "11111111-1111-4111-8111-111111111111",
      queued: true,
    });
    expect(completeLocalRecorderRecordingUpload).toHaveBeenCalledWith({
      assets: {
        computerAudioAssetId: "asset_computer",
        microphoneAudioAssetId: "asset_microphone",
        synthesizedAudioAssetId: "asset_synthesized",
      },
      clientRecordingId: "recording_123",
      deviceId: "mac_123",
      fallbackIntentId: "intent_123",
      manifest: { appVersion: "0.1.0" },
      recordingStartedAt: new Date("2026-06-30T12:02:00.000Z"),
      recordingStoppedAt: new Date("2026-06-30T13:00:00.000Z"),
      workspace: {
        teamId: "team_123",
        userId: "user_123",
      },
    });
  });

  it("returns 400 when direct local recorder upload completion is invalid", async () => {
    mockSignedInDevice();

    const { POST } = await import(
      "@/app/api/local-recorder/recordings/complete/route"
    );
    const response = await POST(
      new Request("https://app.example.com/api/local-recorder/recordings/complete", {
        method: "POST",
        body: JSON.stringify({
          fallbackIntentId: "intent_123",
          clientRecordingId: "recording_123",
          recordingStartedAt: "2026-06-30T12:02:00.000Z",
          recordingStoppedAt: "2026-06-30T13:00:00.000Z",
          assets: {
            computerAudioAssetId: "asset_computer",
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid local recording completion",
    });
    expect(completeLocalRecorderRecordingUpload).not.toHaveBeenCalled();
  });

  it.each([
    [
      "preparation",
      prepareLocalRecorderRecordingUpload,
      () => import("@/app/api/local-recorder/recordings/prepare/route"),
      {
        clientRecordingId: "recording_123",
        fallbackIntentId: "intent_123",
        manifest: {},
        recordingStartedAt: "2026-07-20T12:00:00.000Z",
        recordingStoppedAt: "2026-07-20T12:30:00.000Z",
      },
      "Local recording preparation unavailable",
    ],
    [
      "completion",
      completeLocalRecorderRecordingUpload,
      () => import("@/app/api/local-recorder/recordings/complete/route"),
      {
        assets: {
          computerAudioAssetId: "asset_1",
          microphoneAudioAssetId: "asset_2",
          synthesizedAudioAssetId: "asset_3",
        },
        clientRecordingId: "recording_123",
        fallbackIntentId: "intent_123",
        manifest: {},
        recordingStartedAt: "2026-07-20T12:00:00.000Z",
        recordingStoppedAt: "2026-07-20T12:30:00.000Z",
      },
      "Local recording completion unavailable",
    ],
    [
      "SDK upload",
      createRecallDesktopSdkUploadForLocalRecorder,
      () => import("@/app/api/local-recorder/recordings/sdk-upload/route"),
      {
        clientRecordingId: "recording_123",
        fallbackIntentId: "intent_123",
      },
      "Recall Desktop SDK upload unavailable",
    ],
  ])("maps expected and unexpected %s errors", async (
    _name,
    operation,
    loadRoute,
    body,
    unavailableMessage,
  ) => {
    mockSignedInDevice();
    const { POST } = await loadRoute();
    operation.mockRejectedValueOnce(new LocalRecorderUploadError("Upload conflict"));

    const conflictResponse = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: JSON.stringify(body),
    }));
    expect(conflictResponse.status).toBe(409);
    await expect(conflictResponse.json()).resolves.toEqual({ error: "Upload conflict" });

    operation.mockRejectedValueOnce(new Error("vendor unavailable"));
    const failureResponse = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: JSON.stringify(body),
    }));
    expect(failureResponse.status).toBe(500);
    await expect(failureResponse.json()).resolves.toEqual({ error: unavailableMessage });
  });

  it("rejects unauthorized and invalid preparation requests", async () => {
    const { POST } = await import(
      "@/app/api/local-recorder/recordings/prepare/route"
    );
    getLocalRecorderDeviceRequestContext.mockResolvedValueOnce({
      ok: false,
      error: "Device authentication required",
      status: 401,
    });
    const unauthorized = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: "{}",
    }));
    expect(unauthorized.status).toBe(401);

    mockSignedInDevice();
    const invalid = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: "{}",
    }));
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toEqual({
      error: "Invalid local recording preparation",
    });
  });

  it.each([
    ["completion", () => import("@/app/api/local-recorder/recordings/complete/route")],
    ["SDK upload", () => import("@/app/api/local-recorder/recordings/sdk-upload/route")],
    ["SDK fallback", () => import("@/app/api/local-recorder/recordings/sdk-upload/fallback/route")],
  ])("rejects an unauthorized %s request", async (_name, loadRoute) => {
    getLocalRecorderDeviceRequestContext.mockResolvedValue({
      ok: false,
      error: "Device authentication required",
      status: 401,
    });
    const { POST } = await loadRoute();

    const response = await POST(new Request("https://app.example.com/route", {
      method: "POST",
      body: "{}",
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Device authentication required",
    });
  });

  it("redirects signed in web users back to the Mac app with a device token", async () => {
    createLocalRecorderDeviceSession.mockResolvedValue({
      redirectUrl:
        "meetingnote-local-recorder://login?token=token_123&server=https%3A%2F%2Fapp.example.com",
    });

    const { GET } = await import(
      "@/app/api/local-recorder/device-login/route"
    );
    const response = await GET(
      new Request(
        "https://app.example.com/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
      ),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "meetingnote-local-recorder://login?token=token_123&server=https%3A%2F%2Fapp.example.com",
    );
  });

  it("uses the public server address behind the production reverse proxy", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.inevitable.tech");
    createLocalRecorderDeviceSession.mockResolvedValue({ error: "Unauthorized" });
    const { GET } = await import("@/app/api/local-recorder/device-login/route");
    const response = await GET(new Request(
      "https://0.0.0.0:8080/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
    ));
    expect(createLocalRecorderDeviceSession).toHaveBeenCalledWith({
      deviceId: "mac_123",
      callbackUrl: "meetingnote-local-recorder://login",
      requestUrl: "https://tape.inevitable.tech/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
    });
    expect(new URL(response.headers.get("location")!).origin).toBe("https://tape.inevitable.tech");
  });

  it("keeps organization selection on the public desktop login URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.inevitable.tech");
    createLocalRecorderDeviceSession.mockResolvedValue({ organizations: [
      { teamId: "team_123", teamName: "First organization" },
      { teamId: "team_456", teamName: "Second organization" },
    ] });
    const { GET } = await import("@/app/api/local-recorder/device-login/route");
    const response = await GET(new Request(
      "https://0.0.0.0:8080/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
      { headers: { accept: "text/html" } },
    ));
    const body = await response.text();
    expect(body).toContain('href="https://tape.inevitable.tech/api/local-recorder/device-login?');
    expect(body).toContain("teamId=team_123");
    expect(body).toContain("teamId=team_456");
    expect(body).not.toContain("0.0.0.0");
  });

  it("finishes the browser page while opening the signed in Mac app", async () => {
    createLocalRecorderDeviceSession.mockResolvedValue({
      redirectUrl:
        "meetingnote-local-recorder://login?token=token_123&server=https%3A%2F%2Fapp.example.com",
    });

    const { GET } = await import(
      "@/app/api/local-recorder/device-login/route"
    );
    const response = await GET(
      new Request(
        "https://app.example.com/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
        {
          headers: { accept: "text/html,application/xhtml+xml" },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("text/html");

    const body = await response.text();
    expect(body).toContain("Opening Tape Desktop");
    expect(body).toContain(
      "Sign in is complete. You can close this page after Tape Desktop opens.",
    );
    expect(body).toContain("Open Tape Desktop");
    expect(body).toContain(
      "meetingnote-local-recorder://login?token=token_123&amp;server=https%3A%2F%2Fapp.example.com",
    );
  });

  it("redirects unsigned in device login requests through web sign in", async () => {
    createLocalRecorderDeviceSession.mockResolvedValue({
      error: "Unauthorized",
    });

    const { GET } = await import(
      "@/app/api/local-recorder/device-login/route"
    );
    const response = await GET(
      new Request(
        "https://app.example.com/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
      ),
    );

    const location = new URL(response.headers.get("location") ?? "");

    expect(response.status).toBe(302);
    expect(location.origin).toBe("https://app.example.com");
    expect(location.pathname).toBe("/auth/sign-in");
    expect(location.searchParams.get("callbackUrl")).toBe(
      "/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
    );
  });

  it("returns a browser sign in bridge for unsigned in device login requests", async () => {
    createLocalRecorderDeviceSession.mockResolvedValue({
      error: "Unauthorized",
    });

    const { GET } = await import(
      "@/app/api/local-recorder/device-login/route"
    );
    const response = await GET(
      new Request(
        "https://app.example.com/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
        {
          headers: { accept: "text/html,application/xhtml+xml" },
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");

    const body = await response.text();
    expect(body).toContain("Opening sign in");
    expect(body).toContain("Continue to sign in");
    expect(body).toContain(
      "https://app.example.com/auth/sign-in?callbackUrl=%2Fapi%2Flocal-recorder%2Fdevice-login%3FdeviceId%3Dmac_123%26callbackUrl%3Dmeetingnote-local-recorder%253A%252F%252Flogin",
    );
  });

  it("preserves controlled device login error statuses", async () => {
    createLocalRecorderDeviceSession.mockResolvedValue({
      error: "Shared users cannot add meetings",
      status: 403,
    });

    const { GET } = await import(
      "@/app/api/local-recorder/device-login/route"
    );
    const response = await GET(
      new Request(
        "https://app.example.com/api/local-recorder/device-login?deviceId=mac_123&callbackUrl=meetingnote-local-recorder%3A%2F%2Flogin",
      ),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Shared users cannot add meetings",
    });
  });
});
