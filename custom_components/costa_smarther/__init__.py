"""Termostato BTicino Smarther dal cloud Netatmo, con un'applicazione Netatmo propria."""

from __future__ import annotations

from functools import partial
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.config_entry_oauth2_flow import (
    OAuth2Session,
    async_get_config_entry_implementation,
)

from .api import AccessError, NetatmoApi, NetatmoError
from .thermostat import Thermostat

type SmartherEntry = ConfigEntry[Thermostat]

PLATFORMS = [Platform.BINARY_SENSOR, Platform.CLIMATE, Platform.SELECT, Platform.SENSOR]


async def async_setup_entry(hass: HomeAssistant, entry: SmartherEntry) -> bool:
    session = OAuth2Session(hass, entry, await async_get_config_entry_implementation(hass, entry))

    async def token() -> str:
        await session.async_ensure_token_valid()
        return session.token["access_token"]

    # La traccia è una sola, quella delle lampade: stesso database, stessa pulizia.
    trace = hass.data.get("costa_govee_ble")
    record: Any = partial(trace.record, source="smarther") if trace else lambda *_, **__: None
    thermostat = Thermostat(NetatmoApi(async_get_clientsession(hass), token, record), record)
    try:
        await thermostat.read()
    except AccessError as error:
        raise ConfigEntryAuthFailed(str(error)) from error
    except NetatmoError as error:
        raise ConfigEntryNotReady(str(error)) from error

    @callback
    def check_access() -> None:
        if thermostat.access_lost:
            entry.async_start_reauth(hass)

    entry.runtime_data = thermostat
    entry.async_on_unload(thermostat.close)
    entry.async_on_unload(thermostat.listen(check_access))
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_create_background_task(hass, thermostat.run(), "costa_smarther poll")
    return True


async def async_unload_entry(hass: HomeAssistant, entry: SmartherEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
