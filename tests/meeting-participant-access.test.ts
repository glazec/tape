import { afterEach, describe, expect, it, vi } from "vitest";

const {
  deleteRows,
  grantMeetingAccessByEmail,
  reconcileEffectiveMeetingAccess,
  insert,
  onConflictDoUpdate,
  select,
  set,
  update,
  values,
  where,
  emitTelemetryLog,
} = vi.hoisted(() => ({
  deleteRows: vi.fn(),
  grantMeetingAccessByEmail: vi.fn(),
  reconcileEffectiveMeetingAccess: vi.fn(),
  insert: vi.fn(),
  onConflictDoUpdate: vi.fn(),
  select: vi.fn(),
  set: vi.fn(),
  update: vi.fn(),
  values: vi.fn(),
  where: vi.fn(),
  emitTelemetryLog: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: { delete: deleteRows, insert, select, update },
}));
vi.mock("@/lib/meeting-access-grants", () => ({
  grantMeetingAccessByEmail,
  reconcileEffectiveMeetingAccess,
}));
vi.mock("@/lib/telemetry/server", () => ({ emitTelemetryLog }));
vi.mock("@/lib/speaker-aliases", () => ({ listTeamSpeakerAliases: async () => [] }));

import {
  classifyMeetingAttendeeEmails,
  listEligibleMeetingParticipantEmails,
  syncMeetingParticipantAccess,
} from "@/lib/meeting-participant-access";

describe("meeting participant access", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("normalizes attendees and limits automatic access to allowed domains", () => {
    expect(
      classifyMeetingAttendeeEmails(
        [
          " Alice@Example.com ",
          "alice@example.com",
          "founder@external.com",
        ],
        ["example.com"],
      ),
    ).toEqual({
      attendeeEmails: ["alice@example.com", "founder@external.com"],
      internalEmails: ["alice@example.com"],
    });
  });

  it("combines calendar and recognized participants across both company domains", async () => {
    const rows = [
      [{ email: null, name: "Jocy" }, { email: "frank@iosf.vc", name: "Frank" }],
      [{ email: "jocy@iosg.vc", name: "Jocy" }],
      [{ domain: "iosg.vc" }, { domain: "iosf.vc" }],
      [" FRANK@iosf.vc ", "new@iosf.vc", "owner@iosg.vc", "removed@iosg.vc", "guest@iosg.vc", "outside@example.com"].map((email) => ({ email })),
      [{ email: "removed@iosg.vc" }],
      [
        { email: "jocy@iosg.vc", role: "member" },
        { email: "Frank@iosf.vc", role: "member" },
        { email: "guest@iosg.vc", role: "external" },
      ],
    ];
    for (const result of rows) {
      const query = { from: () => query, innerJoin: () => query, leftJoin: () => query, where: async () => result };
      select.mockReturnValueOnce(query);
    }
    await expect(listEligibleMeetingParticipantEmails({
      meetingId: "meeting_123", teamId: "team_123", ownerEmail: "owner@iosg.vc", includeCalendar: true,
    })).resolves.toEqual(["frank@iosf.vc", "new@iosf.vc", "jocy@iosg.vc"]);
  });

  it("preserves participant sync when telemetry fails", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({ where: vi.fn().mockResolvedValue([{ domain: "example.com" }]) }),
      })
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: vi.fn().mockResolvedValue([
              { email: "member@example.com", id: "member_123", role: "member" },
              {
                email: "external@example.com",
                id: "external_123",
                role: "external",
              },
            ]),
          }),
        }),
      });
    deleteRows.mockReturnValue({ where });
    insert.mockReturnValue({ values });
    values.mockReturnValue({ onConflictDoUpdate });
    onConflictDoUpdate.mockResolvedValue(undefined);
    update.mockReturnValue({ set });
    set.mockReturnValue({ where });
    where.mockResolvedValue(undefined);
    grantMeetingAccessByEmail.mockResolvedValue({ pending: false });
    reconcileEffectiveMeetingAccess.mockResolvedValue(undefined);
    emitTelemetryLog.mockImplementationOnce(() => {
      throw new Error("telemetry unavailable");
    });

    await expect(
      syncMeetingParticipantAccess({
        attendeeEmails: ["member@example.com", "external@example.com"],
        meetingId: "meeting_123",
        ownerUserId: "owner_123",
        teamId: "team_123",
      }),
    ).resolves.toEqual({ attendeeCount: 2, internalParticipantCount: 1 });
    expect(grantMeetingAccessByEmail).toHaveBeenCalledTimes(1);
    expect(grantMeetingAccessByEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: "member@example.com" }),
    );
    expect(reconcileEffectiveMeetingAccess).toHaveBeenCalledWith(
      "meeting_123",
      "owner_123",
    );
    expect(onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ setWhere: expect.anything() }),
    );
    expect(emitTelemetryLog).toHaveBeenCalledWith({
      attributes: {
        attendee_count: 2,
        duration_ms: expect.any(Number),
        eligible_participant_count: 1,
        excluded_participant_count: 1,
        external_attendee_count: 0,
        account_recipient_count: 1,
        pending_invite_count: 0,
      },
      eventName: "meeting.participant_access.synced",
    });
    expect(JSON.stringify(emitTelemetryLog.mock.calls)).not.toContain(
      "member@example.com",
    );
  });
});
