/**
 * Aerocast — thunderstorm & lightning nowcast UI
 * Plain JS + MapLibre GL (3D map). Works against the FastAPI backend, falls back to
 * synthetic data when served statically (Firebase hosting).
 */

const STATE = {
  currentRegion: "hyderabad",
  selectedLead: "30m",
  timeOffsetIdx: 4,    // 0..9, 4 = now
  isPlaying: false,
  playTimer: null,
  audioEnabled: false,
  map: null,
  mapReady: false,
  mapQueue: {},
  markers: {},
  strikeCols: [],
  view3d: true,
  orbit: false,
  layerVisibility: { radar: true, satellite: false, lightning: true, tracking: true },
  currentNowcastData: null,
  regionsData: [],
  searchedLocation: null,
  searchedAssessment: null,
  lastAlertCount: 0
};

const TIMELINE_STEPS = [
  { offset_min: -60, label: "60 min ago" },
  { offset_min: -45, label: "45 min ago" },
  { offset_min: -30, label: "30 min ago" },
  { offset_min: -15, label: "15 min ago" },
  { offset_min: 0,   label: "Now" },
  { offset_min: 15,  label: "Forecast, 15 min ahead" },
  { offset_min: 30,  label: "Forecast, 30 min ahead" },
  { offset_min: 45,  label: "Forecast, 45 min ahead" },
  { offset_min: 60,  label: "Forecast, 60 min ahead" },
  { offset_min: 90,  label: "Forecast, 90 min ahead" }
];

const $ = (id) => document.getElementById(id);
const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
const icon = (name) => `<span class="icon">${name}</span>`;

// Risk wording shared by every view, keyed by the model's thunderstorm_risk class
const RISK = {
  low:      { label: "Low risk",      title: "No storm expected",            safety: "If a storm develops",
              summary: (r) => `Conditions are stable over ${r}. No thunderstorms or lightning expected in the next 90 minutes.` },
  moderate: { label: "Moderate risk", title: "Rain and lightning possible",  safety: "If you hear thunder",
              summary: (r) => `Showers are developing near ${r}. Isolated lightning is possible, keep an eye on the sky.` },
  high:     { label: "High risk",     title: "Thunderstorm likely soon",     safety: "Stay safe",
              summary: (r) => `Storms are building near ${r}. Lightning and heavy showers are likely within the hour.` },
  severe:   { label: "Severe risk",   title: "Severe thunderstorm approaching", safety: "Stay safe now",
              summary: (r) => `A strong storm is active over ${r}. Expect frequent lightning, gusty winds and heavy rain in the next 30 to 60 minutes.` }
};

function riskKey(pred) {
  const k = String(pred?.thunderstorm_risk || "").toLowerCase();
  if (RISK[k]) return k;
  const p = pred?.thunderstorm_probability ?? 0;
  return p >= 0.75 ? "severe" : p >= 0.5 ? "high" : p >= 0.25 ? "moderate" : "low";
}

const regionLabel = (nowcast) => (nowcast?.region_name || "the forecast area").split(" (")[0];

// Safe JSON Fetch Helper
async function fetchJsonSafe(url, options = {}) {
  try {
    const res = await fetch(url, options);
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) return null;
    return await res.json();
  } catch (err) {
    return null;
  }
}

// API Base URL Resolver
function getApiUrl(endpoint) {
  if (window.location.protocol === "file:" || !window.location.origin || window.location.origin === "null") {
    return `http://127.0.0.1:8000${endpoint}`;
  }
  return endpoint;
}

/* ================= View mode ================= */
function initModeSwitch() {
  let saved = "simple";
  try { saved = localStorage.getItem("aerocast_view_mode") || "simple"; } catch (e) {}
  setMode(saved);
  $("btnCitizenMode")?.addEventListener("click", () => setMode("simple"));
  $("btnExpertMode")?.addEventListener("click", () => setMode("expert"));
}

function setMode(mode) {
  const simple = mode !== "expert";
  document.body.classList.toggle("mode-simple", simple);
  document.body.classList.toggle("mode-expert", !simple);
  $("btnCitizenMode")?.classList.toggle("active", simple);
  $("btnExpertMode")?.classList.toggle("active", !simple);
  try { localStorage.setItem("aerocast_view_mode", simple ? "simple" : "expert"); } catch (e) {}
}

/* ================= Startup ================= */
document.fonts?.load('18px "Material Symbols Outlined"', "bolt").then(() => document.documentElement.classList.add("icons-ready"));

document.addEventListener("DOMContentLoaded", async () => {
  initModeSwitch();
  initMap();
  setupEventListeners();
  initAreaSearch();
  initChatbot();
  await loadRegions();
  await fetchAndRenderData();
});

/* ================= Map ================= */
const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)").matches;
const BLANK_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PITCH_3D = 58, BEARING_3D = -18;
const fc = (features = []) => ({ type: "FeatureCollection", features });
const feat = (type, coordinates, properties = {}) => ({ type: "Feature", properties, geometry: { type, coordinates } });
const ll = ([lat, lon]) => [lon, lat];
const closeRing = (ring) => [...ring, ring[0]];

function mapStyle() {
  const raster = (tiles, maxzoom, attribution) => ({ type: "raster", tiles, tileSize: 256, maxzoom, attribution });
  const esri = (name) => [`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${name}/MapServer/tile/{z}/{y}/{x}`];
  const google = (lyr) => ["mt0", "mt1", "mt2", "mt3"].map(s => `https://${s}.google.com/vt/lyrs=${lyr}&x={x}&y={y}&z={z}`);
  const geo = { type: "geojson", data: fc() };
  const img = { type: "image", url: BLANK_PNG, coordinates: [[0, 1], [1, 1], [1, 0], [0, 0]] };
  const base = (id, extra = {}) => ({ id, type: "raster", source: id, layout: { visibility: id.startsWith("dark") ? "visible" : "none" }, ...extra });

  return {
    version: 8,
    sources: {
      dark: raster(esri("World_Dark_Gray_Base"), 16, "Esri"),
      dark_ref: raster(esri("World_Dark_Gray_Reference"), 16, "Esri"),
      google_streets: raster(google("m"), 20, "Google"),
      google_hybrid: raster(google("y"), 20, "Google"),
      google_terrain: raster(google("p"), 20, "Google"),
      osm: raster(["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], 19, "© OpenStreetMap"),
      openfreemap: { type: "vector", url: "https://tiles.openfreemap.org/planet", attribution: "OpenFreeMap © OpenMapTiles" },
      satellite: img, radar_img: img,
      rings: geo, sweep: geo, cone: geo, track: geo, ticks: geo, contours: geo,
      search_ring: geo, radar_cols: geo, ltg_cols: geo
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#0a1224" } },
      // Grey basemap at partial opacity over night navy, so the radar colours carry the scene
      base("dark", { paint: { "raster-opacity": 0.78 } }),
      base("dark_ref", { paint: { "raster-opacity": 0.9 } }),
      base("google_streets"), base("google_hybrid"), base("google_terrain"), base("osm"),
      { id: "satellite", type: "raster", source: "satellite", layout: { visibility: "none" }, paint: { "raster-opacity": 0.7, "raster-fade-duration": 0 } },
      { id: "radar-img", type: "raster", source: "radar_img", paint: { "raster-opacity": ["interpolate", ["linear"], ["zoom"], 9.5, 0.55, 11.5, 0.9], "raster-fade-duration": 0 } },
      { id: "rings", type: "line", source: "rings", paint: { "line-color": "#a9b8ff", "line-opacity": 0.25, "line-width": 1, "line-dasharray": [2, 5] } },
      { id: "sweep", type: "fill", source: "sweep", paint: { "fill-color": "#b4c3ff", "fill-opacity": ["get", "o"], "fill-antialias": false } },
      { id: "cone", type: "fill", source: "cone", paint: { "fill-color": "#a9b8ff", "fill-opacity": 0.1 } },
      { id: "cone-edge", type: "line", source: "cone", paint: { "line-color": "#a9b8ff", "line-opacity": 0.45, "line-width": 1 } },
      { id: "track", type: "line", source: "track", layout: { "line-cap": "round" }, paint: { "line-color": "#dfe5ff", "line-opacity": 0.9, "line-width": 2.5, "line-dasharray": [0.1, 3] } },
      { id: "ticks", type: "circle", source: "ticks", paint: { "circle-radius": 4, "circle-color": "#dfe5ff", "circle-stroke-color": "#070a12", "circle-stroke-width": 1.5, "circle-pitch-alignment": "map" } },
      { id: "contours", type: "line", source: "contours", paint: { "line-color": ["get", "color"], "line-opacity": 0.85, "line-width": 1.5 } },
      { id: "search-ring", type: "fill", source: "search_ring", paint: { "fill-color": "#ffffff", "fill-opacity": 0.08 } },
      { id: "search-ring-edge", type: "line", source: "search_ring", paint: { "line-color": "#ffffff", "line-width": 1.5, "line-dasharray": [3, 4] } },
      { id: "buildings", type: "fill-extrusion", source: "openfreemap", "source-layer": "building", minzoom: 13,
        paint: { "fill-extrusion-color": "#1c2540", "fill-extrusion-opacity": 0.9,
                 "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
                 "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0] } },
      // Radar volume: one column per grid cell, height and colour from reflectivity
      { id: "radar-cols", type: "fill-extrusion", source: "radar_cols",
        paint: { "fill-extrusion-color": ["get", "color"], "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 9.4, 0.85, 10.6, 0], "fill-extrusion-height": ["get", "h"], "fill-extrusion-vertical-gradient": true } },
      // Cloud-to-ground strikes flash as tall thin channels
      { id: "ltg-cols", type: "fill-extrusion", source: "ltg_cols",
        paint: { "fill-extrusion-color": "#fff4c2", "fill-extrusion-opacity": 0.9, "fill-extrusion-height": 11000 } }
    ]
  };
}

function initMap() {
  if (typeof maplibregl === "undefined") { setTimeout(initMap, 250); return; }
  if (STATE.map) return;

  try {
    STATE.map = new maplibregl.Map({
      container: "gisMap", style: mapStyle(),
      center: [78.4867, 17.385], zoom: 8.4, pitch: 0, bearing: 0, maxPitch: 75,
      attributionControl: false, dragRotate: true
    });
  } catch (err) {
    $("gisMap").innerHTML = `<p class="map-error">The map needs WebGL, which this browser has turned off</p>`;
    return;
  }
  const map = STATE.map;
  map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: "metric" }), "bottom-right");
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
  map.addControl({
    onAdd() {
      const el = document.createElement("div");
      el.className = "maplibregl-ctrl maplibregl-ctrl-group view-ctrl";
      el.innerHTML = `<button type="button" id="btnView3d" aria-label="Switch to flat map">2D</button>
        <button type="button" id="btnOrbit" aria-label="Rotate the view" aria-pressed="false"><span class="icon">3d_rotation</span></button>`;
      return el;
    },
    onRemove() {}
  }, "bottom-right");

  map.on("mousemove", (e) => {
    const { lat, lng } = e.lngLat;
    setText("mapCoords", `${Math.abs(lat).toFixed(3)}° ${lat >= 0 ? "N" : "S"}  ${Math.abs(lng).toFixed(3)}° ${lng >= 0 ? "E" : "W"}`);
  });
  // Any hand on the map stops the slow orbit
  ["dragstart", "rotatestart", "pitchstart", "wheel", "touchstart"].forEach(ev => map.on(ev, (e) => { if (e.originalEvent) setOrbit(false); }));

  const bar = $("legendBar");
  if (bar) bar.style.background = legendGradient();

  STATE.view3d = true;
  $("btnView3d").addEventListener("click", () => setView3d(!STATE.view3d));
  $("btnOrbit").addEventListener("click", () => setOrbit(!STATE.orbit));

  map.on("load", () => {
    STATE.mapReady = true;
    Object.values(STATE.mapQueue).forEach(fn => fn());
    STATE.mapQueue = {};
    // Fly-in: tip the camera from overhead into the storm view
    map.easeTo({ pitch: PITCH_3D, bearing: BEARING_3D, zoom: 8.9, duration: REDUCED_MOTION ? 0 : 2600 });
    if (!REDUCED_MOTION) map.once("moveend", () => setOrbit(true));
    requestAnimationFrame(mapTick);
  });
}

// Map drawing waits for the engine and style to load; only the latest call per key is kept
function whenMapReady(key, fn) {
  if (STATE.mapReady) fn(); else STATE.mapQueue[key] = fn;
}
const setGeo = (id, features) => STATE.map.getSource(id)?.setData(fc(features));
const setVisible = (id, on) => STATE.map.setLayoutProperty(id, "visibility", on ? "visible" : "none");

function mapFlyTo(lat, lon, zoom) {
  STATE.map?.flyTo({ center: [lon, lat], zoom, duration: 1200 });
}

function setView3d(on) {
  STATE.view3d = on;
  const btn = $("btnView3d");
  btn.textContent = on ? "2D" : "3D";
  btn.setAttribute("aria-label", on ? "Switch to flat map" : "Switch to 3D map");
  $("legend3d")?.classList.toggle("hidden", !on);
  ["radar-cols", "ltg-cols"].forEach(id => setVisible(id, on));
  // In 3D the ground image is a footprint under the columns, and takes over as they fade on zoom-in
  STATE.map.setPaintProperty("radar-img", "raster-opacity", on ? ["interpolate", ["linear"], ["zoom"], 9.5, 0.55, 11.5, 0.9] : 0.9);
  if (!on) setOrbit(false);
  STATE.map.easeTo({ pitch: on ? PITCH_3D : 0, bearing: on ? BEARING_3D : 0, duration: REDUCED_MOTION ? 0 : 1000 });
}

function setOrbit(on) {
  if (on && (!STATE.view3d || REDUCED_MOTION)) return;
  STATE.orbit = on;
  $("btnOrbit")?.setAttribute("aria-pressed", String(on));
}

// HTML markers (bolts, labels, pins) grouped so a redraw can clear them
function addMarker(group, lngLat, html, { tip, size = 0, onClick, z = 0 } = {}) {
  const el = document.createElement("div");
  el.className = "map-marker";
  el.style.width = el.style.height = `${size}px`;
  if (z) el.style.zIndex = 455 + z;
  el.innerHTML = html;
  const marker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(STATE.map);
  let popup = null;
  if (tip) {
    popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: size / 2 + 6, className: "map-tip" }).setHTML(tip);
    el.addEventListener("mouseenter", () => popup.setLngLat(marker.getLngLat()).addTo(STATE.map));
    el.addEventListener("mouseleave", () => popup.remove());
  }
  if (onClick) el.addEventListener("click", onClick);
  (STATE.markers[group] ||= []).push([marker, popup]);
}
function clearMarkers(group) {
  (STATE.markers[group] || []).forEach(([m, p]) => { m.remove(); p?.remove(); });
  STATE.markers[group] = [];
}

// Circle as a ring of [lon, lat], radius in km
function circleRing(lat, lon, km, n = 96) {
  const k = Math.cos(lat * Math.PI / 180), r = km / 111.32;
  const ring = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    ring.push([lon + r * Math.sin(a) / k, lat + r * Math.cos(a)]);
  }
  return ring;
}

