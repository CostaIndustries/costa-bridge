"""Il collegamento con una lampada: tenerlo aperto, e non dire «fatto» senza averlo riletto.

Non dipende da Home Assistant né dalla libreria Bluetooth: si prova con una lampada finta.
Conta il risultato, non la velocità: tempi larghi, due letture concordi, più tentativi.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from typing import Any, Protocol

from . import protocol
from .protocol import Rgb

_LOGGER = logging.getLogger(__name__)


class LinkError(Exception):
    """Il collegamento non si apre o si è interrotto."""


class LampAbsent(LinkError):
    """La lampada non si annuncia: senza corrente, lontana, o collegata ad altri."""


class CommandFailed(Exception):
    """La lampada non ha confermato lo stato chiesto."""


class Client(Protocol):
    """Un collegamento aperto. `write` alza LinkError se è caduto."""

    async def write(self, message: bytes) -> None: ...
    async def close(self) -> None: ...


type Connect = Callable[[Callable[[bytes], None], Callable[[], None]], Awaitable[Client]]


class Record(Protocol):
    """Annota un segnale nella traccia."""

    def __call__(self, kind: str, **data: Any) -> None: ...


@dataclass(frozen=True)
class Timing:
    """Secondi."""

    # Misurato: dopo 10 s senza messaggi è la lampada a chiudere (codice 0x13). L'app usa 2 s.
    beat: float = 2
    full_every: int = 5  # controlli fra una lettura completa e l'altra
    reply: float = 3  # attesa di una risposta
    lost: float = 45  # silenzio oltre il quale la lampada è irraggiungibile
    absent: float = 5  # fra due ricerche di una lampada che non si annuncia
    backoff: tuple[float, ...] = (3, 10, 20, 40, 60)  # dopo collegamenti falliti
    gap: float = 0.5  # fra due messaggi
    settle: float = 1  # dal comando alla prima rilettura, e fra le riletture
    verify: float = 10  # attesa che la lampada dichiari il valore nuovo
    attempts: int = 4
    command: float = 90  # durata massima di un comando, attesa del collegamento compresa


@dataclass(frozen=True)
class Target:
    """Lo stato voluto. Ciò che è `None` resta com'è."""

    on: bool
    brightness: int | None = None  # 1-100
    rgb: Rgb | None = None
    kelvin: int | None = None
    tint: Rgb = (255, 255, 255)

    def messages(self) -> list[bytes]:
        if not self.on:
            return [protocol.set_power(False)]
        # «Accendi» sempre: ciò che crediamo della lampada può essere vecchio.
        messages = [protocol.set_power(True)]
        if self.brightness is not None:
            messages.append(protocol.set_brightness(self.brightness))
        if self.kelvin is not None:
            messages.append(protocol.set_kelvin(self.kelvin, self.tint))
        elif self.rgb is not None:
            messages.append(protocol.set_rgb(self.rgb))
        return messages


@dataclass(frozen=True)
class State:
    """Ciò che la lampada ha dichiarato; `None` se non lo ha ancora fatto."""

    on: bool | None = None
    brightness: int | None = None
    color: int | Rgb | None = None  # kelvin oppure RGB

    def matches(self, target: Target) -> bool:
        if self.on is not target.on:
            return False
        if not target.on:
            return True
        return (
            target.brightness is None or _near(self.brightness, target.brightness, 1)
        ) and self._has_color(target)

    def _has_color(self, target: Target) -> bool:
        if target.kelvin is not None:
            return _near(self.color, target.kelvin, 50)
        if target.rgb is None:
            return True
        return isinstance(self.color, tuple) and all(
            _near(*pair, 3) for pair in zip(self.color, target.rgb, strict=True)
        )


def _near(value: object, wanted: int, slack: int) -> bool:
    return isinstance(value, int) and abs(value - wanted) <= slack


@dataclass
class Stats:
    """Per capire dal vero come va il collegamento. Solo conteggi e durate."""

    connect_attempts: int = 0
    connect_failures: int = 0
    connect_seconds: deque[float] = field(default_factory=lambda: deque(maxlen=50))
    drops: int = 0
    missed_replies: int = 0
    commands: int = 0
    commands_repeated: int = 0
    commands_failed: int = 0
    confirm_seconds: deque[float] = field(default_factory=lambda: deque(maxlen=50))


