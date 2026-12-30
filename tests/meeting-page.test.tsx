vi.mock("@/app/meetings/[meetingId]/start-transcription", () => ({ startTranscription: vi.fn() }));
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMeeting: vi.fn(),
  getTeamConfiguration: vi.fn(),
  getWorkspace: vi.fn(),
  listRelated: vi.fn(),
  listRecipients: vi.fn(),
  listShares: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  requireUser: vi.fn(),
}));

vi.mock("@/lib/user-language", () => ({ getUserLanguage: (_id: string, fallback: string) => Promise.resolve(fallback ?? "en") }));
vi.mock("next/navigation", () => ({
  notFound: mocks.notFound,
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/people", () => ({
  findPeopleByEmail: vi.fn().mockResolvedValue(new Map()),
  isMeetingWorkspaceMember: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/auth-guards", () => ({ requireCurrentUser: mocks.requireUser }));
vi.mock("@/lib/workspace", () => ({
  getOrCreateWorkspaceForSessionUser: mocks.getWorkspace,
}));
vi.mock("@/lib/meeting-composition", () => ({
  getMeetingCompositionForWorkspace: async (...args: unknown[]) => {
    const primary = await mocks.getMeeting(...args);
    return primary ? { primary, parts: [primary, ...(primary.sources ?? [])], sources: [], parent: null } : null;
  },
  composeMeetingForFollowup: ({ primary }: { primary: unknown }) => primary,
}));
vi.mock("@/lib/meeting-queries", () => ({
  getMeetingTranscriptForWorkspace: mocks.getMeeting,
  listMeetingDetailRelatedMeetingsForWorkspace: mocks.listRelated,
}));
vi.mock("@/lib/meeting-relations", () => ({
  canEditMeetingRelations: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/share-recipient-suggestions", () => ({
  listShareRecipientSuggestions: mocks.listRecipients,
}));
vi.mock("@/lib/meeting-share-service", () => ({
  listActiveMeetingShares: mocks.listShares,
}));
vi.mock("@/lib/organization-workspaces", () => ({ getOrganizationBotSettings: vi.fn().mockResolvedValue({ domains: ["iosg.vc", "iosf.vc"], preferredBotDomain: null }) }));
vi.mock("@/lib/team-configuration", () => ({
  getTeamConfiguration: mocks.getTeamConfiguration,
}));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => (
    <main>{children}</main>
  ),
}));
vi.mock("@/components/meeting-auto-refresh", () => ({
  MeetingAutoRefresh: (props: { liveRevision?: string; watchLiveRecordingUntil?: number; hasLiveActivity?: boolean }) => (
    <span data-revision={props.liveRevision} data-watch={props.watchLiveRecordingUntil} data-live={props.hasLiveActivity}>auto refresh</span>
  ),
}));
vi.mock("@/components/meeting-actions", () => ({
  MeetingActions: ({
    audioExportUrls,
    canDelete = true,
    hasAudio = true,
    hasTranscript = true,
    imageCount = 0,
  }: {
    audioExportUrls?: string[];
    canDelete?: boolean;
    hasAudio?: boolean;
    hasTranscript?: boolean;
    imageCount?: number;
  }) => (
    <span>
      meeting actions:
      {hasAudio || hasTranscript || imageCount > 0 ? "content" : "delete only"}
      :delete:{String(canDelete)}
      {audioExportUrls ? `:exports:${audioExportUrls.join(",")}` : ""}
    </span>
  ),
}));
vi.mock("@/components/meeting-entity-links", () => ({
  MeetingEntityLinks: () => <span>entity links</span>,
}));
vi.mock("@/components/meeting-header-metadata", () => ({
  MeetingHeaderMetadata: (props: { platform: string; status: string; hideStatus?: boolean }) => (
    <span>
      {props.platform}:{props.hideStatus ? null : props.status}
    </span>
  ),
}));
vi.mock("@/components/meeting-recovery-upload-panel", () => ({
  MeetingRecoveryUploadPanel: () => <span>recovery panel</span>,
}));
vi.mock("@/components/meeting-bot-recovery-panel", () => ({
  MeetingBotRecoveryPanel: () => <span>bot recovery panel</span>,
}));
vi.mock("@/components/meeting-title-editor", () => ({
  MeetingTitleEditor: ({ meetingTitle }: { meetingTitle: string }) => (
    <h1>{meetingTitle}</h1>
  ),
}));
vi.mock("@/components/related-meetings-card", () => ({
  RelatedMeetingsCard: () => <span>related meetings</span>,
}));
vi.mock("@/components/share-dialog", () => ({
  MeetingShareButton: () => <span>share dialog</span>,
  ShareDialog: () => <span>share dialog</span>,
}));
vi.mock("@/components/transcript-viewer", () => ({
  TranscriptViewer: ({
    audioParts,
    audioUrl,
    meetingId,
    meetingStatus,
    mobileAfterSpeakers,
    afterSpeakers,
    preferredTranslationLanguage,
    segments,
    translationLanguage,
  }: {
    audioParts?: Array<{ audioUrl: string }>;
    audioUrl?: string | null;
    meetingId: string | null;
    meetingStatus: string;
    mobileAfterSpeakers?: React.ReactNode;
    afterSpeakers?: React.ReactNode;
    preferredTranslationLanguage: string;
    segments: Array<{ startMs: number }>;
    translationLanguage: string;
  }) => (
    <div data-transcript-status={meetingStatus}>
      <span>
        transcript:{meetingId ?? "readonly"}:languages:{translationLanguage}:
        {preferredTranslationLanguage}:audio:{audioUrl ?? "none"}:starts:
        {segments.map((segment) => segment.startMs).join(",")}:sources:
        {audioParts?.map((part) => part.audioUrl).join(",") ?? "single"}
      </span>
      <span>speaker summary</span>
      {afterSpeakers}
      {mobileAfterSpeakers}
      <span>transcript lines</span>
    </div>
  ),
}));

