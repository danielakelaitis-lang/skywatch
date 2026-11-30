# Skywatch — live flight tracker

Dark, map-first flight tracker built on free, keyless APIs.

## Run

```
python server.py
```

Then open http://localhost:8000. Only Python 3 is needed (standard library only).

## Worldwide tracking and past flights

The whole world (~9,000 aircraft) comes from OpenSky. Anonymous use gets about 100 world refreshes a day (one every 150 s, roughly 4 hours of viewing). For more, and to see each aircraft's **past flights (last 7 days)**:

1. Create a free account at https://opensky-network.org
2. Go to Account → API client and create a client, then download `credentials.json`
3. Put `credentials.json` next to `server.py` and restart. The world then refreshes every 75 s and past flights appear.

When you zoom in past continent level, adsb.lol adds richer local data every 8 s: autopilot settings, aircraft type, registration and more.

## Features

- Live aircraft over the area you're viewing (up to a 250 nm radius), refreshed every 8 s, with motion smoothed between updates
- Icons coloured by altitude and shaped by type (light, jet, heavy, helicopter, ground vehicle)
- Squawk codes with plain-English meanings (7500/7600/7700 emergencies, VFR 1200/7000, SAR, firefighting, …)
- Emergency banner for confirmed emergency squawks anywhere in the world
- Detail panel: photo, route (origin → destination with progress and ETA), altitude, speed, vertical rate, autopilot selected altitude/heading, QNH, IAS/TAS/Mach, wind, OAT, registration, type, operator, signal and ADS-B quality data
- Flight history: full path and altitude profile since takeoff, departure time, time aloft, distance, max altitude, a phase timeline (takeoff, cruise, step climbs, descent), and recent flights with an OpenSky account
- Airport view: zoom into any airport for runways drawn from surveyed data (real width and ends, displaced thresholds), with edge and centerline lights, green threshold and red end lights, approach lights with sequenced strobes, a rotating airport beacon, runway numbers, yellow taxiway letters and airport name pins (OurAirports + OpenStreetMap via OpenFreeMap)
- Backup world feed: if OpenSky can't be reached (it often blocks cloud servers), the server rebuilds the world view by scanning busy airspace with adsb.fi. Check `/api/status` to see which feed is active.
- Emergency squawks only alert once confirmed: a second source agrees, or the code is seen twice. One-off 7500/7600/7700 readings show as "unconfirmed".
- Settings (gear icon): labels, airport details, legend, locate me, data credits. Zoom with the mouse wheel or pinch.
- Airport panel (click an airport pin or search a code like SFO or a name like "heathrow"):
  - Live weather from aviationweather.gov: flight conditions (VFR/MVFR/IFR/LIFR), wind, visibility, ceiling, temperature, raw METAR and TAF forecast, and a weather-impact rating
  - FAA delays for US airports: ground stops, ground delay programs, departure/arrival delays with trend, and a plain-English "why" (for weather delays, what's happening right now)
  - Live departures and arrivals boards built from ADS-B and known routes (at gate, taxiing, departed, approaching, landed, with estimated times)
- ACARS messages for the selected aircraft (from airframes.io): time, direction, label meaning and link type (VHF, VDL2, HF, satellite), with position reports decoded into plain English. "Open all messages" pops out a full window with search and filters (type, direction, system messages)
- Weather radar overlay (Settings), from RainViewer
- Follow mode
- Worldwide search: press Enter to look up a callsign, registration, ICAO hex, squawk or airport
- Filters (airborne, military, emergency, helicopters), sorting, label toggle, and Locate me

Keys: `/` focuses search, `Esc` closes the panel.

## Data sources

| What | Source |
|---|---|
| Worldwide positions, flight paths, past flights | [OpenSky Network](https://opensky-network.org) |
| Detailed local ADS-B | [adsb.lol](https://adsb.lol) (falls back to [adsb.fi](https://adsb.fi)) |
| Routes, owners | [adsbdb.com](https://www.adsbdb.com) |
| ACARS messages | [airframes.io](https://airframes.io) |
| Photos | [planespotters.net](https://www.planespotters.net) |
| Basemap | CARTO Dark Matter / OpenStreetMap |

These APIs are free and rate-limited. The server caches responses briefly, and the remaining request count shows at the bottom of the list.
