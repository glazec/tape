"""Validate audio upload metadata before contacting the Tape backend."""

from __future__ import annotations

from datetime import datetime, timezone
import re


def _meeting_upload_file_name(value: str) -> str:
    file_name = re.split(r"[\\/]", value.strip())[-1]
    if not file_name or len(file_name) > 512 or "." not in file_name:
        raise ValueError("file_name must include a supported audio extension")
    return file_name


def _meeting_upload_content_type(file_name: str, value: str | None) -> str:
    extension = file_name.rsplit(".", 1)[-1].lower()
    default_types = {
        "m4a": "audio/mp4",
        "mp3": "audio/mpeg",
        "webm": "audio/webm",
    }
    content_type = (value or default_types.get(extension) or "").strip().lower()
    supported_pairs = {
        ("m4a", "audio/mp4"),
        ("m4a", "audio/x-m4a"),
        ("mp3", "audio/mpeg"),
        ("webm", "audio/webm"),
    }
    if (extension, content_type) not in supported_pairs:
        raise ValueError("Recording must be MP3, M4A, or audio WebM")
    return content_type


def _meeting_upload_time(value: str) -> str:
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("meeting_time must be an ISO 8601 date and time") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("meeting_time must include a timezone offset")
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _meeting_upload_size(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("file_size_bytes must be an integer")
    if value <= 0 or value > 1_000_000_000:
        raise ValueError("Recording file must be between 1 byte and 1 GB")
    return value


def _meeting_upload_duration(value: int | None) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("duration_ms must be an integer")
    if value <= 0 or value > 7 * 24 * 60 * 60 * 1000:
        raise ValueError("duration_ms must be between 1 ms and 7 days")
    return value


def _meeting_upload_title(value: str | None) -> str | None:
    if value is None:
        return None
    title = value.strip()
    if not title or len(title) > 200:
        raise ValueError("title must contain 1 to 200 characters")
    return title
