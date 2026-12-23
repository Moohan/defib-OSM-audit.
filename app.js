/*
 * Defib Register ↔ OSM Survey
 * The workbook is parsed in-browser. Only the selected authority boundary is
 * sent to Nominatim/Overpass; register coordinates and rows are never uploaded.
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const state = {
    allRegister: [], register: [], osm: [], spatialHub: [], matches: [], registerOnly: [], osmOnly: [],
    authority: "", boundary: null, boundaryLayer: null, map: null,
    layers: {}, tab: "register-only", survey: {}, matchRadius: 30,
    registerById: new Map(), osmByKey: new Map(), spatialHubByKey: new Map(),
    spatialHubConfigured: false, spatialHubError: "",
  };

  const STORAGE_KEY = "defib-osm-survey-v1";
  const NOMINATIM_API = "/api/nominatim/search";
  const OVERPASS_API = "/api/overpass";
  const SPATIALHUB_API = "/api/spatialhub";
  const SPATIALHUB_STATUS_API = "/api/spatialhub/status";
  const SPATIALHUB_DATASET_URL = "https://data.spatialhub.scot/dataset/safety_features-is";

  const setStatus = (id, message, kind = "") => {
    const node = $(id);
    node.textContent = message;
    node.className = `status-line ${kind}`.trim();
  };

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));

  const clean = (value) => {
    const text = String(value ?? "").trim();
    return text === "NA" || text === "N/A" ? "" : text;
  };

  const numberValue = (value) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
    const parsed = Number(String(value ?? "").trim());
    return Number.isFinite(parsed) ? parsed : NaN;
  };

  function loadSurvey() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      state.survey = parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) { state.survey = {}; }
  }

  function saveSurvey() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.survey));
      return true;
    } catch (_) {
      setStatus("boundary-status", "Survey notes could not be saved in this browser. Export the survey CSV to keep a copy.", "error");
      return false;
    }
  }

  function normaliseRegisterRow(row, index) {
    const lat = numberValue(row.lat);
    const lon = numberValue(row.long);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    const id = clean(row.unique_identifier) || `row-${index + 2}`;
    const address = [row.address_line1, row.address_line2, row.address_line3, row.address_city, row.address_post_code]
      .map(clean).filter(Boolean).join(", ");
    return {
      id, lat, lon,
      name: clean(row.location_name) || clean(row.address_line1) || "Unnamed register location",
      address,
      postcode: clean(row.address_post_code),
      city: clean(row.address_city),
      authority: clean(row.ladnm),
      country: clean(row.country),
      availability: clean(row.defibrillators_availability),
      access: clean(row.defibrillators_access_type),
      county: clean(row.county),
      raw: row,
    };
  }

  async function loadWorkbook(file) {
    if (!window.XLSX) throw new Error("The Excel reader library did not load. Check your internet connection and reload the page.");
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: "array", cellDates: false, dense: false });
    let sheetName = workbook.SheetNames.find((name) => name === "data_extract_2026-12-01");
    if (!sheetName) sheetName = workbook.SheetNames.find((name) => {
      const sheet = workbook.Sheets[name];
      const headers = (XLSX.utils.sheet_to_json(sheet, { header: 1, range: 0, raw: true, defval: "" })[0] || []).map((v) => String(v).trim().toLowerCase());
      return ["unique_identifier", "ladnm", "lat", "long", "defibrillators_access_type"].every((h) => headers.includes(h));
    });
    if (!sheetName) throw new Error("No worksheet with the expected defibrillator register columns was found.");

    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "", raw: true });
    if (!rows.length) throw new Error("The selected worksheet contains no data rows.");
    const first = rows[0];
    const required = ["unique_identifier", "ladnm", "lat", "long", "defibrillators_availability", "defibrillators_access_type"];
    const missing = required.filter((field) => !(field in first));
    if (missing.length) throw new Error(`Missing required columns: ${missing.join(", ")}`);

    const valid = [];
    let invalid = 0;
    rows.forEach((row, index) => {
      const parsed = normaliseRegisterRow(row, index);
      if (parsed && parsed.authority) valid.push(parsed);
      else invalid += 1;
    });
    if (!valid.length) throw new Error("No rows with valid coordinates and local-authority values were found.");

    state.allRegister = valid;
    state.register = valid;
    state.registerById = new Map(valid.map((record) => [record.id, record]));
    state.osm = [];
    state.spatialHub = [];
    state.matches = [];
    state.registerOnly = [];
    state.osmOnly = [];
    state.authority = "";
    state.boundary = null;

    const authorities = [...new Set(valid.map((row) => row.authority))].sort((a, b) => a.localeCompare(b, "en-GB"));
    const select = $("authority-select");
    select.innerHTML = '<option value="">Choose a local authority…</option>' + authorities.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
    select.disabled = false;
    $("find-boundary").disabled = false;
    $("file-label").textContent = file.name;
    setStatus("workbook-status", `${valid.length.toLocaleString("en-GB")} usable records across ${authorities.length.toLocaleString("en-GB")} local authorities${invalid ? ` · ${invalid.toLocaleString("en-GB")} rows excluded` : ""}.`, "success");
    setStatus("boundary-status", "Choose a local authority, then find its boundary and load OSM.");
    $("results-section").classList.add("hidden");
  }

  function boundsFromNominatim(item) {
    // Nominatim returns [south, north, west, east].
    const box = (item.boundingbox || []).map(Number);
    if (box.length !== 4 || box.some((n) => !Number.isFinite(n))) return null;
    return { south: box[0], north: box[1], west: box[2], east: box[3] };
  }

  async function findAuthorityBoundary(authority) {
    const cacheKey = `defib-osm-boundary-${authority.toLowerCase()}`;
    try {
      const cached = JSON.parse(sessionStorage.getItem(cacheKey) || "null");
      if (cached && cached.osm_type && cached.osm_id && cached.geojson) return cached;
    } catch (_) { /* no cached boundary */ }

    const url = new URL(NOMINATIM_API, window.location.href);
    url.searchParams.set("authority", authority);
    const response = await fetch(url.toString(), { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Boundary search failed (${response.status}). Try again later.`);
    const results = await response.json();
    const candidates = results.filter((item) => item.osm_type && item.osm_id && item.boundingbox && (item.class === "boundary" || item.type === "administrative"));
    const chosen = candidates.find((item) => item.class === "boundary" && item.type === "administrative") || candidates[0];
    if (!chosen) throw new Error("No OSM administrative boundary was found for that local authority. Try again or use a more specific authority name.");

    const bounds = boundsFromNominatim(chosen);
    if (!bounds) throw new Error("The selected boundary did not include usable map bounds.");
    let geojson = chosen.geojson || null;
    if (!geojson) {
      // Fall back to the returned bounding rectangle, and label it as approximate.
      geojson = { type: "Polygon", coordinates: [[[bounds.west, bounds.south], [bounds.east, bounds.south], [bounds.east, bounds.north], [bounds.west, bounds.north], [bounds.west, bounds.south]]] };
    }
    const boundary = {
      osm_type: chosen.osm_type,
      osm_id: Number(chosen.osm_id),
      display_name: chosen.display_name || authority,
      bounds, geojson,
      approximate: !chosen.geojson,
    };
    try { sessionStorage.setItem(cacheKey, JSON.stringify(boundary)); } catch (_) { /* cache is optional */ }
    return boundary;
  }

  function overpassAreaId(boundary) {
    if (boundary.osm_type === "relation") return 3600000000 + boundary.osm_id;
    if (boundary.osm_type === "way") return 2400000000 + boundary.osm_id;
    throw new Error("The selected OSM boundary is not an area relation or closed way.");
  }

  function buildOverpassQuery(areaId, includeLegacy) {
    const legacy = includeLegacy ? `\n  nwr["emergency"="aed"](area.searchArea);\n  nwr["medical"="aed"](area.searchArea);` : "";
    return `[out:json][timeout:60];\narea(${areaId})->.searchArea;\n(\n  nwr["emergency"="defibrillator"](area.searchArea);${legacy}\n);\nout center tags;`;
  }

  async function queryOverpass(query) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const response = await fetch(OVERPASS_API, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", Accept: "application/json" },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });
      if (!response.ok) {
        const retryAfter = response.headers.get("Retry-After");
        const retryMessage = retryAfter ? ` Please retry after ${retryAfter} seconds.` : "";
        throw new Error(`Overpass returned ${response.status}.${retryMessage}`);
      }
      const data = await response.json();
      if (!Array.isArray(data.elements)) throw new Error("The Overpass response was not in the expected format.");
      return data;
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("The OSM query timed out. Try again later; avoid repeatedly submitting the same area.");
      throw new Error(`Could not retrieve OSM data. ${error?.message || "Please try again later."}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  function pointInRing(point, ring) {
    const [x, y] = point;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const intersects = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-15) + xi);
      if (intersects) inside = !inside;
    }
    return inside;
  }

  function pointInPolygon(point, polygonCoordinates) {
    if (!polygonCoordinates?.length || !pointInRing(point, polygonCoordinates[0])) return false;
    for (let i = 1; i < polygonCoordinates.length; i++) if (pointInRing(point, polygonCoordinates[i])) return false;
    return true;
  }

  function pointInGeometry(lon, lat, geometry) {
    if (!geometry) return true;
    const point = [lon, lat];
    if (geometry.type === "Polygon") return pointInPolygon(point, geometry.coordinates);
    if (geometry.type === "MultiPolygon") return geometry.coordinates.some((polygon) => pointInPolygon(point, polygon));
    return true;
  }

  function osmCoordinates(element) {
    if (Number.isFinite(element.lat) && Number.isFinite(element.lon)) return { lat: element.lat, lon: element.lon };
    if (element.center && Number.isFinite(element.center.lat) && Number.isFinite(element.center.lon)) return { lat: element.center.lat, lon: element.center.lon };
    return null;
  }

  function normaliseOsmElement(element, boundary) {
    const coords = osmCoordinates(element);
    if (!coords || !pointInGeometry(coords.lon, coords.lat, boundary.geojson)) return null;
    const tags = element.tags || {};
    const isLegacy = tags.emergency === "aed" || tags.medical === "aed";
    const type = element.type;
    const id = Number(element.id);
    return {
      key: `${type}/${id}`, type, id,
      lat: coords.lat, lon: coords.lon, tags,
      name: clean(tags.name) || clean(tags.operator) || "Unnamed OSM defibrillator",
      access: clean(tags.access),
      openingHours: clean(tags.opening_hours),
      location: clean(tags["defibrillator:location"]),
      legacy: isLegacy,
      url: `https://www.openstreetmap.org/${type}/${id}`,
    };
  }

  function normaliseSpatialHubFeature(feature, boundary, authority, index) {
    const properties = feature && feature.properties ? feature.properties : {};
    if (clean(properties.category).toLowerCase() !== "defibrillator") return null;

    const coordinates = feature && feature.geometry ? feature.geometry.coordinates : null;
    if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
    const lon = numberValue(coordinates[0]);
    const lat = numberValue(coordinates[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
        lat < -90 || lat > 90 || lon < -180 || lon > 180 ||
        !pointInGeometry(lon, lat, boundary.geojson)) return null;

    const localAuthority = clean(properties.local_authority);
    if (localAuthority && localAuthority.toLowerCase() !== authority.toLowerCase()) return null;

    const featureId = clean(properties.feature_id);
    const sourceId = clean(properties.sh_src_id);
    const sourceFile = clean(properties.sh_src);
    const serviceId = clean(feature.id);
    const key = [localAuthority, featureId, sourceFile, sourceId, serviceId || index].join("|");
    const address = clean(properties.address);
    return {
      key: key, lat: lat, lon: lon, authority: localAuthority || authority,
      name: address || (featureId ? "Spatial Hub feature " + featureId : "Unnamed Spatial Hub defibrillator"),
      featureId: featureId, sourceId: sourceId, sourceFile: sourceFile,
      laCode: clean(properties.la_s_code), uprn: clean(properties.uprn),
      address: address, notes: clean(properties.notes),
      uploaded: clean(properties.sh_date_uploaded), serviceId: serviceId
    };
  }

  async function updateSpatialHubStatus() {
    try {
      const response = await fetch(SPATIALHUB_STATUS_API, { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error("Status check failed (" + response.status + ").");
      const data = await response.json();
      state.spatialHubConfigured = Boolean(data.configured);
      setStatus("spatialhub-status",
        data.configured
          ? "Your Spatial Hub key is configured locally. The key is not sent to this browser."
          : "Not configured. Add your own Spatial Hub AuthKey to spatialhub_authkey.txt beside server.py.",
        data.configured ? "success" : "");
    } catch (error) {
      state.spatialHubConfigured = false;
      setStatus("spatialhub-status", "Could not check local Spatial Hub configuration: " + error.message, "error");
    }
  }

  async function querySpatialHub(authority) {
    const response = await fetch(SPATIALHUB_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/geo+json, application/json" },
      body: JSON.stringify({ authority: authority })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Spatial Hub returned " + response.status + ".");
    if (payload.type !== "FeatureCollection" || !Array.isArray(payload.features)) {
      throw new Error("Spatial Hub returned data in an unexpected format.");
    }
    return payload;
  }

  const toRad = (value) => value * Math.PI / 180;
  function distanceMetres(a, b) {
    const earth = 6371008.8;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 2 * earth * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function matchLocations(register, osm, radius) {
    // Grid-index OSM points to avoid comparing every register record with every OSM point.
    const centreLat = register.length ? register.reduce((sum, r) => sum + r.lat, 0) / register.length : 54;
    const latStep = radius / 111320;
    const lonStep = radius / (111320 * Math.max(0.15, Math.cos(toRad(centreLat))));
    const grid = new Map();
    const cellKey = (lat, lon) => `${Math.floor(lat / latStep)}:${Math.floor(lon / lonStep)}`;
    osm.forEach((point, index) => {
      const key = cellKey(point.lat, point.lon);
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(index);
    });

    const edges = [];
    const registerCandidateCounts = new Array(register.length).fill(0);
    const osmCandidateCounts = new Array(osm.length).fill(0);
    const nearestByRegister = new Array(register.length).fill(null);
    register.forEach((record, ri) => {
      const y = Math.floor(record.lat / latStep);
      const x = Math.floor(record.lon / lonStep);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const candidates = grid.get(`${y + dy}:${x + dx}`) || [];
        candidates.forEach((oi) => {
          const distance = distanceMetres(record, osm[oi]);
          if (distance <= radius) {
            edges.push({ ri, oi, distance });
            registerCandidateCounts[ri] += 1;
            osmCandidateCounts[oi] += 1;
            if (!nearestByRegister[ri] || distance < nearestByRegister[ri].distance) nearestByRegister[ri] = { oi, distance };
          }
        });
      }
    });

    edges.sort((a, b) => a.distance - b.distance || a.ri - b.ri || a.oi - b.oi);
    const usedRegister = new Set();
    const usedOsm = new Set();
    const matches = [];
    for (const edge of edges) {
      if (usedRegister.has(edge.ri) || usedOsm.has(edge.oi)) continue;
      usedRegister.add(edge.ri);
      usedOsm.add(edge.oi);
      const ambiguous = registerCandidateCounts[edge.ri] > 1 || osmCandidateCounts[edge.oi] > 1;
      matches.push({
        register: register[edge.ri], osm: osm[edge.oi], distance: edge.distance,
        ambiguous,
        candidateCount: Math.max(registerCandidateCounts[edge.ri], osmCandidateCounts[edge.oi]),
      });
    }
    const registerOnly = register.filter((_, index) => !usedRegister.has(index));
    const osmOnly = osm.filter((_, index) => !usedOsm.has(index));
    return { matches, registerOnly, osmOnly };
  }

  function resetMap() {
    if (!state.map) {
      state.map = L.map("map", { preferCanvas: true }).setView([55.8, -4.1], 6);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(state.map);
    }
    Object.values(state.layers).forEach((layer) => {
      if (state.map.hasLayer(layer)) state.map.removeLayer(layer);
    });
    state.layers = {};
    if (state.boundaryLayer) state.map.removeLayer(state.boundaryLayer);
  }

  function makeMarkerLayer() {
    // Circle markers are rendered on the canvas; native layer groups keep this
    // compatible with Leaflet CircleMarker (which is not an L.Marker).
    return L.layerGroup();
  }

  function popupRegister(record, match) {
    const tags = [record.access, record.availability].filter(Boolean).join(" · ");
    const matchText = match ? `Possible match: ${escapeHtml(match.osm.name)} (${match.distance.toFixed(1)} m)` : "No OSM match within the selected distance";
    return `<strong>${escapeHtml(record.name)}</strong><br>${escapeHtml(record.address || record.authority)}<br>${escapeHtml(tags)}<br><small>${matchText}</small>`;
  }

  function popupOsm(point, match) {
    const tagText = [point.tags.access ? `access=${point.tags.access}` : "", point.tags.opening_hours ? `opening_hours=${point.tags.opening_hours}` : "", point.location].filter(Boolean).map(escapeHtml).join("<br>");
    const matchText = match ? `Possible register match: ${escapeHtml(match.register.name)} (${match.distance.toFixed(1)} m)` : "No register match within the selected distance";
    return `<strong>${escapeHtml(point.name)}</strong><br>${tagText ? `${tagText}<br>` : ""}<small>${matchText}</small><br><a href="${point.url}" target="_blank" rel="noopener noreferrer">Open OSM object ↗</a>`;
  }

  function drawMap() {
    resetMap();
    state.layers.registerOnly = makeMarkerLayer();
    state.layers.osmOnly = makeMarkerLayer();
    state.layers.registerMatched = makeMarkerLayer();
    state.layers.osmMatched = makeMarkerLayer();
    state.layers.spatialHub = makeMarkerLayer();
    state.layers.links = L.layerGroup();

    const matchByRegister = new Map(state.matches.map((m) => [m.register.id, m]));
    const matchByOsm = new Map(state.matches.map((m) => [m.osm.key, m]));

    for (const record of state.register) {
      const match = matchByRegister.get(record.id);
      const marker = L.circleMarker([record.lat, record.lon], {
        radius: match ? 6 : 7,
        color: match ? "#247b59" : "#c4473a",
        fillColor: match ? "#48a678" : "#df6b5e",
        fillOpacity: .88,
        weight: 1.5,
      }).bindPopup(popupRegister(record, match));
      marker.on("click", () => selectRecord(record.id));
      (match ? state.layers.registerMatched : state.layers.registerOnly).addLayer(marker);
    }

    for (const point of state.osm) {
      const match = matchByOsm.get(point.key);
      const marker = L.circleMarker([point.lat, point.lon], {
        radius: match ? 5 : 7,
        color: match ? "#247b59" : "#176b9b",
        fillColor: match ? "#48a678" : "#39a2d0",
        fillOpacity: .9,
        weight: 1.5,
      }).bindPopup(popupOsm(point, match));
      (match ? state.layers.osmMatched : state.layers.osmOnly).addLayer(marker);
    }

    for (const point of state.spatialHub) {
      const detail = [
        point.authority,
        point.featureId ? "Council feature ID " + point.featureId : "",
        point.uprn ? "UPRN " + point.uprn : "",
        point.notes,
        point.uploaded ? "Uploaded " + point.uploaded : ""
      ].filter(Boolean).map(escapeHtml).join("<br>");
      const marker = L.circleMarker([point.lat, point.lon], {
        radius: 7, color: "#68439a", fillColor: "#9a78c5",
        fillOpacity: .92, weight: 1.5
      }).bindPopup("<strong>" + escapeHtml(point.name) + "</strong><br>" + detail +
        "<br><small>Spatial Hub Scotland · separate source, not matched automatically</small>");
      marker.on("click", () => selectRecord("spatialhub:" + point.key));
      state.layers.spatialHub.addLayer(marker);
    }

    if ($("show-links").checked) {
      for (const match of state.matches) {
        state.layers.links.addLayer(L.polyline(
          [[match.register.lat, match.register.lon], [match.osm.lat, match.osm.lon]],
          { color: "#5e7888", weight: 1, opacity: .62, dashArray: "4 5" },
        ));
      }
    }

    state.boundaryLayer = L.geoJSON(state.boundary.geojson, { style: { color: "#2b6c8c", weight: 2, opacity: .72, fillOpacity: .025, dashArray: "5 5" } }).addTo(state.map);
    Object.values(state.layers).forEach((layer) => layer.addTo(state.map));
    const bounds = state.boundaryLayer.getBounds();
    if (bounds.isValid()) state.map.fitBounds(bounds.pad(.035));
    setTimeout(() => state.map.invalidateSize(), 80);
  }

  function getSurvey(recordId) {
    return state.survey[recordId] || { status: "Not visited", notes: "" };
  }

  const SURVEY_STATUSES = [
    "Not visited", "Visited · found", "Visited · not found", "Access restricted",
    "Location uncertain", "Details need correction", "Not a defibrillator",
  ];

  function registerCard(record, match, kind) {
    const survey = getSurvey(record.id);
    const address = record.address || record.authority;
    const tags = [record.access || "Access not stated", record.availability || "Availability not stated"].filter(Boolean);
    const matchDetail = match ? `${match.distance.toFixed(1)} m from ${match.osm.name}` : "No OSM match within threshold";
    const ambiguity = match?.ambiguous ? '<span class="pill pill-ambiguous">Competing candidates</span>' : "";
    const accessPill = record.access.toLowerCase().includes("public") ? "pill-public" : "pill-restricted";
    const matchPill = match ? '<span class="pill pill-match">Possible match</span>' : '<span class="pill">No nearby OSM point</span>';
    return `<article class="record-card" data-record-id="${escapeHtml(record.id)}">
      <div class="record-top"><div><div class="record-title">${escapeHtml(record.name)}</div><div class="record-subtitle">${escapeHtml(address)}</div></div></div>
      <div class="record-meta"><span class="pill ${accessPill}">${escapeHtml(tags[0])}</span>${tags[1] ? `<span class="pill">${escapeHtml(tags[1])}</span>` : ""}${matchPill}${ambiguity}</div>
      <div class="record-subtitle">${escapeHtml(matchDetail)} · ${escapeHtml(record.id)}</div>
      <div class="survey-controls">
        <select aria-label="Survey status for ${escapeHtml(record.name)}" data-survey-status="${escapeHtml(record.id)}">${SURVEY_STATUSES.map((status) => `<option ${survey.status === status ? "selected" : ""}>${escapeHtml(status)}</option>`).join("")}</select>
        <textarea aria-label="Survey notes for ${escapeHtml(record.name)}" data-survey-notes="${escapeHtml(record.id)}" placeholder="Field notes…">${escapeHtml(survey.notes)}</textarea>
      </div>
      <div class="record-actions"><button class="tiny-button" data-zoom-register="${escapeHtml(record.id)}">Show on map</button>${match ? `<a class="small-link" href="${match.osm.url}" target="_blank" rel="noopener noreferrer">Matched OSM object ↗</a>` : ""}</div>
    </article>`;
  }

  function osmCard(point, match) {
    const tags = [point.tags.access ? `access=${point.tags.access}` : "access not stated", point.tags.opening_hours ? `opening_hours=${point.tags.opening_hours}` : ""].filter(Boolean).join(" · ");
    const surveyKey = `osm:${point.key}`;
    const survey = getSurvey(surveyKey);
    return `<article class="record-card">
      <div class="record-title">${escapeHtml(point.name)}</div>
      <div class="record-subtitle">${escapeHtml(tags)}${point.legacy ? " · legacy tag" : ""}</div>
      <div class="record-subtitle">${match ? `${match.distance.toFixed(1)} m from ${escapeHtml(match.register.name)}` : "No register match within threshold"}</div>
      <div class="survey-controls">
        <select aria-label="Survey status for ${escapeHtml(point.name)}" data-survey-status="${escapeHtml(surveyKey)}">${SURVEY_STATUSES.map((status) => `<option ${survey.status === status ? "selected" : ""}>${escapeHtml(status)}</option>`).join("")}</select>
        <textarea aria-label="Survey notes for ${escapeHtml(point.name)}" data-survey-notes="${escapeHtml(surveyKey)}" placeholder="Field notes…">${escapeHtml(survey.notes)}</textarea>
      </div>
      <div class="record-actions"><button class="tiny-button" data-zoom-osm="${escapeHtml(point.key)}">Show on map</button><a class="small-link" href="${point.url}" target="_blank" rel="noopener noreferrer">Open OSM object ↗</a></div>
    </article>`;
  }

  function spatialHubCard(point) {
    const surveyKey = "spatialhub:" + point.key;
    const survey = getSurvey(surveyKey);
    const details = [
      point.authority,
      point.featureId ? "Council feature ID: " + point.featureId : "",
      point.uprn ? "UPRN: " + point.uprn : "",
      point.uploaded ? "Uploaded: " + point.uploaded : "",
      point.notes
    ].filter(Boolean).join(" · ");
    return '<article class="record-card" data-record-id="' + escapeHtml(surveyKey) + '">' +
      '<div class="record-title">' + escapeHtml(point.name) + '</div>' +
      '<div class="record-subtitle">' + escapeHtml(details) + '</div>' +
      '<div class="record-subtitle">Spatial Hub Scotland · not automatically matched to the register or OSM</div>' +
      '<div class="survey-controls">' +
      '<select aria-label="Survey status for ' + escapeHtml(point.name) + '" data-survey-status="' + escapeHtml(surveyKey) + '">' +
      SURVEY_STATUSES.map((status) => '<option ' + (survey.status === status ? "selected" : "") + '>' + escapeHtml(status) + '</option>').join("") +
      '</select><textarea aria-label="Survey notes for ' + escapeHtml(point.name) + '" data-survey-notes="' + escapeHtml(surveyKey) + '" placeholder="Field notes…">' +
      escapeHtml(survey.notes) + '</textarea></div>' +
      '<div class="record-actions"><button class="tiny-button" data-zoom-spatialhub="' + escapeHtml(point.key) + '">Show on map</button>' +
      '<a class="small-link" href="' + SPATIALHUB_DATASET_URL + '" target="_blank" rel="noopener noreferrer">Open source dataset ↗</a></div></article>';
  }

  function getActiveEntries() {
    const search = $("record-search").value.trim().toLowerCase();
    if (state.tab === "register-only") {
      return state.registerOnly.map((record) => ({ record, match: null })).filter(({ record }) => searchMatch(search, [record.name, record.address, record.postcode, record.id]));
    }
    if (state.tab === "matched") {
      return state.matches.map((match) => ({ record: match.register, match })).filter(({ record, match }) => searchMatch(search, [record.name, record.address, record.postcode, record.id, match.osm.name]));
    }
    if (state.tab === "spatial-hub") {
      return state.spatialHub.filter((point) => searchMatch(search, [point.name, point.authority, point.featureId, point.uprn, point.address, point.notes, point.uploaded]));
    }
    return state.osmOnly.filter((point) => searchMatch(search, [point.name, point.tags.name, point.tags.operator, point.key, point.location]));
  }

  function searchMatch(search, values) {
    return !search || values.some((value) => String(value || "").toLowerCase().includes(search));
  }

  function renderRecords() {
    const list = $("record-list");
    const entries = getActiveEntries();
    if (!entries.length) {
      list.innerHTML = '<div class="empty-state">No records in this category match the search.</div>';
      return;
    }
    list.innerHTML = state.tab === "osm-only"
      ? entries.map((point) => osmCard(point, null)).join("")
      : state.tab === "spatial-hub"
        ? entries.map((point) => spatialHubCard(point)).join("")
        : entries.map(({ record, match }) => registerCard(record, match, state.tab)).join("");
  }

  function renderResults() {
    $("results-section").classList.remove("hidden");
    $("results-title").textContent = state.authority;
    $("results-subtitle").textContent = `${state.register.length.toLocaleString("en-GB")} register records in the selected area · ${state.boundary.approximate ? "approximate search boundary" : "OSM administrative boundary"} · ${state.matchRadius} m match threshold`;
    $("kpi-register").textContent = state.register.length.toLocaleString("en-GB");
    $("kpi-osm").textContent = state.osm.length.toLocaleString("en-GB");
    $("kpi-matched").textContent = state.matches.length.toLocaleString("en-GB");
    $("kpi-register-only").textContent = state.registerOnly.length.toLocaleString("en-GB");
    $("kpi-osm-only").textContent = state.osmOnly.length.toLocaleString("en-GB");
    $("tab-register-count").textContent = state.registerOnly.length.toLocaleString("en-GB");
    $("tab-osm-count").textContent = state.osmOnly.length.toLocaleString("en-GB");
    $("tab-matched-count").textContent = state.matches.length.toLocaleString("en-GB");
    $("kpi-spatialhub").textContent = state.spatialHub.length.toLocaleString("en-GB");
    $("tab-spatialhub-count").textContent = state.spatialHub.length.toLocaleString("en-GB");
    $("export-unmatched").disabled = state.registerOnly.length === 0;
    $("export-survey").disabled = state.register.length + state.osm.length + state.spatialHub.length === 0;
    renderRecords();
    drawMap();
  }

  async function runComparison() {
    const authority = $("authority-select").value;
    if (!authority) {
      setStatus("boundary-status", "Choose a local authority first.", "error");
      return;
    }
    const radius = numberValue($("distance-threshold").value);
    if (!Number.isFinite(radius) || radius < 5 || radius > 250) {
      setStatus("boundary-status", "Set a match distance between 5 and 250 metres.", "error");
      return;
    }
    state.matchRadius = radius;
    const button = $("find-boundary");
    button.disabled = true;
    button.textContent = "Loading boundary and sources…";
    state.spatialHubError = "";
    try {
      setStatus("boundary-status", "Finding the OSM boundary for " + authority + "…");
      const boundary = await findAuthorityBoundary(authority);
      state.boundary = boundary;
      setStatus("boundary-status", "Querying OSM for mapped defibrillators. This may take a little while for large authorities…");
      const areaId = overpassAreaId(boundary);
      const query = buildOverpassQuery(areaId, $("include-legacy").checked);
      const data = await queryOverpass(query);
      const osm = data.elements.map((element) => normaliseOsmElement(element, boundary)).filter(Boolean);

      let spatialHub = [];
      if (!$("include-spatialhub").checked) {
        setStatus("spatialhub-status", "Spatial Hub layer not requested for this comparison.");
      } else if (!state.spatialHubConfigured) {
        setStatus("spatialhub-status", "Not loaded: add your own Spatial Hub AuthKey to spatialhub_authkey.txt beside server.py.", "error");
        state.spatialHubError = "Spatial Hub not configured";
      } else {
        setStatus("spatialhub-status", "Loading Spatial Hub Scotland defibrillators for " + authority + "…");
        try {
          const hubData = await querySpatialHub(authority);
          spatialHub = hubData.features.map((feature, index) =>
            normaliseSpatialHubFeature(feature, boundary, authority, index)
          ).filter(Boolean);
          const sourceDate = hubData.source_last_updated || "date not supplied by service";
          setStatus("spatialhub-status",
            "Loaded " + spatialHub.length.toLocaleString("en-GB") +
            " defibrillator features from Spatial Hub Scotland · dataset updated " + sourceDate +
            ". Council coverage is incomplete.",
            "success");
        } catch (error) {
          state.spatialHubError = error.message || "Spatial Hub request failed";
          setStatus("spatialhub-status", "Spatial Hub could not be loaded: " + state.spatialHubError + ". OSM/register comparison is still available.", "error");
        }
      }

      const register = state.allRegister.filter((record) =>
        record.authority === authority && pointInGeometry(record.lon, record.lat, boundary.geojson)
      );
      const result = matchLocations(register, osm, radius);
      state.authority = authority;
      state.register = register;
      state.osm = osm;
      state.spatialHub = spatialHub;
      state.matches = result.matches;
      state.registerOnly = result.registerOnly;
      state.osmOnly = result.osmOnly;
      state.registerById = new Map(register.map((record) => [record.id, record]));
      state.osmByKey = new Map(osm.map((point) => [point.key, point]));
      state.spatialHubByKey = new Map(spatialHub.map((point) => [point.key, point]));
      renderResults();
      const legacyCount = osm.filter((point) => point.legacy).length;
      const hubSummary = $("include-spatialhub").checked
        ? " · " + spatialHub.length.toLocaleString("en-GB") + " Spatial Hub AEDs" +
          (state.spatialHubError ? " (not available)" : "")
        : "";
      setStatus("boundary-status",
        "Loaded " + osm.length.toLocaleString("en-GB") + " OSM points · " +
        data.elements.length.toLocaleString("en-GB") + " OSM source features · " +
        result.matches.length.toLocaleString("en-GB") + " possible register/OSM matches." +
        (legacyCount ? " " + legacyCount + " legacy-tagged." : "") + hubSummary,
        "success");
    } catch (error) {
      setStatus("boundary-status", error.message || "The comparison could not be completed.", "error");
    } finally {
      button.disabled = false;
      button.textContent = "Find boundary and load selected sources";
    }
  }

  function selectRecord(recordId) {
    if (String(recordId).startsWith("spatialhub:") && state.tab !== "spatial-hub") {
      state.tab = "spatial-hub";
      document.querySelectorAll(".tab").forEach((tab) => {
        const active = tab.dataset.tab === state.tab;
        tab.classList.toggle("active", active);
        tab.setAttribute("aria-selected", active ? "true" : "false");
      });
      renderRecords();
    }
    const card = document.querySelector(`[data-record-id="${CSS.escape(recordId)}"]`);
    if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function zoomToRegister(recordId) {
    const record = state.registerById.get(recordId);
    if (!record) return;
    state.map.setView([record.lat, record.lon], Math.max(17, state.map.getZoom()));
    const match = state.matches.find((item) => item.register.id === recordId);
    const markerLayer = match ? state.layers.registerMatched : state.layers.registerOnly;
    markerLayer.eachLayer((marker) => {
      const latlng = marker.getLatLng();
      if (Math.abs(latlng.lat - record.lat) < 1e-8 && Math.abs(latlng.lng - record.lon) < 1e-8) marker.openPopup();
    });
  }

  function zoomToOsm(key) {
    const point = state.osmByKey.get(key);
    if (!point) return;
    state.map.setView([point.lat, point.lon], Math.max(17, state.map.getZoom()));
    const match = state.matches.find((item) => item.osm.key === key);
    const markerLayer = match ? state.layers.osmMatched : state.layers.osmOnly;
    markerLayer.eachLayer((marker) => {
      const latlng = marker.getLatLng();
      if (Math.abs(latlng.lat - point.lat) < 1e-8 && Math.abs(latlng.lng - point.lon) < 1e-8) marker.openPopup();
    });
  }

  function zoomToSpatialHub(key) {
    const point = state.spatialHubByKey.get(key);
    if (!point) return;
    state.map.setView([point.lat, point.lon], Math.max(17, state.map.getZoom()));
    state.layers.spatialHub.eachLayer((marker) => {
      const latlng = marker.getLatLng();
      if (Math.abs(latlng.lat - point.lat) < 1e-8 && Math.abs(latlng.lng - point.lon) < 1e-8) marker.openPopup();
    });
  }

  function updateSurveyStatus(id, status) {
    state.survey[id] = { ...getSurvey(id), status };
    saveSurvey();
  }

  function updateSurveyNotes(id, notes) {
    state.survey[id] = { ...getSurvey(id), notes };
    saveSurvey();
  }

  function csvCell(value) {
    const text = String(value ?? "");
    return `"${text.replace(/"/g, '""')}"`;
  }

  function downloadCsv(filename, rows) {
    if (!rows.length) return;
    const headers = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const csv = [headers.map(csvCell).join(","), ...rows.map((row) => headers.map((header) => csvCell(row[header])).join(","))].join("\r\n");
    const blob = new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  function exportRegisterGaps() {
    const rows = state.registerOnly.map((record) => ({
      unique_identifier: record.id, location_name: record.name, address: record.address,
      postcode: record.postcode, local_authority: record.authority,
      access: record.access, availability: record.availability,
      latitude: record.lat, longitude: record.lon,
      survey_status: getSurvey(record.id).status, survey_notes: getSurvey(record.id).notes,
    }));
    downloadCsv(`defib-register-gaps-${slug(state.authority)}.csv`, rows);
  }

  function exportSurvey() {
    const matchByRegister = new Map(state.matches.map((match) => [match.register.id, match]));
    const rows = state.register.map((record) => {
      const survey = getSurvey(record.id);
      const match = matchByRegister.get(record.id);
      return {
        record_source: "register", source_id: record.id,
        location_name: record.name, address: record.address, postcode: record.postcode,
        local_authority: record.authority, access: record.access, availability: record.availability,
        latitude: record.lat, longitude: record.lon,
        possible_osm_match: match ? match.osm.key : "", osm_name: match ? match.osm.name : "",
        match_distance_m: match ? match.distance.toFixed(1) : "",
        match_ambiguous: match ? match.ambiguous : false,
        survey_status: survey.status, survey_notes: survey.notes,
      };
    });
    for (const point of state.osm) {
      const survey = getSurvey(`osm:${point.key}`);
      rows.push({
        record_source: "osm", source_id: point.key, location_name: point.name,
        address: point.location, postcode: "", local_authority: state.authority,
        access: point.tags.access || "", availability: point.tags.opening_hours || "",
        latitude: point.lat, longitude: point.lon, possible_osm_match: "", osm_name: point.name,
        match_distance_m: "", match_ambiguous: false,
        survey_status: survey.status, survey_notes: survey.notes,
      });
    }
    for (const point of state.spatialHub) {
      const survey = getSurvey("spatialhub:" + point.key);
      rows.push({
        record_source: "spatial_hub_scotland", source_id: point.featureId || point.key,
        location_name: point.name, address: point.address, postcode: "",
        local_authority: point.authority, access: "", availability: "",
        latitude: point.lat, longitude: point.lon, possible_osm_match: "", osm_name: "",
        match_distance_m: "", match_ambiguous: false,
        spatial_hub_feature_id: point.featureId, spatial_hub_uprn: point.uprn,
        spatial_hub_uploaded: point.uploaded, spatial_hub_notes: point.notes,
        survey_status: survey.status, survey_notes: survey.notes,
      });
    }
    downloadCsv(`defib-survey-${slug(state.authority)}.csv`, rows);
  }

  function slug(value) { return String(value || "area").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }

  $("workbook-file").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setStatus("workbook-status", "Reading workbook locally…");
    try { await loadWorkbook(file); }
    catch (error) { setStatus("workbook-status", error.message || "Could not read workbook.", "error"); }
  });

  $("find-boundary").addEventListener("click", runComparison);
  $("include-spatialhub").addEventListener("change", () => {
    if (!$("include-spatialhub").checked) setStatus("spatialhub-status", "Spatial Hub layer disabled for the next comparison.");
    else updateSpatialHubStatus();
  });
  $("show-links").addEventListener("change", () => { if (!$("results-section").classList.contains("hidden")) drawMap(); });
  $("record-search").addEventListener("input", renderRecords);
  $("export-unmatched").addEventListener("click", exportRegisterGaps);
  $("export-survey").addEventListener("click", exportSurvey);

  document.querySelectorAll(".tab").forEach((button) => button.addEventListener("click", () => {
    state.tab = button.dataset.tab;
    document.querySelectorAll(".tab").forEach((tab) => {
      const active = tab === button;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
    });
    renderRecords();
  }));

  $("record-list").addEventListener("change", (event) => {
    const target = event.target;
    if (target.matches("[data-survey-status]")) updateSurveyStatus(target.dataset.surveyStatus, target.value);
  });
  $("record-list").addEventListener("input", (event) => {
    const target = event.target;
    if (target.matches("[data-survey-notes]")) updateSurveyNotes(target.dataset.surveyNotes, target.value);
  });
  $("record-list").addEventListener("click", (event) => {
    const registerButton = event.target.closest("[data-zoom-register]");
    const osmButton = event.target.closest("[data-zoom-osm]");
    const spatialHubButton = event.target.closest("[data-zoom-spatialhub]");
    if (registerButton) zoomToRegister(registerButton.dataset.zoomRegister);
    if (osmButton) zoomToOsm(osmButton.dataset.zoomOsm);
    if (spatialHubButton) zoomToSpatialHub(spatialHubButton.dataset.zoomSpatialhub);
  });

  loadSurvey();
  updateSpatialHubStatus();
})();

