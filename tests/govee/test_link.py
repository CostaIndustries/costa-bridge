"""Il collegamento contro la lampada finta."""

from __future__ import annotations

import asyncio
import contextlib

import pytest
from fake_lamp import FAST, FakeLamp, answer

from custom_components.costa_govee_ble import protocol
from custom_components.costa_govee_ble.link import CommandFailed, LampLink, Target, Timing

RED = Target(on=True, rgb=(255, 0, 0), brightness=40)


@contextlib.asynccontextmanager
async def linked(lamp: FakeLamp, timing: Timing = FAST):
    link = LampLink(lamp.connect, lamp.record, timing)
    task = asyncio.create_task(link.run())
    try:
        yield link
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


async def until(condition) -> None:
    async with asyncio.timeout(1):
        while not condition():
            await asyncio.sleep(0.001)


def test_messages_match_the_ones_captured_from_the_lamp():
    assert protocol.ask(protocol.POWER).hex() == "aa01" + "00" * 17 + "ab"
    assert protocol.set_brightness(100).hex() == "330464" + "00" * 16 + "53"
    assert protocol.read(bytes.fromhex("aa0101" + "00" * 16 + "aa")) == (1, True)
    assert protocol.read(bytes.fromhex("aa0464" + "00" * 16 + "ca")) == (4, 100)
    assert protocol.read(answer(5, 0x0D, 255, 177, 109, 0x0B, 0xB8)) == (5, 3000)
    assert protocol.read(answer(5, 0x04, 1)) == (5, None)
    assert protocol.read(bytes.fromhex("aa0101" + "00" * 16 + "ab")) is None
    white = protocol.set_kelvin(4000, (255, 206, 166))
    assert white[:11] == bytes([0x33, 5, 0x0D, 255, 255, 255, 0x0F, 0xA0, 255, 206, 166])


async def test_shows_what_the_lamp_declares():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        assert not link.available
        await until(lambda: link.state.color == (0, 255, 0))
        assert (link.available, link.state.on, link.state.brightness) == (True, True, 100)
        lamp.brightness = 30  # cambiata da un'altra app
        await until(lambda: link.state.brightness == 30)


async def test_command_is_read_back():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await link.apply(RED)
        assert (lamp.color, link.state.color, link.state.brightness) == ((255, 0, 0),) * 2 + (40,)
        await link.apply(Target(on=True, kelvin=4000))
        assert link.state.color == 4000
        await link.apply(Target(on=False))
        assert (lamp.on, link.state.on) == (False, False)


async def test_command_sent_while_disconnected_waits():
    """Il guasto di Sala 1: il comando arrivato a collegamento caduto veniva scartato."""
    lamp = FakeLamp()
    lamp.fail_connects = 5
    async with linked(lamp) as link:
        await link.apply(RED)
        assert lamp.color == (255, 0, 0)
        assert lamp.connects == 6


async def test_lost_writes_are_repeated():
    lamp = FakeLamp()
    lamp.lose_writes = 3
    async with linked(lamp) as link:
        await link.apply(RED)
        assert lamp.color == (255, 0, 0)
        assert link.stats.commands_repeated == 1


async def test_link_broken_in_the_middle_of_a_command():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
        lamp.break_on_write = True
        await link.apply(RED)
        assert lamp.color == (255, 0, 0)
        assert lamp.max_open == 1  # mai due collegamenti insieme


async def test_old_value_answered_for_a_while_is_not_a_failure():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
        lamp.stale_answers = 3
        await link.apply(RED)
        assert link.state.color == (255, 0, 0)
        assert link.stats.commands_repeated == 0


async def test_never_says_done_without_an_answer():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
        lamp.mute = True
        with pytest.raises(CommandFailed):
            await link.apply(RED)
        assert link.state.color == (0, 255, 0)  # l'ultimo dichiarato, non quello sperato
        await until(lambda: not link.available)


async def test_gives_up_within_the_limit_when_the_lamp_has_no_power():
    lamp = FakeLamp()
    lamp.present = False
    timing = Timing(**{**vars(FAST), "command": 0.05})
    async with linked(lamp, timing) as link:
        with pytest.raises(CommandFailed):
            await link.apply(RED)
        assert not link.available
        assert lamp.written == []


async def test_reconnects_by_itself_and_reports_unreachable():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        changes = []
        link.on_change = lambda: changes.append(link.available)
        await until(lambda: link.state.color)
        lamp.present = False
        lamp.cut()
        await until(lambda: not link.available)
        lamp.present = True
        await until(lambda: link.available)
        assert changes[0] is True and False in changes and changes[-1] is True


async def test_short_drop_does_not_flicker():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
        lamp.cut()
        await until(lambda: lamp.connects == 2 and lamp.open == 1)
        assert link.available


async def test_mute_lamp_is_disconnected_and_reopened():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
        lamp.mute = True
        await until(lambda: lamp.connects == 2)
        assert lamp.max_open == 1


async def test_closes_the_link_when_removed():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await until(lambda: link.state.color)
    assert lamp.open == 0


async def test_concurrent_commands_do_not_mix():
    lamp = FakeLamp()
    async with linked(lamp) as link:
        await asyncio.gather(link.apply(RED), link.apply(Target(on=True, rgb=(0, 0, 255))))
        assert lamp.color == (0, 0, 255)
        assert lamp.brightness == 40


async def test_every_signal_is_traced():
    lamp = FakeLamp()
    lamp.fail_connects = 1
    lamp.lose_writes = 3
    async with linked(lamp) as link:
        await link.apply(RED)
        lamp.cut()
        await until(lambda: "disconnected" in lamp.signals)
        lamp.present = False
        await until(lambda: "silent" in lamp.signals)
        lamp.present = True
    expected = {"connect_failed", "connected", "sent", "received", "command", "command_repeated"}
    assert expected | {"command_confirmed", "absent"} <= set(lamp.signals)


async def test_unexpected_error_does_not_stop_the_link():
    lamp = FakeLamp()
    connect, lamp.connect = lamp.connect, None

    async def broken_once(*args):
        if "crashed" not in lamp.signals:
            raise ValueError("imprevisto")
        return await connect(*args)

    lamp.connect = broken_once
    async with linked(lamp) as link:
        await until(lambda: link.available)
