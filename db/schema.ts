import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { NoteBlock } from "@/lib/meeting-note-document";

import { DEFAULT_MEETING_BOT_NAME } from "@/lib/meeting-bot-constants";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

// Web authentication is owned by Tape. IDs imported from Neon stay unchanged.
export const webAuthUsers = pgTable("web_auth_users", {
  banned: boolean("banned").notNull().default(false),
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  ...timestamps,
});

export const webAuthSessions = pgTable("web_auth_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  token: text("token").notNull().unique(),
  userId: uuid("user_id").notNull().references(() => webAuthUsers.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  ...timestamps,
}, (table) => [index("web_auth_sessions_user_idx").on(table.userId)]);

export const webAuthAccounts = pgTable("web_auth_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: uuid("user_id").notNull().references(() => webAuthUsers.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  ...timestamps,
}, (table) => [
  index("web_auth_accounts_user_idx").on(table.userId),
  uniqueIndex("web_auth_accounts_provider_idx").on(table.providerId, table.accountId),
]);

export const webAuthVerifications = pgTable("web_auth_verifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  ...timestamps,
}, (table) => [index("web_auth_verifications_identifier_idx").on(table.identifier)]);

export const meetingPlatform = pgEnum("meeting_platform", [
  "google_meet",
  "in_person",
  "microsoft_teams",
  "zoom",
  "upload",
]);
export const meetingStatus = pgEnum("meeting_status", [
  "scheduled",
  "recording",
  "processing",
  "ready",
  "failed",
  "missed",
  "cancelled",
]);
export const accessRole = pgEnum("access_role", [
  "owner",
  "admin",
  "attendee",
  "shared",
]);
export const assetSource = pgEnum("asset_source", [
  "upload",
  "recall",
  "elevenlabs",
  "local_recorder",
]);
export const assetType = pgEnum("asset_type", [
  "audio",
  "computer_audio",
  "microphone_audio",
  "screenshot",
  "synthesized_audio",
  "video_frame",
  "transcript_source",
  "recall_archive",
]);
export const jobStatus = pgEnum("job_status", [
  "queued",
  "running",
  "completed",
  "failed",
]);

export const transcriptMode = pgEnum("transcript_mode", ["replace", "append"]);

export const teams = pgTable(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    preferredBotDomain: text("preferred_bot_domain"),
    creditLimitUsdMicros: bigint("credit_limit_usd_micros", {
      mode: "number",
    }),
    translationLanguage: text("translation_language")
      .$type<"zh-CN" | "en">()
      .notNull()
      .default("zh-CN"),
    shareAudienceName: text("share_audience_name"),
    shareAudienceEmails: jsonb("share_audience_emails")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    ...timestamps,
  },
  (table) => [
    check(
      "teams_credit_limit_nonnegative",
      sql`${table.creditLimitUsdMicros} is null or ${table.creditLimitUsdMicros} >= 0`,
    ),
    check(
      "teams_translation_language_check",
      sql`${table.translationLanguage} in ('zh-CN', 'en')`,
    ),
  ],
);

export const allowedDomains = pgTable(
  "allowed_domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("allowed_domains_domain_unique").on(table.domain),
    uniqueIndex("allowed_domains_team_domain_unique").on(
      table.teamId,
      table.domain,
    ),
  ],
);

export const teamVocabularyTerms = pgTable(
  "team_vocabulary_terms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    term: text("term").notNull(),
    hint: text("hint"),
    enabled: boolean("enabled").notNull().default(true),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("team_vocabulary_terms_team_term_unique").on(
      table.teamId,
      table.term,
    ),
  ],
);

export const teamSpeakerAliases = pgTable(
  "team_speaker_aliases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    aliasKey: text("alias_key").notNull(),
    alias: text("alias").notNull(),
    canonicalName: text("canonical_name").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("team_speaker_aliases_team_alias_key_unique").on(
      table.teamId,
      table.aliasKey,
    ),
    index("team_speaker_aliases_team_canonical_index").on(
      table.teamId,
      table.canonicalName,
    ),
  ],
);

