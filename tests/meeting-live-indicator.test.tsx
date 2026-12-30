// @vitest-environment happy-dom
import capture from "../formal/capture.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import {
  getMeetingLiveState,
  MeetingLiveIndicator,
} from "@/components/meeting-live-indicator";

afterEach(cleanup);

describe("getMeetingLiveState", () => {
  it.each(capture.bots)("matches Lean cloud evidence for $bot, local=$active", row => {
    const state = getMeetingLiveState([{
      status: "recording", hasRecallBot: true,
      botState: row.bot === "unknown" ? null : row.bot,
      activeLocalRecorders: row.active ? [{ userId: "alice", name: "Alice" }] : [],
    }]);
    const source = state?.kind === "recording" ? state.source : null;
    expect(source === "bot" || source === "bot_and_local").toBe(row.cloud);
    expect(source === "local" || source === "bot_and_local").toBe(row.active);
  });

  it("distinguishes cloud bot recording from local recording", () => {
    expect(
      getMeetingLiveState([
        { status: "recording", botState: null, hasRecallBot: true },
      ]),
    ).toEqual({
      kind: "recording",
      source: "bot",
      localRecorders: [],
    });

    expect(
      getMeetingLiveState([
        {
          status: "scheduled",
          botState: null,
          hasRecallBot: false,
          activeLocalRecorders: [
            { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
          ],
        },
      ]),
    ).toEqual({
      kind: "recording",
      source: "local",
      localRecorders: [
        { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
      ],
    });
  });

  it("identifies bot + local recording together across composed parts", () => {
    expect(
      getMeetingLiveState([
        { status: "recording", botState: null, hasRecallBot: true },
        {
          status: "scheduled",
          botState: null,
          hasRecallBot: false,
          activeLocalRecorders: [
            { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
            { userId: "u2", name: "Bob Li", email: "bob@acme.com" },
          ],
        },
      ]),
    ).toEqual({
      kind: "recording",
      source: "bot_and_local",
      localRecorders: [
        { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
        { userId: "u2", name: "Bob Li", email: "bob@acme.com" },
      ],
    });
  });

  it("does not falsely claim cloud recording on local fallback with retained recallBotId or non-recording botState", () => {
    expect(
      getMeetingLiveState([
        {
          status: "recording",
          botState: null,
          hasRecallBot: true,
          activeLocalRecorders: [
            { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
          ],
        },
      ]),
    ).toEqual({
      kind: "recording",
      source: "local",
      localRecorders: [
        { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
      ],
    });

    expect(
      getMeetingLiveState([
        { status: "recording", botState: "joining", hasRecallBot: true },
      ]),
    ).toEqual({ kind: "joining" });

    expect(
      getMeetingLiveState([
        { status: "recording", botState: "in_call", hasRecallBot: true },
      ]),
    ).toEqual({ kind: "in_call_not_recording" });
  });

  it("identifies waiting room, joining, and in-call waiting to record", () => {
    expect(
      getMeetingLiveState([{ status: "recording", botState: "waiting_room" }]),
    ).toEqual({ kind: "waiting_room" });
    expect(
      getMeetingLiveState([{ status: "scheduled", botState: "waiting_room" }]),
    ).toEqual({ kind: "waiting_room" });
    expect(
      getMeetingLiveState([{ status: "scheduled", botState: "joining" }]),
    ).toEqual({ kind: "joining" });
    expect(
      getMeetingLiveState([{ status: "scheduled", botState: "in_call" }]),
    ).toEqual({ kind: "in_call_not_recording" });
    expect(
      getMeetingLiveState([{ status: "scheduled", botState: null }]),
    ).toBeNull();
  });

  it("returns null for non-live terminal states without active local recorders", () => {
    for (const status of [
      "processing",
      "ready",
      "failed",
      "missed",
      "cancelled",
    ] as const) {
      expect(
        getMeetingLiveState([{ status, botState: "waiting_room" }]),
      ).toBeNull();
    }
  });
});

describe("MeetingLiveIndicator", () => {
  it("renders cloud bot recording with waveform bars", () => {
    render(
      <MeetingLiveIndicator
        state={{ kind: "recording", source: "bot", localRecorders: [] }}
      />,
    );
    const indicator = screen.getByRole("status");
    expect(indicator.dataset.liveMeetingState).toBe("recording");
    expect(indicator.dataset.liveRecordingSource).toBe("bot");
    expect(indicator.textContent).toContain("Bot recording");
    expect(indicator.querySelectorAll(".tape-wave-bar").length).toBe(5);
  });

  it("renders local recording with the active person or people", () => {
    render(
      <MeetingLiveIndicator
        currentUserId="u1"
        state={{
          kind: "recording",
          source: "local",
          localRecorders: [
            { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
          ],
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Recording locally",
    );
    expect(screen.getByRole("status").textContent).toContain("You");

    cleanup();
    render(
      <MeetingLiveIndicator
        currentUserId="u9"
        state={{
          kind: "recording",
          source: "local",
          localRecorders: [
            { userId: "u1", name: "Alice Chen", email: "alice@acme.com" },
            { userId: "u2", name: "Bob Li", email: "bob@acme.com" },
            { userId: "u3", name: "Carol Wu", email: "carol@acme.com" },
          ],
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Alice +2");
  });

  it("renders waiting room, joining, and waiting-to-record pills without claiming Recording", () => {
    render(<MeetingLiveIndicator state={{ kind: "waiting_room" }} />);
    expect(screen.getByRole("status").textContent).toContain(
      "Bot in waiting room",
    );
    expect(screen.getByRole("status").textContent).toContain("Admit bot");

    cleanup();
    render(<MeetingLiveIndicator state={{ kind: "joining" }} />);
    expect(screen.getByRole("status").textContent).toContain("Bot joining call");
    expect(screen.getByRole("status").textContent).not.toContain("Recording");

    cleanup();
    render(<MeetingLiveIndicator state={{ kind: "in_call_not_recording" }} />);
    expect(screen.getByRole("status").textContent).toContain(
      "Bot waiting to record",
    );
    expect(screen.getByRole("status").textContent).toContain("Allow recording");
  });

  it("counts unnamed shared recorders alongside visible names", () => {
    render(
      <MeetingLiveIndicator
        state={{
          kind: "recording",
          source: "local",
          localRecorders: [
            { userId: "u1", name: "Alice" },
            { userId: "u2", name: null },
          ],
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Alice +1");
  });

  it("truncates long recorder names within the pill without overflowing", () => {
    render(
      <MeetingLiveIndicator
        state={{
          kind: "recording",
          source: "local",
          localRecorders: [
            {
              userId: "u1",
              name: "AlexandrinaSuperLongDisplayName",
              email: null,
            },
          ],
        }}
      />,
    );
    const indicator = screen.getByRole("status");
    expect(indicator.className).toContain("max-w-full");
    expect(indicator.innerHTML).toContain("truncate");
  });
});

const database = process.env.TAPE_SHARING_TEST_DATABASE;
it.skipIf(!database)("matches composed polling to readable parts and hides recorder emails from shared readers", async () => {
  const url = new URL(database!);
  if (url.hostname !== "127.0.0.1" || !["/meeting_note", "/tape_activation_test"].includes(url.pathname)) {
    throw new Error("Use a disposable local meeting_note database");
  }
  const { Client } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const client = new Client({ connectionString: database });
  await client.connect();
  try {
    vi.doMock("@/db/client", () => ({ db: drizzle(client) }));
    const { getMeetingRefreshStatus, getMeetingTranscriptForWorkspace } = await import("@/lib/meeting-queries");
    const { buildMeetingLiveRevision } = await import("@/lib/meeting-live-revision");
    const [team, owner, reader, primary, source, hidden] = Array.from({ length: 6 }, () => crypto.randomUUID());
    const workspace = { teamId: team, userId: reader, domain: "test.invalid" };
    await client.query("begin");
    await client.query("insert into teams (id,name) values ($1,'Live test')", [team]);
    for (const id of [owner, reader]) {
      await client.query("insert into users (id,auth_user_id,email,name) values ($1::uuid,$1::uuid::text,$2,$2)", [id, `${id}@test.invalid`]);
    }
    for (const id of [primary, source, hidden]) {
      await client.query("insert into meetings (id,team_id,owner_user_id,title,platform,status) values ($1,$2,$3,'Test','zoom',$4)",
        [id, team, owner, id === primary ? "ready" : "failed"]);
      await client.query("insert into meeting_access (meeting_id,user_id,role) values ($1,$2,'shared')", [id, reader]);
      if (id !== primary) await client.query("insert into meeting_parts (meeting_id,source_meeting_id) values ($1,$2)", [primary, id]);
    }
    await client.query("update meeting_access set revoked_at=now() where meeting_id=$1", [hidden]);
    const poll = () => getMeetingRefreshStatus(workspace, primary);
    const before = await poll();
    await client.query(`insert into local_recording_attempts
      (meeting_id,user_id,device_id_hash,fallback_intent_id_hash,attempt_state,expires_at)
      values ($1,$2,'device',$3,'started',now() + interval '1 hour')`, [source, owner, source]);
    await client.query("set local role tape_authenticated");
    await client.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: reader, email: `${reader}@test.invalid` }),
    ]);
    expect(await getMeetingRefreshStatus(workspace, hidden)).toBeUndefined();
    const main = await getMeetingTranscriptForWorkspace(workspace, primary);
    const part = await getMeetingTranscriptForWorkspace(workspace, source);
    expect(part?.activeLocalRecorders).toEqual([{ userId: owner, name: null, email: null }]);
    expect(main?.activeLocalRecorders).toEqual([]);
    const active = await poll();
    expect(active?.liveRevision).toBe(buildMeetingLiveRevision([part!, main!]));
    expect(active?.liveRevision).not.toBe(before?.liveRevision);
    expect(JSON.stringify(active)).not.toContain(owner);
    await client.query("reset role");
    await client.query("update local_recording_attempts set meeting_id=$1 where meeting_id=$2", [primary, source]);
    const capturing = await getMeetingTranscriptForWorkspace(workspace, primary);
    expect(capturing?.activeLocalRecorders).toEqual([{ userId: owner, name: null, email: null }]);
    expect((await poll())?.liveRevision).toBe(buildMeetingLiveRevision([
      capturing!, { ...part!, activeLocalRecorders: [] },
    ]));
    await client.query("update local_recording_attempts set expires_at=now() where meeting_id=$1", [primary]);
    expect(await poll()).toEqual(before);
  } finally {
    vi.doUnmock("@/db/client");
    await client.query("rollback");
    await client.end();
  }
});
