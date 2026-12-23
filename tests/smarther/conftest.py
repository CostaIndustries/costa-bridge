import pytest


@pytest.fixture(autouse=True)
def _custom_components(enable_custom_integrations):
    """Home Assistant ignora le integrazioni personali se il test non lo chiede."""
