"""Come si leggono le risposte e i rifiuti di Netatmo."""

import pytest
from aiohttp import ClientConnectionError, ClientResponseError
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from custom_components.costa_smarther.api import AccessError, LimitError, NetatmoApi, NetatmoError

URL = "https://api.netatmo.com/api/setstate"


@pytest.fixture
def events():
    return []


@pytest.fixture
async def api(hass, aioclient_mock, events):
    async def token():
        return "segreto"

    session = async_get_clientsession(hass)
    return NetatmoApi(session, token, lambda *_, **data: events.append(data))


@pytest.mark.parametrize(
    ("status", "answer", "error", "uncertain"),
    [
        (429, {"error": {"code": 26}}, LimitError, False),
        (403, {"error": {"code": 26}}, LimitError, False),
        (403, {"error": {"code": 3}}, AccessError, False),
        (401, {}, AccessError, False),
        (400, {"error": {"code": 21}}, NetatmoError, False),
        (503, {}, NetatmoError, True),
        (200, {"body": {"errors": [{"code": 6, "id": "m"}]}}, NetatmoError, False),
    ],
)
async def test_refusals(api, aioclient_mock, events, status, answer, error, uncertain):
    aioclient_mock.post(URL, status=status, json=answer)
    with pytest.raises(error) as caught:
        await api.request("setstate", {"home": {}})
    assert type(caught.value) is error
    assert caught.value.uncertain is uncertain
    assert events[0]["status"] == status
    assert "segreto" not in str(events) + str(caught.value)


async def test_retry_after(api, aioclient_mock):
    aioclient_mock.post(URL, status=429, json={}, headers={"Retry-After": "90"})
    with pytest.raises(LimitError) as caught:
        await api.request("setstate")
    assert caught.value.retry_after == 90


@pytest.mark.parametrize("error", [ClientConnectionError(), TimeoutError()])
async def test_a_broken_network_leaves_the_outcome_uncertain(api, aioclient_mock, error):
    aioclient_mock.post(URL, exc=error)
    with pytest.raises(NetatmoError) as caught:
        await api.request("setstate")
    assert caught.value.uncertain


async def test_an_answer_that_is_not_json_leaves_the_outcome_uncertain(api, aioclient_mock):
    aioclient_mock.post(URL, text="<html>")
    with pytest.raises(NetatmoError) as caught:
        await api.request("setstate")
    assert caught.value.uncertain


async def test_requests_are_counted(api, aioclient_mock, monkeypatch):
    aioclient_mock.post(URL, json={"status": "ok"})
    await api.request("setstate")
    await api.request("setstate")
    assert api.last_hour == 2
    now = __import__("time").monotonic() + 3601
    monkeypatch.setattr("custom_components.costa_smarther.api.time.monotonic", lambda: now)
    assert api.last_hour == 0


async def test_a_refused_token_asks_for_a_new_access(hass):
    async def token():
        raise ClientResponseError(None, (), status=400)

    api = NetatmoApi(async_get_clientsession(hass), token, lambda *_, **__: None)
    with pytest.raises(AccessError):
        await api.request("homesdata")


async def test_webhooks(api, aioclient_mock):
    url = "https://api.netatmo.com/webhooks/v1"
    aioclient_mock.get(url, json={"body": [{"url": "https://casa.example/n"}]})
    aioclient_mock.post(url, json={"status": "ok"})
    assert await api.webhooks() == ["https://casa.example/n"]
    await api.add_webhook("https://altra.example/n")
    assert aioclient_mock.mock_calls[-1][2] == {"url": "https://altra.example/n"}
