import { Pool, type PoolClient } from "pg";

import { MeetingBotRoomBusyError } from "@/lib/meeting-bot-room-errors";
import { detectBotSupportedMeetingPlatform } from "@/lib/meeting-links";

let pool: Pool | undefined;

async function connect() {
  if (!pool) {
    const { databaseEnv } = await import("@/lib/database-env");
    pool ??= new Pool({
      connectionString: databaseEnv.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 5_000,
      allowExitOnIdle: true,
    });
  }

  return pool.connect();
}

type BotRoom = { teamId: string; meetingUrl: string };

type ActiveBotMeeting = {
  id: string;
  owner_user_id: string;
  meeting_url: string;
  recall_bot_id: string;
  starts_later: boolean;
  bot_status: "waiting_room" | "joining" | "in_call" | "recording" | "scheduled";
};

function roomIdentity(meetingUrl: string) {
  const platform = detectBotSupportedMeetingPlatform(meetingUrl);
  if (!platform) return null;

  const url = new URL(meetingUrl);
  const path = url.pathname.replace(/\/+$/, "").toLowerCase();
  return {
    platform,
    room: platform === "zoom" && path.startsWith("/my/")
      ? `${url.hostname.toLowerCase()}${path}`
      : path,
    password: platform === "zoom" ? url.searchParams.get("pwd") : null,
  };
}

// The holder keeps the lock through Recall's response and Tape's write of the
// bot ID. Calendar scheduling retries Recall up to three times with a five
// second timeout each (about 17 seconds in the worst case), so a waiter allows
// longer than that before giving up with a retryable busy error. A retry then
// sees the bot the first request created and shares that meeting.
export const MEETING_BOT_ROOM_LOCK_TIMEOUT_SECONDS = 30;

const LOCK_NOT_AVAILABLE = "55P03";

function isLockNotAvailable(error: unknown) {
  return typeof error === "object" && error !== null &&
    (error as { code?: unknown }).code === LOCK_NOT_AVAILABLE;
}

// Calendar automation and manual requests use the same key across web replicas.
export async function withMeetingBotRoomLock<T>(
  { teamId, meetingUrl }: BotRoom,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const identity = roomIdentity(meetingUrl);
  if (!identity) throw new Error("Unsupported meeting room");

  const client = await connect();
  try {
    await client.query("begin");
    await client.query(`set local lock_timeout = '${MEETING_BOT_ROOM_LOCK_TIMEOUT_SECONDS}s'`);
    try {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `meeting-bot:${teamId}:${identity.platform}:${identity.room}`,
      ]);
    } catch (error) {
      if (isLockNotAvailable(error)) throw new MeetingBotRoomBusyError({ cause: error });
      throw error;
    }
    const result = await operation(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function findActiveMeetingBot(
  client: PoolClient,
  input: BotRoom & { standaloneOnly?: boolean; calendarEventId?: string; now?: Date },
) {
  const identity = roomIdentity(input.meetingUrl);
  if (!identity) return null;

  const { rows } = await client.query<ActiveBotMeeting>(
    `select id, owner_user_id, meeting_url, recall_bot_id,
        coalesce(started_at > $3 and status = 'scheduled' and bot_state is null, false) as starts_later,
        case
          when status = 'recording' then 'recording'
          when bot_state in ('joining', 'waiting_room', 'in_call') then bot_state
          when started_at > $3 then 'scheduled'
          else 'joining'
        end as bot_status
      from meetings
      where team_id = $1 and platform = $2 and meeting_url is not null
        and recall_bot_id is not null
        and (not $4::boolean or calendar_event_id is null)
        and (
          status = 'recording'
          or (status = 'scheduled'
            and bot_state in ('joining', 'waiting_room', 'in_call')
            and updated_at >= $3::timestamptz - interval '2 hours')
          or (status = 'scheduled'
            and coalesce(ended_at, coalesce(started_at, created_at) + interval '1 hour')
              >= $3::timestamptz
            and (
              coalesce(started_at, created_at) <= $3::timestamptz + interval '2 minutes'
              or calendar_event_id = $5
              or team_meeting_key = (
                select team_meeting_key from calendar_events where id = $5 and team_id = $1
              )
            ))
        )
      order by (status = 'recording') desc, created_at, id`,
    [
      input.teamId,
      identity.platform,
      input.now ?? new Date(),
      input.standaloneOnly ?? false,
      input.calendarEventId ?? null,
    ],
  );

  const matching = rows.filter((row) => roomIdentity(row.meeting_url)?.room === identity.room);
  const first = matching[0];
  return first ? {
    ...first,
    hasOtherBot: matching.some((row) => row.recall_bot_id !== first.recall_bot_id),
  } : null;
}

export type ActiveMeetingBot = NonNullable<Awaited<ReturnType<typeof findActiveMeetingBot>>>;

export async function shareActiveMeetingBot(
  client: PoolClient,
  meeting: ActiveBotMeeting,
  input: BotRoom & { userId: string },
) {
  if (roomIdentity(meeting.meeting_url)?.password !== roomIdentity(input.meetingUrl)?.password) {
    return false;
  }
  if (meeting.owner_user_id === input.userId) return true;

  // The caller can create meetings in this workspace and supplied the active
  // room link. Respect an explicit removal and grant only this occurrence.
  await client.query("select id from meetings where id = $1 for no key update", [meeting.id]);
  const { rows } = await client.query<{ shared: boolean }>(
    `with recipient as (
        select id, lower(email) as email
        from users
        where id = $2 and exists (
          select 1 from team_memberships where team_id = $3 and user_id = $2
        ) and not exists (
          select 1 from meeting_access_exclusions
          where meeting_id = $1 and recipient_email = lower(users.email)
        )
      ), policy as (
        insert into meeting_share_policies
          (team_id, owner_user_id, seed_meeting_id, recipient_email, scope, role, created_by_user_id)
        select $3, $4, $1, email, 'single', 'shared', id from recipient
        on conflict (team_id, owner_user_id, seed_meeting_id, recipient_email, scope)
          where revoked_at is null do update set scope = excluded.scope
        returning id, recipient_email
      ), source as (
        insert into meeting_access_sources
          (meeting_id, recipient_email, role, source, source_id, created_by_user_id)
        select $1, recipient_email, 'shared', 'share_policy', id::text, $2 from policy
        on conflict (meeting_id, recipient_email, source, source_id)
          do update set revoked_at = null, updated_at = now()
      )
      insert into meeting_access (meeting_id, user_id, role, source, source_id, created_by_user_id)
      select $1, id, 'shared', 'effective', 'materialized', id from recipient
      on conflict (meeting_id, user_id) do update
        set revoked_at = null, updated_at = now()
      returning true as shared`,
    [meeting.id, input.userId, input.teamId, meeting.owner_user_id],
  );

  return rows[0]?.shared ?? false;
}
