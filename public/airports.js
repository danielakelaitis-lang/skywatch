/* Airport detail layer: runways with edge/approach lights, runway numbers,
 * taxiways with yellow designators, aprons and airport pins.
 * Geometry comes from OpenStreetMap via OpenFreeMap vector tiles (free, no key). */
(() => {
  "use strict";
  const SRC = "ofm";
  const ENDS = "apt-ends";
  const BASEMAP_AEROWAY = ["aeroway-runway", "aeroway-taxiway"];
  let visible = true;
  let timer = null;

  // pixel width of `m` metres at mid-latitudes, as an exponential zoom ramp (exact 2× per zoom)
  const metres = (m, min = 0.6) => ["interpolate", ["exponential", 2], ["zoom"],
    10, Math.max(min, (m * 1024) / 62617), 20, (m * 1048576) / 62617];
  const halfOffset = (m, sign) => ["interpolate", ["exponential", 2], ["zoom"],
    10, sign * ((m * 512) / 62617 + 0.6), 20, sign * ((m * 524288) / 62617 + 1)];
  const cls = (c) => ["==", ["get", "class"], c];
  const lineOf = (c) => ["all", cls(c), ["==", ["geometry-type"], "LineString"]];
  const polyOf = (c) => ["all", cls(c), ["==", ["geometry-type"], "Polygon"]];
  const aptName = ["coalesce", ["get", "name_en"], ["get", "name:latin"], ["get", "name"]];

  const LAYERS = [
    { id: "apt-apron", type: "fill", "source-layer": "aeroway", minzoom: 11, filter: polyOf("apron"),
      paint: { "fill-color": "#17191e", "fill-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0, 13, 1] } },

    { id: "apt-twy", type: "line", "source-layer": "aeroway", minzoom: 11.5, filter: lineOf("taxiway"),
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#2b2e35", "line-width": metres(23, 0.5) } },
    { id: "apt-twy-center", type: "line", "source-layer": "aeroway", minzoom: 13, filter: lineOf("taxiway"),
      layout: { "line-join": "round" },
      paint: { "line-color": "#e3ae2f", "line-opacity": 0.75, "line-width": ["interpolate", ["linear"], ["zoom"], 13, 0.4, 16, 1, 19, 1.8] } },

    { id: "apt-rwy-poly", type: "fill", "source-layer": "aeroway", minzoom: 10, filter: polyOf("runway"),
      paint: { "fill-color": "#3b3e46" } },
    { id: "apt-rwy", type: "line", "source-layer": "aeroway", minzoom: 9, filter: lineOf("runway"),
      layout: { "line-cap": "butt", "line-join": "round" },
      paint: { "line-color": "#3b3e46", "line-width": metres(45, 1.1) } },
    { id: "apt-rwy-center", type: "line", "source-layer": "aeroway", minzoom: 13.5, filter: lineOf("runway"),
      paint: { "line-color": "#ffffff", "line-opacity": 0.65, "line-dasharray": [6, 6],
        "line-width": ["interpolate", ["linear"], ["zoom"], 13.5, 0.6, 17, 1.6] } },
    ...[-1, 1].map((s) => ({
      id: `apt-rwy-edge-${s < 0 ? "l" : "r"}`, type: "line", "source-layer": "aeroway", minzoom: 12, filter: lineOf("runway"),
      layout: { "line-cap": "round" },
      paint: { "line-color": "#fff4d8", "line-opacity": 0.9, "line-blur": 0.6, "line-dasharray": [0, 2.6],
        "line-offset": halfOffset(45, s), "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.1, 15, 2.2, 18, 3.6] },
    })),

    // generated: approach light rows, red threshold bars, runway numbers
    { id: "apt-approach-glow", type: "line", source: ENDS, minzoom: 11.5, filter: ["==", ["get", "kind"], "approach"],
      paint: { "line-color": "#fff0c8", "line-opacity": 0.13, "line-blur": 4, "line-width": ["interpolate", ["linear"], ["zoom"], 12, 5, 16, 16] } },
    { id: "apt-approach", type: "line", source: ENDS, minzoom: 11.5, filter: ["==", ["get", "kind"], "approach"],
      layout: { "line-cap": "round" },
      paint: { "line-color": "#fff6e2", "line-blur": 0.5, "line-dasharray": [0, 2.2],
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.6, 16, 3.4] } },
    { id: "apt-thresh", type: "line", source: ENDS, minzoom: 11.5, filter: ["==", ["get", "kind"], "threshold"],
      layout: { "line-cap": "round" },
      paint: { "line-color": "#ff3b3b", "line-blur": 0.8, "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2, 16, 5] } },
    { id: "apt-rwy-num", type: "symbol", source: ENDS, minzoom: 12.5, filter: ["==", ["get", "kind"], "label"],
      layout: { "text-field": ["get", "text"], "text-font": ["Open Sans Bold"], "text-rotate": ["get", "rot"],
        "text-rotation-alignment": "map", "text-allow-overlap": true, "text-ignore-placement": true,
        "text-size": ["interpolate", ["linear"], ["zoom"], 12.5, 10, 14, 14, 17, 24] },
      paint: { "text-color": "#ffffff", "text-halo-color": "rgba(10,12,16,0.85)", "text-halo-width": 1.2 } },

    { id: "apt-twy-label", type: "symbol", "source-layer": "aeroway", minzoom: 13.3, filter: ["all", lineOf("taxiway"), ["has", "ref"]],
      layout: { "symbol-placement": "line", "symbol-spacing": 280, "text-field": ["get", "ref"], "text-font": ["Open Sans Bold"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 14, 10, 17, 13], "text-keep-upright": true },
      paint: { "text-color": "#f2bb3c", "text-halo-color": "#0b0d12", "text-halo-width": 1.6 } },

    // airport pins
    { id: "apt-pin-intl", type: "symbol", "source-layer": "aerodrome_label", minzoom: 6, maxzoom: 9.5,
      filter: ["all", ["==", ["get", "class"], "international"], ["has", "iata"]],
      layout: { "icon-image": "apt-pin", "icon-size": 0.75, "icon-allow-overlap": true, "text-field": ["get", "iata"], "text-font": ["Open Sans Bold"],
        "text-size": 10.5, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true },
      paint: { "text-color": "#b9c3d3", "text-halo-color": "#0b0d12", "text-halo-width": 1.4, "icon-opacity": 0.9 } },
    { id: "apt-pin", type: "symbol", "source-layer": "aerodrome_label", minzoom: 9.5,
      filter: ["any", ["match", ["get", "class"], ["international", "public", "regional", "military"], true, false], ["has", "iata"]],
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

  // ---------------------------------------------------------------- runway end geometry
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
  const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

  function coordsOf(geom) {
    const t = geom.type, c = geom.coordinates;
    if (t === "LineString") return c;
    if (t === "MultiLineString" || t === "Polygon") return c.flat();
    if (t === "MultiPolygon") return c.flat(2);
    return [];
  }

  function computeEnds(map) {
    const feats = map.querySourceFeatures(SRC, { sourceLayer: "aeroway", filter: ["==", ["get", "class"], "runway"] });
    // cluster segments by ref + proximity (tiles split lines; the same ref exists at many airports)
    const clusters = [];
    for (const f of feats) {
      const ref = (f.properties.ref || "").trim();
      if (!ref) continue;
      const pts = coordsOf(f.geometry);
      if (!pts.length) continue;
      let c = clusters.find((k) => k.ref === ref && dist(k.pts[0], pts[0]) < 6000);
      if (!c) { c = { ref, pts: [] }; clusters.push(c); }
      c.pts.push(...pts);
    }
    const out = [];
    for (const c of clusters) {
      // farthest pair = runway ends
      let A = null, B = null, best = 0;
      const P = c.pts.length > 400 ? c.pts.filter((_, i) => i % Math.ceil(c.pts.length / 400) === 0) : c.pts;
      for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
        const d = dist(P[i], P[j]);
        if (d > best) { best = d; A = P[i]; B = P[j]; }
      }
      if (!A || best < 300) continue;
      const parts = c.ref.split("/").map((s) => s.trim()).filter(Boolean);
      const num = (s) => parseInt(s, 10);
      if (!parts.length || Number.isNaN(num(parts[0]))) continue;
      if (parts.length === 1) {
        const n = ((num(parts[0]) + 17) % 36) + 1;
        const sfx = { L: "R", R: "L", C: "C" }[parts[0].slice(-1)] || "";
        parts.push(String(n).padStart(2, "0") + sfx);
      }
      const hAB = bearing(A, B), hBA = (hAB + 180) % 360;
      // designator N = heading ≈ N×10° (magnetic; close enough to pick the end)
      const aIsFirst = angDiff(hAB, num(parts[0]) * 10) <= angDiff(hBA, num(parts[0]) * 10);
      const ends = aIsFirst ? [[A, hAB, parts[0]], [B, hBA, parts[1]]] : [[A, hAB, parts[1]], [B, hBA, parts[0]]];
      const inset = Math.min(260, best * 0.07);
      for (const [T, h, text] of ends) {
        out.push({ type: "Feature", properties: { kind: "label", text, rot: h }, geometry: { type: "Point", coordinates: move(T, h, inset) } });
        out.push({ type: "Feature", properties: { kind: "threshold" }, geometry: { type: "LineString", coordinates: [move(T, h + 90, 30), move(T, h - 90, 30)] } });
        out.push({ type: "Feature", properties: { kind: "approach" }, geometry: { type: "LineString", coordinates: [move(T, h + 180, 70), move(T, h + 180, 900)] } });
      }
    }
    return out;
  }

  function update(map) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const src = map.getSource(ENDS);
      if (!src) return;
      if (!visible || map.getZoom() < 11) return src.setData({ type: "FeatureCollection", features: [] });
      try { src.setData({ type: "FeatureCollection", features: computeEnds(map) }); } catch (e) { console.warn(e); }
    }, 250);
  }

  function setVisible(map, on) {
    visible = on;
    for (const l of LAYERS) if (map.getLayer(l.id)) map.setLayoutProperty(l.id, "visibility", on ? "visible" : "none");
    for (const id of BASEMAP_AEROWAY) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "none" : "visible");
    update(map);
  }

  function install(map, { visible: on = true } = {}) {
    visible = on;
    map.addSource(SRC, { type: "vector", url: "https://tiles.openfreemap.org/planet",
      attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a>' });
    map.addSource(ENDS, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    if (!map.hasImage("apt-pin")) map.addImage("apt-pin", pinImage(), { pixelRatio: 2 });
    for (const l of LAYERS) map.addLayer({ source: SRC, ...l });
    setVisible(map, on);
    map.on("moveend", () => update(map));
    map.on("sourcedata", (e) => { if (e.sourceId === SRC && e.isSourceLoaded) update(map); });
  }

  window.SkyAirports = { install, setVisible };
})();
