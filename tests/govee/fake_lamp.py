"""Una lampada finta che cade, tace, risponde tardi o dichiara altro."""

from __future__ import annotations

import asyncio
import json
from functools import reduce
from operator import xor

from custom_components.costa_govee_ble import protocol
from custom_components.costa_govee_ble.link import LampAbsent, LinkError, Timing

FAST = Timing(
    beat=0.02,
    reply=0.01,
    lost=0.1,
    absent=0.005,
    backoff=(0.005, 0.01),
    gap=0.001,
    settle=0.002,
    verify=0.03,
    attempts=4,
    command=1,
)


def answer(command: int, *data: int) -> bytes:
    body = bytes([0xAA, command, *data]).ljust(19, b"\0")
    return body + bytes([reduce(xor, body)])


class FakeLamp:
    def __init__(self) -> None:
        self.on, self.brightness, self.color = True, 100, (0, 255, 0)
        self.present = True
        self.mute = False
        self.fail_connects = 0
        self.lose_writes = 0
        self.break_on_write = False
        self.stale_answers = 0
        self.open = 0
        self.max_open = 0
        self.connects = 0
        self.written: list[bytes] = []
        self.signals: list[str] = []
        self._message = self._drop = lambda *_: None

    async def connect(self, on_message, on_drop):
        await asyncio.sleep(0.001)
        self.connects += 1
        if not self.present:
            raise LampAbsent
        if self.fail_connects:
            self.fail_connects -= 1
            raise LinkError("timeout")
        self._message, self._drop = on_message, on_drop
        self.open += 1
        self.max_open = max(self.max_open, self.open)
        return self

    def record(self, kind: str, **data) -> None:
        json.dumps(data)  # la traccia lo salva così
        self.signals.append(kind)

    def cut(self) -> None:
        self._drop()

    async def close(self) -> None:
        self.open -= 1

    async def write(self, message: bytes) -> None:
        if self.break_on_write:
            self.break_on_write = False
            raise LinkError("caduto")
        kind, command = message[0], message[1]
        if kind == 0x33:
            self.written.append(message)
            if self.lose_writes:
                self.lose_writes -= 1
                return
            if command == protocol.POWER:
                self.on = bool(message[2])
            elif command == protocol.BRIGHTNESS:
                self.brightness = message[2]
            else:
                kelvin = int.from_bytes(message[6:8])
                self.color = kelvin or tuple(message[3:6])
            return
        if not self.mute:
            asyncio.get_running_loop().call_soon(self._message, self._reply(command))

    def _reply(self, command: int) -> bytes:
        if command == protocol.POWER:
            return answer(command, self.on)
        if command == protocol.BRIGHTNESS:
            return answer(command, self.brightness)
        color = self.color
        if self.stale_answers:
            self.stale_answers -= 1
            color = (0, 255, 0)
        if isinstance(color, int):
            return answer(command, 0x0D, 255, 255, 255, *color.to_bytes(2))
        return answer(command, 0x0D, *color)
