"""Zero-dependency Python client & Hermes bridge for the Anything-AGY local daemon.

Requires only the Python 3.9+ standard library (`urllib.request`, `json`, `base64`).
Communicates with the Anything-AGY daemon over loopback HTTP + SSE (`127.0.0.1:4318`)
using optional static Bearer token authentication.
"""

from __future__ import annotations

import base64
import json
import mimetypes
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


class AnythingAgyError(RuntimeError):
    """Structured error raised when the Anything-AGY daemon returns a non-2xx response."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int,
        details: Any = None,
    ) -> None:
        super().__init__(f"[{code}] ({status_code}) {message}")
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details


@dataclass
class SseEvent:
    event: str
    data: Dict[str, Any]
    event_id: Optional[str] = None


def encode_image_file(file_path: str | Path, mime_type: Optional[str] = None) -> Dict[str, str]:
    """Reads a local image file and encodes it as a PromptImage payload."""
    path = Path(file_path)
    guessed, _ = mimetypes.guess_type(path.name)
    resolved_mime = mime_type or guessed or "image/png"
    raw = path.read_bytes()
    return {
        "mimeType": resolved_mime,
        "data": base64.b64encode(raw).decode("ascii"),
        "name": path.name,
    }


class AnythingAgyClient:
    """HTTP + SSE client for the Anything-AGY local daemon."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:4318",
        token: Optional[str] = None,
        default_timeout: float = 150.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token.strip() if token and token.strip() else None
        self.default_timeout = default_timeout

    def _build_url(self, path: str, query: Optional[Dict[str, Any]] = None) -> str:
        url = f"{self.base_url}{path}"
        if query:
            filtered = {k: str(v).lower() if isinstance(v, bool) else str(v) for k, v in query.items() if v is not None}
            if filtered:
                url = f"{url}?{urlencode(filtered)}"
        return url

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if extra:
            headers.update(extra)
        return headers

    def _request_json(
        self,
        method: str,
        path: str,
        query: Optional[Dict[str, Any]] = None,
        body: Optional[Dict[str, Any]] = None,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        url = self._build_url(path, query)
        data = json.dumps(body).encode("utf-8") if body is not None else None
        extra = {"Content-Type": "application/json"} if body is not None else None
        req = Request(url, data=data, headers=self._headers(extra), method=method)
        try:
            with urlopen(req, timeout=timeout or self.default_timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except HTTPError as exc:
            raw_err = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_err)
                err = parsed.get("error", {}) if isinstance(parsed, dict) else {}
                raise AnythingAgyError(
                    code=str(err.get("code", "INTERNAL_ERROR")),
                    message=str(err.get("message", f"HTTP {exc.code}")),
                    status_code=exc.code,
                    details=err.get("details"),
                ) from exc
            except json.JSONDecodeError:
                raise AnythingAgyError(
                    code="INTERNAL_ERROR",
                    message=raw_err or f"HTTP {exc.code}",
                    status_code=exc.code,
                ) from exc

    def health(self) -> Dict[str, Any]:
        return self._request_json("GET", "/api/v1/health")

    def list_profiles(self) -> List[Dict[str, Any]]:
        return self._request_json("GET", "/api/v1/profiles").get("profiles", [])

    def get_profile_models(self, profile_id: str, refresh: bool = False) -> Dict[str, Any]:
        return self._request_json(
            "GET",
            f"/api/v1/profiles/{profile_id}/models",
            query={"refresh": True} if refresh else None,
        )

    def list_sessions(
        self,
        profile_id: Optional[str] = None,
        status: Optional[str] = None,
        source: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return self._request_json(
            "GET",
            "/api/v1/sessions",
            query={"profileId": profile_id, "status": status, "source": source},
        ).get("sessions", [])

    def create_session(
        self,
        profile_id: str,
        workspace_path: str,
        *,
        additional_dirs: Optional[List[str]] = None,
        title: Optional[str] = None,
        model_id: Optional[str] = None,
        thought_level: Optional[str] = None,
        mode: Optional[str] = None,
        approval_policy: Optional[str] = None,
        source: str = "api",
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {
            "profileId": profile_id,
            "workspacePath": workspace_path,
            "source": source,
        }
        if additional_dirs is not None:
            body["additionalDirs"] = additional_dirs
        if title is not None:
            body["title"] = title
        if model_id is not None:
            body["modelId"] = model_id
        if thought_level is not None:
            body["thoughtLevel"] = thought_level
        if mode is not None:
            body["mode"] = mode
        if approval_policy is not None:
            body["approvalPolicy"] = approval_policy
        return self._request_json("POST", "/api/v1/sessions", body=body)["session"]

    def get_session(self, session_id: str) -> Dict[str, Any]:
        return self._request_json("GET", f"/api/v1/sessions/{session_id}")["session"]

    def get_session_messages(self, session_id: str) -> Dict[str, Any]:
        return self._request_json("GET", f"/api/v1/sessions/{session_id}/messages")

    def send_prompt(
        self,
        session_id: str,
        text: str = "",
        *,
        images: Optional[List[Dict[str, str]]] = None,
        wait: bool = True,
        timeout_ms: Optional[int] = None,
        cancel_on_disconnect: Optional[bool] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"text": text, "wait": wait}
        if images:
            body["images"] = images
        if timeout_ms is not None:
            body["timeoutMs"] = timeout_ms
        if cancel_on_disconnect is not None:
            body["cancelOnDisconnect"] = cancel_on_disconnect
        http_timeout = (timeout_ms / 1000.0 + 30.0) if timeout_ms else self.default_timeout
        return self._request_json(
            "POST",
            f"/api/v1/sessions/{session_id}/prompt",
            body=body,
            timeout=http_timeout,
        )

    def cancel_session(self, session_id: str) -> None:
        self._request_json("POST", f"/api/v1/sessions/{session_id}/cancel")

    def close_session(self, session_id: str, force: bool = False) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            f"/api/v1/sessions/{session_id}/close",
            query={"force": True} if force else None,
        )["session"]

    def switch_session_profile(self, session_id: str, profile_id: str) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            f"/api/v1/sessions/{session_id}/switch-profile",
            body={"profileId": profile_id},
        )

    def search_session_files(
        self,
        session_id: str,
        query: Optional[str] = None,
        kind: str = "all",
        limit: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        return self._request_json(
            "GET",
            f"/api/v1/sessions/{session_id}/context/files",
            query={"query": query, "kind": kind, "limit": limit},
        ).get("entries", [])

    def list_session_commands(self, session_id: str) -> List[Dict[str, Any]]:
        return self._request_json(
            "GET",
            f"/api/v1/sessions/{session_id}/context/commands",
        ).get("commands", [])

    def list_approvals(
        self,
        status: Optional[str] = None,
        session_id: Optional[str] = None,
        profile_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return self._request_json(
            "GET",
            "/api/v1/approvals",
            query={"status": status, "sessionId": session_id, "profileId": profile_id},
        ).get("approvals", [])

    def resolve_approval(self, approval_id: str, option_id: str) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            f"/api/v1/approvals/{approval_id}/resolve",
            body={"optionId": option_id},
        )["approval"]

    def stream_session_events(
        self,
        session_id: str,
        after_seq: int = 0,
        timeout: Optional[float] = None,
    ) -> Iterator[SseEvent]:
        """Yields normalized session events via SSE using Bearer auth + Last-Event-ID."""
        url = self._build_url(
            f"/api/v1/sessions/{session_id}/events",
            query={"afterSeq": after_seq} if after_seq > 0 else None,
        )
        extra = {"Accept": "text/event-stream"}
        if after_seq > 0:
            extra["Last-Event-ID"] = str(after_seq)
        req = Request(url, headers=self._headers(extra), method="GET")
        with urlopen(req, timeout=timeout) as resp:
            event_name = "message"
            event_id: Optional[str] = None
            data_lines: List[str] = []
            for raw_line in resp:
                line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        yield SseEvent(
                            event=event_name,
                            data=json.loads("\n".join(data_lines)),
                            event_id=event_id,
                        )
                    event_name = "message"
                    event_id = None
                    data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if ":" in line:
                    field, value = line.split(":", 1)
                    if value.startswith(" "):
                        value = value[1:]
                else:
                    field, value = line, ""
                if field == "event":
                    event_name = value
                elif field == "id":
                    event_id = value
                elif field == "data":
                    data_lines.append(value)


class HermesBridge:
    """High-level multi-bot bridge for Python Hermes orchestrators."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:4318",
        token: Optional[str] = None,
    ) -> None:
        self.client = AnythingAgyClient(base_url=base_url, token=token)
        self._session_cache: Dict[str, str] = {}

    def dispatch(
        self,
        profile_id: str,
        workspace_path: str,
        prompt: str,
        *,
        session_id: Optional[str] = None,
        session_key: Optional[str] = None,
        images: Optional[List[Dict[str, str]]] = None,
        approval_policy: Optional[str] = None,
        timeout_ms: Optional[int] = None,
        close_after_run: bool = False,
    ) -> Dict[str, Any]:
        target_session: Optional[Dict[str, Any]] = None
        reused = False
        candidate = session_id or (self._session_cache.get(session_key) if session_key else None)
        if candidate:
            try:
                existing = self.client.get_session(candidate)
                if existing.get("profileId") == profile_id:
                    target_session = existing
                    reused = True
            except AnythingAgyError as exc:
                if exc.code != "NOT_FOUND":
                    raise
                if session_key:
                    self._session_cache.pop(session_key, None)

        if target_session is None:
            target_session = self.client.create_session(
                profile_id=profile_id,
                workspace_path=workspace_path,
                approval_policy=approval_policy,
                source="api",
            )
            if session_key:
                self._session_cache[session_key] = target_session["id"]

        result = self.client.send_prompt(
            target_session["id"],
            text=prompt,
            images=images,
            wait=True,
            timeout_ms=timeout_ms,
        )
        if close_after_run and not result.get("timedOut"):
            target_session = self.client.close_session(target_session["id"])
            if session_key and self._session_cache.get(session_key) == target_session["id"]:
                self._session_cache.pop(session_key, None)
        return {"session": target_session, "result": result, "reusedSession": reused}

    def handoff(
        self,
        session_id: str,
        target_profile_id: str,
        prompt: str,
        *,
        images: Optional[List[Dict[str, str]]] = None,
        timeout_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        switched = self.client.switch_session_profile(session_id, target_profile_id)
        next_session = switched["session"]
        result = self.client.send_prompt(
            next_session["id"],
            text=prompt,
            images=images,
            wait=True,
            timeout_ms=timeout_ms,
        )
        return {
            "session": next_session,
            "forked": bool(switched.get("forked")),
            "result": result,
        }
