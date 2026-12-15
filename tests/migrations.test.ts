import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";

import { getTableColumns, getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import * as schema from "@/db/schema";

describe("database migrations", () => {
  it("registers every migration in chronological order", () => {
    const journal = JSON.parse(
      readFileSync("db/migrations/meta/_journal.json", "utf8"),
    ) as {
      entries: Array<{ tag: string; when: number }>;
    };
    const migrationTags = readdirSync("db/migrations")
      .filter((file) => file.endsWith(".sql"))
      .map((file) => file.slice(0, -4))
      .sort();

    expect(journal.entries.map((entry) => entry.tag)).toEqual(migrationTags);

    for (let index = 1; index < journal.entries.length; index += 1) {
      expect(journal.entries[index].when).toBeGreaterThan(
        journal.entries[index - 1].when,
      );
    }
  });

  it("backfills only unambiguous legacy Google calendar accounts", () => {
    const sql = readFileSync(
      "db/migrations/0062_backfill_legacy_calendar_accounts.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('"connection"."account_email" IS NULL');
    expect(sql).toContain('lower(trim("owner"."email"))');
    expect(sql).toContain('"legacy"."legacy_connection_count" = 1');
    expect(sql).toContain("AND NOT EXISTS");
    expect(sql).toContain(
      'lower("existing"."account_email") = "legacy"."account_email"',
    );
    expect(sql).toContain('SET "account_email" = "legacy"."account_email"');
  });

  it("keeps every schema table and column in the latest migration snapshot", () => {
    const journal = JSON.parse(
      readFileSync("db/migrations/meta/_journal.json", "utf8"),
    ) as {
      entries: Array<{ tag: string }>;
    };
    const latestMigration = journal.entries.at(-1)?.tag;

    expect(latestMigration).toBeDefined();

    const snapshot = JSON.parse(
      readFileSync(
        `db/migrations/meta/${latestMigration?.split("_")[0]}_snapshot.json`,
        "utf8",
      ),
    ) as {
      tables: Record<
        string,
        { name: string; columns: Record<string, unknown> }
      >;
    };
    const schemaTables = Object.values(schema).flatMap((value) => {
      try {
        const table = value as Parameters<typeof getTableName>[0];

        return [
          [
            getTableName(table),
            Object.values(getTableColumns(table))
              .map((column) => column.name)
              .sort(),
          ],
        ] as Array<[string, string[]]>;
      } catch {
        return [];
      }
    });
    const snapshotTables = Object.values(snapshot.tables).map(
      (table) => [table.name, Object.keys(table.columns).sort()] as const,
    );

    expect(Object.fromEntries(schemaTables)).toEqual(
      Object.fromEntries(snapshotTables),
    );
  });

  it("backfills existing calendar-backed renamed meetings as manual titles", () => {
    const sql = readFileSync(
      "db/migrations/0020_meeting_title_source.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      'ALTER TABLE "meetings" ADD COLUMN "title_source" text DEFAULT \'calendar\' NOT NULL',
    );
    expect(sql).toContain('UPDATE "meetings"');
    expect(sql).toContain('SET "title_source" = \'manual\'');
    expect(sql).toContain('FROM "calendar_events"');
    expect(sql).toContain(
      '"meetings"."calendar_event_id" = "calendar_events"."id"',
    );
    expect(sql).toContain(
      '"meetings"."title" IS DISTINCT FROM "calendar_events"."title"',
    );
  });

  it("restores one administrator to every internal team left adminless", () => {
    const sql = readFileSync(
      "db/migrations/0021_restore_team_admin_roles.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain("FROM \"allowed_domains\"");
    expect(sql).toContain(
      "elevated_membership.\"role\" IN ('admin', 'owner')",
    );
    expect(sql).toContain("ORDER BY membership.\"team_id\"");
    expect(sql).toContain("SET \"role\" = 'admin'");
  });

  it("preserves the deployed participant migration and repairs it additively", () => {
    const participantMigration = readFileSync(
      "db/migrations/0024_participant_related_permissions.sql",
    );
    const participantSql = readFileSync(
      "db/migrations/0024_participant_related_permissions.sql",
      "utf8",
    ).replace(/\s+/g, " ");
    const lifecycleSql = readFileSync(
      "db/migrations/0025_sharing_policy_lifecycle.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(createHash("sha256").update(participantMigration).digest("hex")).toBe(
      "9410383c5e992cbf6cb0021543b216e63146cf7a9138418b78d313b3a2a47336",
    );
    expect(participantSql).toContain(
      'ADD COLUMN "source" text DEFAULT \'manual\' NOT NULL',
    );
    expect(participantSql).toContain('SET "is_internal" = true');
    expect(participantSql).toContain("'attendee'::\"access_role\"");
    expect(participantSql).toContain("'participant'");
    expect(participantSql).toContain(
      'app_user."id" <> meeting."owner_user_id"',
    );
    expect(participantSql).toContain(
      'DROP INDEX IF EXISTS "meeting_access_meeting_user_unique"',
    );
    expect(lifecycleSql).toContain('CREATE TABLE "meeting_access_sources"');
    expect(lifecycleSql).toContain('CREATE TABLE "meeting_share_policies"');
    expect(lifecycleSql).toContain(
      'CREATE TABLE "meeting_share_policy_keys"',
    );
    expect(lifecycleSql).toContain(
      'CREATE UNIQUE INDEX "meeting_access_meeting_user_unique"',
    );
    expect(lifecycleSql).toContain(
      'CREATE UNIQUE INDEX "meeting_share_invites_meeting_email_unique"',
    );
    expect(lifecycleSql.indexOf('DELETE FROM "meeting_access"')).toBeLessThan(
      lifecycleSql.indexOf(
        'CREATE UNIQUE INDEX "meeting_access_meeting_user_unique"',
      ),
    );
  });

  it("keeps the sharing lifecycle snapshots in lineage", () => {
    const participantSnapshot = JSON.parse(
      readFileSync("db/migrations/meta/0024_snapshot.json", "utf8"),
    ) as { id: string };
    const snapshot = JSON.parse(
      readFileSync("db/migrations/meta/0025_snapshot.json", "utf8"),
    ) as {
      prevId: string;
      tables: Record<string, { columns: Record<string, unknown> }>;
    };

    expect(snapshot.prevId).toBe(participantSnapshot.id);
    expect(snapshot.tables).toHaveProperty("public.meeting_access_sources");
    expect(snapshot.tables).toHaveProperty("public.meeting_share_policies");
    expect(snapshot.tables).toHaveProperty(
      "public.meeting_share_policy_keys",
    );
  });

  it("deduplicates active share policies before enforcing one identity", () => {
    const sql = readFileSync(
      "db/migrations/0026_share_policy_integrity.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('INSERT INTO "meeting_share_policy_keys"');
    expect(sql).toContain('INSERT INTO "meeting_access_sources"');
    expect(sql).toContain('UPDATE "meeting_access_sources"');
    expect(sql).toContain('UPDATE "meeting_share_policies"');
    expect(sql).toContain('SET "revoked_at" = now()');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "meeting_share_policies_active_identity_unique"',
    );
    expect(sql.indexOf('SET "revoked_at" = now()')).toBeLessThan(
      sql.indexOf(
        'CREATE UNIQUE INDEX "meeting_share_policies_active_identity_unique"',
      ),
    );
  });

  it("adds durable per meeting access exclusions", () => {
    const sql = readFileSync(
      "db/migrations/0028_meeting_access_exclusions.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('CREATE TABLE "meeting_access_exclusions"');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "meeting_access_exclusions_meeting_email_unique"',
    );
    expect(sql).toContain("organization_migration");
    expect(sql).toContain('meeting."organization_access_enabled" = true');
    expect(sql).toContain("membership.\"role\" <> 'external'");
  });

  it("moves the legacy IOSG audience into editable team configuration", () => {
    const sql = readFileSync(
      "db/migrations/0029_team_configuration.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('ADD COLUMN "share_audience_name" text');
    expect(sql).toContain('ADD COLUMN "share_audience_emails" jsonb');
    expect(sql).toContain('"allowed_domains"."domain" = \'iosg.vc\'');
    expect(sql).toContain("THEN 'IOSG'");
    expect(sql).toContain("SET DEFAULT 'Tape Notetaker'");
    expect(sql).toContain('ON CONFLICT ("team_id") DO NOTHING');
  });

  it("adds constrained team and meeting translation languages", () => {
    const sql = readFileSync(
      "db/migrations/0030_translation_language.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      'ALTER TABLE "teams" ADD COLUMN "translation_language" text DEFAULT \'zh-CN\' NOT NULL',
    );
    expect(sql).toContain(
      'ALTER TABLE "meetings" ADD COLUMN "translation_language" text DEFAULT \'zh-CN\' NOT NULL',
    );
    expect(sql).toContain("teams_translation_language_check");
    expect(sql).toContain("meetings_translation_language_check");
    expect(sql).toContain("in ('zh-CN', 'en')");
  });

  it("adds an idempotent provider cost ledger with historical estimates", () => {
    const sql = readFileSync(
      "db/migrations/0033_robust_ego.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('CREATE TABLE "provider_usage_events"');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "provider_usage_events_idempotency_unique"',
    );
    expect(sql).toContain(
      'ADD COLUMN "billing_keyterms_used" boolean DEFAULT false NOT NULL',
    );
    expect(sql).toContain('\'recall:recording:\' || "recordings"."id"');
    expect(sql).toContain(
      '\'elevenlabs:transcription:\' || "elevenlabs_usage"."id"',
    );
    expect(
      sql.match(/ON CONFLICT \("idempotency_key"\) DO NOTHING/g),
    ).toHaveLength(2);
  });

  it("adds workspace credits and fills missing historical Recall usage", () => {
    const sql = readFileSync(
      "db/migrations/0034_kind_randall.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain('ADD COLUMN "credit_limit_usd_micros" bigint');
    expect(sql).toContain("teams_credit_limit_nonnegative");
    expect(sql).toContain('"credit_limit_usd_micros" = 5000000');
    expect(sql).toContain('"allowed_domains"."domain" = \'iosg.vc\'');
    expect(sql).toContain('"credit_limit_usd_micros" = NULL');
    expect(sql).toContain('"team_memberships"."role" = \'external\'');
    expect(sql).toContain('SET "role" = \'owner\'');
    expect(sql).toContain('FROM "allowed_domains"');
    expect(sql).toContain(
      '\'recall:legacy-meeting:\' || "legacy_recall_usage"."meeting_id"',
    );
    expect(sql).toContain("'historicalEstimate', true");
    expect(sql).toContain('ON CONFLICT ("idempotency_key") DO NOTHING');
  });

  it("adds versioned durable location reminder scheduling", () => {
    const sql = readFileSync(
      "db/migrations/0035_versioned_location_reminders.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      'ADD COLUMN "delivery_idempotency_key" uuid DEFAULT gen_random_uuid() NOT NULL',
    );
    expect(sql).toContain(
      'ADD COLUMN "schedule_version" integer DEFAULT 1 NOT NULL',
    );
    expect(sql).toContain(
      'ADD COLUMN "dispatched_version" integer DEFAULT 0 NOT NULL',
    );
    expect(sql).toContain(
      `SET "status" = 'pending', "updated_at" = now() WHERE "status" = 'sending' AND "sent_at" IS NULL`,
    );
    expect(sql).toContain(
      'CREATE INDEX "meeting_reminders_undispatched_index"',
    );
  });

  it("enforces caller scoped row level security for tenant data", () => {
    const sql = readFileSync(
      "db/migrations/0037_tenant_rls.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain("create role tape_authenticated");
    expect(sql).toContain("create role tape_mcp");
    expect(sql).toContain("nobypassrls");
    expect(sql).toContain(
      "current_setting('request.jwt.claims', true)",
    );
    expect(sql).toContain(
      "create or replace function app_private.can_read_meeting",
    );
    expect(sql).toContain(
      "create or replace function app_private.can_write_meeting",
    );
    expect(sql).toContain(
      "alter table public.meetings force row level security",
    );
    expect(sql).toContain(
      "alter table public.users force row level security",
    );
    expect(sql).toContain(
      "revoke all on table public.vendor_webhook_events from tape_authenticated",
    );
    expect(sql).toContain("and role = 'owner'");
    expect(sql).toContain("role = 'member'");
    expect(sql).toContain("and invite.role = meeting_access.role");
    expect(sql).toContain(
      "create trigger meeting_share_invites_protect_recipient_update",
    );

    for (const table of [
      "meeting_attendees",
      "share_links",
      "meeting_access_sources",
      "meeting_access_exclusions",
      "recordings",
      "media_assets",
      "local_recording_attempts",
      "local_recordings",
      "transcript_jobs",
      "transcript_segments",
      "meeting_entities",
      "meeting_participant_timeline",
      "meeting_reminders",
    ]) {
      expect(sql).toContain(`'${table}'`);
    }

    const authSql = readFileSync("db/migrations/0063_web_auth_sessions.sql", "utf8");
    const privateAuthTables = ["web_auth_users", "web_auth_accounts", "web_auth_sessions", "web_auth_verifications"];
    for (const table of privateAuthTables) {
      expect(authSql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      expect(authSql).not.toMatch(new RegExp(`CREATE POLICY.*${table}`, "i"));
    }
    const intentionallyGlobalTables = new Set([
      ...privateAuthTables,
      "request_rate_limits",
      "vendor_webhook_events",
    ]);
    const tenantTables = Object.values(schema).flatMap((value) => {
      try {
        const table = getTableName(
          value as Parameters<typeof getTableName>[0],
        );

        return typeof table !== "string" ||
          intentionallyGlobalTables.has(table)
          ? []
          : [table];
      } catch {
        return [];
      }
    });

    for (const table of tenantTables) {
      const policySql = ["meeting_relation_links", "meeting_relation_exclusions", "meeting_series_bridges"].includes(table)
        ? readFileSync("db/migrations/0080_meeting_relations.sql", "utf8")
        : table === "person_timeline_evidence"
        ? readFileSync("db/migrations/0079_person_timeline_evidence.sql", "utf8")
        : table === "person_notes"
        ? readFileSync("db/migrations/0078_person_notes.sql", "utf8")
        : ["workspace_people", "person_emails", "meeting_speakers", "meeting_speaker_changes"].includes(table) ? readFileSync("db/migrations/0070_speaker_person_identity.sql", "utf8") : ["person_names", "person_profiles", "person_merges", "followup_todo_states"].includes(table) ? readFileSync("db/migrations/0071_person_pages.sql", "utf8") : table === "intel_searches" ? readFileSync("db/migrations/0066_intel_search.sql", "utf8") : table === "meeting_parts" ? readFileSync("db/migrations/0060_meeting_continuity.sql", "utf8") : table === "meeting_notes"
          ? readFileSync("db/migrations/0051_meeting_notes.sql", "utf8")
          : sql;
      expect(
        policySql.includes(`public.${table}`) ||
          policySql.includes(`ON ${table} FOR SELECT`) ||
          policySql.includes(`'${table}'`) ||
          policySql.includes(`CREATE POLICY personal_notes ON "${table}"`),
        `${table} must have an RLS policy`,
      ).toBe(true);
    }
  });

  it("materializes readable meetings once for child table policies", () => {
    const sql = readFileSync(
      "db/migrations/0043_dashboard_rls_read_performance.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.readable_meeting_ids()",
    );
    expect(sql).toContain("with current_identity as materialized");
    expect(sql).toContain(
      "meeting.owner_user_id = current_identity.user_id",
    );
    expect(sql).toContain("membership.role in ('admin', 'owner')");
    expect(sql).toContain("access_grant.revoked_at is null");
    expect(sql).toContain(
      "revoke all on function app_private.readable_meeting_ids() from public",
    );
    expect(sql).toContain(
      "to tape_authenticated, tape_mcp using (meeting_id in (select readable.meeting_id from app_private.readable_meeting_ids() as readable))",
    );

    for (const table of [
      "meeting_attendees",
      "meeting_access_sources",
      "meeting_access_exclusions",
      "recordings",
      "media_assets",
      "local_recording_attempts",
      "local_recordings",
      "transcript_jobs",
      "transcript_segments",
      "meeting_entities",
      "meeting_participant_timeline",
      "meeting_reminders",
    ]) {
      expect(sql).toContain(`'${table}'`);
    }
  });

  it("allows readable meetings to be reshared while keeping deletion owner only", () => {
    const sql = readFileSync(
      "db/migrations/0045_meeting_resharing_permissions.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.can_share_meeting",
    );
    expect(sql).toContain(
      "select app_private.can_read_meeting(target_meeting_id)",
    );
    expect(sql).toContain(
      "create policy meeting_share_policies_insert",
    );
    expect(sql).toContain(
      "meeting_share_policies.scope = 'single' or app_private.can_write_meeting(meeting.id)",
    );
    expect(sql).toContain(
      "create policy meeting_access_sources_insert",
    );
    expect(sql).toContain(
      "create policy meeting_share_invites_insert",
    );
    expect(sql).toContain(
      "create trigger meeting_access_protect_reshare_update",
    );
    expect(sql).toContain("and new.revoked_at is null");
    expect(
      sql.match(
        /if nullif\(current_setting\('request\.jwt\.claims', true\), ''\) is null then return new; end if;/g,
      ),
    ).toHaveLength(2);
    expect(sql).toContain(
      "using (owner_user_id = app_private.current_user_id())",
    );
  });

  it("checks share policy writes through security definer functions", () => {
    const sql = readFileSync(
      "db/migrations/0046_fix_share_policy_rls_checks.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.can_insert_share_policy",
    );
    expect(sql).toContain(
      "create or replace function app_private.can_update_share_policy",
    );
    expect(sql).toContain("security definer");
    expect(sql).toContain(
      "app_private.can_insert_share_policy( team_id, owner_user_id, seed_meeting_id, created_by_user_id, scope, role )",
    );
    expect(sql).toContain(
      "app_private.can_update_share_policy( team_id, owner_user_id, seed_meeting_id, created_by_user_id, scope, role )",
    );
  });

  it("allows inserted share policies to pass the returning read policy", () => {
    const sql = readFileSync(
      "db/migrations/0047_fix_share_policy_returning.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.can_read_share_policy_values",
    );
    expect(sql).toContain("security definer");
    expect(sql).not.toContain(
      "from public.meeting_share_policies as policy",
    );
    expect(sql).toContain(
      "app_private.can_read_share_policy_values( id, team_id, seed_meeting_id )",
    );
  });

  it("scopes dashboard transcript stats to readable meetings", () => {
    const sql = readFileSync(
      "db/migrations/0044_dashboard_transcript_stats.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.meeting_library_transcript_stats( target_meeting_ids uuid[] )",
    );
    expect(sql).toContain("security definer");
    expect(sql).toContain(
      "inner join app_private.readable_meeting_ids() as readable using (meeting_id)",
    );
    expect(sql).toContain("job.status = 'completed'");
    expect(sql).toContain("job.mode = 'replace'");
    expect(sql).toContain("job.mode = 'append'");
    expect(sql).toContain(
      "revoke all on function app_private.meeting_library_transcript_stats(uuid[]) from public",
    );
    expect(sql).toContain(
      "grant execute on function app_private.meeting_library_transcript_stats(uuid[]) to tape_authenticated, tape_mcp",
    );
  });

  it("scopes meeting library search matches to readable meetings", () => {
    const sql = readFileSync(
      "db/migrations/0072_meeting_library_search.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.meeting_library_search_matches( search_pattern text, search_participants boolean, search_transcript boolean )",
    );
    expect(sql).toContain("security definer");
    expect(sql).toContain("set search_path = pg_catalog, public");
    expect(sql).toContain(
      "from app_private.readable_meeting_ids() as readable",
    );
    // Every child table joins the readable meetings.
    expect(sql.match(/inner join readable using \(meeting_id\)/g)).toHaveLength(
      5,
    );
    // Keep SQL search consistent with completedCurrentGenerationJobIdsSubquery.
    expect(sql).toContain("job.mode = 'replace'");
    expect(sql).toContain("job.status = 'completed'");
    expect(sql).toContain("job.generation_id = replacement.generation_id");
    expect(sql).toContain("job.id > replacement.id");
    expect(sql).toContain("segment.translated_text ilike search_pattern");
    expect(sql).toContain("segment.speaker ilike search_pattern");
    // Speaker names use the same precedence as app_private.speaker_name().
    expect(sql).toContain(
      "coalesce( person.preferred_name, speaker.display_name, speaker.source_label ) ilike search_pattern",
    );
    expect(sql).toContain(
      "revoke all on function app_private.meeting_library_search_matches(text, boolean, boolean) from public",
    );
    expect(sql).toContain(
      "grant execute on function app_private.meeting_library_search_matches(text, boolean, boolean) to tape_authenticated, tape_mcp",
    );
  });

  it("scopes dashboard segment stats to readable meetings", () => {
    const sql = readFileSync(
      "db/migrations/0073_dashboard_segment_stats.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.dashboard_meeting_segment_stats( target_team_id uuid, target_owner_user_id uuid, window_start timestamptz, window_end timestamptz, user_aliases text[] )",
    );
    expect(sql).toContain("security definer");
    expect(sql).toContain("set search_path = pg_catalog, public");
    // Same meeting filters as the previous dashboard query, plus the read
    // check its row-level policies applied.
    expect(sql).toContain("meeting.team_id = target_team_id");
    expect(sql).toContain("meeting.owner_user_id = target_owner_user_id");
    expect(sql).toContain("meeting.status <> 'cancelled'");
    expect(sql).toContain(
      "coalesce(meeting.started_at, meeting.created_at) >= window_start",
    );
    expect(sql).toContain(
      "coalesce(meeting.started_at, meeting.created_at) <= window_end",
    );
    expect(sql).toContain(
      "where app_private.can_read_meeting(window_meetings.meeting_id)",
    );
    expect(sql.match(/inner join readable using \(meeting_id\)/g)).toHaveLength(
      2,
    );
    // Keep segment counts consistent with completedCurrentGenerationJobIdsSubquery.
    expect(sql).toContain("job.mode = 'replace'");
    expect(sql).toContain("job.status = 'completed'");
    expect(sql).toContain("job.generation_id = replacement.generation_id");
    expect(sql).toContain("job.id > replacement.id");
    // Speaker names use the same precedence and access rule as
    // app_private.speaker_name(), resolved once per speaker.
    expect(sql).not.toMatch(/app_private\.speaker_name\(\s*[a-z]/);
    expect(sql).toContain(
      "coalesce( person.preferred_name, speaker.display_name, speaker.source_label ) as name",
    );
    expect(sql).toContain("or app_private.can_read_meeting(speaker.meeting_id)");
    expect(sql).toContain(
      "lower(regexp_replace(btrim(coalesce( speaker_names.name, segments.speaker, '' )), '[[:space:]]+', ' ', 'g')) = any(user_aliases) as is_user",
    );
    expect(sql).toContain(
      "revoke all on function app_private.dashboard_meeting_segment_stats(uuid, uuid, timestamptz, timestamptz, text[]) from public",
    );
    expect(sql).toContain(
      "grant execute on function app_private.dashboard_meeting_segment_stats(uuid, uuid, timestamptz, timestamptz, text[]) to tape_authenticated, tape_mcp",
    );
  });

  it("keeps operational rate limits private from tenant roles", () => {
    const sql = readFileSync(
      "db/migrations/0039_restrict_rate_limit_table.sql",
      "utf8",
    ).toLowerCase();

    expect(sql).toContain(
      'revoke all on table "request_rate_limits" from "tape_authenticated"',
    );
  });

  it("maps verified MCP email identity after subject lookup", () => {
    const sql = readFileSync(
      "db/migrations/0040_mcp_verified_email_identity.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql.indexOf("app_user.auth_user_id")).toBeLessThan(
      sql.indexOf("lower(app_user.email)"),
    );
    expect(sql).toContain("app_private.claim_email()");
  });

  it("records MCP onboarding usage through one bounded function", () => {
    const sql = readFileSync(
      "db/migrations/0041_mcp_onboarding_usage.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      "create or replace function app_private.record_mcp_onboarding_use",
    );
    expect(sql).toContain("security definer");
    expect(sql).toContain("app_private.current_user_id()");
    expect(sql).toContain("app_private.can_discover_team(target_team_id)");
    expect(sql).toContain("'onboarding_mcp_used'");
    expect(sql).toContain(
      "revoke all on function app_private.record_mcp_onboarding_use(uuid) from public",
    );
    expect(sql).toContain(
      "grant execute on function app_private.record_mcp_onboarding_use(uuid) to tape_mcp",
    );
  });

  it("materializes readable meetings once for speaker RLS policies", () => {
    const sql = readFileSync(
      "db/migrations/0077_mcp_read_performance.sql",
      "utf8",
    ).replace(/\s+/g, " ");

    for (const [policy, table] of [
      ["speaker_read", "meeting_speakers"],
      ["speaker_changes_read", "meeting_speaker_changes"],
    ]) {
      expect(sql).toContain(`drop policy if exists ${policy} on public.${table};`);
      expect(sql).toContain(
        `create policy ${policy} on public.${table} for select to tape_authenticated, tape_mcp using (meeting_id in (select readable.meeting_id from app_private.readable_meeting_ids() as readable));`,
      );
    }
  });
});
