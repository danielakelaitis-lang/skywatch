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

import csv
import gzip
import io
import math
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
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
            with open(path, encoding="utf-8-sig") as f:  # tolerate Notepad's byte-order mark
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
        if time.time() < _osky.get("down_until", 0):
            return None  # another request just found OpenSky unreachable: don't queue up more 15 s logins
        data = urllib.parse.urlencode({"grant_type": "client_credentials", "client_id": creds[0], "client_secret": creds[1]}).encode()
        req = urllib.request.Request(OPENSKY_TOKEN_URL, data=data, headers={"User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                j = json.loads(r.read())
            _osky["token"] = j["access_token"]
            _osky["exp"] = time.time() + int(j.get("expires_in", 1800))
            _osky["login_error"] = None
            return _osky["token"]
        except Exception as e:
            _osky["login_error"] = str(e)
            if not isinstance(e, urllib.error.HTTPError):
                _osky["down_until"] = time.time() + 300
                print(f"OpenSky not reachable ({e}). Using the backup world feed; next try in 5 minutes.", flush=True)
            else:
                print(f"OpenSky sign-in was rejected (HTTP {e.code}). Check the OpenSky client ID and secret.", flush=True)
            return None


def opensky_get(path, timeout=40, anonymous=False):
    status, body = _opensky_get(path, timeout, anonymous)
    if status in (401, 403) and not anonymous and _osky["token"]:
        print(f"OpenSky rejected the token ({status}) for {path}; retrying anonymously", flush=True)
        _osky["token"] = None
        status, body = _opensky_get(path, timeout, True)
    return status, body


def _opensky_get(path, timeout, anonymous):
    if os.environ.get("SKYWATCH_TEST_OPENSKY_DOWN"):  # testing: pretend OpenSky is unreachable
        return 503, b'{"error":"test: OpenSky disabled"}'
    if time.time() < _osky.get("down_until", 0):  # recently unreachable: fail fast instead of hanging
        return 503, json.dumps({"error": "OpenSky unreachable from this server (retrying in a few minutes)"}).encode()
    headers = {"User-Agent": UA, "Accept": "application/json"}
    tok = None if anonymous else opensky_token()
    if time.time() < _osky.get("down_until", 0):  # the login just timed out too
        return 503, json.dumps({"error": "OpenSky unreachable from this server (retrying in a few minutes)"}).encode()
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
        _osky["down_until"] = time.time() + 300  # timeouts/connection errors: back off 5 minutes
        print(f"OpenSky not reachable ({e}). Using the backup world feed; next try in 5 minutes.", flush=True)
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
        if isinstance(alt, int) and not -1500 < alt < 75000:
            alt = None  # garbled barometric altitude (OpenSky glitch)
        out.append([
            s[0], (s[1] or "").strip(), round(s[6], 4), round(s[5], 4), alt,
            round(s[9] * MS2KT) if s[9] is not None else None,
            round(s[10], 1) if s[10] is not None else None,
            round(s[11] * MS2FPM) if s[11] is not None else None,
            s[14], OSKY_CAT.get(s[17]) if len(s) > 17 else None, s[2],
            max(0, round(now - (s[3] or now))),
            round(s[13] * M2FT) if s[13] is not None and -1500 < s[13] * M2FT < 75000 else None,
        ])
    confirm_emergencies(out)
    return json.dumps({"now": now, "ac": out}, separators=(",", ":")).encode()


EMG_SQUAWKS = {"7500", "7600", "7700"}
EMG_STATUS = {"general", "nordo", "unlawful", "downed"}


def confirm_emergencies(rows):
    """OpenSky reads squawk codes from radar replies that carry no checksum, so a wrong
    7500/7600/7700 can repeat snapshot after snapshot. Only flag an emergency
    (row[13] = 1) when an independent source agrees: adsb.lol reports the same code, or
    the aircraft's own ADS-B emergency status is set. If adsb.lol reports a different
    code, use that one. Otherwise row[13] = 0 and the client shows it as unverified."""
    checks = 0
    for r in rows:
        flag = 0
        if r[8] in EMG_SQUAWKS and checks < 20:
            checks += 1
            s, b, _ = cached_fetch("find/hex/" + r[0], 60, lambda h=r[0]: adsb_get("/hex/" + h))
            ac = []
            if s == 200:
                try:
                    j = json.loads(b)
                    ac = j.get("ac") or j.get("aircraft") or []
                except Exception:
                    ac = []
            if ac:
                sq, em = ac[0].get("squawk"), ac[0].get("emergency")
                if em in EMG_STATUS or sq == r[8]:
                    flag = 1
                elif sq:
                    r[8] = sq  # second source disagrees: false alarm
        r.append(flag)


def global_ttl():
    # anonymous OpenSky = 400 credits/day (4 per world snapshot); a free account gets 4000
    return 75 if opensky_creds() else 150


_global = {"t": 0, "body": None, "fail_t": 0, "status": None, "error": None, "count": 0}


def get_global():
    """World snapshot, shared by all clients: OpenSky first, the adsb.fi sweep if OpenSky is down."""
    status, body, cached = _get_global_opensky()
    if status == 200 and _opensky_healthy():
        return status, body, cached
    sweep = world_fallback()
    if sweep:
        return 200, sweep, True
    if status == 200:
        return status, body, cached
    return 503, json.dumps({"error": (_global["error"] or "OpenSky unavailable") + ". Building a backup world view, give it a minute or two."}).encode(), False


def _get_global_opensky():
    with _osky["global_lock"]:
        now = time.time()
        if _global["body"] and now - _global["t"] < global_ttl():
            return 200, _global["body"], True
        if now - _global["fail_t"] < 45:  # recent failure: don't retry yet
            if _global["body"]:
                return 200, _global["body"], True
            return 503, json.dumps({"error": _global["error"] or "OpenSky unavailable"}).encode(), False
        status, raw = opensky_get("/states/all?extended=1")
        _global["status"] = status
        if status == 200:
            try:
                body = compact_states(raw)
                _global.update(body=body, t=time.time(), error=None, count=body.count(b'],[') + 1)
                return 200, body, False
            except Exception as e:
                status, raw = 502, json.dumps({"error": f"bad OpenSky data: {e}"}).encode()
        err = raw[:200].decode("utf-8", "replace")
        _global.update(fail_t=time.time(), error=f"OpenSky HTTP {status}: {err}")
        if status not in (502, 503):  # unreachable is already logged once per pause by the login/request code
            print("OpenSky world snapshot unavailable:", _global["error"], flush=True)
        if _global["body"]:
            return 200, _global["body"], True
        return status if status >= 400 else 502, json.dumps({"error": _global["error"]}).encode(), False


# ---------------------------------------------------------------- backup world feed
# OpenSky often blocks cloud servers. When it fails, rebuild a world view by sweeping the busy airspace
# with adsb.fi's free point queries (250 nm each), staying under its 1 request/second limit.
SWEEP_REGIONS = [  # lat0, lat1, lon0, lon1
    (15, 58, -126, -64),   # North America
    (8, 24, -112, -60),    # Mexico, Central America, Caribbean
    (35, 64, -12, 42),     # Europe
    (20, 40, 28, 62),      # Middle East
    (6, 32, 66, 92),       # India
    (18, 46, 98, 146),     # East Asia
    (-10, 18, 94, 126),    # Southeast Asia
    (-40, -10, 112, 156),  # Australia
    (-36, 6, -76, -34),    # South America
    (-36, 6, 10, 42),      # Africa (east/south)
    (25, 38, -18, 12),     # North Africa / Canaries
    (58, 66, -25, 30),     # Iceland / Nordics
]


def _sweep_tiles():
    tiles = []
    for la0, la1, lo0, lo1 in SWEEP_REGIONS:
        lat = la0 + 4
        while lat <= la1 + 2:
            step = 8 / max(0.35, math.cos(math.radians(lat)))
            lon = lo0 + step / 2
            while lon <= lo1 + step / 3:
                tiles.append((round(lat, 2), round(((lon + 180) % 360) - 180, 2)))
                lon += step
            lat += 8
    return tiles


_sweep = {"rows": {}, "body": None, "t": 0, "wanted": 0, "running": False, "tiles": _sweep_tiles(),
          "pass_s": None, "lock": threading.Lock()}


def _readsb_row(a, fetched):
    alt = a.get("alt_baro")
    alt = "g" if alt == "ground" else (alt if isinstance(alt, (int, float)) and -1500 < alt < 75000 else None)
    vr = a.get("baro_rate", a.get("geom_rate"))
    flag = 1 if a.get("emergency") in EMG_STATUS else 0
    return {"t": fetched - (a.get("seen_pos") or 0), "row": [
        a["hex"].lower(), (a.get("flight") or "").strip(), round(a["lat"], 4), round(a["lon"], 4), alt,
        round(a["gs"]) if a.get("gs") is not None else None, a.get("track"), vr, a.get("squawk"), a.get("category"),
        None, 0, a.get("alt_geom"), flag]}


def _sweep_publish():
    now = time.time()
    with _sweep["lock"]:
        for hx in [h for h, v in _sweep["rows"].items() if now - v["t"] > 600]:
            del _sweep["rows"][hx]
        out = []
        for v in _sweep["rows"].values():
            r = list(v["row"])
            r[11] = max(0, round(now - v["t"]))
            out.append(r)
        _sweep["body"] = json.dumps({"now": now, "ac": out, "source": "adsb.fi sweep"}, separators=(",", ":")).encode()
        _sweep["t"] = now


def _opensky_healthy():
    return bool(_global["body"]) and time.time() - _global["t"] < 600


def _sweeper():
    while True:
        if time.time() - _sweep["wanted"] > 180 or _opensky_healthy():
            time.sleep(5)
            continue
        start = time.time()
        for i, (lat, lon) in enumerate(_sweep["tiles"]):
            if _opensky_healthy():
                break
            status, body = http_get(f"https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/250", 15)
            fetched = time.time()
            if status == 200:
                try:
                    ac = json.loads(body).get("aircraft") or json.loads(body).get("ac") or []
                except Exception:
                    ac = []
                with _sweep["lock"]:
                    for a in ac:
                        if a.get("lat") is not None and a.get("hex"):
                            _sweep["rows"][a["hex"].lower()] = _readsb_row(a, fetched)
            elif status == 429:
                time.sleep(5)
            if i % 8 == 7:
                _sweep_publish()
            time.sleep(1.15)
        _sweep_publish()
        _sweep["pass_s"] = round(time.time() - start)


def world_fallback():
    """Called when OpenSky has no usable data; starts the sweeper on first use."""
    _sweep["wanted"] = time.time()
    if not _sweep["running"]:
        _sweep["running"] = True
        threading.Thread(target=_sweeper, daemon=True).start()
    return _sweep["body"]


# ---------------------------------------------------------------- airports: database, weather, FAA delays, live boards
AIRPORTS_CSV = "https://davidmegginson.github.io/ourairports-data/airports.csv"
_apt = {"list": [], "by": {}, "loading": False, "loaded": False, "lock": threading.Lock()}


def load_airports():
    """OurAirports (public domain). Keeps airports with an IATA code or real size."""
    with _apt["lock"]:
        if _apt["loaded"] or _apt["loading"]:
            return
        _apt["loading"] = True
    try:
        status, raw = http_get(AIRPORTS_CSV, timeout=60)
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
        out, by = [], {}
        for r in csv.DictReader(io.StringIO(raw.decode("utf-8", "replace"))):
            t = r["type"]
            if t == "closed" or not (r["iata_code"] or t in ("large_airport", "medium_airport")):
                continue
            icao = r.get("icao_code") or r.get("gps_code") or r["ident"]
            a = {
                "icao": icao, "iata": r["iata_code"] or None, "faa": r["local_code"] if r["iso_country"] == "US" else None,
                "name": r["name"], "city": r["municipality"], "country": r["iso_country"], "region": r["iso_region"],
                "lat": float(r["latitude_deg"]), "lon": float(r["longitude_deg"]),
                "elev": int(r["elevation_ft"]) if r["elevation_ft"] else None, "type": t,
                "rank": {"large_airport": 0, "medium_airport": 1}.get(t, 2),
            }
            out.append(a)
            for k in (icao, r["ident"], r["iata_code"], r["gps_code"]):
                if k:
                    cur = by.get(k.upper())
                    if not cur or a["rank"] < cur["rank"]:
                        by[k.upper()] = a
        _apt.update(list=out, by=by, loaded=True)
        print(f"Loaded {len(out)} airports", flush=True)
    except Exception as e:
        print("Airport list failed to load:", e, flush=True)
    finally:
        _apt["loading"] = False


# ---------------------------------------------------------------- runways (OurAirports: surveyed ends, width, displaced thresholds)
RUNWAYS_CSV = "https://davidmegginson.github.io/ourairports-data/runways.csv"
_rwy = {"cells": {}, "loaded": False, "loading": False, "lock": threading.Lock()}
PAVED = ("ASP", "CON", "PEM", "BIT", "TAR", "PAV", "ASF", "CEM", "MAC", "HARD")


def load_runways():
    with _rwy["lock"]:
        if _rwy["loaded"] or _rwy["loading"]:
            return
        _rwy["loading"] = True
    try:
        status, raw = http_get(RUNWAYS_CSV, timeout=90)
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
        cells, n = {}, 0
        f = lambda v: float(v) if v not in ("", None) else None
        for r in csv.DictReader(io.StringIO(raw.decode("utf-8", "replace"))):
            if r["closed"] == "1":
                continue
            la1, lo1, la2, lo2 = f(r["le_latitude_deg"]), f(r["le_longitude_deg"]), f(r["he_latitude_deg"]), f(r["he_longitude_deg"])
            if None in (la1, lo1, la2, lo2):
                continue
            surf = (r["surface"] or "").upper()
            row = [r["airport_ident"], r["le_ident"], r["he_ident"], round(la1, 6), round(lo1, 6), round(la2, 6), round(lo2, 6),
                   int(f(r["width_ft"]) or 100), int(f(r["le_displaced_threshold_ft"]) or 0), int(f(r["he_displaced_threshold_ft"]) or 0),
                   1 if r["lighted"] == "1" else 0, 1 if surf.startswith(PAVED) else 0, int(f(r["length_ft"]) or 0)]
            key = f"{math.floor((la1 + la2) / 2)}_{math.floor((lo1 + lo2) / 2)}"
            cells.setdefault(key, []).append(row)
            n += 1
        _rwy.update(cells=cells, loaded=True)
        print(f"Loaded {n} runways", flush=True)
    except Exception as e:
        print("Runway list failed to load:", e, flush=True)
    finally:
        _rwy["loading"] = False


def find_airport(code):
    if not _apt["loaded"]:
        load_airports()
    return _apt["by"].get((code or "").strip().upper())


def search_airports(q, limit=8):
    if not _apt["loaded"]:
        load_airports()
    q = q.strip().lower()
    if len(q) < 2:
        return []
    exact, starts, contains = [], [], []
    for a in _apt["list"]:
        codes = [c.lower() for c in (a["iata"], a["icao"]) if c]
        if q in codes:
            exact.append(a)
        elif (a["city"] or "").lower().startswith(q) or a["name"].lower().startswith(q):
            starts.append(a)
        elif len(q) >= 4 and q in a["name"].lower():
            contains.append(a)
    key = lambda a: a["rank"]
    return (sorted(exact, key=key) + sorted(starts, key=key) + sorted(contains, key=key))[:limit]


def metar_for(icao):
    url = f"https://aviationweather.gov/api/data/metar?ids={urllib.parse.quote(icao)}&format=json"
    s, b, _ = cached_fetch("metar" + icao, 300, lambda: http_get(url, 15))
    try:
        j = json.loads(b) if s == 200 and b.strip() else []
        return j[0] if j else None
    except Exception:
        return None


def taf_for(icao):
    url = f"https://aviationweather.gov/api/data/taf?ids={urllib.parse.quote(icao)}&format=json"
    s, b, _ = cached_fetch("taf" + icao, 1200, lambda: http_get(url, 15))
    try:
        j = json.loads(b) if s == 200 and b.strip() else []
        return {"raw": j[0].get("rawTAF"), "issued": j[0].get("issueTime")} if j else None
    except Exception:
        return None


def faa_status():
    """FAA NAS status (US airports): ground stops, ground delay programs, delays, closures."""
    s, b, _ = cached_fetch("faa-nas", 120, lambda: http_get("https://nasstatus.faa.gov/api/airport-status-information", 20))
    out = {}
    if s != 200:
        return None
    try:
        root = ET.fromstring(b)
    except ET.ParseError:
        return None
    txt = lambda el, tag: (el.findtext(tag) or "").strip() or None
    for dt in root.findall("Delay_type"):
        kind = (dt.findtext("Name") or "").strip()
        for el in dt.iter():
            arpt = txt(el, "ARPT")
            if not arpt or el.tag in ("Delay_type",):
                continue
            item = {"reason": txt(el, "Reason")}
            if el.tag == "Program" and "Ground Stop" in kind:
                item.update(type="ground_stop", until=txt(el, "End_Time"))
            elif el.tag == "Ground_Delay":
                item.update(type="ground_delay", avg=txt(el, "Avg"), max=txt(el, "Max"))
            elif el.tag == "Delay":
                ad = el.find("Arrival_Departure")
                item.update(type=("arrival_delay" if ad is not None and ad.get("Type") == "Arrival" else "departure_delay"),
                            min=txt(ad, "Min") if ad is not None else None, max=txt(ad, "Max") if ad is not None else None,
                            trend=txt(ad, "Trend") if ad is not None else None)
            elif el.tag == "Airport" and "Closure" in kind:
                item.update(type="closure", start=txt(el, "Start"), reopen=txt(el, "Reopen"))
            else:
                continue
            out.setdefault(arpt.upper(), []).append(item)
    return out


def _nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 3440.065 * math.asin(min(1, math.sqrt(a)))


_route_pool = ThreadPoolExecutor(max_workers=8)


def route_of(cs):
    url = f"https://api.adsbdb.com/v0/callsign/{cs}"
    s, b, _ = cached_fetch("route" + cs, 1800, lambda: http_get(url, 10))
    if s == 404:
        _cache["route" + cs] = (time.time(), 404, b)  # remember "no route" too
        return None
    try:
        return json.loads(b)["response"]["flightroute"] if s == 200 else None
    except Exception:
        return None


def airport_traffic(apt, radius=250, max_lookups=60):
    """Live departures/arrivals built from the world ADS-B snapshot + known routes.
    There's no schedule data here, so times are live estimates (distance / speed)."""
    status, body, _ = get_global()
    if status != 200:
        return {"error": "world feed unavailable", "departures": [], "arrivals": []}
    rows = json.loads(body)["ac"]
    near = []
    for r in rows:
        cs = (r[1] or "").strip().upper()
        if not cs or not re.match(r"^[A-Z0-9]{3,8}$", cs):
            continue
        d = _nm(apt["lat"], apt["lon"], r[2], r[3])
        if d <= radius:
            near.append((d, cs, r))
    near.sort(key=lambda x: x[0])
    near = near[:max_lookups]
    routes = dict(zip([n[1] for n in near], _route_pool.map(route_of, [n[1] for n in near])))
    codes = {c.upper() for c in (apt["icao"], apt["iata"]) if c}
    dep, arr = [], []
    for d, cs, r in near:
        rt = routes.get(cs)
        if not rt:
            continue
        o, de = rt.get("origin") or {}, rt.get("destination") or {}
        ground = r[4] == "g"
        gs = r[5] or 0
        base = {"callsign": cs, "hex": r[0], "airline": (rt.get("airline") or {}).get("name"),
                "alt": None if ground else r[4], "gs": gs, "dist": round(d)}
        if (o.get("icao_code") or "").upper() in codes or (o.get("iata_code") or "").upper() in codes:
            other = de
            if ground and d < 6:
                st, mins = ("Taxiing" if gs > 4 else "At gate"), None
            else:
                st, mins = "Departed", round(d / gs * 60) if gs > 60 else None
            dep.append({**base, "other": {"code": de.get("iata_code") or de.get("icao_code"), "city": de.get("municipality") or de.get("name")},
                        "status": st, "minutes": mins})
        elif (de.get("icao_code") or "").upper() in codes or (de.get("iata_code") or "").upper() in codes:
            if ground and d < 6:
                st, mins = "Landed", None
            else:
                st = "Approaching" if d < 40 else "En route"
                mins = round(d / gs * 60 + (4 if d > 15 else 1)) if gs > 60 else None
            arr.append({**base, "other": {"code": o.get("iata_code") or o.get("icao_code"), "city": o.get("municipality") or o.get("name")},
                        "status": st, "minutes": mins})
    order = {"At gate": 0, "Taxiing": 1, "Departed": 2, "Landed": 0, "Approaching": 1, "En route": 2}
    dep.sort(key=lambda x: (order[x["status"]], x["minutes"] or 0))
    arr.sort(key=lambda x: (order[x["status"]], x["minutes"] or 0))
    return {"departures": dep, "arrivals": arr, "radius_nm": radius, "checked": len(near)}


def airport_info(code):
    a = find_airport(code)
    if not a:
        return None
    faa = None
    if a["country"] == "US":
        nas = faa_status()
        if nas is not None:
            keys = {k for k in (a["iata"], a["faa"], (a["icao"] or "")[1:] if (a["icao"] or "").startswith("K") else None) if k}
            faa = [it for k in keys for it in nas.get(k.upper(), [])]
    return {"airport": a, "metar": metar_for(a["icao"]), "taf": taf_for(a["icao"]),
            "faa": faa, "faa_covered": a["country"] == "US"}


# ---------------------------------------------------------------- ACARS messages (airframes.io, free, 60 req/min)
AIRFRAMES = "https://api.airframes.io"
_acars = {"flights": {}, "lock": threading.Lock(), "remaining": None}


def airframes_get(path, timeout=20):
    req = urllib.request.Request(AIRFRAMES + path, headers={"User-Agent": UA, "Accept": "application/json", "Accept-Encoding": "gzip"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            _acars["remaining"] = r.headers.get("x-ratelimit-remaining")
            body = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
            return r.status, body
    except urllib.error.HTTPError as e:
        return e.code, b"{}"
    except Exception as e:
        return 502, json.dumps({"error": str(e)}).encode()


def _src_name(m):
    t = (m.get("sourceType") or "").lower()
    if "hfdl" in t:
        return "HF"
    if "vdl" in t:
        return "VDL2"
    if "aero" in t or "sat" in t or "iridium" in t or "inmarsat" in t:
        return "Satellite"
    return "VHF"


def acars_for(hexcode):
    hexcode = hexcode.upper()
    # 1) airframe id for this transponder code (rarely changes)
    s, b, _ = cached_fetch("af-id" + hexcode, 86400, lambda: airframes_get(f"/airframes/icao/{hexcode}"))
    if s == 404:
        return {"found": False, "messages": []}
    if s != 200:
        return {"error": f"airframes.io HTTP {s}", "messages": []}
    af = json.loads(b)
    afid = af.get("id")
    if not afid:
        return {"found": False, "messages": []}
    # 2) latest flights for that airframe (the full list is large, so keep only the newest few)
    now = time.time()
    with _acars["lock"]:
        hit = _acars["flights"].get(afid)
    if not hit or now - hit[0] > 240:
        s, b = airframes_get(f"/airframes/{afid}", 30)
        if s == 200:
            fl = sorted(json.loads(b).get("flights") or [], key=lambda f: f.get("createdAt") or "")[-3:]
            hit = (now, fl)
            with _acars["lock"]:
                _acars["flights"][afid] = hit
                if len(_acars["flights"]) > 500:
                    _acars["flights"].pop(next(iter(_acars["flights"])))
        elif not hit:
            return {"error": f"airframes.io HTTP {s}", "messages": []}
    flights = hit[1]
    if not flights:
        return {"found": True, "airframe": {"tail": af.get("tail"), "type": af.get("icaoType")}, "messages": []}
    # 3) messages for the latest flight (plus the one before if the latest has little)
    out, shown = [], []
    for f in reversed(flights):
        fid = f["id"]
        s, b, _ = cached_fetch("af-flight" + str(fid), 60, lambda fid=fid: airframes_get(f"/flights/{fid}", 25))
        if s != 200:
            continue
        j = json.loads(b)
        shown.append({"flight": j.get("flight") or j.get("flightIcao"), "status": j.get("status"),
                      "first": j.get("createdAt"), "last": j.get("updatedAt"), "count": j.get("messagesCount")})
        for m in j.get("messages") or []:
            frm = (m.get("fromHex") or "").upper()
            direction = "down" if m.get("messageNumber") or frm == hexcode else "up"
            out.append({
                "t": m.get("timestamp"), "label": m.get("label"), "text": (m.get("text") or "").strip(),
                "data": (m.get("data") or "").strip() if isinstance(m.get("data"), str) else None,
                "flight": m.get("flightNumber"), "src": _src_name(m), "dir": direction,
                "freq": m.get("frequency"), "block": m.get("blockId"), "msgno": m.get("messageNumber"),
            })
        if len(out) >= 25:
            break
    # the same message is often heard by several ground stations: keep one copy
    out.sort(key=lambda m: m["t"] or "")
    seen, uniq = {}, []
    for m in out:
        m["text"] = m["text"].replace(chr(13) + chr(10), chr(10)).replace(chr(13), chr(10))
        key = (m["label"], m["msgno"], m["text"]) if m["msgno"] else (m["label"], m["text"], (m["t"] or "")[:16])
        if key in seen:
            continue
        seen[key] = True
        uniq.append(m)
    out = sorted(uniq, key=lambda m: m["t"] or "", reverse=True)
    return {"found": True, "airframe": {"tail": af.get("tail"), "type": af.get("icaoType")},
            "flights": shown, "messages": out[:300]}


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

    def end_headers(self):
        # always revalidate the page and scripts so a new release shows up immediately
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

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

        if name == "airport":
            info = airport_info(q.get("code", ""))
            if not info:
                return self.send_json(404, b'{"error":"unknown airport"}')
            return self.send_json(200, json.dumps(info).encode())

        if name == "airport-traffic":
            a = find_airport(q.get("code", ""))
            if not a:
                return self.send_json(404, b'{"error":"unknown airport"}')
            key = "traffic" + a["icao"]
            s, b, c = cached_fetch(key, 45, lambda: (200, json.dumps(airport_traffic(a)).encode()))
            return self.send_json(s, b, c)

        if name == "runways":
            if not _rwy["loaded"]:
                load_runways()
            keys = [k for k in q.get("cells", "").split(",") if re.match(r"^-?\d{1,2}_-?\d{1,3}$", k)][:30]
            out = {k: _rwy["cells"].get(k, []) for k in keys}
            return self.send_json(200, json.dumps({"loaded": _rwy["loaded"], "cells": out}, separators=(",", ":")).encode())

        if name == "airport-search":
            return self.send_json(200, json.dumps(search_airports(q.get("q", ""))).encode())

        if name == "acars":
            hx = q.get("hex", "").strip().lower().lstrip("~")
            if not re.match(r"^[0-9a-f]{6}$", hx):
                return self.send_json(400, b'{"error":"bad hex"}')
            s, b, c = cached_fetch("acars" + hx, 45, lambda: (200, json.dumps(acars_for(hx)).encode()))
            return self.send_json(s, b, c)

        if name == "radar":
            s, b, c = cached_fetch("radar", 300, lambda: http_get("https://api.rainviewer.com/public/weather-maps.json", 15))
            return self.send_json(s, b, c)

        if name == "status":
            info = {
                "opensky": {
                    "signed_in": bool(opensky_creds()),
                    "token_ok": bool(_osky["token"]),
                    "login_error": _osky.get("login_error"),
                    "credits_left": _osky["remaining"],
                    "world_aircraft": _global["count"],
                    "world_age_s": int(time.time() - _global["t"]) if _global["t"] else None,
                    "last_status": _global["status"],
                    "last_error": _global["error"],
                    "paused_for_s": max(0, int(_osky.get("down_until", 0) - time.time())),
                },
                "backup_world_feed": {
                    "active": time.time() - _sweep["wanted"] < 180 and not _opensky_healthy(),
                    "aircraft": len(_sweep["rows"]),
                    "regions_scanned_per_pass": len(_sweep["tiles"]),
                    "last_pass_seconds": _sweep["pass_s"],
                },
                "adsb": {"source": _rate["source"], "remaining": _rate["remaining"]},
            }
            return self.send_json(200, json.dumps(info, indent=2).encode())

        if name == "osky-area":
            # fresh OpenSky data for a small zoomed-in area (1 credit per call); fills gaps in adsb.lol coverage
            try:
                la0, lo0 = math.floor(float(q["lamin"]) * 10) / 10, math.floor(float(q["lomin"]) * 10) / 10
                la1, lo1 = math.ceil(float(q["lamax"]) * 10) / 10, math.ceil(float(q["lomax"]) * 10) / 10
            except (KeyError, ValueError):
                return self.send_json(400, b'{"error":"bad bbox"}')
            if la1 - la0 > 2.5 or lo1 - lo0 > 3.5 or la1 <= la0 or lo1 <= lo0:
                return self.send_json(400, b'{"error":"area too large"}')
            rem = _osky["remaining"]
            if rem is not None and str(rem).isdigit() and int(rem) < 300:
                return self.send_json(429, b'{"error":"saving OpenSky credits"}')
            path = f"/states/all?extended=1&lamin={la0}&lomin={lo0}&lamax={la1}&lomax={lo1}"

            def fetch():
                st, raw = opensky_get(path, 20)
                return (200, compact_states(raw)) if st == 200 else (st, raw)

            s2, b2, c2 = cached_fetch("osky-area" + path, 20, fetch)
            return self.send_json(s2, b2, c2)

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
                # OpenSky allows at most 2 UTC days per query, so ask in 2-day pieces aligned to midnight UTC
                now = int(time.time())
                today = now - now % 86400
                pieces = [(today - 86400, now)] + [(today - (2 * k + 1) * 86400, today - (2 * k - 1) * 86400 - 1) for k in (1, 2, 3)]
                found, last_err = {}, None
                for begin, end in pieces:
                    st, body = opensky_get(f"/flights/aircraft?icao24={hx}&begin={begin}&end={end}", 25)
                    if st == 200:
                        for f in json.loads(body or b"[]"):
                            found[(f.get("firstSeen"), f.get("callsign"))] = f
                    elif st != 404:
                        last_err = (st, body)
                        if st in (401, 403, 429, 502, 503):
                            break
                if found or not last_err:
                    return 200, json.dumps(list(found.values())).encode()
                return last_err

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
            if s == 404:  # no route on file (common for private/military flights)
                return self.send_json(200, b'{"response":null}', c)
            return self.send_json(s, b, c)

        if name == "aircraft":
            hx = q.get("hex", "").strip().lower().lstrip("~")
            if not re.match(r"^[0-9a-f]{6}$", hx):
                return self.send_json(400, b'{"error":"bad hex"}')
            url = f"https://api.adsbdb.com/v0/aircraft/{hx}"
            s, b, c = cached_fetch("acft" + hx, 3600, lambda: http_get(url))
            if s == 404:
                return self.send_json(200, b'{"response":null}', c)
            return self.send_json(s, b, c)

        self.send_json(404, b'{"error":"unknown endpoint"}')


if __name__ == "__main__":
    threading.Thread(target=load_airports, daemon=True).start()
    threading.Thread(target=load_runways, daemon=True).start()
    srv = ThreadingHTTPServer((os.environ.get("HOST", "0.0.0.0"), PORT), Handler)
    print(f"Flight tracker running at http://localhost:{PORT}")
    print("OpenSky:", "signed in (credentials found)" if opensky_creds() else "anonymous (add credentials.json for more)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
