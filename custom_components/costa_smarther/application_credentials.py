"""Le chiavi dell'applicazione Netatmo le conserva Home Assistant, non questa integrazione."""

from homeassistant.components.application_credentials import AuthorizationServer
from homeassistant.core import HomeAssistant

from .const import API


async def async_get_authorization_server(hass: HomeAssistant) -> AuthorizationServer:
    return AuthorizationServer(
        authorize_url=f"{API}/oauth2/authorize", token_url=f"{API}/oauth2/token"
    )
