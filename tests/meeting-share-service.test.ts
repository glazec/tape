import { afterEach, describe, expect, it, vi } from "vitest";

const { select, transaction, txn } = vi.hoisted(() => ({
  select: vi.fn(),
  transaction: vi.fn(),
  txn: vi.fn(
    (strings: TemplateStringsArray, ...params: unknown[]) => ({
      params,
      strings: [...strings],
    }),
  ),
}));

vi.mock("@/db/client", () => ({
  databaseSql: { transaction },
  db: { select },
}));

describe("meeting share service", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("creates a policy and all grants in one database transaction", async () => {
    transaction.mockImplementation(async (buildQueries) => {
      const queries = buildQueries(txn);

      return [
        [],
        [{ id: "55555555-5555-4555-8555-555555555555" }],
        [
          {
            id: "55555555-5555-4555-8555-555555555555",
            pending: false,
            shared: true,
          },
        ],
      ].slice(0, queries.length);
    });
    const { createMeetingSharePolicy } = await import(
      "@/lib/meeting-share-service"
    );

    await expect(
      createMeetingSharePolicy({
        createdByUserId: "11111111-1111-4111-8111-111111111111",
        matchKeys: ["title:weekly-sync"],
        meetingIds: [
          "22222222-2222-4222-8222-222222222222",
          "33333333-3333-4333-8333-333333333333",
        ],
        ownerUserId: "11111111-1111-4111-8111-111111111111",
        recipientEmail: "colleague@example.com",
        scope: "related",
        seedMeetingId: "22222222-2222-4222-8222-222222222222",
        teamId: "44444444-4444-4444-8444-444444444444",
      }),
    ).resolves.toMatchObject({
      id: "55555555-5555-4555-8555-555555555555",
      pending: false,
      shared: true,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txn).toHaveBeenCalledTimes(3);
    expect(txn.mock.calls[0][0].join(" ")).toContain("for no key update");
    const policyQuery = txn.mock.results[1]?.value;
    const materializationQuery = txn.mock.results[2]?.value;
    const policySql = policyQuery?.strings.join(" ") ?? "";
    const materializationSql =
      materializationQuery?.strings.join(" ") ?? "";
    expect(policySql).toContain("insert into meeting_share_policies");
    expect(policySql).not.toContain("meeting_share_policy_keys");
    expect(materializationSql).toContain(
      "from meeting_share_policies",
    );
    expect(materializationSql).toContain(
      "insert into meeting_share_policy_keys",
    );
    expect(materializationSql).toContain("::text[]");
    expect(materializationSql).toContain("::uuid[]");
    expect(materializationQuery?.params).toContainEqual([
      "title:weekly-sync",
    ]);
    expect(materializationQuery?.params).toContainEqual([
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ]);
  });

  it("falls back to the generated policy id when the database returns no row", async () => {
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
      "55555555-5555-4555-8555-555555555555",
    );
    transaction.mockImplementation(async (buildQueries) => {
      buildQueries(txn);
      return [
        [],
        [{ id: "55555555-5555-4555-8555-555555555555" }],
        [],
      ];
    });
    const { createMeetingSharePolicy } = await import(
      "@/lib/meeting-share-service"
    );

    await expect(
      createMeetingSharePolicy({
        createdByUserId: "11111111-1111-4111-8111-111111111111",
        matchKeys: [],
        meetingIds: ["22222222-2222-4222-8222-222222222222"],
        ownerUserId: "11111111-1111-4111-8111-111111111111",
        recipientEmail: "invitee@example.com",
        scope: "single",
        seedMeetingId: "22222222-2222-4222-8222-222222222222",
        teamId: "44444444-4444-4444-8444-444444444444",
      }),
    ).resolves.toEqual({
      id: "55555555-5555-4555-8555-555555555555",
      pending: true,
      shared: false,
    });
    const materializationQuery = txn.mock.results[2]?.value;
    expect(materializationQuery?.params).toContainEqual([]);
    expect(materializationQuery?.params).toContainEqual([
      "22222222-2222-4222-8222-222222222222",
    ]);
  });

  it("lists supported active share scopes and their pending state", async () => {
    const orderBy = vi.fn().mockResolvedValue([
      {
        email: "member@example.com",
        id: "11111111-1111-4111-8111-111111111111",
        scope: "single",
        userId: "22222222-2222-4222-8222-222222222222",
      },
      {
        email: "invitee@example.com",
        id: "33333333-3333-4333-8333-333333333333",
        scope: "related",
        userId: null,
      },
      {
        email: "ignored@example.com",
        id: "44444444-4444-4444-8444-444444444444",
        scope: "legacy",
        userId: null,
      },
    ]);
    select.mockReturnValue({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({ orderBy })),
        })),
      })),
    });
    const { listActiveMeetingShares } = await import(
      "@/lib/meeting-share-service"
    );

    await expect(
      listActiveMeetingShares("55555555-5555-4555-8555-555555555555"),
    ).resolves.toEqual([
      {
        email: "member@example.com",
        id: "11111111-1111-4111-8111-111111111111",
        pending: false,
        scope: "single",
      },
      {
        email: "invitee@example.com",
        id: "33333333-3333-4333-8333-333333333333",
        pending: true,
        scope: "related",
      },
    ]);
  });

  it("reports whether an active policy applies to a meeting", async () => {
    const limit = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "11111111-1111-4111-8111-111111111111",
        },
      ])
      .mockResolvedValueOnce([]);
    select.mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit })),
      })),
    });
    const { meetingSharePolicyAppliesToMeeting } = await import(
      "@/lib/meeting-share-service"
    );

    await expect(
      meetingSharePolicyAppliesToMeeting(
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ),
    ).resolves.toBe(true);
    await expect(
      meetingSharePolicyAppliesToMeeting(
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
      ),
    ).resolves.toBe(false);
  });

  it("locks a policy before revoking it and its sources in one transaction", async () => {
    transaction.mockImplementation(async build => build(txn));
    const { revokeMeetingSharePolicy } = await import(
      "@/lib/meeting-share-service"
    );

    await revokeMeetingSharePolicy(
      "11111111-1111-4111-8111-111111111111",
    );

    expect(transaction).toHaveBeenCalledOnce();
    expect(txn.mock.calls[0][0].join(" ")).toContain("for update");
    expect(txn.mock.calls[1][0].join(" ")).toContain("update meeting_access_sources");
  });

  it("excludes and revokes one recipient from one meeting", async () => {
    transaction.mockImplementation(async build => build(txn));
    const { revokeMeetingRecipientAccess } = await import(
      "@/lib/meeting-share-service"
    );

    await revokeMeetingRecipientAccess({
      createdByUserId: "11111111-1111-4111-8111-111111111111",
      meetingId: "22222222-2222-4222-8222-222222222222",
      recipientEmail: "colleague@example.com",
    });

    expect(transaction).toHaveBeenCalledOnce();
    expect(txn.mock.calls[0][0].join(" ")).toContain("for no key update");
    const query = txn.mock.calls[1][0].join(" ");
    expect(query).toContain("insert into meeting_access_exclusions");
    expect(query).toContain("update meeting_access_sources");
    expect(query).toContain("source.meeting_id = exclusion.meeting_id");
    expect(query).toContain("source.recipient_email = exclusion.recipient_email");
  });

  it("locks the owned row, revokes seed grants and deletes in the same transaction", async () => {
    transaction.mockImplementation(async build => {
      build(txn);
      return [[], [], [], [{ id: "meeting" }]];
    });
    const { deleteOwnedMeetingWithShares } = await import("@/lib/meeting-share-service");
    expect(await deleteOwnedMeetingWithShares({ teamId: "team", userId: "owner" }, "meeting")).toBe(true);
    expect(transaction).toHaveBeenCalledOnce();
    const queries = txn.mock.calls.map(([parts]) => parts.join(" "));
    expect(queries[0]).toContain("owner_user_id =");
    expect(queries[0]).toContain("for update");
    expect(queries[1]).toContain("order by id for update");
    expect(queries[2]).toContain("update meeting_share_policies");
    expect(queries[3]).toContain("delete from meetings");
  });
});

