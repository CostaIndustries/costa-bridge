"""Termostato BTicino Smarther dal cloud Netatmo, con un'applicazione Netatmo propria."""

from __future__ import annotations

from functools import partial
from typing import Any

import probatio as vol
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady, HomeAssistantError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.config_entry_oauth2_flow import (
    OAuth2Session,
    async_get_config_entry_implementation,
)
from homeassistant.helpers.typing import ConfigType

from . import notification
from .api import AccessError, NetatmoApi, NetatmoError
from .const import CONF_WEBHOOK, DOMAIN
from .thermostat import Thermostat

type SmartherEntry = ConfigEntry[Thermostat]

PLATFORMS = [Platform.BINARY_SENSOR, Platform.CLIMATE, Platform.SELECT, Platform.SENSOR]


CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
NOTIFICATION = vol.Schema({vol.Required("body"): cv.string, vol.Required("signature"): cv.string})


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    async def receive(call: ServiceCall) -> ServiceResponse:
        """Dal bridge, che la riceve da internet: conta solo se la firma è di Netatmo."""
        entry: SmartherEntry | None = next(
            iter(hass.config_entries.async_loaded_entries(DOMAIN)), None
        )
        if entry is None:
            raise HomeAssistantError("Termostato non pronto")
        implementation: Any = await async_get_config_entry_implementation(hass, entry)
        body = call.data["body"]
        if not notification.signed(body, call.data["signature"], implementation.client_secret):
            _record(hass)("netatmo", "notification_refused")
            return {"accepted": False}
        _record(hass)("netatmo", "notification", **notification.summary(body))
        entry.runtime_data.notified()
        return {"accepted": True}

    hass.services.async_register(
        DOMAIN, "receive_notification", receive, NOTIFICATION, SupportsResponse.ONLY
    )
    return True


def _record(hass: HomeAssistant) -> Any:
    """La traccia è una sola, quella delle lampade: stesso database, stessa pulizia."""
    trace = hass.data.get("costa_govee_ble")
    return partial(trace.record, source="smarther") if trace else lambda *_, **__: None


async def async_setup_entry(hass: HomeAssistant, entry: SmartherEntry) -> bool:
    session = OAuth2Session(hass, entry, await async_get_config_entry_implementation(hass, entry))

    async def token() -> str:
        await session.async_ensure_token_valid()
        return session.token["access_token"]

    record = _record(hass)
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
    if url := entry.options.get(CONF_WEBHOOK):
        entry.async_create_background_task(
            hass, thermostat.keep_webhook(url), "costa_smarther webhook"
        )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: SmartherEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
