import { afterEach, describe, expect, it, vi } from "vitest";

const { query, release } = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));

vi.mock("pg", () => ({
  Pool: vi.fn(function Pool() {
    return { connect: vi.fn(async () => ({ query, release })) };
  }),
}));
vi.mock("@/lib/database-env", () => ({
  databaseEnv: { DATABASE_URL: "postgres://tape.test/tape" },
}));

import {
  MEETING_BOT_ROOM_LOCK_TIMEOUT_SECONDS,
  withMeetingBotRoomLock,
} from "@/lib/meeting-bot-room";
import { MeetingBotRoomBusyError } from "@/lib/meeting-bot-room-errors";

const room = { teamId: "team", meetingUrl: "https://meet.google.com/abc-defg-hij" };

describe("meeting bot room lock", () => {
  afterEach(() => {
    query.mockReset();
    release.mockReset();
  });

  it("waits longer than the slowest Recall scheduling path before giving up", async () => {
    query.mockResolvedValue({ rows: [] });

    await expect(withMeetingBotRoomLock(room, async () => "done")).resolves.toBe("done");

    // Calendar scheduling allows three five second attempts plus backoff.
    expect(MEETING_BOT_ROOM_LOCK_TIMEOUT_SECONDS).toBeGreaterThan(3 * 5 + 1);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      "begin",
      `set local lock_timeout = '${MEETING_BOT_ROOM_LOCK_TIMEOUT_SECONDS}s'`,
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      "commit",
    ]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("turns a lock timeout into a retryable busy error without running the operation", async () => {
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("select pg_advisory_xact_lock")) throw lockTimeout;
      return { rows: [] };
    });
    const operation = vi.fn();

    const error = await withMeetingBotRoomLock(room, operation)
      .catch((caught: unknown) => caught) as MeetingBotRoomBusyError;

    expect(error).toBeInstanceOf(MeetingBotRoomBusyError);
    expect(error.cause).toBe(lockTimeout);
    expect(error.retryAfterSeconds).toBe(5);
    expect(operation).not.toHaveBeenCalled();
    expect(query).toHaveBeenLastCalledWith("rollback");
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps other database errors unchanged", async () => {
    const failure = Object.assign(new Error("connection reset"), { code: "08006" });
    query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("select pg_advisory_xact_lock")) throw failure;
      return { rows: [] };
    });

    await expect(withMeetingBotRoomLock(room, vi.fn())).rejects.toBe(failure);
    expect(release).toHaveBeenCalledOnce();
  });
});