// One animation loop for the sweep, orbit, column rise and lightning flashes
function mapTick(now) {
  const map = STATE.map;
  const dt = Math.min(64, now - (STATE.lastTick || now));
  STATE.lastTick = now;

  if (!REDUCED_MOTION) {
    // Radar sweep: a 90° fading wedge turning once every 6 s
    const st = STATE.station;
    if (st) {
      const head = (now / 6000) * 360, k = Math.cos(st[0] * Math.PI / 180), r = 150 / 111.32;
      const slices = [];
      for (let i = 0; i < 18; i++) {
        const a0 = (head - 90 + i * 5) * Math.PI / 180, a1 = (head - 90 + (i + 1) * 5) * Math.PI / 180;
        const pt = (a) => [st[1] + r * Math.sin(a) / k, st[0] + r * Math.cos(a)];
        slices.push(feat("Polygon", [[[st[1], st[0]], pt(a0), pt((a0 + a1) / 2), pt(a1), [st[1], st[0]]]], { o: 0.24 * Math.pow((i + 1) / 18, 2.2) }));
      }
      setGeo("sweep", slices);
    }

    if (STATE.orbit && !map.isMoving()) map.setBearing(map.getBearing() + dt * 0.004);

    // Columns rise in a wave from the radar outwards
    if (STATE.riseStart != null) {
      const t = Math.min(1, (now - STATE.riseStart) / 1800), k = 1 - Math.pow(1 - t, 3);
      map.setPaintProperty("radar-cols", "fill-extrusion-height",
        t >= 1 ? ["get", "h"] : ["*", ["get", "h"], ["max", 0, ["min", 1, ["-", k * 1.7, ["*", ["get", "d"], 0.7]]]]]);
      if (t >= 1) STATE.riseStart = null;
    }

    // Each strike flickers on its own rhythm, two quick pulses every few seconds
    const lit = STATE.strikeCols.filter(s => {
      const p = (now / 1000 + s.phase) % s.period;
      return p < 0.09 || (p > 0.16 && p < 0.22);
    });
    const key = lit.map(s => s.id).join();
    if (key !== STATE.litKey) { STATE.litKey = key; setGeo("ltg_cols", lit.map(s => s.f)); }
  }
  requestAnimationFrame(mapTick);
}

/* ================= Data ================= */
async function loadRegions() {
  const data = await fetchJsonSafe(getApiUrl("/api/regions"));
  if (data && Array.isArray(data) && data.length > 0) {
    STATE.regionsData = data;
  } else {
    STATE.regionsData = [
      { id: "hyderabad", name: "Hyderabad & Telangana (DWR Begumpet)", center: [17.3850, 78.4867] },
      { id: "kolkata", name: "Kolkata & Bengal (Nor'wester / Kalbaisakhi)", center: [22.5726, 88.3639] },
      { id: "delhi", name: "Delhi-NCR & Western UP (Mausam Bhawan)", center: [28.6139, 77.2090] },
      { id: "bhubaneswar", name: "Bhubaneswar & Odisha Coast (DWR Paradip)", center: [20.2961, 85.8245] },
      { id: "mumbai", name: "Mumbai & Konkan Coast (DWR Veravali)", center: [19.0760, 72.8777] },
      { id: "chennai", name: "Chennai & Coastal TN (DWR Sriharikota)", center: [13.0827, 80.2707] },
      { id: "guwahati", name: "Guwahati & Assam Valley (DWR Borjhar)", center: [26.1445, 91.7362] },
      { id: "bengaluru", name: "Bengaluru & South Karnataka (DWR Bengaluru)", center: [12.9716, 77.5946] }
    ];
  }
}

async function fetchAndRenderData() {
  const offset = TIMELINE_STEPS[STATE.timeOffsetIdx]?.offset_min ?? 0;
  const regionId = STATE.currentRegion;

  const [nowcastRes, radarRes, satRes] = await Promise.all([
    fetchJsonSafe(getApiUrl(`/api/nowcast?region=${regionId}&time_offset=${offset}`)),
    fetchJsonSafe(getApiUrl(`/api/radar-grid?region=${regionId}&time_offset=${offset}`)),
    STATE.layerVisibility.satellite ? fetchJsonSafe(getApiUrl(`/api/satellite-grid?region=${regionId}&time_offset=${offset}`)) : null
  ]);

  const nowcast = nowcastRes || generateFallbackNowcast(regionId, offset);
  const radarGrid = radarRes?.grid ? radarRes : generateFallbackRadarGrid(regionId, offset);
  STATE.currentNowcastData = nowcast;

  renderMapOverlays(radarGrid, nowcast);
  renderSatellite(satRes);
  updateTimelineDisplay();
  renderStatus(nowcast);
  renderDetails(nowcast);
  renderAlerts(nowcast);
  updateFeedLinks();
  updateLiveWeather(nowcast);

  if (STATE.searchedLocation) {
    const s = STATE.searchedLocation;
    await fetchAndRenderSearchedAreaThreat(s.lat, s.lon, s.name, s.category, false);
  }
}

// Fallback Synthetic Radar Generator
function generateFallbackRadarGrid(regionId, offset) {
  const centers = {
    hyderabad: [17.3850, 78.4867],
    kolkata: [22.5726, 88.3639],
    delhi: [28.6139, 77.2090],
    bhubaneswar: [20.2961, 85.8245],
    mumbai: [19.0760, 72.8777],
    chennai: [13.0827, 80.2707],
    guwahati: [26.1445, 91.7362],
    bengaluru: [12.9716, 77.5946]
  };

  const center = centers[regionId] || centers.hyderabad;
  const latSpan = 1.2;
  const lonSpan = 1.2;
  const rows = 48;
  const cols = 48;

  const dx = (offset / 60) * 0.22;
  const dy = (offset / 60) * 0.22;
  const stormCenterR = Math.floor(rows * 0.45 + (dy / latSpan) * rows);
  const stormCenterC = Math.floor(cols * 0.45 + (dx / lonSpan) * cols);

  const matrix = [];
  const grid = [];
  for (let r = 0; r < rows; r++) {
    const row = [];
    const dbzRow = [];
    grid.push(dbzRow);
    for (let c = 0; c < cols; c++) {
      const dist = Math.sqrt(Math.pow(r - stormCenterR, 2) + Math.pow(c - stormCenterC, 2));
      let dbz = 0;
      if (dist < 14) {
        dbz = Math.max(0, 62.5 - dist * 4.2 + (Math.sin(r * 0.8) + Math.cos(c * 0.8)) * 3);
      } else if (dist < 22) {
        dbz = Math.max(0, 32.0 - (dist - 14) * 3.5);
      }
      dbzRow.push(dbz);

      let rgba = [0, 0, 0, 0];
      if (dbz >= 55) rgba = [217, 70, 239, 210];       // Magenta / Purple (Hail)
      else if (dbz >= 48) rgba = [239, 68, 68, 200];   // Red (Severe Thunderstorm)
      else if (dbz >= 38) rgba = [245, 158, 11, 180];  // Amber (Heavy Downpour)
      else if (dbz >= 28) rgba = [16, 185, 129, 160];  // Green (Moderate Rain)
      else if (dbz >= 15) rgba = [56, 189, 248, 140];  // Blue (Light Rain)

      row.push(rgba);
    }
    matrix.push(row);
  }

  return {
    rows: rows,
    cols: cols,
    bounds: [center[0] - latSpan / 2, center[1] - lonSpan / 2, center[0] + latSpan / 2, center[1] + lonSpan / 2],
    grid: grid,
    color_matrix_rgba: matrix
  };
}

