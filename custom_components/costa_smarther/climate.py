"""Il termostato."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import probatio as vol
from homeassistant.components.climate import (
    ClimateEntity,
    ClimateEntityFeature,
    HVACAction,
    HVACMode,
)
from homeassistant.const import ATTR_TEMPERATURE, UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import entity_platform
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt

from . import SmartherEntry
from .entity import SmartherEntity
from .state import AWAY, BOOST, FROST_GUARD, SCHEDULE

MIN_TEMP, MAX_TEMP = 7, 30
MODES = [AWAY, BOOST, FROST_GUARD, SCHEDULE]
MINUTES = vol.All(vol.Coerce(int), vol.Range(min=1, max=60 * 24 * 30))


async def async_setup_entry(
    hass: HomeAssistant, entry: SmartherEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    platform = entity_platform.async_get_current_platform()
    platform.async_register_entity_service(
        "set_temperature_for",
        {
            vol.Required("temperature"): vol.All(
                vol.Coerce(float), vol.Range(min=MIN_TEMP, max=MAX_TEMP)
            ),
            vol.Required("minutes"): MINUTES,
        },
        "async_set_temperature_for",
    )
    platform.async_register_entity_service(
        "set_mode_for",
        {
            # Il programma non ha una durata.
            vol.Required("mode"): vol.All(cv.string, vol.In([AWAY, BOOST, FROST_GUARD])),
            vol.Required("minutes"): MINUTES,
        },
        "async_set_mode_for",
    )
    async_add_entities([SmartherClimate(entry)])


class SmartherClimate(SmartherEntity, ClimateEntity):
    _attr_name = None
    _attr_temperature_unit = UnitOfTemperature.CELSIUS
    _attr_min_temp = MIN_TEMP
    _attr_max_temp = MAX_TEMP
    _attr_target_temperature_step = 0.5
    _attr_hvac_modes = [HVACMode.AUTO, HVACMode.HEAT]
    _attr_preset_modes = MODES
    _attr_supported_features = (
        ClimateEntityFeature.TARGET_TEMPERATURE | ClimateEntityFeature.PRESET_MODE
    )

    def __init__(self, entry: SmartherEntry) -> None:
        super().__init__(entry, "climate")

    @property
    def current_temperature(self) -> float | None:
        return self.data.temperature

    @property
    def current_humidity(self) -> int | None:
        return self.data.humidity

    @property
    def target_temperature(self) -> float | None:
        return self.data.setpoint

    @property
    def preset_mode(self) -> str:
        return self.data.mode

    @property
    def hvac_mode(self) -> HVACMode:
        return HVACMode.HEAT if self.data.mode == BOOST else HVACMode.AUTO

    @property
    def hvac_action(self) -> HVACAction | None:
        if self.data.heating is None:
            return None
        return HVACAction.HEATING if self.data.heating else HVACAction.IDLE

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Da quando le letture non riescono: i valori mostrati sono di allora."""
        return {"stale_since": self._thermostat.stale_since}

    async def async_set_temperature(self, **kwargs: Any) -> None:
        await self._run(self._thermostat.set_temperature(kwargs[ATTR_TEMPERATURE]))

    async def async_set_preset_mode(self, preset_mode: str) -> None:
        await self._run(self._thermostat.set_mode(preset_mode))

    async def async_set_hvac_mode(self, hvac_mode: HVACMode) -> None:
        await self.async_set_preset_mode(BOOST if hvac_mode == HVACMode.HEAT else SCHEDULE)

    async def async_set_temperature_for(self, temperature: float, minutes: int) -> None:
        until = dt.utcnow() + timedelta(minutes=minutes)
        await self._run(self._thermostat.set_temperature(temperature, until))

    async def async_set_mode_for(self, mode: str, minutes: int) -> None:
        until = dt.utcnow() + timedelta(minutes=minutes)
        await self._run(self._thermostat.set_mode(mode, until))
