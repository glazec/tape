"""Meeting SQL schema, validation and caller scoped read queries."""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any

import sqlglot
from sqlglot import exp
from sqlglot.errors import OptimizeError, ParseError
from sqlglot.optimizer.qualify import qualify

SAFE_SQL_CTES = {
    "readable_meetings",
    "readable_transcript_segments",
    "readable_meeting_entities",
    "readable_meeting_participants",
}
SQL_SCHEMA = {
    "readable_meetings": {
        "description": "One row per readable, non cancelled meeting.",
        "columns": [
            {"name": "id", "type": "uuid", "description": "Meeting id."},
            {"name": "team_id", "type": "uuid", "description": "Workspace team id. Null for shared rows."},
            {"name": "title", "type": "text", "description": "Meeting title."},
            {"name": "platform", "type": "text", "description": "google_meet, microsoft_teams, zoom, in_person, or upload."},
            {"name": "status", "type": "text", "description": "scheduled, recording, processing, ready, failed, missed, or cancelled. Cancelled rows are excluded."},
            {"name": "access_scope", "type": "text", "description": "workspace or shared."},
            {"name": "meeting_url", "type": "text", "description": "Original meeting URL for workspace scoped rows. Null for shared rows."},
            {"name": "started_at", "type": "timestamptz", "description": "Meeting start time when known."},
            {"name": "ended_at", "type": "timestamptz", "description": "Meeting end time when known."},
            {"name": "created_at", "type": "timestamptz", "description": "Row creation time."},
            {"name": "team_meeting_key", "type": "text", "description": "Stable grouping key for workspace scoped recurring or related team meetings. Null for shared rows."},
        ],
    },
    "readable_transcript_segments": {
        "description": "Current transcript segments for readable meetings, one row per segment.",
        "columns": [
            {"name": "meeting_id", "type": "uuid", "description": "Meeting id."},
            {"name": "meeting_title", "type": "text", "description": "Meeting title."},
            {"name": "meeting_access_scope", "type": "text", "description": "workspace or shared."},
            {"name": "meeting_started_at", "type": "timestamptz", "description": "Meeting start time."},
            {"name": "meeting_created_at", "type": "timestamptz", "description": "Meeting row creation time."},
            {"name": "segment_id", "type": "uuid", "description": "Transcript segment id."},
            {"name": "speaker", "type": "text", "description": "Speaker label from diarization or user correction."},
            {"name": "start_ms", "type": "integer", "description": "Segment start relative to meeting audio."},
            {"name": "end_ms", "type": "integer", "description": "Segment end relative to meeting audio."},
            {"name": "text", "type": "text", "description": "Raw transcript text."},
            {"name": "polished_text", "type": "text", "description": "Original language polished transcript text when available."},
            {"name": "translated_text", "type": "text", "description": "Translated transcript text when available."},
            {"name": "emotion_label", "type": "text", "description": "Optional emotion label."},
            {"name": "emotion_reason", "type": "text", "description": "Optional emotion reasoning."},
        ],
    },
    "readable_meeting_entities": {
        "description": "Entities extracted from readable meetings.",
        "columns": [
            {"name": "meeting_id", "type": "uuid", "description": "Meeting id."},
            {"name": "meeting_title", "type": "text", "description": "Meeting title."},
            {"name": "meeting_access_scope", "type": "text", "description": "workspace or shared."},
            {"name": "entity_id", "type": "uuid", "description": "Entity id."},
            {"name": "segment_id", "type": "uuid", "description": "Transcript segment id when the entity came from a segment."},
            {"name": "type", "type": "text", "description": "Entity type such as organization, name, money, product, or meeting_link."},
            {"name": "value", "type": "text", "description": "Displayed entity value."},
            {"name": "normalized_value", "type": "text", "description": "Lowercase normalized entity value for joining and grouping."},
            {"name": "aliases", "type": "jsonb", "description": "Known aliases for the entity."},
            {"name": "source", "type": "text", "description": "Entity source such as transcript, calendar, meeting_url, or elevenlabs."},
        ],
    },
    "readable_meeting_participants": {
        "description": "Participants from attendee records and speaker timeline records for workspace scoped readable meetings.",
        "columns": [
            {"name": "meeting_id", "type": "uuid", "description": "Meeting id."},
            {"name": "meeting_title", "type": "text", "description": "Meeting title."},
            {"name": "meeting_access_scope", "type": "text", "description": "Always workspace. Shared scoped rows do not expose participant emails."},
            {"name": "email", "type": "text", "description": "Participant email when known."},
            {"name": "name", "type": "text", "description": "Participant name when known."},
            {"name": "source", "type": "text", "description": "attendee or timeline."},
        ],
    },
}
_COLUMN_SCHEMA = {
    table: {column["name"]: column["type"] for column in definition["columns"]}
    for table, definition in SQL_SCHEMA.items()
}
_NAMED_PARAM = re.compile(r"%\(([A-Za-z_][A-Za-z0-9_]*)\)s")
COMMON_SQL_QUERIES = [
    {
        "id": "meeting_inventory",
        "category": "meeting_inventory",
        "title": "Inspect readable meeting metadata before topic filtering",
        "params": {},
        "sql": """
select
  id,
  title,
  platform,
  status,
  access_scope,
  started_at,
  ended_at,
  created_at
from readable_meetings
order by coalesce(started_at, created_at) desc
""".strip(),
    },
    {
        "id": "keyword_context",
        "category": "transcript_search",
        "title": "Search every transcript for a keyword with nearby context",
        "params": {"keyword": "%portfolio%"},
        "sql": """
with ordered_segments as (
  select
    meeting_id,
    meeting_title,
    meeting_started_at,
    speaker,
    start_ms,
    text,
    lag(text, 2) over (partition by meeting_id order by start_ms) as context_before_2,
    lag(text, 1) over (partition by meeting_id order by start_ms) as context_before_1,
    lead(text, 1) over (partition by meeting_id order by start_ms) as context_after_1,
    lead(text, 2) over (partition by meeting_id order by start_ms) as context_after_2
  from readable_transcript_segments
)
select *
from ordered_segments
where text ilike %(keyword)s
order by meeting_started_at desc, start_ms asc
""".strip(),
    },
    {
        "id": "person_speaking_timeline",
        "category": "speaker",
        "title": "Pull one person's speaking across meetings in time order",
        "params": {"person": "%James%"},
        "sql": """
select
  meeting_id,
  meeting_title,
  speaker,
  meeting_started_at,
  start_ms,
  coalesce(translated_text, polished_text, text) as best_text
from readable_transcript_segments
where speaker ilike %(person)s
order by meeting_started_at asc, start_ms asc
""".strip(),
    },
    {
        "id": "meeting_search",
        "category": "meeting_search",
        "title": "Search meetings by title, participant, entity, or transcript text",
        "params": {"query": "%Solana%"},
        "sql": """
select
  m.id,
  m.title,
  m.platform,
  m.status,
  m.started_at
from readable_meetings m
where
  m.title ilike %(query)s
  or exists (
    select 1
    from readable_meeting_participants p
    where p.meeting_id = m.id
      and (p.email ilike %(query)s or p.name ilike %(query)s)
  )
  or exists (
    select 1
    from readable_meeting_entities e
    where e.meeting_id = m.id
      and (e.value ilike %(query)s or e.normalized_value ilike %(query)s)
  )
  or exists (
    select 1
    from readable_transcript_segments t
    where t.meeting_id = m.id
      and (
        t.text ilike %(query)s
        or t.polished_text ilike %(query)s
        or t.translated_text ilike %(query)s
      )
  )
order by m.started_at desc nulls last
""".strip(),
    },
    {
        "id": "related_meetings",
        "category": "related",
        "title": "Find meetings related by shared entities",
        "params": {"meeting_id": "00000000-0000-0000-0000-000000000000"},
        "sql": """
with target_entities as (
  select type, normalized_value
  from readable_meeting_entities
  where meeting_id = %(meeting_id)s::uuid
)
select
  e.meeting_id,
  e.meeting_title,
  count(*) as shared_entity_count,
  array_agg(distinct e.normalized_value order by e.normalized_value) as shared_entities
from readable_meeting_entities e
join target_entities target
  on target.type = e.type
 and target.normalized_value = e.normalized_value
where e.meeting_id <> %(meeting_id)s::uuid
group by e.meeting_id, e.meeting_title
order by shared_entity_count desc, e.meeting_title asc
""".strip(),
    },
    {
        "id": "meeting_transcript_best_text",
        "category": "transcript",
        "title": "Get best available transcript text for one meeting",
        "params": {"meeting_id": "00000000-0000-0000-0000-000000000000"},
        "sql": """
select
  speaker,
  start_ms,
  end_ms,
  coalesce(translated_text, polished_text, text) as best_text
from readable_transcript_segments
where meeting_id = %(meeting_id)s::uuid
order by start_ms asc
""".strip(),
    },
]
FORBIDDEN_SQL_KEYWORDS = {
    "alter",
    "analyze",
    "begin",
    "call",
    "commit",
    "copy",
    "create",
    "delete",
    "do",
    "drop",
    "execute",
    "explain",
    "grant",
    "insert",
    "merge",
    "refresh",
    "reset",
    "revoke",
    "rollback",
    "set",
    "truncate",
    "update",
    "vacuum",
}
FORBIDDEN_SQL_TABLES = {
    "allowed_domains",
    "audit_events",
    "calendar_connections",
    "calendar_events",
    "followup_todo_states",
    "intel_searches",
    "current_completed_transcript_jobs",
    "local_recorder_device_sessions",
    "local_recorder_devices",
    "local_recording_attempts",
    "local_recordings",
    "media_assets",
    "meeting_access",
    "meeting_attendees",
    "meeting_entities",
    "meeting_library_views",
    "meeting_notes",
    "meeting_participant_timeline",
    "meeting_parts",
    "meeting_reminders",
    "meeting_share_invites",
    "meeting_speaker_changes",
    "meeting_speakers",
    "meetings",
    "oauth_accounts",
    "person_emails",
    "person_merges",
    "person_names",
    "person_profiles",
    "information_schema",
    "pg_catalog",
    "pg_class",
    "pg_namespace",
    "pg_roles",
    "pg_stat_activity",
    "pg_tables",
    "pg_user",
    "recordings",
    "team_meeting_bot_profiles",
    "team_memberships",
    "team_vocabulary_terms",
    "teams",
    "transcript_jobs",
    "transcript_segments",
    "transcript_speaker_names",
    "users",
    "vendor_webhook_events",
    "workspace_people",
}
SQL_CALL_SYNTAX_KEYWORDS = {
    "and",
    "as",
    "by",
    "case",
    "cast",
    "else",
    "exists",
    "filter",
    "from",
    "in",
    "not",
    "or",
    "over",
    "then",
    "when",
    "where",
    "window",
}
ALLOWED_SQL_FUNCTIONS = {
    "abs",
    "array_agg",
    "array_length",
    "avg",
    "bool_and",
    "bool_or",
    "btrim",
    "cardinality",
    "ceil",
    "ceiling",
    "char_length",
    "coalesce",
    "concat",
    "concat_ws",
    "count",
    "date_part",
    "date_trunc",
    "dense_rank",
    "extract",
    "first_value",
    "floor",
    "greatest",
    "json_agg",
    "json_build_object",
    "jsonb_agg",
    "jsonb_array_length",
    "jsonb_build_object",
    "lag",
    "last_value",
    "lead",
    "least",
    "left",
    "length",
    "lower",
    "ltrim",
    "max",
    "min",
    "now",
    "nullif",
    "position",
    "rank",
    "regexp_replace",
    "replace",
    "right",
    "round",
    "row_number",
    "rtrim",
    "split_part",
    "string_agg",
    "substring",
    "strpos",
    "sum",
    "to_char",
    "trim",
    "upper",
}


