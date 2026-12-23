"""Diagnostica scaricabile da Home Assistant: come va il collegamento, senza indirizzi."""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant

from . import LampEntry


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: LampEntry
) -> dict[str, Any]:
    link = entry.runtime_data
    stats = vars(link.stats) | {
        "connect_seconds": list(link.stats.connect_seconds),
        "confirm_seconds": list(link.stats.confirm_seconds),
    }
    return {"available": link.available, "state": vars(link.state), "stats": stats}
