/* Airport detail layer.
 * - Aprons, taxiways (yellow centerlines + letters) and a fallback runway surface: OpenStreetMap via OpenFreeMap tiles.
 * - Runways, lights, thresholds and numbers: OurAirports surveyed runway ends, widths and displaced thresholds
 *   (served by /api/runways), so lights sit exactly where the runway really starts and ends.
 * - Animation: sequenced approach strobes ("the rabbit"), gently shimmering runway lights and a rotating
 *   green/white airport beacon. */
(() => {
  "use strict";
  const SRC = "ofm";
  const RWY = "apt-rwy-src";      // runway surfaces + paint (lines)
  const LIGHTS = "apt-lights-src"; // light points + runway numbers
  const RABBIT = "apt-rabbit-src"; // animated strobes
  const BASEMAP_AEROWAY = ["aeroway-runway", "aeroway-taxiway"];
  const FT = 0.3048;
  let visible = true;
  let map = null;
  const cells = new Map();          // "lat_lon" -> runway rows (or null while loading)
  let approaches = [];               // [{T, h}] for the rabbit animation
  let buildTimer = null;

  // pixel width of `m` metres (mid-latitudes) as an exponential zoom ramp (exact 2× per zoom)
  const metres = (m, min = 0.6) => ["interpolate", ["exponential", 2], ["zoom"],
    10, Math.max(min, (m * 1024) / 62617), 20, (m * 1048576) / 62617];
  // per-feature width: k = metres / (78271.5 · cos(lat)) so width = k · 2^zoom
  const featureWidth = ["interpolate", ["exponential", 2], ["zoom"],
    10, ["max", 1.2, ["*", ["get", "k"], 1024]], 20, ["*", ["get", "k"], 1048576]];
  const cls = (c) => ["==", ["get", "class"], c];
  const lineOf = (c) => ["all", cls(c), ["==", ["geometry-type"], "LineString"]];
  const polyOf = (c) => ["all", cls(c), ["==", ["geometry-type"], "Polygon"]];
  const kind = (k) => ["==", ["get", "kind"], k];
  const aptName = ["coalesce", ["get", "name_en"], ["get", "name:latin"], ["get", "name"]];
  const pinFilter = ["any", ["match", ["get", "class"], ["international", "public", "regional", "military"], true, false], ["has", "iata"]];
  // light size by zoom; `k` scales it (expressions can't multiply a zoom ramp, so scale each stop)
  const lightRadius = (k = 1) => ["interpolate", ["exponential", 1.6], ["zoom"], 12, 0.7 * k, 14, 1.4 * k, 16, 2.6 * k, 18, 4.5 * k];

  const LAYERS = [
    { id: "apt-apron", type: "fill", "source-layer": "aeroway", minzoom: 11, filter: polyOf("apron"),
      paint: { "fill-color": "#17191e", "fill-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0, 13, 1] } },
    { id: "apt-twy", type: "line", "source-layer": "aeroway", minzoom: 11.5, filter: lineOf("taxiway"),
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#2b2e35", "line-width": metres(23, 0.5) } },
    { id: "apt-twy-center", type: "line", "source-layer": "aeroway", minzoom: 13, filter: lineOf("taxiway"),
      layout: { "line-join": "round" },
      paint: { "line-color": "#e3ae2f", "line-opacity": 0.75, "line-width": ["interpolate", ["linear"], ["zoom"], 13, 0.4, 16, 1, 19, 1.8] } },

    // fallback runway surface from OSM (kept narrow so the surveyed runway drawn on top always covers it)
    { id: "apt-rwy-poly", type: "fill", "source-layer": "aeroway", minzoom: 10, filter: polyOf("runway"),
      paint: { "fill-color": "#34373f" } },
    { id: "apt-rwy", type: "line", "source-layer": "aeroway", minzoom: 9, filter: lineOf("runway"),
      layout: { "line-cap": "butt", "line-join": "round" },
      paint: { "line-color": "#34373f", "line-width": metres(24, 1) } },

    // surveyed runways
    { id: "apt-rwy-surface", type: "line", source: RWY, minzoom: 9, filter: kind("surface"),
      layout: { "line-cap": "butt" },
      paint: { "line-color": ["case", ["==", ["get", "paved"], 1], "#3b3e46", "#2f3a2c"], "line-width": featureWidth } },
    { id: "apt-rwy-displaced", type: "line", source: RWY, minzoom: 14, filter: kind("displaced"),
      paint: { "line-color": "#ffffff", "line-opacity": 0.5, "line-dasharray": [1.5, 2.5],
        "line-width": ["interpolate", ["linear"], ["zoom"], 14, 1, 18, 3] } },
    { id: "apt-rwy-paint", type: "line", source: RWY, minzoom: 13.5, filter: kind("centerline"),
      paint: { "line-color": "#ffffff", "line-opacity": 0.55, "line-dasharray": [6, 6],
        "line-width": ["interpolate", ["linear"], ["zoom"], 13.5, 0.6, 17, 1.6] } },

    // lights
    { id: "apt-light-glow", type: "circle", source: LIGHTS, minzoom: 11.5, filter: ["any", kind("approach"), kind("threshold"), kind("end")],
      paint: { "circle-color": ["get", "c"], "circle-radius": lightRadius(3.2), "circle-blur": 1, "circle-opacity": 0.22 } },
    { id: "apt-lights", type: "circle", source: LIGHTS, minzoom: 12, filter: ["!=", ["get", "kind"], "label"],
      paint: { "circle-color": ["get", "c"], "circle-radius": lightRadius(), "circle-blur": 0.35, "circle-opacity": 0.95 } },
    { id: "apt-rabbit-glow", type: "circle", source: RABBIT, minzoom: 11.5,
      paint: { "circle-color": "#ffffff", "circle-radius": lightRadius(6), "circle-blur": 1, "circle-opacity": 0.55 } },
    { id: "apt-rabbit", type: "circle", source: RABBIT, minzoom: 11.5,
      paint: { "circle-color": "#ffffff", "circle-radius": lightRadius(1.8), "circle-blur": 0.2 } },
    { id: "apt-rwy-num", type: "symbol", source: LIGHTS, minzoom: 12.5, filter: kind("label"),
      layout: { "text-field": ["get", "text"], "text-font": ["Open Sans Bold"], "text-rotate": ["get", "rot"],
        "text-rotation-alignment": "map", "text-allow-overlap": true, "text-ignore-placement": true,
        "text-size": ["interpolate", ["linear"], ["zoom"], 12.5, 10, 14, 14, 17, 24] },
      paint: { "text-color": "#ffffff", "text-halo-color": "rgba(10,12,16,0.85)", "text-halo-width": 1.2 } },

    { id: "apt-twy-label", type: "symbol", "source-layer": "aeroway", minzoom: 13.3, filter: ["all", lineOf("taxiway"), ["has", "ref"]],
      layout: { "symbol-placement": "line", "symbol-spacing": 280, "text-field": ["get", "ref"], "text-font": ["Open Sans Bold"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 14, 10, 17, 13], "text-keep-upright": true },
      paint: { "text-color": "#f2bb3c", "text-halo-color": "#0b0d12", "text-halo-width": 1.6 } },

    // airport beacon (animated ring) + pins
    { id: "apt-beacon", type: "circle", "source-layer": "aerodrome_label", minzoom: 9.5, filter: pinFilter,
      paint: { "circle-radius": 10, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 2,
        "circle-stroke-color": "#3dff7a", "circle-stroke-opacity": 0 } },
    { id: "apt-pin-intl", type: "symbol", "source-layer": "aerodrome_label", minzoom: 6, maxzoom: 9.5,
      filter: ["all", ["==", ["get", "class"], "international"], ["has", "iata"]],
      layout: { "icon-image": "apt-pin", "icon-size": 0.75, "icon-allow-overlap": true, "text-field": ["get", "iata"], "text-font": ["Open Sans Bold"],
        "text-size": 10.5, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true },
      paint: { "text-color": "#b9c3d3", "text-halo-color": "#0b0d12", "text-halo-width": 1.4, "icon-opacity": 0.9 } },
    { id: "apt-pin", type: "symbol", "source-layer": "aerodrome_label", minzoom: 9.5, filter: pinFilter,
      layout: { "icon-image": "apt-pin", "icon-allow-overlap": true, "text-allow-overlap": true, "icon-size": ["interpolate", ["linear"], ["zoom"], 9.5, 0.8, 13, 1],
        "text-field": ["case", ["has", "iata"], ["format", aptName, {}, "\n", {}, ["concat", "(", ["get", "iata"], ")"], { "font-scale": 0.95 }], aptName],
        "text-font": ["Open Sans Bold"], "text-size": 11.5, "text-offset": [0, 1.35], "text-anchor": "top", "text-max-width": 14,
        "symbol-sort-key": ["match", ["get", "class"], "international", 0, "public", 1, 2] },
      paint: { "text-color": "#eef1f6", "text-halo-color": "rgba(8,10,14,0.95)", "text-halo-width": 1.6 } },
  ];

  function pinImage() {
    const px = 56, c = document.createElement("canvas");
    c.width = c.height = px;
    const g = c.getContext("2d");
    g.beginPath(); g.arc(px / 2, px / 2, px / 2 - 4, 0, Math.PI * 2);
    g.fillStyle = "#12151b"; g.fill();
    g.lineWidth = 3.5; g.strokeStyle = "#4da3ff"; g.stroke();
    g.translate(px / 2, px / 2); g.rotate(Math.PI / 4); g.scale(1.35, 1.35); g.translate(-12, -12);
    g.fillStyle = "#ffffff";
    g.fill(new Path2D("M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"));
    return { width: px, height: px, data: g.getImageData(0, 0, px, px).data };
  }

  // ---------------------------------------------------------------- geometry helpers
  const R = 6371008.8, rad = (d) => (d * Math.PI) / 180, deg = (r) => (r * 180) / Math.PI;
  function dist(a, b) {
    const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), y = rad(b[1] - a[1]);
    return Math.hypot(x, y) * R;
  }
  function bearing(a, b) {
    const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), y = rad(b[1] - a[1]);
    return (deg(Math.atan2(x, y)) + 360) % 360;
  }
  function move(p, brg, m) {
    const dy = (m * Math.cos(rad(brg))) / R, dx = (m * Math.sin(rad(brg))) / (R * Math.cos(rad(p[1])));
    return [p[0] + deg(dx), p[1] + deg(dy)];
  }
  const pt = (coords, props) => ({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: coords } });
  const ln = (coords, props) => ({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: coords } });

  // ---------------------------------------------------------------- build runways + lights from surveyed data
  // row = [airport, leIdent, heIdent, leLat, leLon, heLat, heLon, widthFt, leDispFt, heDispFt, lighted, paved, lengthFt]
  function buildRunway(r, rwyOut, lightOut, apprOut) {
    const A = [r[4], r[3]], B = [r[6], r[5]];
    const L = dist(A, B);
    if (L < 150 || L > 6500) return;
    const w = Math.max(10, r[7] * FT), half = w / 2;
    const hAB = bearing(A, B), hBA = (hAB + 180) % 360;
    const lighted = r[10] === 1, paved = r[11] === 1;
    const ends = [
      { P: A, h: hAB, disp: r[8] * FT, ident: r[1] },
      { P: B, h: hBA, disp: r[9] * FT, ident: r[2] },
    ];
    for (const e of ends) e.T = e.disp > 0 ? move(e.P, e.h, e.disp) : e.P;
    const k = w / (78271.5 * Math.cos(rad((A[1] + B[1]) / 2)));
    rwyOut.push(ln([A, B], { kind: "surface", k, paved: paved ? 1 : 0 }));
    if (paved) rwyOut.push(ln([ends[0].T, ends[1].T], { kind: "centerline" }));

    for (const e of ends) {
      if (e.disp > 0) rwyOut.push(ln([e.P, e.T], { kind: "displaced" }));
      // runway number just past the threshold, readable by a pilot landing from this end
      if (e.ident) lightOut.push(pt(move(e.T, e.h, Math.min(140, L * 0.06)), { kind: "label", text: e.ident, rot: e.h }));
      if (!lighted) continue;
      // green threshold row (facing the approach) and red end row (facing the runway) at the pavement end
      const n = Math.max(4, Math.round(w / 4));
      for (let i = 0; i <= n; i++) {
        const off = -half + (w * i) / n;
        lightOut.push(pt(move(move(e.T, e.h, 2), e.h + 90, off), { kind: "threshold", c: "#3dff7a" }));
        lightOut.push(pt(move(move(e.P, e.h, -2), e.h + 90, off), { kind: "end", c: "#ff3b3b" }));
      }
      // approach lights on the longer paved runways: 900 m row + crossbar at 300 m
      if (paved && r[12] >= 5000) {
        const back = (e.h + 180) % 360;
        for (let d = 60; d <= 900; d += 30) lightOut.push(pt(move(e.T, back, d), { kind: "approach", c: "#fff6e2" }));
        for (let o = -15; o <= 15; o += 5) lightOut.push(pt(move(move(e.T, back, 300), e.h + 90, o), { kind: "approach", c: "#fff6e2" }));
        apprOut.push({ T: e.T, back });
      }
    }
    if (!lighted) return;
    // edge lights every 60 m, centerline lights every 30 m (red near the ends, alternating red/white before that)
    for (let d = 0; d <= L; d += 60) {
      const c = move(A, hAB, d);
      lightOut.push(pt(move(c, hAB + 90, half + 1), { kind: "edge", c: "#fff1cf" }));
      lightOut.push(pt(move(c, hAB - 90, half + 1), { kind: "edge", c: "#fff1cf" }));
    }
    if (paved && w >= 30) {
      let i = 0;
      for (let d = 30; d < L - 15; d += 30, i++) {
        const toEnd = Math.min(d, L - d);
        const c = toEnd < 300 ? "#ff5a5a" : toEnd < 900 && i % 2 ? "#ff5a5a" : "#ffffff";
        lightOut.push(pt(move(A, hAB, d), { kind: "center", c }));
      }
    }
  }

  function rebuild() {
    if (!map || !map.getSource(RWY)) return;
    const z = map.getZoom();
    if (!visible || z < 9) {
      map.getSource(RWY).setData({ type: "FeatureCollection", features: [] });
      map.getSource(LIGHTS).setData({ type: "FeatureCollection", features: [] });
      approaches = [];
      return;
    }
    const b = map.getBounds();
    const padX = (b.getEast() - b.getWest()) * 0.3, padY = (b.getNorth() - b.getSouth()) * 0.3;
    const W = b.getWest() - padX, E = b.getEast() + padX, S = b.getSouth() - padY, N = b.getNorth() + padY;
    const rwyOut = [], lightOut = [], apprOut = [];
    let count = 0;
    for (const rows of cells.values()) {
      if (!rows) continue;
      for (const r of rows) {
        const lat = (r[3] + r[5]) / 2, lon = (r[4] + r[6]) / 2;
        if (lat < S || lat > N || lon < W || lon > E) continue;
        if (++count > 150) break;
        buildRunway(r, rwyOut, lightOut, apprOut);
      }
    }
    map.getSource(RWY).setData({ type: "FeatureCollection", features: rwyOut });
    map.getSource(LIGHTS).setData({ type: "FeatureCollection", features: z >= 11.5 ? lightOut : lightOut.filter((f) => f.properties.kind === "label") });
    approaches = z >= 11.5 ? apprOut : [];
  }

  async function update() {
    if (!map || !visible || map.getZoom() < 9) return rebuild();
    const b = map.getBounds();
    const want = [];
    for (let la = Math.floor(b.getSouth()); la <= Math.floor(b.getNorth()); la++) {
      for (let lo = Math.floor(b.getWest()); lo <= Math.floor(b.getEast()); lo++) {
        const key = `${la}_${((lo + 180) % 360 + 360) % 360 - 180}`;
        if (!cells.has(key)) want.push(key);
      }
    }
    if (want.length && want.length <= 30) {
      want.forEach((k) => cells.set(k, null));
      try {
        const j = await (await fetch(`/api/runways?cells=${want.join(",")}`)).json();
        if (!j.loaded) { want.forEach((k) => cells.delete(k)); setTimeout(update, 4000); }
        else for (const [k, rows] of Object.entries(j.cells)) cells.set(k, rows);
      } catch { want.forEach((k) => cells.delete(k)); }
    }
    rebuild();
  }
  const scheduleUpdate = () => { clearTimeout(buildTimer); buildTimer = setTimeout(update, 200); };

  // ---------------------------------------------------------------- animation
  let lastFrame = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    if (!map || !visible || document.hidden || t - lastFrame < 33) return;
    const z = map.getZoom();
    if (z < 9.5) return;
    lastFrame = t;
    // rotating beacon: a ring that sweeps out every 2 s, alternating green and white like a real airport beacon
    const p = (t % 2000) / 2000;
    map.setPaintProperty("apt-beacon", "circle-radius", 10 + p * 26);
    map.setPaintProperty("apt-beacon", "circle-stroke-opacity", 0.75 * (1 - p));
    map.setPaintProperty("apt-beacon", "circle-stroke-color", Math.floor(t / 2000) % 2 ? "#ffffff" : "#3dff7a");
    if (z < 11.5) return;
    // runway lights shimmer very slightly
    map.setPaintProperty("apt-lights", "circle-opacity", 0.85 + 0.12 * Math.sin(t / 380));
    // sequenced flashers: a strobe runs from the outer end of the approach lights toward the runway, twice a second
    const src = map.getSource(RABBIT);
    if (!src) return;
    const q = (t % 500) / 500;
    src.setData({ type: "FeatureCollection", features: approaches.map((a) => pt(move(a.T, a.back, 900 - q * 600), {})) });
  }

  // ---------------------------------------------------------------- public API
  function setVisible(m, on) {
    visible = on;
    for (const l of LAYERS) if (m.getLayer(l.id)) m.setLayoutProperty(l.id, "visibility", on ? "visible" : "none");
    for (const id of ["apt-rabbit", "apt-rabbit-glow"]) if (m.getLayer(id)) m.setLayoutProperty(id, "visibility", on ? "visible" : "none");
    for (const id of BASEMAP_AEROWAY) if (m.getLayer(id)) m.setLayoutProperty(id, "visibility", on ? "none" : "visible");
    scheduleUpdate();
  }

  function install(m, { visible: on = true } = {}) {
    map = m;
    visible = on;
    m.addSource(SRC, { type: "vector", url: "https://tiles.openfreemap.org/planet",
      attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a>' });
    for (const id of [RWY, LIGHTS, RABBIT]) m.addSource(id, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    if (!m.hasImage("apt-pin")) m.addImage("apt-pin", pinImage(), { pixelRatio: 2 });
    for (const l of LAYERS) m.addLayer({ source: SRC, ...l });
    setVisible(m, on);
    m.on("moveend", scheduleUpdate);
    requestAnimationFrame(frame);
  }

  window.SkyAirports = { install, setVisible };
})();
