"""L'integrazione dentro un Home Assistant vero, con la lampada finta al posto della radio."""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from bleak.exc import BleakError
from fake_lamp import FAST, FakeLamp
from habluetooth.wrappers import HaBleakClientWrapper
from homeassistant.config_entries import SOURCE_BLUETOOTH, ConfigEntryState
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import HomeAssistantError
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.costa_govee_ble import ble
from custom_components.costa_govee_ble.const import DOMAIN
from custom_components.costa_govee_ble.diagnostics import async_get_config_entry_diagnostics
from custom_components.costa_govee_ble.link import LampAbsent, LampLink, LinkError
from custom_components.costa_govee_ble.protocol import NOTIFY_UUID, WRITE_UUID
from custom_components.costa_govee_ble.trace import Trace

ADDRESS = "AA:BB:CC:DD:EE:FF"
ENTITY = "light.lampada_sala"
MODULE = "custom_components.costa_govee_ble"


@pytest.fixture
async def lamp(hass, tmp_path):
    lamp = FakeLamp()
    entry = MockConfigEntry(
        domain=DOMAIN, title="Lampada Sala", unique_id=ADDRESS, data={"address": ADDRESS}
    )
    entry.add_to_hass(hass)
    lamp.entry = entry
    with (
        # La radio non serve: il componente `bluetooth` non va avviato.
        patch("homeassistant.setup.async_process_deps_reqs", AsyncMock()),
        patch("homeassistant.setup._async_process_dependencies", AsyncMock(return_value=[])),
        patch(f"{MODULE}.connector", lambda hass, address, record: lamp.connect),
        patch(f"{MODULE}.listen"),
        patch(f"{MODULE}.Trace", lambda: Trace(tmp_path / "costa" / "trace.db")),
        patch(f"{MODULE}.LampLink", lambda connect, record: LampLink(connect, record, FAST)),
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        await wait_for(hass, lambda state: state.state == "on" and state.attributes["brightness"])
        yield lamp
        if entry.state is ConfigEntryState.LOADED:
            assert await hass.config_entries.async_unload(entry.entry_id)


async def wait_for(hass, condition):
    async with asyncio.timeout(2):
        while not ((state := hass.states.get(ENTITY)) and condition(state)):
            await asyncio.sleep(0.001)
    return state


async def turn(hass, service, **data):
    await hass.services.async_call("light", service, {"entity_id": ENTITY, **data}, blocking=True)
    return hass.states.get(ENTITY)


async def test_state_is_read_not_assumed(hass, lamp):
    state = hass.states.get(ENTITY)
    assert "assumed_state" not in state.attributes
    assert state.attributes["brightness"] == 255


async def test_color_white_brightness_and_off(hass, lamp):
    state = await turn(hass, "turn_on", rgb_color=[255, 0, 0])
    assert (state.attributes["color_mode"], state.attributes["rgb_color"]) == ("rgb", (255, 0, 0))
    state = await turn(hass, "turn_on", color_temp_kelvin=4000)
    assert state.attributes["color_mode"] == "color_temp"
    assert state.attributes["color_temp_kelvin"] == 4000
    for percent in (1, 5, 40, 85, 100):
        await turn(hass, "turn_on", brightness_pct=percent)
        assert lamp.brightness == percent
    assert (await turn(hass, "turn_off")).state == "off"
    assert lamp.on is False


async def test_command_without_answer_is_an_error(hass, lamp):
    lamp.mute = True
    with pytest.raises(HomeAssistantError):
        await turn(hass, "turn_on", rgb_color=[255, 0, 0])
    await wait_for(hass, lambda state: state.state == "unavailable")


async def test_removing_the_lamp_closes_the_link(hass, lamp):
    assert await hass.config_entries.async_unload(lamp.entry.entry_id)
    await hass.async_block_till_done()
    assert lamp.open == 0


async def test_diagnostics_without_address(hass, lamp):
    await turn(hass, "turn_on", rgb_color=[255, 0, 0])
    data = await async_get_config_entry_diagnostics(hass, lamp.entry)
    assert data["stats"]["commands"] == 1
    assert ADDRESS not in str(data)


async def test_trace_is_saved_and_can_be_turned_off(hass, lamp, tmp_path):
    await turn(hass, "turn_on", rgb_color=[255, 0, 0])
    trace = hass.data[DOMAIN]
    trace.flush()
    db = sqlite3.connect(tmp_path / "costa" / "trace.db")
    kinds = {kind for (kind,) in db.execute("SELECT kind FROM trace WHERE source = 'govee'")}
    assert {"connected", "sent", "received", "command", "command_confirmed"} <= kinds

    db.execute("INSERT INTO settings VALUES ('trace', 'off')")
    db.commit()
    count = "SELECT count(*) FROM trace"
    before = db.execute(count).fetchone()
    trace.record("x", "sent")
    trace.flush()
    assert db.execute(count).fetchone() == before
    db.close()


async def test_every_light_of_the_house_is_traced(hass, lamp, tmp_path):
    hass.states.async_set("light.bagno", "on", {"brightness": 10, "rgb_color": (1, 2, 3)})
    hass.states.async_set("sensor.altro", "1")
    await turn(hass, "turn_off")
    await hass.async_block_till_done()
    hass.data[DOMAIN].flush()
    with closing(sqlite3.connect(tmp_path / "costa" / "trace.db")) as db:
        rows = set(db.execute("SELECT device, kind FROM trace WHERE source = 'ha'"))
    assert {("light.bagno", "state"), (ENTITY, "state"), ("light", "call")} == rows


async def test_trace_failure_does_not_raise(tmp_path):
    (tmp_path / "file").write_text("")
    trace = Trace(tmp_path / "file" / "trace.db")
    trace.record("x", "sent")
    trace.flush()


async def test_discovery(hass):
    found = SimpleNamespace(name="ihoment_H6008_TEST", address=ADDRESS)
    with (
        patch("homeassistant.setup.async_process_deps_reqs", AsyncMock()),
        patch("homeassistant.setup._async_process_dependencies", AsyncMock(return_value=[])),
        patch(f"{MODULE}.listen"),
        patch(f"{MODULE}.async_setup_entry", return_value=True),
    ):
        flow = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=found
        )
        assert (flow["type"], flow["step_id"]) == (FlowResultType.FORM, "confirm")
        result = await hass.config_entries.flow.async_configure(flow["flow_id"], {})
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert result["data"] == {"address": ADDRESS}
        again = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=found
        )
        assert again["reason"] == "already_configured"


