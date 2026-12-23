"""Il programma settimanale."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import SmartherEntry
from .entity import SmartherEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: SmartherEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([ScheduleSelect(entry, "select", "schedule")])


class ScheduleSelect(SmartherEntity, SelectEntity):
    @property
    def options(self) -> list[str]:
        return list(self.data.schedules.values())

    @property
    def current_option(self) -> str | None:
        return self.data.schedules.get(self.data.schedule or "")

    async def async_select_option(self, option: str) -> None:
        schedule = next(key for key, name in self.data.schedules.items() if name == option)
        await self._run(self._thermostat.set_schedule(schedule))
