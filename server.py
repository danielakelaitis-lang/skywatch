"""
Flightdeck-style tracker — tiny local server.

Serves ./public and proxies free, keyless flight APIs so the browser
doesn't hit CORS walls:

  /api/area?lat=..&lon=..&dist=..     live aircraft near a point (adsb.lol)
  /api/find?by=callsign|hex|reg|sqk&q= global lookup (adsb.lol)
  /api/mil                             all military aircraft (adsb.lol)
  /api/route?callsign=..               origin/destination (adsbdb.com)
  /api/aircraft?hex=..                 owner/type/year (adsbdb.com)
  /api/global                          every aircraft worldwide (OpenSky)
  /api/track?hex=..                    current flight's full path since takeoff (OpenSky)
  /api/flights?hex=..                  past flights, last 7 days (OpenSky, needs free account)

Optional: put your free OpenSky API client in credentials.json (as downloaded
from opensky-network.org > Account > API client) or set OPENSKY_CLIENT_ID /
OPENSKY_CLIENT_SECRET. That raises world-refresh rate and unlocks past flights.

Responses are cached briefly to stay friendly with the free rate limits.
Run:  python server.py   then open http://localhost:8000
"""

import gzip
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8000"))
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")
UA = "flighttracker-local/1.0 (+personal use)"

ADSB_SOURCES = [
    "https://api.adsb.lol/v2",
    "https://opendata.adsb.fi/api/v2",  # fallback, same readsb schema
]

_cache = {}
_lock = threading.Lock()
_rate = {"remaining": None, "limit": None, "source": None}


def cached_fetch(key, ttl, fetcher):
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1], hit[2], True
    status, body = fetcher()
    if status == 200:
        with _lock:
            _cache[key] = (now, status, body)
            if len(_cache) > 2000:
                for k in sorted(_cache, key=lambda k: _cache[k][0])[:500]:
                    _cache.pop(k, None)
    return status, body, False


def http_get(url, timeout=12):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            rem = r.headers.get("x-ratelimit-remaining")
            lim = r.headers.get("x-ratelimit-limit")
            if rem is not None:
                _rate["remaining"] = rem.split(",")[0].strip()
                _rate["limit"] = (lim or "").split(",")[0].strip() or None
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read() or b"{}"
    except Exception as e:  # network error / timeout
        return 502, json.dumps({"error": str(e)}).encode()


def adsb_get(path):
    """Try each readsb-compatible source until one answers."""
    last = (502, b'{"error":"no source"}')
    for base in ADSB_SOURCES:
        p = path.replace("/reg/", "/registration/") if "adsb.fi" in base else path
        status, body = http_get(base + p)
        if status == 200:
            _rate["source"] = urllib.parse.urlparse(base).hostname
            return status, body
        last = (status, body)
    return last


# ---------------------------------------------------------------- OpenSky (worldwide + history)
OPENSKY = "https://opensky-network.org/api"
OPENSKY_TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
_osky = {"token": None, "exp": 0, "remaining": None, "lock": threading.Lock(), "global_lock": threading.Lock()}


def opensky_creds():
    cid = os.environ.get("OPENSKY_CLIENT_ID")
    sec = os.environ.get("OPENSKY_CLIENT_SECRET")
    if cid and sec:
        return cid, sec
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "credentials.json")
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                j = json.load(f)
            cid = j.get("clientId") or j.get("client_id")
            sec = j.get("clientSecret") or j.get("client_secret")
            if cid and sec:
                return cid, sec
        except Exception:
            pass
    return None


