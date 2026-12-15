import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { parseManualTranscriptText } from "@/lib/manual-transcript-parser";
import { inferManualTranscriptSpeakers } from "@/lib/manual-transcript-speakers";

const {
  insert,
  attachUploadedAudioBatch,
  createOpenRouterChatCompletion,
  limit,
  set,
  syncMeetingParticipantAccessFromCalendar,
  transaction,
  txn,
  where,
} = vi.hoisted(() => ({
  insert: vi.fn(),
  attachUploadedAudioBatch: vi.fn(),
  createOpenRouterChatCompletion: vi.fn(),
  limit: vi.fn(),
  set: vi.fn(),
  syncMeetingParticipantAccessFromCalendar: vi.fn(),
  transaction: vi.fn(),
  txn: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
  where: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  databaseSql: { transaction },
  db: {
    delete: () => ({ where }),
    insert,
    select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
    update: () => ({ set }),
  },
}));

vi.mock("@/lib/meeting-audio-batches", () => ({ attachUploadedAudioBatch }));
vi.mock("@/lib/vendors/openrouter", () => ({ createOpenRouterChatCompletion }));

vi.mock("@/lib/meeting-write-policy", () => ({
  getManageableMeetingCondition: vi.fn(() => "manageable"),
}));

vi.mock("@/lib/meeting-participant-access", () => ({
  syncMeetingParticipantAccessFromCalendar,
}));

vi.mock("@/lib/r2", () => ({
  parseR2Env: vi.fn(() => ({ R2_BUCKET: "meeting-audio" })),
}));

const workspace = {
  canCreateMeetings: true,
  domain: "example.com",
  teamId: "team_123",
  userId: "user_123",
};

describe("inferManualTranscriptSpeakers", () => {
  it("keeps text and sparse Spark anchors while assigning repeat speakers", async () => {
    const parsed = parseManualTranscriptText([
      "AI investment discussion",
      "1:30 下午 - 1:43 下午 GMT-05:00",
      "00:00 How do you invest? We prefer early rounds. It depends on",
      "10:00 pricing. Cool. Want to compare notes?",
      "由 [Spark +AI 会议记录](https://sparkmailapp.com/features/calendar-and-meeting-notes) 驱动",
    ].join("\n"), "");
    const complete = vi.fn().mockResolvedValue(JSON.stringify({ turns: [
      { start: 0, speaker: 1 }, { start: 1, speaker: 2 }, { start: 3, speaker: 1 }, { start: 4, speaker: 2 },
    ] }));
    const inferred = await inferManualTranscriptSpeakers(parsed, complete);
    expect(inferred?.map(({ speaker, startMs }) => [speaker, startMs])).toEqual([
      ["Speaker A · AI inferred", 0], ["Speaker B · AI inferred", 0],
      ["Speaker B · AI inferred", 600_000], ["Unknown speaker", 600_000], ["Speaker B · AI inferred", 600_000],
    ]);
    for (const cue of parsed) {
      expect(inferred?.filter(row => row.startMs === cue.startMs).map(row => row.text).join("")).toBe(cue.text);
    }
    expect(parsed.at(-1)?.text).toBe("pricing. Cool. Want to compare notes?");
  });

  it("recognizes one generic label and preserves named or already split speakers", async () => {
    const complete = vi.fn().mockResolvedValue('{"turns":[{"start":1,"speaker":1}]}');
    expect(await inferManualTranscriptSpeakers(parseManualTranscriptText("Alice: Hi. Glad you came.", ""), complete)).toBeNull();
    expect(await inferManualTranscriptSpeakers(parseManualTranscriptText("Speaker 1: Hello.\n\nSpeaker 2: Glad you came.", ""), complete)).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    await expect(inferManualTranscriptSpeakers(parseManualTranscriptText("Speaker 1: Hi. Glad you came.", ""), complete)).rejects.toThrow("Invalid speaker turn boundaries");
  });

  it("recognizes a repeated generic speaker across timestamp cues", async () => {
    const parsed = parseManualTranscriptText([
      "Example meeting",
      "1:30 下午 - 1:43 下午 GMT-05:00",
      "00:01 Speaker 1: Can you share more details?",
      "00:07 Speaker 1: We are still early.",
    ].join("\n"), "");
    const complete = vi.fn().mockResolvedValue('{"turns":[{"start":0,"speaker":1},{"start":1,"speaker":2}]}');

    await expect(inferManualTranscriptSpeakers(parsed, complete)).resolves.toEqual([
      { speaker: "Speaker A · AI inferred", startMs: 1_000, text: "Can you share more details?" },
      { speaker: "Speaker B · AI inferred", startMs: 7_000, text: "We are still early." },
    ]);
  });
});