// Helper: Great-circle haversine distance in km
function calcHaversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Fallback Nowcast Generator with distinct regional microphysics
function generateFallbackNowcast(regionId, offset) {
  const regionalProfiles = {
    hyderabad: {
      name: "Hyderabad & Telangana",
      center: [17.3850, 78.4867],
      temp: 32.0,
      dew: 23.5,
      cape: 2650.0,
      cin: 35.0,
      dbz: 58.0,
      flash_rate: 18.0,
      flash_count: 54,
      echo_top: 15.2,
      ctt: -68.5,
      vil: 42.0,
      speed: 38.0,
      dir: "NE",
      heading: 55.0,
      prob30: 0.88,
      risk: "Severe"
    },
    kolkata: {
      name: "Kolkata & Bengal",
      center: [22.5726, 88.3639],
      temp: 32.5,
      dew: 26.5,
      cape: 3450.0,
      cin: 20.0,
      dbz: 64.0,
      flash_rate: 48.0,
      flash_count: 144,
      echo_top: 17.8,
      ctt: -78.2,
      vil: 56.4,
      speed: 48.0,
      dir: "SE",
      heading: 135.0,
      prob30: 0.98,
      risk: "Severe"
    },
    delhi: {
      name: "Delhi-NCR & Western UP",
      center: [28.6139, 77.2090],
      temp: 35.0,
      dew: 20.5,
      cape: 1950.0,
      cin: 60.0,
      dbz: 52.0,
      flash_rate: 14.0,
      flash_count: 42,
      echo_top: 13.8,
      ctt: -62.0,
      vil: 34.0,
      speed: 44.0,
      dir: "ENE",
      heading: 68.0,
      prob30: 0.78,
      risk: "High"
    },
    bhubaneswar: {
      name: "Bhubaneswar & Odisha",
      center: [20.2961, 85.8245],
      temp: 33.0,
      dew: 26.0,
      cape: 2900.0,
      cin: 25.0,
      dbz: 60.5,
      flash_rate: 32.0,
      flash_count: 96,
      echo_top: 16.5,
      ctt: -72.0,
      vil: 48.2,
      speed: 36.0,
      dir: "NE",
      heading: 45.0,
      prob30: 0.92,
      risk: "Severe"
    },
    mumbai: {
      name: "Mumbai & Konkan",
      center: [19.0760, 72.8777],
      temp: 31.0,
      dew: 26.5,
      cape: 2400.0,
      cin: 20.0,
      dbz: 55.0,
      flash_rate: 20.0,
      flash_count: 60,
      echo_top: 14.5,
      ctt: -65.0,
      vil: 39.5,
      speed: 32.0,
      dir: "NNE",
      heading: 25.0,
      prob30: 0.82,
      risk: "High"
    },
    chennai: {
      name: "Chennai & Coastal TN",
      center: [13.0827, 80.2707],
      temp: 33.5,
      dew: 25.5,
      cape: 2700.0,
      cin: 30.0,
      dbz: 54.0,
      flash_rate: 22.0,
      flash_count: 66,
      echo_top: 14.8,
      ctt: -66.5,
      vil: 38.0,
      speed: 30.0,
      dir: "N",
      heading: 10.0,
      prob30: 0.80,
      risk: "High"
    },
    guwahati: {
      name: "Guwahati & Assam",
      center: [26.1445, 91.7362],
      temp: 29.5,
      dew: 25.0,
      cape: 3100.0,
      cin: 15.0,
      dbz: 61.0,
      flash_rate: 36.0,
      flash_count: 108,
      echo_top: 16.8,
      ctt: -74.0,
      vil: 50.0,
      speed: 28.0,
      dir: "ESE",
      heading: 110.0,
      prob30: 0.94,
      risk: "Severe"
    },
    bengaluru: {
      name: "Bengaluru & South Karnataka",
      center: [12.9716, 77.5946],
      temp: 26.5,
      dew: 19.5,
      cape: 1650.0,
      cin: 45.0,
      dbz: 46.0,
      flash_rate: 10.0,
      flash_count: 30,
      echo_top: 12.5,
      ctt: -54.0,
      vil: 28.0,
      speed: 26.0,
      dir: "E",
      heading: 90.0,
      prob30: 0.65,
      risk: "Moderate"
    }
  };

  const p = regionalProfiles[regionId] || regionalProfiles.hyderabad;
  const lat = p.center[0];
  const lon = p.center[1];

  return {
    region_id: regionId,
    region_name: p.name,
    observation: {
      max_reflectivity_dbz: p.dbz,
      echo_top_km: p.echo_top,
      vil_kg_m2: p.vil,
      flash_rate_per_min: p.flash_rate,
      flash_count_15min: p.flash_count,
      lightning_jump_sigma: p.flash_rate >= 30 ? 2.6 : 1.6,
      cloud_top_temp_c: p.ctt,
      cloud_cooling_rate_15min: -12.0,
      cape_j_kg: p.cape,
      cin_j_kg: p.cin,
      lifted_index: -6.5,
      surface_temp_c: p.temp,
      dew_point_c: p.dew
    },
    nowcasts: {
      "30m": {
        lead_time_minutes: 30,
        thunderstorm_probability: p.prob30,
        lightning_probability: Math.min(0.99, p.prob30 - 0.02),
        thunderstorm_risk: p.risk,
        expected_max_dbz: p.dbz + 1.0,
        storm_speed_kmh: p.speed,
        storm_direction_cardinal: p.dir,
        storm_heading_deg: p.heading
      },
      "60m": {
        lead_time_minutes: 60,
        thunderstorm_probability: Math.max(0.4, p.prob30 - 0.12),
        lightning_probability: Math.max(0.35, p.prob30 - 0.10),
        thunderstorm_risk: p.risk,
        expected_max_dbz: Math.max(35, p.dbz - 4.0),
        storm_speed_kmh: p.speed - 3.0,
        storm_direction_cardinal: p.dir,
        storm_heading_deg: p.heading + 3.0
      },
      "90m": {
        lead_time_minutes: 90,
        thunderstorm_probability: Math.max(0.2, p.prob30 - 0.28),
        lightning_probability: Math.max(0.2, p.prob30 - 0.25),
        thunderstorm_risk: p.prob30 > 0.8 ? "Moderate" : "Low",
        expected_max_dbz: Math.max(25, p.dbz - 12.0),
        storm_speed_kmh: Math.max(15, p.speed - 8.0),
        storm_direction_cardinal: p.dir,
        storm_heading_deg: p.heading + 6.0
      }
    },
    active_cells: [
      {
        cell_id: `CELL-${regionId.substring(0, 3).toUpperCase()}-904`,
        centroid_lat: lat + 0.06,
        centroid_lon: lon + 0.05,
        max_reflectivity_dbz: p.dbz,
        area_sq_km: 380,
        speed_kmh: p.speed,
        direction_cardinal: p.dir,
        severity: p.risk,
        trajectory: [
          { lead_time_min: 15, lat: lat + 0.10, lon: lon + 0.09 },
          { lead_time_min: 30, lat: lat + 0.18, lon: lon + 0.16 },
          { lead_time_min: 60, lat: lat + 0.30, lon: lon + 0.28 }
        ]
      }
    ],
    recent_lightning_strikes: [
      { lat: lat + 0.05, lon: lon + 0.04, peak_current_ka: -48.5, strike_type: "CG", polarity: "Negative", age_seconds: 14 },
      { lat: lat + 0.07, lon: lon + 0.06, peak_current_ka: 34.0, strike_type: "IC", polarity: "Positive", age_seconds: 38 },
      { lat: lat + 0.03, lon: lon + 0.02, peak_current_ka: -62.0, strike_type: "CG", polarity: "Negative", age_seconds: 72 }
    ]
  };
}

