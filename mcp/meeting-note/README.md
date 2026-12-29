<p align="center">
  <img src="../../public/brand/tape-lockup.svg" alt="Tape logo" width="270">
</p>

# Tape MCP

MCP Apps clients can display cited answers with `present_meeting_answer` and review a single meeting with `get_meeting_followup`. The self contained `meetings.html` resource ships with the Python service. Deploy the matching web read route first for citation filtering. No separate UI build is required.

Use `list_meeting_todos` for team followups by meeting date, assignee and shared status.

FastMCP server for authenticated Tape access. Python 3.13 or newer is required.

Find meetings by title and date, read timestamped transcripts and saved AI followups, and look up workspace people and their saved AI profiles. See the [MCP API](../../docs/meeting-note-mcp-api.md) for tool arguments and permissions.

It exposes caller identity, a canonical authorized meeting inventory, schema discovery, common SQL templates, safe read only SQL, protected application URLs for meeting audio and images, and a backend mediated local audio upload flow. See the [complete tool and access contract](../../docs/meeting-note-mcp-api.md).

Personal notes entered in My notes on the web meeting page, including timestamp anchors, are not exposed through MCP. Browser calendar destination selection does not add a destination parameter to MCP tools. Sharing a meeting does not share personal notes.

Inline answers to personal note questions stay private with the author. MCP tools do not expose these questions, generated answers, or manually edited answers.

Local recordings use two MCP calls. `prepare_meeting_upload` returns a short lived R2 `PUT` URL and opaque completion token. After the client uploads the exact file bytes, `complete_meeting_upload` asks the Tape web backend to validate the object, create the meeting at the chosen time, and queue transcription.

When the web backend has completion email configured, recordings uploaded through MCP follow the same owner email delivery flow as other recordings. Email credentials remain on the web service; MCP clients do not select recipients. See [email setup](../../docs/setup.md#meeting-email).

Meetings restored by the web calendar background repair appear in the authorized meeting inventory as missed records. The repair checks Google Calendar events, including events never imported, without meeting records from the past 30 days and does not create recordings or transcripts.

Eligible invitations include those with at least two distinct participant emails and no meeting link or location. Historical repair exposes these as missed meetings available for recording recovery.

Transcript speaker labels resolve the current workspace preferred name or local meeting name through the authorized speaker display projection. Raw source labels remain unchanged. This requires database migration `0070_speaker_person_identity.sql`; shared readers receive display names only, without contact directory or email fields.

## Local run

```bash
uv sync
cp .env.example .env
uv run python main.py
```

For local testing only, set `DISABLE_AUTH=true`, `MCP_ALLOW_DEV_AUTH=true`, `MCP_HOST=127.0.0.1`, `MCP_DEV_USER_EMAIL`, and `MCP_DEV_AUTH_USER_ID` to an existing Tape user.

Run the MCP suite from the repository root:

```bash
npm run test:mcp
```

Set `MCP_TEST_DATABASE_URL` to a disposable, fully migrated local PostgreSQL database to include the transcript history regression. The test login must be able to seed fixtures and assume `tape_authenticated` and `tape_mcp`. The test rolls back its transaction. It checks current speaker names, replacements, appended recordings, and revoked meeting access.

## Production

Deploy the MCP and image worker as separate services in one Railway project named `tape`. This keeps the MCP OAuth volume attached to the MCP service while the stateless image worker can sleep and scale independently.

Keep `DISABLE_AUTH=false`. Configure `MCP_BASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `FASTMCP_JWT_SIGNING_KEY`, `OAUTH_STORAGE_PATH`, `NEON_AUTH_JWKS_URL`, `NEON_AUTH_ISSUER`, `DATABASE_URL`, `APP_BASE_URL`, and `MCP_BACKEND_SHARED_SECRET`. Set the same generated `MCP_BACKEND_SHARED_SECRET` on the `tape-web` service. Set `APIKEY_DATABASE_URL` to the shared Neon database containing the `api_keys` table. `DATABASE_URL` must use a login role granted `tape_mcp`, never the Neon owner role. The MCP transaction injects the verified caller claims before every read so PostgreSQL RLS independently enforces the caller boundary. Upload mutations use only the signed Tape web endpoints; the MCP database role remains read only.

Before database access, `execute_meeting_sql` checks column references, named parameters and explicit join conditions. See the [SQL tool contract](../../docs/meeting-note-mcp-api.md#execute_meeting_sql).

The database statement timeout defaults to 60 seconds (`SQL_TOOL_STATEMENT_TIMEOUT_MS=60000`). Requests to the Tape backend also default to 60 seconds (`MCP_BACKEND_TIMEOUT_SECONDS=60`).

MCP refresh credentials have no calendar expiry. Keep the OAuth volume and signing key stable across deployments. Access tokens still expire and refresh automatically; [Google](https://developers.google.com/identity/protocols/oauth2#expiration) can still revoke authorization. Valid sessions adopt this behavior on their next successful refresh; already expired sessions require one login. Web authentication separately uses app managed Better Auth with a fixed 180 day database session. Calendar authorization is independent.

Add `https://<mcp-domain>/auth/callback` to the Google OAuth client. Set `NEON_AUTH_AUDIENCE` only when Neon Auth JWTs include a known audience claim. Shared `sk_mcp_` bearer keys are resolved first. Requests without a shared key use Google OAuth, and direct bearer clients may still send a Neon Auth JWT.

## Uploads across organizations

Pass optional `team_id` to `prepare_meeting_upload` to select a workspace. If the response contains `organization_required`, ask the user to select from `organizations` and retry with that team ID. Completion uses the workspace bound to the signed upload token.

Meeting reads evaluate administrator membership against each meeting’s workspace, so membership in one organization does not grant access to another organization. Ownership and active share grants continue to apply across organizations.

## Web meeting combinations

Merge meetings and Continue recording retain independent source records. Read transcripts and media by source meeting ID. Saved followups for a combined meeting use the same readable parts as the web application.

## Intel

The Intel matching interface and private search history are available in the web application, not through an additional MCP tool. No `tape_mcp` grant is provided for `intel_searches`.
