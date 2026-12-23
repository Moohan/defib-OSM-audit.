#!/usr/bin/env python3
"""Local web server and policy-aware proxy for Defib Register ↔ OSM Survey.

The workbook is never accepted by this server. It is read in the browser only.
Only one selected local-authority boundary lookup and the associated OSM query
are proxied to the upstream services.
"""
from __future__ import annotations

import argparse
import json
import re
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
APP_NAME = "DefibOSMSurvey/1.1.0"
APP_CONTACT = "https://github.com/Moohan/defib-OSM-audit./issues"
USER_AGENT = f"{APP_NAME} (+{APP_CONTACT})"

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
OVERPASS_URL = "https://overpass.private.coffee/api/interpreter"

NOMINATIM_CACHE_SECONDS = 30 * 24 * 60 * 60
OVERPASS_CACHE_SECONDS = 6 * 60 * 60
NOMINATIM_MIN_INTERVAL = 1.1
OVERPASS_MIN_INTERVAL = 10.0
MAX_OVERPASS_BODY = 32_000
HTTP_TIMEOUT = 90

_cache: dict[tuple[str, str], tuple[float, bytes]] = {}
_cache_lock = threading.Lock()
_last_request = {"nominatim": 0.0, "overpass": 0.0}


def cached_upstream(service: str, key: str, ttl: int, url: str,
                    data: bytes | None = None,
                    content_type: str | None = None) -> tuple[bytes, bool]:
    """Return cached bytes or fetch one upstream response under a per-service throttle."""
    cache_key = (service, key)
    now = time.time()
    with _cache_lock:
        hit = _cache.get(cache_key)
        if hit and now - hit[0] < ttl:
            return hit[1], True

        minimum = NOMINATIM_MIN_INTERVAL if service == "nominatim" else OVERPASS_MIN_INTERVAL
        elapsed = time.monotonic() - _last_request[service]
        if elapsed < minimum:
            time.sleep(minimum - elapsed)

        headers = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = content_type or "application/octet-stream"
        request = Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
        _last_request[service] = time.monotonic()
        with urlopen(request, timeout=HTTP_TIMEOUT) as response:
            body = response.read()
            _cache[cache_key] = (time.time(), body)
            return body, False


class SurveyHandler(SimpleHTTPRequestHandler):
    server_version = "DefibOSMSurvey/1.1.0"
    sys_version = ""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def do_GET(self):
        parsed = urlsplit(self.path)
        if parsed.path == "/api/nominatim/search":
            self.handle_nominatim(parse_qs(parsed.query))
            return
        # Serve only the app assets. Do not expose a directory listing,
        # the Python proxy, workbooks, exports, or arbitrary local files.
        if parsed.path not in {"/", "/index.html", "/app.js", "/styles.css"}:
            self.send_error(404, "File not found")
            return
        super().do_GET()

    def do_POST(self):
        parsed = urlsplit(self.path)
        if parsed.path != "/api/overpass":
            self.send_error(404, "Not found")
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400, "Invalid content length")
            return
        if length < 1 or length > MAX_OVERPASS_BODY:
            self.send_error(413, "Overpass query is empty or too large")
            return

        raw = self.rfile.read(length)
        try:
            form = parse_qs(raw.decode("utf-8"), strict_parsing=True)
            query = form.get("data", [""])[0].strip()
        except (UnicodeDecodeError, ValueError):
            self.send_error(400, "Invalid Overpass query encoding")
            return
        if not valid_overpass_query(query):
            self.send_error(400, "Only the app's local-authority defibrillator query is accepted")
            return

        try:
            payload, cached = cached_upstream(
                "overpass", query, OVERPASS_CACHE_SECONDS, OVERPASS_URL,
                data=urlencode({"data": query}).encode("utf-8"),
                content_type="application/x-www-form-urlencoded; charset=UTF-8",
            )
            self.send_json(payload, cache_seconds=OVERPASS_CACHE_SECONDS if cached else 300)
        except HTTPError as exc:
            self.proxy_error(exc.code, f"Overpass returned HTTP {exc.code}", exc.headers.get("Retry-After"))
        except (URLError, TimeoutError, OSError) as exc:
            self.proxy_error(503, f"Overpass is temporarily unavailable: {exc}")

    def handle_nominatim(self, params: dict[str, list[str]]):
        authority = (params.get("authority") or [""])[0].strip()
        if not authority or len(authority) > 120 or not re.fullmatch(r"[\w .,'’&()/-]+", authority, re.UNICODE):
            self.send_error(400, "A valid local-authority name is required")
            return

        query_params = {
            "format": "jsonv2",
            "q": f"{authority}, United Kingdom",
            "countrycodes": "gb",
            "limit": "10",
            "addressdetails": "1",
            "polygon_geojson": "1",
        }
        url = f"{NOMINATIM_URL}?{urlencode(query_params)}"
        try:
            payload, cached = cached_upstream(
                "nominatim", authority.casefold(), NOMINATIM_CACHE_SECONDS, url
            )
            self.send_json(payload, cache_seconds=NOMINATIM_CACHE_SECONDS if cached else 86400)
        except HTTPError as exc:
            self.proxy_error(exc.code, f"Nominatim returned HTTP {exc.code}", exc.headers.get("Retry-After"))
        except (URLError, TimeoutError, OSError) as exc:
            self.proxy_error(503, f"Nominatim is temporarily unavailable: {exc}")

    @staticmethod
    def send_json_bytes(handler, payload: bytes, status: int = 200,
                        cache_seconds: int = 0, retry_after: str | None = None):
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Content-Length", str(len(payload)))
        if cache_seconds:
            handler.send_header("Cache-Control", f"private, max-age={cache_seconds}")
        else:
            handler.send_header("Cache-Control", "no-store")
        if retry_after:
            handler.send_header("Retry-After", retry_after)
        handler.end_headers()
        handler.wfile.write(payload)

    def send_json(self, payload: bytes, cache_seconds: int = 0):
        self.send_json_bytes(self, payload, cache_seconds=cache_seconds)

    def proxy_error(self, status: int, message: str, retry_after: str | None = None):
        payload = json.dumps({"error": message}).encode("utf-8")
        self.send_json_bytes(self, payload, status=status, retry_after=retry_after)

    def log_message(self, fmt, *args):
        # Log local HTTP activity, but not full query strings or user-supplied data.
        super().log_message(fmt, *args)


def valid_overpass_query(query: str) -> bool:
    """Constrain proxy use to the app's one-area defibrillator query."""
    pattern = (
        r'\[out:json\]\[timeout:60\];\s*'
        r'area\(\d+\)->\.searchArea;\s*\(\s*'
        r'nwr\["emergency"="defibrillator"\]\(area\.searchArea\);\s*'
        r'(?:nwr\["emergency"="aed"\]\(area\.searchArea\);\s*'
        r'nwr\["medical"="aed"\]\(area\.searchArea\);\s*)?'
        r'\);\s*out center tags;'
    )
    return bool(re.fullmatch(pattern, query, flags=re.DOTALL))


def main():
    parser = argparse.ArgumentParser(description="Run the private Defib Register ↔ OSM Survey app")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="HTTP port (default: 8000)")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), SurveyHandler)
    print(f"Serving {ROOT} at http://{args.host}:{args.port}")
    print("Workbook files are read in the browser and are not uploaded to this server.")
    print("Keep this service on localhost or a trusted private network; do not port-forward it.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server…")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
