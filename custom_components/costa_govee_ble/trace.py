"""Traccia di ogni segnale nel database locale, per capire dopo che cosa è successo.

Il file è lo stesso del bridge (`costa_bridge/src/trace.ts`, stesso schema): `/share` è l'unica
cartella che Home Assistant e l'add-on vedono entrambi. Si spegne dalle opzioni dell'add-on.
Un guasto della traccia non deve mai fermare una lampada.
"""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
from collections.abc import Mapping
from contextlib import closing
from pathlib import Path
from typing import Any

from homeassistant.const import EVENT_CALL_SERVICE, EVENT_STATE_CHANGED
from homeassistant.core import Event, EventStateChangedData, HomeAssistant, callback

_LOGGER = logging.getLogger(__name__)

TRACE_DB = Path("/share/costa/trace.db")
# Scritture a gruppi: una alla volta consumerebbero la microSD.
FLUSH_SECONDS = 5
PRUNE_SECONDS = 3600
KEEP_DAYS = 14
KEEP_ROWS = 4_000_000
MAX_WAITING = 10_000
LIGHT_ATTRIBUTES = ("brightness", "color_mode", "color_temp_kelvin", "rgb_color")

SCHEMA = """
CREATE TABLE IF NOT EXISTS trace (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL,
  device TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS trace_ts ON trace (ts);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


def trace_lights(hass: HomeAssistant, trace: Trace) -> None:
    """Annota ogni comando e ogni cambio di stato delle luci di casa, chiunque li provochi."""

    @callback
    def called(event: Event) -> None:
        trace.record(
            "light",
            "call",
            source="ha",
            service=event.data["service"],
            data=event.data["service_data"],
            context=event.context.id,
            user=event.context.user_id,
        )

    @callback
    def changed(event: Event[EventStateChangedData]) -> None:
        state = event.data["new_state"]
        trace.record(
            event.data["entity_id"],
            "state",
            source="ha",
            state=state and state.state,
            attributes=state and {key: state.attributes.get(key) for key in LIGHT_ATTRIBUTES},
            context=event.context.id,
        )

    @callback
    def is_light(data: Mapping[str, Any]) -> bool:
        return data.get("domain") == "light" or data.get("entity_id", "").startswith("light.")

    hass.bus.async_listen(EVENT_CALL_SERVICE, called, event_filter=is_light)
    hass.bus.async_listen(EVENT_STATE_CHANGED, changed, event_filter=is_light)


class Trace:
    def __init__(self, path: Path = TRACE_DB) -> None:
        self._path = path
        self._waiting: list[tuple[int, str, str, str, str]] = []
        self._pruned = 0.0
        self._broken = False

    def record(self, device: str, kind: str, source: str = "govee", **data: Any) -> None:
        if len(self._waiting) < MAX_WAITING:
            row = (int(time.time() * 1000), source, device, kind, json.dumps(data, default=str))
            self._waiting.append(row)

    async def run(self) -> None:
        try:
            while True:
                await asyncio.sleep(FLUSH_SECONDS)
                await asyncio.to_thread(self.flush)
        finally:
            # Alla chiusura restano pochi secondi di segnali: si salvano subito.
            self.flush()

    def flush(self) -> None:
        rows, self._waiting = self._waiting, []
        if not rows:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(self._path, timeout=5)) as db, db:
                db.execute("PRAGMA journal_mode = WAL")
                db.executescript(SCHEMA)
                off = db.execute("SELECT 1 FROM settings WHERE key = 'trace' AND value = 'off'")
                if off.fetchone():
                    return
                db.executemany(
                    "INSERT INTO trace (ts, source, device, kind, data) VALUES (?, ?, ?, ?, ?)",
                    rows,
                )
                if time.monotonic() - self._pruned > PRUNE_SECONDS or not self._pruned:
                    self._pruned = time.monotonic()
                    oldest = int((time.time() - KEEP_DAYS * 86_400) * 1000)
                    db.execute("DELETE FROM trace WHERE ts < ?", (oldest,))
                    db.execute(
                        "DELETE FROM trace WHERE id <= (SELECT max(id) FROM trace) - ?",
                        (KEEP_ROWS,),
                    )
            self._broken = False
        except (sqlite3.Error, OSError) as error:
            if not self._broken:
                _LOGGER.warning("Traccia non salvata: %s", error)
            self._broken = True
