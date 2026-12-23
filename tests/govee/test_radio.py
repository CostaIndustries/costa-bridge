"""La lettura degli eventi grezzi del chip Bluetooth."""

from __future__ import annotations

import pytest

from custom_components.costa_govee_ble.radio import RadioDecoder

LAMP = "AA:BB:CC:DD:EE:FF"
ADDRESS = "ffeeddccbbaa"
OPENED = "043e13" + "01004000" + "0000" + ADDRESS + "2700" + "0000" + "f401" + "00"
OPENED_EXTENDED = "043e1f0a00400000" + "00" + ADDRESS + "00" * 12 + "270000002a0000"


@pytest.mark.parametrize("opened", [OPENED, OPENED_EXTENDED])
def test_link_opened_and_closed(opened):
    seen = []
    decoder = RadioDecoder(lambda device, kind, **data: seen.append((device, kind, data)))
    decoder.feed(bytes.fromhex(opened))
    decoder.feed(bytes.fromhex("0405040040003e"))
    assert seen[0][:2] == (LAMP, "opened")
    assert seen[0][2]["interval_ms"] == 48.75
    assert seen[1] == (LAMP, "closed", {"source": "radio", "reason": "0x3e"})


def test_commands_and_broken_packets():
    seen = []
    decoder = RadioDecoder(lambda device, kind, **data: seen.append((kind, data)))
    for packet in ("010c20020100", "010c20020000", "01030c00", "043e0201", "040f0400010620"):
        decoder.feed(bytes.fromhex(packet))
    kinds = [kind for kind, _ in seen]
    assert kinds == ["scan", "scan", "undecoded"]
    assert [data.get("on") for _, data in seen[:2]] == [True, False]
