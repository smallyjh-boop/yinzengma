"""
CrawlerKit Python SDK —— 两种用法：
  1) 嵌入式：import crawlerkit as ck; ck.Client(...)  （调用本地网关，进程外 0 依赖）
  2) 远程：  ck.RemoteClient("http://127.0.0.1:7788", token="...")
零第三方依赖（仅标准库 urllib）。
"""
from __future__ import annotations

import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional

__version__ = "1.0.0"
__all__ = ["RemoteClient", "FetchResult", "JobHandle", "CrawlerError", "sign_headers"]


class CrawlerError(Exception):
    def __init__(self, code: str, message: str, status: int = 0):
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status = status


@dataclass
class FetchResult:
    url: str
    status: int
    verdict: str
    data: Dict[str, Any] = field(default_factory=dict)
    identity: Dict[str, Any] = field(default_factory=dict)
    cost: Dict[str, Any] = field(default_factory=dict)
    attempts: int = 0
    engine: str = ""
    trace_id: str = ""
    error: Optional[str] = None

    @property
    def ok(self) -> bool:
        return self.verdict == "ok" and self.status == 200


@dataclass
class JobHandle:
    job_id: str
    client: "RemoteClient"

    def events(self, timeout: float = 60.0) -> Iterable[Dict[str, Any]]:
        return self.client.stream_events(self.job_id, timeout=timeout)

    def wait(self, timeout: float = 300.0, poll: float = 0.5) -> Dict[str, Any]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            job = self.client.get_job(self.job_id)
            if job.get("status") in ("done", "failed", "cancelled"):
                return job
            time.sleep(poll)
        raise CrawlerError("timeout", f"job {self.job_id} not finished in {timeout}s")


def sign_headers(secret: str, ts: Optional[int] = None) -> Dict[str, str]:
    t = str(int(ts if ts is not None else time.time() * 1000))
    sig = hmac.new(secret.encode(), t.encode(), hashlib.sha256).hexdigest()
    return {"X-CK-Ts": t, "X-CK-Sign": sig}


class RemoteClient:
    """远程网关客户端（REST + SSE）。"""

    def __init__(self, base_url: str = "http://127.0.0.1:7788", token: str = "dev-token",
                 hmac_secret: Optional[str] = None, tenant: str = "default", timeout: float = 30.0):
        self.base = base_url.rstrip("/")
        self.token = token
        self.hmac_secret = hmac_secret
        self.tenant = tenant
        self.timeout = timeout

    # ---- 内部 ----
    def _headers(self) -> Dict[str, str]:
        h = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}
        if self.hmac_secret:
            h.update(sign_headers(self.hmac_secret))
        return h

    def _request(self, method: str, path: str, payload: Any = None) -> Any:
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=self._headers())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")
            try:
                obj = json.loads(body)
                raise CrawlerError(obj.get("error", "http_error"), obj.get("detail", body), e.code)
            except json.JSONDecodeError:
                raise CrawlerError("http_error", body, e.code) from None

    # ---- 业务 ----
    def health(self) -> Dict[str, Any]:
        return self._request("GET", "/health")

    def sites(self) -> List[Dict[str, Any]]:
        return self._request("GET", "/v1/sites").get("sites", [])

    def identities(self, namespace: Optional[str] = None, site: Optional[str] = None) -> Dict[str, Any]:
        q = []
        if namespace:
            q.append("namespace=" + namespace)
        if site:
            q.append("site=" + site)
        return self._request("GET", "/v1/identities" + ("?" + "&".join(q) if q else ""))

    def proxies(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/proxies")

    def submit(self, requests: List[Dict[str, Any]], site_key: Optional[str] = None,
               tenant: Optional[str] = None, policy: Optional[Dict[str, Any]] = None) -> JobHandle:
        job = {"tenant": tenant or self.tenant, "requests": requests}
        if site_key:
            job["siteKey"] = site_key
        if policy:
            job["policy"] = policy
        res = self._request("POST", "/v1/jobs", job)
        return JobHandle(res["job_id"], self)

    def get_job(self, job_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/jobs/{job_id}")

    def cancel(self, job_id: str) -> Dict[str, Any]:
        return self._request("POST", f"/v1/jobs/{job_id}/cancel", {})

    def rotate(self, slot_id: str, site_key: str) -> Dict[str, Any]:
        return self._request("POST", "/v1/identities:rotate", {"slotId": slot_id, "siteKey": site_key})

    def stream_events(self, job_id: str, timeout: float = 60.0) -> Iterable[Dict[str, Any]]:
        req = urllib.request.Request(self.base + f"/v1/jobs/{job_id}/events", headers=self._headers())
        deadline = time.time() + timeout
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            for raw in resp:
                if time.time() > deadline:
                    return
                line = raw.decode().strip()
                if line.startswith("data: "):
                    payload = line[6:]
                    if payload:
                        yield json.loads(payload)

    def fetch(self, url: str, site_key: Optional[str] = None, extract: Optional[List[Dict[str, Any]]] = None,
              headers: Optional[Dict[str, str]] = None, tier: str = "auto",
              capture: Optional[List[str]] = None, wait: Optional[Dict[str, Any]] = None) -> FetchResult:
        req: Dict[str, Any] = {"url": url, "tier": tier}
        if extract:
            req["extract"] = extract
        if headers:
            req["headers"] = headers
        if capture:
            req["capture"] = {k: True for k in capture}
        if wait:
            req["wait"] = wait
        handle = self.submit([req], site_key=site_key)
        job = handle.wait()
        results = job.get("results") or []
        last = results[0] if results else {}
        if not last:
            return FetchResult(url=url, status=0, verdict="error", error=job.get("error") or "no result")
        return FetchResult(
            url=str(last.get("url") or url),
            status=int(last.get("status") or 0),
            verdict=str(last.get("verdict") or "error"),
            data=last.get("data") or {},
            identity=last.get("identity") or {},
            cost=last.get("cost") or {},
            attempts=int(last.get("attempts") or 0),
            engine=str(last.get("engine") or ""),
            trace_id=str(last.get("traceId") or ""),
            error=last.get("error"),
        )


class _Base:
    """占位：嵌入式用法请走 RemoteClient + 本地 sidecar（native 绑定见 crates/ck-ffi）。"""
    pass
