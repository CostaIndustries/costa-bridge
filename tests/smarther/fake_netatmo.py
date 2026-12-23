"""Un Netatmo finto con la forma delle risposte vere: casa, stanza e programmi separati."""

from __future__ import annotations

import time
from typing import Any

SCHEDULE_TEMP = 20.5
HOUSE_TEMP = {"schedule": SCHEDULE_TEMP, "away": 12, "hg": 7}


class FakeNetatmo:
    def __init__(self) -> None:
        self.house = "schedule"
        self.house_end: int | None = None
        self.room: dict[str, Any] = {"therm_setpoint_mode": "home"}
        self.schedule = "s1"
        self.reachable = True
        self.boiler = False
        self.temperature = 20.8
        # Letture dopo un comando che mostrano ancora lo stato di prima.
        self.lag = 0
        self._old: tuple[Any, ...] | None = None
        # Errori da sollevare: per percorso, uno per richiesta. `lost`: eseguito ma senza risposta.
        self.errors: dict[str, list[Exception]] = {}
        self.lost = False
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.last_hour = 0
        self.urls: list[str] = []

    @property
    def commands(self) -> list[str]:
        return [path for path, _ in self.calls if path not in ("homesdata", "homestatus")]

    async def request(self, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        body = body or {}
        self.calls.append((path, body))
        error = self.errors[path].pop(0) if self.errors.get(path) else None
        if error and not self.lost:
            raise error
        answer = getattr(self, f"_{path}")(body)
        if error:
            raise error
        return answer

    async def webhooks(self) -> list[str]:
        self.calls.append(("webhooks", {}))
        if self.errors.get("webhooks"):
            raise self.errors["webhooks"].pop(0)
        return list(self.urls)

    async def add_webhook(self, url: str) -> None:
        self.urls.append(url)

    def _snapshot(self) -> tuple[Any, ...]:
        return self.house, self.house_end, dict(self.room), self.schedule

    def _changing(self) -> None:
        self._old, self._left = self._snapshot(), self.lag

    def _shown(self) -> tuple[Any, ...]:
        return self._old if self._old and self._left > 0 else self._snapshot()

    def _setthermmode(self, body: dict[str, Any]) -> dict[str, Any]:
        self._changing()
        self.house, self.house_end = body["mode"], body.get("endtime")
        return {}

    def _switchhomeschedule(self, body: dict[str, Any]) -> dict[str, Any]:
        self._changing()
        self.schedule = body["schedule_id"]
        return {}

    def _setstate(self, body: dict[str, Any]) -> dict[str, Any]:
        self._changing()
        sent = {key: value for key, value in body["home"]["rooms"][0].items() if key != "id"}
        # Come il vero: il Boost ripetuto si spegne.
        if sent["therm_setpoint_mode"] == "max" == self.room["therm_setpoint_mode"]:
            sent = {"therm_setpoint_mode": "home"}
        if sent["therm_setpoint_mode"] == "manual":
            sent.setdefault("therm_setpoint_end_time", int(time.time()) + 180 * 60)
        self.room = sent
        return {}

    def _homesdata(self, _body: dict[str, Any]) -> dict[str, Any]:
        house, end, _, schedule = self._shown()
        names = {"s1": "Ottimale", "s2": "Comfort"}
        return {
            "homes": [
                {"id": "altra", "modules": [{"id": "x", "type": "NAMain"}]},
                {
                    "id": "casa",
                    "therm_mode": house,
                    "therm_mode_endtime": end,
                    "modules": [{"id": "m", "type": "BNS", "room_id": "r"}],
                    "schedules": [
                        {"id": "c1", "name": "Estate", "type": "cooling", "selected": True},
                        *(
                            {"id": key, "name": name, "type": "therm", "selected": key == schedule}
                            for key, name in names.items()
                        ),
                    ],
                },
            ]
        }

    def _homestatus(self, body: dict[str, Any]) -> dict[str, Any]:
        assert body == {"home_id": "casa"}
        house, _, room, _ = self._shown()
        if self._old:
            self._left -= 1
        follows = room["therm_setpoint_mode"] == "home"
        return {
            "home": {
                "id": "casa",
                "rooms": [
                    {
                        "id": "r",
                        "reachable": self.reachable,
                        "humidity": 64,
                        "open_window": False,
                        "therm_measured_temperature": self.temperature,
                        "therm_setpoint_temperature": HOUSE_TEMP[house] if follows else None,
                        **room,
                    }
                ],
                "modules": [
                    {
                        "id": "m",
                        "type": "BNS",
                        "boiler_status": self.boiler,
                        "wifi_strength": 55,
                        "firmware_revision": 243,
                    }
                ],
            }
        }
