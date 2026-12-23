"""Il termostato: letture periodiche, comandi con conferma, limiti e guasti di Netatmo.

Non conosce Home Assistant: riceve un `NetatmoApi` e avvisa chi ascolta quando qualcosa cambia.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

from .api import AccessError, LimitError, NetatmoApi, NetatmoError
from .state import BOOST, HOUSE_MODES, MANUAL, ROOM_MODES, State, find_home, parse

POLL_SECONDS = 60
MAX_PAUSE_SECONDS = 300
# Le notifiche arrivano a gruppi: una lettura vale per tutte quelle vicine.
NOTIFIED_GAP_SECONDS = 2
# Il limite è 500 l'ora: oltre questa soglia si fermano le letture periodiche, mai i comandi.
HOURLY_READS = 300
# Da qui in su le notifiche non anticipano più la lettura periodica.
HOURLY_NOTIFIED = 200
# Oltre questo tempo senza una lettura riuscita il termostato è «non raggiungibile».
STALE_SECONDS = 15 * 60
# Secondi dal comando. La prima lettura è immediata: Netatmo conferma di solito in meno di 1 s.
CONFIRM_AT = (0, 2, 5, 10, 20, 40, 60)
RETRY_SECONDS = 3
WEBHOOK_SECONDS = 3600

Goal = Callable[[State], bool]


class Thermostat:
    def __init__(self, api: NetatmoApi, record: Callable[..., None]) -> None:
        self._api = api
        self._record = record
        self._listeners: list[Callable[[], None]] = []
        self._reading = asyncio.Lock()
        self._commanding = asyncio.Lock()
        self._confirming: asyncio.Task[None] | None = None
        self._notified = asyncio.Event()
        self._read_at = 0.0
        self._failures = 0
        self._paused_until = 0.0
        self.state: State | None = None
        self.access_lost = False
        self.stale_since: datetime | None = None

    # Stato

    @property
    def available(self) -> bool:
        fresh = time.monotonic() - self._read_at < STALE_SECONDS
        return self.state is not None and self.state.reachable and fresh

    def listen(self, listener: Callable[[], None]) -> Callable[[], None]:
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    async def read(self) -> State:
        """Una lettura alla volta: una risposta vecchia non copre mai una nuova."""
        async with self._reading:
            try:
                home, module = find_home((await self._api.request("homesdata")).get("homes", []))
                answer = await self._api.request("homestatus", {"home_id": home["id"]})
                state = parse(home, module, answer["home"])
            except KeyError as error:
                incomplete = NetatmoError(f"Risposta di Netatmo senza {error}", uncertain=True)
                self._failed(incomplete)
                raise incomplete from error
            except NetatmoError as error:
                self._failed(error)
                raise
            self._failures = 0
            self._paused_until = 0.0
            self._read_at = time.monotonic()
            changed = state != self.state or self.stale_since is not None or self.access_lost
            self.state, self.stale_since, self.access_lost = state, None, False
            if changed:
                self._record("netatmo", "state", mode=state.mode, **_traced(state))
                self._notify()
            return state

    def _failed(self, error: NetatmoError) -> None:
        self._failures += 1
        pause = min(POLL_SECONDS * 2 ** (self._failures - 1), MAX_PAUSE_SECONDS)
        if isinstance(error, LimitError) and error.retry_after:
            pause = error.retry_after
        self._paused_until = time.monotonic() + pause
        self.stale_since = self.stale_since or datetime.now(UTC)
        self.access_lost = isinstance(error, AccessError)
        self._record("netatmo", "read_failed", error=str(error), pause=pause)
        self._notify()

    def _notify(self) -> None:
        for listener in list(self._listeners):
            listener()

    async def run(self) -> None:
        while True:
            await self._wait()
            crowded = self._api.last_hour >= HOURLY_READS
            if crowded or time.monotonic() < self._paused_until:
                self._record("netatmo", "read_skipped", last_hour=self._api.last_hour)
                # Anche senza letture: con il tempo i dati diventano troppo vecchi.
                self._notify()
                continue
            try:
                await self.read()
            except NetatmoError:
                continue

    def notified(self) -> None:
        """Qualcosa è cambiato: Netatmo dice che cosa, ma vale solo ciò che si rilegge."""
        self._notified.set()

    async def _wait(self) -> None:
        """Il turno periodico, anticipato da una notifica."""
        try:
            async with asyncio.timeout(POLL_SECONDS):
                await self._notified.wait()
                if self._api.last_hour >= HOURLY_NOTIFIED:
                    await asyncio.sleep(POLL_SECONDS)
                await asyncio.sleep(max(0, self._read_at + NOTIFIED_GAP_SECONDS - time.monotonic()))
        except TimeoutError:
            pass
        self._notified.clear()

    async def keep_webhook(self, url: str) -> None:
        """Netatmo può dimenticare l'indirizzo delle notifiche: si ricontrolla ogni ora."""
        while True:
            try:
                if url not in await self._api.webhooks():
                    await self._api.add_webhook(url)
                    self._record("netatmo", "webhook_added")
            except NetatmoError as error:
                # Restano le letture periodiche.
                self._record("netatmo", "webhook_failed", error=str(error))
            await asyncio.sleep(WEBHOOK_SECONDS)

    def close(self) -> None:
        if self._confirming:
            self._confirming.cancel()

    # Comandi

    async def set_temperature(self, temperature: float, until: datetime | None = None) -> None:
        """Senza scadenza vale la durata predefinita dell'app Netatmo."""

        async def send(state: State) -> None:
            await self._set_room(state, MANUAL, temperature, until)

        await self._command(
            f"temperature {temperature}",
            send,
            lambda state: state.mode == MANUAL and state.setpoint == temperature,
        )

    async def set_mode(self, mode: str, until: datetime | None = None) -> None:
        if mode == BOOST:
            await self._boost(until)
            return

        async def send(state: State) -> None:
            body = {"home_id": state.home, "mode": HOUSE_MODES[mode]}
            if until:
                body["endtime"] = int(until.timestamp())
            await self._api.request("setthermmode", body)
            # La modalità è della casa: da sola non annulla una regolazione della stanza (provato).
            if (await self.read()).overridden:
                await self._set_room(state, None)

        await self._command(f"mode {mode}", send, lambda state: state.mode == mode)

    async def _boost(self, until: datetime | None) -> None:
        async def send(state: State) -> None:
            # Ripeterlo lo spegne: Netatmo lo tratta come un interruttore.
            if (await self.read()).mode != BOOST:
                await self._set_room(state, BOOST, until=until)

        await self._command("mode boost", send, lambda state: state.mode == BOOST, repeat=False)

    async def set_schedule(self, schedule: str) -> None:
        async def send(state: State) -> None:
            body = {"home_id": state.home, "schedule_id": schedule}
            await self._api.request("switchhomeschedule", body)

        await self._command("schedule", send, lambda state: state.schedule == schedule)

    async def _set_room(
        self,
        state: State,
        mode: str | None,
        temperature: float | None = None,
        until: datetime | None = None,
    ) -> None:
        room = {"id": state.room, "therm_setpoint_mode": ROOM_MODES[mode] if mode else "home"}
        if temperature is not None:
            room["therm_setpoint_temperature"] = temperature
        if until:
            room["therm_setpoint_end_time"] = int(until.timestamp())
        await self._api.request("setstate", {"home": {"id": state.home, "rooms": [room]}})

    async def _command(
        self,
        name: str,
        send: Callable[[State], Awaitable[None]],
        goal: Goal,
        *,
        repeat: bool = True,
    ) -> None:
        """Ritorna quando Netatmo ha accettato il comando; la conferma può proseguire da sola."""
        async with self._commanding:
            if self._confirming:
                self._confirming.cancel()
            state = self.state or await self.read()
            started = time.monotonic()
            self._record("netatmo", "command", name=name)
            try:
                await send(state)
            except NetatmoError as error:
                self._record("netatmo", "command_failed", name=name, error=str(error))
                if not error.uncertain or not await self._recover(state, send, goal, repeat):
                    raise
            if not await self._confirmed(name, goal, started):
                self._confirming = asyncio.create_task(self._confirm(name, goal, started))

    async def _recover(
        self, state: State, send: Callable[[State], Awaitable[None]], goal: Goal, repeat: bool
    ) -> bool:
        """Esito incerto: prima si guarda se il comando è passato, poi si ripete, una volta."""
        await asyncio.sleep(RETRY_SECONDS)
        if goal(await self.read()):
            return True
        if repeat:
            await send(state)
        return repeat

    async def _confirmed(self, name: str, goal: Goal, started: float) -> bool:
        try:
            done = goal(await self.read())
        except NetatmoError:
            return False
        if done:
            after = round(time.monotonic() - started, 1)
            self._record("netatmo", "confirmed", name=name, after=after)
        return done

    async def _confirm(self, name: str, goal: Goal, started: float) -> None:
        for at in CONFIRM_AT[1:]:
            await asyncio.sleep(max(0, started + at - time.monotonic()))
            # In pausa per un rifiuto: insistere allungherebbe il blocco.
            if time.monotonic() >= self._paused_until and await self._confirmed(
                name, goal, started
            ):
                return
        self._record("netatmo", "unconfirmed", name=name)


def _traced(state: State) -> dict[str, object]:
    return {
        "house": state.house_mode,
        "room": state.room_mode,
        "temperature": state.temperature,
        "setpoint": state.setpoint,
        "heating": state.heating,
        "ends_at": state.ends_at,
        "reachable": state.reachable,
        "wifi": state.wifi,
    }