@dataclass(frozen=True)
class Workspace:
    email: str
    user_id: str
    team_id: str | None
    can_create_meetings: bool
    can_manage_team_meetings: bool


def _access_condition(
    workspace: Workspace,
    params: dict[str, Any],
    meeting_alias: str = "m",
    param_prefix: str = "access",
) -> str:
    conditions: list[str] = []

    user_key = f"{param_prefix}_user_id"
    params[user_key] = workspace.user_id
    conditions.append(f"{meeting_alias}.owner_user_id = %({user_key})s::uuid")

    conditions.append(_manager_condition(meeting_alias, user_key))

    conditions.append(
        f"""
        exists (
            select 1
            from meeting_access access_ma
            where access_ma.meeting_id = {meeting_alias}.id
              and access_ma.user_id = %({user_key})s::uuid
              and access_ma.revoked_at is null
        )
        """,
    )

    return f"({' or '.join(conditions)})" if conditions else "false"


def _clean(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    return value or None


def _strip_sql_literals_and_comments(sql: str) -> str:
    without_comments = re.sub(r"(--.*?$|/\*.*?\*/)", " ", sql, flags=re.M | re.S)
    return re.sub(r"'([^']|'')*'", " ", without_comments)


def _escape_psycopg_literal_percents(query: str) -> str:
    escaped: list[str] = []
    index = 0

    while index < len(query):
        match = _NAMED_PARAM.match(query, index)
        if match:
            escaped.append(match.group(0))
            index = match.end()
            continue
        if query[index] == "%":
            escaped.append("%%")
        else:
            escaped.append(query[index])
        index += 1

    return "".join(escaped)


def _contains_sql_word(sql: str, word: str) -> bool:
    return re.search(rf"\b{re.escape(word)}\b", sql) is not None


def _validate_sql_functions(comparable: str) -> None:
    if re.search(r'"([^"]|"")+"\s*\(', comparable):
        raise ValueError("Quoted SQL functions are not allowed")
    if re.search(
        r"\b[A-Za-z_][A-Za-z0-9_]*\s*\.\s*[A-Za-z_][A-Za-z0-9_]*\s*\(",
        comparable,
    ):
        raise ValueError("Schema qualified SQL functions are not allowed")

    for match in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\(", comparable):
        name = match.group(1).lower()
        if name in SQL_CALL_SYNTAX_KEYWORDS:
            continue
        if name not in ALLOWED_SQL_FUNCTIONS:
            raise ValueError(f"SQL function is not allowed: {name}")


def _sql_for_parse(sql: str) -> str:
    return _NAMED_PARAM.sub("NULL", sql)


def _validate_cte_name(name: str, seen: set[str]) -> str:
    normalized = name.strip().lower()
    if not re.fullmatch(r"[a-z_][a-z0-9_]*", normalized):
        raise ValueError(f"Invalid CTE name: {name}")
    if normalized in SAFE_SQL_CTES:
        raise ValueError(f"CTE cannot shadow readable table: {normalized}")
    if normalized in FORBIDDEN_SQL_TABLES or normalized.startswith("pg_"):
        raise ValueError(f"CTE name is not allowed: {normalized}")
    if normalized in seen:
        raise ValueError(f"Duplicate CTE name: {normalized}")
    return normalized


def _validate_table_node(table: exp.Table, allowed_relations: set[str]) -> str:
    name = (table.name or "").strip().lower()
    if not name:
        raise ValueError("Unnamed SQL relations are not allowed")
    if table.db or table.catalog:
        raise ValueError("Schema qualified SQL relations are not allowed")
    if name.startswith("pg_"):
        raise ValueError("Postgres catalog identifiers are not allowed")
    if name in FORBIDDEN_SQL_TABLES:
        raise ValueError(f"Use readable CTEs instead of physical table: {name}")
    if name not in allowed_relations:
        raise ValueError(f"SQL relation is not allowed: {name}")
    return name


def _validate_sql_relations(sql: str) -> None:
    try:
        expression = sqlglot.parse_one(_sql_for_parse(sql), read="postgres")
    except ParseError as exc:
        raise ValueError("SQL could not be parsed safely") from exc

    for with_expression in expression.find_all(exp.With):
        if with_expression.args.get("recursive"):
            raise ValueError("Recursive CTEs are not allowed")

    ctes = list(expression.find_all(exp.CTE))
    cte_names: set[str] = set()
    ordered_ctes: list[tuple[str, exp.CTE]] = []
    for cte in ctes:
        name = _validate_cte_name(cte.alias_or_name, cte_names)
        cte_names.add(name)
        ordered_ctes.append((name, cte))

    allowed_relations = set(SAFE_SQL_CTES) | cte_names
    for table in expression.find_all(exp.Table):
        _validate_table_node(table, allowed_relations)

    visible_ctes = set(SAFE_SQL_CTES)
    for cte_name, cte in ordered_ctes:
        for table in cte.this.find_all(exp.Table):
            relation_name = _validate_table_node(table, visible_ctes)
            if relation_name == cte_name:
                raise ValueError(f"CTE cannot reference itself: {cte_name}")
        visible_ctes.add(cte_name)

    for join in expression.find_all(exp.Join):
        condition = join.args.get("on")
        if not join.args.get("using") and (
            condition is None or condition.find(exp.Column) is None
        ):
            raise ValueError("Use JOIN with a column condition (ON or USING), or use EXISTS")

    # Resolve aliases and correlated subqueries on the parsed tree only.
    # Execute the original parameterized SQL, never the optimizer's output.
    try:
        qualify(expression, dialect="postgres", schema=_COLUMN_SCHEMA, infer_schema=False)
    except OptimizeError as exc:
        raise ValueError(f"{exc}. Check column names with describe_meeting_sql_table and qualify ambiguous columns.") from exc


def _validate_agent_sql(sql: str) -> str:
    cleaned = _clean(sql)
    if not cleaned:
        raise ValueError("sql is required")

    comparable = _strip_sql_literals_and_comments(cleaned).lower()
    comparable_stripped = comparable.strip()

    if ";" in comparable:
        raise ValueError("SQL must be a single statement without semicolons")
    if not (
        comparable_stripped.startswith("select")
        or comparable_stripped.startswith("with")
    ):
        raise ValueError("SQL must start with select or with")
    for keyword in FORBIDDEN_SQL_KEYWORDS:
        if _contains_sql_word(comparable, keyword):
            raise ValueError(f"SQL keyword is not allowed: {keyword}")
    for table in FORBIDDEN_SQL_TABLES:
        if _contains_sql_word(comparable, table):
            raise ValueError(
                f"Use readable CTEs instead of physical table: {table}",
            )
    _validate_sql_functions(comparable)
    _validate_sql_relations(cleaned)
    if re.search(r"\bpg_[A-Za-z0-9_]*\b", comparable):
        raise ValueError("Postgres catalog identifiers are not allowed")
    if not any(_contains_sql_word(comparable, cte) for cte in SAFE_SQL_CTES):
        raise ValueError(
            "SQL must reference at least one readable CTE: "
            + ", ".join(sorted(SAFE_SQL_CTES)),
        )
    return cleaned


def _normalize_sql_params(params: dict[str, Any] | None, sql: str = "") -> dict[str, Any]:
    if params is None:
        params = {}
    if not isinstance(params, dict):
        raise ValueError("params must be an object")

    normalized: dict[str, Any] = {}
    for key, value in params.items():
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", str(key)):
            raise ValueError(f"Invalid SQL param name: {key}")
        if str(key).startswith("sql_"):
            raise ValueError(f"SQL param name is reserved: {key}")
        normalized[str(key)] = value
    for name in _NAMED_PARAM.findall(sql):
        if name.startswith("sql_"):
            raise ValueError(f"SQL param name is reserved: {name}")
        if name not in normalized:
            raise ValueError(f"Missing SQL parameter: {name}. Supply it in params.")
    return normalized


def _current_transcript_jobs_query(meeting_scope_sql: str) -> str:
    # Match the active recording generation used by the Tape transcript route.
    return f"""
        select scope.id as meeting_id, tj.id as job_id
        from ({meeting_scope_sql}) scope
        left join lateral (
            select replacement.id, replacement.created_at, replacement.generation_id
            from transcript_jobs replacement
            where replacement.meeting_id = scope.id and replacement.mode = 'replace'
            order by replacement.created_at desc, replacement.id desc
            limit 1
        ) lr on true
        inner join transcript_jobs tj on tj.meeting_id = scope.id
        where tj.status = 'completed' and (
            tj.id = lr.id
            or (
                tj.mode = 'append' and (
                    tj.generation_id = lr.generation_id
                    or (
                        tj.generation_id is null and (
                            lr.id is null or (tj.created_at, tj.id) > (lr.created_at, lr.id)
                        )
                    )
                )
            )
        )
    """


def _manager_condition(meeting_alias: str, user_key: str) -> str:
    return f"""exists (
        select 1 from team_memberships access_membership
        where access_membership.team_id = {meeting_alias}.team_id
          and access_membership.user_id = %({user_key})s::uuid
          and access_membership.role in ('admin', 'owner')
    )"""


def _access_scope_expression(
    workspace: Workspace,
    meeting_alias: str,
    param_prefix: str,
) -> str:
    user_key = f"{param_prefix}_user_id"
    return (
        f"case when {meeting_alias}.owner_user_id = %({user_key})s::uuid "
        f"or {_manager_condition(meeting_alias, user_key)} "
        "then 'workspace' else 'shared' end"
    )


def _build_sql_tool_query(user_sql: str, access_sql: str, access_scope_sql: str) -> str:
    # PostgreSQL can estimate one current job and rescan every speaker per segment.
    # Group by job first and let meeting filters push down into the name lookup.
    return f"""
    with readable_meetings as (
        select
            m.id,
            case
                when {access_scope_sql} = 'workspace' then m.team_id
                else null::uuid
            end as team_id,
            m.title,
            m.platform::text as platform,
            m.status::text as status,
            {access_scope_sql} as access_scope,
            case
                when {access_scope_sql} = 'workspace' then m.meeting_url
                else null::text
            end as meeting_url,
            m.started_at,
            m.ended_at,
            m.created_at,
            case
                when {access_scope_sql} = 'workspace' then m.team_meeting_key
                else null::text
            end as team_meeting_key
        from meetings m
        where m.status::text <> 'cancelled'
          and {access_sql}
    ),
    current_completed_transcript_jobs as materialized (
        {_current_transcript_jobs_query("select id from readable_meetings")}
    ),
    transcript_speaker_names as (
        select
            cj.meeting_id,
            cj.job_id,
            jsonb_object_agg(
                ms.id,
                case
                    when ms.person_id is not null then app_private.speaker_name(ms.id)
                    else coalesce(ms.display_name, ms.source_label)
                end
            ) filter (where ms.id is not null) as names
        from current_completed_transcript_jobs cj
        left join meeting_speakers ms
            on ms.meeting_id = cj.meeting_id and ms.job_id = cj.job_id
        group by cj.meeting_id, cj.job_id
    ),
    readable_transcript_segments as (
        select
            rm.id as meeting_id,
            rm.title as meeting_title,
            rm.access_scope as meeting_access_scope,
            rm.started_at as meeting_started_at,
            rm.created_at as meeting_created_at,
            ts.id as segment_id,
            coalesce(sn.names ->> ts.meeting_speaker_id::text, ts.speaker) as speaker,
            ts.start_ms,
            ts.end_ms,
            ts.text,
            ts.polished_text,
            ts.translated_text,
            ts.emotion_label,
            ts.emotion_reason
        from readable_meetings rm
        inner join transcript_speaker_names sn on sn.meeting_id = rm.id
        inner join transcript_segments ts
            on ts.meeting_id = sn.meeting_id and ts.job_id = sn.job_id
    ),
    readable_meeting_entities as (
        select
            rm.id as meeting_id,
            rm.title as meeting_title,
            rm.access_scope as meeting_access_scope,
            me.id as entity_id,
            me.segment_id,
            me.type,
            me.value,
            me.normalized_value,
            me.aliases,
            me.source
        from readable_meetings rm
        inner join meeting_entities me on me.meeting_id = rm.id
        where rm.access_scope = 'workspace'
           or (
             me.type in ('organization', 'name', 'money')
             and (
               me.segment_id is not null
               or me.source in ('transcript', 'elevenlabs')
             )
           )
    ),
    readable_meeting_participants as (
        select
            rm.id as meeting_id,
            rm.title as meeting_title,
            rm.access_scope as meeting_access_scope,
            ma.email,
            null::text as name,
            'attendee' as source
        from readable_meetings rm
        inner join meeting_attendees ma on ma.meeting_id = rm.id
        where rm.access_scope = 'workspace'
        union all
        select
            rm.id as meeting_id,
            rm.title as meeting_title,
            rm.access_scope as meeting_access_scope,
            mpt.email,
            mpt.name,
            'timeline' as source
        from readable_meetings rm
        inner join meeting_participant_timeline mpt on mpt.meeting_id = rm.id
        where rm.access_scope = 'workspace'
          and (mpt.email is not null or mpt.name is not null)
    ),
    agent_query as (
        {user_sql}
    )
    select *
    from agent_query
    limit %(sql_outer_limit)s
    """
