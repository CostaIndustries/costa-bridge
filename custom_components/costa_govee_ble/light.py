"""L'entità luce: mostra solo ciò che la lampada ha dichiarato."""

from __future__ import annotations

from typing import Any

from homeassistant.components.light import (
    ATTR_BRIGHTNESS,
    ATTR_COLOR_TEMP_KELVIN,
    ATTR_RGB_COLOR,
    ColorMode,
    LightEntity,
)
from homeassistant.const import CONF_ADDRESS
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import CONNECTION_BLUETOOTH, DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util.color import color_temperature_to_rgb

from . import LampEntry
from .const import DOMAIN
from .link import CommandFailed, Target
from .protocol import MAX_KELVIN, MIN_KELVIN, Rgb


async def async_setup_entry(
    hass: HomeAssistant, entry: LampEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([GoveeLamp(entry)])


def _tint(kelvin: int) -> Rgb:
    red, green, blue = color_temperature_to_rgb(kelvin)
    return round(red), round(green), round(blue)


class GoveeLamp(LightEntity):
    _attr_has_entity_name = True
    _attr_name = None
    _attr_should_poll = False
    _attr_supported_color_modes = {ColorMode.RGB, ColorMode.COLOR_TEMP}
    _attr_min_color_temp_kelvin = MIN_KELVIN
    _attr_max_color_temp_kelvin = MAX_KELVIN

    def __init__(self, entry: LampEntry) -> None:
        address = entry.data[CONF_ADDRESS]
        self._link = entry.runtime_data
        self._attr_unique_id = address
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, address)},
            connections={(CONNECTION_BLUETOOTH, address)},
            name=entry.title,
            manufacturer="Govee",
            model="H6008",
        )

    async def async_added_to_hass(self) -> None:
        self._link.on_change = self.async_write_ha_state

    async def async_will_remove_from_hass(self) -> None:
        self._link.on_change = lambda: None

    @property
    def available(self) -> bool:
        return self._link.available

    @property
    def is_on(self) -> bool | None:
        return self._link.state.on

    @property
    def brightness(self) -> int | None:
        percent = self._link.state.brightness
        return None if percent is None else round(percent * 2.55)

    @property
    def color_mode(self) -> ColorMode:
        white = isinstance(self._link.state.color, int)
        return ColorMode.COLOR_TEMP if white else ColorMode.RGB

    @property
    def color_temp_kelvin(self) -> int | None:
        color = self._link.state.color
        return color if isinstance(color, int) else None

    @property
    def rgb_color(self) -> Rgb | None:
        color = self._link.state.color
        return color if isinstance(color, tuple) else None

    async def async_turn_on(self, **kwargs: Any) -> None:
        brightness = kwargs.get(ATTR_BRIGHTNESS)
        kelvin = kwargs.get(ATTR_COLOR_TEMP_KELVIN)
        if kelvin is not None:
            kelvin = min(max(kelvin, MIN_KELVIN), MAX_KELVIN)
        await self._apply(
            Target(
                on=True,
                brightness=None if brightness is None else max(1, round(brightness / 2.55)),
                rgb=kwargs.get(ATTR_RGB_COLOR),
                kelvin=kelvin,
                tint=_tint(kelvin) if kelvin is not None else (255, 255, 255),
            )
        )

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self._apply(Target(on=False))

    async def _apply(self, target: Target) -> None:
        try:
            await self._link.apply(target)
        except CommandFailed as error:
            # Chi ha chiesto il comando lo deve sapere: il bridge ritenta con le sue regole.
            raise HomeAssistantError(f"{self.entity_id}: {error}") from error
