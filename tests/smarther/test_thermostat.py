"""La logica del termostato contro un Netatmo finto."""

import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from fake_netatmo import FakeNetatmo

from custom_components.costa_smarther import thermostat as module
from custom_components.costa_smarther.api import AccessError, LimitError, NetatmoError
from custom_components.costa_smarther.thermostat import Thermostat


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(module, "CONFIRM_AT", (0, 0.01, 0.02, 0.03, 0.04))
    monkeypatch.setattr(module, "RETRY_SECONDS", 0.001)


@pytest.fixture
def netatmo():
    return FakeNetatmo()


@pytest.fixture
async def smarther(netatmo):
    events = []
    thermostat = Thermostat(netatmo, lambda _d, kind, **data: events.append((kind, data)))
    thermostat.events = events
    await thermostat.read()
    netatmo.calls.clear()
    yield thermostat
    thermostat.close()


def kinds(thermostat):
    return [kind for kind, _ in thermostat.events]


@pytest.mark.parametrize(
    ("mode", "setpoint"), [("away", 12), ("frost_guard", 7), ("schedule", 20.5)]
)
async def test_house_modes_are_seen_at_once(smarther, netatmo, mode, setpoint):
    await smarther.set_mode(mode)
    assert (smarther.state.mode, smarther.state.setpoint) == (mode, setpoint)
    assert netatmo.commands == ["setthermmode"]
    assert kinds(smarther)[-1] == "confirmed"


@pytest.mark.parametrize("mode", ["away", "frost_guard", "schedule"])
async def test_house_modes_cancel_a_manual_temperature(smarther, netatmo, mode):
    await smarther.set_temperature(23)
    assert (smarther.state.mode, smarther.state.setpoint) == ("manual", 23)
    await smarther.set_mode(mode)
    assert smarther.state.mode == mode
    assert netatmo.commands == ["setstate", "setthermmode", "setstate"]


async def test_the_room_wins_over_the_house(smarther):
    await smarther.set_mode("away")
    await smarther.set_temperature(21)
    assert (smarther.state.house_mode, smarther.state.mode) == ("away", "manual")


async def test_timed_commands_carry_their_end(smarther, netatmo):
    until = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=30)
    await smarther.set_temperature(22, until)
    assert smarther.state.ends_at == until
    await smarther.set_mode("away", until)
    assert (smarther.state.mode, smarther.state.ends_at) == ("away", until)


async def test_boost_is_never_sent_twice(smarther, netatmo):
    await smarther.set_mode("boost")
    await smarther.set_mode("boost")
    assert smarther.state.mode == "boost"
    assert netatmo.commands == ["setstate"]


async def test_boost_with_a_lost_answer_is_checked_not_repeated(smarther, netatmo):
    netatmo.lost = True
    netatmo.errors["setstate"] = [NetatmoError("rete", uncertain=True)]
    await smarther.set_mode("boost")
    assert smarther.state.mode == "boost"
    assert netatmo.commands == ["setstate"]


async def test_boost_never_arrived_is_an_error(smarther, netatmo):
    netatmo.errors["setstate"] = [NetatmoError("rete", uncertain=True)]
    with pytest.raises(NetatmoError):
        await smarther.set_mode("boost")
    assert netatmo.commands == ["setstate"]


async def test_other_commands_are_repeated_once_if_they_never_arrived(smarther, netatmo):
    netatmo.errors["setthermmode"] = [NetatmoError("rete", uncertain=True)]
    await smarther.set_mode("away")
    assert smarther.state.mode == "away"
    assert netatmo.commands == ["setthermmode", "setthermmode"]


async def test_a_refusal_is_not_repeated(smarther, netatmo):
    netatmo.errors["setthermmode"] = [LimitError(None)]
    with pytest.raises(LimitError):
        await smarther.set_mode("away")
    assert netatmo.commands == ["setthermmode"]


async def test_late_confirmation_goes_on_by_itself(smarther, netatmo):
    netatmo.lag = 3
    await smarther.set_schedule("s2")
    assert smarther.state.schedule == "s1"
    await asyncio.sleep(0.1)
    assert smarther.state.schedule == "s2"
    assert kinds(smarther)[-1] == "confirmed"


async def test_a_command_never_confirmed_is_declared(smarther, netatmo):
    netatmo.lag = 1000
    await smarther.set_schedule("s2")
    await asyncio.sleep(0.1)
    assert kinds(smarther)[-1] == "unconfirmed"


async def test_a_new_command_stops_waiting_for_the_previous(smarther, netatmo):
    netatmo.lag = 1000
    await smarther.set_schedule("s2")
    netatmo.lag = 0
    await smarther.set_temperature(22)
    await asyncio.sleep(0.1)
    assert "unconfirmed" not in kinds(smarther)
    confirmed = [data["name"] for kind, data in smarther.events if kind == "confirmed"]
    assert confirmed == ["temperature 22"]