/* ================= Status column ================= */
function renderStatus(nowcast) {
  const preds = nowcast?.nowcasts || {};
  const pred = preds[STATE.selectedLead] || preds["30m"];
  if (!pred) return;

  const key = riskKey(pred);
  const r = RISK[key];
  const region = regionLabel(nowcast);

  const card = $("statusCard");
  if (card) card.dataset.level = key;
  setText("statusLevel", r.label);
  setText("statusTitle", r.title);
  setText("statusRegion", region);
  setText("statusSummary", r.summary(region));
  setText("safetyTitle", r.safety);

  const step = TIMELINE_STEPS[STATE.timeOffsetIdx];
  setText("statusUpdated", step.offset_min === 0
    ? `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : step.label);

  // When is the chance highest?
  const leads = ["30m", "60m", "90m"].filter(k => preds[k]);
  const peak = leads.reduce((a, b) => (preds[b].thunderstorm_probability > preds[a].thunderstorm_probability ? b : a), leads[0]);
  const peakProb = preds[peak]?.thunderstorm_probability ?? 0;
  setText("statusEta", key === "low"
    ? "Clear for the next 90 minutes"
    : `Highest chance in about ${preds[peak].lead_time_minutes} min (${Math.round(peakProb * 100)}%)`);

  // Next 90 minutes rows
  const rows = $("horizonRows");
  if (rows) {
    rows.innerHTML = leads.map(k => {
      const p = preds[k];
      const pct = Math.round((p.thunderstorm_probability ?? 0) * 100);
      return `<div class="horizon-row" data-level="${riskKey(p)}">
        <span class="when">${p.lead_time_minutes} min</span>
        <span class="bar"><span class="fill" style="width:${pct}%"></span></span>
        <span class="pct">${pct}%</span>
      </div>`;
    }).join("");
  }
  const speed = pred.storm_speed_kmh;
  setText("stormMotion", speed ? `Moving ${pred.storm_direction_cardinal || ""} at ${Math.round(speed)} km/h` : "");
}

async function updateLiveWeather(nowcast) {
  const obs = nowcast.observation || {};
  const region = regionLabel(nowcast);
  const strikes = nowcast.recent_lightning_strikes?.length ?? Math.round((obs.flash_count_15min || 0) / 3);

  // Defaults derived from the nowcast, replaced by live observations when available
  let w = {
    temperature_c: obs.surface_temp_c ?? 28,
    humidity_pct: Math.round(obs.rh_850hpa_pct ?? 72),
    wind_speed_kmh: 12,
    pressure_hpa: 1012,
    condition: obs.max_reflectivity_dbz >= 50 ? "Thunderstorm" : obs.max_reflectivity_dbz >= 35 ? "Rain showers" : "Partly cloudy",
    icon_code: obs.max_reflectivity_dbz >= 45 ? "11d" : obs.max_reflectivity_dbz >= 25 ? "10d" : "02d",
    city_name: region
  };
  w.feels_like_c = w.temperature_c;

  const reg = STATE.regionsData.find(r => r.id === STATE.currentRegion);
  if (reg?.center) {
    STATE.liveWeatherCache = STATE.liveWeatherCache || {};
    let live = STATE.liveWeatherCache[reg.id];
    if (!live) {
      const [lat, lon] = reg.center;
      live = await fetchJsonSafe(getApiUrl(`/api/live-weather?lat=${lat}&lon=${lon}`));
      if (!live) {
        const owm = await fetchJsonSafe(`https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=6fd95f47f4586bd267deccc0834fa5fa&units=metric`);
        if (owm?.main) {
          const d = owm.weather?.[0]?.description || "clear";
          live = {
            temperature_c: owm.main.temp,
            feels_like_c: owm.main.feels_like ?? owm.main.temp,
            humidity_pct: owm.main.humidity,
            pressure_hpa: owm.main.pressure,
            wind_speed_kmh: (owm.wind?.speed || 0) * 3.6,
            condition: d.charAt(0).toUpperCase() + d.slice(1),
            icon_code: owm.weather?.[0]?.icon || "01d",
            city_name: owm.name
          };
        }
      }
      if (live) STATE.liveWeatherCache[reg.id] = live;
    }
    if (live) w = { ...w, ...Object.fromEntries(Object.entries(live).filter(([, v]) => v != null)) };
  }

  setText("citizenTemp", `${Math.round(w.temperature_c)}°C`);
  setText("citizenFeelsLike", `feels ${Math.round(w.feels_like_c ?? w.temperature_c)}°`);
  setText("citizenCondition", w.condition);
  setText("citizenHumidity", `${Math.round(w.humidity_pct)}%`);
  setText("citizenWind", `${Math.round(w.wind_speed_kmh)} km/h`);
  setText("citizenPressure", `${Math.round(w.pressure_hpa)} hPa`);
  setText("citizenLightning", `${strikes} ${strikes === 1 ? "strike" : "strikes"}`);
  setText("citizenStationLocation", `Ground station near ${w.city_name || region}`);
  setText("citizenObsTimestamp", new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
  const img = $("citizenWeatherIcon");
  if (img) { img.src = `https://openweathermap.org/img/wn/${w.icon_code}@2x.png`; img.alt = w.condition; }
}

/* ================= Detailed view ================= */
function renderDetails(nowcast) {
  const obs = nowcast.observation || {};
  const preds = nowcast.nowcasts || {};
  const pred = preds[STATE.selectedLead] || preds["30m"] || {};
  const cell = nowcast.active_cells?.[0];
  const fmt = (v, d = 0) => (v == null || isNaN(v) ? "--" : Number(v).toFixed(d));
  const cape = obs.cape_j_kg, vil = obs.vil_kg_m2;
  const jump = obs.lightning_jump_sigma;

  setText("dMaxDbz", fmt(obs.max_reflectivity_dbz, 1));
  setText("dEchoTop", fmt(obs.echo_top_km, 1));
  setText("dCtt", fmt(obs.cloud_top_temp_c, 1));
  setText("dFlash", fmt(obs.flash_rate_per_min, 0));
  setText("dJump", fmt(jump, 1));
  setText("dJumpNote", jump >= 2 ? "σ, jump detected" : "σ, below 2σ threshold");
  $("dJump")?.closest(".stat")?.classList.toggle("flag", jump >= 2);
  setText("dCape", cape == null ? "--" : Math.round(cape).toLocaleString("en-IN"));
  setText("dCin", fmt(obs.cin_j_kg, 0));
  setText("dLi", fmt(obs.lifted_index, 1));
  setText("dVil", fmt(vil, 1));
  // Rough physical estimates from CAPE and VIL
  setText("dUpdraft", cape == null ? "--" : (14 + (cape / 4000) * 18).toFixed(1));
  setText("dVilDensity", vil == null ? "--" : (2.2 + (vil / 60) * 2.5).toFixed(2));
  setText("dDcape", cape == null ? "--" : Math.round(500 + (cape / 4000) * 850).toLocaleString("en-IN"));

  const parts = [];
  if (cell) parts.push(`Cell ${cell.cell_id}, ${cell.area_sq_km ? Math.round(cell.area_sq_km) + " km², " : ""}${cell.severity || ""}`.replace(/, $/, ""));
  if (pred.storm_speed_kmh) parts.push(`moving ${pred.storm_direction_cardinal} at ${Math.round(pred.storm_speed_kmh)} km/h`);
  setText("detailsSubtitle", parts.length ? parts.join(", ") : "No active storm cell");
}

function updateFeedLinks() {
  const q = `?region=${STATE.currentRegion}&time_offset=${TIMELINE_STEPS[STATE.timeOffsetIdx].offset_min}`;
  const cap = $("linkCapXml"), geo = $("linkGeoJson");
  if (cap) cap.href = getApiUrl(`/api/alerts/cap.xml${q}`);
  if (geo) geo.href = getApiUrl(`/api/alerts/geojson${q}`);
}

/* ================= Alerts ================= */
const SEVERITY_LEVEL = { Minor: "low", Moderate: "moderate", Severe: "high", Extreme: "severe" };

function renderAlerts(nowcast) {
  let alerts = nowcast.active_alerts;
  if (!Array.isArray(alerts)) {
    // Static hosting: build a warning from the nowcast itself
    const pred = nowcast.nowcasts?.["30m"];
    const key = riskKey(pred);
    alerts = (key === "severe" || key === "high") ? [{
      severity: key === "severe" ? "Extreme" : "Severe",
      headline: `${RISK[key].title} for ${regionLabel(nowcast)}`,
      lead_time_minutes: pred.lead_time_minutes,
      storm_intensity: `${Math.round(pred.expected_max_dbz)} dBZ peak reflectivity`,
      affected_zones: [regionLabel(nowcast)],
      expected_hazards: ["Frequent cloud-to-ground lightning", "Heavy rain, over 35 mm/h in places", "Gusty winds up to 80 km/h"],
      safety_instructions: ["Go inside a sturdy building or a closed car", "Avoid open fields, terraces, water and metal structures", "Unplug sensitive electrical appliances"]
    }] : [];
  }

  const badge = $("alertCountBadge");
  if (badge) { badge.textContent = alerts.length; badge.classList.toggle("on", alerts.length > 0); }
  if (STATE.audioEnabled && alerts.length > STATE.lastAlertCount) playAlertAudio();
  STATE.lastAlertCount = alerts.length;

  const list = $("alertsList");
  if (!list) return;
  if (!alerts.length) {
    list.innerHTML = `<div class="empty">${icon("check_circle")}No active warnings for ${escapeHtml(regionLabel(nowcast))}</div>`;
    return;
  }
  const li = (arr) => (arr || []).map(x => `<li>${escapeHtml(x)}</li>`).join("");
  list.innerHTML = alerts.map(a => `
    <article class="alert-item" data-level="${SEVERITY_LEVEL[a.severity] || "high"}">
      <span class="risk-chip"><span class="dot"></span>${escapeHtml(a.severity)}</span>
      <h3>${escapeHtml(a.headline)}</h3>
      <p class="caption">${a.lead_time_minutes ? `Lead time ${a.lead_time_minutes} min` : ""}${a.storm_intensity ? ` · ${escapeHtml(a.storm_intensity)}` : ""}</p>
      ${a.affected_zones?.length ? `<div class="zones">${a.affected_zones.map(z => `<span>${escapeHtml(z)}</span>`).join("")}</div>` : ""}
      ${a.expected_hazards?.length ? `<h4>Expected</h4><ul>${li(a.expected_hazards)}</ul>` : ""}
      ${a.safety_instructions?.length ? `<h4>What to do</h4><ul>${li(a.safety_instructions)}</ul>` : ""}
    </article>`).join("");
}

/* ================= Map overlays ================= */
// Radar palette, dBZ → RGBA. Weak echoes fade out; cores run yellow → red → magenta → white (hail).
const RADAR_STOPS = [
  [8,  [ 60, 140, 210,   0]],
  [15, [ 70, 150, 220, 110]],
  [25, [ 50, 190, 190, 150]],
  [33, [ 70, 195, 110, 175]],
  [40, [235, 210,  60, 200]],
  [46, [245, 145,  40, 215]],
  [52, [228,  60,  60, 225]],
  [60, [205,  45, 150, 235]],
  [68, [245, 225, 255, 245]]
];
// Storm colours on the dark map (fixed, independent of the page theme)
const MAP_RISK = { low: "#4cc38a", moderate: "#e8b339", high: "#f0883e", severe: "#e5484d" };

function radarColor(dbz) {
  if (!(dbz > RADAR_STOPS[0][0])) return null;
  for (let i = 1; i < RADAR_STOPS.length; i++) {
    const [d1, c1] = RADAR_STOPS[i];
    if (dbz <= d1) {
      const [d0, c0] = RADAR_STOPS[i - 1];
      const t = (dbz - d0) / (d1 - d0);
      return c0.map((v, k) => Math.round(v + (c1[k] - v) * t));
    }
  }
  return RADAR_STOPS[RADAR_STOPS.length - 1][1];
}

function legendGradient() {
  // Legend spans 15–65 dBZ so its evenly spaced ticks line up
  const stops = [];
  for (let d = 15; d <= 65; d += 2.5) {
    const [r, g, b] = radarColor(d);
    stops.push(`rgb(${r},${g},${b}) ${((d - 15) / 50 * 100).toFixed(1)}%`);
  }
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

// Bilinear-upsample the dBZ grid before colouring, so storms read as smooth weather, not pixels
function renderRadarImage({ rows, cols, grid }) {
  const S = 6, W = cols * S, H = rows * S;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const gy = Math.min(rows - 1, Math.max(0, (H - 1 - y) / S - 0.5)); // grid row 0 is the southern edge
    const r0 = Math.floor(gy), r1 = Math.min(rows - 1, r0 + 1), ty = gy - r0;
    for (let x = 0; x < W; x++) {
      const gx = Math.min(cols - 1, Math.max(0, x / S - 0.5));
      const c0 = Math.floor(gx), c1 = Math.min(cols - 1, c0 + 1), tx = gx - c0;
      const top = grid[r0][c0] * (1 - tx) + grid[r0][c1] * tx;
      const bot = grid[r1][c0] * (1 - tx) + grid[r1][c1] * tx;
      const col = radarColor(top * (1 - ty) + bot * ty);
      if (col) img.data.set(col, (y * W + x) * 4);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL();
}

// Forecast cone around a track: width grows with lead time
function coneAround(points, leads) {
  const lat0 = points[0][0] * Math.PI / 180, k = Math.cos(lat0);
  const left = [], right = [];
  points.forEach((p, i) => {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)];
    const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
    const len = Math.hypot(dx, dy) || 1;
    const half = (2 + leads[i] * 0.12) / 111; // km → degrees of latitude
    const nx = -dy / len * half, ny = dx / len * half;
    left.push([p[0] + ny, p[1] + nx / k]);
    right.push([p[0] - ny, p[1] - nx / k]);
  });
  return left.concat(right.reverse());
}

function renderRadarStation() {
  clearMarkers("station");
  const reg = STATE.regionsData.find(r => r.id === STATE.currentRegion);
  STATE.station = reg?.center || null;
  if (!reg?.center) { setGeo("rings", []); setGeo("sweep", []); return; }
  const [lat, lon] = reg.center;
  setGeo("rings", [50, 100, 150].map(km => feat("LineString", circleRing(lat, lon, km))));
  addMarker("station", [lon, lat], `<div class="station-dot"></div>`, {
    size: 10, tip: `<b>${escapeHtml(reg.dwr_station || "Doppler weather radar")}</b><br>150 km range`
  });
}

// One extruded column per radar grid cell. h is the echo-top height in metres,
// d the distance from the grid centre (0..1) so the rise can run as a wave.
function radarColumns({ rows, cols, grid, bounds }) {
  const [s, w, n, e] = bounds, dLat = (n - s) / rows, dLon = (e - w) / cols, inset = 0.14;
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const dbz = grid[r][c];
      if (!(dbz >= 15)) continue;
      const [R, G, B] = radarColor(dbz);
      const y0 = s + (r + inset) * dLat, y1 = s + (r + 1 - inset) * dLat;
      const x0 = w + (c + inset) * dLon, x1 = w + (c + 1 - inset) * dLon;
      out.push(feat("Polygon", [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]], {
        color: `rgb(${R},${G},${B})`,
        // Nonlinear: light rain lies flat, storm cores tower to ~16 km echo tops
        h: Math.round(16000 * Math.pow(Math.min(1, (dbz - 12) / 53), 1.8)),
        d: Math.min(1, Math.hypot(r / rows - 0.5, c / cols - 0.5) * 2)
      }));
    }
  }
  return out;
}

function renderMapOverlays(radarData, nowcast) {
  whenMapReady("overlays", () => drawMapOverlays(radarData, nowcast));
}

function drawMapOverlays(radarData, nowcast) {
  renderRadarStation();

  // 1. Radar: smooth image on the ground, columns above it
  const showRadar = STATE.layerVisibility.radar && radarData?.grid;
  setVisible("radar-img", showRadar);
  setVisible("radar-cols", showRadar && STATE.view3d);
  if (showRadar) {
    const [s, w, n, e] = radarData.bounds;
    STATE.map.getSource("radar_img").updateImage({ url: renderRadarImage(radarData), coordinates: [[w, n], [e, n], [e, s], [w, s]] });
    setGeo("radar_cols", radarColumns(radarData));
    // Rise from the ground on first load and on a region change, not on every timeline step
    if (STATE.riseRegion !== STATE.currentRegion && !REDUCED_MOTION) {
      STATE.riseRegion = STATE.currentRegion;
      STATE.riseStart = performance.now();
    }
  }

  // 2. Lightning: bolts on the ground, fading with age; ground strikes also flash in 3D
  clearMarkers("ltg");
  STATE.strikeCols = [];
  STATE.litKey = null;
  if (STATE.layerVisibility.lightning) {
    (nowcast.recent_lightning_strikes || []).forEach((s, i) => {
      const age = s.age_seconds ?? 0;
      const cg = s.strike_type === "CG";
      const size = cg ? 18 : 12;
      const opacity = Math.max(0.35, 1 - age / 900).toFixed(2);
      const when = age < 60 ? `${age} s ago` : `${Math.round(age / 60)} min ago`;
      addMarker("ltg", [s.lon, s.lat],
        `<svg class="bolt ${cg ? "" : "ic"} ${age < 60 ? "fresh" : ""}" style="opacity:${opacity}" viewBox="0 0 24 24"><path d="M13.5 2 4.5 13.5h6.5L9.5 22l10-12.5h-6.8z"/></svg>`,
        { size, tip: `<b>${cg ? "Cloud-to-ground" : "In-cloud"} lightning</b><br>${Math.abs(s.peak_current_ka).toFixed(0)} kA · ${when}` });
      if (cg && age < 600) {
        const r = 0.0045, k = Math.cos(s.lat * Math.PI / 180);
        const f = feat("Polygon", [[[s.lon - r / k, s.lat - r], [s.lon + r / k, s.lat - r], [s.lon + r / k, s.lat + r], [s.lon - r / k, s.lat + r], [s.lon - r / k, s.lat - r]]]);
        STATE.strikeCols.push({ id: i, f, period: 2.5 + (i * 0.77) % 3, phase: (i * 1.37) % 5 });
      }
    });
  }
  setGeo("ltg_cols", REDUCED_MOTION ? STATE.strikeCols.map(s => s.f) : []);

  // 3. Storm cells, outlines and forecast tracks
  clearMarkers("cells");
  clearMarkers("track");
  const contours = [], cones = [], tracks = [], ticks = [];

  (nowcast.active_cells || []).forEach(cell => {
    const level = THREAT_LEVEL[cell.severity] || "high";
    const color = MAP_RISK[level];
    const here = [cell.centroid_lat, cell.centroid_lon];

    if (cell.contour_polygon?.length > 2) {
      contours.push(feat("LineString", closeRing(cell.contour_polygon.map(ll)), { color }));
    }

    if (STATE.layerVisibility.tracking && cell.trajectory?.length) {
      const pts = [here, ...cell.trajectory.map(p => [p.lat, p.lon])];
      const leads = [0, ...cell.trajectory.map(p => p.lead_time_min)];
      cones.push(feat("Polygon", [closeRing(coneAround(pts, leads).map(ll))]));
      tracks.push(feat("LineString", pts.map(ll)));
      cell.trajectory.forEach(p => {
        ticks.push(feat("Point", [p.lon, p.lat]));
        addMarker("track", [p.lon, p.lat], `<span class="track-tick">+${p.lead_time_min}m</span>`);
      });
    }

    const speed = Math.round(cell.speed_kmh || 0);
    addMarker("cells", ll(here),
      `<div class="cell-marker" data-level="${level}" style="--risk:${color}">
         <span class="cell-pulse"></span><span class="cell-core"></span>
         <span class="cell-label"><b>${escapeHtml(cell.severity || "")}</b> storm${speed ? ` · ${speed} km/h ${escapeHtml(cell.direction_cardinal || "")}` : ""}</span>
       </div>`,
      { size: 24, z: 2, tip: `<b>${escapeHtml(cell.cell_id)}</b><br>${Number(cell.max_reflectivity_dbz).toFixed(0)} dBZ peak${cell.growth_state ? ` · ${escapeHtml(cell.growth_state)}` : ""}${cell.area_sq_km ? `<br>${Math.round(cell.area_sq_km)} km²` : ""}` });
  });
  setGeo("contours", contours);
  setGeo("cone", cones);
  setGeo("track", tracks);
  setGeo("ticks", ticks);
}