// Exercises the actual service statements under PostgreSQL RLS, not an admin connection.
describe.skipIf(!process.env.TAPE_SHARING_TEST_DATABASE)("email sharing under real tenant RLS", () => {
  it.each([
    ["owner", "molly@organization.test", false, "new"],
    ["owner", "guest@outside.test", false, "new"],
    ["reader", "registered@organization.test", true, "new"],
    ["reader", "guest@outside.test", false, "new"],
    ["reader", "registered@organization.test", true, "already_shared"],
    ["reader", "guest@outside.test", false, "excluded"],
    ["owner", "guest@outside.test", false, "excluded"],
  ] as const)("shares as %s with %s (registered: %s, prior state: %s)", async (actor, email, registered, priorState) => {
    const { execFileSync } = await import("node:child_process");
    const database = process.env.TAPE_SHARING_TEST_DATABASE!;
    const url = new URL(database);
    if (url.hostname !== "127.0.0.1" || !["/tape_activation_test", "/meeting_note"].includes(url.pathname)) {
      throw new Error("Use the isolated local tape_activation_test database");
    }
    const literal = (value: unknown): string => Array.isArray(value)
      ? `ARRAY[${value.map(literal).join(",")}]`
      : `'${String(value).replaceAll("'", "''")}'`;
    const statements: string[] = [];
    transaction.mockImplementation(async (build) => {
      build((parts: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(parts.reduce((query, part, index) => query + part + (index < values.length ? literal(values[index]) : ""), ""));
      });
      return [];
    });
    const { createMeetingSharePolicy } = await import("@/lib/meeting-share-service");
    const actorId = actor === "owner"
      ? "20000000-0000-4000-8000-000000000001"
      : "20000000-0000-4000-8000-000000000002";
    await createMeetingSharePolicy({
      createdByUserId: actorId,
      ownerUserId: "20000000-0000-4000-8000-000000000001",
      teamId: "10000000-0000-4000-8000-000000000001",
      seedMeetingId: "30000000-0000-4000-8000-000000000001",
      meetingIds: ["30000000-0000-4000-8000-000000000001"],
      matchKeys: [], recipientEmail: email, scope: "single",
    });
    const output = execFileSync("psql", [database, "-X", "-At", "-v", "ON_ERROR_STOP=1"], {
      encoding: "utf8",
      input: `begin;
        insert into teams (id, name) values ('10000000-0000-4000-8000-000000000001', 'Share test');
        insert into users (id, auth_user_id, email) values ('20000000-0000-4000-8000-000000000001', 'share-owner', 'owner@organization.test');
        insert into users (id, auth_user_id, email) values
          ('20000000-0000-4000-8000-000000000002', 'share-reader', 'reader@organization.test'),
          ('20000000-0000-4000-8000-000000000003', 'share-recipient', 'registered@organization.test');
        insert into team_memberships (team_id, user_id, role) values
          ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'member'),
          ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', 'member'),
          ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003', 'member');
        insert into meetings (id, team_id, owner_user_id, title, platform) values ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'Test', 'zoom');
        insert into meeting_access (meeting_id, user_id, role) values
          ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', 'shared');
        ${priorState === "already_shared" ? `
          insert into meeting_share_policies
            (id, team_id, owner_user_id, seed_meeting_id, recipient_email, scope, role, created_by_user_id)
          values (
            '40000000-0000-4000-8000-000000000001',
            '10000000-0000-4000-8000-000000000001',
            '20000000-0000-4000-8000-000000000001',
            '30000000-0000-4000-8000-000000000001',
            ${literal(email)}, 'single', 'shared', '20000000-0000-4000-8000-000000000001');
          insert into meeting_access_sources (meeting_id, recipient_email, source, source_id, role, created_by_user_id)
          values ('30000000-0000-4000-8000-000000000001', ${literal(email)}, 'share_policy',
            '40000000-0000-4000-8000-000000000001', 'shared', '20000000-0000-4000-8000-000000000001');
          insert into meeting_access (meeting_id, user_id, role, source, source_id)
          values ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003',
            'shared', 'effective', 'materialized');
        ` : ""}
        ${priorState === "excluded" ? `
          insert into meeting_access_exclusions (meeting_id, recipient_email, created_by_user_id)
          values ('30000000-0000-4000-8000-000000000001', ${literal(email)}, '20000000-0000-4000-8000-000000000001');
        ` : ""}
        set local role tape_authenticated;
        select set_config('request.jwt.claims', '{"sub":"share-${actor}","email":"${actor}@organization.test"}', true);
        ${statements.join(";\n")};
        ${statements.join(";\n")};
        select 'visible_grants=' || count(*) from meeting_access where user_id = '20000000-0000-4000-8000-000000000003';
        select 'visible_invites=' || count(*) from meeting_share_invites where email = ${literal(email)};
        reset role;
        select 'grant_count=' || count(*) from meeting_access
          join users on users.id = meeting_access.user_id
          where users.email = ${literal(email)} and revoked_at is null;
        select 'invite_count=' || count(*) from meeting_share_invites where email = ${literal(email)} and revoked_at is null;
        rollback;`,
    });
    const canShare = actor === "owner" || priorState !== "excluded";
    expect(output).toContain(`grant_count=${Number(canShare && registered)}`);
    expect(output).toContain(`invite_count=${Number(canShare && !registered)}`);
    if (actor === "reader") {
      expect(output).toContain("visible_grants=0");
      expect(output).toContain("visible_invites=0");
    }
  });
});
