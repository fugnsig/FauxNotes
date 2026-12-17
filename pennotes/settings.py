"""Persistent user settings (port, friendly .local name, optional passcode) in settings.json."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
from pathlib import Path
from typing import Any

from .store import APP_DIR, atomic_write_json

SETTINGS_PATH = APP_DIR / "settings.json"
DEFAULT_PORT = 8008
DEFAULT_MDNS_NAME = "notes.local"
_PBKDF2_ITERS = 200_000


def hash_pin(pin: str) -> str:
    """Hash a passcode with a random salt using PBKDF2-HMAC-SHA256."""
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, _PBKDF2_ITERS)
    return f"pbkdf2:{salt.hex()}:{digest.hex()}"


def verify_pin(pin: str, stored: str) -> bool:
    """Constant-time verification of a passcode against a stored hash."""
    if not stored or not stored.startswith("pbkdf2:"):
        return False
    parts = stored.split(":")
    if len(parts) != 3:
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    actual = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, _PBKDF2_ITERS)
    return hmac.compare_digest(actual, expected)


def load_settings(path: Path = SETTINGS_PATH) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def save_settings(
    port: int,
    mdns_name: str,
    *,
    pin_hash: str | None = None,
    start_minimised: bool | None = None,
    dev_mode: bool | None = None,
    note_pin_hash: str | None = None,
    path: Path = SETTINGS_PATH,
) -> None:
    current = load_settings(path)
    out: dict[str, Any] = {"port": int(port), "mdns_name": mdns_name}
    effective_pin = current.get("pin_hash", "") if pin_hash is None else pin_hash
    if isinstance(effective_pin, str) and effective_pin:
        out["pin_hash"] = effective_pin
    effective_min = current.get("start_minimised", False) if start_minimised is None else start_minimised
    if isinstance(effective_min, bool) and effective_min:
        out["start_minimised"] = True
    effective_dev = current.get("dev_mode", False) if dev_mode is None else dev_mode
    if isinstance(effective_dev, bool) and effective_dev:
        out["dev_mode"] = True
    effective_note_pin = current.get("note_pin_hash", "") if note_pin_hash is None else note_pin_hash
    if isinstance(effective_note_pin, str) and effective_note_pin:
        out["note_pin_hash"] = effective_note_pin
    atomic_write_json(path, out)


def default_start_minimised(path: Path = SETTINGS_PATH) -> bool:
    env = os.environ.get("START_MINIMISED", "").strip().lower()
    if env in ("1", "true", "yes", "on"):
        return True
    if env in ("0", "false", "no", "off"):
        return False
    saved = load_settings(path).get("start_minimised")
    return bool(saved) if isinstance(saved, bool) else False


def saved_dev_mode(path: Path = SETTINGS_PATH) -> bool:
    return load_settings(path).get("dev_mode") is True


def saved_pin_hash(path: Path = SETTINGS_PATH, key: str = "pin_hash") -> str:
    raw = load_settings(path).get(key)
    return raw if isinstance(raw, str) and raw.startswith("pbkdf2:") else ""


def saved_note_pin_hash(path: Path = SETTINGS_PATH) -> str:
    """The PIN that opens locked notes (separate from the Wi-Fi passcode)."""
    return saved_pin_hash(path, "note_pin_hash")


def default_port(path: Path = SETTINGS_PATH) -> int:
    raw = os.environ.get("PEN_NOTES_PORT", "").strip()
    if not raw:
        saved = load_settings(path).get("port")
        raw = str(saved) if isinstance(saved, int) and not isinstance(saved, bool) else ""
    if raw:
        try:
            port = int(raw)
            if 0 <= port <= 65535:
                return port
        except ValueError:
            pass
    return DEFAULT_PORT


def default_mdns_name(path: Path = SETTINGS_PATH) -> str:
    env = os.environ.get("PEN_NOTES_MDNS_NAME", "").strip()
    if env:
        return env
    saved = load_settings(path).get("mdns_name")
    if isinstance(saved, str) and saved.strip():
        return saved.strip()
    return DEFAULT_MDNS_NAME


def format_url(host: str, port: int) -> str:
    return f"http://{host}" if port == 80 else f"http://{host}:{port}"