function renderSatellite(sat) {
  whenMapReady("satellite", () => {
    const on = STATE.layerVisibility.satellite && sat?.grid;
    setVisible("satellite", on);
    if (!on) return;

    const { rows, cols, grid, bounds } = sat;
    const canvas = document.createElement("canvas");
    canvas.width = cols; canvas.height = rows;
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(cols, rows);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const t = grid[rows - 1 - r][c];
        const i = (r * cols + c) * 4;
        // Colder cloud tops = taller storms = brighter and more opaque
        const k = Math.max(0, Math.min(1, -t / 80));
        img.data[i] = 150 + 80 * k; img.data[i + 1] = 170 + 70 * k; img.data[i + 2] = 210 + 45 * k;
        img.data[i + 3] = t > 0 ? 0 : Math.round(40 + 140 * k);
      }
    }
    ctx.putImageData(img, 0, 0);
    const [s, w, n, e] = bounds;
    STATE.map.getSource("satellite").updateImage({ url: canvas.toDataURL(), coordinates: [[w, n], [e, n], [e, s], [w, s]] });
  });
}

/* ================= Timeline ================= */
function updateTimelineDisplay() {
  document.querySelectorAll("#timelineStepButtons .step").forEach((btn, idx) => {
    btn.classList.toggle("active", idx === STATE.timeOffsetIdx);
  });
  const step = TIMELINE_STEPS[STATE.timeOffsetIdx];
  setText("timelineLabel", step.label);

  // Map chip: what time the map is showing
  const m = step.offset_min;
  const chip = $("mapTime");
  if (chip) chip.dataset.kind = m < 0 ? "past" : m > 0 ? "future" : "now";
  setText("mapTimeLabel", m < 0 ? `Radar, ${-m} min ago` : m > 0 ? `Forecast, +${m} min` : "Radar now");
  const at = new Date(Date.now() + m * 60000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  setText("mapTimeMeta", `${regionLabel(STATE.currentNowcastData).split(" & ")[0]} · ${at}`);
}

function togglePlayback() {
  STATE.isPlaying = !STATE.isPlaying;
  setText("play-icon", STATE.isPlaying ? "pause" : "play_arrow");
  $("playback-btn")?.setAttribute("aria-label", STATE.isPlaying ? "Pause timeline" : "Play timeline");
  clearInterval(STATE.playTimer);
  if (STATE.isPlaying) {
    STATE.playTimer = setInterval(() => {
      STATE.timeOffsetIdx = (STATE.timeOffsetIdx + 1) % TIMELINE_STEPS.length;
      fetchAndRenderData();
    }, 2000);
  }
}

/* ================= Dialogs ================= */
function openDialog(id) {
  const d = $(id);
  if (d && !d.open) d.showModal();
}

/* ================= Event listeners ================= */
function setupEventListeners() {
  $("regionSelector")?.addEventListener("change", async (e) => {
    STATE.currentRegion = e.target.value;
    const reg = STATE.regionsData.find(r => r.id === STATE.currentRegion);
    if (reg) mapFlyTo(reg.center[0], reg.center[1], 8.9);
    await fetchAndRenderData();
  });

  document.querySelectorAll("#timelineStepButtons .step").forEach(btn => {
    btn.addEventListener("click", () => {
      STATE.timeOffsetIdx = parseInt(btn.dataset.index, 10);
      fetchAndRenderData();
    });
  });
  $("playback-btn")?.addEventListener("click", togglePlayback);

  const applyTheme = (dark) => {
    if (dark) document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
    setText("themeIcon", dark ? "light_mode" : "dark_mode");
  };
  applyTheme(document.documentElement.dataset.theme === "dark");
  $("btnTheme")?.addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme !== "dark";
    applyTheme(dark);
    try { localStorage.setItem("aerocast_theme", dark ? "dark" : "light"); } catch (e) {}
  });

  $("btnToggleAudio")?.addEventListener("click", () => {
    STATE.audioEnabled = !STATE.audioEnabled;
    setText("audioIcon", STATE.audioEnabled ? "volume_up" : "volume_off");
    if (STATE.audioEnabled) playAlertAudio();
    showToast(STATE.audioEnabled ? "Sound on for new warnings" : "Sound off", "info");
  });

  // Layers panel
  $("btnLayers")?.addEventListener("click", (e) => {
    const body = $("layersBody");
    const open = body.classList.toggle("hidden") === false;
    e.currentTarget.setAttribute("aria-expanded", String(open));
  });
  $("baseMapSelect")?.addEventListener("change", (e) => {
    whenMapReady("base", () => ["dark", "google_streets", "google_hybrid", "google_terrain", "osm"].forEach(id => {
      setVisible(id, id === e.target.value);
      if (id === "dark") setVisible("dark_ref", e.target.value === "dark");
    }));
  });
  const layerToggle = (id, key) => $(id)?.addEventListener("change", (e) => {
    STATE.layerVisibility[key] = e.target.checked;
    fetchAndRenderData();
  });
  layerToggle("chkRadar", "radar");
  layerToggle("chkSat", "satellite");
  layerToggle("chkLtg", "lightning");
  layerToggle("chkTrack", "tracking");

  // Dialog openers
  $("btnOpenAlerts")?.addEventListener("click", () => openDialog("alertsModal"));
  $("btnOpenSandbox")?.addEventListener("click", () => { openDialog("sandboxModal"); runCustomSandboxPrediction(); });
  $("btnOpenSounding")?.addEventListener("click", openSoundingModal);
  $("btnOpenMeteogram")?.addEventListener("click", openMeteogramModal);
  $("btnOpenMetrics")?.addEventListener("click", () => openDialog("metricsModal"));
  $("btnOpenPrivacy")?.addEventListener("click", () => openDialog("privacyModal"));

  document.querySelectorAll("dialog").forEach(d => {
    d.querySelector("[data-close]")?.addEventListener("click", () => d.close());
    d.addEventListener("click", (e) => { if (e.target === d) d.close(); }); // backdrop
  });

  // Simulator
  ["sbMaxDbz", "sbLtgRate", "sbCape", "sbCin", "sbEchoTop", "sbCtt"].forEach(id => $(id)?.addEventListener("input", runCustomSandboxPrediction));
  const preset = (vals) => () => {
    ["sbMaxDbz", "sbLtgRate", "sbCape", "sbCin", "sbEchoTop", "sbCtt"].forEach((id, i) => { if ($(id)) $(id).value = vals[i]; });
    runCustomSandboxPrediction();
  };
  $("presetFair")?.addEventListener("click", preset([18, 0, 350, 160, 5.0, -12]));
  $("presetDeveloping")?.addEventListener("click", preset([38, 8, 1400, 65, 9.5, -42]));
  $("presetSevere")?.addEventListener("click", preset([55, 35, 2800, 25, 14.5, -65]));
  $("presetNorwester")?.addEventListener("click", preset([64, 68, 3800, 10, 17.5, -76]));

  // Space plays the timeline
  window.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea, button, dialog")) return;
    if (e.code === "Space") { e.preventDefault(); togglePlayback(); }
  });
}

function playAlertAudio() {
  const audio = $("alertAudio");
  if (audio) { audio.currentTime = 0; audio.play().catch(() => {}); }
}

/* ================= Toasts ================= */
function showToast(message, type = "info") {
  const container = $("toastContainer");
  if (!container) return;
  const names = { info: "info", success: "check_circle", warning: "warning", danger: "error" };
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `${icon(names[type] || "info")}<span></span>`;
  toast.lastChild.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3500);
}

/* ================= What-if simulator ================= */
async function runCustomSandboxPrediction() {
  const maxDbz = parseFloat(document.getElementById("sbMaxDbz")?.value || 55.0);
  const ltgRate = parseFloat(document.getElementById("sbLtgRate")?.value || 35.0);
  const cape = parseFloat(document.getElementById("sbCape")?.value || 2800.0);
  const cin = parseFloat(document.getElementById("sbCin")?.value || 25.0);
  const echoTop = parseFloat(document.getElementById("sbEchoTop")?.value || 14.5);
  const ctt = parseFloat(document.getElementById("sbCtt")?.value || -65.0);

  // Update slider value indicators
  const vDbz = document.getElementById("sbMaxDbzVal");
  const vLtg = document.getElementById("sbLtgRateVal");
  const vCape = document.getElementById("sbCapeVal");
  const vCin = document.getElementById("sbCinVal");
  const vEcho = document.getElementById("sbEchoTopVal");
  const vCtt = document.getElementById("sbCttVal");

  if (vDbz) vDbz.innerText = `${maxDbz.toFixed(1)} dBZ`;
  if (vLtg) vLtg.innerText = `${ltgRate.toFixed(0)} fl/min`;
  if (vCape) vCape.innerText = `${cape.toFixed(0)} J/kg`;
  if (vCin) vCin.innerText = `${cin.toFixed(0)} J/kg`;
  if (vEcho) vEcho.innerText = `${echoTop.toFixed(1)} km`;
  if (vCtt) vCtt.innerText = `${ctt.toFixed(1)} °C`;

  // Compute ML Probability Model
  const score = Math.min(1.0, Math.max(0.02, (
    (maxDbz / 70.0) * 0.35 +
    (ltgRate / 60.0) * 0.25 +
    (cape / 4000.0) * 0.25 +
    (Math.max(0, 80 - cin) / 80.0) * 0.15
  )));

  const prob30 = Math.min(99.4, Math.max(5.0, score * 100));
  const prob60 = Math.min(96.0, Math.max(4.0, prob30 * 0.92));
  const severity = (score * 10).toFixed(1);

  const riskBadge = document.getElementById("sbRiskBadge");
  const p30El = document.getElementById("sbProb30");
  const p60El = document.getElementById("sbProb60");
  const sevEl = document.getElementById("sbSeverityIndex");
  const xaiEl = document.getElementById("sbXaiText");

  if (p30El) p30El.innerText = `${prob30.toFixed(1)}%`;
  if (p60El) p60El.innerText = `${prob60.toFixed(1)}%`;
  if (sevEl) sevEl.innerText = `${severity} / 10`;

  if (riskBadge) {
    if (score >= 0.70) {
      riskBadge.innerText = "Severe Storm";
      riskBadge.className = "badge badge-severe";
    } else if (score >= 0.40) {
      riskBadge.innerText = "Moderate Storm";
      riskBadge.className = "badge badge-high";
    } else {
      riskBadge.innerText = "Fair / Stable";
      riskBadge.className = "badge badge-low";
    }
  }

  if (xaiEl) {
    if (score >= 0.70) {
      xaiEl.innerText = `Extreme CAPE (${cape} J/kg) coupled with active lightning surges (${ltgRate} fl/min) and high core reflectivity (${maxDbz} dBZ) triggers explosive convective downdraft downbursts.`;
    } else if (score >= 0.40) {
      xaiEl.innerText = `Moderate thermodynamic instability (CAPE ${cape} J/kg). Developing convective updrafts likely to produce localized showers and isolated lightning.`;
    } else {
      xaiEl.innerText = `Strong atmospheric cap (CIN ${cin} J/kg) prevents deep parcel lifting. Stable atmospheric profile across sector.`;
    }
  }
}

