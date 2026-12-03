import hmac
import logging
import os
import time
import uuid
from contextlib import asynccontextmanager
from urllib.parse import urlsplit
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Optional

from dotenv import load_dotenv
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, Request
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel, ConfigDict, Field
from pymongo import ASCENDING, DESCENDING, IndexModel
from pymongo.uri_parser import parse_uri
from starlette.middleware.cors import CORSMiddleware
from starlette.types import ASGIApp, Message, Receive, Scope, Send

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / ".env")
logger = logging.getLogger(__name__)
MAX_BODY_BYTES = 16 * 1024
RATE_LIMIT_REQUESTS = 60
RATE_LIMIT_WINDOW_SECONDS = 60

INDEXES: dict[str, list[IndexModel]] = {
    "status_checks": [
        IndexModel([("id", ASCENDING)], name="id", unique=True),
        IndexModel([("timestamp", DESCENDING)], name="timestamp_desc"),
    ],
}


def required_config() -> tuple[str, str, str, list[str]]:
    mongo_url = os.getenv("MONGO_URL", "").strip()
    db_name = os.getenv("DB_NAME", "").strip()
    service_token = os.getenv("SERVICE_API_TOKEN", "")
    origins = [origin.strip().rstrip("/") for origin in os.getenv("CORS_ORIGINS", "").split(",") if origin.strip()]
    missing = [name for name, value in (("MONGO_URL", mongo_url), ("DB_NAME", db_name), ("SERVICE_API_TOKEN", service_token), ("CORS_ORIGINS", origins)) if not value]
    if missing:
        raise RuntimeError("Missing required backend configuration: " + ", ".join(missing))
    if len(service_token) < 32:
        raise RuntimeError("SERVICE_API_TOKEN must contain at least 32 characters")
    try:
        parse_uri(mongo_url)
    except Exception as exc:
        raise RuntimeError("MONGO_URL must be a valid MongoDB connection URI") from exc
    if not db_name.replace("_", "").replace("-", "").isalnum():
        raise RuntimeError("DB_NAME may contain only letters, digits, underscores, and hyphens")
    for origin in origins:
        parsed = urlsplit(origin)
        if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise RuntimeError("CORS_ORIGINS must be a comma-separated list of explicit http(s) origins; wildcard is not allowed")
    return mongo_url, db_name, service_token, origins


async def ensure_indexes(db) -> None:
    for collection, models in INDEXES.items():
        for model in models:
            try:
                await db[collection].create_indexes([model])
            except Exception:
                logger.exception("Failed to create index %s.%s", collection, model.document["name"])


@asynccontextmanager
async def lifespan(app: FastAPI):
    mongo_url, db_name, service_token, _ = required_config()
    client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=5000)
    app.state.mongo_client = client
    app.state.db = client[db_name]
    app.state.service_token = service_token
    try:
        await ensure_indexes(app.state.db)
        yield
    finally:
        client.close()


app = FastAPI(lifespan=lifespan)
api_router = APIRouter(prefix="/api")


class StatusCheck(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    client_name: str = Field(min_length=1, max_length=100, pattern=r".*\S.*")
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class StatusCheckCreate(BaseModel):
    client_name: str = Field(min_length=1, max_length=100, pattern=r".*\S.*")


async def require_service_token(request: Request, authorization: Annotated[Optional[str], Header()] = None) -> None:
    expected = getattr(request.app.state, "service_token", None)
    if not expected:
        raise HTTPException(status_code=503, detail="Service authentication is not configured")
    scheme, _, supplied = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing bearer token", headers={"WWW-Authenticate": "Bearer"})


@api_router.get("/")
async def root():
    return {"message": "Hello World"}


@api_router.post("/status", response_model=StatusCheck, dependencies=[Depends(require_service_token)])
async def create_status_check(input: StatusCheckCreate, request: Request):
    status_obj = StatusCheck(client_name=input.client_name.strip())
    doc = status_obj.model_dump()
    doc["timestamp"] = doc["timestamp"].isoformat()
    await request.app.state.db.status_checks.insert_one(doc)
    return status_obj


@api_router.get("/status", response_model=list[StatusCheck], dependencies=[Depends(require_service_token)])
async def get_status_checks(request: Request, limit: int = Query(20, ge=1, le=100)):
    status_checks = await request.app.state.db.status_checks.find({}, {"_id": 0}).sort("timestamp", -1).limit(limit).to_list(limit)
    for check in status_checks:
        if isinstance(check["timestamp"], str):
            check["timestamp"] = datetime.fromisoformat(check["timestamp"])
    return status_checks


app.include_router(api_router)


class RequestGuardMiddleware:
    """Bound request bodies and apply a small per-process status-route rate limit."""

    def __init__(self, app: ASGIApp):
        self.app = app
        self.hits: dict[str, list[float]] = {}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        method = scope.get("method", "")
        if path not in ("/api/status", "/api/status/") or method not in ("GET", "POST"):
            await self.app(scope, receive, send)
            return
        if method == "POST":
            content_type = dict(scope.get("headers", [])).get(b"content-type", b"").split(b";", 1)[0].strip().lower()
            if content_type != b"application/json":
                await self._reject(send, 415, "Content-Type must be application/json")
                return

        headers = {key.lower(): value for key, value in scope.get("headers", [])}
        if method == "POST" and headers.get(b"transfer-encoding", b"").lower() not in (b"", b"identity"):
            await self._reject(send, 400, "Chunked request bodies are not supported")
            return
        if method == "POST":
            try:
                content_length = int(headers.get(b"content-length", b"0"))
            except ValueError:
                content_length = MAX_BODY_BYTES + 1
            if content_length > MAX_BODY_BYTES:
                await self._reject(send, 413, "Request body too large")
                return

        client = scope.get("client") or ("unknown", 0)
        bucket = f"{client[0]}:{path}"
        now = time.monotonic()
        times = [t for t in self.hits.get(bucket, []) if now - t < RATE_LIMIT_WINDOW_SECONDS]
        if len(times) >= RATE_LIMIT_REQUESTS:
            self.hits[bucket] = times
            await self._reject(send, 429, "Too many requests")
            return
        times.append(now)
        self.hits[bucket] = times
        if len(self.hits) > 4096:
            self.hits = {key: value for key, value in self.hits.items() if value and now - value[-1] < RATE_LIMIT_WINDOW_SECONDS}

        received = 0
        response_started = False

        async def bounded_send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        async def bounded_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > MAX_BODY_BYTES:
                    raise _BodyTooLarge
            return message

        try:
            await self.app(scope, bounded_receive, bounded_send)
        except _BodyTooLarge:
            if not response_started:
                await self._reject(send, 413, "Request body too large")

    @staticmethod
    async def _reject(send: Send, status: int, detail: str) -> None:
        body = (f'{{"detail":"{detail}"}}').encode()
        await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})


class _BodyTooLarge(Exception):
    pass


app.add_middleware(RequestGuardMiddleware)
configured_origins = [origin.strip().rstrip("/") for origin in os.getenv("CORS_ORIGINS", "").split(",") if origin.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_credentials=False,
    allow_origins=configured_origins,
    allow_origin_regex=None,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    max_age=600,
)
