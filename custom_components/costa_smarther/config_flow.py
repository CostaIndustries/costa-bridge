"""Accesso a Netatmo con l'applicazione dell'utente."""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

import probatio as vol
from homeassistant.config_entries import (
    SOURCE_REAUTH,
    ConfigEntry,
    ConfigFlowResult,
    OptionsFlowWithReload,
)
from homeassistant.core import callback
from homeassistant.helpers.config_entry_oauth2_flow import AbstractOAuth2FlowHandler

from .const import CONF_WEBHOOK, DOMAIN, SCOPES


class SmartherConfigFlow(AbstractOAuth2FlowHandler, domain=DOMAIN):
    DOMAIN = DOMAIN

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> SmartherOptionsFlow:
        return SmartherOptionsFlow()

    @property
    def logger(self) -> logging.Logger:
        return logging.getLogger(__name__)

    @property
    def extra_authorize_data(self) -> dict[str, Any]:
        return {"scope": " ".join(SCOPES)}

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        # Un accesso lasciato a metà nel browser non deve bloccare il successivo.
        await self.async_set_unique_id(DOMAIN, raise_on_progress=False)
        if self.source != SOURCE_REAUTH:
            self._abort_if_unique_id_configured()
        return await super().async_step_user(user_input)

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is None:
            return self.async_show_form(step_id="reauth_confirm")
        return await self.async_step_user()

    async def async_oauth_create_entry(self, data: dict[str, Any]) -> ConfigFlowResult:
        if self.source == SOURCE_REAUTH:
            return self.async_update_reload_and_abort(self._get_reauth_entry(), data=data)
        return self.async_create_entry(title="Smarther", data=data)


class SmartherOptionsFlow(OptionsFlowWithReload):
    """Indirizzo pubblico del bridge a cui Netatmo manda le notifiche. Vuoto: solo letture."""

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors = {}
        if user_input is not None:
            url = user_input.get(CONF_WEBHOOK, "").strip()
            if not url or url.startswith("https://"):
                return self.async_create_entry(data={CONF_WEBHOOK: url} if url else {})
            errors[CONF_WEBHOOK] = "not_https"
        current = {"suggested_value": self.config_entry.options.get(CONF_WEBHOOK, "")}
        schema = vol.Schema({vol.Optional(CONF_WEBHOOK, description=current): str})
        return self.async_show_form(step_id="init", data_schema=schema, errors=errors)