export const teamMeetingBotProfiles = pgTable(
  "team_meeting_bot_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    botName: text("bot_name").notNull().default(DEFAULT_MEETING_BOT_NAME),
    domain: text("domain").notNull().default(""),
    avatarJpegBase64: text("avatar_jpeg_base64"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("team_meeting_bot_profiles_team_domain_unique").on(table.teamId, table.domain),
  ],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    authUserId: text("auth_user_id").notNull(),
    defaultLanguage: text("default_language"),
    email: text("email").notNull(),
    name: text("name"),
    ...timestamps,
  },
  (table) => [
    check("users_default_language_check", sql`${table.defaultLanguage} in ('zh-CN', 'en')`),
    uniqueIndex("users_auth_user_id_unique").on(table.authUserId),
    uniqueIndex("users_email_unique").on(table.email),
  ],
);

export const teamMemberships = pgTable(
  "team_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("team_memberships_team_user_unique").on(
      table.teamId,
      table.userId,
    ),
  ],
);

export const oauthAccounts = pgTable(
  "oauth_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("oauth_accounts_provider_account_unique").on(
      table.provider,
      table.providerAccountId,
    ),
  ],
);

export const calendarConnections = pgTable(
  "calendar_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("google"),
    externalCalendarId: text("external_calendar_id").notNull(),
    accountEmail: text("account_email"),
    autoJoinEnabled: boolean("auto_join_enabled").notNull().default(false),
    oauthAccessToken: text("oauth_access_token"),
    oauthRefreshToken: text("oauth_refresh_token"),
    oauthAccessTokenExpiresAt: timestamp("oauth_access_token_expires_at", {
      withTimezone: true,
    }),
    recallCalendarId: text("recall_calendar_id"),
    recallCalendarStatus: text("recall_calendar_status"),
    recallCalendarLastSyncedAt: timestamp("recall_calendar_last_synced_at", {
      withTimezone: true,
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("calendar_connections_user_account_unique")
      .on(table.userId, table.provider, table.accountEmail)
      .where(sql`${table.accountEmail} is not null`),
    uniqueIndex("calendar_connections_recall_calendar_id_unique")
      .on(table.recallCalendarId)
      .where(sql`${table.recallCalendarId} is not null`),
  ],
);

export const calendarEvents = pgTable(
  "calendar_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => calendarConnections.id, { onDelete: "cascade" }),
    externalEventId: text("external_event_id").notNull(),
    title: text("title").notNull(),
    teamMeetingKey: text("team_meeting_key"),
    meetingUrl: text("meeting_url"),
    location: text("location"),
    description: text("description"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    attendeeEmails: jsonb("attendee_emails")
      .$type<string[]>()
      .notNull()
      .default([]),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("calendar_events_external_event_unique").on(
      table.connectionId,
      table.externalEventId,
    ),
  ],
);

export const meetings = pgTable(
  "meetings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id),
    organizationAccessEnabled: boolean("organization_access_enabled")
      .notNull()
      .default(false),
    calendarEventId: uuid("calendar_event_id").references(
      () => calendarEvents.id,
      {
        onDelete: "set null",
      },
    ),
    teamMeetingKey: text("team_meeting_key"),
    title: text("title").notNull(),
    titleSource: text("title_source").notNull().default("calendar"),
    aiFollowup: jsonb("ai_followup"),
    followupLeaseToken: uuid("followup_lease_token"),
    followupLeaseExpiresAt: timestamp("followup_lease_expires_at", { withTimezone: true }),
    aiIntel: jsonb("ai_intel"),
    attributionRevision: integer("attribution_revision").notNull().default(0),
    platform: meetingPlatform("platform").notNull(),
    status: meetingStatus("status").notNull().default("scheduled"),
    meetingUrl: text("meeting_url"),
    // "manual" once someone replaces the link by hand. Calendar sync then
    // leaves the link and its bot alone instead of restoring the event URL.
    meetingUrlSource: text("meeting_url_source").$type<"manual">(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    recallBotId: text("recall_bot_id"),
    botOrganizationDomain: text("bot_organization_domain"),
    botDisplayName: text("bot_display_name"),
    recallRecordingId: text("recall_recording_id"),
    // Where the bot is before it records, from Recall's status events.
    // Cleared once the bot records or leaves.
    botState: text("bot_state").$type<"joining" | "waiting_room" | "in_call" | "recording">(),
    translationStatus: jobStatus("translation_status"),
    translationErrorMessage: text("translation_error_message"),
    translationStartedAt: timestamp("translation_started_at", {
      withTimezone: true,
    }),
    translationCompletedAt: timestamp("translation_completed_at", {
      withTimezone: true,
    }),
    translationLanguage: text("translation_language")
      .$type<"zh-CN" | "en">()
      .notNull()
      .default("zh-CN"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meetings_team_meeting_key_unique")
      .on(table.teamId, table.teamMeetingKey)
      .where(sql`${table.teamMeetingKey} is not null`),
    index("meetings_search_index").using(
      "gin",
      sql`to_tsvector('english', coalesce(${table.title}, '') || ' ' || coalesce(${table.meetingUrl}, ''))`,
    ),
    // Supports the stale-job reconcile cron, which sweeps meetings still in
    // flight. Partial so it stays tiny (these are the rare, transient states)
    // and keeps the 15-minute scan from walking the whole table.
    index("meetings_active_status_index")
      .on(table.status)
      .where(sql`${table.status} in ('recording', 'processing')`),
    check(
      "meetings_translation_language_check",
      sql`${table.translationLanguage} in ('zh-CN', 'en')`,
    ),
  ],
);

export const meetingNotes = pgTable(
  "meeting_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    content: text("content").notNull().default(""),
    blocks: jsonb("blocks").$type<NoteBlock[]>(),
    version: integer("version").notNull().default(1),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_notes_meeting_user_unique").on(
      table.meetingId,
      table.userId,
    ),
  ],
);