def opensky_token():
    creds = opensky_creds()
    if not creds:
        return None
    with _osky["lock"]:
        if _osky["token"] and time.time() < _osky["exp"] - 60:
            return _osky["token"]
        data = urllib.parse.urlencode({"grant_type": "client_credentials", "client_id": creds[0], "client_secret": creds[1]}).encode()
        req = urllib.request.Request(OPENSKY_TOKEN_URL, data=data, headers={"User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                j = json.loads(r.read())
            _osky["token"] = j["access_token"]
            _osky["exp"] = time.time() + int(j.get("expires_in", 1800))
            return _osky["token"]
        except Exception as e:
            print("OpenSky login failed:", e)
            return None


def opensky_get(path, timeout=40):
    headers = {"User-Agent": UA, "Accept": "application/json"}
    tok = opensky_token()
    if tok:
        headers["Authorization"] = "Bearer " + tok
    req = urllib.request.Request(OPENSKY + path, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            rem = r.headers.get("X-Rate-Limit-Remaining")
            if rem is not None:
                _osky["remaining"] = rem
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        rem = e.headers.get("X-Rate-Limit-Remaining") if e.headers else None
        if rem is not None:
            _osky["remaining"] = rem
        return e.code, e.read() or b"{}"
    except Exception as e:
        return 502, json.dumps({"error": str(e)}).encode()


# OpenSky emitter category index -> ADS-B category code
OSKY_CAT = {2: "A1", 3: "A2", 4: "A3", 5: "A4", 6: "A5", 7: "A6", 8: "A7", 9: "B1", 10: "B2",
            11: "B3", 12: "B4", 14: "B6", 15: "B7", 16: "C1", 17: "C2", 18: "C3", 19: "C3", 20: "C3"}
M2FT, MS2KT, MS2FPM = 3.28084, 1.943844, 196.8504


def compact_states(raw):
    """OpenSky state vectors -> compact rows the browser expands.
    row = [hex, flight, lat, lon, alt_ft|"g", gs_kt, track, vr_fpm, squawk, cat, country, seen_pos_s, geo_alt_ft, emergency_confirmed]"""
    j = json.loads(raw)
    now = j.get("time") or time.time()
    out = []
    for s in j.get("states") or []:
        if s[5] is None or s[6] is None:
            continue
        on_ground = s[8]
        alt = "g" if on_ground else (round(s[7] * M2FT) if s[7] is not None else None)
        out.append([
            s[0], (s[1] or "").strip(), round(s[6], 4), round(s[5], 4), alt,
            round(s[9] * MS2KT) if s[9] is not None else None,
            round(s[10], 1) if s[10] is not None else None,
            round(s[11] * MS2FPM) if s[11] is not None else None,
            s[14], OSKY_CAT.get(s[17]) if len(s) > 17 else None, s[2],
            max(0, round(now - (s[3] or now))),
            round(s[13] * M2FT) if s[13] is not None else None,
        ])
    confirm_emergencies(out)
    return json.dumps({"now": now, "ac": out}, separators=(",", ":")).encode()


EMG_SQUAWKS = {"7500", "7600", "7700"}
EMG_STATUS = {"general", "nordo", "unlawful", "downed"}
_emg_prev = {}


def confirm_emergencies(rows):
    """OpenSky squawks are sometimes mis-decoded, and pilots dial through 7xxx codes.
    Only flag an emergency (row[13] = 1) when a second source agrees or it persists
    across two world snapshots. If adsb.lol sees a different code, use that one."""
    global _emg_prev
    streak, checks = {}, 0
    for r in rows:
        flag = 0
        if r[8] in EMG_SQUAWKS:
            key = (r[0], r[8])
            n = _emg_prev.get(key, 0) + 1
            streak[key] = n
            ok = n >= 2
            if checks < 15:
                checks += 1
                s, b, _ = cached_fetch("find/hex/" + r[0], 60, lambda h=r[0]: adsb_get("/hex/" + h))
                if s == 200:
                    try:
                        j = json.loads(b)
                        ac = j.get("ac") or j.get("aircraft") or []
                    except Exception:
                        ac = []
                    if ac:
                        sq, em = ac[0].get("squawk"), ac[0].get("emergency")
                        if em in EMG_STATUS or sq == r[8]:
                            ok = True
                        elif sq:
                            ok = False
                            r[8] = sq  # second source disagrees: false alarm
            flag = 1 if ok else 0
        r.append(flag)
    _emg_prev = streak


def global_ttl():
    # anonymous OpenSky = 400 credits/day (4 per world snapshot); a free account gets 4000
    return 75 if opensky_creds() else 150


_global = {"t": 0, "body": None}


def get_global():
    """World snapshot, shared by all clients. Serves stale data if OpenSky is out of credits."""
    with _osky["global_lock"]:
        if _global["body"] and time.time() - _global["t"] < global_ttl():
            return 200, _global["body"], True
        status, raw = opensky_get("/states/all?extended=1")
        if status == 200:
            _global["body"] = compact_states(raw)
            _global["t"] = time.time()
            return 200, _global["body"], False
        if _global["body"]:
            return 200, _global["body"], True
        return status, raw, False


def num(v, lo, hi, default):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, f))


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            return  # keep the console quiet during polling
        super().log_message(fmt, *args)

    def send_json(self, status, body, cached=False):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Cache", "HIT" if cached else "MISS")
        if _rate["remaining"] is not None:
            self.send_header("X-Rate-Remaining", str(_rate["remaining"]))
        if _rate["limit"]:
            self.send_header("X-Rate-Limit", str(_rate["limit"]))
        if _rate["source"]:
            self.send_header("X-Source", _rate["source"])
        if _osky["remaining"] is not None:
            self.send_header("X-OpenSky-Remaining", str(_osky["remaining"]))
        self.send_header("X-OpenSky-Auth", "1" if opensky_creds() else "0")
        for k, v in (getattr(self, "extra", None) or {}).items():
            self.send_header(k, v)
        self.extra = None
        if len(body) > 20000 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, 5)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if not u.path.startswith("/api/"):
            return super().do_GET()
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        try:
            self.route_api(u.path[5:], q)
        except Exception as e:
            self.send_json(500, json.dumps({"error": str(e)}).encode())

    def route_api(self, name, q):
        if name == "area":
            lat = round(num(q.get("lat"), -90, 90, 0) * 4) / 4
            lon = round(num(q.get("lon"), -180, 180, 0) * 4) / 4
            dist = int(min(250, max(5, round(num(q.get("dist"), 5, 250, 100) / 10) * 10)))
            path = f"/lat/{lat}/lon/{lon}/dist/{dist}"
            s, b, c = cached_fetch("area" + path, 4.5, lambda: adsb_get(path))
            return self.send_json(s, b, c)

        if name == "find":
            by = q.get("by", "")
            val = q.get("q", "").strip()
            pats = {
                "callsign": r"^[A-Za-z0-9]{2,8}$",
                "hex": r"^~?[0-9A-Fa-f]{6}$",
                "reg": r"^[A-Za-z0-9-]{2,10}$",
                "sqk": r"^[0-7]{4}$",
            }
            if by not in pats or not re.match(pats[by], val):
                return self.send_json(400, b'{"error":"bad query"}')
            path = f"/{by}/{urllib.parse.quote(val.upper() if by != 'hex' else val.lower())}"
            s, b, c = cached_fetch("find" + path, 8, lambda: adsb_get(path))
            return self.send_json(s, b, c)

        if name == "global":
            s, b, c = get_global()
            self.extra = {"X-Global-Age": str(int(time.time() - _global["t"])) if _global["t"] else "0",
                          "X-Global-Ttl": str(global_ttl())}
            return self.send_json(s, b, c)

        if name == "track":
            hx = q.get("hex", "").strip().lower().lstrip("~")
            if not re.match(r"^[0-9a-f]{6}$", hx):
                return self.send_json(400, b'{"error":"bad hex"}')
            s, b, c = cached_fetch("trk" + hx, 90, lambda: opensky_get(f"/tracks/all?icao24={hx}&time=0", 20))
            return self.send_json(s if s != 404 else 200, b if s != 404 else b'{"path":[]}', c)

        if name == "flights":
            hx = q.get("hex", "").strip().lower().lstrip("~")
            if not re.match(r"^[0-9a-f]{6}$", hx):
                return self.send_json(400, b'{"error":"bad hex"}')
            if not opensky_creds():
                return self.send_json(200, b'{"auth":false,"flights":[]}')

            def fetch_flights():
                end = int(time.time())
                for days in (7, 2):
                    s, b = opensky_get(f"/flights/aircraft?icao24={hx}&begin={end - days * 86400}&end={end}", 25)
                    if s == 404:
                        return 200, b"[]"
                    if s != 400:
                        return s, b
                return s, b

            s, b, c = cached_fetch("flt" + hx, 1800, fetch_flights)
            if s == 200:
                b = json.dumps({"auth": True, "flights": json.loads(b or b"[]")}).encode()
            return self.send_json(s, b, c)

        if name == "mil":
            s, b, c = cached_fetch("mil", 20, lambda: adsb_get("/mil"))
            return self.send_json(s, b, c)

        if name == "route":
            cs = q.get("callsign", "").strip().upper()
            if not re.match(r"^[A-Z0-9]{2,8}$", cs):
                return self.send_json(400, b'{"error":"bad callsign"}')
            url = f"https://api.adsbdb.com/v0/callsign/{cs}"
            s, b, c = cached_fetch("route" + cs, 1800, lambda: http_get(url))
            return self.send_json(s, b, c)

        if name == "aircraft":
            hx = q.get("hex", "").strip().lower().lstrip("~")
            if not re.match(r"^[0-9a-f]{6}$", hx):
                return self.send_json(400, b'{"error":"bad hex"}')
            url = f"https://api.adsbdb.com/v0/aircraft/{hx}"
            s, b, c = cached_fetch("acft" + hx, 3600, lambda: http_get(url))
            return self.send_json(s, b, c)

        self.send_json(404, b'{"error":"unknown endpoint"}')


if __name__ == "__main__":
    srv = ThreadingHTTPServer((os.environ.get("HOST", "0.0.0.0"), PORT), Handler)
    print(f"Flight tracker running at http://localhost:{PORT}")
    print("OpenSky:", "signed in (credentials found)" if opensky_creds() else "anonymous (add credentials.json for more)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
