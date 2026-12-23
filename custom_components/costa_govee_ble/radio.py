"""Ascolto passivo degli eventi grezzi del chip Bluetooth (HCI), per la traccia.

BlueZ riassume molte cadute in «motivo sconosciuto»: il codice esatto lo dà solo il chip.
"""

from __future__ import annotations

import asyncio
import ctypes
import logging
import socket
import struct
from collections.abc import Callable
from typing import Any

_LOGGER = logging.getLogger(__name__)

# Numeri del kernel Linux: il Python di Home Assistant può non avere le costanti Bluetooth.
AF_BLUETOOTH, BTPROTO_HCI, SOL_HCI, HCI_FILTER = 31, 1, 0, 2
COMMAND, EVENT = 1, 4
DISCONNECTED, COMMAND_STATUS, LE_META = 0x05, 0x0F, 0x3E
OPENED, PARAMETERS, OPENED_EXTENDED = 0x01, 0x03, 0x0A
COMMANDS = {
    0x0406: "disconnect_requested",
    0x200C: "scan",
    0x200D: "open_requested",
    0x200E: "open_cancelled",
    0x2013: "parameters_requested",
    0x2042: "scan",
    0x2043: "open_requested",
}

type Record = Callable[..., None]


class RadioDecoder:
    """Traduce i pacchetti in segnali; ricorda a quale lampada appartiene ogni collegamento."""

    def __init__(self, record: Record) -> None:
        self._record = record
        self._names: dict[int, str] = {}

    def _say(self, handle: int | None, kind: str, **data: Any) -> None:
        device = "radio" if handle is None else self._names.get(handle, f"handle {handle}")
        self._record(device, kind, source="radio", **data)

    def feed(self, packet: bytes) -> None:
        try:
            if packet[0] == COMMAND:
                self._command(int.from_bytes(packet[1:3], "little"), packet[4:])
            elif packet[0] == EVENT:
                self._event(packet[1], packet[3:])
        except struct.error, IndexError:
            # Pacchetto troncato: si perde solo questa riga di traccia.
            self._say(None, "undecoded", packet=packet[:40].hex())

    def _command(self, code: int, body: bytes) -> None:
        kind = COMMANDS.get(code)
        if kind == "scan":
            self._say(None, kind, on=bool(body[0]))
        elif kind == "open_cancelled":
            self._say(None, kind)
        elif kind in ("disconnect_requested", "parameters_requested"):
            self._say(int.from_bytes(body[:2], "little"), kind, body=body[2:].hex())
        elif kind:
            self._say(None, kind, body=body.hex())

    def _event(self, code: int, body: bytes) -> None:
        if code == DISCONNECTED:
            handle = int.from_bytes(body[1:3], "little")
            self._say(handle, "closed", reason=f"0x{body[3]:02x}")
        elif code == COMMAND_STATUS and body[0]:
            command = int.from_bytes(body[2:4], "little")
            self._say(
                None, "command_refused", command=f"0x{command:04x}", status=f"0x{body[0]:02x}"
            )
        elif code == LE_META and body[0] in (OPENED, OPENED_EXTENDED):
            handle = int.from_bytes(body[2:4], "little")
            self._names[handle] = ":".join(f"{byte:02X}" for byte in reversed(body[6:12]))
            timing = body[24:30] if body[0] == OPENED_EXTENDED else body[12:18]
            self._say(handle, "opened", status=f"0x{body[1]:02x}", **_timing(timing))
        elif code == LE_META and body[0] == PARAMETERS:
            handle = int.from_bytes(body[2:4], "little")
            self._say(handle, "parameters", status=f"0x{body[1]:02x}", **_timing(body[4:10]))


def _timing(body: bytes) -> dict[str, float]:
    interval, latency, timeout = struct.unpack("<HHH", body)
    return {"interval_ms": interval * 1.25, "latency": latency, "timeout_ms": timeout * 10}


def listen(record: Record) -> Callable[[], None]:
    """Comincia ad ascoltare; torna la funzione che smette."""
    decoder = RadioDecoder(record)
    loop = asyncio.get_running_loop()
    radio = None
    try:
        radio = socket.socket(AF_BLUETOOTH, socket.SOCK_RAW, BTPROTO_HCI)
        radio.setblocking(False)
        events = (1 << DISCONNECTED) | (1 << COMMAND_STATUS), 1 << (LE_META - 32)
        kinds = (1 << COMMAND) | (1 << EVENT)
        radio.setsockopt(SOL_HCI, HCI_FILTER, struct.pack("<IIIHxx", kinds, *events, 0))
        libc = ctypes.CDLL(None, use_errno=True)
        # Primo adattatore (hci0), canale grezzo.
        address = struct.pack("<HHH", AF_BLUETOOTH, 0, 0)
        if libc.bind(radio.fileno(), address, len(address)):
            raise OSError(ctypes.get_errno(), "bind")
    except OSError as error:
        _LOGGER.warning("Eventi radio non disponibili: %s", error)
        if radio:
            radio.close()
        return lambda: None

    def readable() -> None:
        try:
            decoder.feed(radio.recv(1024))
        except BlockingIOError:
            pass
        except OSError as error:
            _LOGGER.warning("Ascolto della radio interrotto: %s", error)
            stop()

    def stop() -> None:
        loop.remove_reader(radio.fileno())
        radio.close()

    loop.add_reader(radio.fileno(), readable)
    return stop
