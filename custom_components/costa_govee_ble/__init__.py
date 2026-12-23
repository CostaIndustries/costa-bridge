"""Lampade Govee H6008 via Bluetooth, con ogni comando riletto dalla lampada."""

from __future__ import annotations

from functools import partial

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_ADDRESS, Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers.typing import ConfigType

from .ble import connector
from .const import DOMAIN
from .link import LampLink
from .radio import listen
from .trace import Trace, trace_lights

type LampEntry = ConfigEntry[LampLink]

PLATFORMS = [Platform.LIGHT]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    trace = hass.data[DOMAIN] = Trace()
    trace_lights(hass, trace)
    listen(trace.record)
    hass.async_create_background_task(trace.run(), "costa_govee_ble trace")
    return True


async def async_setup_entry(hass: HomeAssistant, entry: LampEntry) -> bool:
    address = entry.data[CONF_ADDRESS]
    record = partial(hass.data[DOMAIN].record, address)
    entry.runtime_data = LampLink(connector(hass, address, record), record)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    # Annullata da Home Assistant quando l'integrazione viene tolta o ricaricata.
    entry.async_create_background_task(hass, entry.runtime_data.run(), entry.entry_id)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: LampEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
