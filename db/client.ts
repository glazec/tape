import type { WorkspaceContext } from "@/lib/workspace";
import { neon } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";

import { getDatabaseClaimsJson } from "@/db/rls-context";
import { databaseEnv } from "@/lib/database-env";
import * as schema from "./schema";

const administrativeSql = neon(databaseEnv.DATABASE_URL);
const authenticatedSql = neon(databaseEnv.DATABASE_AUTHENTICATED_URL);
const administrativeDb = drizzle(administrativeSql, { schema });
const authenticatedDb = drizzle(authenticatedSql, { schema });

export const privilegedDb = administrativeDb;
export const databaseSql = createTenantAwareSql();
export const db = createTenantAwareDatabase();

// A deleted row is no longer visible to the owner. Only claim a cancellation
// already authorized by a committed deletion, and check all remaining users
// of the bot across workspaces. The worker can recover an interrupted call.
export async function claimDeletedMeetingBot(meetingId: string) {
  const { rows: [task] } = await administrativeDb.execute<{ id: string; bot_id: string }>(sql`
    update app_private.meeting_outbox o
    set attempts = 1, due_at = now() + interval '30 seconds'
    where o.meeting_id = ${meetingId}::uuid and o.kind = 'retire_bot' and o.attempts = 0
      and not exists (select 1 from meetings m where m.recall_bot_id = o.bot_id)
    returning o.id, o.bot_id
  `);
  if (!task) return null;
  return {
    botId: task.bot_id,
    confirm: () => administrativeDb.execute(sql`
      delete from app_private.meeting_outbox where id = ${task.id}::uuid and attempts = 1
    `),
  };
}

export async function readPersonProfileContext(personId: string, meetingIds: string[]) {
  // This function is no longer executable by a session user. Keep its internal
  // membership check by carrying the authorized workspace into this batch.
  const claims = getDatabaseClaimsJson();
  if (!claims) throw new Error("Profile generation requires an authenticated workspace");
  const [, result] = await administrativeDb.batch([
    administrativeDb.execute(sql`select set_config('request.jwt.claims', ${claims}, true)`),
    administrativeDb.execute(sql`
      select id, "meetingId", "startMs", text, speaker, subject
      from (
        select s.*, lead(subject) over (partition by "meetingId" order by "startMs", id) as context
        from app_private.person_team_segments(${personId}::uuid, ${`{${meetingIds.join(",")}}`}::uuid[], false) s
      ) lines
      where (subject or context)
        and exists (select 1 from workspace_people p where p.id = ${personId}::uuid
          and p.team_id = app_private.claim_uuid('app_team_id'))
      order by "meetingId", "startMs", id`),
  ]);
  return result.rows;
}

function createTenantAwareDatabase(): typeof administrativeDb {
  return new Proxy(administrativeDb, {
    get(_target, property) {
      const claims = getDatabaseClaimsJson();
      const target = claims ? authenticatedDb : administrativeDb;
      const value = Reflect.get(target, property, target);

      if (typeof value !== "function") {
        return claims ? wrapQueryBuilder(value, claims) : value;
      }

      return (...args: unknown[]) => {
        const result = Reflect.apply(value, target, args);

        return claims ? wrapQueryBuilder(result, claims) : result;
      };
    },
  });
}