import { findPeopleByEmail, isMeetingWorkspaceMember } from "@/lib/people";
import MeetingPage from "@/app/meetings/[meetingId]/page";
import { MeetingFollowup } from "@/components/meeting-followup";
import { buildMeetingLiveRevision } from "@/lib/meeting-live-revision";
import { getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { getTranscriptViewerRenderKey } from "@/lib/meeting-transcript-render-key";

describe("meeting page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user" });
    mocks.getWorkspace.mockResolvedValue({
      canCreateMeetings: true,
      domain: "iosg.vc",
      userId: "user",
    });
    mocks.listRelated.mockResolvedValue([]);
    mocks.listRecipients.mockResolvedValue([]);
    mocks.listShares.mockResolvedValue([]);
    mocks.getTeamConfiguration.mockResolvedValue({
      name: "Example Capital",
      shareAudience: null,
      translationLanguage: "zh-CN",
    });
    mocks.getMeeting.mockResolvedValue(meeting());
  });

  it("can return the main page before the related meetings query starts", async () => {
    const page = await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) });
    expect(mocks.listRelated).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(page)).toContain("Weekly meeting");
    expect(mocks.listRelated).toHaveBeenCalledOnce();
  });

  it.each(["scheduled", "recording", "processing", "ready", "failed"])(
    "shows personal notes to shared readers in the %s state",
    async (status) => {
      mocks.getMeeting.mockResolvedValue(meeting({ status, canManage: false }));
      const html = renderToStaticMarkup(
        await MeetingPage({
          params: Promise.resolve({ meetingId: "meeting_1" }),
        }),
      );
      expect(html).toContain("My notes");
      expect(html).toContain("Only visible to you");
      expect(html.indexOf("My notes")).toBeLessThan(
        html.indexOf("transcript lines"),
      );
    },
  );

  it.each([
    [true, "Add a recording or transcript below"],
    [false, "Ask the meeting owner to add a recording or transcript"],
  ] as const)("matches failed meeting recovery to manager access %s", async (canManage, message) => {
    mocks.getMeeting.mockResolvedValue(meeting({ canManage }));
    const html = renderToStaticMarkup(await MeetingPage({
      params: Promise.resolve({ meetingId: "meeting_1" }),
    }));
    expect(html).toContain(message);
    expect(html.includes("recovery panel")).toBe(canManage);
  });

  it.each([true, false])("explains silence and limits manual transcription to managers (%s)", async canManage => {
    mocks.getMeeting.mockResolvedValue(meeting({ canManage, silentJobId: "job" }));
    const html = renderToStaticMarkup(await MeetingPage({
      params: Promise.resolve({ meetingId: "meeting_1" }),
    }));
    expect(html).toContain("Automatic transcription was skipped");
    expect(html.includes("Transcribe anyway")).toBe(canManage);
  });

  it("distinguishes a pending recording from a live meeting", async () => {
    mocks.getMeeting.mockResolvedValue(meeting({ status: "processing", audioUrl: null, transcriptJobStatus: null, segments: [] }));
    const html = renderToStaticMarkup(await MeetingPage({
      params: Promise.resolve({ meetingId: "meeting_1" }),
    }));
    expect(html).toContain("Google Meet:Preparing recording");
  });

  it.each([true, false])("shows top up guidance only for a quota failure (%s)", async (quotaExhausted) => {
    mocks.getMeeting.mockResolvedValue(meeting({ transcriptQuotaExhausted: quotaExhausted }));
    const html = renderToStaticMarkup(await MeetingPage({
      params: Promise.resolve({ meetingId: "meeting_1" }),
    }));
    expect(html.includes("Ask an admin to top up transcription credits.")).toBe(quotaExhausted);
  });

  it("renders management, sharing, and failed meeting recovery", async () => {
    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(html).toContain("meeting actions");
    expect(html).toContain("share dialog");
    expect(html).toContain("recovery panel");
    expect(html).toContain("Google Meet:Failed");
    expect(html).toContain("transcript:meeting_1");
    expect(html).toContain("flex w-full min-w-0 flex-col gap-10");
    expect(html.indexOf("speaker summary")).toBeLessThan(
      html.indexOf("entity links"),
    );
    // Sharing is one header action, ahead of the transcript content.
    expect(html.indexOf("share dialog")).toBeLessThan(
      html.indexOf("transcript lines"),
    );
    expect(html.match(/share dialog/g)).toHaveLength(1);
    expect(mocks.listRecipients).toHaveBeenCalled();
  });

  it("keeps delete hidden from a meeting administrator who is not the owner", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({ canDelete: false, canManage: true }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "admin_meeting" }),
      }),
    );

    expect(html).toContain("meeting actions:content");
    expect(html).toContain("delete:false");
  });

  it("passes the stored and preferred translation languages to the transcript", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({ translationLanguage: "zh-CN" }),
    );
    mocks.getTeamConfiguration.mockResolvedValue({
      name: "Example Capital",
      shareAudience: null,
      translationLanguage: "en",
    });

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_language" }),
      }),
    );

    expect(html).toContain("languages:en:en");
  });

  it.each(["scheduled", "missed", "failed"])(
    "shows participants before content exists for a %s meeting",
    async (status) => {
      mocks.getMeeting.mockResolvedValue(
        meeting({
          title: "Lunch",
          platform: "in_person",
          status,
          audioUrl: null,
          segments: [],
          visualAssets: [],
          speakerSuggestions: [
            { email: "alice@example.com", name: "Alice Chen" },
            { email: "bob@example.com", name: "Bob Lee" },
            { email: "guest@example.com", name: "" },
          ],
        }),
      );

      const html = renderToStaticMarkup(
        await MeetingPage({ params: Promise.resolve({ meetingId: "lunch" }) }),
      );

      expect(html).toContain("Lunch");
      expect(html).toContain('aria-label="Participants"');
      expect(html).toContain("Alice Chen");
      expect(html).toContain("Bob Lee");
      expect(html).toContain("guest@example.com");
      expect(html.indexOf("Alice Chen")).toBeLessThan(html.indexOf("recovery panel"));
      expect(html).not.toContain("transcript lines");
    },
  );

  it("links additional identified speakers and lists each person once", async () => {
    vi.mocked(isMeetingWorkspaceMember).mockResolvedValueOnce(true);
    vi.mocked(findPeopleByEmail).mockResolvedValueOnce(new Map([["a@example.com", "a"]]));
    const segment = meeting().segments[0];
    mocks.getMeeting.mockResolvedValue(meeting({
      speakerSuggestions: ["a", "b", "c", "d"].map(name => ({ name, email: name + "@example.com" })),
      segments: ["a", "e", "e", "f"].map((personId, i) => ({
        ...segment, id: String(i), speaker: "Person " + personId, personId,
      })),
    }));
    const html = renderToStaticMarkup(await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) }));
    const list = html.match(/<ul aria-label="Participants".*?<\/ul>/)?.[0] ?? "";
    expect(list.match(/<li /g)).toHaveLength(6);
    for (const id of ["a", "e", "f"]) {
      expect(list).toContain(`href="/people/${id}"`);
      expect(list).toContain(`Person ${id}</a>`);
    }
  });

  it("omits the participant row when no participants are available", async () => {
    const html = renderToStaticMarkup(
      await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) }),
    );

    expect(html).not.toContain('aria-label="Participants"');
  });

  it("offers uploads for scheduled in person meetings", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({ platform: "in_person", status: "scheduled" }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "in_person_meeting" }),
      }),
    );

    expect(html).toContain("recovery panel");
  });

  it("explains local capture and recovery for scheduled Microsoft Teams meetings", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        meetingUrl:
          "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0",
        platform: "microsoft_teams",
        segments: [],
        status: "scheduled",
        visualAssets: [],
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "teams_meeting" }),
      }),
    );

    expect(html).toContain("Record this Teams meeting locally");
    expect(html).toContain("Open Tape for Mac");
    expect(html).toContain("recovery panel");
    expect(html).toContain("flex w-full min-w-0 flex-col gap-10");
  });

  it("offers uploads when a manageable meeting has no recording", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        audioUrl: null,
        segments: [],
        status: "missed",
        visualAssets: [],
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "missed_meeting" }),
      }),
    );

    expect(html).toContain("recovery panel");
    expect(html).not.toContain("transcript:missed_meeting");
    expect(html).toContain("meeting actions:delete only");
    expect(html).not.toContain("share dialog");
    expect(html).toContain("flex w-full min-w-0 flex-col gap-10");
  });

  it("offers bot recovery and keeps existing content uploads available", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T10:08:00Z"));
    mocks.getMeeting.mockResolvedValue(
      meeting({
        audioUrl: null,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        segments: [],
        status: "missed",
        visualAssets: [],
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "missed_meeting" }),
      }),
    );

    expect(html).toContain("bot recovery panel");
    expect(html).toContain("<span>recovery panel</span>");
    expect(html).toContain("Already have a recording or transcript?");
    vi.useRealTimers();
  });

  it("does not offer recovery uploads for ready meetings", async () => {
    mocks.getMeeting.mockResolvedValue(meeting({ status: "ready" }));

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "ready_meeting" }),
      }),
    );

    expect(html).not.toContain("recovery panel");
  });

  it("offers continuation from actual recording end without a scheduled window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T17:20:00.000Z"));
    mocks.getMeeting.mockResolvedValue(
      meeting({
        lastRecordingEndedAt: "2026-07-22T17:07:23.000Z",
        recordingParts: [
          {
            audioUrl: "/audio?recording=part-1",
            durationMs: 385_000,
            endedAt: "2026-07-22T17:07:23.000Z",
            id: "part-1",
            startedAt: "2026-07-22T17:00:58.000Z",
          },
        ],
        scheduledEndedAt: null,
        scheduledStartedAt: null,
        status: "ready",
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "resumable_meeting" }),
      }),
    );

    expect(html).toContain("Recording stopped");
    expect(html).toContain("Continue recording");
    vi.useRealTimers();
  });

  it("renders continued recordings as one gapless transcript and audio playlist", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        audioUrl: null,
        recordingParts: [
          {
            audioUrl: "/audio?recording=part-1",
            durationMs: 420_000,
            endedAt: "2026-07-22T17:07:00.000Z",
            id: "part-1",
            startedAt: "2026-07-22T17:00:00.000Z",
          },
          {
            audioUrl: "/audio?recording=part-2",
            durationMs: 900_000,
            endedAt: "2026-07-22T17:35:00.000Z",
            id: "part-2",
            startedAt: "2026-07-22T17:20:00.000Z",
          },
        ],
        segments: [
          {
            endMs: 1_000,
            id: "seg-1",
            polishedText: "Part one",
            speaker: "Alice",
            startMs: 0,
            text: "Part one",
          },
          {
            endMs: 421_000,
            id: "seg-2",
            polishedText: "Part two",
            speaker: "Alice",
            startMs: 420_000,
            text: "Part two",
          },
        ],
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "resumed_meeting" }),
      }),
    );

    expect(html).not.toContain("Part 1");
    expect(html).not.toContain("Part 2");
    expect(html).not.toContain("Recording continued");
    expect(html).toContain("starts:0,420000");
    expect(html).toContain(
      "sources:/audio?recording=part-1,/audio?recording=part-2",
    );
    expect(html).toContain(
      ":exports:/api/meetings/resumed_meeting/audio?recording=part-1&amp;download=1,/api/meetings/resumed_meeting/audio?recording=part-2&amp;download=1",
    );
    expect(html).toContain("meeting actions:content:delete:true");
  });

  it("keeps captured images accessible without a transcript", async () => {
    mocks.getMeeting.mockResolvedValue(meeting({ segments: [], audioUrl: null, recordingParts: [] }));
    const html = renderToStaticMarkup(await MeetingPage({
      params: Promise.resolve({ meetingId: "images_without_transcript" }),
    }));
    expect(html).toContain("transcript:images_without_transcript");
    expect(html).toContain("recovery panel");
  });

  it("keeps an existing transcript visible during failed recovery", async () => {
    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "failed_with_transcript" }),
      }),
    );

    expect(html).toContain("transcript:failed_with_transcript");
    expect(html).toContain("recovery panel");
    expect(html).toContain("meeting actions:content");
  });

  it("renders shared meetings without owner controls", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        canDelete: false,
        canManage: false,
        platform: "in_person",
        status: "missed",
      }),
    );
    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_2" }),
      }),
    );
    expect(html).toContain("Shared transcript");
    expect(html).toContain("share dialog");
    expect(html).toContain("read and share this transcript");
    expect(html).toContain("In person:No recording");
    expect(html).toContain("transcript:readonly");
    expect(html).toContain("meeting actions:content:delete:false");
    expect(html).not.toContain("recovery panel");
    expect(mocks.listRecipients).toHaveBeenCalled();
  });

  it("does not offer uploads for an empty shared meeting", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        audioUrl: null,
        canManage: false,
        segments: [],
        status: "missed",
        visualAssets: [],
      }),
    );

    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "empty_shared_meeting" }),
      }),
    );

    expect(html).not.toContain("recovery panel");
    expect(html).toContain("transcript:readonly");
  });

  it("formats Zoom and uploaded meetings", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({ platform: "zoom", status: "completed" }),
    );
    expect(
      renderToStaticMarkup(
        await MeetingPage({ params: Promise.resolve({ meetingId: "zoom" }) }),
      ),
    ).toContain("Zoom:Completed");
    mocks.getMeeting.mockResolvedValue(
      meeting({ platform: "other", status: "processing", transcriptJobStatus: null }),
    );
    expect(
      renderToStaticMarkup(
        await MeetingPage({ params: Promise.resolve({ meetingId: "upload" }) }),
      ),
    ).toContain("Upload:Processing");
  });

  it("delegates missing meetings to notFound", async () => {
    mocks.getMeeting.mockResolvedValue(null);
    await expect(
      MeetingPage({ params: Promise.resolve({ meetingId: "missing" }) }),
    ).rejects.toThrow("NOT_FOUND");
    expect(mocks.notFound).toHaveBeenCalled();
  });

  it("renders fresh followup props without remounting an open correction draft", async () => {
    const source = { title: "Weekly meeting", startedAt: null, segments: [{ id: "seg", speaker: "Alice", startMs: 0, text: "I will send the deck." }] };
    const current = meeting({ ...source, status: "ready", transcriptJobStatus: "completed" });
    mocks.getMeeting.mockResolvedValue(current);
    const before = await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) });
    const beforeHtml = renderToStaticMarkup(before);
    // The summary layer leads; the raw transcript follows it. The workspace language is zh-CN.
    expect(beforeHtml.indexOf("会后跟进")).toBeGreaterThan(-1);
    expect(beforeHtml.indexOf("会后跟进")).toBeLessThan(beforeHtml.indexOf("transcript lines"));
    const result = { todos: [{ person: "Alice", text: "Alice will send the deck.", timing: null, evidence: [{ segmentId: "seg", quote: "I will send the deck." }] }], dynamics: [], research: [] };
    mocks.getMeeting.mockResolvedValue({ ...current, aiFollowup: { sourceHash: getFollowupSourceHash(source), result } });
    const after = await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) });
    expect(followupKey(after)).toBe(followupKey(before));
    expect(renderToStaticMarkup(after)).toContain("send the deck");
    mocks.getMeeting.mockResolvedValue({ ...current, canManage: false, aiFollowup: { sourceHash: getFollowupSourceHash(source), result } });
    const shared = renderToStaticMarkup(await MeetingPage({ params: Promise.resolve({ meetingId: "meeting_1" }) }));
    expect(shared).toContain("send the deck");
    expect(shared).not.toContain("Regenerate");
  });

  it("shows live status indicators for cloud bot, local recording, and waiting room meetings", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        status: "recording",
        botState: null,
        hasRecallBot: true,
        activeLocalRecorders: [],
        audioUrl: null,
        segments: [],
        visualAssets: [],
        transcriptJobStatus: null,
      }),
    );
    const botRecordingHtml = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(botRecordingHtml).toContain('data-live-meeting-state="recording"');
    expect(botRecordingHtml).toContain('data-live-recording-source="bot"');
    expect(botRecordingHtml).toContain("Bot recording");
    expect(botRecordingHtml).toContain("tape-wave-bar");

    mocks.getMeeting.mockResolvedValue(
      meeting({
        status: "scheduled",
        botState: null,
        hasRecallBot: false,
        activeLocalRecorders: [
          { userId: "user_2", name: "Alice Chen", email: "alice@acme.com" },
        ],
        audioUrl: null,
        segments: [],
        visualAssets: [],
        transcriptJobStatus: null,
      }),
    );
    const localRecordingHtml = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(localRecordingHtml).toContain('data-live-meeting-state="recording"');
    expect(localRecordingHtml).toContain('data-live-recording-source="local"');
    expect(localRecordingHtml).toContain("Recording locally");
    expect(localRecordingHtml).toContain("Alice");

    mocks.getMeeting.mockResolvedValue(
      meeting({
        status: "scheduled",
        botState: "waiting_room",
        hasRecallBot: true,
        activeLocalRecorders: [],
        audioUrl: null,
        segments: [],
        visualAssets: [],
        transcriptJobStatus: null,
      }),
    );
    const waitingHtml = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(waitingHtml).toContain('data-live-meeting-state="waiting_room"');
    expect(waitingHtml).toContain("Bot in waiting room");
    expect(waitingHtml).toContain("Admit bot");

    mocks.getMeeting.mockResolvedValue(
      meeting({
        status: "ready",
        botState: null,
        hasRecallBot: false,
        activeLocalRecorders: [],
        transcriptJobStatus: "completed",
      }),
    );
    const readyHtml = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(readyHtml).not.toContain("data-live-meeting-state");
  });

  it("watches recent continuations and uses raw part state for polling while displaying local capture", async () => {
    const updatedAt = new Date().toISOString();
    const source = { ...meeting(), id: "source", updatedAt, status: "failed", segments: [],
      activeLocalRecorders: [{ userId: "user", name: "Alice" }] };
    const primary = { ...meeting(), id: "main", status: "ready", sources: [source] };
    mocks.getMeeting.mockResolvedValue(primary);
    const html = renderToStaticMarkup(await MeetingPage({ params: Promise.resolve({ meetingId: "main" }) }));
    expect(html).toContain(`data-revision="${buildMeetingLiveRevision([primary, source])}"`);
    expect(html).toContain(`data-watch="${Date.parse(updatedAt) + 6 * 60 * 60_000}"`);
    expect(html).toContain('data-live="true"');
    expect(html).toContain("Recording locally");
    expect(html).not.toContain("This recording needs attention");
  });

  it.each(["joining", "in_call"])("does not show a recording transcript for a bot in %s", async (botState) => {
    mocks.getMeeting.mockResolvedValue(meeting({ status: "recording", botState, hasRecallBot: true, segments: [] }));
    const html = renderToStaticMarkup(await MeetingPage({ params: Promise.resolve({ meetingId: "main" }) }));
    expect(html).toContain('data-transcript-status="scheduled"');
    expect(html).not.toContain("Bot recording");
  });

  it("hides contradictory recovery banners and panels while a failed meeting is recording locally", async () => {
    mocks.getMeeting.mockResolvedValue(
      meeting({
        status: "failed",
        transcriptQuotaExhausted: true,
        botState: null,
        hasRecallBot: false,
        activeLocalRecorders: [
          { userId: "user_2", name: "Alice Chen", email: "alice@acme.com" },
        ],
        audioUrl: null,
        segments: [],
        visualAssets: [],
        transcriptJobStatus: "failed",
      }),
    );
    const html = renderToStaticMarkup(
      await MeetingPage({
        params: Promise.resolve({ meetingId: "meeting_1" }),
      }),
    );
    expect(html).toContain('data-live-meeting-state="recording"');
    expect(html).toContain("Recording locally");
    expect(html).not.toContain("top up transcription credits");
    expect(html).not.toContain("Google Meet:Failed");
    expect(html).toContain('data-transcript-status="recording"');
    expect(html).not.toContain("Add a recording or transcript below to recover this meeting.");
    expect(html).not.toContain("recovery panel");
  });

  it("builds a render key from meeting and display status only", () => {
    expect(
      getTranscriptViewerRenderKey({
        displayStatus: "completed",
        meetingId: "meeting",
      }),
    ).toBe("meeting:completed");
  });
});