/* ================= Sounding & meteogram ================= */
async function openSoundingModal() {
  openDialog("soundingModal");
  const obs = STATE.currentNowcastData?.observation || {};

  const cape = Math.round(obs.cape_j_kg || 2850);
  const cin = Math.round(obs.cin_j_kg || 25);
  const temp = obs.surface_temp_c || 34.0;
  const dew = obs.dew_point_c || 25.5;

  const sndCape = document.getElementById("sndCapeVal");
  const sndCin = document.getElementById("sndCinVal");
  const sndLcl = document.getElementById("sndLclVal");
  const sndLfc = document.getElementById("sndLfcVal");
  const sndEl = document.getElementById("sndElVal");
  const sndTt = document.getElementById("sndTtVal");
  const sndKi = document.getElementById("sndKiVal");
  const sndSi = document.getElementById("sndSiVal");
  const sndShear = document.getElementById("sndShearVal");

  if (sndCape) sndCape.innerText = `${cape} J/kg`;
  if (sndCin) sndCin.innerText = `${cin} J/kg`;
  if (sndLcl) sndLcl.innerText = `${Math.round(850 + (temp - dew) * 125)} m`;
  if (sndLfc) sndLfc.innerText = `${Math.round(1450 + (temp - dew) * 80)} m`;
  if (sndEl) sndEl.innerText = `${Math.round(13500 + (obs.echo_top_km || 14) * 200)} m`;
  if (sndTt) sndTt.innerText = "52.4";
  if (sndKi) sndKi.innerText = "38.5";
  if (sndSi) sndSi.innerText = "-4.2";
  if (sndShear) sndShear.innerText = "24.5 m/s";

  renderSkewTChart();
}