export const meetingAttendees = pgTable(
  "meeting_attendees",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    isInternal: boolean("is_internal").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_attendees_meeting_email_unique").on(
      table.meetingId,
      table.email,
    ),
  ],
);

export const meetingAccess = pgTable(
  "meeting_access",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: accessRole("role").notNull(),
    source: text("source").notNull().default("manual"),
    sourceId: text("source_id").notNull().default("direct"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_access_meeting_user_unique").on(
      table.meetingId,
      table.userId,
    ),
    index("meeting_access_active_user_index").on(
      table.userId,
      table.meetingId,
      table.revokedAt,
    ),
  ],
);

export const meetingShareInvites = pgTable(
  "meeting_share_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: accessRole("role").notNull().default("shared"),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    source: text("source").notNull().default("manual"),
    sourceId: text("source_id").notNull().default("direct"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_share_invites_meeting_email_unique").on(
      table.meetingId,
      table.email,
    ),
    index("meeting_share_invites_email_index").on(table.email),
  ],
);

export const meetingSharePolicies = pgTable(
  "meeting_share_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    seedMeetingId: uuid("seed_meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    recipientEmail: text("recipient_email").notNull(),
    scope: text("scope").notNull(),
    role: accessRole("role").notNull().default("shared"),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("meeting_share_policies_seed_active_index").on(
      table.seedMeetingId,
      table.revokedAt,
    ),
    index("meeting_share_policies_lookup_index").on(
      table.teamId,
      table.ownerUserId,
      table.scope,
      table.revokedAt,
    ),
    uniqueIndex("meeting_share_policies_active_identity_unique")
      .on(
        table.teamId,
        table.ownerUserId,
        table.seedMeetingId,
        table.recipientEmail,
        table.scope,
      )
      .where(sql`${table.revokedAt} is null`),
  ],
);

export const meetingSharePolicyKeys = pgTable(
  "meeting_share_policy_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => meetingSharePolicies.id, { onDelete: "cascade" }),
    matchKey: text("match_key").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_share_policy_keys_policy_key_unique").on(
      table.policyId,
      table.matchKey,
    ),
    index("meeting_share_policy_keys_match_index").on(table.matchKey),
  ],
);

