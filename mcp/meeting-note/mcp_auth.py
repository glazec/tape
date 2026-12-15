"""Token verification and runtime checks for the Tape MCP server."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from typing import Any
from urllib.parse import urlparse

import jwt
from fastmcp.server.auth import AccessToken, TokenVerifier
from fastmcp.server.dependencies import get_access_token
from jwt import PyJWKClient, PyJWTError
from persistent_google_oauth import PersistentGoogleProvider as GoogleProvider

logger = logging.getLogger(__name__)

DISABLE_AUTH = os.environ.get("DISABLE_AUTH", "false").strip().lower() in {
    "1",
    "true",
    "yes",
}
APIKEY_DATABASE_URL = os.environ.get("APIKEY_DATABASE_URL", "").strip()
_apikey_pool = None
DEFAULT_MCP_HOST = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
MCP_HOST = os.environ.get("MCP_HOST", DEFAULT_MCP_HOST).strip() or DEFAULT_MCP_HOST
NEON_AUTH_ALLOWED_ALGORITHMS = {
    "RS256",
    "RS384",
    "RS512",
    "ES256",
    "ES384",
    "ES512",
    "PS256",
    "PS384",
    "PS512",
    "EdDSA",
}


def _optional_env(name: str) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or None


def _require_https_url(value: str, name: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme != "https" or not parsed.netloc:
        raise RuntimeError(f"{name} must be an https URL")
    return value


def _is_local_host(value: str) -> bool:
    parsed = urlparse(value if "://" in value else f"http://{value}")
    host = (parsed.hostname or value).lower()
    return host in {"127.0.0.1", "::1", "localhost"}


def _production_runtime_detected() -> bool:
    if os.environ.get("NODE_ENV", "").strip().lower() == "production":
        return True
    if os.environ.get("ENVIRONMENT", "").strip().lower() == "production":
        return True

    return any(
        os.environ.get(name)
        for name in (
            "VERCEL",
            "VERCEL_ENV",
            "RAILWAY_ENVIRONMENT",
            "RAILWAY_PROJECT_ID",
            "RENDER",
            "FLY_APP_NAME",
            "K_SERVICE",
        )
    )


def _validate_dev_auth_runtime() -> None:
    if _production_runtime_detected():
        raise RuntimeError("Dev auth bypass is not allowed in production runtimes")
    if not _is_local_host(MCP_HOST):
        raise RuntimeError("Dev auth bypass requires MCP_HOST to be localhost")

    for name in ("MCP_BASE_URL", "BASE_URL", "APP_BASE_URL"):
        value = _optional_env(name)
        if value and not _is_local_host(value):
            raise RuntimeError(f"Dev auth bypass requires {name} to be localhost")


def _neon_auth_jwks_url() -> str:
    jwks_url = _optional_env("NEON_AUTH_JWKS_URL")
    if jwks_url:
        if not urlparse(jwks_url).path.endswith("/.well-known/jwks.json"):
            raise RuntimeError(
                "NEON_AUTH_JWKS_URL must end with /.well-known/jwks.json",
            )
        return _require_https_url(jwks_url, "NEON_AUTH_JWKS_URL")

    base_url = _optional_env("NEON_AUTH_BASE_URL")
    if base_url:
        auth_base_url = _require_https_url(
            base_url,
            "NEON_AUTH_BASE_URL",
        ).rstrip("/")
        return f"{auth_base_url}/.well-known/jwks.json"

    raise RuntimeError(
        "NEON_AUTH_JWKS_URL or NEON_AUTH_BASE_URL is required when DISABLE_AUTH=false",
    )


def _scope_claims_to_list(claims: dict[str, Any]) -> list[str]:
    for key in ("scope", "scp"):
        value = claims.get(key)
        if isinstance(value, str):
            return [scope for scope in value.split() if scope]
        if isinstance(value, list):
            return [str(scope) for scope in value if str(scope).strip()]
    return []


def _claim_value(claims: dict[str, Any], key: str) -> str | None:
    value = claims.get(key)
    if isinstance(value, str) and value.strip():
        return value.strip()

    upstream_claims = claims.get("upstream_claims")
    if isinstance(upstream_claims, dict):
        upstream_value = upstream_claims.get(key)
        if isinstance(upstream_value, str) and upstream_value.strip():
            return upstream_value.strip()

    nested_user = claims.get("user")
    if isinstance(nested_user, dict):
        nested_value = nested_user.get(key)
        if isinstance(nested_value, str) and nested_value.strip():
            return nested_value.strip()

    return None


async def _resolve_api_key(token: str) -> dict[str, Any] | None:
    if not APIKEY_DATABASE_URL or not token.startswith("sk_mcp_"):
        return None

    try:
        import asyncpg
    except ImportError:
        logger.warning("asyncpg is required when APIKEY_DATABASE_URL is set")
        return None

    global _apikey_pool
    if _apikey_pool is None:
        try:
            _apikey_pool = await asyncpg.create_pool(
                APIKEY_DATABASE_URL,
                min_size=1,
                max_size=5,
            )
        except Exception as exc:
            logger.warning("API key DB pool failed: %s", exc)
            return None

    try:
        async with _apikey_pool.acquire() as connection:
            row = await connection.fetchrow(
                """
                UPDATE api_keys
                SET last_used_at = now()
                WHERE key_hash = $1
                  AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at > now())
                RETURNING user_sub, user_email, user_name, scopes
                """,
                hashlib.sha256(token.encode()).hexdigest(),
            )
    except Exception as exc:
        logger.warning("API key DB lookup failed: %s", exc)
        return None

    if not row:
        return None
    return {
        "sub": row["user_sub"],
        "email": row["user_email"],
        "name": row["user_name"] or "Agent",
        "scopes": row["scopes"] or [],
    }


class GoogleOrApiKeyProvider(GoogleProvider):
    """Use shared MCP API keys first and Google OAuth for other tokens."""

    async def verify_token(self, token: str) -> AccessToken | None:
        if token.startswith("sk_mcp_"):
            resolved = await _resolve_api_key(token)
            if not resolved:
                return None
            return AccessToken(
                token=token,
                client_id="api-key",
                scopes=self.required_scopes,
                expires_at=None,
                claims={
                    "sub": resolved["sub"],
                    "email": resolved["email"],
                    "name": resolved["name"],
                    "picture": None,
                },
            )
        return await super().verify_token(token)


class NeonAuthJWTVerifier(TokenVerifier):
    """Verify Neon Auth bearer JWTs with the configured JWKS and issuer."""

    def __init__(
        self,
        *,
        jwks_url: str,
        issuer: str,
        audience: str | None = None,
        base_url: str | None = None,
    ):
        super().__init__(base_url=base_url)
        self.issuer = issuer
        self.audience = audience
        self.jwks_client = PyJWKClient(jwks_url)

    async def verify_token(self, token: str) -> AccessToken | None:
        return await asyncio.to_thread(self._verify_token_sync, token)

    def _verify_token_sync(self, token: str) -> AccessToken | None:
        try:
            header = jwt.get_unverified_header(token)
            algorithm = str(header.get("alg") or "")
            if algorithm not in NEON_AUTH_ALLOWED_ALGORITHMS:
                return None

            signing_key = self.jwks_client.get_signing_key_from_jwt(token).key
            decode_kwargs: dict[str, Any] = {
                "algorithms": [algorithm],
                "issuer": self.issuer,
            }
            if self.audience:
                decode_kwargs["audience"] = self.audience

            claims = jwt.decode(token, signing_key, **decode_kwargs)
        except PyJWTError:
            return None

        client_id = (
            _claim_value(claims, "client_id")
            or _claim_value(claims, "azp")
            or _claim_value(claims, "sub")
            or _claim_value(claims, "email")
            or "neon-auth"
        )
        expires_at = claims.get("exp")
        return AccessToken(
            token=token,
            client_id=client_id,
            scopes=_scope_claims_to_list(claims),
            expires_at=int(expires_at) if isinstance(expires_at, int) else None,
            subject=_claim_value(claims, "sub"),
            claims=claims,
        )


def _mcp_base_url() -> str:
    base_url = (
        _optional_env("MCP_BASE_URL")
        or _optional_env("BASE_URL")
        or _optional_env("APP_BASE_URL")
    )
    if not base_url:
        raise RuntimeError("MCP_BASE_URL or BASE_URL is required when DISABLE_AUTH=false")
    return _require_https_url(base_url, "MCP_BASE_URL").rstrip("/")


def _current_user_claims() -> dict[str, Any]:
    if DISABLE_AUTH:
        email = os.environ.get("MCP_DEV_USER_EMAIL", "").strip()
        if not email:
            raise RuntimeError("MCP_DEV_USER_EMAIL is required when DISABLE_AUTH=true")
        return {
            "sub": os.environ.get("MCP_DEV_AUTH_USER_ID", "").strip()
            or f"dev:{email}",
            "email": email,
            "name": os.environ.get("MCP_DEV_USER_NAME", "Local MCP User"),
        }

    token = get_access_token()
    return dict(token.claims)
