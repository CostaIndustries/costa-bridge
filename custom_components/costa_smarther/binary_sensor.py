"""Caldaia e finestra aperta."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartherEntry
from .entity import SmartherEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: SmartherEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([Boiler(entry, "binary_sensor", "boiler")])
    async_add_entities([OpenWindow(entry, "binary_sensor", "open_window")])


class Boiler(SmartherEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.RUNNING

    @property
    def is_on(self) -> bool | None:
        return self.data.heating


class OpenWindow(SmartherEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.WINDOW

    @property
    def is_on(self) -> bool | None:
        return self.data.open_window
