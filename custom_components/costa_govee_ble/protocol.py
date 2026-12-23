"""I messaggi Bluetooth delle lampade Govee H6008.

Ogni messaggio ha 20 byte: tipo (0x33 scrive, 0xAA chiede), comando, dati, e in fondo lo XOR dei
primi 19. La lampada risponde alle domande con lo stesso formato; alle scritture non risponde.
"""

from __future__ import annotations

from functools import reduce
from operator import xor

WRITE_UUID = "00010203-0405-0607-0809-0a0b0c0d2b11"
NOTIFY_UUID = "00010203-0405-0607-0809-0a0b0c0d2b10"

MIN_KELVIN = 2700
MAX_KELVIN = 6500

POWER = 0x01
BRIGHTNESS = 0x04
COLOR = 0x05

_SIZE = 20
_WRITE = 0x33
_ASK = 0xAA
_STATIC_COLOR = 0x0D

type Rgb = tuple[int, int, int]


def _message(kind: int, command: int, data: bytes = b"") -> bytes:
    body = bytes([kind, command]) + data
    body = body.ljust(_SIZE - 1, b"\0")
    return body + bytes([reduce(xor, body)])


def ask(command: int) -> bytes:
    return _message(_ASK, command)


def set_power(on: bool) -> bytes:
    return _message(_WRITE, POWER, bytes([on]))


def set_brightness(percent: int) -> bytes:
    return _message(_WRITE, BRIGHTNESS, bytes([percent]))


def set_rgb(rgb: Rgb) -> bytes:
    return _message(_WRITE, COLOR, bytes([_STATIC_COLOR, *rgb]))


def set_kelvin(kelvin: int, tint: Rgb) -> bytes:
    """`tint` è la resa in RGB della stessa tonalità: la lampada le vuole entrambe."""
    data = bytes([_STATIC_COLOR, 255, 255, 255]) + kelvin.to_bytes(2) + bytes(tint)
    return _message(_WRITE, COLOR, data)


def read(message: bytes) -> tuple[int, bool | int | Rgb | None] | None:
    """Comando e valore dichiarato: acceso, intensità, kelvin (`int`) oppure RGB (tupla).

    Il valore è `None` se la lampada è in una modalità che non usiamo (scene, musica). Un messaggio
    rovinato non è una risposta: `None` al posto della coppia.
    """
    if len(message) != _SIZE or message[0] != _ASK or reduce(xor, message) != 0:
        return None
    command = message[1]
    if command == POWER:
        return command, bool(message[2])
    if command == BRIGHTNESS:
        return command, message[2]
    if command == COLOR:
        if message[2] != _STATIC_COLOR:
            return command, None
        kelvin = int.from_bytes(message[6:8])
        return command, kelvin or (message[3], message[4], message[5])
    return None