describe("parseManualTranscriptText", () => {
  it("defaults transcript text without speaker names to Speaker 1", () => {
    expect(
      parseManualTranscriptText("This transcript has no speaker label."),
    ).toEqual([
      {
        speaker: "Speaker 1",
        startMs: 0,
        text: "This transcript has no speaker label.",
      },
    ]);
  });

  it("keeps speaker labels when they are present", () => {
    expect(parseManualTranscriptText("Alice: Hello\n\nBob: Thanks")).toEqual([
      {
        speaker: "Alice",
        startMs: 0,
        text: "Hello",
      },
      {
        speaker: "Bob",
        startMs: 0,
        text: "Thanks",
      },
    ]);
  });

  it("preserves real SRT cue timing", () => {
    expect(
      parseManualTranscriptText(
        "1\n00:00:03,250 --> 00:00:05,750\nAlice: Hello\n\n2\n00:44:58,000 --> 00:45:00,000\nBob: Thanks",
      ),
    ).toEqual([
      {
        endMs: 5750,
        speaker: "Alice",
        startMs: 3250,
        text: "Hello",
      },
      {
        endMs: 45 * 60 * 1000,
        speaker: "Bob",
        startMs: 44 * 60 * 1000 + 58_000,
        text: "Thanks",
      },
    ]);
  });

  it("preserves VTT cues without creating a WEBVTT transcript line", () => {
    expect(
      parseManualTranscriptText(
        "WEBVTT\n\n00:03.250 --> 00:05.750 align:start\nAlice: Hello",
      ),
    ).toEqual([
      {
        endMs: 5750,
        speaker: "Alice",
        startMs: 3250,
        text: "Hello",
      },
    ]);
  });

  it("parses Spark meeting notes without importing its header or footer", () => {
    expect(
      parseManualTranscriptText(
        [
          "Emperor One",
          "",
          "2:35 下午 - 3:06 下午 GMT-04:00",
          "",
          "00:00 Founder: We built a continual learning model.",
          "",
          "20:01 Investor: I think I heard you several times.",
          "",
          "29:54 Please share the deck with us. [00:09:59]",
          "",
          "由 Spark +AI 会议记录 驱动",
        ].join("\n"),
      ),
    ).toEqual([
      {
        speaker: "Founder",
        startMs: 0,
        text: "We built a continual learning model.",
      },
      {
        speaker: "Investor",
        startMs: 20 * 60 * 1000 + 1000,
        text: "I think I heard you several times.",
      },
      {
        speaker: "Speaker 1",
        startMs: 29 * 60 * 1000 + 54_000,
        text: "Please share the deck with us.",
      },
    ]);
  });

  it("splits one-utterance-per-line transcripts under a Markdown header", () => {
    expect(
      parseManualTranscriptText(
        [
          "# hanwei & IOSG 会议逐字稿",
          "",
          "- 平台：Zoom",
          "- 参会：汉伟（langh）、Jocy",
          "- 说明：AI 转写（润色版），说话人标签为自动识别",
          "",
          "---",
          "",
          "Speaker 1: 嗨。",
          "langh: 喂。",
          "Xiaonan Zeng: Luna 没进来吗？",
          "孔维彤：好。",
          "continued without a label",
        ].join("\n"),
      ),
    ).toEqual([
      { speaker: "Speaker 1", startMs: 0, text: "嗨。" },
      { speaker: "langh", startMs: 0, text: "喂。" },
      { speaker: "Xiaonan Zeng", startMs: 0, text: "Luna 没进来吗？" },
      { speaker: "孔维彤", startMs: 0, text: "好。\ncontinued without a label" },
    ]);
  });

  it("drops YAML front matter before speaker lines", () => {
    expect(
      parseManualTranscriptText(
        "---\ntitle: Weekly sync\ndate: 2026-11-05\n---\nAlice: Hello\nBob: Thanks",
      ),
    ).toEqual([
      { speaker: "Alice", startMs: 0, text: "Hello" },
      { speaker: "Bob", startMs: 0, text: "Thanks" },
    ]);
  });

  it("does not split prose with an incidental colon into speaker lines", () => {
    expect(
      parseManualTranscriptText(
        "We agreed on three points: pricing, hiring,\nand the launch date.\nNothing else came up.",
      ),
    ).toHaveLength(1);
  });

  it("keeps SRT and VTT timing when a Spark footer is present", () => {
    expect(
      parseManualTranscriptText(
        "1\n00:00:03,250 --> 00:00:05,750\nAlice: Hello\n\n由 Spark +AI 会议记录 驱动",
      ),
    ).toEqual([
      {
        endMs: 5750,
        speaker: "Alice",
        startMs: 3250,
        text: "Hello",
      },
    ]);
    expect(
      parseManualTranscriptText(
        "WEBVTT\n\n00:03.250 --> 00:05.750\nAlice: Hello\n\n由 Spark +AI 会议记录 驱动",
      ),
    ).toEqual([
      {
        endMs: 5750,
        speaker: "Alice",
        startMs: 3250,
        text: "Hello",
      },
    ]);
  });
});