class LampLink:
    def __init__(
        self,
        connect: Connect,
        record: Record,
        timing: Timing = Timing(),
    ) -> None:
        # Chiamata a ogni cambio di stato o raggiungibilità; la imposta chi mostra la lampada.
        self.on_change: Callable[[], None] = lambda: None
        self.state = State()
        self.available = False
        self.stats = Stats()
        self._open = connect
        self._record = record
        self._time = timing
        self._client: Client | None = None
        self._connected = asyncio.Event()
        self._dropped = asyncio.Event()
        self._replied = asyncio.Event()
        self._answers: set[int] = set()
        self._asking = asyncio.Lock()
        self._commands = asyncio.Lock()
        self._silence: asyncio.TimerHandle | None = None

    # --- collegamento -------------------------------------------------------------------------

    async def run(self) -> None:
        """Tiene aperto il collegamento finché l'attività non viene annullata."""
        try:
            while True:
                try:
                    await self._keep_open()
                except Exception as error:
                    # Un errore imprevisto non deve lasciare la lampada scollegata per sempre.
                    _LOGGER.exception("Collegamento interrotto da un errore imprevisto")
                    self._record("crashed", error=repr(error))
                    await asyncio.sleep(self._time.backoff[-1])
        finally:
            if self._silence:
                self._silence.cancel()

    async def _keep_open(self) -> None:
        failures = 0
        while True:
            started = time.monotonic()
            self._dropped = asyncio.Event()
            self.stats.connect_attempts += 1
            try:
                client = await self._open(self._received, self._dropped.set)
            except LampAbsent:
                self.stats.connect_failures += 1
                self._record("absent")
                await asyncio.sleep(self._time.absent)
                continue
            except LinkError as error:
                self.stats.connect_failures += 1
                _LOGGER.debug("Collegamento non riuscito: %s", error)
                seconds = round(time.monotonic() - started, 1)
                self._record("connect_failed", error=str(error), seconds=seconds)
                await self._back_off(failures)
                failures += 1
                continue
            self.stats.connect_seconds.append(round(time.monotonic() - started, 1))
            self._record("connected", seconds=self.stats.connect_seconds[-1])
            alive = False
            try:
                self._client = client
                self._connected.set()
                alive = await self._watch()
            finally:
                self._client = None
                self._connected.clear()
                await client.close()
            self.stats.drops += 1
            self._record("disconnected", answered=alive)
            # Un collegamento che si apre ma non risponde mai conta come fallito.
            failures = 0 if alive else failures + 1
            await self._back_off(failures)

    async def _back_off(self, failures: int) -> None:
        waits = self._time.backoff
        await asyncio.sleep(waits[min(failures, len(waits) - 1)])

    async def _watch(self) -> bool:
        """Controlla la lampada finché risponde. Dice se ha risposto almeno una volta."""
        alive = False
        missed = 0
        beats = 0
        while missed < 3 and not self._dropped.is_set():
            try:
                # Basta chiedere se è accesa per tenere aperto; ogni tanto si rilegge tutto.
                answered = await self._refresh(full=beats % self._time.full_every == 0)
            except LinkError:
                break
            alive = alive or answered
            beats += 1
            missed = 0 if answered else missed + 1
            try:
                async with asyncio.timeout(self._time.beat):
                    await self._dropped.wait()
            except TimeoutError:
                pass
        return alive

    def _received(self, message: bytes) -> None:
        self._record("received", message=message.hex())
        reply = protocol.read(message)
        if reply is None:
            return
        command, value = reply
        before = (self.state, self.available)
        name = {
            protocol.POWER: "on",
            protocol.BRIGHTNESS: "brightness",
            protocol.COLOR: "color",
        }[command]
        self.state = replace(self.state, **{name: value})
        self.available = True
        if self._silence:
            self._silence.cancel()
        self._silence = asyncio.get_running_loop().call_later(self._time.lost, self._went_silent)
        self._answers.add(command)
        self._replied.set()
        if before != (self.state, self.available):
            self.on_change()

    def _went_silent(self) -> None:
        self.available = False
        self._record("silent")
        self.on_change()

    # --- domande ------------------------------------------------------------------------------

    async def _write(self, message: bytes) -> None:
        if self._client is None:
            raise LinkError("collegamento chiuso")
        try:
            await self._client.write(message)
            self._record("sent", message=message.hex())
        except LinkError as error:
            self._record("send_failed", message=message.hex(), error=str(error))
            self._dropped.set()
            raise

    async def _ask(self, command: int) -> bool:
        self._answers.discard(command)
        await self._write(protocol.ask(command))
        try:
            async with asyncio.timeout(self._time.reply):
                while command not in self._answers:
                    self._replied.clear()
                    await self._replied.wait()
        except TimeoutError:
            self.stats.missed_replies += 1
            self._record("no_reply", command=command)
            return False
        return True

    async def _refresh(self, full: bool = True) -> bool:
        """Rilegge lo stato. `False` se manca anche una sola risposta."""
        async with self._asking:
            if not await self._ask(protocol.POWER):
                return False
            if not self.state.on or not full:
                return True
            return await self._ask(protocol.BRIGHTNESS) and await self._ask(protocol.COLOR)

    # --- comandi ------------------------------------------------------------------------------

    async def apply(self, target: Target) -> None:
        """Porta la lampada allo stato voluto; torna solo quando lei lo dichiara due volte."""
        self.stats.commands += 1
        self._record("command", target=vars(target), connected=self._connected.is_set())
        started = time.monotonic()
        try:
            async with asyncio.timeout(self._time.command), self._commands:
                for attempt in range(self._time.attempts):
                    if attempt:
                        self.stats.commands_repeated += 1
                        self._record("command_repeated", attempt=attempt + 1)
                    # Se il collegamento è giù il comando aspetta, non si perde.
                    await self._connected.wait()
                    try:
                        if await self._attempt(target):
                            elapsed = time.monotonic() - started
                            self.stats.confirm_seconds.append(round(elapsed, 1))
                            self._record("command_confirmed", seconds=round(elapsed, 1))
                            return
                    except LinkError:
                        # `run` sta chiudendo: gli si lascia il tempo di accorgersene.
                        await asyncio.sleep(self._time.settle)
        except TimeoutError:
            pass
        self.stats.commands_failed += 1
        self._record("command_failed", seconds=round(time.monotonic() - started, 1))
        raise CommandFailed("la lampada non ha confermato il comando")

    async def _attempt(self, target: Target) -> bool:
        async with self._asking:
            for message in target.messages():
                await self._write(message)
                await asyncio.sleep(self._time.gap)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._time.verify
        good = 0
        while good or loop.time() < deadline:
            await asyncio.sleep(self._time.settle)
            good = good + 1 if await self._refresh() and self.state.matches(target) else 0
            if good == 2:
                return True
        return False
