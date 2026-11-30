/* Skywatch — live flight tracker
 * Data: adsb.lol / adsb.fi (live ADS-B), adsbdb.com (routes, owners), planespotters.net (photos)
 */
(() => {
  "use strict";

  // ---------------------------------------------------------------- config
  const POLL_MS = 8000;           // area refresh (be kind to free APIs)
  const ANIM_MS = 200;            // dead-reckoning redraw
  const MAX_EXTRAP_S = 40;
  const STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

  // ---------------------------------------------------------------- state
  const S = {
    ac: new Map(),        // hex -> { d, base, trail: [[lon,lat,alt,t]], lastSeen }
    sel: null,
    follow: false,
    filters: new Set(),
    sort: "alt",
    tab: "view",
    results: [],
    settings: Object.assign({ labels: true, airports: true, legend: true, radar: false },
      JSON.parse(localStorage.getItem("skywatch.settings") || "{}")),
    query: "",
    routeCache: new Map(),
    photoCache: new Map(),
    acftCache: new Map(),
    lastFetch: 0,
    fetching: false,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------------------------------------------------------------- geo helpers
  const R_NM = 3440.065;
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;
  function distNm(lat1, lon1, lat2, lon2) {
    const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function greatCircle(a, b, n = 64) {
    const [lon1, lat1, lon2, lat2] = [rad(a[0]), rad(a[1]), rad(b[0]), rad(b[1])];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2));
    if (d === 0) return [a, b];
    const pts = [];
    let prevLon = null;
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
      const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
      const z = A * Math.sin(lat1) + B * Math.sin(lat2);
      let lon = deg(Math.atan2(y, x));
      const lat = deg(Math.atan2(z, Math.sqrt(x * x + y * y)));
      if (prevLon !== null) { while (lon - prevLon > 180) lon -= 360; while (lon - prevLon < -180) lon += 360; }
      prevLon = lon;
      pts.push([lon, lat]);
    }
    return pts;
  }

  // ---------------------------------------------------------------- aircraft helpers
  const isGround = (d) => d.alt_baro === "ground";
  const altOf = (d) => (isGround(d) ? 0 : typeof d.alt_baro === "number" ? d.alt_baro : typeof d.alt_geom === "number" ? d.alt_geom : null);
  const callsign = (d) => (d.flight || "").trim();
  const label = (d) => callsign(d) || d.r || d.hex.toUpperCase();
  const isMil = (d) => (d.dbFlags & 1) === 1;
  // only *confirmed* emergencies count (see updateEmergency)
  const isEmg = (d) => !!d._emg;
  const EMG_STATUS = new Set(["general", "nordo", "unlawful", "downed"]);
  const isHeli = (d) => d.category === "A7";

  // altitude colour ramp
  const STOPS = [[0, [255, 138, 61]], [2000, [255, 176, 58]], [5000, [255, 210, 63]], [10000, [139, 224, 78]],
    [20000, [47, 211, 196]], [30000, [59, 139, 255]], [40000, [179, 107, 255]]];
  function altColor(alt) {
    if (alt == null) return "rgb(160,166,178)";
    if (alt <= 0) return "rgb(138,143,152)";
    for (let i = 1; i < STOPS.length; i++) {
      if (alt <= STOPS[i][0]) {
        const [a0, c0] = STOPS[i - 1], [a1, c1] = STOPS[i];
        const t = (alt - a0) / (a1 - a0);
        return `rgb(${c0.map((v, k) => Math.round(v + (c1[k] - v) * t)).join(",")})`;
      }
    }
    return "rgb(179,107,255)";
  }
  function colorKey(d) {
    if (isEmg(d)) return "emg";
    const a = altOf(d);
    if (a == null) return "na";
    if (a <= 0) return "g";
    return String(Math.min(22, Math.round(a / 2000)));
  }
  function keyColor(k) {
    if (k === "g") return altColor(0);
    if (k === "na") return altColor(null);
    return altColor(Math.max(200, +k * 2000));
  }
  function shapeOf(d) {
    const c = d.category || "";
    if (c === "A7") return "heli";
    if (c === "A1" || c === "B1" || c === "B4") return "light";
    if (c[0] === "C") return "veh";
    if (c === "A4" || c === "A5") return "heavy";
    return "jet";
  }
  const SIZE = { light: 0.72, jet: 0.9, heavy: 1.15, heli: 0.85, veh: 0.5 };
  function sizeOf(d) {
    const s = shapeOf(d);
    if (s === "jet" && d.category === "A2") return 0.8;
    return SIZE[s];
  }

  // ---------------------------------------------------------------- icons (drawn lazily)
  const PATHS = {
    jet: "M12 1.5c.9 0 1.5 1 1.5 2.2V9l8.5 5v2.1l-8.5-2.6v5l2.6 2V22L12 21l-4.1 1v-1.5l2.6-2v-5L2 16.1V14l8.5-5V3.7c0-1.2.6-2.2 1.5-2.2z",
    heavy: "M12 1c1 0 1.6 1.1 1.6 2.4V8.6l3 1.8V9h1.6v2.4l3.8 2.3v2.2l-8.4-2.4v4.8l2.8 2.1V23L12 22l-4.4 1v-1.6l2.8-2.1v-4.8L2 16.9v-2.2l3.8-2.3V9h1.6v1.4l3-1.8V3.4C10.4 2.1 11 1 12 1z",
    light: "M12 2c.8 0 1.2.8 1.2 1.8V8.5H22v2.3l-8.8 1.1v6l3.3 1.3V21H7.5v-1.8l3.3-1.3v-6L2 10.8V8.5h8.8V3.8C10.8 2.8 11.2 2 12 2z",
    veh: "M8 5h8a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
  };
  function drawIcon(name) {
    const [shape, key] = name.split("|");
    const px = 64, c = document.createElement("canvas");
    c.width = c.height = px;
    const g = c.getContext("2d");
    g.scale(px / 24, px / 24);
    const fill = key === "sel" ? "#ffffff" : key === "emg" ? "#ff4d5e" : keyColor(key);
    g.lineJoin = "round";
    if (key === "sel") { g.shadowColor = "rgba(77,163,255,0.95)"; g.shadowBlur = 5; }
    if (shape === "heli") {
      const p = new Path2D();
      p.ellipse(12, 10, 3.2, 5, 0, 0, Math.PI * 2);
      p.rect(11.2, 14, 1.6, 7.5);
      p.rect(9, 20.6, 6, 1.3);
      g.fillStyle = fill; g.strokeStyle = "rgba(0,0,0,0.65)"; g.lineWidth = 1.2;
      g.stroke(p); g.fill(p);
      g.shadowBlur = 0;
      g.strokeStyle = fill; g.lineWidth = 0.9; g.globalAlpha = 0.85;
      g.beginPath(); g.moveTo(2.5, 2.5); g.lineTo(21.5, 17.5); g.moveTo(21.5, 2.5); g.lineTo(2.5, 17.5); g.stroke();
    } else {
      const p = new Path2D(PATHS[shape] || PATHS.jet);
      g.strokeStyle = key === "sel" ? "rgba(20,60,120,0.9)" : "rgba(0,0,0,0.65)";
      g.lineWidth = 1.3;
      g.stroke(p);
      g.fillStyle = fill;
      g.fill(p);
    }
    return { width: px, height: px, data: g.getImageData(0, 0, px, px).data };
  }

  // ---------------------------------------------------------------- map
  const saved = JSON.parse(localStorage.getItem("skywatch.view") || "null");
  const map = new maplibregl.Map({
    container: "map",
    style: STYLE,
    center: saved?.c || [-73.9, 40.7],
    zoom: saved?.z ?? 7.5,
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    maxZoom: 17.2, // closer than this a single taxiway fills the screen
    minZoom: 1,
  });
  map.touchZoomRotate.disableRotation();
  window.skywatchMap = map; // handy for debugging from the console
  // keep the canvas matched to its container (e.g. page opened in a hidden tab/pane)
  new ResizeObserver(() => map.resize()).observe(document.getElementById("map"));
  window.addEventListener("resize", () => map.resize());
  map.once("load", () => map.resize());
  map.addControl(new maplibregl.ScaleControl({ unit: "nautical", maxWidth: 96 }), "bottom-right");

  map.on("styleimagemissing", (e) => {
    if (!e.id.includes("|")) return;
    const img = drawIcon(e.id);
    if (!map.hasImage(e.id)) map.addImage(e.id, img, { pixelRatio: 2 });
  });

  const empty = { type: "FeatureCollection", features: [] };
  map.on("style.load", () => {
    map.setProjection({ type: "globe" });
    map.setSky({
      "sky-color": "#0b0d12",
      "horizon-color": "#1a2a44",
      "fog-color": "#0b0d12",
      "sky-horizon-blend": 0.6,
      "horizon-fog-blend": 0.6,
      "fog-ground-blend": 0.9,
      "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 7, 0],
    });
  });

  map.on("load", () => {
    // tone the basemap down a touch so aircraft pop
    for (const l of map.getStyle().layers) {
      if (l.type === "symbol" && l.layout?.["text-field"] && /place|label|poi/.test(l.id)) {
        try { map.setPaintProperty(l.id, "text-opacity", 0.7); } catch {}
      }
    }
    SkyAirports.install(map, { visible: S.settings.airports });
    if (S.settings.radar) refreshRadar();
    map.addSource("route", { type: "geojson", data: empty });
    map.addSource("trail", { type: "geojson", data: empty, lineMetrics: false });
    map.addSource("aircraft", { type: "geojson", data: empty });
    map.addSource("airports", { type: "geojson", data: empty });

    map.addLayer({ id: "route-line", type: "line", source: "route",
      paint: { "line-color": ["get", "color"], "line-width": 1.6, "line-dasharray": [2, 2.5], "line-opacity": ["get", "op"] } });
    map.addLayer({ id: "trail-line", type: "line", source: "trail", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-width": 3, "line-opacity": 0.95 } });
    map.addLayer({ id: "airports-dot", type: "circle", source: "airports",
      paint: { "circle-radius": 5, "circle-color": "#0b0d12", "circle-stroke-color": "#7cc4ff", "circle-stroke-width": 2 } });
    map.addLayer({ id: "airports-label", type: "symbol", source: "airports",
      layout: { "text-field": ["get", "code"], "text-font": ["Open Sans Bold"], "text-size": 12, "text-offset": [0, 1.3], "text-anchor": "top" },
      paint: { "text-color": "#cfe7ff", "text-halo-color": "#0b0d12", "text-halo-width": 1.5 } });
    map.addLayer({ id: "sel-halo", type: "circle", source: "aircraft", filter: ["==", ["get", "sel"], 1],
      paint: { "circle-radius": 20, "circle-color": "rgba(77,163,255,0.14)", "circle-stroke-color": "rgba(77,163,255,0.7)", "circle-stroke-width": 1.2 } });
    map.addLayer({ id: "emg-halo", type: "circle", source: "aircraft", filter: ["==", ["get", "emg"], 1],
      paint: { "circle-radius": 16, "circle-color": "rgba(255,77,94,0.18)", "circle-stroke-color": "rgba(255,77,94,0.8)", "circle-stroke-width": 1.2 } });
    map.addLayer({
      id: "aircraft-icons", type: "symbol", source: "aircraft",
      layout: {
        "icon-image": ["get", "icon"], "icon-size": ["interpolate", ["linear"], ["zoom"], 4, ["*", ["get", "size"], 0.55], 8, ["*", ["get", "size"], 0.8], 11, ["get", "size"]], "icon-rotate": ["get", "rot"],
        "icon-rotation-alignment": "map", "icon-allow-overlap": true, "icon-ignore-placement": true,
        "symbol-sort-key": ["get", "z"],
        "text-field": ["case", ["==", ["get", "showLabel"], 1], ["get", "label"], ""],
        "text-font": ["Open Sans Bold"], "text-size": 10.5, "text-offset": [0, 1.55], "text-anchor": "top", "text-optional": true,
      },
      paint: { "text-color": "#dfe6f2", "text-halo-color": "rgba(8,10,14,0.9)", "text-halo-width": 1.4 },
    });

    const hover = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "hover", offset: 14 });
    map.on("mousemove", "aircraft-icons", (e) => {
      map.getCanvas().style.cursor = "pointer";
      const hex = e.features[0].properties.hex, a = S.ac.get(hex);
      if (!a) return;
      const d = a.d, alt = altOf(d);
      hover.setLngLat(e.features[0].geometry.coordinates)
        .setHTML(`<b>${esc(label(d))}</b> ${esc(d.t || "")}<br>${alt == null ? "—" : isGround(d) ? "GND" : alt.toLocaleString() + " ft"} · ${d.gs != null ? Math.round(d.gs) + " kt" : "—"}${d.squawk ? " · " + esc(d.squawk) : ""}`)
        .addTo(map);
    });
    map.on("mouseleave", "aircraft-icons", () => { map.getCanvas().style.cursor = ""; hover.remove(); });
    map.on("click", "aircraft-icons", (e) => { select(e.features[0].properties.hex); });
    map.on("click", (e) => {
      if (!map.queryRenderedFeatures(e.point, { layers: ["aircraft-icons"] }).length && S.sel) select(null);
    });

    pollGlobal();
    setInterval(pollGlobal, 20000);
    poll();
    setInterval(poll, POLL_MS);
    setInterval(animate, ANIM_MS);
    setInterval(() => S.sel && renderDetail(false), 1000);
  });

  let moveTimer;
  map.on("moveend", () => {
    localStorage.setItem("skywatch.view", JSON.stringify({ c: map.getCenter().toArray(), z: map.getZoom() }));
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => { if (Date.now() - S.lastFetch > 2500) poll(); }, 700);
  });
  map.on("dragstart", () => { if (S.follow) setFollow(false); });

  // ---------------------------------------------------------------- data
  async function api(path) {
    const r = await fetch(path);
    const rem = r.headers.get("X-Rate-Remaining");
    const src = r.headers.get("X-Source");
    if (rem) S.rate = rem;
    if (src) S.source = src;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  // sources: "adsb" (adsb.lol/adsb.fi — rich, local) and "osky" (OpenSky — worldwide, sparser)
  function ingest(list, now, { src = "adsb", snapshot = null } = {}) {
    for (const d of list) {
      if (!d || !d.hex) continue;
      const hex = d.hex.toLowerCase();
      let a = S.ac.get(hex);
      // richer local data wins while it's fresh
      if (src === "osky" && a && a.src === "adsb" && now - a.lastSeen < 60000) continue;
      if (!a) { a = { d, trail: [], base: 0, lastSeen: now }; S.ac.set(hex, a); }
      a.d = d;
      a.src = src;
      a.lastSeen = now;
      updateEmergency(a, d, src, now);
      if (typeof d.lat === "number") {
        a.base = (snapshot ?? now) - (d.seen_pos || 0) * 1000;
        const last = a.trail[a.trail.length - 1];
        if (!last || last[0] !== d.lon || last[1] !== d.lat) a.trail.push([d.lon, d.lat, altOf(d), a.base]);
        if (a.trail.length > 1500) a.trail.splice(0, a.trail.length - 1500);
      }
    }
  }

  // A 7500/7600/7700 squawk only counts once it is backed up: the aircraft's own ADS-B
  // emergency status agrees, or the same code is seen in two separate updates. This filters
  // pilots dialling through 7xxx while changing codes and one-off decoding glitches.
  // World (OpenSky) rows arrive already checked by the server.
  function updateEmergency(a, d, src, now) {
    const raw = EMERGENCY_SQUAWKS.has(d.squawk);
    if (src === "osky") {
      d._emg = d._emgOk === 1 || (raw && a.okSq === d.squawk);
      d._emgPending = raw && !d._emg;
      if (d._emg) a.okSq = d.squawk;
      return;
    }
    if (EMG_STATUS.has(d.emergency)) { d._emg = true; a.okSq = d.squawk; return; }
    if (!raw) { a.emgSq = null; a.emgStreak = 0; a.okSq = null; d._emg = false; return; }
    if (a.emgSq !== d.squawk) { a.emgSq = d.squawk; a.emgStreak = 0; a.emgT = 0; }
    if (now - (a.emgT || 0) > 3000) { a.emgStreak++; a.emgT = now; }
    if (a.emgStreak >= 2) a.okSq = d.squawk;
    d._emg = a.okSq === d.squawk;
    d._emgPending = !d._emg;
  }

  function prune(now) {
    for (const [hex, a] of S.ac) {
      if (hex === S.sel) continue;
      const maxAge = a.src === "osky" ? 420000 : 60000;
      if (now - a.lastSeen > maxAge) S.ac.delete(hex);
    }
  }

  // local detail feed (only when zoomed in enough for a 250 nm radius to matter)
  async function poll() {
    if (S.fetching || !map.getSource("aircraft")) return;
    S.fetching = true;
    try {
      let list = [];
      if (map.getZoom() >= 4.5) {
        const c = map.getCenter();
        const b = map.getBounds();
        const dist = Math.min(250, Math.max(10, distNm(c.lat, c.lng, b.getNorth(), b.getEast())));
        const data = await api(`/api/area?lat=${c.lat.toFixed(3)}&lon=${c.lng.toFixed(3)}&dist=${Math.round(dist)}`);
        list = data.ac || data.aircraft || [];
        ingest(list, Date.now());
        S.capped = dist >= 250;
      }
      // keep the selected aircraft detailed even if it's outside the local area
      if (S.sel && !list.some((d) => d.hex.toLowerCase() === S.sel)) {
        try {
          const f = await api(`/api/find?by=hex&q=${S.sel}`);
          const got = (f.ac || f.aircraft || []).filter((d) => typeof d.lat === "number");
          if (got.length) ingest(got, Date.now());
        } catch {}
      }
      S.lastFetch = Date.now();
      prune(S.lastFetch);
      setStatus(true);
    } catch (e) {
      setStatus(false, e.message);
    } finally {
      S.fetching = false;
    }
    afterData();
  }

  // worldwide feed (OpenSky). The server shares one snapshot every 75–150 s.
  async function pollGlobal() {
    try {
      const r = await fetch("/api/global");
      S.oskyRemaining = r.headers.get("X-OpenSky-Remaining");
      S.oskyAuth = r.headers.get("X-OpenSky-Auth") === "1";
      if (!r.ok) {
        let why = `HTTP ${r.status}`;
        try { why = (await r.json()).error || why; } catch {}
        throw new Error(why);
      }
      const j = await r.json();
      S.worldOk = true;
      if (j.now === S.globalNow) return;
      S.globalNow = j.now;
      const snap = j.now * 1000;
      const list = j.ac.map((x) => ({
        hex: x[0], flight: x[1], lat: x[2], lon: x[3], alt_baro: x[4] === "g" ? "ground" : x[4], gs: x[5], track: x[6],
        baro_rate: x[7], squawk: x[8] || undefined, category: x[9] || undefined, country: x[10], seen_pos: x[11], alt_geom: x[12], _emgOk: x[13],
        type: "opensky", emergency: "none",
      }));
      S.globalCount = list.length;
      S.worldSource = j.source || null;
      ingest(list, Date.now(), { src: "osky", snapshot: snap });
      prune(Date.now());
      setStatus(true);
      afterData();
    } catch (e) {
      console.warn("World feed unavailable:", e.message);
      if (!S.ac.size) setStatus(false, e.message);
      if (!S.worldOk && !S.worldWarned) {
        S.worldWarned = true;
        toast("Worldwide aircraft couldn't load right now. Showing nearby aircraft only; retrying every 20 s.", 8000);
      }
    }
  }

  // when zoomed in, also pull fresh OpenSky data for just this area (the world snapshot is up to 2.5 min old)
  async function pollLocalOsky() {
    if (!map.getSource("aircraft") || map.getZoom() < 9.5) return;
    const b = map.getBounds();
    const qs = `lamin=${b.getSouth().toFixed(3)}&lomin=${b.getWest().toFixed(3)}&lamax=${b.getNorth().toFixed(3)}&lomax=${b.getEast().toFixed(3)}`;
    try {
      const r = await fetch(`/api/osky-area?${qs}`);
      if (!r.ok) return;
      const j = await r.json();
      const list = j.ac.map((x) => ({
        hex: x[0], flight: x[1], lat: x[2], lon: x[3], alt_baro: x[4] === "g" ? "ground" : x[4], gs: x[5], track: x[6],
        baro_rate: x[7], squawk: x[8] || undefined, category: x[9] || undefined, country: x[10], seen_pos: x[11], alt_geom: x[12], _emgOk: x[13],
        type: "opensky", emergency: "none",
      }));
      ingest(list, Date.now(), { src: "osky", snapshot: j.now * 1000 });
      afterData();
    } catch {}
  }
  setInterval(pollLocalOsky, 20000);
  map.on("moveend", () => { clearTimeout(S.oskyMoveT); S.oskyMoveT = setTimeout(pollLocalOsky, 1200); });

  function afterData() {
    renderList();
    renderBanner();
    if (S.sel) renderDetail(true);
    animate(true);
  }

  function setStatus(ok, msg) {
    const el = $("st-status").parentElement;
    el.classList.toggle("ok", ok);
    el.classList.toggle("err", !ok);
    $("st-status").textContent = ok ? "Live" : "Offline";
    if (!ok) toast(`Couldn't reach flight data (${msg}). Retrying…`);
  }

  // ---------------------------------------------------------------- filtering
  function passes(d) {
    const f = S.filters;
    if (f.has("airborne") && isGround(d)) return false;
    if (f.has("mil") && !isMil(d)) return false;
    if (f.has("emg") && !isEmg(d)) return false;
    if (f.has("heli") && !isHeli(d)) return false;
    if (S.query) {
      const q = S.query;
      const hay = `${callsign(d)} ${d.r || ""} ${d.hex} ${d.t || ""} ${d.squawk || ""} ${d.desc || ""} ${d.ownOp || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function position(a, now) {
    const d = a.d;
    if (typeof d.lat !== "number") return null;
    let lon = d.lon, lat = d.lat;
    if (!isGround(d) && d.gs > 30 && typeof d.track === "number") {
      const cap = a.src === "osky" ? 300 : MAX_EXTRAP_S;
      const dt = Math.min(cap, Math.max(0, (now - a.base) / 1000));
      const nm = (d.gs * dt) / 3600;
      lat += (nm * Math.cos(rad(d.track))) / 60;
      lon += (nm * Math.sin(rad(d.track))) / (60 * Math.cos(rad(lat)));
    }
    return [lon, lat];
  }

  // padded viewport test that copes with the antimeridian
  function viewTester(pad = 0.25) {
    if (map.getZoom() < 3.5) return () => true;
    const b = map.getBounds();
    const w = b.getWest(), e = b.getEast(), sLat = b.getSouth(), nLat = b.getNorth();
    const px = (e - w) * pad, py = (nLat - sLat) * pad;
    const W = w - px, E = e + px, S_ = sLat - py, N = nLat + py;
    return (lon, lat) => lat >= S_ && lat <= N && ((lon >= W && lon <= E) || (lon + 360 >= W && lon + 360 <= E) || (lon - 360 >= W && lon - 360 <= E));
  }

  // ---------------------------------------------------------------- render: map
  let lastAnim = 0;
  function animate(force) {
    const src = map.getSource && map.getSource("aircraft");
    if (!src) return;
    const now = Date.now();
    // thousands of aircraft on screen → redraw less often
    const every = S.shown > 4000 ? 1500 : S.shown > 1500 ? 700 : ANIM_MS;
    if (force !== true && now - lastAnim < every - 20) return;
    lastAnim = now;
    const showLabels = S.settings.labels && map.getZoom() >= 6.5;
    const inView = viewTester();
    const feats = [];
    for (const [hex, a] of S.ac) {
      const d = a.d;
      const sel = hex === S.sel;
      if (!sel && !passes(d)) continue;
      const p = position(a, now);
      if (!p) continue;
      if (sel) a.pos = p;
      else if (!inView(p[0], p[1])) continue;
      const shape = shapeOf(d);
      const key = sel ? "sel" : colorKey(d);
      feats.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: p },
        properties: {
          hex, icon: `${shape}|${key}`, rot: d.track ?? d.true_heading ?? 0, size: sizeOf(d) * (sel ? 1.15 : 1),
          label: label(d), showLabel: showLabels || sel ? 1 : 0, sel: sel ? 1 : 0, emg: isEmg(d) ? 1 : 0,
          z: sel ? 1e6 : isEmg(d) ? 1e5 : altOf(d) || 0,
        },
      });
    }
    S.shown = feats.length;
    src.setData({ type: "FeatureCollection", features: feats });

    if (S.sel) {
      const a = S.ac.get(S.sel);
      if (a?.pos) {
        renderTrail(a);
        if (S.follow) map.easeTo({ center: a.pos, duration: Math.min(every, 600), easing: (t) => t });
      }
    }
  }

  // full path: OpenSky track since takeoff + whatever we've seen live since
  function fullTrail(a) {
    const hist = a.hist || [];
    const histEnd = hist.length ? hist[hist.length - 1][3] : 0;
    return hist.concat(a.trail.filter((p) => p[3] > histEnd));
  }

  function renderTrail(a) {
    const pts = fullTrail(a);
    if (a.pos) pts.push([a.pos[0], a.pos[1], altOf(a.d), Date.now()]);
    const feats = [];
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1], p1 = pts[i];
      let lon1 = p1[0];
      while (lon1 - p0[0] > 180) lon1 -= 360;
      while (lon1 - p0[0] < -180) lon1 += 360;
      feats.push({ type: "Feature", properties: { color: altColor(p1[2]) },
        geometry: { type: "LineString", coordinates: [[p0[0], p0[1]], [lon1, p1[1]]] } });
    }
    map.getSource("trail").setData({ type: "FeatureCollection", features: feats });
  }

  function clearSelectionLayers() {
    for (const id of ["trail", "route", "airports"]) map.getSource(id)?.setData(empty);
  }

  // ---------------------------------------------------------------- render: list
  function sortedVisible() {
    const c = map.getCenter();
    const b = map.getBounds();
    const rows = [];
    for (const [hex, a] of S.ac) {
      const d = a.d;
      if (typeof d.lat !== "number" || !passes(d)) continue;
      if (!b.contains([d.lon, d.lat])) continue;
      rows.push({ hex, d, dist: distNm(c.lat, c.lng, d.lat, d.lon) });
    }
    const k = S.sort;
    rows.sort((x, y) => {
      if (isEmg(x.d) !== isEmg(y.d)) return isEmg(x.d) ? -1 : 1;
      if (k === "alt") return (altOf(y.d) ?? -1) - (altOf(x.d) ?? -1);
      if (k === "spd") return (y.d.gs ?? -1) - (x.d.gs ?? -1);
      if (k === "dist") return x.dist - y.dist;
      return label(x.d).localeCompare(label(y.d));
    });
    return rows;
  }

  function rowHtml(hex, d) {
    const alt = altOf(d);
    const altTxt = alt == null ? "—" : isGround(d) ? "GND" : alt >= 18000 ? "FL" + String(Math.round(alt / 100)).padStart(3, "0") : alt.toLocaleString() + " ft";
    const sub = [d.t, d.r, d.desc && !d.t ? d.desc : null].filter(Boolean).join(" · ") || d.hex.toUpperCase();
    const tags = [
      isEmg(d) ? `<span class="tag emg">${esc(d.squawk || "EMG")}</span>` : "",
      isMil(d) ? `<span class="tag mil">MIL</span>` : "",
      !isEmg(d) && d.squawk ? `<span class="tag sq">${esc(d.squawk)}</span>` : "",
    ].join("");
    return `<div class="row${hex === S.sel ? " sel" : ""}" data-hex="${hex}">
      <div class="dot" style="background:${isEmg(d) ? "var(--emg)" : altColor(alt)}"></div>
      <div><div class="cs">${esc(label(d))}${tags}</div><div class="sub">${esc(sub)}</div></div>
      <div class="num"><div class="alt">${altTxt}</div><div class="spd">${d.gs != null ? Math.round(d.gs) + " kt" : ""}</div></div>
    </div>`;
  }

  function renderList() {
    const list = $("list");
    let rows, foot;
    if (S.tab === "results") {
      rows = S.results.map((d) => ({ hex: d.hex.toLowerCase(), d }));
      const apts = (S.aptResults || []).map((a) => `<div class="row apt-row" data-apt="${esc(a.icao)}">
          <div class="apt-ic">✈</div>
          <div><div class="cs">${esc(a.iata || a.icao)} <span class="tag sq">${esc(a.icao)}</span></div><div class="sub">${esc(a.name)}</div></div>
          <div class="num"><div class="spd">${esc(a.city || "")}</div><div class="spd">${esc(a.country || "")}</div></div></div>`).join("");
      list.innerHTML = rows.length || apts ? apts + rows.map((r) => rowHtml(r.hex, r.d)).join("")
        : `<div class="empty">Press <b>Enter</b> in the search bar to look up any aircraft worldwide by callsign, registration, ICAO hex or 4-digit squawk, or an airport by code or name.</div>`;
      foot = `${rows.length} result${rows.length === 1 ? "" : "s"} worldwide`;
    } else {
      rows = sortedVisible();
      const shown = rows.slice(0, 250);
      list.innerHTML = shown.length ? shown.map((r) => rowHtml(r.hex, r.d)).join("")
        : `<div class="empty">${S.ac.size ? "No aircraft match these filters here." : "Loading aircraft…"}</div>`;
      foot = rows.length > 250 ? `Showing 250 of ${rows.length}` : `${rows.length} aircraft`;
    }
    // header stats: everything inside the map bounds, ignoring list filters
    const b = map.getBounds();
    let n = 0, mil = 0, emg = 0;
    for (const { d } of S.ac.values()) {
      if (typeof d.lat !== "number" || !b.contains([d.lon, d.lat])) continue;
      n++; if (isMil(d)) mil++; if (isEmg(d)) emg++;
    }
    // worldwide = the world feed's own total, not just what's loaded around you
    const worldEl = $("st-world");
    worldEl.textContent = S.worldOk && S.globalCount ? S.globalCount.toLocaleString() : "—";
    worldEl.parentElement.title = !S.worldOk ? "Worldwide feed unavailable right now"
      : S.worldSource ? `Every tracked aircraft in the world (backup feed: ${S.worldSource})` : "Every tracked aircraft in the world (OpenSky)";
    $("st-count").textContent = n.toLocaleString();
    $("st-mil").textContent = mil;
    $("st-emg").textContent = emg;
    $("st-emg-wrap").classList.toggle("on", emg > 0);
    $("list-foot").innerHTML = `<span>${foot}</span>`;
  }

  $("list").addEventListener("click", (e) => {
    const row = e.target.closest(".row");
    if (!row) return;
    if (row.dataset.apt) return openAirport(row.dataset.apt, { fly: true });
    const hex = row.dataset.hex;
    if (S.tab === "results") {
      const d = S.results.find((x) => x.hex.toLowerCase() === hex);
      if (d) ingest([d], Date.now());
    }
    select(hex, true);
  });

  // ---------------------------------------------------------------- emergency banner
  function renderBanner() {
    const items = [];
    for (const a of S.ac.values()) if (isEmg(a.d) && typeof a.d.lat === "number") items.push(a.d);
    const el = $("emg-banner");
    el.classList.toggle("hidden", !items.length);
    el.innerHTML = items.slice(0, 6).map((d) => {
      const info = squawkInfo(d.squawk);
      // a squawk is what the transponder is set to, not proof of what's happening: say "code"
      const what = info ? `${info.name.toLowerCase()} code` : `emergency: ${d.emergency || "declared"}`;
      return `<div class="emg-pill" data-hex="${d.hex.toLowerCase()}" title="Confirmed by two sources. Tap for details.">⚠ <b>${esc(d.squawk || "EMG")}</b> ${esc(label(d))} · ${esc(what)}</div>`;
    }).join("");
  }
  $("emg-banner").addEventListener("click", (e) => {
    const p = e.target.closest(".emg-pill");
    if (!p) return;
    select(p.dataset.hex, true);
  });

  // ---------------------------------------------------------------- selection + details
  function select(hex, fly = false) {
    if (typeof AM !== "undefined" && AM.hex && AM.hex !== hex) closeAcarsWindow();
    S.sel = hex;
    if (hex && typeof AP !== "undefined" && AP.code) closeAirport();
    document.body.classList.toggle("has-detail", !!hex || (typeof AP !== "undefined" && !!AP.code));
    $("detail").classList.toggle("hidden", !hex);
    if (!hex) { setFollow(false); clearSelectionLayers(); animate(); renderList(); return; }
    const a = S.ac.get(hex);
    if (fly && a && typeof a.d.lat === "number") {
      map.flyTo({ center: [a.d.lon, a.d.lat], zoom: Math.max(map.getZoom(), 7.5), speed: 1.6 });
    }
    clearSelectionLayers();
    renderDetail(true);
    animate();
    renderList();
  }

  function setFollow(on) {
    S.follow = on;
    $("btn-follow").classList.toggle("on", on);
    $("btn-follow").textContent = on ? "Following" : "Follow";
  }

  const fmt = {
    n: (v, unit = "", dp = 0) => (v == null || Number.isNaN(v) ? "—" : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: dp, minimumFractionDigits: dp })}${unit}`),
    ago: (s) => (s == null ? "—" : s < 1 ? "now" : s < 60 ? `${Math.round(s)}s ago` : `${Math.round(s / 60)}m ago`),
    dur: (h) => { const m = Math.round(h * 60); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`; },
  };
  const cell = (lbl, val, cls = "") => `<div class="cell ${cls}"><label>${lbl}</label><div>${val}</div></div>`;

  function renderDetail(full) {
    const a = S.ac.get(S.sel);
    if (!a) return;
    const d = a.d;
    const alt = altOf(d);
    const now = Date.now();
    const sinceFetch = (now - a.lastSeen) / 1000;

    $("d-callsign").textContent = label(d);
    // squawk badge
    const sq = d.squawk || "----";
    const info = squawkInfo(d.squawk);
    const sqEl = $("d-squawk");
    sqEl.className = "squawk" + (isEmg(d) ? " emg" : d._emgPending || info?.level === "warn" ? " warn" : "");
    sqEl.querySelector(".sq-code").textContent = sq;
    const mean = $("d-sqmeaning");
    if (d._emgPending) {
      mean.className = "sq-meaning warn";
      const why = a.src === "osky"
        ? "Only OpenSky reports this code. No second receiver network confirms it, and the aircraft isn't broadcasting an emergency status. OpenSky sometimes misreads codes, and pilots occasionally set the wrong one."
        : "Seen only once so far. This is often a pilot dialling a new code or a decoding glitch.";
      mean.innerHTML = `<b>${esc(sq)} · ${esc(info?.name || "Emergency code")} (unverified)</b>${why} It becomes an alert only if a second source agrees.`;
    } else if (info || (d.emergency && d.emergency !== "none")) {
      mean.className = "sq-meaning " + (isEmg(d) ? "emg" : info?.level || "");
      mean.innerHTML = info ? `<b>${esc(sq)} · ${esc(info.name)}</b>${esc(info.desc)}` : `<b>Emergency: ${esc(d.emergency)}</b>Transponder is broadcasting an emergency status.`;
    } else {
      mean.className = "sq-meaning hidden";
    }

    // flight grid
    const vr = d.baro_rate ?? d.geom_rate;
    const vrTxt = vr == null ? "—" : `<span class="${vr > 64 ? "up" : vr < -64 ? "down" : ""}">${vr > 64 ? "↑" : vr < -64 ? "↓" : ""} ${fmt.n(Math.abs(vr))}</span> <small>fpm</small>`;
    $("g-flight").innerHTML = [
      cell("Altitude", isGround(d) ? "Ground" : alt == null ? "—" : `${fmt.n(alt)} <small>ft</small>`),
      cell("Ground speed", d.gs == null ? "—" : `${fmt.n(d.gs)} <small>kt</small>`),
      cell("Track", d.track == null ? "—" : `${fmt.n(d.track)}°`),
      cell("Vertical", vrTxt),
      cell("GPS altitude", d.alt_geom == null ? "—" : `${fmt.n(d.alt_geom)} <small>ft</small>`),
      cell("Speed", d.gs == null ? "—" : `${fmt.n(d.gs * 1.852)} <small>km/h</small>`),
      cell("Position", a.pos ? `${a.pos[1].toFixed(4)}, ${a.pos[0].toFixed(4)}` : "—", "wide2"),
      cell("Updated", fmt.ago((d.seen ?? 0) + sinceFetch)),
    ].join("");

    // air data / autopilot
    const navAlt = d.nav_altitude_mcp ?? d.nav_altitude_fms;
    const modes = Array.isArray(d.nav_modes) && d.nav_modes.length ? d.nav_modes.map((m) => m.toUpperCase()).join(" ") : "—";
    $("g-air").innerHTML = [
      cell("Selected alt", navAlt == null ? "—" : `${fmt.n(navAlt)} <small>ft</small>`),
      cell("Selected hdg", d.nav_heading == null ? "—" : `${fmt.n(d.nav_heading)}°`),
      cell("QNH", d.nav_qnh == null ? "—" : `${fmt.n(d.nav_qnh, "", 1)} <small>hPa</small>`),
      cell("IAS", d.ias == null ? "—" : `${fmt.n(d.ias)} <small>kt</small>`),
      cell("TAS", d.tas == null ? "—" : `${fmt.n(d.tas)} <small>kt</small>`),
      cell("Mach", d.mach == null ? "—" : fmt.n(d.mach, "", 3)),
      cell("Wind", d.wd == null ? "—" : `${fmt.n(d.wd)}° / ${fmt.n(d.ws)} <small>kt</small>`),
      cell("OAT / TAT", d.oat == null ? "—" : `${fmt.n(d.oat)}° / ${fmt.n(d.tat)}°`),
      cell("Roll", d.roll == null ? "—" : `${fmt.n(d.roll, "°", 1)}`),
      cell("AP modes", esc(modes), "wide"),
    ].join("");

    // aircraft
    const ex = S.acftCache.get(d.hex);
    $("g-acft").innerHTML = [
      cell("Registration", esc(d.r || ex?.registration || "—")),
      cell("Type", esc(d.t || ex?.icao_type || "—")),
      cell("Year", esc(d.year || "—")),
      cell("Model", esc(d.desc || (ex ? `${ex.manufacturer || ""} ${ex.type || ""}`.trim() : "") || "—"), "wide"),
      cell("Operator / owner", esc(d.ownOp || ex?.registered_owner || "—"), "wide2"),
      cell("Country", esc(ex?.registered_owner_country_name || d.country || "—")),
      cell("Category", esc(d.category ? `${d.category} · ${CATEGORIES[d.category] || ""}` : "—"), "wide"),
    ].join("");

    // transponder
    const flags = [isMil(d) && "Military", d.dbFlags & 2 && "Interesting", d.dbFlags & 4 && "PIA", d.dbFlags & 8 && "LADD"].filter(Boolean).join(", ") || "—";
    $("g-xpdr").innerHTML = [
      cell("ICAO hex", esc(d.hex.toUpperCase())),
      cell("Squawk", esc(d.squawk || "—")),
      cell("Emergency", esc(d.emergency && d.emergency !== "none" ? d.emergency : "None")),
      cell("Source", esc(SOURCES[d.type] || d.type || "—"), "wide2"),
      cell("Signal", d.rssi == null ? "—" : `${fmt.n(d.rssi, "", 1)} <small>dBFS</small>`),
      cell("Messages", fmt.n(d.messages)),
      cell("NIC / NACp", `${d.nic ?? "—"} / ${d.nac_p ?? "—"}`),
      cell("ADS-B ver.", d.version ?? "—"),
      cell("Flags", esc(flags), "wide"),
    ].join("");

    $("btn-ext").href = `https://globe.adsb.lol/?icao=${d.hex.replace("~", "")}`;
    renderProfile(a);
    renderRoute(a);
    renderHistory(a);
    if (full) renderAcars(a);

    if (full) {
      loadRoute(d);
      loadPhoto(d);
      loadAircraftInfo(d);
      loadHistory(d);
      loadAcars(d);
    }
  }


  // ---------------------------------------------------------------- ACARS messages (airframes.io)
  const ACARS_LABELS = {
    _d: "Acknowledgement", Q0: "Link test", SQ: "Ground station beacon", SA: "Datalink status",
    H1: "Avionics message (FMS / crew / printer)", "5Z": "Airline message",
    QA: "Out: left the gate", QB: "Off: took off", QC: "On: landed", QD: "In: arrived at gate",
    B6: "ADS-C position report", A6: "ADS-C request", AA: "ATC datalink (CPDLC)", BA: "ATC datalink (CPDLC)",
  };
  const ACARS_SYSTEM = new Set(["_d", "Q0", "SQ", "SA"]);
  // best-effort decode of the common "POS" position report:
  // POSN35368W086130,MTH01,211300,330,TAZZA,212137,COMDY,M44,242091,...
  function decodeAcars(text) {
    const m = /POS([NS])(\d{2})(\d{3})([EW])(\d{3})(\d{3}),([^,]*),(\d{4})\d{0,2},(\d{3}),([^,]*),(\d{4})\d{0,2},([^,]*),([MP])(\d{2}),(\d{3})(\d{3})/.exec(text || "");
    if (!m) return null;
    const lat = (+m[2] + +m[3] / 600) * (m[1] === "S" ? -1 : 1);
    const lon = (+m[5] + +m[6] / 600) * (m[4] === "W" ? -1 : 1);
    const t = (s) => `${s.slice(0, 2)}:${s.slice(2, 4)} UTC`;
    const temp = (m[13] === "M" ? -1 : 1) * +m[14];
    return [
      `Position ${Math.abs(lat).toFixed(2)}°${m[1]} ${Math.abs(lon).toFixed(2)}°${m[4]}`,
      m[7] ? `over ${m[7]} at ${t(m[8])}` : `at ${t(m[8])}`,
      `FL${m[9]}`,
      m[10] ? `next ${m[10]} at ${t(m[11])}${m[12] ? `, then ${m[12]}` : ""}` : null,
      `${temp}°C outside`,
      `wind ${+m[15]}° at ${+m[16]} kt`,
    ].filter(Boolean).join(" · ");
  }
  const acarsLabel = (l) => ACARS_LABELS[l] || (/^Q[E-T]$/.test(l || "") ? "Flight event report" : `Label ${l || "?"}`);

  async function loadAcars(d, force) {
    const hex = d.hex.replace("~", "").toLowerCase();
    const a = S.ac.get(d.hex.toLowerCase());
    if (!a || (!force && a.acarsT && Date.now() - a.acarsT < 60000)) return;
    a.acarsT = Date.now();
    try {
      a.acars = await api(`/api/acars?hex=${hex}`);
    } catch (e) {
      a.acars = { error: e.message, messages: [] };
    }
    if (S.sel === d.hex.toLowerCase()) renderAcars(a);
    if (AM.hex === d.hex.toLowerCase()) renderAcarsWindow();
  }

  function renderAcars(a) {
    const box = $("acars");
    const j = a.acars;
    if (!j) { box.innerHTML = `<div class="hist-note">Loading ACARS messages…</div>`; $("acars-count").textContent = ""; return; }
    if (j.error) { box.innerHTML = `<div class="hist-note">ACARS messages unavailable right now (${esc(j.error)}).</div>`; return; }
    const all = j.messages || [];
    const content = all.filter((m) => (m.text || m.data) && !ACARS_SYSTEM.has(m.label));
    $("acars-count").textContent = all.length ? `· ${content.length} with content` : "";
    if (!all.length) {
      box.innerHTML = `<div class="hist-note">${j.found === false ? "This aircraft isn't in the ACARS network's database." : "No ACARS messages heard from this aircraft's latest flight."} Many aircraft (especially private and military) don't use ACARS, and coverage depends on volunteer receivers.</div>`;
      return;
    }
    // just a summary here; the messages themselves live in the pop-out window
    const fl = (j.flights || [])[0];
    const latest = all[0]?.t ? Date.parse(all[0].t) : null;
    const mins = latest ? Math.round((Date.now() - latest) / 60000) : null;
    box.innerHTML = `<div class="ac-summary">
        <div><b>${content.length}</b> messages with content<span> · ${all.length - content.length} system</span></div>
        <div class="ac-sum-sub">${fl ? `Flight ${esc(fl.flight || "—")} · ` : ""}${mins != null ? `latest ${mins < 1 ? "just now" : `${mins} min ago`}` : ""}</div>
      </div>
      <button class="btn am-open" id="acars-open">Open ACARS messages ⤢</button>`;
  }
  $("acars").addEventListener("click", (e) => {
    if (e.target.closest("#acars-open")) openAcarsWindow();
  });

  // ---------------------------------------------------------------- ACARS pop-out window
  const AM = { hex: null, q: "", label: "", dir: "", sys: false, timer: null };
  function openAcarsWindow() {
    const a = S.ac.get(S.sel);
    if (!a) return;
    AM.hex = S.sel; AM.q = ""; AM.label = ""; AM.dir = ""; AM.sys = !!S.acarsAll;
    $("am-search").value = ""; $("am-dir").value = ""; $("am-sys").checked = AM.sys;
    $("acars-modal").classList.remove("hidden");
    renderAcarsWindow();
    clearInterval(AM.timer);
    AM.timer = setInterval(async () => {
      const x = S.ac.get(AM.hex);
      if (!x) return;
      await loadAcars(x.d, true);
      renderAcarsWindow();
    }, 60000);
    setTimeout(() => $("am-search").focus(), 50);
  }
  function closeAcarsWindow() {
    AM.hex = null;
    clearInterval(AM.timer);
    $("acars-modal").classList.add("hidden");
  }
  function renderAcarsWindow() {
    const a = S.ac.get(AM.hex);
    if (!a) return;
    const d = a.d, j = a.acars || { messages: [] };
    const all = j.messages || [];
    const fl = (j.flights || [])[0];
    $("am-title").textContent = `ACARS · ${label(d)}`;
    $("am-sub").textContent = [j.airframe?.tail || d.r, j.airframe?.type || d.t, fl ? `flight ${fl.flight} (${fl.status})` : null].filter(Boolean).join(" · ");
    // label filter options with counts
    const counts = {};
    for (const m of all) counts[m.label || "?"] = (counts[m.label || "?"] || 0) + 1;
    const sel = $("am-label");
    const opts = [`<option value="">All types (${all.length})</option>`].concat(
      Object.entries(counts).sort((x, y) => y[1] - x[1]).map(([l, n]) => `<option value="${esc(l)}">${esc(l)} · ${esc(acarsLabel(l))} (${n})</option>`));
    sel.innerHTML = opts.join("");
    sel.value = counts[AM.label] ? AM.label : "";
    const q = AM.q.toLowerCase();
    const list = all.filter((m) => {
      const body = m.text || m.data || "";
      if (!AM.sys && (ACARS_SYSTEM.has(m.label) || !body) && !AM.label) return false;
      if (AM.label && (m.label || "?") !== AM.label) return false;
      if (AM.dir && m.dir !== AM.dir) return false;
      if (q && !(`${body} ${m.label} ${acarsLabel(m.label)} ${m.flight || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
    $("am-count").textContent = `${list.length} of ${all.length} messages`;
    $("am-updated").textContent = a.acarsT ? `updated ${Math.max(0, Math.round((Date.now() - a.acarsT) / 1000))} s ago` : "";
    const rows = list.map((m) => {
      const t = m.t ? new Date(Date.parse(m.t)) : null;
      const body = m.text || m.data || "";
      const dec = decodeAcars(body);
      return `<tr class="${ACARS_SYSTEM.has(m.label) || !body ? "sys" : ""}">
        <td class="am-time">${t ? t.toLocaleDateString([], { month: "short", day: "numeric" }) + "<br>" + t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—"}</td>
        <td><span class="ac-dir ${m.dir}">${m.dir === "down" ? "↑ from aircraft" : "↓ to aircraft"}</span><div class="am-src">${esc(m.src)}${m.freq ? ` · ${esc(m.freq)} MHz` : ""}</div></td>
        <td><span class="tag sq">${esc(m.label || "—")}</span><div class="am-lbl">${esc(acarsLabel(m.label))}</div></td>
        <td>${dec ? `<div class="ac-decoded">${esc(dec)}</div>` : ""}${body ? `<pre class="am-text">${esc(body)}</pre>` : `<span class="am-empty">(no text)</span>`}</td>
      </tr>`;
    }).join("");
    $("am-body").innerHTML = !all.length
      ? `<div class="empty">${j.error ? `ACARS unavailable: ${esc(j.error)}` : "No ACARS messages heard for this aircraft's latest flight."}</div>`
      : list.length ? `<table class="am-table"><thead><tr><th>Time</th><th>Direction</th><th>Type</th><th>Message</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">No messages match these filters.</div>`;
  }
  $("am-close").addEventListener("click", closeAcarsWindow);
  $("acars-modal").addEventListener("click", (e) => { if (e.target.id === "acars-modal") closeAcarsWindow(); });
  $("am-search").addEventListener("input", (e) => { AM.q = e.target.value; renderAcarsWindow(); });
  $("am-label").addEventListener("change", (e) => { AM.label = e.target.value; renderAcarsWindow(); });
  $("am-dir").addEventListener("change", (e) => { AM.dir = e.target.value; renderAcarsWindow(); });
  $("am-sys").addEventListener("change", (e) => { AM.sys = e.target.checked; renderAcarsWindow(); });
  $("am-refresh").addEventListener("click", async () => {
    const a = S.ac.get(AM.hex);
    if (!a) return;
    $("am-updated").textContent = "refreshing…";
    await loadAcars(a.d, true);
    renderAcarsWindow();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && AM.hex) { e.stopImmediatePropagation(); closeAcarsWindow(); }
  }, true);

  // ---------------------------------------------------------------- flight history
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dayLabel = (t) => {
    const d = new Date(t), today = new Date();
    const y = new Date(); y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  };
  function fmtAlt(a) {
    if (a == null) return "—";
    return a >= 18000 ? "FL" + String(Math.round(a / 100)).padStart(3, "0") : `${Math.round(a).toLocaleString()} ft`;
  }

  async function loadHistory(d) {
    const hex = d.hex.replace("~", "").toLowerCase();
    const a = S.ac.get(d.hex.toLowerCase());
    if (!a || a.histLoaded) return;
    a.histLoaded = true;
    a.histState = "loading";
    const [trk, flt] = await Promise.allSettled([api(`/api/track?hex=${hex}`), api(`/api/flights?hex=${hex}`)]);
    if (trk.status === "fulfilled" && Array.isArray(trk.value.path) && trk.value.path.length > 1) {
      let path = trk.value.path.filter((p) => p[1] != null && p[2] != null);
      // OpenSky sometimes prefixes the path with a stale airborne fix; drop leading high points before a ground/low point
      const lowIdx = path.findIndex((p, i) => i < 12 && (p[5] || (p[3] ?? 99999) < 150));
      if (lowIdx > 0 && path.slice(0, lowIdx).every((p) => (p[3] ?? 0) > 1500)) path = path.slice(lowIdx);
      a.hist = path.map((p) => [p[2], p[1], p[5] ? 0 : p[3] == null ? null : Math.round(p[3] * 3.28084), p[0] * 1000, !!p[5]]);
    }
    a.flights = flt.status === "fulfilled" ? flt.value : null;
    a.flightsErr = flt.status === "rejected" ? String(flt.reason?.message || "") : null;
    a.histState = "done";
    if (S.sel === d.hex.toLowerCase()) { renderDetail(false); animate(true); }
  }

  // derive takeoff / cruise / step climbs / descent from the altitude series
  function flightEvents(pts, startsLow) {
    const ev = [];
    if (pts.length < 2) return ev;
    if (startsLow) {
      const to = pts.find((p) => !p[4] && (p[2] ?? 0) > 300) || pts[1];
      ev.push({ t: to[3], icon: "↗", text: "Takeoff" });
    } else {
      ev.push({ t: pts[0][3], icon: "◉", text: `First tracked at ${fmtAlt(pts[0][2])}` });
    }
    // level segments: ≥ 8 min within ±400 ft, above 8,000 ft
    const levels = [];
    let i = 0;
    while (i < pts.length) {
      const base = pts[i][2];
      if (base == null || base < 8000) { i++; continue; }
      let j = i;
      while (j + 1 < pts.length && pts[j + 1][2] != null && Math.abs(pts[j + 1][2] - base) <= 400) j++;
      if (pts[j][3] - pts[i][3] >= 8 * 60000) {
        const alt = Math.round(base / 1000) * 1000;
        const prev = levels[levels.length - 1];
        if (!prev || Math.abs(prev.alt - alt) >= 1000) levels.push({ t: pts[i][3], alt, end: pts[j][3] });
        else prev.end = pts[j][3];
        i = j + 1;
      } else i++;
    }
    levels.forEach((L, k) => {
      if (k === 0) ev.push({ t: L.t, icon: "━", text: `Reached cruise ${fmtAlt(L.alt)}` });
      else {
        const up = L.alt > levels[k - 1].alt;
        ev.push({ t: L.t, icon: up ? "⤴" : "⤵", text: `${up ? "Step climb" : "Descended"} to ${fmtAlt(L.alt)}` });
      }
    });
    const last = pts[pts.length - 1];
    const top = levels[levels.length - 1];
    if (top && last[2] != null && top.alt - last[2] >= 4000) ev.push({ t: top.end, icon: "↘", text: "Began descent" });
    return ev.sort((x, y) => x.t - y.t);
  }

  function renderHistory(a) {
    const box = $("history");
    const now = Date.now();
    const pts = fullTrail(a);
    if (a.pos) pts.push([a.pos[0], a.pos[1], altOf(a.d), now, isGround(a.d)]);
    const valid = pts.filter((p) => p[2] != null);

    let dist = 0;
    for (let i = 1; i < pts.length; i++) dist += distNm(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
    const t0 = pts[0]?.[3];
    const hrs = t0 ? (now - t0) / 3600000 : 0;
    const maxAlt = valid.length ? Math.max(...valid.map((p) => p[2])) : null;
    const startsLow = !!(a.hist?.length && (a.hist[0][4] || (a.hist[0][2] ?? 99999) < 1500));
    const day = t0 ? dayLabel(t0) : "";
    const sum = [
      cell(startsLow ? "Departed" : "Tracked since", t0 ? `${hhmm(t0)}${day !== "Today" ? ` <small>${esc(day)}</small>` : ""}` : "—"),
      cell(startsLow ? "Time aloft" : "Watched for", t0 ? fmt.dur(hrs) : "—"),
      cell("Distance", dist ? `${fmt.n(dist)} <small>nm</small>` : "—"),
      cell("Max altitude", fmtAlt(maxAlt)),
      cell("Avg speed", hrs > 0.05 ? `${fmt.n(dist / hrs)} <small>kt</small>` : "—"),
      cell("Track points", fmt.n(pts.length)),
    ].join("");

    const ev = flightEvents(pts, startsLow);
    const nowTxt = isGround(a.d) ? "On ground" : `Now at ${fmtAlt(altOf(a.d))}`;
    const timeline = ev.length
      ? `<div class="timeline">${ev.map((e) => `<div class="tl-row"><span class="tl-ic">${e.icon}</span><span class="tl-tx">${esc(e.text)}</span><span class="tl-t">${hhmm(e.t)}</span></div>`).join("")}
         <div class="tl-row now"><span class="tl-ic">✈</span><span class="tl-tx">${esc(nowTxt)}</span><span class="tl-t">${hhmm(now)}</span></div></div>`
      : `<div class="hist-note">${a.histState === "loading" ? "Loading flight path…" : "No path from takeoff on record. The trail builds while you watch."}</div>`;

    let past;
    const f = a.flights;
    if (f && f.auth === false) {
      past = `<div class="hist-note">This server isn't signed in to OpenSky, so past flights are off. To turn them on, give the server your OpenSky API client: a <code>credentials.json</code> file next to <code>server.py</code>, or the <code>OPENSKY_CLIENT_ID</code> and <code>OPENSKY_CLIENT_SECRET</code> settings. Then restart it.</div>`;
    } else if (f && f.flights?.length) {
      const rows = [...f.flights].sort((x, y) => y.firstSeen - x.firstSeen).slice(0, 12);
      past = `<div class="past">${rows.map((r) => `<div class="past-row">
          <div class="past-cs">${esc((r.callsign || "").trim() || "—")}</div>
          <div class="past-rt">${esc(r.estDepartureAirport || "????")} <span>→</span> ${esc(r.estArrivalAirport || "????")}</div>
          <div class="past-t">${esc(dayLabel(r.firstSeen * 1000))} · ${hhmm(r.firstSeen * 1000)}–${hhmm(r.lastSeen * 1000)} · ${fmt.dur((r.lastSeen - r.firstSeen) / 3600)}</div>
        </div>`).join("")}</div>`;
    } else if (f && f.auth) {
      past = `<div class="hist-note">No completed flights recorded in the last 7 days.</div>`;
    } else {
      past = `<div class="hist-note">${a.histState === "loading" ? "Loading…"
        : /50[23]/.test(a.flightsErr || "") ? "OpenSky can't be reached from this server right now, so past flights aren't available."
        : "Past flights unavailable right now."}</div>`;
    }

    box.innerHTML = `<div class="grid">${sum}</div>
      <div class="sub-title">This flight</div>${timeline}
      <div class="sub-title">Recent flights · last 7 days</div>${past}`;
  }

  function renderProfile(a) {
    const cv = $("profile");
    const w = cv.clientWidth, h = cv.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const pts = fullTrail(a).filter((p) => p[2] != null);
    $("profile-note").textContent = pts.length < 2 ? "· builds while you watch" : a.hist?.length ? "· since first fix" : `· last ${fmt.dur((pts[pts.length - 1][3] - pts[0][3]) / 3600000)}`;
    if (pts.length < 2) return;
    const t0 = pts[0][3], t1 = pts[pts.length - 1][3] || t0 + 1;
    const maxA = Math.max(1000, ...pts.map((p) => p[2])) * 1.15;
    const X = (t) => 6 + ((t - t0) / (t1 - t0 || 1)) * (w - 12);
    const Y = (v) => h - 6 - (v / maxA) * (h - 14);
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "rgba(77,163,255,0.35)");
    grad.addColorStop(1, "rgba(77,163,255,0)");
    g.beginPath();
    g.moveTo(X(pts[0][3]), h);
    for (const p of pts) g.lineTo(X(p[3]), Y(p[2]));
    g.lineTo(X(pts[pts.length - 1][3]), h);
    g.fillStyle = grad;
    g.fill();
    for (let i = 1; i < pts.length; i++) {
      g.beginPath();
      g.moveTo(X(pts[i - 1][3]), Y(pts[i - 1][2]));
      g.lineTo(X(pts[i][3]), Y(pts[i][2]));
      g.strokeStyle = altColor(pts[i][2]);
      g.lineWidth = 2;
      g.stroke();
    }
    g.fillStyle = "#8a92a3";
    g.font = "10px JetBrains Mono";
    g.fillText(`${Math.round(maxA / 1.15).toLocaleString()} ft`, 8, 12);
  }

  // ---------------------------------------------------------------- enrichment (route, photo, owner)
  async function loadRoute(d) {
    const cs = callsign(d);
    if (!cs || S.routeCache.has(cs)) return;
    S.routeCache.set(cs, null);
    try {
      const r = await api(`/api/route?callsign=${encodeURIComponent(cs)}`);
      S.routeCache.set(cs, r?.response?.flightroute || null);
    } catch { S.routeCache.set(cs, null); }
    if (S.sel === d.hex.toLowerCase()) renderDetail(false);
  }

  function renderRoute(a) {
    const d = a.d;
    const rt = S.routeCache.get(callsign(d));
    const ex = S.acftCache.get(d.hex);
    // "UNITED STATES AIR FORCE" -> "United States Air Force"
    const tidy = (s) => (s && s === s.toUpperCase() ? s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : s);
    const operator = rt?.airline?.name || tidy(d.ownOp || ex?.registered_owner) || (isMil(d) ? "Military" : null);
    const model = d.desc || (ex ? `${ex.manufacturer || ""} ${ex.type || ""}`.trim() : "") || d.t;
    $("d-airline").textContent = [operator, tidy(model)].filter(Boolean).join(" · ") || "Private / unknown operator";
    const box = {
      oc: $("r-o-code"), ocity: $("r-o-city"), dc: $("r-d-code"), dcity: $("r-d-city"), fill: $("r-fill"), plane: $("r-plane"), meta: $("r-meta"),
    };
    if (!rt || !a.pos) {
      box.oc.textContent = box.dc.textContent = "—";
      box.ocity.textContent = "Origin"; box.dcity.textContent = "Destination";
      box.fill.style.width = "0"; box.plane.style.left = "9px";
      box.meta.textContent = callsign(d) ? (S.routeCache.has(callsign(d)) && S.routeCache.get(callsign(d)) === null ? "No route on file" : "Looking up route…") : "No callsign";
      map.getSource("route")?.setData(empty);
      map.getSource("airports")?.setData(empty);
      return;
    }
    const o = rt.origin, de = rt.destination;
    box.oc.textContent = o.iata_code || o.icao_code;
    box.ocity.textContent = o.municipality || o.name;
    box.ocity.title = o.name;
    box.dc.textContent = de.iata_code || de.icao_code;
    box.dcity.textContent = de.municipality || de.name;
    box.dcity.title = de.name;
    const [lon, lat] = a.pos;
    const flown = distNm(o.latitude, o.longitude, lat, lon);
    const togo = distNm(lat, lon, de.latitude, de.longitude);
    const pct = Math.max(0, Math.min(1, flown / (flown + togo || 1)));
    box.fill.style.width = pct * 100 + "%";
    box.plane.style.left = `clamp(9px, ${(pct * 100).toFixed(2)}%, calc(100% - 9px))`;
    const eta = d.gs > 50 && !isGround(d) ? ` · ETA ~${fmt.dur(togo / d.gs)}` : "";
    box.meta.textContent = `${fmt.n(flown)} nm flown · ${fmt.n(togo)} nm to go${eta}`;

    const here = [lon, lat];
    map.getSource("route")?.setData({ type: "FeatureCollection", features: [
      { type: "Feature", properties: { color: "#7cc4ff", op: 0.35 }, geometry: { type: "LineString", coordinates: greatCircle([o.longitude, o.latitude], here) } },
      { type: "Feature", properties: { color: "#7cc4ff", op: 0.85 }, geometry: { type: "LineString", coordinates: greatCircle(here, [de.longitude, de.latitude]) } },
    ] });
    map.getSource("airports")?.setData({ type: "FeatureCollection", features: [
      { type: "Feature", properties: { code: box.oc.textContent }, geometry: { type: "Point", coordinates: [o.longitude, o.latitude] } },
      { type: "Feature", properties: { code: box.dc.textContent }, geometry: { type: "Point", coordinates: [de.longitude, de.latitude] } },
    ] });
  }

  async function loadPhoto(d) {
    const hex = d.hex.replace("~", "").toLowerCase();
    const el = $("d-photo"), credit = $("d-credit");
    const show = (p) => {
      if (S.sel !== d.hex.toLowerCase()) return;
      if (p) {
        el.style.backgroundImage = `url("${p.src}")`;
        el.innerHTML = "";
        credit.innerHTML = `Photo © ${esc(p.by)} · <a href="${esc(p.link)}" target="_blank" rel="noopener">planespotters.net</a>`;
      } else {
        el.style.backgroundImage = "";
        el.innerHTML = `<div class="photo-empty">No photo available</div>`;
        credit.textContent = "";
      }
    };
    if (S.photoCache.has(hex)) return show(S.photoCache.get(hex));
    show(null);
    el.innerHTML = `<div class="photo-empty">Loading photo…</div>`;
    let photo = null;
    try {
      const tryUrl = async (u) => {
        const r = await fetch(u);
        if (!r.ok) return null;
        const j = await r.json();
        const p = j.photos?.[0];
        return p ? { src: p.thumbnail_large?.src || p.thumbnail?.src, by: p.photographer, link: p.link } : null;
      };
      photo = await tryUrl(`https://api.planespotters.net/pub/photos/hex/${hex}`);
      if (!photo && d.r) photo = await tryUrl(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(d.r)}`);
    } catch {}
    S.photoCache.set(hex, photo);
    show(photo);
  }

  async function loadAircraftInfo(d) {
    const hex = d.hex.replace("~", "").toLowerCase();
    if (S.acftCache.has(d.hex)) return;
    S.acftCache.set(d.hex, null);
    try {
      const r = await api(`/api/aircraft?hex=${hex}`);
      S.acftCache.set(d.hex, r?.response?.aircraft || null);
      if (S.sel === d.hex.toLowerCase()) renderDetail(false);
    } catch {}
  }

  // ---------------------------------------------------------------- airport panel: weather, delays, live boards
  const AP = { code: null, info: null, traffic: null, tab: "dep", timer: null };

  const WX_WORDS = {
    TS: "thunderstorm", SH: "showers", FZ: "freezing", BL: "blowing", DR: "drifting", MI: "shallow", BC: "patches of", PR: "partial",
    DZ: "drizzle", RA: "rain", SN: "snow", SG: "snow grains", IC: "ice crystals", PL: "ice pellets", GR: "hail", GS: "small hail",
    UP: "precipitation", BR: "mist", FG: "fog", FU: "smoke", VA: "volcanic ash", DU: "dust", SA: "sand", HZ: "haze",
    PY: "spray", PO: "dust whirls", SQ: "squalls", FC: "funnel cloud", SS: "sandstorm", DS: "duststorm",
  };
  function decodeWx(str) {
    if (!str) return [];
    return str.split(/\s+/).map((tok) => {
      let t = tok, pre = "";
      if (t.startsWith("+")) { pre = "heavy "; t = t.slice(1); }
      else if (t.startsWith("-")) { pre = "light "; t = t.slice(1); }
      let near = false;
      if (t.startsWith("VC")) { near = true; t = t.slice(2); }
      const words = (t.match(/.{2}/g) || []).map((c) => WX_WORDS[c] || c);
      if (words[0] === "thunderstorm" && words.length > 1) words.splice(0, 1, "thunderstorm with");
      const txt = (pre + words.join(" ")).trim();
      return near ? `${txt} nearby` : txt;
    }).filter(Boolean);
  }
  const COVER = { FEW: "Few clouds", SCT: "Scattered clouds", BKN: "Broken clouds", OVC: "Overcast", VV: "Sky obscured", CLR: "Clear", SKC: "Clear", CAVOK: "Clear" };
  const FLTCAT = {
    VFR: ["Good conditions", "Visual flight rules: clear enough to fly by sight."],
    MVFR: ["Marginal", "Marginal visual: lower clouds or haze, still mostly fine."],
    IFR: ["Poor visibility", "Instrument flight rules: low clouds or poor visibility. Flights land using instruments."],
    LIFR: ["Very poor visibility", "Low instrument conditions: very low clouds or fog. Arrival rates are reduced."],
  };
  const ceilingOf = (m) => {
    const c = (m?.clouds || []).filter((c) => ["BKN", "OVC", "VV"].includes(c.cover)).map((c) => c.base).filter((b) => b != null);
    return c.length ? Math.min(...c) : null;
  };
  const visNum = (v) => (v == null ? null : typeof v === "number" ? v : parseFloat(String(v).replace("+", "")));

  // what in the current weather is slowing things down
  function weatherHazards(m) {
    if (!m) return [];
    const hz = [], wx = m.wxString || "", ceil = ceilingOf(m), vis = visNum(m.visib);
    if (/TS/.test(wx)) hz.push({ k: "storm", sev: 3, t: "thunderstorms" });
    if (/FZ|PL|IC|GR/.test(wx)) hz.push({ k: "ice", sev: 3, t: "freezing precipitation / ice" });
    else if (/SN|SG/.test(wx)) hz.push({ k: "snow", sev: /\+SN/.test(wx) ? 3 : 2, t: `${/\+SN/.test(wx) ? "heavy " : ""}snow` });
    if (/\+(RA|SHRA)/.test(wx)) hz.push({ k: "rain", sev: 2, t: "heavy rain" });
    if (m.wgst >= 25 || m.wspd >= 20) hz.push({ k: "wind", sev: m.wgst >= 35 || m.wspd >= 30 ? 3 : 2, t: m.wgst ? `gusts to ${m.wgst} kt` : `winds of ${m.wspd} kt` });
    if (ceil != null && ceil < 1000) hz.push({ k: "ceiling", sev: ceil < 500 ? 3 : 2, t: `low clouds at ${ceil.toLocaleString()} ft` });
    if (vis != null && vis < 3) hz.push({ k: "vis", sev: vis < 1 ? 3 : 2, t: `${vis} mi visibility${/FG/.test(wx) ? " in fog" : /BR/.test(wx) ? " in mist" : ""}` });
    return hz;
  }
  function weatherImpact(m) {
    const hz = weatherHazards(m);
    const top = Math.max(0, ...hz.map((h) => h.sev), m?.fltCat === "LIFR" ? 3 : m?.fltCat === "IFR" ? 2 : 0);
    return { level: top >= 3 ? "High" : top === 2 ? "Moderate" : "Low", cls: top >= 3 ? "bad" : top === 2 ? "warn" : "good", hz };
  }
  const WHY = {
    wind: "Strong or gusty winds limit which runways can be used, so fewer planes can take off and land each hour.",
    storm: "Lightning stops ramp crews working and storms block departure and arrival routes.",
    ceiling: "With low clouds, planes must be spaced farther apart on approach, which cuts the arrival rate.",
    vis: "In low visibility, controllers add extra spacing between flights on the ground and in the air.",
    snow: "Runways need plowing and every departure needs de-icing, which slows everything down.",
    ice: "Runways need treating and every departure needs de-icing, which slows everything down.",
    rain: "Heavy rain reduces visibility and braking on runways, so spacing between flights goes up.",
  };
  function explainReason(raw) {
    const l = (raw || "").toLowerCase();
    if (/wx|weather|thunder|\bts\b|wind|ceiling|cig|fog|snow|ice|visib|rain|storm/.test(l)) {
      const k = /thunder|\bts\b|storm/.test(l) ? "storm" : /wind/.test(l) ? "wind" : /ceiling|cig|low cloud/.test(l) ? "ceiling"
        : /fog|visib/.test(l) ? "vis" : /snow/.test(l) ? "snow" : /ice/.test(l) ? "ice" : /rain/.test(l) ? "rain" : null;
      const name = { storm: "thunderstorms", wind: "strong winds", ceiling: "low clouds", vis: "low visibility", snow: "snow", ice: "ice", rain: "heavy rain" }[k] || "weather";
      return { cat: "Weather", k, text: `Weather: ${name}` };
    }
    if (/vol|demand/.test(l)) return { cat: "Volume", text: "Traffic volume: more flights than the airport can handle right now" };
    if (/rwy|runway/.test(l)) return { cat: "Runway", text: "Runway closure or construction" };
    if (/equip|\beq\b|eq:/.test(l)) return { cat: "Equipment", text: "Equipment outage" };
    if (/staff/.test(l)) return { cat: "Staffing", text: "Air traffic control staffing" };
    if (/tm init|mit|tmi/.test(l)) return { cat: "Traffic management", text: "Traffic management: flights are being spaced out" };
    return { cat: "Other", text: raw || "Reason not given" };
  }
  const DELAY_TITLE = {
    ground_stop: "Ground stop", ground_delay: "Ground delay program", departure_delay: "Departure delays",
    arrival_delay: "Arrival delays", closure: "Airport closed",
  };
  const DELAY_DESC = {
    ground_stop: "Flights heading here are being held at their departure airports.",
    ground_delay: "Inbound flights are given later departure times to space out arrivals.",
    closure: "The airport is closed to traffic.",
  };
  const shortDur = (s) => (s || "").replace(/ hours?/, "h").replace(/ minutes?/, "m").replace(" and ", " ");

  function delayCard(it, m) {
    const why = explainReason(it.reason);
    const nums = it.type === "ground_delay" ? `avg ${shortDur(it.avg)} · max ${shortDur(it.max)}`
      : it.type === "ground_stop" ? (it.until ? `until ${esc(it.until)}` : "")
      : it.type === "closure" ? (it.reopen ? `reopens ${esc(it.reopen)}` : "")
      : `${shortDur(it.min)} – ${shortDur(it.max)}`;
    const trend = it.trend ? `<span class="trend ${/incr/i.test(it.trend) ? "up" : "down"}">${/incr/i.test(it.trend) ? "▲ increasing" : "▼ decreasing"}</span>` : "";
    let detail = DELAY_DESC[it.type] ? `<div class="dl-desc">${DELAY_DESC[it.type]}</div>` : "";
    if (why.cat === "Weather") {
      const hz = weatherHazards(m);
      const now = hz.length ? `Right now: ${hz.map((h) => h.t).join(", ")}${m?.fltCat ? ` (${m.fltCat})` : ""}.` : m ? `Current report: ${m.fltCat || "conditions"} ${decodeWx(m.wxString).join(", ")}`.trim() + "." : "";
      detail += `<div class="dl-why"><b>Why:</b> ${esc(WHY[why.k] || "Weather is reducing how many flights the airport can handle.")} ${esc(now)}</div>`;
    } else {
      detail += `<div class="dl-why"><b>Why:</b> ${esc(why.text)}.</div>`;
    }
    const sev = it.type === "ground_stop" || it.type === "closure" ? "bad" : "warn";
    return `<div class="dl-card ${sev}">
      <div class="dl-top"><span class="dl-title">${DELAY_TITLE[it.type] || "Delay"}</span><span class="dl-nums">${nums}</span></div>
      <div class="dl-cat">${esc(why.text)} ${trend}</div>${detail}
      ${it.reason ? `<div class="dl-raw">FAA code: ${esc(it.reason)}</div>` : ""}
    </div>`;
  }

  function renderAirport() {
    const el = $("apt-body");
    const j = AP.info;
    if (!j) { el.innerHTML = `<div class="empty">Loading airport…</div>`; return; }
    const a = j.airport, m = j.metar, imp = weatherImpact(m);
    $("apt-code").textContent = a.iata || a.icao;
    $("apt-codes").textContent = [a.icao, a.faa && a.faa !== a.iata ? `FAA ${a.faa}` : null].filter(Boolean).join(" · ");
    $("apt-name").textContent = a.name;
    $("apt-city").textContent = [a.city, a.country].filter(Boolean).join(", ");

    // status chip
    const faa = j.faa || [];
    const worst = faa.find((x) => x.type === "closure") || faa.find((x) => x.type === "ground_stop") || faa.find((x) => x.type === "ground_delay") || faa[0];
    const chip = $("apt-status");
    if (!j.faa_covered) { chip.className = "apt-chip muted"; chip.textContent = "Delay programs: US airports only"; }
    else if (j.faa == null) { chip.className = "apt-chip muted"; chip.textContent = "FAA status unavailable"; }
    else if (!worst) { chip.className = "apt-chip good"; chip.textContent = "No FAA delays reported"; }
    else { chip.className = `apt-chip ${worst.type === "ground_stop" || worst.type === "closure" ? "bad" : "warn"}`; chip.textContent = DELAY_TITLE[worst.type]; }

    // weather
    let wx = `<div class="hist-note">No weather report available for ${esc(a.icao)}.</div>`;
    if (m) {
      const cat = FLTCAT[m.fltCat] || ["", ""];
      const cond = [...decodeWx(m.wxString)];
      const top = (m.clouds || [])[0];
      if (!cond.length) cond.push(top ? `${COVER[top.cover] || top.cover}${top.base ? ` at ${top.base.toLocaleString()} ft` : ""}` : COVER[m.cover] || "Clear");
      const ceil = ceilingOf(m);
      const tF = m.temp != null ? Math.round(m.temp * 9 / 5 + 32) : null;
      const wind = m.wspd == null ? "—" : m.wspd === 0 ? "Calm" : `${m.wdir === "VRB" ? "Variable" : `${m.wdir}°`} ${m.wspd} kt${m.wgst ? `, gusts ${m.wgst}` : ""}`;
      const ago = m.obsTime ? Math.round((Date.now() / 1000 - m.obsTime) / 60) : null;
      wx = `<div class="wx-head">
          <div class="fltcat ${esc(m.fltCat || "")}">${esc(m.fltCat || "—")}</div>
          <div><div class="wx-cond">${esc(cond.map((c, i) => (i ? c : c[0].toUpperCase() + c.slice(1))).join(", "))}</div>
          <div class="wx-sub">${esc(cat[1])}</div></div>
          <div class="wx-temp">${m.temp != null ? `${Math.round(m.temp)}°C` : "—"}<small>${tF != null ? `${tF}°F` : ""}</small></div>
        </div>
        <div class="grid">
          ${cell("Wind", esc(wind), "wide2")}
          ${cell("Visibility", m.visib != null ? `${esc(m.visib)} <small>mi</small>` : "—")}
          ${cell("Ceiling", ceil != null ? `${ceil.toLocaleString()} <small>ft</small>` : "None")}
          ${cell("Dew point", m.dewp != null ? `${Math.round(m.dewp)}°C` : "—")}
          ${cell("Pressure", m.altim != null ? `${(m.altim * 0.02953).toFixed(2)} <small>inHg</small>` : "—")}
          ${cell("Observed", ago != null ? `${ago} min ago` : "—", "wide")}
        </div>
        <div class="impact ${imp.cls}"><b>Weather impact: ${imp.level}</b>${imp.hz.length ? ` · ${esc(imp.hz.map((h) => h.t).join(", "))}` : " · nothing slowing flights down"}</div>
        <details class="raw"><summary>Raw report (METAR)</summary><code>${esc(m.rawOb)}</code></details>
        ${j.taf?.raw ? `<details class="raw"><summary>Forecast (TAF)</summary><code>${esc(j.taf.raw)}</code></details>` : ""}`;
    }

    // delays
    let delays;
    if (!j.faa_covered) delays = `<div class="hist-note">The FAA only publishes delay programs for US airports. The weather impact above estimates how conditions are affecting flights here.</div>`;
    else if (j.faa == null) delays = `<div class="hist-note">FAA status couldn't be loaded right now.</div>`;
    else if (!faa.length) delays = `<div class="dl-card good"><div class="dl-top"><span class="dl-title">Operating normally</span></div><div class="dl-desc">No ground stops, delay programs or closures reported by the FAA.</div></div>`;
    else delays = faa.map((it) => delayCard(it, m)).join("");

    // live boards
    const t = AP.traffic;
    const list = t ? (AP.tab === "dep" ? t.departures : t.arrivals) : null;
    let board;
    if (!t) board = `<div class="hist-note">Loading live traffic…</div>`;
    else if (t.error) board = `<div class="hist-note">Live traffic unavailable: ${esc(t.error)}.</div>`;
    else if (!list.length) board = `<div class="hist-note">No ${AP.tab === "dep" ? "departures" : "arrivals"} tracked right now.</div>`;
    else board = `<div class="board">${list.slice(0, 40).map((f) => {
      const time = f.minutes == null ? "" : f.status === "Departed" ? `${f.minutes} min ago` : `ETA ${f.minutes} min`;
      const stCls = { "At gate": "muted", Taxiing: "warn", Departed: "good", Landed: "good", Approaching: "warn", "En route": "info" }[f.status] || "";
      return `<div class="bd-row" data-hex="${esc(f.hex)}">
        <div><div class="bd-cs">${esc(f.callsign)}</div><div class="bd-al">${esc(f.airline || "")}</div></div>
        <div><div class="bd-ap">${AP.tab === "dep" ? "→" : "←"} ${esc(f.other?.code || "—")}</div><div class="bd-city">${esc(f.other?.city || "")}</div></div>
        <div class="bd-st"><span class="st-chip ${stCls}">${esc(f.status)}</span><div class="bd-t">${esc(time)}</div></div>
      </div>`;
    }).join("")}</div>`;

    el.innerHTML = `
      <div class="section-title">Weather</div>${wx}
      <div class="section-title">Delays &amp; status</div>${delays}
      <div class="section-title">Live departures &amp; arrivals</div>
      <div class="tabs apt-tabs">
        <button class="tab ${AP.tab === "dep" ? "active" : ""}" data-aptab="dep">Departures${t && !t.error ? ` · ${t.departures.length}` : ""}</button>
        <button class="tab ${AP.tab === "arr" ? "active" : ""}" data-aptab="arr">Arrivals${t && !t.error ? ` · ${t.arrivals.length}` : ""}</button>
      </div>
      ${board}
      <div class="hist-note small">Live from ADS-B within ${t?.radius_nm || 250} nm, matched to known routes. Times are estimates from distance and speed. Scheduled times and cancellations aren't included.</div>`;
  }

  async function loadAirport(code) {
    try {
      const r = await fetch(`/api/airport?code=${encodeURIComponent(code)}`);
      if (!r.ok) throw new Error(r.status === 404 ? "Unknown airport" : `HTTP ${r.status}`);
      const j = await r.json();
      if (AP.code !== code) return;
      AP.info = j;
      renderAirport();
    } catch (e) {
      if (AP.code === code) $("apt-body").innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
    try {
      const t = await (await fetch(`/api/airport-traffic?code=${encodeURIComponent(code)}`)).json();
      if (AP.code !== code) return;
      AP.traffic = t;
      renderAirport();
    } catch {}
  }

  function openAirport(code, { fly = false } = {}) {
    if (!code) return;
    if (S.sel) select(null);
    AP.code = code; AP.info = null; AP.traffic = null;
    $("apt-code").textContent = code; $("apt-codes").textContent = ""; $("apt-name").textContent = ""; $("apt-city").textContent = "";
    $("apt-status").className = "apt-chip muted"; $("apt-status").textContent = "Loading…";
    $("apt-panel").classList.remove("hidden");
    document.body.classList.add("has-detail");
    renderAirport();
    loadAirport(code).then(() => {
      const a = AP.info?.airport;
      if (fly && a) map.flyTo({ center: [a.lon, a.lat], zoom: Math.max(map.getZoom(), 11.5), speed: 1.4 });
    });
    clearInterval(AP.timer);
    AP.timer = setInterval(() => AP.code && loadAirport(AP.code), 60000);
  }
  function closeAirport() {
    AP.code = null;
    clearInterval(AP.timer);
    $("apt-panel").classList.add("hidden");
    if (!S.sel) document.body.classList.remove("has-detail");
  }
  $("apt-close").addEventListener("click", closeAirport);
  $("apt-body").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-aptab]");
    if (tab) { AP.tab = tab.dataset.aptab; renderAirport(); return; }
    const row = e.target.closest(".bd-row");
    if (row) {
      const hex = row.dataset.hex;
      if (S.ac.has(hex)) select(hex, true);
      else toast("That aircraft isn't in the current data yet.");
    }
  });
  map.once("load", () => {
    for (const layer of ["apt-pin", "apt-pin-intl"]) {
      map.on("click", layer, (e) => {
        const p = e.features[0].properties;
        openAirport(p.icao || p.iata);
      });
      map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
    }
  });

  // ---------------------------------------------------------------- weather radar overlay (RainViewer)
  async function refreshRadar() {
    try {
      const j = await (await fetch("/api/radar")).json();
      const last = j.radar?.past?.[j.radar.past.length - 1];
      if (!last) return;
      const tiles = [`${j.host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`];
      const src = map.getSource("radar");
      if (src) src.setTiles(tiles);
      else {
        map.addSource("radar", { type: "raster", tiles, tileSize: 256, maxzoom: 7,
          attribution: '<a href="https://www.rainviewer.com" target="_blank">RainViewer</a>' });
        map.addLayer({ id: "radar", type: "raster", source: "radar",
          layout: { visibility: S.settings.radar ? "visible" : "none" }, paint: { "raster-opacity": ["interpolate", ["linear"], ["zoom"], 6, 0.6, 9, 0.35, 11, 0] } },
          map.getLayer("apt-apron") ? "apt-apron" : undefined);
      }
    } catch {}
  }
  function setRadar(on) {
    if (on && !map.getSource("radar")) refreshRadar();
    if (map.getLayer("radar")) map.setLayoutProperty("radar", "visibility", on ? "visible" : "none");
  }
  setInterval(() => S.settings.radar && refreshRadar(), 600000);

  // ---------------------------------------------------------------- search
  const input = $("search");
  input.addEventListener("input", () => {
    S.query = input.value.trim().toLowerCase();
    if (S.tab !== "view") setTab("view");
    renderList();
    animate();
  });
  input.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") { input.value = ""; S.query = ""; input.blur(); renderList(); animate(); return; }
    if (e.key !== "Enter") return;
    const rawQ = input.value.trim();
    const q = rawQ.replace(/\s+/g, "");
    if (!q) return;
    const aptP = /^[a-z][a-z .'-]{1,}$/i.test(rawQ) ? fetch(`/api/airport-search?q=${encodeURIComponent(rawQ)}`).then((r) => r.json()).catch(() => []) : Promise.resolve([]);
    const lookups = [];
    if (/^[0-7]{4}$/.test(q)) lookups.push(["sqk", q]);
    else {
      if (/^~?[0-9a-f]{6}$/i.test(q)) lookups.push(["hex", q]);
      if (/^[a-z0-9]{2,8}$/i.test(q)) lookups.push(["callsign", q]);
      if (/^[a-z0-9-]{2,10}$/i.test(q) && (/-/.test(q) || /^N\d/i.test(q))) lookups.push(["reg", q]);
    }
    if (!lookups.length && !/^[a-z][a-z .'-]{1,}$/i.test(rawQ)) return toast("Try a callsign (UAL123), registration (N12345), hex (a1b2c3), squawk (7700) or airport (ATL).");
    setTab("results");
    $("list").innerHTML = `<div class="empty">Searching worldwide…</div>`;
    const seen = new Map();
    await Promise.all(lookups.map(async ([by, v]) => {
      try {
        const r = await api(`/api/find?by=${by}&q=${encodeURIComponent(v)}`);
        for (const d of r.ac || r.aircraft || []) seen.set(d.hex.toLowerCase(), d);
      } catch {}
    }));
    S.results = [...seen.values()].filter((d) => typeof d.lat === "number");
    S.aptResults = await aptP;
    // search shouldn't also filter the live list
    S.query = "";
    renderList();
    animate();
    const exactApt = S.aptResults.find((a) => [a.iata, a.icao].some((c) => c && c.toUpperCase() === q.toUpperCase()));
    if (exactApt && !S.results.length) {
      openAirport(exactApt.icao, { fly: true });
    } else if (S.results.length === 1 && !S.aptResults.length) {
      ingest(S.results, Date.now());
      select(S.results[0].hex.toLowerCase(), true);
    } else if (!S.results.length && !S.aptResults.length) {
      toast(`Nothing matches “${rawQ}” right now.`);
    }
  });

  // ---------------------------------------------------------------- UI wiring
  function setTab(t) {
    S.tab = t;
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    renderList();
  }
  document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  document.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => {
    const f = b.dataset.filter;
    S.filters.has(f) ? S.filters.delete(f) : S.filters.add(f);
    b.classList.toggle("on", S.filters.has(f));
    renderList();
    animate();
  }));
  $("sort").addEventListener("change", (e) => { S.sort = e.target.value; renderList(); });
  $("close-detail").addEventListener("click", () => select(null));
  $("btn-follow").addEventListener("click", () => {
    setFollow(!S.follow);
    const a = S.ac.get(S.sel);
    if (S.follow && a?.pos) map.flyTo({ center: a.pos, zoom: Math.max(map.getZoom(), 8) });
  });
  // ---------------------------------------------------------------- settings
  const applySetting = {
    labels: () => animate(true),
    airports: (on) => map.getSource("ofm") && SkyAirports.setVisible(map, on),
    legend: (on) => document.querySelector(".legend").classList.toggle("hidden", !on),
    radar: (on) => setRadar(on),
  };
  document.querySelectorAll("#settings [data-setting]").forEach((el) => {
    const k = el.dataset.setting;
    el.checked = !!S.settings[k];
    el.addEventListener("change", () => {
      S.settings[k] = el.checked;
      localStorage.setItem("skywatch.settings", JSON.stringify(S.settings));
      applySetting[k]?.(el.checked);
    });
  });
  applySetting.legend(S.settings.legend);
  const settingsEl = $("settings");
  $("btn-settings").addEventListener("click", (e) => {
    e.stopPropagation();
    settingsEl.classList.toggle("hidden");
    $("btn-settings").classList.toggle("on", !settingsEl.classList.contains("hidden"));
  });
  document.addEventListener("click", (e) => {
    if (!settingsEl.classList.contains("hidden") && !settingsEl.contains(e.target)) {
      settingsEl.classList.add("hidden");
      $("btn-settings").classList.remove("on");
    }
  });
  $("btn-locate").addEventListener("click", () => {
    if (!navigator.geolocation) return toast("Geolocation isn't available in this browser.");
    navigator.geolocation.getCurrentPosition(
      (p) => map.flyTo({ center: [p.coords.longitude, p.coords.latitude], zoom: 9 }),
      () => toast("Couldn't get your location."),
      { timeout: 8000 }
    );
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== input) { e.preventDefault(); input.focus(); input.select(); }
    if (e.key === "Escape" && !settingsEl.classList.contains("hidden")) { settingsEl.classList.add("hidden"); $("btn-settings").classList.remove("on"); return; }
    if (e.key === "Escape" && document.activeElement !== input && S.sel) select(null);
    else if (e.key === "Escape" && document.activeElement !== input && AP.code) closeAirport();
  });
  map.on("moveend", () => { animate(true); if (S.tab === "view") renderList(); });

  let toastTimer;
  function toast(msg, ms = 3500) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
  }
})();
