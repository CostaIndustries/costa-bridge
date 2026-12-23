"""Il collegamento vero, attraverso il Bluetooth di Home Assistant."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from bleak.backends.device import BLEDevice
from bleak.exc import BleakError
from bleak_retry_connector import establish_connection
from habluetooth import get_manager
from habluetooth.const import BDADDR_LE_PUBLIC
from habluetooth.usage import HaBleakClientWithServiceCache
from homeassistant.components import bluetooth
from homeassistant.core import HomeAssistant

from .link import Client, Connect, LampAbsent, LinkError, Record
from .protocol import NOTIFY_UUID, WRITE_UUID

# Misurato sul Raspberry: i collegamenti riusciti durano fino a 15 s, spesso oltre 10.
# `establish_connection` ha i suoi tentativi e chiude i collegamenti rimasti appesi.
# Due soli per volta, poi tocca all'altra lampada.
CONNECT_ATTEMPTS = 2
CONNECT_TIMEOUT = 75
CLOSE_TIMEOUT = 10
# Unità del Bluetooth: 1,25 ms e 10 ms. Quindi uno scambio ogni 50 ms, caduta dopo 10 s di vuoto.
INTERVAL = 40
SUPERVISION = 1000
# La radio apre un collegamento alla volta: insieme, le lampade si ostacolano.
_radio = asyncio.Lock()
_ERRORS = (BleakError, TimeoutError, OSError, EOFError)


class PatientClient(HaBleakClientWithServiceCache):
    """Collegamento con un ritmo più lento di quello scelto dalla libreria di Home Assistant.

    La libreria impone 7,5 ms: il chip ha 6 scambi, 45 ms, per agganciare la lampada; a 50 ms ne ha
    300. Da solo non bastava (l'aggancio è migliorato spostando il Wi-Fi sui 5 GHz), ma lascia più
    margine alla radio, che è una sola per le due lampade.
    Se un aggiornamento rinominasse il metodo tornerebbe quel ritmo: la traccia lo mostra
    (`radio`, `opened`, `interval_ms`).
    """

    def _load_conn_params(self, scanner: Any, device: BLEDevice, *args: Any) -> None:
        control = get_manager().get_bluez_mgmt_ctl()
        if control is None or scanner.adapter_idx is None:
            super()._load_conn_params(scanner, device, *args)
            return
        control.load_conn_params_explicit(
            scanner.adapter_idx,
            device.address,
            BDADDR_LE_PUBLIC,
            INTERVAL,
            INTERVAL,
            0,
            SUPERVISION,
        )


class _BleClient:
    def __init__(self, client: PatientClient) -> None:
        self._client = client

    async def write(self, message: bytes) -> None:
        try:
            # La lampada ammette solo scritture senza ricevuta.
            await self._client.write_gatt_char(WRITE_UUID, message, response=False)
        except _ERRORS as error:
            raise LinkError(str(error)) from error

    async def close(self) -> None:
        try:
            async with asyncio.timeout(CLOSE_TIMEOUT):
                await self._client.disconnect()
        except _ERRORS:
            # Era già caduto: non resta nulla da chiudere.
            pass


def connector(hass: HomeAssistant, address: str, record: Record) -> Connect:
    def device() -> BLEDevice | None:
        return bluetooth.async_ble_device_from_address(hass, address, connectable=True)

    async def connect(on_message: Callable[[bytes], None], on_drop: Callable[[], None]) -> Client:
        async with _radio:
            found = device()
            if found is None:
                raise LampAbsent
            return await _connect(found, on_message, on_drop)

    async def _connect(
        found: BLEDevice, on_message: Callable[[bytes], None], on_drop: Callable[[], None]
    ) -> Client:
        last = bluetooth.async_last_service_info(hass, address, connectable=True)
        record("connecting", rssi=last.rssi if last else None)
        ready = False

        def dropped(_: object) -> None:
            # Arriva anche per i tentativi interni falliti prima di quello buono.
            if ready:
                on_drop()
            else:
                record("attempt_dropped")

        client = None
        try:
            async with asyncio.timeout(CONNECT_TIMEOUT):
                client = await establish_connection(
                    PatientClient,
                    found,
                    address,
                    disconnected_callback=dropped,
                    max_attempts=CONNECT_ATTEMPTS,
                    ble_device_callback=lambda: device() or found,
                )
                await client.start_notify(NOTIFY_UUID, lambda _, data: on_message(bytes(data)))
                if not client.is_connected:
                    raise BleakError("caduto appena aperto")
                ready = True
        except _ERRORS as error:
            if client:
                await _BleClient(client).close()
            raise LinkError(f"{type(error).__name__} {error}") from error
        return _BleClient(client)

    return connect