function followupKey(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const key = followupKey(child);
      if (key !== null) return key;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  return node.type === MeetingFollowup ? node.key : followupKey(node.props.children);
}

function meeting(overrides: Record<string, unknown> = {}) {
  return {
    accessPeople: [],
    audioUrl: "/audio",
    canDelete: true,
    canManage: true,
    durationMs: 60_000,
    endedAt: new Date("2026-07-20T10:01:00Z"),
    entities: [],
    platform: "google_meet",
    recordingParts: [],
    scheduledEndedAt: null,
    scheduledStartedAt: null,
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    segments: [
      {
        id: "seg",
        speaker: "Alice",
        startMs: 0,
        endMs: 1000,
        text: "Hello",
        polishedText: "Hello",
      },
    ],
    speakerAliases: [],
    speakerSuggestions: [],
    startedAt: new Date("2026-07-20T10:00:00Z"),
    status: "failed",
    title: "Weekly meeting",
    transcriptJobStatus: "failed",
    translationSummary: {
      hasTranslations: false,
      status: "not_started",
      totalSegments: 1,
      translatedSegments: 0,
    },
    translationLanguage: "zh-CN",
    visualAssets: [
      { id: "img", capturedAt: null, timestampMs: 0, url: "/img" },
    ],
    ...overrides,
  };
}