async def test_limits_keep_the_last_values_and_grow_the_pause(smarther, netatmo):
    netatmo.errors["homesdata"] = [LimitError(None), LimitError(None), LimitError(600)]
    for _ in range(3):
        with pytest.raises(LimitError):
            await smarther.read()
    pauses = [data["pause"] for kind, data in smarther.events if kind == "read_failed"]
    assert pauses == [60, 120, 600]
    assert smarther.available
    assert smarther.state.setpoint == 20.5
    assert smarther.stale_since
    await smarther.read()
    assert smarther.stale_since is None


async def test_old_values_become_unavailable(smarther, netatmo, monkeypatch):
    monkeypatch.setattr(smarther, "_read_at", time.monotonic() - module.STALE_SECONDS - 1)
    assert not smarther.available


async def test_netatmo_says_it_is_unreachable(smarther, netatmo):
    netatmo.reachable = False
    await smarther.read()
    assert not smarther.available


async def test_polling_stops_when_the_hour_is_crowded_but_commands_do_not(
    smarther, netatmo, monkeypatch
):
    monkeypatch.setattr(module, "POLL_SECONDS", 0.001)
    netatmo.last_hour = module.HOURLY_READS
    task = asyncio.create_task(smarther.run())
    await asyncio.sleep(0.02)
    assert netatmo.calls == []
    await smarther.set_mode("away")
    assert smarther.state.mode == "away"
    netatmo.last_hour = 0
    netatmo.temperature = 19
    await asyncio.sleep(0.02)
    assert smarther.state.temperature == 19
    task.cancel()


async def test_polling_survives_incomplete_answers(smarther, netatmo, monkeypatch):
    monkeypatch.setattr(module, "POLL_SECONDS", 0.001)
    whole, netatmo._homesdata = netatmo._homesdata, lambda _body: {}
    task = asyncio.create_task(smarther.run())
    await asyncio.sleep(0.02)
    assert not task.done()
    assert smarther.stale_since
    netatmo._homesdata, netatmo.temperature = whole, 18
    smarther._paused_until = 0
    await asyncio.sleep(0.02)
    assert smarther.state.temperature == 18
    task.cancel()


async def test_lost_access_is_noticed_and_forgotten(smarther, netatmo):
    netatmo.errors["homesdata"] = [AccessError()]
    with pytest.raises(AccessError):
        await smarther.read()
    assert smarther.access_lost
    await smarther.read()
    assert not smarther.access_lost


async def test_only_heating_schedules_are_offered(smarther):
    assert smarther.state.schedules == {"s1": "Ottimale", "s2": "Comfort"}
    assert smarther.state.schedule == "s1"


async def test_a_notification_brings_the_reading_forward(smarther, netatmo, monkeypatch):
    monkeypatch.setattr(module, "NOTIFIED_GAP_SECONDS", 0.02)
    task = asyncio.create_task(smarther.run())
    await asyncio.sleep(0)
    netatmo.house = "away"
    for _ in range(20):
        smarther.notified()
    await asyncio.sleep(0.05)
    assert smarther.state.mode == "away"
    # Una lettura per tutto il gruppo.
    assert [path for path, _ in netatmo.calls] == ["homesdata", "homestatus"]
    netatmo.house = "schedule"
    smarther.notified()
    await asyncio.sleep(0.05)
    assert smarther.state.mode == "schedule"
    task.cancel()


async def test_too_many_notifications_do_not_use_up_the_hour(smarther, netatmo, monkeypatch):
    monkeypatch.setattr(module, "NOTIFIED_GAP_SECONDS", 0)
    netatmo.last_hour = module.HOURLY_NOTIFIED
    task = asyncio.create_task(smarther.run())
    await asyncio.sleep(0)
    smarther.notified()
    await asyncio.sleep(0.02)
    assert netatmo.calls == []
    task.cancel()


async def test_a_forgotten_address_is_registered_again(smarther, netatmo, monkeypatch):
    monkeypatch.setattr(module, "WEBHOOK_SECONDS", 0.005)
    netatmo.urls = ["https://altro.example"]
    netatmo.errors["webhooks"] = [LimitError(None)]
    task = asyncio.create_task(smarther.keep_webhook("https://casa.example/n"))
    await asyncio.sleep(0.03)
    assert netatmo.urls == ["https://altro.example", "https://casa.example/n"]
    netatmo.urls = []
    await asyncio.sleep(0.02)
    assert netatmo.urls == ["https://casa.example/n"]
    task.cancel()
