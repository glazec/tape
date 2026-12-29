"""Run the caller-scoped SQL against a migrated, disposable local PostgreSQL database."""

import json
import os
import unittest
from uuid import uuid4

import psycopg

from meeting_sql import (
    Workspace,
    _access_condition,
    _access_scope_expression,
    _build_sql_tool_query,
    _validate_agent_sql,
)


@unittest.skipUnless(os.environ.get("MCP_TEST_DATABASE_URL"), "requires a local MCP test database")
class TranscriptHistoryTests(unittest.TestCase):
    def test_speaker_history_respects_generation_corrections_and_revocation(self):
        url = os.environ["MCP_TEST_DATABASE_URL"]
        host = psycopg.conninfo.conninfo_to_dict(url).get("host", "")
        if host not in {"127.0.0.1", "localhost", "::1"} and not host.startswith("/"):
            self.fail("MCP_TEST_DATABASE_URL must point to a local test database")

        with psycopg.connect(url) as db, db.transaction(force_rollback=True):
            team, owner, guest, person = (uuid4() for _ in range(4))
            visible, hidden, cancelled = (uuid4() for _ in range(3))
            guest_email = f"{guest}@example.invalid"
            db.execute("insert into teams(id, name) values (%s, 'Fixture')", (team,))
            for user in (owner, guest):
                db.execute("insert into users(id, auth_user_id, email) values (%s, %s, %s)",
                           (user, str(user), f"{user}@example.invalid"))
            db.execute("insert into workspace_people(id, team_id, preferred_name) values (%s, %s, 'Alex')",
                       (person, team))
            for meeting in (visible, hidden, cancelled):
                db.execute("""
                    insert into meetings(id, team_id, owner_user_id, title, platform, status)
                    values (%s, %s, %s, 'Fixture', 'zoom', %s)
                """, (meeting, team, owner, "cancelled" if meeting == cancelled else "ready"))
                if meeting != hidden:
                    db.execute("""
                        insert into meeting_access(meeting_id, user_id, role, source, source_id)
                        values (%s, %s, 'shared', 'effective', 'materialized')
                    """, (meeting, guest))

            def insert_transcript(meeting, mode, generation, hours_ago, speakers):
                job = uuid4()
                db.execute("""
                    insert into transcript_jobs(id, meeting_id, mode, status, generation_id, created_at)
                    values (%s, %s, %s, 'completed', %s, now() - %s * interval '1 hour')
                """, (job, meeting, mode, generation, hours_ago))
                db.execute("""
                    insert into transcript_segments(meeting_id, job_id, speaker, text, start_ms)
                    select %s, %s, speaker, 'Test', ordinal from unnest(%s::text[]) with ordinality s(speaker, ordinal)
                """, (meeting, job, speakers))

            old, current = uuid4(), uuid4()
            insert_transcript(hidden, "replace", None, 1, ["Private"])
            insert_transcript(cancelled, "replace", None, 1, ["Cancelled"])
            insert_transcript(visible, "replace", old, 8, ["Replaced"])
            insert_transcript(visible, "append", None, 7, ["Old legacy"])
            insert_transcript(visible, "replace", current, 5, ["Linked", "Linked", "Raw", None])
            insert_transcript(visible, "append", old, 4, ["Wrong generation"])
            insert_transcript(visible, "append", current, 3, ["Corrected"])
            insert_transcript(visible, "append", None, 2, ["Legacy", "Legacy"])
            db.execute("""
                update meeting_speakers set person_id = %s where meeting_id = %s and source_label = 'Linked'
            """, (person, visible))
            db.execute("""
                update meeting_speakers set display_name = 'Alex' where meeting_id = %s and source_label = 'Corrected'
            """, (visible,))
            db.execute("""
                update meeting_speakers set source_label = null, display_name = null
                where meeting_id = %s and source_label = 'Raw'
            """, (visible,))

            workspace = Workspace(guest_email, str(guest), None, False, False)
            params = {"sql_outer_limit": 5}
            query = _build_sql_tool_query(
                _validate_agent_sql("select speaker, count(*) as segment_count from readable_transcript_segments "
                                    "where speaker is not null group by speaker order by segment_count desc"),
                _access_condition(workspace, params, param_prefix="sql_access"),
                _access_scope_expression(workspace, "m", "sql_access"),
            )

            def read_history_as_guest():
                db.execute("set local role tape_mcp")
                claims = json.dumps({"sub": "google:fixture", "email": guest_email})
                db.execute("select set_config('request.jwt.claims', %s, true)", (claims,))
                rows = db.execute(query, params).fetchall()
                db.execute("reset role")
                return rows

            self.assertEqual(read_history_as_guest(), [("Alex", 3), ("Legacy", 2), ("Raw", 1)])
            db.execute("set local role tape_authenticated")
            db.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"sub": str(owner)}),))
            db.execute("update meeting_access set revoked_at = now() where meeting_id = %s and user_id = %s",
                       (visible, guest))
            self.assertEqual(read_history_as_guest(), [])