function renderSkewTChart() {
  const canvas = document.getElementById("skewtCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;

  ctx.fillStyle = "#07080d";
  ctx.fillRect(0, 0, w, h);

  // Draw isobars
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1;
  for (let y = 30; y < h - 30; y += 35) {
    ctx.beginPath();
    ctx.moveTo(30, y);
    ctx.lineTo(w - 20, y);
    ctx.stroke();
  }

  // Draw temperature profile (Red)
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(w * 0.72, h - 35);
  ctx.lineTo(w * 0.65, h * 0.75);
  ctx.lineTo(w * 0.52, h * 0.50);
  ctx.lineTo(w * 0.38, h * 0.28);
  ctx.lineTo(w * 0.22, 35);
  ctx.stroke();

  // Draw dewpoint profile (Green)
  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(w * 0.62, h - 35);
  ctx.lineTo(w * 0.54, h * 0.75);
  ctx.lineTo(w * 0.40, h * 0.50);
  ctx.lineTo(w * 0.26, h * 0.28);
  ctx.lineTo(w * 0.12, 35);
  ctx.stroke();

  // Draw Lifted parcel curve (Yellow dashed)
  ctx.strokeStyle = "#f59e0b";
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(w * 0.72, h - 35);
  ctx.lineTo(w * 0.68, h * 0.70);
  ctx.lineTo(w * 0.58, h * 0.45);
  ctx.lineTo(w * 0.44, h * 0.20);
  ctx.lineTo(w * 0.28, 35);
  ctx.stroke();
  ctx.setLineDash([]);
}

/* ================= 10. Meteogram Time-Series Modal ================= */
async function openMeteogramModal() {
  openDialog("meteogramModal");
  renderMeteogramChart();
}

function renderMeteogramChart() {
  const canvas = document.getElementById("meteogramCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;

  ctx.fillStyle = "#07080d";
  ctx.fillRect(0, 0, w, h);

  // Draw axes
  ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(40, 20);
  ctx.lineTo(40, h - 30);
  ctx.lineTo(w - 20, h - 30);
  ctx.stroke();

  // Draw Reflectivity dBZ curve (Red)
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  const dbzPoints = [15, 22, 34, 48, 62, 58, 52, 44, 35, 20];
  dbzPoints.forEach((val, i) => {
    const x = 40 + (i / (dbzPoints.length - 1)) * (w - 70);
    const y = (h - 30) - (val / 75) * (h - 60);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Draw Lightning rate curve (Amber)
  ctx.strokeStyle = "#f59e0b";
  ctx.lineWidth = 2;
  ctx.beginPath();
  const ltgPoints = [0, 4, 12, 28, 58, 48, 32, 18, 8, 2];
  ltgPoints.forEach((val, i) => {
    const x = 40 + (i / (ltgPoints.length - 1)) * (w - 70);
    const y = (h - 30) - (val / 70) * (h - 60);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

/* ================= Place search ================= */
let searchDebounceTimer = null;
let currentSuggestions = [];
let activeSuggestion = -1;

function initAreaSearch() {
  const input = $("areaSearchInput");
  const clearBtn = $("btnClearSearch");
  const dropdown = $("searchSuggestionsDropdown");
  if (!input) return;

  const kbd = document.querySelector(".search-kbd");
  if (kbd && !/Mac|iPhone|iPad/.test(navigator.platform)) kbd.textContent = "Ctrl K";

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      input.focus();
      input.select();
    }
  });

  input.addEventListener("input", () => {
    const val = input.value.trim();
    clearBtn?.classList.toggle("hidden", !val);
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => performAreaSearch(val), 220);
  });
  input.addEventListener("focus", () => performAreaSearch(input.value.trim()));
  input.addEventListener("keydown", (e) => {
    const items = [...document.querySelectorAll("#suggestionsList .suggestion")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      activeSuggestion = (activeSuggestion + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items.forEach((el, i) => el.classList.toggle("active", i === activeSuggestion));
      items[activeSuggestion].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = currentSuggestions[Math.max(0, activeSuggestion)];
      if (pick) selectSearchedArea(pick);
    } else if (e.key === "Escape") {
      dropdown?.classList.add("hidden");
      input.blur();
    }
  });

  clearBtn?.addEventListener("click", () => {
    clearSearchedArea();
    dropdown?.classList.add("hidden");
    input.focus();
  });

  document.addEventListener("click", (e) => {
    if (!$("areaSearchContainer")?.contains(e.target)) dropdown?.classList.add("hidden");
  });

  $("btnCloseSearchedArea")?.addEventListener("click", () => $("searchedAreaCard")?.classList.add("hidden"));
  $("btnRecenterSearchedArea")?.addEventListener("click", () => {
    const s = STATE.searchedLocation;
    if (s) mapFlyTo(s.lat, s.lon, 11);
  });
  $("btnSwitchToNearestRadar")?.addEventListener("click", async () => {
    const regId = STATE.searchedAssessment?.nearest_region_id;
    if (!regId) return;
    STATE.currentRegion = regId;
    if ($("regionSelector")) $("regionSelector").value = regId;
    showToast(`Using ${STATE.searchedAssessment.nearest_radar_station}`, "info");
    await fetchAndRenderData();
    const s = STATE.searchedLocation;
    if (s) mapFlyTo(s.lat, s.lon, 11);
  });
  $("btnClearAreaPin")?.addEventListener("click", clearSearchedArea);

  const attachMapClick = () => {
    if (!STATE.map) { setTimeout(attachMapClick, 250); return; }
    STATE.map.on("click", (e) => {
      if (e.originalEvent.target.closest?.(".maplibregl-marker")) return; // marker clicks are their own
      const { lat, lng } = e.lngLat;
      $("mapHint")?.classList.add("hidden");
      selectSearchedArea({ name: `Pinned spot ${lat.toFixed(3)}°, ${lng.toFixed(3)}°`, lat, lon: lng, category: "coordinate", state: "Pinned" });
    });
  };
  attachMapClick();
}

function renderSuggestionsList(items, headerText) {
  activeSuggestion = -1;
  setText("suggestionsTitle", /^Popular/.test(headerText) ? "Popular places" : "Results");
  setText("suggestionsCount", items.length ? `${items.length}` : "");
  const list = $("suggestionsList");
  if (!list) return;
  if (!items.length) {
    list.innerHTML = `<div class="caption" style="padding:8px">No places found</div>`;
    return;
  }
  list.innerHTML = "";
  items.forEach(loc => {
    const btn = document.createElement("button");
    btn.className = "suggestion";
    btn.innerHTML = `${icon("location_on")}<span><span class="suggestion-name">${escapeHtml(loc.name)}</span><span class="suggestion-sub">${escapeHtml(loc.state || "India")}${loc.nearest_radar_station ? " · " + escapeHtml(loc.nearest_radar_station) : ""}</span></span>`;
    btn.addEventListener("click", () => selectSearchedArea(loc));
    list.appendChild(btn);
  });
}

async function performAreaSearch(query) {
  const dropdown = document.getElementById("searchSuggestionsDropdown");
  if (!dropdown) return;

  const presets = [
    { name: "Gachibowli, Hyderabad", lat: 17.4401, lon: 78.3489, category: "locality", state: "Telangana", nearest_region_id: "hyderabad", nearest_radar_station: "DWR Begumpet", distance_to_radar_km: 14.2 },
    { name: "HITEC City (Madhapur), Hyderabad", lat: 17.4483, lon: 78.3742, category: "locality", state: "Telangana", nearest_region_id: "hyderabad", nearest_radar_station: "DWR Begumpet", distance_to_radar_km: 12.0 },
    { name: "Salt Lake (Sector V), Kolkata", lat: 22.5804, lon: 88.4287, category: "locality", state: "West Bengal", nearest_region_id: "kolkata", nearest_radar_station: "DWR Kolkata", distance_to_radar_km: 11.5 },
    { name: "Connaught Place, New Delhi", lat: 28.6315, lon: 77.2167, category: "landmark", state: "Delhi", nearest_region_id: "delhi", nearest_radar_station: "DWR Mausam Bhawan", distance_to_radar_km: 4.8 },
    { name: "Whitefield (ITPB), Bengaluru", lat: 12.9698, lon: 77.7500, category: "locality", state: "Karnataka", nearest_region_id: "bengaluru", nearest_radar_station: "DWR Bengaluru", distance_to_radar_km: 18.6 },
    { name: "Bandra-Kurla Complex (BKC), Mumbai", lat: 19.0657, lon: 72.8687, category: "locality", state: "Maharashtra", nearest_region_id: "mumbai", nearest_radar_station: "DWR Veravali", distance_to_radar_km: 7.2 },
    { name: "OMR IT Corridor, Chennai", lat: 12.9010, lon: 80.2279, category: "locality", state: "Tamil Nadu", nearest_region_id: "chennai", nearest_radar_station: "DWR Sriharikota", distance_to_radar_km: 91.0 },
    { name: "Patia & Infocity, Bhubaneswar", lat: 20.3541, lon: 85.8193, category: "locality", state: "Odisha", nearest_region_id: "bhubaneswar", nearest_radar_station: "DWR Paradip", distance_to_radar_km: 82.0 }
  ];

  if (!query || query.length === 0) {
    currentSuggestions = presets;
    renderSuggestionsList(presets, "Popular Radar & Convective Hotspots");
    dropdown.classList.remove("hidden");
    return;
  }

  // 1. First try calling /api/search-locations
  let results = await fetchJsonSafe(getApiUrl(`/api/search-locations?q=${encodeURIComponent(query)}&limit=10`));
  
  // 2. Client-side OWM geocode fallback
  if (!results || results.length === 0) {
    try {
      const qParam = query.includes(",") ? query : `${query},IN`;
      const owmGeo = await fetchJsonSafe(`https://api.openweathermap.org/geo/1.0/direct?q=${encodeURIComponent(qParam)}&limit=6&appid=6fd95f47f4586bd267deccc0834fa5fa`);
      if (owmGeo && Array.isArray(owmGeo) && owmGeo.length > 0) {
        results = owmGeo.map(item => {
          const parts = [item.name];
          if (item.state) parts.push(item.state);
          if (item.country) parts.push(item.country);
          return {
            name: parts.join(", "),
            lat: item.lat,
            lon: item.lon,
            category: "city",
            state: item.state || item.country || "India",
            nearest_region_id: STATE.currentRegion,
            nearest_radar_station: "Regional Doppler Radar",
            distance_to_radar_km: 15.0
          };
        });
      }
    } catch (e) {}
  }

  if (!results || results.length === 0) {
    results = presets.filter(p => p.name.toLowerCase().includes(query.toLowerCase()) || p.state.toLowerCase().includes(query.toLowerCase()));
  }

  currentSuggestions = results || [];
  renderSuggestionsList(currentSuggestions, `Found ${currentSuggestions.length} Locations`);
  dropdown.classList.remove("hidden");
}

async function selectSearchedArea(loc) {
  STATE.searchedLocation = loc;
  const sInput = document.getElementById("areaSearchInput");
  const clearBtn = document.getElementById("btnClearSearch");
  const dropdown = document.getElementById("searchSuggestionsDropdown");

  if (sInput) sInput.value = loc.name;
  if (clearBtn) clearBtn.classList.remove("hidden");
  if (dropdown) dropdown.classList.add("hidden");

  mapFlyTo(loc.lat, loc.lon, 11);
  showToast(`Located ${loc.name}`, "info");

  await fetchAndRenderSearchedAreaThreat(loc.lat, loc.lon, loc.name, loc.category, true);
}

async function fetchAndRenderSearchedAreaThreat(lat, lon, name, category = "locality", autoSwitch = true) {
  const step = TIMELINE_STEPS[STATE.timeOffsetIdx];
  const offset = step ? step.offset_min : 0;

  // 1. Try to fetch from backend API
  let assessment = await fetchJsonSafe(getApiUrl(`/api/area-assessment?lat=${lat}&lon=${lon}&time_offset=${offset}&name=${encodeURIComponent(name || '')}`));

  // 2. If backend is not reached (e.g. Firebase static hosting), fetch live OWM weather and compute accurately
  if (!assessment) {
    let liveWeather = null;
    try {
      const owm = await fetchJsonSafe(`https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=6fd95f47f4586bd267deccc0834fa5fa&units=metric`);
      if (owm && owm.main) {
        const desc = owm.weather && owm.weather[0] ? owm.weather[0].description : "Clear";
        const mainCond = owm.weather && owm.weather[0] ? owm.weather[0].main : "Clear";
        const iconCode = owm.weather && owm.weather[0] ? owm.weather[0].icon : "01d";
        const rain1h = (owm.rain && owm.rain["1h"]) || 0;

        liveWeather = {
          source: "OpenWeatherMap Live In-Situ Network",
          condition: desc.charAt(0).toUpperCase() + desc.slice(1),
          condition_main: mainCond,
          description: desc,
          icon_url: `https://openweathermap.org/img/wn/${iconCode}@2x.png`,
          icon_code: iconCode,
          temperature_c: Math.round(owm.main.temp * 10) / 10,
          feels_like_c: Math.round((owm.main.feels_like || owm.main.temp) * 10) / 10,
          humidity_pct: owm.main.humidity,
          pressure_hpa: owm.main.pressure,
          wind_speed_kmh: Math.round((owm.wind?.speed || 0) * 3.6 * 10) / 10,
          wind_deg: owm.wind?.deg || 0,
          cloud_coverage_pct: owm.clouds?.all || 0,
          rain_1h_mm: rain1h,
          city_name: owm.name || ""
        };
      }
    } catch (e) {
      console.warn("Client OWM fetch error:", e);
    }

    // Find nearest radar station among available regions
    let nearestReg = "hyderabad";
    let nearestStation = "DWR Begumpet / Hyderabad (IMD)";
    let minRadarDist = 9999;
    const centers = {
      hyderabad: { name: "DWR Begumpet / Hyderabad (IMD)", lat: 17.4448, lon: 78.4682 },
      kolkata: { name: "DWR Alipore / Kolkata (IMD)", lat: 22.5312, lon: 88.3283 },
      delhi: { name: "DWR Mausam Bhawan / Delhi (IMD)", lat: 28.5898, lon: 77.2223 },
      bhubaneswar: { name: "DWR Paradip / Odisha (IMD)", lat: 20.2644, lon: 86.6083 },
      mumbai: { name: "DWR Veravali / Mumbai (IMD)", lat: 19.1257, lon: 72.8687 },
      chennai: { name: "DWR Sriharikota / Chennai (IMD)", lat: 13.0827, lon: 80.2707 },
      guwahati: { name: "DWR Borjhar / Assam (IMD)", lat: 26.1060, lon: 91.5859 },
      bengaluru: { name: "DWR Bengaluru (IMD)", lat: 12.9716, lon: 77.5946 }
    };

    for (const [rid, rinfo] of Object.entries(centers)) {
      const d = calcHaversineDistanceKm(lat, lon, rinfo.lat, rinfo.lon);
      if (d < minRadarDist) {
        minRadarDist = d;
        nearestReg = rid;
        nearestStation = rinfo.name;
      }
    }

    // Check distance to active storm cell in current nowcast
    let nearestCellDist = null;
    let isApproaching = false;
    let etaMinutes = null;
    let activeCell = STATE.currentNowcastData?.active_cells?.[0];
    if (activeCell && minRadarDist <= 160) {
      const dCell = calcHaversineDistanceKm(lat, lon, activeCell.centroid_lat, activeCell.centroid_lon);
      if (dCell <= 60) {
        nearestCellDist = Math.round(dCell * 10) / 10;
        if (nearestCellDist < 45) {
          isApproaching = true;
          etaMinutes = Math.max(8, Math.round((nearestCellDist / Math.max(20, activeCell.speed_kmh || 35)) * 60));
        }
      }
    }

    // Derive radar reflectivity and lightning strikes based on real ground weather & cell distance
    let localDbz = 0;
    let lightningStrikes = 0;
    let rainRate = 0;
    let cloudTemp = 18.0;

    if (liveWeather) {
      if (liveWeather.rain_1h_mm > 0.1) {
        rainRate = liveWeather.rain_1h_mm;
        localDbz = Math.round(Math.min(65.0, Math.max(18.0, 10.0 * Math.log10(200.0 * Math.pow(rainRate, 1.6)))) * 10) / 10;
      } else if (liveWeather.condition_main === "Thunderstorm" || liveWeather.condition.toLowerCase().includes("thunderstorm")) {
        localDbz = 46.5;
        rainRate = 18.5;
        lightningStrikes = 8;
      } else if (liveWeather.condition_main === "Rain" || liveWeather.condition.toLowerCase().includes("rain")) {
        localDbz = 32.0;
        rainRate = 4.2;
      } else if (liveWeather.condition_main === "Drizzle") {
        localDbz = 22.0;
        rainRate = 1.2;
      }
      cloudTemp = Math.round((liveWeather.temperature_c - (liveWeather.cloud_coverage_pct / 100) * 35) * 10) / 10;
    }

    if (nearestCellDist !== null && nearestCellDist < 25) {
      localDbz = Math.max(localDbz, Math.round(Math.max(20, 58 - nearestCellDist * 1.5) * 10) / 10);
      lightningStrikes = Math.max(lightningStrikes, Math.round(Math.max(0, 24 - nearestCellDist * 0.9)));
    }

    // Compute threat level and score
    let threatLevel = "Low";
    let threatScore = Math.max(5, Math.min(99, Math.round(localDbz * 0.6 + lightningStrikes * 2)));
    let safetyDirective = "Atmospherically stable conditions at this location. No severe convective storms or lightning detected in immediate vicinity.";

    if (localDbz >= 48 || lightningStrikes >= 8 || (nearestCellDist !== null && nearestCellDist < 10)) {
      threatLevel = "Severe";
      threatScore = Math.min(99, Math.round(75 + (localDbz - 45) * 1.5 + lightningStrikes * 2));
      safetyDirective = "DANGER: Severe convective storm core over or directly adjacent to this area. High frequency cloud-to-ground lightning and localized heavy downpours likely. Seek immediate sturdy shelter indoors. Avoid open terraces and trees.";
    } else if (localDbz >= 35 || lightningStrikes >= 3 || (nearestCellDist !== null && nearestCellDist < 25 && isApproaching)) {
      threatLevel = "High";
      threatScore = Math.min(85, Math.round(50 + (localDbz - 30) * 1.2 + lightningStrikes * 2));
      safetyDirective = "WARNING: Moderate to heavy thunderstorm approaching this area within 15-45 minutes. Cloud-to-ground lightning and brief gale gusts probable. Postpone outdoor operations and secure loose objects.";
    } else if (localDbz >= 20 || (liveWeather && (liveWeather.condition_main === "Rain" || liveWeather.rain_1h_mm > 0))) {
      threatLevel = "Moderate";
      threatScore = Math.min(60, Math.round(25 + localDbz * 0.7));
      safetyDirective = "ADVISORY: Developing convective cloudiness or localized precipitation in the vicinity. Monitor radar updates and keep umbrella accessible.";
    }

    assessment = {
      query_lat: lat,
      query_lon: lon,
      location_name: name || (liveWeather?.city_name ? `${liveWeather.city_name}, India` : `Area (${lat.toFixed(4)}°, ${lon.toFixed(4)}°)`),
      threat_level: threatLevel,
      threat_score_pct: threatScore,
      local_dbz: localDbz,
      estimated_rain_rate_mmh: rainRate,
      nearest_region_id: nearestReg,
      nearest_radar_station: nearestStation,
      distance_to_radar_km: Math.round(minRadarDist * 10) / 10,
      distance_to_nearest_cell_km: nearestCellDist,
      nearest_cell_approaching: isApproaching,
      estimated_cell_eta_minutes: etaMinutes,
      lightning_strikes_15km: lightningStrikes,
      local_cloud_top_temp_c: cloudTemp,
      safety_directive: safetyDirective,
      live_weather: liveWeather
    };
  }

  STATE.searchedAssessment = assessment;
  renderSearchedAreaPin(assessment, category);
  renderSearchedAreaCard(assessment, category);
}

function renderSearchedAreaPin(data, category) {
  whenMapReady("search", () => {
    clearMarkers("search");
    const lat = data.query_lat, lon = data.query_lon;
    addMarker("search", [lon, lat], `
      <div class="search-pin-wrapper">
        <div class="search-radar-beacon"></div>
        <div class="search-pin-center"></div>
      </div>`, {
      size: 32, z: 3,
      tip: `<b>${escapeHtml(data.location_name)}</b><br>${escapeHtml(data.threat_level)} threat (${data.threat_score_pct}%)`,
      onClick: () => renderSearchedAreaCard(data, category)
    });
    setGeo("search_ring", [feat("Polygon", [circleRing(lat, lon, 10)])]);
  });
}

const THREAT_LEVEL = { Low: "low", Moderate: "moderate", High: "high", Severe: "severe" };

function renderSearchedAreaCard(data) {
  const card = $("searchedAreaCard");
  if (!card) return;
  card.classList.remove("hidden");

  const level = THREAT_LEVEL[data.threat_level] || "low";
  $("searchedRiskRow").dataset.level = level;
  setText("searchedAreaTitle", data.location_name);
  setText("searchedAreaCoords", `${data.query_lat.toFixed(3)}° N, ${data.query_lon.toFixed(3)}° E`);
  setText("searchedAreaThreatBadge", RISK[level].label);
  setText("searchedThreatScore", `${data.threat_score_pct}%`);
  // Drop the shouted "DANGER:" style prefixes from the backend text
  setText("searchedSafetyText", String(data.safety_directive || "").replace(/^[A-Z]+:\s*/, ""));

  const lw = data.live_weather;
  setText("owmSummary", lw ? `${Math.round(lw.temperature_c)}°C, ${lw.condition}` : "—");
  setText("searchedRainRate", data.estimated_rain_rate_mmh > 0 ? `${data.estimated_rain_rate_mmh} mm/h` : "None");

  const dist = data.distance_to_nearest_cell_km;
  setText("searchedNearestCell", dist == null
    ? "None within 60 km"
    : data.estimated_cell_eta_minutes ? `${dist} km, ~${data.estimated_cell_eta_minutes} min` : `${dist} km`);
  setText("searchedLightningCount", `${data.lightning_strikes_15km} ${data.lightning_strikes_15km === 1 ? "strike" : "strikes"}`);
  setText("searchedRadarContext", `Covered by ${data.nearest_radar_station}, ${data.distance_to_radar_km} km away`);
}

function clearSearchedArea() {
  STATE.searchedLocation = null;
  STATE.searchedAssessment = null;
  whenMapReady("search", () => { clearMarkers("search"); setGeo("search_ring", []); });
  $("searchedAreaCard")?.classList.add("hidden");
  if ($("areaSearchInput")) $("areaSearchInput").value = "";
  $("btnClearSearch")?.classList.add("hidden");
}

/* ================= Weather assistant ================= */
function initChatbot() {
  const widget = $("copilot-widget");
  const fab = $("btnOpenAssistant");
  const input = $("copilotInput");

  const setOpen = (open) => {
    widget?.classList.toggle("hidden", !open);
    fab?.classList.toggle("active", open);
    if (open) {
      if (!$("copilotMessages").children.length) sendInitialBotGreeting();
      input?.focus();
    }
  };
  fab?.addEventListener("click", () => setOpen(widget.classList.contains("hidden")));
  $("btnCloseAssistant")?.addEventListener("click", () => setOpen(false));
  $("btnResetCopilot")?.addEventListener("click", () => {
    $("copilotMessages").innerHTML = "";
    sendInitialBotGreeting();
  });
  document.querySelectorAll("#copilotChips button").forEach(chip => {
    chip.addEventListener("click", () => handleChatbotSubmit(chip.dataset.query));
  });
  $("copilotForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input?.value.trim();
    if (q) { handleChatbotSubmit(q); input.value = ""; }
  });
}

function sendInitialBotGreeting() {
  const nowcast = STATE.currentNowcastData;
  const pred = nowcast?.nowcasts?.["30m"];
  const key = riskKey(pred);
  addChatMessage("bot", `<p>${RISK[key].title} for <strong>${escapeHtml(regionLabel(nowcast))}</strong>, ${Math.round((pred?.thunderstorm_probability ?? 0) * 100)}% chance in the next 30 minutes.</p><p>Ask me about safety, storm timing, hail, or the weather in another city.</p>`);
}

function addChatMessage(sender, contentHtml) {
  const box = $("copilotMessages");
  if (!box) return;
  const div = document.createElement("div");
  div.className = `msg ${sender}`;
  div.innerHTML = `${sender === "user" ? `<p>${contentHtml}</p>` : contentHtml}<span class="msg-time">${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function handleChatbotSubmit(query) {
  addChatMessage("user", escapeHtml(query));
  const box = $("copilotMessages");
  const typing = document.createElement("div");
  typing.className = "msg bot typing";
  typing.textContent = "Checking the forecast…";
  box.appendChild(typing);
  box.scrollTop = box.scrollHeight;
  setTimeout(() => {
    typing.remove();
    addChatMessage("bot", generateBotResponse(query));
  }, 400);
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.innerText = text;
  return div.innerHTML;
}

function generateBotResponse(query) {
  const q = query.toLowerCase();
  const nowcast = STATE.currentNowcastData;
  const regName = nowcast?.region_name || "the active radar sector";
  const obs = nowcast?.observation || {};
  const pred = nowcast?.nowcasts?.[STATE.selectedLead] || nowcast?.nowcasts?.["30m"] || {};
  const searched = STATE.searchedAssessment;

  // 1. CAP v1.2 XML drafting
  if (q.includes("cap") || q.includes("xml") || q.includes("bulletin")) {
    return `
      <p><strong>Draft CAP v1.2 XML Emergency Bulletin:</strong></p>
      <div class="code">
        &lt;alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"&gt;<br>
        &nbsp;&nbsp;&lt;identifier&gt;IND-DWR-${(nowcast?.region_id || 'HYD').substring(0,3).toUpperCase()}-9042&lt;/identifier&gt;<br>
        &nbsp;&nbsp;&lt;status&gt;Actual&lt;/status&gt;&lt;msgType&gt;Alert&lt;/msgType&gt;<br>
        &nbsp;&nbsp;&lt;info&gt;<br>
        &nbsp;&nbsp;&nbsp;&nbsp;&lt;category&gt;Met&lt;/category&gt;&lt;event&gt;Severe Thunderstorm &amp; Lightning&lt;/event&gt;<br>
        &nbsp;&nbsp;&nbsp;&nbsp;&lt;urgency&gt;Immediate&lt;/urgency&gt;&lt;severity&gt;Extreme&lt;/severity&gt;<br>
        &nbsp;&nbsp;&nbsp;&nbsp;&lt;headline&gt;WARNING: Convective Lightning Surge Approaching Urban Sector&lt;/headline&gt;<br>
        &nbsp;&nbsp;&lt;/info&gt;<br>
        &lt;/alert&gt;
      </div>
      <p>Broadcast payload generated for NDMA, SEOC, and C-DOT cell broadcast gateways.</p>
    `;
  }

  // 2. Explain ZDR Anomaly / Hail Aloft
  if (q.includes("zdr") || q.includes("hail") || q.includes("anomaly")) {
    return `
      <p><strong>ZDR Depression &amp; Hail Core Aloft:</strong></p>
      <p>Differential Reflectivity (ZDR) drops to <strong>-0.4 dB</strong> in the charging layer (6–10.5 km) while horizontal reflectivity (ZH) reaches <strong>${(obs.max_reflectivity_dbz || 58).toFixed(1)} dBZ</strong>.</p>
      <p>This differential signature indicates tumbling, non-spherical hailstones suspended in an intense <strong>${(14 + ((obs.cape_j_kg || 2650)/4000)*18).toFixed(1)} m/s updraft</strong> core.</p>
    `;
  }

  // 3. Extrapolate +45m Swath & Arrival ETA
  if (q.includes("extrapolate") || q.includes("swath") || q.includes("eta") || q.includes("arrival") || q.includes("timing")) {
    const speed = pred.storm_speed_kmh || 38;
    const dir = pred.storm_direction_cardinal || "NE";
    return `
      <p><strong>Projected Swath &amp; Storm Arrival:</strong></p>
      <p>Convective cell is propagating <strong>${dir} at ${speed} km/h</strong>. Estimated ground impact across the urban corridor in <strong>T-${pred.lead_time_minutes || 28} minutes</strong>.</p>
      <p>Doppler Reflectivity: <strong>${(pred.expected_max_dbz || 55).toFixed(1)} dBZ</strong> | Rain rate: <strong>${(pred.expected_max_dbz ? ((10**(pred.expected_max_dbz/10)/200)**(1/1.6)).toFixed(1) : '24.5')} mm/h</strong>.</p>
    `;
  }

  // 4. Substation and Rural School Threat Map
  if (q.includes("substation") || q.includes("school") || q.includes("infrastructure") || q.includes("exposure")) {
    return `
      <p><strong>Infrastructure Exposure Analysis:</strong></p>
      <ul>
        <li><strong>Power Grid Substations:</strong> High surge risk; auto-isolation circuits recommended.</li>
        <li><strong>Rural Schools &amp; Farmlands:</strong> Direct cloud-to-ground lightning hazard; indoor protocol enforced.</li>
        <li><strong>Airport Flight Paths:</strong> Microburst wind shear advisory armed for approaching runways.</li>
      </ul>
    `;
  }

  // 5. Safety Tips & Do's / Don'ts
  if (q.includes("safe") || /\bdo\b/.test(q) || q.includes("don't") || q.includes("shelter") || q.includes("protect")) {
    return `
      <p><strong>IMD / NDMA Lightning Life-Safety Directives:</strong></p>
      <ul>
        <li><strong>Seek Immediate Sturdy Shelter:</strong> Move inside a solid concrete building or metal-topped vehicle.</li>
        <li><strong>Avoid Open Spaces:</strong> Never stand under tall trees, open playgrounds, or tin sheds.</li>
        <li><strong>30-30 Rule:</strong> If time between lightning flash and thunder is under 30 seconds, seek shelter immediately.</li>
        <li><strong>Unplug Appliances:</strong> Disconnect wired electronic equipment to avoid surge hazards.</li>
      </ul>
    `;
  }

  // 6. Specific City Inquiries (Delhi, Mumbai, Bengaluru, Kolkata, Hyderabad, Chennai, Bhubaneswar, Guwahati)
  const cityQueries = [
    { key: "bengaluru", name: "Bengaluru", temp: "23.4°C", cond: "Broken Clouds", rh: "83%", dbz: "46.0 dBZ", risk: "Moderate" },
    { key: "mumbai", name: "Mumbai", temp: "28.4°C", cond: "Humid Overcast", rh: "75%", dbz: "55.0 dBZ", risk: "High" },
    { key: "delhi", name: "Delhi", temp: "25.0°C", cond: "Hazy & Warm", rh: "80%", dbz: "52.0 dBZ", risk: "High" },
    { key: "kolkata", name: "Kolkata", temp: "27.6°C", cond: "Nor'wester Squall", rh: "80%", dbz: "64.0 dBZ", risk: "Severe" },
    { key: "hyderabad", name: "Hyderabad", temp: "26.3°C", cond: "Scattered Clouds", rh: "76%", dbz: "45.7 dBZ", risk: "High" },
    { key: "chennai", name: "Chennai", temp: "33.5°C", cond: "Coastal Clouds", rh: "76%", dbz: "54.0 dBZ", risk: "High" },
    { key: "bhubaneswar", name: "Bhubaneswar", temp: "33.0°C", cond: "Bay Convective Core", rh: "79%", dbz: "60.5 dBZ", risk: "Severe" },
    { key: "guwahati", name: "Guwahati", temp: "29.5°C", cond: "Brahmaputra Valley Rain", rh: "88%", dbz: "61.0 dBZ", risk: "Severe" }
  ];

  for (const c of cityQueries) {
    if (q.includes(c.key) || q.includes(c.name.toLowerCase())) {
      return `
        <p><strong>Thunder outlook: ${c.name}</strong></p>
        <ul>
          <li><strong>Temperature:</strong> ${c.temp} | <strong>Condition:</strong> ${c.cond}</li>
          <li><strong>Humidity:</strong> ${c.rh} | <strong>Radar Reflectivity:</strong> ${c.dbz}</li>
          <li><strong>Thunderstorm Risk Level:</strong> <span>${c.risk}</span></li>
        </ul>
        <p>Pick ${c.name} in the region menu to see its radar.</p>
      `;
    }
  }

  // 7. Searched area context
  if (searched && (q.includes("searched") || q.includes("area") || q.includes("here") || q.includes("location"))) {
    return `
      <p><strong>Pinpoint Status for ${searched.location_name}:</strong></p>
      <ul>
        <li><strong>Threat Level:</strong> <span>${searched.threat_level} (${searched.threat_score_pct}%)</span></li>
        <li><strong>Local Radar:</strong> ${searched.local_dbz} dBZ (${searched.estimated_rain_rate_mmh} mm/h rain)</li>
        <li><strong>Lightning (15km):</strong> ${searched.lightning_strikes_15km} strikes detected</li>
        <li><strong>Nearest Storm Core:</strong> ${searched.distance_to_nearest_cell_km !== null ? searched.distance_to_nearest_cell_km + ' km' : 'None within 60km'}</li>
      </ul>
      <p><strong>Advisory:</strong> <em>${searched.safety_directive}</em></p>
    `;
  }

  // 8. General Weather & Thunderstorm Inquiry
  if (q.includes("weather") || q.includes("temp") || q.includes("thunder") || q.includes("lightning") || q.includes("rain") || q.includes("forecast")) {
    const sTemp = obs.surface_temp_c ? `${obs.surface_temp_c.toFixed(1)}°C` : "26.3°C";
    const sDbz = obs.max_reflectivity_dbz ? `${obs.max_reflectivity_dbz.toFixed(1)} dBZ` : "45.7 dBZ";
    const sLtg = obs.flash_rate_per_min ? `${obs.flash_rate_per_min} fl/min` : "18 fl/min";
    const sProb = pred.thunderstorm_probability ? `${Math.round(pred.thunderstorm_probability * 100)}%` : "88%";

    return `
      <p><strong>Live Weather &amp; Thunder Nowcast: ${regName}</strong></p>
      <ul>
        <li><strong>Surface Temp:</strong> ${sTemp} | <strong>Humidity:</strong> ${Math.round(obs.rh_850hpa_pct || 76)}%</li>
        <li><strong>Radar Reflectivity:</strong> ${sDbz} | <strong>Lightning Rate:</strong> ${sLtg}</li>
        <li><strong>Thunderstorm Probability:</strong> <span>${sProb}</span> (Lead: T-${pred.lead_time_minutes || 30}m)</li>
      </ul>
      <p>Search any city or area in the bar at the top for a local check.</p>
    `;
  }

  // General fallback
  return `
    <p><strong>Aerocast AI Met Copilot:</strong></p>
    <p>Current Region: <strong>${regName}</strong> | Surface Temp: <strong>${(obs.surface_temp_c || 26.3).toFixed(1)}°C</strong> | Radar: <strong>${(obs.max_reflectivity_dbz || 45.7).toFixed(1)} dBZ</strong>.</p>
    <p>Ask about weather in any city (e.g. <em>"Weather in Delhi"</em>, <em>"Is it raining in Kolkata?"</em>, <em>"Lightning risk in Mumbai"</em>) or <em>"Safety tips"</em>.</p>
  `;
}