function wrapQueryBuilder(value: unknown, claims: string): unknown {
  if (!isObjectLike(value)) {
    return value;
  }

  return new Proxy(value, {
    get(target, property) {
      if (property === "then" && isBatchQuery(target)) {
        return (
          onFulfilled?: (result: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) =>
          executeAuthenticatedQuery(target, claims).then(
            onFulfilled,
            onRejected,
          );
      }

      const member = Reflect.get(target, property, target);

      if (typeof member !== "function") {
        return wrapQueryBuilder(member, claims);
      }

      return (...args: unknown[]) =>
        wrapQueryBuilder(Reflect.apply(member, target, args), claims);
    },
  });
}

async function executeAuthenticatedQuery(query: object, claims: string) {
  const setClaims = authenticatedDb.execute(
    sql`select set_config('request.jwt.claims', ${claims}, true)`,
  );
  const results = await authenticatedDb.batch([
    setClaims,
    query,
  ] as never);

  return results[1];
}

function createTenantAwareSql(): typeof administrativeSql {
  const query = (
    strings: TemplateStringsArray,
    ...params: unknown[]
  ): ReturnType<typeof administrativeSql> => {
    const claims = getDatabaseClaimsJson();

    if (!claims) {
      return administrativeSql(strings, ...params);
    }

    const statement = authenticatedSql(strings, ...params);
    return authenticatedSql
      .transaction((transaction) => [
        transaction`select set_config('request.jwt.claims', ${claims}, true)`,
        statement,
      ])
      .then((results) => results[1]) as ReturnType<typeof administrativeSql>;
  };
  const contextualSql = query as typeof administrativeSql;

  contextualSql.transaction = ((buildQueries) => {
    const claims = getDatabaseClaimsJson();

    if (!claims) {
      return administrativeSql.transaction(buildQueries as never);
    }

    if (Array.isArray(buildQueries)) {
      const setClaims =
        authenticatedSql`select set_config('request.jwt.claims', ${claims}, true)`;

      return authenticatedSql
        .transaction([setClaims, ...buildQueries] as never)
        .then((results) => results.slice(1));
    }

    return authenticatedSql
      .transaction((transaction) => {
        const queries = Reflect.apply(
          buildQueries,
          undefined,
          [transaction],
        ) as Array<ReturnType<typeof transaction>>;

        return [
          transaction`select set_config('request.jwt.claims', ${claims}, true)`,
          ...queries,
        ];
      })
      .then((results) => results.slice(1));
  }) as typeof administrativeSql.transaction;

  return contextualSql;
}

function isObjectLike(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) ||
    typeof value === "function"
  );
}

function isBatchQuery(value: object) {
  return "_prepare" in value && typeof value._prepare === "function";
}

// Call only after checking access to the composed meeting and its current source.
export async function readMeetingResearch(meetingId: string, sourceHash: string) {
  const { rows } = await administrativeDb.execute<{
    question: string; status: string; answer: string | null; report: string | null; manual: boolean;
  }>(sql`
    select question, status, answer, report, email_result is not distinct from 'manual' as manual
    from app_private.meeting_research
    where meeting_id = ${meetingId} and source_hash = ${sourceHash}
  `);
  return rows;
}

// Return candidate IDs only. The page rechecks composed transcript visibility and
// the current source hash before showing even a title or an answer.
export async function researchMeetingIds(workspace: WorkspaceContext, offset: number) {
  const { getReadableMeetingsCondition } = await import("@/lib/meeting-access-policy");
  const { rows } = await administrativeDb.execute<{ id: string }>(sql`
    select ${schema.meetings.id} as id from ${schema.meetings}
    join app_private.meeting_research r on r.meeting_id = ${schema.meetings.id}
    where ${schema.meetings.teamId} = ${workspace.teamId} and ${getReadableMeetingsCondition(workspace)}
    group by ${schema.meetings.id}
    order by max(r.started_at) desc, ${schema.meetings.id}
    limit 11 offset ${offset}
  `);
  return rows.map(row => row.id);
}

// The private schema is unavailable to the session role. Dispatch checks the owner and source first.
export async function queueResearch(meetingId: string, sourceHash: string, question: string, requestId: string, manual = false) {
  const { rows } = await administrativeDb.execute(sql`
    insert into app_private.meeting_research as r (meeting_id, source_hash, question, request_id, status, email_result)
    values (${meetingId}, ${sourceHash}, ${question}, ${requestId}, 'queued', ${manual ? 'manual' : null})
    on conflict (request_id) do update set checked_at = now()
    where r.status = 'queued' and r.email_result is null and not ${manual}
    returning request_id
  `);
  return rows.length > 0;
}

export async function recordResearchThread(requestId: string, threadId: string) {
  await administrativeDb.execute(sql`
    update app_private.meeting_research set thread_id = ${threadId}, status = 'working', checked_at = now()
    where request_id = ${requestId} and status = 'queued'
  `);
}

// The caller must already have loaded the composed meeting using the session role.
export async function canStartMeetingResearch(workspace: WorkspaceContext, meetingId: string) {
  const owner = process.env.CAPY_RESEARCH_OWNER_ID;
  if (!owner || workspace.canCreateMeetings === false) return false;
  const { rows } = await administrativeDb.execute(sql`
    select 1 from meetings m
    join team_memberships tm on tm.team_id = m.team_id and tm.user_id = ${workspace.userId}
    join users u on u.id = tm.user_id
    join allowed_domains d on d.team_id = tm.team_id
      and lower(trim(d.domain)) = split_part(lower(trim(u.email)), '@', 2)
    where m.id = ${meetingId} and m.team_id = ${workspace.teamId}
      and m.owner_user_id = ${owner} and tm.role <> 'external'
    limit 1
  `);
  return rows.length > 0;
}
