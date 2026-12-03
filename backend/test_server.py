import asyncio
import importlib.util
from pathlib import Path
from unittest.mock import MagicMock

import pytest


@pytest.fixture
def server_module(monkeypatch):
    monkeypatch.setenv("MONGO_URL", "mongodb://localhost:27017")
    monkeypatch.setenv("DB_NAME", "test_db")
    monkeypatch.setenv("SERVICE_API_TOKEN", "test-only-token-abcdefghijklmnopqrstuvwxyz")
    monkeypatch.setenv("CORS_ORIGINS", "https://trusted.example")
    path = Path(__file__).with_name("server.py")
    spec = importlib.util.spec_from_file_location("resynclab_test_server", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_required_config_fails_closed(monkeypatch, server_module):
    monkeypatch.delenv("SERVICE_API_TOKEN")
    with pytest.raises(RuntimeError, match="SERVICE_API_TOKEN"):
        server_module.required_config()


def test_token_dependency_requires_bearer_and_constant_time_compare(server_module):
    request = MagicMock()
    request.app.state.service_token = "test-only-token-abcdefghijklmnopqrstuvwxyz"
    check = server_module.require_service_token

    async def invoke(value):
        return await check(request, value)

    with pytest.raises(server_module.HTTPException) as missing:
        asyncio.run(invoke(None))
    assert missing.value.status_code == 401
    with pytest.raises(server_module.HTTPException) as invalid:
        asyncio.run(invoke("Bearer wrong"))
    assert invalid.value.status_code == 401
    assert asyncio.run(invoke("Bearer test-only-token-abcdefghijklmnopqrstuvwxyz")) is None


def test_cors_is_explicit_and_credentials_disabled(server_module):
    cors = next(m for m in server_module.app.user_middleware if m.cls is server_module.CORSMiddleware)
    assert cors.kwargs["allow_origins"] == ["https://trusted.example"]
    assert cors.kwargs["allow_credentials"] is False


def test_name_validation_is_bounded(server_module):
    assert server_module.StatusCheckCreate(client_name="valid").client_name == "valid"
    with pytest.raises(Exception):
        server_module.StatusCheckCreate(client_name="x" * 101)
    with pytest.raises(Exception):
        server_module.StatusCheckCreate(client_name="   ")


def test_body_size_guard_rejects_oversized_declared_body(server_module):
    async def app(scope, receive, send):
        pytest.fail("oversized request reached application")

    middleware = server_module.RequestGuardMiddleware(app)
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "path": "/api/status",
        "method": "POST",
        "headers": [(b"content-type", b"application/json"), (b"content-length", str(server_module.MAX_BODY_BYTES + 1).encode())],
        "client": ("127.0.0.1", 1234),
    }
    asyncio.run(middleware(scope, receive, send))
    assert sent[0]["status"] == 413
