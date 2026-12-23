"""L'unico punto da cui partono le richieste a Netatmo."""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any

from aiohttp import ClientError, ClientResponseError, ClientSession, ClientTimeout

from .const import API

TIMEOUT = ClientTimeout(total=15)
HOUR = 3600
LIMIT_CODE = 26
TOKEN_CODES = (2, 3)


class NetatmoError(Exception):
    """Richiesta non riuscita. `uncertain`: Netatmo potrebbe averla eseguita comunque."""

    def __init__(self, message: str, *, uncertain: bool = False) -> None:
        super().__init__(message)
        self.uncertain = uncertain


class LimitError(NetatmoError):
    """Troppe richieste. `retry_after`: secondi chiesti da Netatmo, se li dice."""

    def __init__(self, retry_after: float | None) -> None:
        super().__init__("Netatmo ha rifiutato la richiesta: limite superato")
        self.retry_after = retry_after


class AccessError(NetatmoError):
    """L'accesso non vale più: serve che l'utente autorizzi di nuovo."""

    def __init__(self) -> None:
        super().__init__("Accesso a Netatmo scaduto")


def _seconds(value: str | None) -> float | None:
    return float(value) if value and value.isdecimal() else None


class NetatmoApi:
    """`token` restituisce un accesso valido; `record` annota ogni richiesta, senza token."""

    def __init__(
        self,
        session: ClientSession,
        token: Callable[[], Awaitable[str]],
        record: Callable[..., None],
    ) -> None:
        self._session = session
        self._token = token
        self._record = record
        self._sent: deque[float] = deque()

    @property
    def last_hour(self) -> int:
        """Richieste partite nell'ultima ora."""
        while self._sent and self._sent[0] < time.monotonic() - HOUR:
            self._sent.popleft()
        return len(self._sent)

    async def webhooks(self) -> list[str]:
        """Gli indirizzi a cui Netatmo manda le notifiche di questa applicazione."""
        listed = await self.request("webhooks/v1", method="GET", root="")
        return [item.get("url") for item in listed] if isinstance(listed, list) else []

    async def add_webhook(self, url: str) -> None:
        await self.request("webhooks/v1", {"url": url}, root="")

    async def request(
        self,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        method: str = "POST",
        root: str = "api/",
    ) -> Any:
        started = time.monotonic()
        seen: dict[str, Any] = {"status": None, "code": None}
        try:
            headers = {"Authorization": f"Bearer {await self._access()}"}
            self._sent.append(time.monotonic())
            return await self._send(method, f"{API}/{root}{path}", body or {}, headers, seen)
        except (ClientError, TimeoutError, ValueError) as error:
            raise NetatmoError(
                f"Netatmo non risponde ({type(error).__name__})", uncertain=True
            ) from error
        finally:
            took = round((time.monotonic() - started) * 1000)
            self._record("netatmo", "request", path=path, ms=took, **seen)

    async def _access(self) -> str:
        try:
            return await self._token()
        except ClientResponseError as error:
            if error.status in (400, 401, 403):
                raise AccessError from error
            raise NetatmoError("Netatmo non rinnova l'accesso") from error
        except (ClientError, TimeoutError) as error:
            raise NetatmoError("Netatmo non rinnova l'accesso") from error

    async def _send(
        self,
        method: str,
        url: str,
        body: dict[str, Any],
        headers: dict[str, str],
        seen: dict[str, Any],
    ) -> Any:
        async with self._session.request(
            method, url, json=None if method == "GET" else body, headers=headers, timeout=TIMEOUT
        ) as response:
            status = seen["status"] = response.status
            retry_after = _seconds(response.headers.get("Retry-After"))
            if status >= 500:
                raise NetatmoError(f"Netatmo ha un guasto ({status})", uncertain=True)
            answer = await response.json(content_type=None)
        if not isinstance(answer, dict):
            raise ValueError("risposta senza dati")
        result = answer.get("body") or {}
        # `setstate` risponde 200 anche quando rifiuta una stanza.
        errors = result.get("errors") if isinstance(result, dict) else None
        error = answer.get("error") or (errors[0] if errors else None)
        code = seen["code"] = error.get("code") if isinstance(error, dict) else None
        if status == 429 or code == LIMIT_CODE:
            raise LimitError(retry_after)
        if status == 401 or (status == 403 and code in TOKEN_CODES):
            raise AccessError
        if status != 200 or error:
            raise NetatmoError(f"Netatmo ha rifiutato la richiesta ({status}, codice {code})")
        return result
