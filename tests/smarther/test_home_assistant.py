"""L'integrazione dentro Home Assistant."""

import hashlib
import hmac
import json
from unittest.mock import patch

import pytest
from fake_netatmo import FakeNetatmo
from homeassistant.components.application_credentials import (
    ClientCredential,
    async_import_client_credential,
)
from homeassistant.config_entries import ConfigEntryState
from homeassistant.exceptions import HomeAssistantError
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.costa_smarther.api import AccessError, LimitError

DOMAIN = "costa_smarther"
CLIMATE = "climate.smarther"


@pytest.fixture
def netatmo():
    fake = FakeNetatmo()
    with patch("custom_components.costa_smarther.NetatmoApi", return_value=fake):
        yield fake


@pytest.fixture
async def entry(hass):
    assert await async_setup_component(hass, "application_credentials", {})
    await async_import_client_credential(hass, DOMAIN, ClientCredential("id", "chiave"), "prova")
    token = {"access_token": "a", "refresh_token": "r", "expires_at": 9e9, "expires_in": 9e9}
    entry = MockConfigEntry(
        domain=DOMAIN, unique_id=DOMAIN, data={"auth_implementation": "prova", "token": token}
    )
    entry.add_to_hass(hass)
    return entry


@pytest.fixture
async def running(hass, entry, netatmo):
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    yield entry
    assert await hass.config_entries.async_unload(entry.entry_id)


async def act(hass, service, domain="climate", entity=CLIMATE, **data):
    data["entity_id"] = entity
    await hass.services.async_call(domain, service, data, blocking=True)


async def test_every_reading_has_a_fixed_name(hass, running):
    states = {state.entity_id: state.state for state in hass.states.async_all()}
    assert states == {
        CLIMATE: "auto",
        "select.smarther_schedule": "Ottimale",
        "binary_sensor.smarther_boiler": "off",
        "binary_sensor.smarther_open_window": "off",
        "sensor.smarther_temperature": "20.8",
        "sensor.smarther_humidity": "64",
        "sensor.smarther_setpoint_mode": "schedule",
        "sensor.smarther_setpoint_end_time": "unknown",
        "sensor.smarther_wifi": "55",
    }
    attributes = hass.states.get(CLIMATE).attributes
    assert (attributes["temperature"], attributes["current_humidity"]) == (20.5, 64)
    assert attributes["preset_modes"] == ["away", "boost", "frost_guard", "schedule"]


async def test_commands(hass, running, netatmo):
    await act(hass, "set_temperature", temperature=22)
    assert hass.states.get(CLIMATE).attributes["preset_mode"] == "manual"
    await act(hass, "set_preset_mode", preset_mode="away")
    assert hass.states.get(CLIMATE).attributes["preset_mode"] == "away"
    assert hass.states.get("sensor.smarther_setpoint_mode").state == "away"
    await act(hass, "set_hvac_mode", hvac_mode="auto")
    assert hass.states.get(CLIMATE).attributes["temperature"] == 20.5
    await act(hass, "select_option", "select", "select.smarther_schedule", option="Comfort")
    assert netatmo.schedule == "s2"
    await act(hass, "set_temperature_for", DOMAIN, temperature=30, minutes=15)
    assert hass.states.get("sensor.smarther_setpoint_end_time").state != "unknown"
    await act(hass, "set_mode_for", DOMAIN, mode="frost_guard", minutes=15)
    assert (netatmo.house, netatmo.room["therm_setpoint_mode"]) == ("hg", "home")


async def test_a_refusal_reaches_who_asked(hass, running, netatmo):
    netatmo.errors["setthermmode"] = [LimitError(None)]
    with pytest.raises(HomeAssistantError, match="limite superato"):
        await act(hass, "set_preset_mode", preset_mode="away")


async def test_failed_readings_keep_the_values(hass, running, netatmo):
    netatmo.errors["homesdata"] = [LimitError(None)]
    with pytest.raises(LimitError):
        await running.runtime_data.read()
    state = hass.states.get(CLIMATE)
    assert (state.state, state.attributes["temperature"]) == ("auto", 20.5)
    assert state.attributes["stale_since"]


async def test_lost_access_asks_to_sign_in_again(hass, running, netatmo):
    netatmo.errors["homesdata"] = [AccessError()]
    with pytest.raises(AccessError):
        await running.runtime_data.read()
    await hass.async_block_till_done()
    flows = hass.config_entries.flow.async_progress_by_handler(DOMAIN)
    assert [flow["step_id"] for flow in flows] == ["reauth_confirm"]


async def test_netatmo_down_at_start_is_retried(hass, entry, netatmo):
    netatmo.errors["homesdata"] = [LimitError(None)]
    await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_RETRY


async def test_without_keys_the_user_is_told(hass):
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": "user"})
    assert result["reason"] == "missing_credentials"


async def notify(hass, body, secret="chiave"):
    signature = hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()
    return await hass.services.async_call(
        DOMAIN,
        "receive_notification",
        {"body": body, "signature": signature},
        blocking=True,
        return_response=True,
    )


async def test_only_notifications_signed_by_netatmo_count(hass, running):
    events = []
    body = json.dumps(
        {"push_type": "home_event_changed", "event_type": "therm_mode", "home_name": "Casa è mia"},
        ensure_ascii=False,
    )
    with (
        patch.object(running.runtime_data, "notified") as notified,
        patch(
            "custom_components.costa_smarther._record",
            return_value=lambda *args, **data: events.append((args, data)),
        ),
    ):
        assert await notify(hass, body, "un'altra") == {"accepted": False}
        notified.assert_not_called()
        assert await notify(hass, body) == {"accepted": True}
        notified.assert_called_once()
        assert await notify(hass, "[1]") == {"accepted": True}
    assert events[1][1]["event"] == "therm_mode"
    assert "mia" not in str(events)


async def test_the_address_is_an_option(hass, running, netatmo):
    flow = await hass.config_entries.options.async_init(running.entry_id)
    flow = await hass.config_entries.options.async_configure(
        flow["flow_id"], {"webhook_url": "http://casa.example"}
    )
    assert flow["errors"] == {"webhook_url": "not_https"}
    await hass.config_entries.options.async_configure(
        flow["flow_id"], {"webhook_url": "https://casa.example/n"}
    )
    await hass.async_block_till_done()
    assert netatmo.urls == ["https://casa.example/n"]
