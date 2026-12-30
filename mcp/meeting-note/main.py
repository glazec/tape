"""Tape FastMCP server for meeting reads and local audio uploads."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse
from uuid import UUID, uuid4
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request

from dotenv import load_dotenv

load_dotenv()

import ongoing_audio
import psycopg
from psycopg.rows import dict_row
from fastmcp import FastMCP
from fastmcp.apps import AppConfig
from pydantic import BaseModel, Field
from fastmcp.server.auth import AuthProvider, MultiAuth
from fastmcp.server.middleware import CallNext, Middleware, MiddlewareContext
from key_value.aio.stores.filetree import (
    FileTreeStore,
    FileTreeV1CollectionSanitizationStrategy,
    FileTreeV1KeySanitizationStrategy,
)
from key_value.aio.wrappers.encryption import FernetEncryptionWrapper

from mcp_auth import (
    DISABLE_AUTH,
    MCP_HOST,
    GoogleOrApiKeyProvider,
    NeonAuthJWTVerifier,
    _claim_value,
    _current_user_claims,
    _is_local_host,
    _mcp_base_url,
    _neon_auth_jwks_url,
    _optional_env,
    _require_https_url,
    _validate_dev_auth_runtime,
)
from meeting_sql import (
    COMMON_SQL_QUERIES,
    SAFE_SQL_CTES,
    SQL_SCHEMA,
    Workspace,
    _access_condition,
    _access_scope_expression,
    _build_sql_tool_query,
    _clean,
    _current_transcript_jobs_query,
    _escape_psycopg_literal_percents,
    _normalize_sql_params,
    _validate_agent_sql,
)
from meeting_upload import (
    _meeting_upload_content_type,
    _meeting_upload_duration,
    _meeting_upload_file_name,
    _meeting_upload_size,
    _meeting_upload_time,
    _meeting_upload_title,
)

logger = logging.getLogger(__name__)

SERVICE_NAME = "meeting-note-mcp"
MCP_ALLOW_DEV_AUTH = os.environ.get("MCP_ALLOW_DEV_AUTH", "false").strip().lower() in {
    "1",
    "true",
    "yes",
}
DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
_recorded_mcp_onboarding_emails: set[str] = set()
_shared_only_mcp_onboarding_until: dict[tuple[str, str], float] = {}
APP_BASE_URL = os.environ.get("APP_BASE_URL", "").strip().rstrip("/")
MCP_BACKEND_SHARED_SECRET = os.environ.get(
    "MCP_BACKEND_SHARED_SECRET",
    "",
).strip()
MCP_BACKEND_TIMEOUT_SECONDS = float(
    os.environ.get("MCP_BACKEND_TIMEOUT_SECONDS", "60"),
)
MCP_PORT = int(os.environ.get("PORT") or os.environ.get("MCP_PORT", "8000"))
SQL_TOOL_STATEMENT_TIMEOUT_MS = int(
    os.environ.get("SQL_TOOL_STATEMENT_TIMEOUT_MS", "60000"),
)
MCP_ONBOARDING_USAGE_TIMEOUT_SECONDS = 2.0
MCP_SHARED_ONLY_CACHE_SECONDS = 300
NEON_AUTH_ISSUER = os.environ.get("NEON_AUTH_ISSUER", "").strip()
NEON_AUTH_AUDIENCE = os.environ.get("NEON_AUTH_AUDIENCE", "").strip() or None
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET", "").strip()
FASTMCP_JWT_SIGNING_KEY = os.environ.get("FASTMCP_JWT_SIGNING_KEY", "").strip()
OAUTH_STORAGE_PATH = os.environ.get("OAUTH_STORAGE_PATH", "./oauth_data").strip()
ALLOWED_CLIENT_REDIRECT_URIS = [
    "https://antigravity.google/oauth-callback",
    "https://capy.ai/web/callbacks/mcp",
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/*",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://app.mintmcp.com/oauth/callback",
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "http://localhost:*",
    "http://127.0.0.1:*",
    "http://[::1]:*",
]


@dataclass(frozen=True)
class TapeUser:
    id: str
    auth_user_id: str
    email: str
    name: str | None


class MeetingAccessError(Exception):
    """Raised when the caller cannot read the requested meeting."""


def _oauth_client_storage() -> FernetEncryptionWrapper:
    if not FASTMCP_JWT_SIGNING_KEY:
        raise RuntimeError("FASTMCP_JWT_SIGNING_KEY is required when DISABLE_AUTH=false")

    storage_dir = Path(OAUTH_STORAGE_PATH or "./oauth_data")
    storage_dir.mkdir(parents=True, exist_ok=True)
    file_store = FileTreeStore(
        data_directory=storage_dir,
        key_sanitization_strategy=FileTreeV1KeySanitizationStrategy(storage_dir),
        collection_sanitization_strategy=FileTreeV1CollectionSanitizationStrategy(
            storage_dir,
        ),
    )
    return FernetEncryptionWrapper(
        key_value=file_store,
        source_material=FASTMCP_JWT_SIGNING_KEY,
        salt="meeting-note-mcp-oauth-storage",
        raise_on_decryption_error=False,
    )


def _build_auth_provider() -> AuthProvider | None:
    if DISABLE_AUTH:
        if not MCP_ALLOW_DEV_AUTH:
            raise RuntimeError(
                "DISABLE_AUTH=true requires MCP_ALLOW_DEV_AUTH=true and is only for local development",
            )
        _validate_dev_auth_runtime()
        return None

    if not NEON_AUTH_ISSUER:
        raise RuntimeError("NEON_AUTH_ISSUER is required when DISABLE_AUTH=false")
    if not GOOGLE_CLIENT_ID or not GOOGLE_CLIENT_SECRET:
        raise RuntimeError(
            "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required when DISABLE_AUTH=false",
        )

    base_url = _mcp_base_url()
    google_provider = GoogleOrApiKeyProvider(
        client_id=GOOGLE_CLIENT_ID,
        client_secret=GOOGLE_CLIENT_SECRET,
        base_url=base_url,
        required_scopes=[
            "openid",
            "https://www.googleapis.com/auth/userinfo.email",
            "https://www.googleapis.com/auth/userinfo.profile",
        ],
        allowed_client_redirect_uris=ALLOWED_CLIENT_REDIRECT_URIS,
        redirect_path="/auth/callback",
        client_storage=_oauth_client_storage(),
        jwt_signing_key=FASTMCP_JWT_SIGNING_KEY,
        require_authorization_consent="external",
    )
    neon_verifier = NeonAuthJWTVerifier(
        jwks_url=_neon_auth_jwks_url(),
        issuer=_require_https_url(NEON_AUTH_ISSUER, "NEON_AUTH_ISSUER"),
        audience=NEON_AUTH_AUDIENCE,
        base_url=(
            _optional_env("MCP_BASE_URL")
            or _optional_env("BASE_URL")
            or _optional_env("APP_BASE_URL")
        ),
    )
    return MultiAuth(server=google_provider, verifiers=[neon_verifier])


mcp = FastMCP(name=SERVICE_NAME, auth=_build_auth_provider())


def _current_user_id() -> str | None:
    claims = _current_user_claims()
    return _claim_value(claims, "sub") or _claim_value(claims, "email")


class MeetingBackendError(RuntimeError):
    """Raised when the Tape web backend rejects a signed MCP request."""


def _backend_endpoint(path: str) -> str:
    if not APP_BASE_URL:
        raise RuntimeError("APP_BASE_URL is required for signed Tape requests")

    parsed = urlparse(APP_BASE_URL)
    if parsed.scheme != "https" and not _is_local_host(APP_BASE_URL):
        raise RuntimeError("APP_BASE_URL must use HTTPS outside local development")

    return f"{APP_BASE_URL}/{path.lstrip('/')}"


def _mcp_backend_secret() -> str:
    if len(MCP_BACKEND_SHARED_SECRET) < 32:
        raise RuntimeError(
            "MCP_BACKEND_SHARED_SECRET must contain at least 32 characters",
        )
    return MCP_BACKEND_SHARED_SECRET


def _backend_signature(message: str) -> str:
    digest = hmac.new(
        _mcp_backend_secret().encode(),
        message.encode(),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def _post_tape_backend_sync(
    path: str,
    user: TapeUser,
    input_payload: dict[str, Any],
) -> dict[str, Any]:
    body = json.dumps(
        {
            "input": input_payload,
            "user": {
                "email": user.email,
                "id": user.auth_user_id,
                "name": user.name,
            },
        },
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode()
    request_id = str(uuid4())
    timestamp = str(int(time.time()))
    signature = _backend_signature(
        f"{request_id}.{timestamp}.{body.decode()}",
    )
    request = urllib.request.Request(
        _backend_endpoint(path),
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Tape-Mcp-Id": request_id,
            "X-Tape-Mcp-Signature": f"v1,{signature}",
            "X-Tape-Mcp-Timestamp": timestamp,
        },
    )

    try:
        with urllib.request.urlopen(
            request,
            timeout=MCP_BACKEND_TIMEOUT_SECONDS,
        ) as response:
            payload = json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        try:
            error_payload = json.loads(exc.read().decode())
            message = str(error_payload.get("error") or "Tape backend rejected request")
        except (json.JSONDecodeError, UnicodeDecodeError, AttributeError):
            message = "Tape backend rejected request"
        raise MeetingBackendError(message) from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        if isinstance(exc, urllib.error.URLError) and not isinstance(exc.reason, TimeoutError):
            raise MeetingBackendError("Tape backend is unavailable") from exc
        raise MeetingBackendError(
            "Tape backend request timed out; retry with a smaller page limit or narrower filters",
        ) from exc
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise MeetingBackendError("Tape backend returned an invalid response") from exc

    if not isinstance(payload, dict):
        raise MeetingBackendError("Tape backend returned an invalid response")

    return payload


async def _post_tape_backend(
    path: str,
    input_payload: dict[str, Any],
) -> dict[str, Any]:
    user = await _tape_user_for_current_user()
    return await asyncio.to_thread(
        _post_tape_backend_sync,
        path,
        user,
        input_payload,
    )


async def _fetch_all(
    query: str,
    params: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL is required")

    conn = await psycopg.AsyncConnection.connect(
        DATABASE_URL,
        row_factory=dict_row,
    )
    async with conn:
        async with conn.cursor() as cur:
            await cur.execute("set transaction read only")
            await cur.execute(
                f"set local statement_timeout = {SQL_TOOL_STATEMENT_TIMEOUT_MS}",
            )
            await cur.execute(
                "select set_config('request.jwt.claims', %s, true)",
                (json.dumps(_current_user_claims()),),
            )
            await cur.execute(
                _escape_psycopg_literal_percents(query),
                params or {},
            )
            rows = await cur.fetchall()
    return [dict(row) for row in rows]


async def _fetch_one(
    query: str,
    params: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    rows = await _fetch_all(query, params)
    return rows[0] if rows else None


def _normalize_email(email: str) -> str:
    return email.strip().lower()


def _email_domain(email: str) -> str:
    if "@" not in email:
        raise MeetingAccessError("Meeting Note user email must include a domain")
    return email.rsplit("@", 1)[1]


async def _workspace_for_current_user() -> Workspace:
    claims = _current_user_claims()
    auth_user_id = _claim_value(claims, "sub")
    token_email = _claim_value(claims, "email")
    if not auth_user_id:
        raise RuntimeError("Authenticated caller subject is required")
    if not token_email:
        raise RuntimeError("Authenticated caller email is required")

    return await _workspace_for_auth_user(auth_user_id, token_email)


async def _tape_user_for_current_user() -> TapeUser:
    claims = _current_user_claims()
    auth_user_id = _claim_value(claims, "sub")
    token_email = _claim_value(claims, "email")
    if not auth_user_id:
        raise RuntimeError("Authenticated caller subject is required")
    if not token_email:
        raise RuntimeError("Authenticated caller email is required")

    return await _resolve_tape_user(auth_user_id, token_email)


async def _record_mcp_onboarding_use(workspace: Workspace) -> bool:
    if not DATABASE_URL or not workspace.team_id:
        return False

    try:
        async with asyncio.timeout(MCP_ONBOARDING_USAGE_TIMEOUT_SECONDS):
            conn = await psycopg.AsyncConnection.connect(DATABASE_URL)
            async with conn:
                async with conn.cursor() as cur:
                    await cur.execute(
                        "select set_config('request.jwt.claims', %s, true)",
                        (json.dumps(_current_user_claims()),),
                    )
                    await cur.execute(
                        "select app_private.record_mcp_onboarding_use(%s::uuid)",
                        (workspace.team_id,),
                    )
        return True
    except Exception as exc:
        logger.warning("MCP onboarding usage recording failed: %s", exc)
        return False


async def _record_current_mcp_onboarding_use() -> None:
    try:
        claims = _current_user_claims()
        auth_user_id = _claim_value(claims, "sub")
        token_email = _claim_value(claims, "email")
        if not auth_user_id or not token_email:
            return

        normalized_email = _normalize_email(token_email)
        if normalized_email in _recorded_mcp_onboarding_emails:
            return

        identity = (auth_user_id, normalized_email)
        if _shared_only_mcp_onboarding_until.get(identity, 0) > time.monotonic():
            return

        _shared_only_mcp_onboarding_until.pop(identity, None)
        workspace = await _workspace_for_auth_user(auth_user_id, token_email)
        if not workspace.team_id:
            _shared_only_mcp_onboarding_until[identity] = time.monotonic() + MCP_SHARED_ONLY_CACHE_SECONDS
        elif await _record_mcp_onboarding_use(workspace):
            _recorded_mcp_onboarding_emails.add(normalized_email)
    except Exception as exc:
        logger.warning("Current MCP onboarding usage recording failed: %s", exc)


class McpOnboardingUsageMiddleware(Middleware):
    async def on_call_tool(
        self,
        context: MiddlewareContext,
        call_next: CallNext,
    ) -> Any:
        tool_name = getattr(getattr(context, "message", None), "name", "unknown")
        started_at = time.perf_counter()
        try:
            result = await call_next(context)
        except Exception as exc:
            duration_ms = round((time.perf_counter() - started_at) * 1000)
            logger.warning(
                "mcp_tool_call tool=%s status=error duration_ms=%d error_type=%s",
                tool_name,
                duration_ms,
                type(exc).__name__,
            )
            raise
        duration_ms = round((time.perf_counter() - started_at) * 1000)
        if getattr(result, "is_error", False):
            logger.warning(
                "mcp_tool_call tool=%s status=tool_error duration_ms=%d",
                tool_name,
                duration_ms,
            )
        else:
            logger.info(
                "mcp_tool_call tool=%s status=ok duration_ms=%d",
                tool_name,
                duration_ms,
            )
            try:
                async with asyncio.timeout(MCP_ONBOARDING_USAGE_TIMEOUT_SECONDS):
                    await _record_current_mcp_onboarding_use()
            except TimeoutError:
                logger.warning("MCP onboarding usage recording timed out")
        return result


mcp.add_middleware(McpOnboardingUsageMiddleware())


async def _workspace_for_auth_user(auth_user_id: str, token_email: str) -> Workspace:
    user = await _resolve_tape_user(auth_user_id, token_email)
    user_id = user.id
    user_email = user.email
    domain = _email_domain(user_email)
    matching_domains = await _fetch_all(
        """
        select team_id
        from allowed_domains
        where domain = %(domain)s
        limit 2
        """,
        {"domain": domain},
    )

    if len(matching_domains) > 1:
        membership = await _fetch_existing_membership(user_id)
        if membership:
            return _workspace_from_membership(user_email, user_id, membership)
        raise MeetingAccessError(
            "Multiple workspaces are configured for this email domain; explicit membership is required",
        )

    if matching_domains:
        return Workspace(
            email=user_email,
            user_id=user_id,
            team_id=str(matching_domains[0]["team_id"]),
            can_create_meetings=True,
            can_manage_team_meetings=False,
        )

    membership = await _fetch_existing_membership(user_id)
    if membership:
        return _workspace_from_membership(user_email, user_id, membership)

    return Workspace(
        email=user_email,
        user_id=user_id,
        team_id=None,
        can_create_meetings=False,
        can_manage_team_meetings=False,
    )


async def _resolve_tape_user(auth_user_id: str, token_email: str) -> TapeUser:
    normalized_token_email = _normalize_email(token_email)
    user = await _fetch_one(
        """
        select id, email, name, auth_user_id
        from users
        where auth_user_id = %(auth_user_id)s
        limit 1
        """,
        {"auth_user_id": auth_user_id},
    )
    if not user:
        user = await _fetch_one(
            """
            select id, email, name, auth_user_id
            from users
            where lower(email) = %(email)s
            limit 1
            """,
            {"email": normalized_token_email},
        )
    if not user:
        raise MeetingAccessError("Authenticated user is not registered in Meeting Note")

    user_id = str(user["id"])
    canonical_auth_user_id = str(user.get("auth_user_id") or "").strip()
    user_email = _normalize_email(str(user["email"] or ""))
    user_name = str(user["name"]).strip() if user.get("name") else None
    if not canonical_auth_user_id:
        raise MeetingAccessError("Meeting Note user authentication is incomplete")
    if not user_email or "@" not in user_email:
        raise MeetingAccessError("Meeting Note user email is invalid")
    if normalized_token_email != user_email:
        raise MeetingAccessError(
            "Authenticated token email does not match Meeting Note user email",
        )

    return TapeUser(
        id=user_id,
        auth_user_id=canonical_auth_user_id,
        email=user_email,
        name=user_name,
    )


async def _fetch_existing_membership(user_id: str) -> dict[str, Any] | None:
    return await _fetch_one(
        """
        select team_id, role
        from team_memberships
        where user_id = %(user_id)s::uuid
        order by created_at asc
        limit 1
        """,
        {"user_id": user_id},
    )


def _workspace_from_membership(
    user_email: str,
    user_id: str,
    membership: dict[str, Any],
) -> Workspace:
    role = str(membership["role"])
    return Workspace(
        email=user_email,
        user_id=user_id,
        team_id=str(membership["team_id"]),
        can_create_meetings=role != "external",
        can_manage_team_meetings=role in {"admin", "owner"},
    )


def _uuid(value: str, name: str = "id") -> str:
    try:
        return str(UUID(str(value)))
    except ValueError as exc:
        raise ValueError(f"{name} must be a UUID") from exc


def _meeting_reference(value: str) -> str:
    value = value.strip()
    if "://" in value:
        link = urlparse(value)
        app = urlparse(APP_BASE_URL)
        match = re.fullmatch(r"/meetings/([^/]+)/?", link.path)
        if not app.netloc or (link.scheme, link.netloc) != (app.scheme, app.netloc) or not match:
            raise ValueError("meeting_id must be a UUID or a Tape meeting link")
        value = match[1]
    return _uuid(value, "meeting_id")


def _limit(value: int, default: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(parsed, maximum))


def _offset(value: int, maximum: int = 1_000_000) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return 0
    return max(0, min(parsed, maximum))


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    return str(value)


def _json_safe(value: Any) -> Any:
    if isinstance(value, datetime):
        return _iso(value)
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, timedelta):
        return value.total_seconds()
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, list):
        return [_json_safe(item) for item in value]
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    return value


def _json_safe_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [_json_safe(row) for row in rows]


def _meeting_access_scope(row: dict[str, Any], workspace: Workspace) -> str:
    if row.get("access_scope") in {"workspace", "shared"}:
        return str(row["access_scope"])
    if str(row.get("owner_user_id")) == workspace.user_id:
        return "workspace"
    if workspace.can_manage_team_meetings and workspace.team_id and str(
        row.get("team_id"),
    ) == workspace.team_id:
        return "workspace"
    return "shared"


def _meeting_summary(
    row: dict[str, Any],
    workspace: Workspace | None = None,
) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "title": row["title"],
        "platform": row["platform"],
        "status": row["status"],
        "started_at": _iso(row.get("started_at") or row.get("created_at")),
        "ended_at": _iso(row.get("ended_at")),
        "created_at": _iso(row.get("created_at")),
        "transcript_segment_count": row.get("transcript_segment_count") or 0,
        "translated_segment_count": row.get("translated_segment_count") or 0,
        "has_audio": bool(row.get("has_audio")),
        "access_scope": _meeting_access_scope(row, workspace)
        if workspace
        else "readable",
    }


def _meeting_inventory_item(
    row: dict[str, Any],
    workspace: Workspace,
) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "title": row["title"],
        "platform": row["platform"],
        "status": row["status"],
        "started_at": _iso(row.get("started_at") or row.get("created_at")),
        "ended_at": _iso(row.get("ended_at")),
        "created_at": _iso(row.get("created_at")),
        "access_scope": _meeting_access_scope(row, workspace),
    }


async def _get_accessible_meeting(
    meeting_id: str,
    workspace: Workspace,
) -> dict[str, Any]:
    params: dict[str, Any] = {"meeting_id": _meeting_reference(meeting_id)}
    access_sql = _access_condition(workspace, params)
    meeting = await _fetch_one(
        f"""
        select
            m.id,
            m.team_id,
            m.owner_user_id,
            {_access_scope_expression(workspace, "m", "access")} as access_scope,
            m.title,
            m.platform::text as platform,
            m.status::text as status,
            m.team_meeting_key,
            m.meeting_url,
            m.started_at,
            m.ended_at,
            m.created_at,
            m.translation_status::text as translation_status,
            m.translation_error_message,
            transcript_counts.segment_count as transcript_segment_count,
            transcript_counts.translated_count as translated_segment_count,
            exists (
                select 1
                from media_assets ma
                where ma.meeting_id = m.id
                  and ma.type::text in ('audio', 'synthesized_audio')
            ) or m.recall_recording_id is not null as has_audio
        from meetings m
        cross join lateral (
            select
                count(*)::int as segment_count,
                count(*) filter (where nullif(btrim(ts.translated_text), '') is not null)::int as translated_count
            from ({_current_transcript_jobs_query("select m.id")}) cj
            inner join transcript_segments ts on ts.meeting_id = cj.meeting_id and ts.job_id = cj.job_id
        ) transcript_counts
        where m.id = %(meeting_id)s::uuid
          and m.status::text <> 'cancelled'
          and {access_sql}
        limit 1
        """,
        params,
    )
    if not meeting:
        raise MeetingAccessError("Meeting not found or not readable")
    return meeting


@mcp.tool(annotations={"readOnlyHint": True})
async def get_user_info() -> dict[str, Any]:
    """Return the authenticated MCP user."""
    claims = _current_user_claims()
    return {
        "auth_provider": (
            "disabled" if DISABLE_AUTH else "api_key_or_oauth_or_neon_auth"
        ),
        "auth_id": _claim_value(claims, "sub"),
        "email": _claim_value(claims, "email"),
        "name": _claim_value(claims, "name"),
        "auth_disabled": DISABLE_AUTH,
    }


@mcp.tool(annotations={"readOnlyHint": True})
def get_version() -> str:
    """Return the MCP server version."""
    return "0.2.0"


@mcp.tool(
    annotations={
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
async def prepare_meeting_upload(
    file_name: str,
    file_size_bytes: int,
    meeting_time: str,
    content_type: str | None = None,
    duration_ms: int | None = None,
    title: str | None = None,
    team_id: str | None = None,
) -> dict[str, Any]:
    """Prepare a local audio recording upload to Tape. Use the returned short lived PUT URL to upload the exact local file bytes with the returned Content-Type, then call complete_meeting_upload with the completion_token. meeting_time must be ISO 8601 with a timezone. Supports MP3, M4A, and audio WebM up to 1 GB. If organization_required is returned, ask the user which organization to use and retry with its team_id."""
    normalized_file_name = _meeting_upload_file_name(file_name)
    normalized_content_type = _meeting_upload_content_type(
        normalized_file_name,
        content_type,
    )
    normalized_size = _meeting_upload_size(file_size_bytes)
    normalized_time = _meeting_upload_time(meeting_time)
    normalized_duration = _meeting_upload_duration(duration_ms)
    normalized_title = _meeting_upload_title(title)

    result = await _post_tape_backend(
        "/api/mcp/uploads/prepare",
        {
            **({"teamId": _uuid(team_id, "team_id")} if team_id else {}),
            "contentType": normalized_content_type,
            **(
                {"durationMs": normalized_duration}
                if normalized_duration is not None
                else {}
            ),
            "fileName": normalized_file_name,
            "fileSizeBytes": normalized_size,
            "meetingTime": normalized_time,
            **({"title": normalized_title} if normalized_title else {}),
        },
    )
    if result.get("code") == "organization_required":
        return {
            "code": "organization_required",
            "organizations": result["organizations"],
            "instructions": "Ask the user which organization to use, then retry prepare_meeting_upload with its team_id.",
        }
    upload_url = str(result["uploadUrl"])
    completion_token = str(result["completionToken"])
    return {
        "upload_id": result.get("uploadId"),
        "upload_url": upload_url,
        "upload_method": result.get("uploadMethod", "PUT"),
        "upload_headers": result.get(
            "uploadHeaders",
            {"Content-Type": normalized_content_type},
        ),
        "expires_at": result.get("expiresAt"),
        "completion_token": completion_token,
        "next_tool": "complete_meeting_upload",
        "instructions": [
            "Upload the exact local file bytes to upload_url before it expires.",
            "Use HTTP PUT and the exact Content-Type in upload_headers.",
            "After a successful upload, call complete_meeting_upload with completion_token.",
        ],
    }


@mcp.tool(
    annotations={
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
async def complete_meeting_upload(completion_token: str) -> dict[str, Any]:
    """Complete a prepared local recording upload. Tape validates the uploaded object, creates the meeting at the prepared time, and queues transcription. Repeating the same completion is safe and returns the same meeting."""
    token = completion_token.strip()
    if not token or len(token) > 4096:
        raise ValueError("completion_token is invalid")

    result = await _post_tape_backend(
        "/api/mcp/uploads/complete",
        {"completionToken": token},
    )
    meeting_id = _uuid(str(result["meetingId"]), "meeting_id")
    return {
        "meeting_id": meeting_id,
        "status": result.get("status", "processing"),
        "queued": bool(result.get("queued", True)),
        "dispatch_delayed": bool(result.get("delayedCount")),
        "already_completed": bool(result.get("existing")),
        "meeting_url": (
            f"{APP_BASE_URL}/meetings/{meeting_id}" if APP_BASE_URL else None
        ),
    }


@mcp.tool(annotations={"readOnlyHint": True})
def list_meeting_sql_schema() -> dict[str, Any]:
    """List the safe SQL tables available to execute_meeting_sql."""
    return {
        "tables": [
            {
                "name": name,
                "description": schema["description"],
                "column_count": len(schema["columns"]),
            }
            for name, schema in SQL_SCHEMA.items()
        ],
        "notes": [
            "All tables are caller scoped and exclude cancelled meetings.",
            "Use describe_meeting_sql_table for columns.",
            "Use list_common_meeting_queries for copy ready query templates.",
            "Filter readable_transcript_segments by meeting_id or meeting_started_at whenever possible, and prefer get_meeting_transcript when reading a single meeting.",
        ],
    }


@mcp.tool(annotations={"readOnlyHint": True})
def describe_meeting_sql_table(table_name: str) -> dict[str, Any]:
    """Describe one safe SQL table for execute_meeting_sql."""
    normalized_name = table_name.strip().lower()
    schema = SQL_SCHEMA.get(normalized_name)
    if not schema:
        return {
            "error": "Unknown table",
            "table_name": table_name,
            "available_tables": sorted(SQL_SCHEMA),
        }
    return {
        "name": normalized_name,
        "description": schema["description"],
        "columns": schema["columns"],
    }


@mcp.tool(annotations={"readOnlyHint": True})
def list_common_meeting_queries(category: str | None = None) -> dict[str, Any]:
    """Return common execute_meeting_sql query templates and their params."""
    normalized_category = category.strip().lower() if category else None
    queries = [
        query
        for query in COMMON_SQL_QUERIES
        if not normalized_category or query["category"] == normalized_category
    ]
    return {
        "queries": queries,
        "categories": sorted({query["category"] for query in COMMON_SQL_QUERIES}),
    }


@mcp.tool(annotations={"readOnlyHint": True})
async def list_accessible_meetings(
    limit: int = 100,
    offset: int = 0,
    title: str | None = None,
    started_after: datetime | None = None,
    started_before: datetime | None = None,
) -> dict[str, Any]:
    """List authorized meetings. To find a past meeting, use a title substring or an inclusive start and exclusive end with timezone offsets. Recent and ongoing meetings come first, followed by upcoming meetings soonest first."""
    title = _clean(title)
    for boundary in (started_after, started_before):
        if boundary is not None and boundary.utcoffset() is None:
            raise ValueError("Meeting date filters must include a timezone offset")
    workspace = await _workspace_for_current_user()
    query_params: dict[str, Any] = {
        "inventory_limit": _limit(limit, 100, 500),
        "inventory_offset": _offset(offset),
        "inventory_title": title,
        "inventory_started_after": started_after,
        "inventory_started_before": started_before,
    }
    access_sql = _access_condition(
        workspace,
        query_params,
        meeting_alias="m",
        param_prefix="inventory_access",
    )
    rows = await _fetch_all(
        f"""
        with accessible_meetings as (
            select
                m.id,
                m.team_id,
                m.owner_user_id,
                {_access_scope_expression(workspace, "m", "inventory_access")} as access_scope,
                m.title,
                m.platform::text as platform,
                m.status::text as status,
                m.started_at,
                m.ended_at,
                m.created_at,
                case when coalesce(m.started_at, m.created_at) > now()
                     then coalesce(m.started_at, m.created_at) end as upcoming_at
            from meetings m
            where m.status::text <> 'cancelled'
              and {access_sql}
              and (%(inventory_title)s::text is null or
                   strpos(lower(m.title), lower(%(inventory_title)s::text)) > 0)
              and (%(inventory_started_after)s::timestamptz is null or
                   coalesce(m.started_at, m.created_at) >= %(inventory_started_after)s)
              and (%(inventory_started_before)s::timestamptz is null or
                   coalesce(m.started_at, m.created_at) < %(inventory_started_before)s)
        )
        select
            page.*,
            inventory.total_count
        from (
            select count(*)::int as total_count
            from accessible_meetings
        ) inventory
        left join lateral (
            select *
            from accessible_meetings
            order by upcoming_at asc nulls first, coalesce(started_at, created_at) desc, id
            limit %(inventory_limit)s
            offset %(inventory_offset)s
        ) page on true
        order by page.upcoming_at asc nulls first, coalesce(page.started_at, page.created_at) desc, page.id
        """,
        query_params,
    )
    total_count = int(rows[0]["total_count"]) if rows else 0
    meeting_rows = [row for row in rows if row.get("id") is not None]
    normalized_limit = query_params["inventory_limit"]
    normalized_offset = query_params["inventory_offset"]

    return {
        "meetings": [
            _meeting_inventory_item(row, workspace) for row in meeting_rows
        ],
        "returned_count": len(meeting_rows),
        "total_count": total_count,
        "limit": normalized_limit,
        "offset": normalized_offset,
        "has_more": normalized_offset + len(meeting_rows) < total_count,
        "scope_note": (
            "This page and total count reflect the supplied inventory filters."
            if any(value is not None for value in (title, started_after, started_before))
            else "This is the caller's full authorized inventory page."
        ),
    }


@mcp.tool(annotations={"readOnlyHint": True})
async def get_meeting_transcript(
    meeting_id: str,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    """Read timestamped transcript segments for a Tape meeting UUID or link. Follow next_offset to read the rest. Segment IDs and start_ms can be used for citations."""
    return await _post_tape_backend(
        "api/mcp/read",
        {
            "operation": "transcript",
            "meetingId": _meeting_reference(meeting_id),
            "limit": _limit(limit, 50, 100),
            "offset": _offset(offset),
        },
    )


@mcp.tool(annotations={"readOnlyHint": True})
async def get_ongoing_meeting_transcript(meeting_id: str) -> dict[str, Any]:
    """Transcribe captured audio so far for an ongoing Tape meeting UUID or link. Reuses earlier results. For the saved final transcript use get_meeting_transcript."""
    meeting_id = _meeting_reference(meeting_id)
    access = await _post_tape_backend(
        "api/mcp/read", {"operation": "ongoing_transcript", "meetingId": meeting_id},
    )
    sources = [ongoing_audio.source_file("meeting", meeting_id)]
    if access.get("bot_id"):
        try:
            sources.append(ongoing_audio.source_file("bot", access["bot_id"]))
        except ValueError:
            pass  # Historical meetings can have non-UUID provider identifiers.
    # Prefer the bot if both the bot and a desktop recorded the same conversation.
    segments = []
    for source in reversed(sources):
        segments = await ongoing_audio.transcribe_pending_audio_and_read_excerpts(source)
        if segments:
            break
    return {"meeting": access["meeting"], "segments": segments,
            "status": "available" if segments else "no_buffered_audio"}


MEETING_APP = "ui://tape/meetings.html"


@mcp.resource(MEETING_APP, app=AppConfig(prefers_border=True))
def meeting_app() -> str:
    return Path(__file__).with_name("meetings.html").read_text(encoding="utf-8")


@mcp.tool(app=AppConfig(resource_uri=MEETING_APP), annotations={"readOnlyHint": True})
async def get_meeting_followup(meeting_id: str) -> dict[str, Any]:
    """Review saved actions, research questions and transcript citations for one accessible Tape meeting UUID or link. Returns null followup when unavailable."""
    reference = _meeting_reference(meeting_id)
    result = await _post_tape_backend(
        "api/mcp/read",
        {"operation": "followup", "meetingId": reference},
    )
    return {**result, "web_url": _backend_endpoint(f"meetings/{reference}")}


class MeetingCitation(BaseModel):
    meeting_id: UUID
    segment_ids: list[UUID] = Field(min_length=1, max_length=4)


@mcp.tool(app=AppConfig(resource_uri=MEETING_APP), annotations={"readOnlyHint": True})
async def present_meeting_answer(
    citations: list[MeetingCitation],
    answer: str = "",
) -> dict[str, Any]:
    """Present a cross-meeting conclusion after searching Tape with execute_meeting_sql or get_meeting_transcript. Cite each meeting once in order as [1], [2], etc. Supply 1 to 8 meetings with real segment IDs. Never include private notes. Tape reloads the original quotes. Omit answer to show matching evidence alone when no conclusion is supported."""
    if not 1 <= len(citations) <= 8 or len({c.meeting_id for c in citations}) != len(citations):
        raise ValueError("Cite 1 to 8 distinct meetings")
    answer = answer.strip()
    if answer and (len(answer) > 4000 or set(re.findall(r"\[(\d+)\]", answer)) != {
        str(i) for i in range(1, len(citations) + 1)
    }):
        raise ValueError("Use up to 4000 characters and reference every meeting as [1], [2], etc.")

    user = await _tape_user_for_current_user()

    async def load(citation: MeetingCitation) -> dict[str, Any]:
        reference = str(citation.meeting_id)
        ids = [str(segment) for segment in citation.segment_ids]
        result = await asyncio.to_thread(_post_tape_backend_sync, "api/mcp/read", user, {
            "operation": "transcript", "meetingId": reference, "segmentIds": ids,
            "limit": len(ids), "offset": 0,
        })
        if {s["id"] for s in result["segments"]} != set(ids):
            raise ValueError("Citation unavailable. Search again for current transcript segments.")
        return {
            "meeting": result["meeting"],
            "web_url": _backend_endpoint(f"meetings/{reference}"),
            "evidence": [
                {"segmentId": s["id"], "quote": s["text"], "speaker": s["speaker"], "startMs": s["start_ms"]}
                for s in result["segments"]
            ],
        }

    return {"answer": answer, "citations": await asyncio.gather(*(load(c) for c in citations))}


@mcp.tool(annotations={"readOnlyHint": True})
async def list_meeting_todos(
    start_date: date | None = None,
    end_date: date | None = None,
    status: Literal["todo", "done", "cancelled"] | None = None,
    assignee: str | None = None,
    meeting_id: str | None = None,
    limit: int = 10,
    offset: int = 0,
) -> dict[str, Any]:
    """Find team followups by inclusive UTC meeting dates, shared status and exact speaker name (case insensitive). For outstanding work use status=todo. Each page scans up to limit meetings. Follow next_offset even on an empty page."""
    if start_date and end_date and start_date > end_date:
        raise ValueError("start_date must be on or before end_date")
    return await _post_tape_backend("api/mcp/read", {
        "operation": "todos", "start": start_date.isoformat() if start_date else None,
        "end": end_date.isoformat() if end_date else None, "status": status,
        "assignee": _clean(assignee), "meetingId": _meeting_reference(meeting_id) if meeting_id else None,
        "limit": _limit(limit, 10, 25), "offset": _offset(offset),
    })


@mcp.tool(annotations={"readOnlyHint": True})
async def search_people(query: str, limit: int = 10) -> dict[str, Any]:
    """Find existing Tape people by name, alternate name, or exact email in workspaces where you are an internal member. Use the returned person ID with get_person_profile."""
    return await _post_tape_backend(
        "api/mcp/read",
        {"operation": "search_people", "query": query.strip(), "limit": _limit(limit, 10, 25)},
    )


@mcp.tool(annotations={"readOnlyHint": True})
async def get_person_profile(person_id: str) -> dict[str, Any]:
    """Read an existing Tape person and their saved AI profile with meeting citations. Use search_people to resolve the identity first."""
    return await _post_tape_backend(
        "api/mcp/read",
        {"operation": "person_profile", "personId": _uuid(person_id, "person_id")},
    )


@mcp.tool(annotations={"readOnlyHint": True})
async def get_meeting_audio(meeting_id: str) -> dict[str, Any]:
    """Return the protected app audio route for one readable meeting UUID or link. The tool returns a URL, not audio bytes."""
    workspace = await _workspace_for_current_user()
    meeting = await _get_accessible_meeting(meeting_id, workspace)

    if not meeting.get("has_audio"):
        result = {
            "available": False,
            "reason": "Meeting has no stored audio or Recall recording.",
        }
    elif APP_BASE_URL:
        result = {
            "available": True,
            "source": "app_route",
            "url_type": "authenticated_app_route",
            "audio_url": f"{APP_BASE_URL}/api/meetings/{meeting['id']}/audio?download=1",
            "requires_app_session": True,
        }
    else:
        result = {
            "available": False,
            "reason": "APP_BASE_URL is required so MCP audio uses the authenticated app route.",
        }

    return {
        "meeting": _meeting_summary(meeting, workspace),
        **result,
    }


def _meeting_images_payload(
    meeting_id: str,
    rows: list[dict[str, Any]],
) -> dict[str, Any]:
    if not APP_BASE_URL:
        return {
            "available": False,
            "reason": "APP_BASE_URL is required so MCP images use the authenticated app route.",
        }
    return {
        "available": bool(rows),
        "image_count": len(rows),
        "url_type": "authenticated_app_route",
        "requires_app_session": True,
        "images": [
            {
                "id": str(row["id"]),
                "mime_type": row.get("mime_type"),
                "timestamp_ms": row.get("timestamp_ms"),
                "captured_at": _iso(row.get("captured_at")),
                "url": f"{APP_BASE_URL}/api/meetings/{meeting_id}/images/{row['id']}",
            }
            for row in rows
        ],
    }


@mcp.tool(annotations={"readOnlyHint": True})
async def get_meeting_images(meeting_id: str) -> dict[str, Any]:
    """List captured meeting images (screenshots and video frames) for one readable meeting UUID or link with transcript timestamps. The tool returns protected app route URLs, not image bytes."""
    workspace = await _workspace_for_current_user()
    meeting = await _get_accessible_meeting(meeting_id, workspace)
    rows = await _fetch_all(
        """
        select ma.id, ma.mime_type, ma.timestamp_ms, ma.captured_at
        from media_assets ma
        where ma.meeting_id = %(meeting_id)s::uuid
          and ma.type::text in ('screenshot', 'video_frame')
        order by ma.timestamp_ms asc nulls last, ma.created_at asc
        """,
        {"meeting_id": str(meeting["id"])},
    )
    result = _meeting_images_payload(str(meeting["id"]), rows)

    return {
        "meeting": _meeting_summary(meeting, workspace),
        **result,
    }


@mcp.tool(annotations={"readOnlyHint": True})
async def execute_meeting_sql(
    sql: str,
    params: dict[str, Any] | None = None,
    limit: int = 100,
) -> dict[str, Any]:
    """Execute read only SQL over caller scoped CTEs: readable_meetings, readable_transcript_segments, readable_meeting_entities, readable_meeting_participants. Filter by meeting_id or meeting_started_at on large transcript scans, and prefer list_accessible_meetings or get_meeting_transcript for single-meeting reads. For cross-meeting answers select meeting_id and segment_id from readable_transcript_segments, then use present_meeting_answer."""
    user_sql = _validate_agent_sql(sql)
    query_params = _normalize_sql_params(params, user_sql)
    workspace = await _workspace_for_current_user()
    query_params["sql_outer_limit"] = _limit(limit, 100, 500)
    access_sql = _access_condition(
        workspace,
        query_params,
        meeting_alias="m",
        param_prefix="sql_access",
    )
    access_scope_sql = _access_scope_expression(
        workspace,
        meeting_alias="m",
        param_prefix="sql_access",
    )
    try:
        rows = await _fetch_all(
            _build_sql_tool_query(user_sql, access_sql, access_scope_sql),
            query_params,
        )
    except psycopg.errors.QueryCanceled as exc:
        raise TimeoutError(
            f"SQL query timed out after {SQL_TOOL_STATEMENT_TIMEOUT_MS}ms. "
            "Do not retry the identical query: narrow it by filtering on meeting_id "
            "or meeting_started_at, use EXISTS instead of multi-table joins across "
            "transcripts/entities/participants, or use list_accessible_meetings and "
            "get_meeting_transcript.",
        ) from exc

    return {
        "rows": _json_safe_rows(rows),
        "row_count": len(rows),
        "limit": query_params["sql_outer_limit"],
        "safe_ctes": sorted(SAFE_SQL_CTES),
        "scope_note": (
            "row_count is the number of rows matched by this SQL query, not the "
            "caller's total readable meeting count. Use list_accessible_meetings "
            "for the complete authorized inventory."
        ),
    }


if __name__ == "__main__":
    import uvicorn
    from contextlib import asynccontextmanager
    from starlette.routing import WebSocketRoute

    app = mcp.http_app(stateless_http=True)
    for path in ("/audio/recall/", "/audio/recall"):
        app.router.routes.insert(0, WebSocketRoute(path, ongoing_audio.receive_audio))
    original_lifespan = app.router.lifespan_context

    async def cleanup():
        while True:
            ongoing_audio.expire_buffers()
            await asyncio.sleep(600)

    @asynccontextmanager
    async def lifespan(app):
        async with original_lifespan(app) as state:
            task = asyncio.create_task(cleanup())
            try:
                yield state
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    app.router.lifespan_context = lifespan
    uvicorn.run(app, port=MCP_PORT, host=MCP_HOST, proxy_headers=True,
                forwarded_allow_ips="*", log_level="warning", access_log=False)
