import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { txn, transaction } = vi.hoisted(() => ({
  txn: vi.fn((parts: TemplateStringsArray): unknown => parts.join("?")),
  transaction: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  databaseSql: { transaction },
}));

describe("meeting access grants", () => {
  beforeEach(() => {
    transaction.mockImplementation(async build => build(txn));
  });
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("materializes a sourced grant for an existing user atomically", async () => {
    txn.mockReturnValueOnce("").mockReturnValueOnce([
      {
        email: "alice@example.com",
        id: "user_123",
        name: "Alice",
        pending: false,
      },
    ]);
    const { grantMeetingAccessByEmail } = await import(
      "@/lib/meeting-access-grants"
    );

    await expect(
      grantMeetingAccessByEmail({
        createdByUserId: "owner_123",
        email: "Alice@Example.com",
        meetingId: "meeting_123",
        role: "attendee",
        source: "participant",
        sourceId: "calendar",
      }),
    ).resolves.toMatchObject({ pending: false });
    expect(transaction).toHaveBeenCalledOnce();
    expect(txn.mock.calls[0][0].join(" ")).toContain("for no key update");
    const query = txn.mock.calls[1][0].join(" ");
    expect(query).toContain("meeting_access_exclusions");
    expect(query).toContain("is distinct from");
  });

  it("stores an email grant until the recipient signs in", async () => {
    txn.mockReturnValueOnce("").mockReturnValueOnce([
      {
        email: "newhire@example.com",
        id: null,
        name: null,
        pending: true,
      },
    ]);
    const { grantMeetingAccessByEmail } = await import(
      "@/lib/meeting-access-grants"
    );

    await expect(
      grantMeetingAccessByEmail({
        createdByUserId: "owner_123",
        email: "newhire@example.com",
        meetingId: "meeting_123",
        role: "attendee",
        source: "participant",
        sourceId: "calendar",
      }),
    ).resolves.toEqual({ email: "newhire@example.com", pending: true });
  });

  it("returns stable fallback user fields when the database omits its row", async () => {
    txn.mockReturnValueOnce("").mockReturnValueOnce([]);
    const { grantMeetingAccessByEmail } = await import(
      "@/lib/meeting-access-grants"
    );

    await expect(
      grantMeetingAccessByEmail({
        createdByUserId: "owner_123",
        email: "Alice@Example.com",
        meetingId: "meeting_123",
        role: "shared",
        source: "manual",
        sourceId: "manual-share",
      }),
    ).resolves.toEqual({
      pending: false,
      user: {
        email: "alice@example.com",
        id: "owner_123",
        name: null,
      },
    });
  });

  it("reconciles effective access and pending invites in one transaction", async () => {
    const { reconcileEffectiveMeetingAccess } = await import(
      "@/lib/meeting-access-grants"
    );

    await reconcileEffectiveMeetingAccess("meeting_123", "owner_123");

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txn).toHaveBeenCalledTimes(6);
    const queries = txn.mock.results.map(({ value }) => value).join("\n");
    expect(queries).toContain("insert into meeting_access");
    expect(queries).toContain("insert into meeting_share_invites");
    expect(queries).toContain("update meeting_access as access");
    expect(queries).toContain("update meeting_share_invites as invite");
    expect(queries).toContain("is distinct from");
    expect(queries).toContain("access.revoked_at is null");
    expect(queries).toContain("invite.revoked_at is null");
  });
});