export const meetingAccessSources = pgTable(
  "meeting_access_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    recipientEmail: text("recipient_email").notNull(),
    role: accessRole("role").notNull().default("shared"),
    source: text("source").notNull(),
    sourceId: text("source_id").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_access_sources_source_unique").on(
      table.meetingId,
      table.recipientEmail,
      table.source,
      table.sourceId,
    ),
    index("meeting_access_sources_active_index").on(
      table.meetingId,
      table.recipientEmail,
      table.revokedAt,
    ),
  ],
);

export const meetingAccessExclusions = pgTable(
  "meeting_access_exclusions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    recipientEmail: text("recipient_email").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_access_exclusions_meeting_email_unique").on(
      table.meetingId,
      table.recipientEmail,
    ),
  ],
);

export const meetingShareRules = pgTable(
  "meeting_share_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    recipientEmail: text("recipient_email").notNull(),
    matchKey: text("match_key").notNull(),
    role: accessRole("role").notNull().default("shared"),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_share_rules_scope_recipient_key_unique").on(
      table.teamId,
      table.ownerUserId,
      table.recipientEmail,
      table.matchKey,
    ),
    index("meeting_share_rules_future_lookup_index").on(
      table.teamId,
      table.ownerUserId,
      table.matchKey,
    ),
  ],
);

export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    source: assetSource("source").notNull(),
    externalId: text("external_id"),
    externalBotId: text("external_bot_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("recordings_source_external_unique")
      .on(table.source, table.externalId)
      .where(sql`${table.externalId} is not null`),
  ],
);

// A composed meeting retains independent sources so provider callbacks and
// private notes never change ownership when recordings are combined.
export const meetingParts = pgTable("meeting_parts", {
  id: uuid("id").primaryKey().defaultRandom(),
  meetingId: uuid("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  sourceMeetingId: uuid("source_meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().default("merge"),
  sortOrder: integer("sort_order"),
  continuationRecordingId: uuid("continuation_recording_id").references(() => recordings.id, { onDelete: "set null" }),
  dispatchState: text("dispatch_state"),
  ...timestamps,
}, (table) => [
  uniqueIndex("meeting_parts_source_unique").on(table.sourceMeetingId),
  uniqueIndex("meeting_parts_continuation_unique").on(table.continuationRecordingId),
  index("meeting_parts_destination_index").on(table.meetingId),
  check("meeting_parts_not_self", sql`${table.meetingId} <> ${table.sourceMeetingId}`),
  check("meeting_parts_kind_check", sql`${table.kind} in ('merge', 'continuation')`),
]);

export const mediaAssets = pgTable(
  "media_assets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    recordingId: uuid("recording_id").references(() => recordings.id, {
      onDelete: "set null",
    }),
    source: assetSource("source").notNull(),
    type: assetType("type").notNull(),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSizeBytes: integer("file_size_bytes"),
    checksum: text("checksum"),
    capturedAt: timestamp("captured_at", { withTimezone: true }),
    timestampMs: integer("timestamp_ms"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("media_assets_bucket_object_unique").on(
      table.bucket,
      table.objectKey,
    ),
  ],
);

export const localRecorderDevices = pgTable(
  "local_recorder_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceIdHash: text("device_id_hash").notNull(),
    appVersion: text("app_version"),
    permissionReadiness: jsonb("permission_readiness")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("local_recorder_devices_team_user_device_unique").on(
      table.teamId,
      table.userId,
      table.deviceIdHash,
    ),
  ],
);

export const localRecordingAttempts = pgTable(
  "local_recording_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceIdHash: text("device_id_hash").notNull(),
    fallbackIntentIdHash: text("fallback_intent_id_hash").notNull(),
    notificationState: text("notification_state").notNull().default("shown"),
    attemptState: text("attempt_state").notNull().default("notified"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    errorMessage: text("error_message"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("local_recording_attempts_intent_unique").on(
      table.fallbackIntentIdHash,
    ),
    index("local_recording_attempts_meeting_index").on(table.meetingId),
    uniqueIndex("local_recording_attempts_primary_active_unique")
      .on(table.meetingId)
      .where(
        sql`${table.attemptState} in ('started', 'uploading', 'uploaded')`,
      ),
  ],
);

export const localRecorderDeviceSessions = pgTable(
  "local_recorder_device_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceIdHash: text("device_id_hash").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("local_recorder_device_sessions_token_unique").on(
      table.tokenHash,
    ),
    index("local_recorder_device_sessions_user_device_index").on(
      table.userId,
      table.deviceIdHash,
    ),
  ],
);

