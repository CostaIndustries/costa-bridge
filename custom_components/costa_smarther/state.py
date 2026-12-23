"""Lo stato del termostato, ricavato dalle risposte di Netatmo."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

MODEL = "BNS"
AWAY, FROST_GUARD, SCHEDULE = "away", "frost_guard", "schedule"
BOOST, MANUAL, OFF = "boost", "manual", "off"
# Nomi di Home Assistant e del sito a sinistra, di Netatmo a destra.
HOUSE_MODES = {AWAY: "away", FROST_GUARD: "hg", SCHEDULE: "schedule"}
ROOM_MODES = {MANUAL: "manual", BOOST: "max", FROST_GUARD: "hg", AWAY: "away", OFF: "off"}
# Con questi la stanza segue la casa.
FOLLOWS_HOUSE = ("home", "schedule", None)


@dataclass(frozen=True)
class State:
    home: str
    room: str
    house_mode: str | None
    room_mode: str | None
    temperature: float | None
    setpoint: float | None
    humidity: int | None
    heating: bool | None
    open_window: bool | None
    ends_at: datetime | None
    schedule: str | None
    schedules: dict[str, str]
    reachable: bool
    wifi: int | None
    firmware: str | None

    @property
    def overridden(self) -> bool:
        """La stanza è regolata per conto suo, qualunque cosa faccia la casa."""
        return self.room_mode not in FOLLOWS_HOUSE

    @property
    def mode(self) -> str:
        """Ciò che comanda davvero: la stanza se è regolata a parte, altrimenti la casa."""
        names, value = (
            (ROOM_MODES, self.room_mode) if self.overridden else (HOUSE_MODES, self.house_mode)
        )
        return next((name for name, theirs in names.items() if theirs == value), SCHEDULE)


def find_home(homes: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any]]:
    for home in homes:
        for module in home.get("modules", []):
            if module.get("type") == MODEL and module.get("room_id"):
                return home, module
    raise KeyError(MODEL)


def parse(home: dict[str, Any], module: dict[str, Any], status: dict[str, Any]) -> State:
    room = next(
        (room for room in status.get("rooms", []) if room["id"] == module["room_id"]),
        {"id": module["room_id"], "reachable": False},
    )
    live = next((item for item in status.get("modules", []) if item["id"] == module["id"]), {})
    # Ci sono anche i programmi di raffrescamento, con uno selezionato anche tra quelli.
    heating = [item for item in home.get("schedules", []) if item.get("type") == "therm"]
    room_mode = room.get("therm_setpoint_mode")
    ends = (
        home.get("therm_mode_endtime")
        if room_mode in FOLLOWS_HOUSE
        else room.get("therm_setpoint_end_time")
    )
    firmware = live.get("firmware_revision")
    return State(
        home=home["id"],
        room=room["id"],
        house_mode=home.get("therm_mode"),
        room_mode=room_mode,
        temperature=room.get("therm_measured_temperature"),
        setpoint=room.get("therm_setpoint_temperature"),
        humidity=room.get("humidity"),
        heating=live.get("boiler_status"),
        open_window=room.get("open_window"),
        ends_at=datetime.fromtimestamp(ends, UTC) if ends else None,
        schedule=next((item["id"] for item in heating if item.get("selected")), None),
        schedules={item["id"]: item.get("name") or item["id"] for item in heating},
        reachable=room.get("reachable") is not False and live.get("reachable") is not False,
        wifi=live.get("wifi_strength"),
        firmware=str(firmware) if firmware is not None else None,
    )