describe("meeting recovery uploads", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("registers a single upload through the transactional batch service", async () => {
    const transcription = {
      mediaAssetId: "asset_123",
      meetingId: "meeting_123",
      objectKey: "uploads/recovery.m4a",
      recordingId: "recording_123",
      transcriptJobId: "job_123",
    };
    attachUploadedAudioBatch.mockResolvedValue({
      meetingId: "meeting_123",
      transcriptions: [transcription],
    });
    const { completeMeetingAudioUpload } = await import(
      "@/lib/meeting-recovery-uploads"
    );
    await expect(
      completeMeetingAudioUpload({
        fileSizeBytes: 1234,
        durationMs: 2700000,
        meetingId: "meeting_123",
        mimeType: "audio/mp4",
        objectKey: "uploads/recovery.m4a",
        workspace,
      }),
    ).resolves.toEqual(transcription);
    expect(attachUploadedAudioBatch).toHaveBeenCalledWith({
      files: [
        {
          durationMs: 2700000,
          fileName: "recording",
          fileSizeBytes: 1234,
          mimeType: "audio/mp4",
          objectKey: "uploads/recovery.m4a",
        },
      ],
      meetingId: "meeting_123",
      startedAt: undefined,
      workspace,
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it("replaces transcript segments and marks a manual recovery ready", async () => {
    limit.mockResolvedValue([{ id: "meeting_123" }]);
    transaction.mockImplementation(async (buildQueries) => buildQueries(txn));
    const { completeManualTranscriptUpload } = await import(
      "@/lib/meeting-recovery-uploads"
    );

    await expect(
      completeManualTranscriptUpload({
        meetingId: "meeting_123",
        transcriptText: "Alice: Hello\n\nBob: Hi",
        workspace,
      }),
    ).resolves.toEqual({
      meetingId: "meeting_123",
      segmentCount: 2,
      transcriptJobId: expect.any(String),
    });
    expect(transaction).toHaveBeenCalledOnce();
    expect(txn).toHaveBeenCalledTimes(6);
    expect(txn.mock.calls[3]?.[0].join(" ")).toContain(
      "delete from transcript_segments",
    );
    expect(txn.mock.calls[4]?.[0].join(" ")).toContain(
      "insert into transcript_segments",
    );
    expect(txn.mock.calls[5]?.[0].join(" ")).toContain("status = 'ready'");
    expect(syncMeetingParticipantAccessFromCalendar).not.toHaveBeenCalled();
  });

  it("saves the original before inferring speaker groups in the background", async () => {
    limit.mockResolvedValue([{ id: "meeting_123" }]);
    transaction.mockImplementationOnce(async (buildQueries) => {
      buildQueries(txn);
      return [[], [], [], [], [{ id: "original", version: "100" }], []];
    }).mockImplementationOnce(async (buildQueries) => {
      buildQueries(txn);
      return [[], [], [{ id: "meeting_123" }]];
    });
    createOpenRouterChatCompletion.mockResolvedValueOnce('{"turns":[{"start":0,"speaker":1},{"start":1,"speaker":2}]}');
    const { completeManualTranscriptUpload } = await import("@/lib/meeting-recovery-uploads");
    const transcriptText = "What do you think? This looks good.";
    const upload = { meetingId: "meeting_123", transcriptText: `Speaker 1: ${transcriptText}`, workspace };

    const result = await completeManualTranscriptUpload(upload);
    expect(result.segmentCount).toBe(1);
    expect(createOpenRouterChatCompletion).not.toHaveBeenCalled();
    expect(JSON.parse(String(txn.mock.results[4].value.values.at(-1)))).toMatchObject([
      { speaker: "Speaker 1", text: transcriptText },
    ]);
    expect(txn.mock.results[1].value.values).toContain("recognizing");
    await expect(result.inferSpeakers?.()).resolves.toBe(true);
    const writeback = txn.mock.results.at(-1)!.value;
    expect(writeback.values).toContain('[{"id":"original","version":"100"}]');
    const rows = JSON.parse(String(writeback.values.find((value: unknown) => typeof value === "string" && value.includes("AI inferred"))));
    expect(rows).toMatchObject([
      { speaker: "Speaker A · AI inferred", start_ms: 0, end_ms: null, text: "What do you think? " },
      { speaker: "Speaker B · AI inferred", start_ms: 0, end_ms: null, text: "This looks good." },
    ]);
    expect(rows.map((row: { id: string }) => row.id)).toEqual([rows[0].id, rows[1].id].sort());
    expect(writeback.strings.join(" ")).toContain("speaker_inference_status = 'completed'");

  });

  it("keeps the saved transcript when the background provider fails", async () => {
    limit.mockResolvedValue([{ id: "meeting_123" }]);
    transaction.mockImplementation(async (buildQueries) => buildQueries(txn));
    const { completeManualTranscriptUpload } = await import("@/lib/meeting-recovery-uploads");
    const transcriptText = "What do you think? This looks good.";

    const result = await completeManualTranscriptUpload({
      meetingId: "meeting_123",
      transcriptText,
      workspace,
    });
    createOpenRouterChatCompletion.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(result.inferSpeakers?.()).resolves.toBe(false);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(txn.mock.lastCall?.[0].join(" ")).toContain("speaker_inference_status = 'failed'");
  });

  const databaseUrl = process.env.SPEAKER_TEST_DATABASE_URL;
  it.skipIf(!databaseUrl).each(["unchanged", "edited text", "renamed speaker", "replaced", "retry", "timed out"])(
    "checks background transcript writeback under the authenticated role when %s",
    async (change) => {
      if (!["localhost", "127.0.0.1"].includes(new URL(databaseUrl!).hostname)) {
        throw new Error("Use a disposable local speaker database");
      }
      const client = new Client({ connectionString: databaseUrl });
      const teamId = randomUUID(), userId = randomUUID(), meetingId = randomUUID();
      const testWorkspace = { ...workspace, teamId, userId };
      const claims = JSON.stringify({ app_context_trusted: true, app_team_id: teamId, app_user_id: userId, sub: `workspace:${userId}` });
      await client.connect();
      try {
        await client.query("insert into teams(id,name) values($1,'Transcript test')", [teamId]);
        await client.query("insert into users(id,auth_user_id,email) values($1::uuid,$1::text,$2)", [userId, `${userId}@example.test`]);
        await client.query("insert into team_memberships(team_id,user_id) values($1,$2)", [teamId, userId]);
        await client.query("insert into meetings(id,team_id,owner_user_id,title,platform) values($1,$2,$3,'Transcript test','in_person')", [meetingId, teamId, userId]);
        limit.mockResolvedValue([{ id: meetingId }]);
        transaction.mockImplementation(async (buildQueries) => {
          await client.query("begin");
          try {
            await client.query("set local role tape_authenticated");
            await client.query("select set_config('request.jwt.claims',$1,true)", [claims]);
            const results = [];
            for (const { strings, values } of buildQueries(txn)) {
              const sql = strings.reduce((query: string, part: string, index: number) => query + (index ? `$${index}` : "") + part, "");
              results.push((await client.query(sql, values)).rows);
            }
            await client.query("commit");
            return results;
          } catch (error) {
            await client.query("rollback");
            throw error;
          }
        });

        const { completeManualTranscriptUpload, retryManualTranscriptSpeakerInference } = await import("@/lib/meeting-recovery-uploads");
        const transcriptText = "What do you think? This looks good.";
        const input = { meetingId, workspace: testWorkspace };
        const result = await completeManualTranscriptUpload({ ...input, transcriptText: change === "retry" ? "Speaker 1: What do you think?\n\nSpeaker 1: This looks good." : transcriptText });
        const delivery = await client.query(`select kind, due_at = completion_email_ready_at as same_time,
          due_at > now() as waits_for_speakers from app_private.meeting_outbox o
          join transcript_jobs j on j.id = o.job_id where o.job_id = $1`, [result.transcriptJobId]);
        expect(delivery.rows).toEqual([{ kind: "enrich_transcript", same_time: true, waits_for_speakers: true }]);
        const readStatus = async () => (await client.query("select speaker_inference_status from transcript_jobs where id=$1", [result.transcriptJobId])).rows[0].speaker_inference_status;
        expect(await readStatus()).toBe("recognizing");
        const readSegments = async () => (await client.query(
          "select s.text,g.display_name as speaker from transcript_segments s join meeting_speakers g on g.id=s.meeting_speaker_id where s.meeting_id=$1 order by s.id", [meetingId],
        )).rows;
        if (change === "timed out") {
          expect(await retryManualTranscriptSpeakerInference(input)).toBeNull();
          await client.query("update transcript_jobs set updated_at = now() - interval '76 seconds' where id=$1", [result.transcriptJobId]);
          const retry = await retryManualTranscriptSpeakerInference(input);
          expect(retry).toBeTypeOf("function");
          expect(await retryManualTranscriptSpeakerInference(input)).toBeNull();
          createOpenRouterChatCompletion.mockResolvedValue('{"turns":[{"start":0,"speaker":1},{"start":1,"speaker":2}]}');
          await expect(result.inferSpeakers?.()).resolves.toBe(false);
          expect(await readStatus()).toBe("recognizing");
          expect(await readSegments()).toEqual([{ text: transcriptText, speaker: "Speaker 1" }]);
          await expect(retry?.()).resolves.toBe(true);
          expect(await readStatus()).toBe("completed");
          return;
        }
        if (change === "retry") {
          await client.query("update transcript_jobs set speaker_inference_status = null, created_at = now() - interval '1 day' where id=$1", [result.transcriptJobId]);
          await client.query("update transcript_segments set translated_text='saved translation' where job_id=$1 and text='This looks good.'", [result.transcriptJobId]);
          const retry = await retryManualTranscriptSpeakerInference(input);
          expect(retry).toBeTypeOf("function");
          expect(await readStatus()).toBe("recognizing");
          expect(await retryManualTranscriptSpeakerInference(input)).toBeNull();
          createOpenRouterChatCompletion.mockResolvedValueOnce('{"turns":[{"start":0,"speaker":1},{"start":1,"speaker":2}]}');
          await expect(retry?.()).resolves.toBe(true);
          expect(await readStatus()).toBe("completed");
          expect(await readSegments()).toEqual([
            { speaker: "Speaker A · AI inferred", text: "What do you think?" },
            { speaker: "Speaker B · AI inferred", text: "This looks good." },
          ]);
          expect((await client.query("select translated_text from transcript_segments where job_id=$1 and text='This looks good.'", [result.transcriptJobId])).rows[0].translated_text).toBe("saved translation");
          expect(await retryManualTranscriptSpeakerInference(input)).toBeNull();
          return;
        }
        expect(await readSegments()).toEqual([{ text: transcriptText, speaker: "Speaker 1" }]);
        if (change === "edited text") {
          await client.query("update transcript_segments set text='Updated text' where meeting_id=$1", [meetingId]);
        } else if (change === "renamed speaker") {
          await client.query("update meeting_speakers set display_name='Alice', revision=revision+1 where meeting_id=$1", [meetingId]);
        } else if (change === "replaced") {
          await completeManualTranscriptUpload({ meetingId, transcriptText: "Alice: Replacement", workspace: testWorkspace });
        }
        const before = await readSegments();
        createOpenRouterChatCompletion.mockResolvedValueOnce('{"turns":[{"start":0,"speaker":1},{"start":1,"speaker":2}]}');
        await expect(result.inferSpeakers?.()).resolves.toBe(change === "unchanged");
        expect(await readStatus()).toBe(change === "unchanged" ? "completed" : "failed");
        expect(await readSegments()).toEqual(change === "unchanged" ? [
          { speaker: "Speaker A · AI inferred", text: "What do you think? " },
          { speaker: "Speaker B · AI inferred", text: "This looks good." },
        ] : before);
      } finally {
        await client.query("delete from meetings where id=$1", [meetingId]);
        await client.query("delete from teams where id=$1", [teamId]);
        await client.query("delete from users where id=$1", [userId]);
        await client.end();
      }
    },
  );

  it("rejects recovery when the meeting is outside the write boundary", async () => {
    limit.mockResolvedValue([]);
    const { completeMeetingAudioUpload, MeetingRecoveryUploadError } =
      await import("@/lib/meeting-recovery-uploads");

    attachUploadedAudioBatch.mockRejectedValueOnce(
      new MeetingRecoveryUploadError("Meeting not found"),
    );
    await expect(
      completeMeetingAudioUpload({
        meetingId: "meeting_123",
        objectKey: "uploads/recovery.mp3",
        workspace,
      }),
    ).rejects.toBeInstanceOf(MeetingRecoveryUploadError);
    expect(insert).not.toHaveBeenCalled();
  });
});

describe("parseManualTranscriptText plain text safeguards", () => {
  it("does not treat clock times in prose as speaker labels", () => {
    const segments = parseManualTranscriptText(
      "We met at 3:30 to review the plan.\nThen at 4:15 we wrapped up.",
    );
    expect(segments.map((segment) => segment.speaker)).not.toContain("We met at 3");
    expect(segments).toHaveLength(1);
  });

  it("keeps a list introduced by a speaker in one utterance", () => {
    const segments = parseManualTranscriptText(
      "Alice: the plan is:\nStep one: ship it\nStep two: test",
    );
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toContain("Step two: test");
  });

  it("keeps transcript text under a leading divider that is not front matter", () => {
    const segments = parseManualTranscriptText(
      "---\nAlice: Hello there\nBob: Hi\n\n---\n\nBob: final",
    );
    expect(segments.map((segment) => segment.text)).toEqual(
      expect.arrayContaining(["Hello there", "final"]),
    );
  });
});
