"""Le letture del termostato."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import PERCENTAGE, EntityCategory, UnitOfTemperature
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartherEntry
from .entity import SmartherEntity
from .state import State


@dataclass(frozen=True, kw_only=True)
class SmartherSensorDescription(SensorEntityDescription):
    value: Callable[[State], str | float | datetime | None]


SENSORS = (
    SmartherSensorDescription(
        key="temperature",
        device_class=SensorDeviceClass.TEMPERATURE,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        value=lambda state: state.temperature,
    ),
    SmartherSensorDescription(
        key="humidity",
        device_class=SensorDeviceClass.HUMIDITY,
        state_class=SensorStateClass.MEASUREMENT,
        native_unit_of_measurement=PERCENTAGE,
        value=lambda state: state.humidity,
    ),
    SmartherSensorDescription(
        key="setpoint_mode",
        device_class=SensorDeviceClass.ENUM,
        options=["away", "boost", "frost_guard", "manual", "off", "schedule"],
        value=lambda state: state.mode,
    ),
    SmartherSensorDescription(
        key="setpoint_end_time",
        device_class=SensorDeviceClass.TIMESTAMP,
        value=lambda state: state.ends_at,
    ),
    SmartherSensorDescription(
        key="wifi",
        entity_category=EntityCategory.DIAGNOSTIC,
        value=lambda state: state.wifi,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: SmartherEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities(SmartherSensor(entry, description) for description in SENSORS)


class SmartherSensor(SmartherEntity, SensorEntity):
    entity_description: SmartherSensorDescription

    def __init__(self, entry: SmartherEntry, description: SmartherSensorDescription) -> None:
        super().__init__(entry, "sensor", description.key)
        self.entity_description = description

    @property
    def native_value(self) -> str | float | datetime | None:
        return self.entity_description.value(self.data)