export const localRecordings = pgTable(
  "local_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    localRecordingAttemptId: uuid("local_recording_attempt_id")
      .notNull()
      .references(() => localRecordingAttempts.id, { onDelete: "cascade" }),
    clientRecordingId: text("client_recording_id").notNull(),
    recordingStartedAt: timestamp("recording_started_at", {
      withTimezone: true,
    }).notNull(),
    recordingStoppedAt: timestamp("recording_stopped_at", {
      withTimezone: true,
    }).notNull(),
    computerAudioAssetId: uuid("computer_audio_asset_id")
      .notNull()
      .references(() => mediaAssets.id, { onDelete: "restrict" }),
    microphoneAudioAssetId: uuid("microphone_audio_asset_id")
      .notNull()
      .references(() => mediaAssets.id, { onDelete: "restrict" }),
    synthesizedAudioAssetId: uuid("synthesized_audio_asset_id")
      .notNull()
      .references(() => mediaAssets.id, { onDelete: "restrict" }),
    manifest: jsonb("manifest").$type<unknown>().notNull().default({}),
    synthesisStatus: text("synthesis_status").notNull().default("queued"),
    synthesisErrorMessage: text("synthesis_error_message"),
    isPrimary: boolean("is_primary").notNull().default(true),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("local_recordings_owner_client_unique").on(
      table.ownerUserId,
      table.clientRecordingId,
    ),
    uniqueIndex("local_recordings_attempt_unique").on(
      table.localRecordingAttemptId,
    ),
    uniqueIndex("local_recordings_meeting_primary_unique")
      .on(table.meetingId)
      .where(sql`${table.isPrimary} = true`),
  ],
);

export const transcriptJobs = pgTable(
  "transcript_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    recordingId: uuid("recording_id").references(() => recordings.id, {
      onDelete: "set null",
    }),
    mediaAssetId: uuid("media_asset_id").references(() => mediaAssets.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull().default("elevenlabs"),
    mode: transcriptMode("mode").notNull().default("replace"),
    recordingOffsetMs: integer("recording_offset_ms"),
    generationId: uuid("generation_id"),
    providerJobId: text("provider_job_id"),
    billingKeytermsUsed: boolean("billing_keyterms_used")
      .notNull()
      .default(false),
    status: jobStatus("status").notNull().default("queued"),
    speakerInferenceStatus: text("speaker_inference_status").$type<"recognizing" | "completed" | "failed">(),
    errorMessage: text("error_message"),
    completionEmailPayload: jsonb("completion_email_payload").$type<{
      payload: import("@/lib/meeting-email").MeetingEmail;
      jobIds: string[];
      grouped?: boolean;
      dispatchState?: "prepared" | "sending";
      recipientEmails?: string[];
      providerIds?: Record<string, string>;
    }>(),
    completionEmailPreparedAt: timestamp("completion_email_prepared_at", { withTimezone: true }),
    completionEmailSentAt: timestamp("completion_email_sent_at", { withTimezone: true }),
    completionEmailId: text("completion_email_id"),
    completionEmailReadyAt: timestamp("completion_email_ready_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("transcript_jobs_recording_unique")
      .on(table.recordingId)
      .where(sql`${table.recordingId} is not null`),
    uniqueIndex("transcript_jobs_provider_job_unique").on(
      table.provider,
      table.providerJobId,
    ),
    // Per-meeting job lookups: the stale-job reconcile anti-join and the
    // active-job checks (hasActiveTranscriptJob, claim eligibility) all filter
    // by meeting_id, ordered/keyed by recency.
    index("transcript_jobs_meeting_created_index").on(
      table.meetingId,
      table.createdAt,
    ),
    index("transcript_jobs_meeting_generation_index").on(
      table.meetingId,
      table.generationId,
    ),
    index("transcript_jobs_pending_completion_email_index")
      .on(table.completionEmailReadyAt)
      .where(sql`${table.mode} = 'replace' and ${table.completionEmailReadyAt} is not null and ${table.completionEmailSentAt} is null`),
  ],
);