async def test_radio_errors_become_link_errors(hass):
    client = AsyncMock()
    connect = ble.connector(hass, ADDRESS, lambda kind, **data: None)
    device = f"{MODULE}.ble.bluetooth.async_ble_device_from_address"
    with patch(device, return_value=None), pytest.raises(LampAbsent):
        await connect(print, print)

    with (
        patch(device, return_value=object()),
        patch(f"{MODULE}.ble.bluetooth.async_last_service_info", return_value=None),
        patch(f"{MODULE}.ble.establish_connection", AsyncMock(return_value=client)),
    ):
        link = await connect(print, print)
        assert client.start_notify.call_args.args[0] == NOTIFY_UUID
        await link.write(b"x")
        client.write_gatt_char.assert_awaited_with(WRITE_UUID, b"x", response=False)
        client.write_gatt_char.side_effect = BleakError("caduto")
        with pytest.raises(LinkError):
            await link.write(b"x")

        # La caduta di un tentativo interno non riguarda il collegamento riuscito dopo.
        drops = []

        async def second_try(*_, disconnected_callback, **__):
            disconnected_callback(client)
            client.dropped = disconnected_callback
            return client

        with patch(f"{MODULE}.ble.establish_connection", second_try):
            await connect(print, lambda: drops.append(1))
        assert drops == []
        client.dropped(client)
        assert drops == [1]

        # Collegata ma senza risposte: non deve restare aperta.
        client.start_notify.side_effect = BleakError("no")
        with pytest.raises(LinkError):
            await connect(print, print)
        client.disconnect.assert_awaited()


def test_slow_pace_replaces_the_library_one():
    """Il metodo sostituito deve esistere nella libreria, altrimenti il ritmo resta il suo."""
    assert hasattr(HaBleakClientWrapper, "_load_conn_params")
    manager = MagicMock()
    with patch(f"{MODULE}.ble.get_manager", return_value=manager):
        ble.PatientClient._load_conn_params(
            object(), SimpleNamespace(adapter_idx=0), SimpleNamespace(address=ADDRESS), "fast"
        )
    load = manager.get_bluez_mgmt_ctl.return_value.load_conn_params_explicit
    load.assert_called_once_with(0, ADDRESS, 1, 40, 40, 0, 1000)
