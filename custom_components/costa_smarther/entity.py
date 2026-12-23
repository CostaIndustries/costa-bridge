"""Ciò che ogni entità del termostato ha in comune."""

from __future__ import annotations

from collections.abc import Awaitable

from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity

from . import SmartherEntry
from .api import NetatmoError
from .const import DOMAIN
from .state import State


class SmartherEntity(Entity):
    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, entry: SmartherEntry, platform: str, key: str | None = None) -> None:
        self._thermostat = entry.runtime_data
        self._attr_unique_id = f"{self.data.room}-{key or platform}"
        # Il sito riconosce le letture dal nome: non deve dipendere dalla lingua.
        self.entity_id = f"{platform}.smarther" + (f"_{key}" if key else "")
        self._attr_translation_key = key
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, self.data.room)},
            name="Termostato",
            manufacturer="BTicino",
            model="Smarther with Netatmo",
            sw_version=self.data.firmware,
        )

    @property
    def data(self) -> State:
        assert self._thermostat.state
        return self._thermostat.state

    @property
    def available(self) -> bool:
        return self._thermostat.available

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self._thermostat.listen(self.async_write_ha_state))

    async def _run(self, command: Awaitable[None]) -> None:
        try:
            await command
        except NetatmoError as error:
            raise HomeAssistantError(str(error)) from error