export const providerUsageEvents = pgTable(
  "provider_usage_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    meetingId: uuid("meeting_id").references(() => meetings.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull(),
    category: text("category").notNull(),
    operation: text("operation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    quantity: integer("quantity").notNull(),
    unit: text("unit").notNull(),
    costUsdMicros: bigint("cost_usd_micros", { mode: "number" }).notNull(),
    costSource: text("cost_source").notNull(),
    model: text("model"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("provider_usage_events_idempotency_unique").on(
      table.idempotencyKey,
    ),
    index("provider_usage_events_team_occurred_index").on(
      table.teamId,
      table.occurredAt,
    ),
    index("provider_usage_events_user_occurred_index").on(
      table.userId,
      table.occurredAt,
    ),
    index("provider_usage_events_meeting_index").on(table.meetingId),
    check(
      "provider_usage_events_quantity_nonnegative",
      sql`${table.quantity} >= 0`,
    ),
    check(
      "provider_usage_events_cost_nonnegative",
      sql`${table.costUsdMicros} >= 0`,
    ),
  ],
);

export const workspacePeople = pgTable("workspace_people", {
  id: uuid("id").primaryKey().defaultRandom(),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  preferredName: text("preferred_name").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  // Set when this person was merged into another; pages redirect to the survivor.
  mergedIntoId: uuid("merged_into_id"),
  ...timestamps,
}, table => [
  foreignKey({ columns: [table.mergedIntoId], foreignColumns: [table.id], name: "workspace_people_merged_into_id_fk" }).onDelete("set null"),
  index("workspace_people_team_index").on(table.teamId),
]);

// Names a person is known by, remembered when people are merged. A new
// transcript speaker with one of these labels is attributed to the person.
export const personNames = pgTable("person_names", {
  id: uuid("id").primaryKey().defaultRandom(),
  personId: uuid("person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  nameKey: text("name_key").notNull(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  // A name remembered for two people is ambiguous and never attributes.
  uniqueIndex("person_names_person_name_key_unique").on(table.personId, table.nameKey),
  index("person_names_team_name_key_index").on(table.teamId, table.nameKey),
]);

// AI profile shared by the workspace, written from every team meeting with the person.
export const personProfiles = pgTable("person_profiles", {
  id: uuid("id").primaryKey().defaultRandom(),
  personId: uuid("person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  generatedBy: uuid("generated_by").references(() => users.id, { onDelete: "set null" }),
  profile: jsonb("profile").notNull(),
  sourceMeetingIds: jsonb("source_meeting_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex("person_profiles_person_unique").on(table.personId)]);

// Meeting-scoped evidence for the longitudinal Person page.
export const personTimelineEvidence = pgTable("person_timeline_evidence", {
  personId: uuid("person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  meetingId: uuid("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  sourceHash: text("source_hash").notNull(),
  observations: jsonb("observations").notNull(),
  extractedAt: timestamp("extracted_at", { withTimezone: true }).notNull(),
}, table => [
  uniqueIndex("person_timeline_evidence_person_meeting_unique").on(table.personId, table.meetingId),
  index("person_timeline_evidence_meeting_index").on(table.meetingId),
]);

// Notes are shared with internal workspace members who can open the person page.
export const personNotes = pgTable("person_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  personId: uuid("person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
  body: text("body").notNull(),
  ...timestamps,
}, table => [
  index("person_notes_team_person_created_index").on(table.teamId, table.personId, table.createdAt),
  check("person_notes_body_length_check", sql`char_length(btrim(${table.body})) between 1 and 4000`),
]);

// Team-wide progress on a followup to do. The key identifies the item within
// its meeting's followup, so status survives page reloads and other viewers.
export const followupTodoStates = pgTable("followup_todo_states", {
  id: uuid("id").primaryKey().defaultRandom(),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  meetingId: uuid("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  todoKey: text("todo_key").notNull(),
  status: text("status").$type<"todo" | "done" | "cancelled">().notNull(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("followup_todo_states_meeting_key_unique").on(table.meetingId, table.todoKey),
  check("followup_todo_states_status_check", sql`${table.status} in ('todo', 'done', 'cancelled')`),
]);

export const personMerges = pgTable("person_merges", {
  id: uuid("id").primaryKey().defaultRandom(),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  targetPersonId: uuid("target_person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  sourcePersonId: uuid("source_person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  snapshot: jsonb("snapshot").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const personEmails = pgTable("person_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  personId: uuid("person_id").notNull().references(() => workspacePeople.id, { onDelete: "cascade" }),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  confirmedBy: uuid("confirmed_by").references(() => users.id, { onDelete: "set null" }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("person_emails_person_email_unique").on(table.personId, table.email),
  uniqueIndex("person_emails_team_email_unique").on(table.teamId, table.email),
]);

export const meetingSpeakers = pgTable("meeting_speakers", {
  id: uuid("id").primaryKey().defaultRandom(),
  meetingId: uuid("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  jobId: uuid("job_id").notNull().references(() => transcriptJobs.id, { onDelete: "cascade" }),
  sourceBucketKey: text("source_bucket_key"),
  sourceLabel: text("source_label"),
  displayName: text("display_name"),
  personId: uuid("person_id").references(() => workspacePeople.id),
  revision: integer("revision").notNull().default(0),
  ...timestamps,
}, table => [
  uniqueIndex("meeting_speakers_source_bucket_unique").on(table.meetingId, table.jobId, table.sourceBucketKey).where(sql`${table.sourceBucketKey} is not null`),
  index("meeting_speakers_person_index").on(table.personId).where(sql`${table.personId} is not null`),
]);

export const meetingSpeakerChanges = pgTable("meeting_speaker_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  meetingId: uuid("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  metadata: jsonb("metadata").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const transcriptSegments = pgTable(
  "transcript_segments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => transcriptJobs.id, { onDelete: "cascade" }),
    speaker: text("speaker"),
    meetingSpeakerId: uuid("meeting_speaker_id").references(() => meetingSpeakers.id),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms"),
    text: text("text").notNull(),
    polishedText: text("polished_text"),
    translatedText: text("translated_text"),
    translationCopies: jsonb("translation_copies").$type<Partial<Record<"en" | "zh-CN", string>>>(),
    translationEditedAt: timestamp("translation_edited_at", {
      withTimezone: true,
    }),
    emotionLabel: text("emotion_label"),
    emotionReason: text("emotion_reason"),
    ...timestamps,
  },
  (table) => [
    index("transcript_segments_meeting_text_index").on(table.meetingId),
    index("transcript_segments_search_index").using(
      "gin",
      sql`to_tsvector('english', coalesce(${table.text}, '') || ' ' || coalesce(${table.speaker}, ''))`,
    ),
  ],
);

export const meetingEntities = pgTable(
  "meeting_entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    segmentId: uuid("segment_id").references(() => transcriptSegments.id, {
      onDelete: "set null",
    }),
    type: text("type").notNull(),
    value: text("value").notNull(),
    normalizedValue: text("normalized_value").notNull(),
    aliases: jsonb("aliases").$type<string[]>().notNull().default([]),
    source: text("source").notNull().default("transcript"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_entities_meeting_type_value_unique").on(
      table.meetingId,
      table.type,
      table.normalizedValue,
    ),
    index("meeting_entities_normalized_value_index").on(table.normalizedValue),
  ],
);

export const meetingParticipantTimeline = pgTable(
  "meeting_participant_timeline",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    recallParticipantId: text("recall_participant_id"),
    name: text("name"),
    email: text("email"),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms"),
    source: text("source").notNull().default("recall"),
    ...timestamps,
  },
  (table) => [
    index("meeting_participant_timeline_meeting_index").on(table.meetingId),
    uniqueIndex("meeting_participant_timeline_unique").on(
      table.meetingId,
      table.recallParticipantId,
      table.startMs,
    ),
  ],
);

export const meetingReminders = pgTable(
  "meeting_reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    providerNotificationId: text("provider_notification_id"),
    deliveryIdempotencyKey: uuid("delivery_idempotency_key")
      .defaultRandom()
      .notNull(),
    scheduleVersion: integer("schedule_version").notNull().default(1),
    dispatchedVersion: integer("dispatched_version").notNull().default(0),
    status: text("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_reminders_meeting_user_unique").on(
      table.meetingId,
      table.userId,
    ),
    index("meeting_reminders_undispatched_index")
      .on(table.scheduledFor)
      .where(
        sql`${table.status} = 'pending' and ${table.sentAt} is null and ${table.dispatchedVersion} < ${table.scheduleVersion}`,
      ),
  ],
);

export const meetingLibraryViews = pgTable(
  "meeting_library_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull().default("My view"),
    isDefault: boolean("is_default").notNull().default(true),
    query: text("query"),
    searchScope: text("search_scope").notNull().default("all"),
    status: text("status").notNull().default("all"),
    sort: text("sort").notNull().default("smart"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_library_views_user_team_default_unique").on(
      table.userId,
      table.teamId,
      table.isDefault,
    ),
  ],
);

export const vendorWebhookEvents = pgTable(
  "vendor_webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    eventType: text("event_type").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").notNull(),
    processingStartedAt: timestamp("processing_started_at", {
      withTimezone: true,
    }),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("vendor_webhook_events_idempotency_unique").on(
      table.provider,
      table.idempotencyKey,
    ),
  ],
);

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  teamId: uuid("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  metadata: jsonb("metadata").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const requestRateLimits = pgTable(
  "request_rate_limits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: text("scope").notNull(),
    subjectHash: text("subject_hash").notNull(),
    windowStartedAt: timestamp("window_started_at", {
      withTimezone: true,
    }).notNull(),
    requestCount: integer("request_count").notNull().default(1),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("request_rate_limits_scope_subject_unique").on(
      table.scope,
      table.subjectHash,
    ),
    index("request_rate_limits_expires_index").on(table.expiresAt),
    check(
      "request_rate_limits_count_positive",
      sql`${table.requestCount} > 0`,
    ),
  ],
);

export const intelSearches = pgTable("intel_searches", {
  id: uuid("id").primaryKey().defaultRandom(),
  teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  input: jsonb("input").notNull(),
  status: text("status"),
  completed: integer("completed").notNull().default(0),
  total: integer("total").notNull().default(0),
  result: jsonb("result"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [index("intel_searches_owner_index").on(table.teamId, table.userId, table.createdAt)]);

export const meetingRelationLinks = pgTable(
  "meeting_relation_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    meetingAId: uuid("meeting_a_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    meetingBId: uuid("meeting_b_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_relation_links_team_pair_unique").on(
      table.teamId,
      table.meetingAId,
      table.meetingBId,
    ),
    index("meeting_relation_links_team_a_index").on(
      table.teamId,
      table.meetingAId,
    ),
    index("meeting_relation_links_team_b_index").on(
      table.teamId,
      table.meetingBId,
    ),
    check(
      "meeting_relation_links_ordered_pair_check",
      sql`${table.meetingAId} < ${table.meetingBId}`,
    ),
  ],
);

export const meetingRelationExclusions = pgTable(
  "meeting_relation_exclusions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    excludedKey: text("excluded_key").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_relation_exclusions_team_meeting_key_unique").on(
      table.teamId,
      table.meetingId,
      table.excludedKey,
    ),
    index("meeting_relation_exclusions_team_meeting_index").on(
      table.teamId,
      table.meetingId,
    ),
  ],
);

export const meetingSeriesBridges = pgTable(
  "meeting_series_bridges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    leftKey: text("left_key").notNull(),
    rightKey: text("right_key").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("meeting_series_bridges_team_pair_unique").on(
      table.teamId,
      table.leftKey,
      table.rightKey,
    ),
    index("meeting_series_bridges_team_index").on(table.teamId),
    check(
      "meeting_series_bridges_ordered_pair_check",
      sql`${table.leftKey} < ${table.rightKey}`,
    ),
  ],
);
