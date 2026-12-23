"""Le notifiche di Netatmo: chi le firma e che cosa annunciano."""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any


def signed(body: str, signature: str, secret: str) -> bool:
    """HMAC-SHA256 del corpo originale con la chiave segreta dell'applicazione."""
    expected = hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected.encode(), signature.lower().encode())


def summary(body: str) -> dict[str, Any]:
    """Per la traccia: tipo di evento e nomi dei campi, mai identificativi o nomi."""
    try:
        event = json.loads(body)
    except ValueError:
        return {"type": None}
    if not isinstance(event, dict):
        return {"type": None}
    extra = event.get("extra_params")
    return {
        "type": event.get("push_type"),
        "event": event.get("event_type"),
        "fields": sorted(event),
        "extra": sorted(extra) if isinstance(extra, dict) else None,
    }
