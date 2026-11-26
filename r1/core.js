/* R1 Project — core logic.
 * Pure functions only (no DOM, no network) so they run in the browser and in Node tests.
 * Coordinates are [lng, lat] everywhere. Distances are metres, durations seconds.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.R1Core = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EARTH = 6371008.8;
  const RAD = Math.PI / 180;

  /* ---------- geometry ---------- */

  function haversine(a, b) {
    const dLat = (b[1] - a[1]) * RAD;
    const dLng = (b[0] - a[0]) * RAD;
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function bearing(a, b) {
    const y = Math.sin((b[0] - a[0]) * RAD) * Math.cos(b[1] * RAD);
    const x =
      Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) -
      Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos((b[0] - a[0]) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  function destination(p, brg, dist) {
    const d = dist / EARTH;
    const t = brg * RAD;
    const lat1 = p[1] * RAD;
    const lng1 = p[0] * RAD;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(t)
    );
    const lng2 =
      lng1 +
      Math.atan2(
        Math.sin(t) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2)
      );
    return [(((lng2 / RAD + 540) % 360) - 180), lat2 / RAD];
  }

  function cumulative(coords) {
    const cum = new Array(coords.length);
    cum[0] = 0;
    for (let i = 1; i < coords.length; i++) {
      cum[i] = cum[i - 1] + haversine(coords[i - 1], coords[i]);
    }
    return cum;
  }

  /** Point a given distance along the line. */
  function pointAt(coords, cum, along) {
    if (along <= 0) return coords[0];
    const last = coords.length - 1;
    if (along >= cum[last]) return coords[last];
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= along) lo = mid;
      else hi = mid;
    }
    const seg = cum[hi] - cum[lo];
    const f = seg > 0 ? (along - cum[lo]) / seg : 0;
    return [
      coords[lo][0] + (coords[hi][0] - coords[lo][0]) * f,
      coords[lo][1] + (coords[hi][1] - coords[lo][1]) * f,
    ];
  }

  /** Evenly spaced points along the line (always includes both ends). */
  function resample(coords, cum, step) {
    const total = cum[cum.length - 1];
    const out = [];
    let j = 0;
    for (let d = 0; d < total; d += step) {
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const seg = cum[j + 1] - cum[j];
      const f = seg > 0 ? (d - cum[j]) / seg : 0;
      out.push([
        coords[j][0] + (coords[j + 1][0] - coords[j][0]) * f,
        coords[j][1] + (coords[j + 1][1] - coords[j][1]) * f,
      ]);
    }
    out.push(coords[coords.length - 1]);
    return out;
  }

  /** Radius (m) of the circle through three points; Infinity when collinear. */
  function circumradius(a, b, c) {
    const k = Math.cos(b[1] * RAD) * EARTH * RAD;
    const m = EARTH * RAD;
    const ax = (a[0] - b[0]) * k;
    const ay = (a[1] - b[1]) * m;
    const cx = (c[0] - b[0]) * k;
    const cy = (c[1] - b[1]) * m;
    const ab = Math.hypot(ax, ay);
    const bc = Math.hypot(cx, cy);
    const ac = Math.hypot(ax - cx, ay - cy);
    const area2 = Math.abs(ax * cy - ay * cx);
    if (area2 < 1e-6) return Infinity;
    return (ab * bc * ac) / (2 * area2);
  }

  /* ---------- twist score ---------- */

  // Curve classes by turning radius. Tighter curves count for more.
  const LEVEL_RADIUS = [175, 100, 60, 30]; // level 1..4 upper bounds (m)
  const LEVEL_WEIGHT = [0, 1, 1.3, 1.6, 2];

  function radiusLevel(r) {
    if (r < LEVEL_RADIUS[3]) return 4;
    if (r < LEVEL_RADIUS[2]) return 3;
    if (r < LEVEL_RADIUS[1]) return 2;
    if (r < LEVEL_RADIUS[0]) return 1;
    return 0;
  }

  /**
   * Measure how curvy a line is.
   * opts.mask: distances (m from start) of junction turns, which are not counted as curves.
   * Returns a 0–200 score, curvy share, tight-corner count and per-sample curve levels.
   */
  function twistAnalysis(coords, opts) {
    const o = opts || {};
    const step = o.step || 20;
    const span = o.span || 2;
    const empty = {
      score: 0, length: 0, curvyLength: 0, curvyPct: 0, tightCorners: 0,
      step, levels: [], points: coords ? coords.slice() : [],
    };
    if (!coords || coords.length < 2) return empty;
    const cum = cumulative(coords);
    const length = cum[cum.length - 1];
    empty.length = length;
    if (length < step * (2 * span + 1)) return empty;

    const pts = resample(coords, cum, step);
    const n = pts.length;
    const levels = new Array(n).fill(0);
    for (let i = span; i < n - span; i++) {
      levels[i] = radiusLevel(circumradius(pts[i - span], pts[i], pts[i + span]));
      // Hairpins are shorter than the wide window, so also look one sample either side.
      if (levels[i] < 4 && circumradius(pts[i - 1], pts[i], pts[i + 1]) < LEVEL_RADIUS[3]) {
        levels[i] = 4;
      }
    }
    for (const d of o.mask || []) {
      const c = Math.round(d / step);
      for (let j = c - span - 1; j <= c + span + 1; j++) {
        if (j >= 0 && j < n) levels[j] = 0;
      }
    }

    let weighted = 0;
    let curvy = 0;
    let tight = 0;
    for (let i = 0; i < n; i++) {
      const lv = levels[i];
      if (!lv) continue;
      weighted += step * LEVEL_WEIGHT[lv];
      curvy += step;
      if (lv === 4 && levels[i - 1] !== 4) tight++;
    }
    return {
      score: Math.min(200, Math.round((125 * weighted) / length)),
      length,
      curvyLength: Math.min(curvy, length),
      curvyPct: Math.min(100, Math.round((100 * curvy) / length)),
      tightCorners: tight,
      step,
      levels,
      points: pts,
    };
  }

  /** GeoJSON lines for the route, split wherever the curve level changes. */
  function twistFeatures(analysis) {
    const pts = analysis.points;
    const levels = analysis.levels;
    const features = [];
    if (!pts || pts.length < 2) return { type: "FeatureCollection", features };
    let start = 0;
    const lv = (i) => levels[i] || 0;
    for (let i = 1; i < pts.length; i++) {
      if (i === pts.length - 1 || lv(i) !== lv(start)) {
        features.push({
          type: "Feature",
          properties: { level: lv(start) },
          geometry: { type: "LineString", coordinates: pts.slice(start, i + 1) },
        });
        start = i;
      }
    }
    return { type: "FeatureCollection", features };
  }

  /** Share of the route that doubles back over road it already used (0–1). */
  function spurFraction(coords) {
    if (!coords || coords.length < 2) return 0;
    const pts = resample(coords, cumulative(coords), 30);
    const seen = new Map();
    let retraced = 0;
    for (let i = 0; i < pts.length; i++) {
      const key = Math.round(pts[i][1] / 0.0004) + "," + Math.round(pts[i][0] / 0.0005);
      const first = seen.get(key);
      if (first === undefined) seen.set(key, i);
      else if (i - first > 10) retraced++;
    }
    return retraced / pts.length;
  }

  /* ---------- routing profiles and candidate selection ---------- */

  const PROFILES = {
    fastest: { label: "Fastest", scout: false, highways: 1 },
    nohwy: { label: "No highways", scout: false, highways: 0 },
    winding: { label: "Winding", scout: true, highways: 0, budget: 1.5, lambda: 0.5 },
    twisty: { label: "Twisty", scout: true, highways: 0, budget: 2.1, lambda: 0.2 },
  };

  const SURFACES = { paved: 0, any: 0.5, gravel: 1 };

  /** Routing-engine costing for a profile plus the rider's road preferences. */
  function profileCosting(profile, prefs) {
    const p = PROFILES[profile] || PROFILES.winding;
    const s = prefs || {};
    return {
      use_highways: p.highways,
      use_tolls: s.avoidTolls ? 0 : 0.5,
      use_ferry: s.avoidFerries ? 0 : 0.5,
      use_trails: SURFACES[s.surface] === undefined ? 0 : SURFACES[s.surface],
    };
  }

  /** Detour points to try between a and b when hunting for curvier roads. */
  function candidateVias(a, b, profile) {
    const p = PROFILES[profile];
    if (!p || !p.scout) return [];
    const d = haversine(a, b);
    if (d < 3000) return [];
    const brg = bearing(a, b);
    const at = (f, off) => {
      const base = destination(a, brg, f * d);
      const dist = Math.min(Math.abs(off) * d, 40000);
      return destination(base, brg + (off > 0 ? 90 : -90), dist);
    };
    const sets = [[at(0.5, 0.15)], [at(0.5, -0.15)], [at(0.5, 0.3)], [at(0.5, -0.3)]];
    if (profile === "twisty") {
      sets.push(
        [at(0.33, 0.25), at(0.66, -0.25)],
        [at(0.33, -0.25), at(0.66, 0.25)],
        [at(0.5, 0.45)],
        [at(0.5, -0.45)]
      );
    }
    return sets;
  }

  /**
   * Choose among candidate routes: highest twist score, minus a charge for extra
   * distance over the baseline and for doubling back. Routes over the profile's
   * distance budget are dropped.
   * cands: [{ route: {distance, coords}, analysis: {score} }]; baseline is cands[0].
   */
  function pickBest(cands, profile) {
    const p = PROFILES[profile] || PROFILES.winding;
    const base = cands[0];
    if (!p.scout || cands.length === 1) return base;
    let best = base;
    let bestJ = -Infinity;
    for (const c of cands) {
      const ratio = c.route.distance / Math.max(1, base.route.distance);
      if (c !== base && ratio > p.budget) continue;
      const j =
        c.analysis.score -
        p.lambda * 100 * Math.max(0, ratio - 1) -
        150 * spurFraction(c.route.coords);
      if (j > bestJ) {
        bestJ = j;
        best = c;
      }
    }
    return best;
  }

  /** Three points that shape a round trip of roughly `target` metres heading out on `brg`. */
  function loopVias(start, target, brg, scale) {
    const r = (target * (scale || 0.72)) / (2 * Math.PI);
    const centre = destination(start, brg, r);
    const back = brg + 180;
    return [90, 180, 270].map((a) => destination(centre, back + a, r));
  }

  /* ---------- engine request / response shaping ---------- */

  function decodePolyline(str, precision) {
    const factor = Math.pow(10, precision === undefined ? 6 : precision);
    const out = [];
    let i = 0;
    let lat = 0;
    let lng = 0;
    while (i < str.length) {
      for (let k = 0; k < 2; k++) {
        let shift = 0;
        let result = 0;
        let b;
        do {
          b = str.charCodeAt(i++) - 63;
          result |= (b & 0x1f) << shift;
          shift += 5;
        } while (b >= 0x20 && i < str.length);
        const delta = result & 1 ? ~(result >> 1) : result >> 1;
        if (k === 0) lat += delta;
        else lng += delta;
      }
      out.push([lng / factor, lat / factor]);
    }
    return out;
  }

  /** points: [{ c: [lng, lat], via: boolean }] */
  function buildValhallaRequest(points, costing, alternates) {
    const req = {
      locations: points.map((p, i) => {
        const loc = { lon: p.c[0], lat: p.c[1], type: p.via ? "through" : "break" };
        // Keep shaping points off dead-end side streets.
        if (p.via) loc.search_filter = { min_road_class: "tertiary" };
        if (i === 0 && p.heading != null) loc.heading = Math.round(p.heading);
        return loc;
      }),
      costing: "motorcycle",
      costing_options: { motorcycle: costing },
      units: "kilometers",
      directions_options: { units: "kilometers", language: "en-US" },
    };
    if (alternates && points.length === 2) req.alternates = alternates;
    return req;
  }

  const V_KIND = {
    1: "depart", 2: "depart", 3: "depart", 4: "arrive", 5: "arrive", 6: "arrive",
    9: "slight-right", 10: "right", 11: "sharp-right", 12: "uturn", 13: "uturn",
    14: "sharp-left", 15: "left", 16: "slight-left", 18: "slight-right", 19: "slight-left",
    20: "slight-right", 21: "slight-left", 23: "slight-right", 24: "slight-left",
    26: "roundabout", 27: "roundabout", 28: "ferry", 29: "ferry",
  };
  const JUNCTION_KINDS = { left: 1, right: 1, "sharp-left": 1, "sharp-right": 1, uturn: 1, roundabout: 1 };

  function parseValhallaTrip(trip) {
    const coords = [];
    const maneuvers = [];
    let unpaved = 0;
    for (const leg of trip.legs || []) {
      const shape = decodePolyline(leg.shape, 6);
      const offset = coords.length ? coords.length - 1 : 0;
      for (let i = coords.length ? 1 : 0; i < shape.length; i++) coords.push(shape[i]);
      for (const m of leg.maneuvers || []) {
        maneuvers.push({
          text: m.instruction || "",
          say: m.verbal_pre_transition_instruction || m.instruction || "",
          kind: V_KIND[m.type] || "straight",
          idx: offset + (m.begin_shape_index || 0),
          length: (m.length || 0) * 1000,
          rough: !!m.rough,
        });
        if (m.rough) unpaved += (m.length || 0) * 1000;
      }
    }
    const cum = cumulative(coords);
    for (const m of maneuvers) {
      m.along = cum[Math.min(m.idx, cum.length - 1)] || 0;
      m.mask = !!JUNCTION_KINDS[m.kind];
      delete m.idx;
    }
    const s = trip.summary || {};
    return {
      coords,
      distance: s.length != null ? s.length * 1000 : cum[cum.length - 1] || 0,
      duration: s.time || 0,
      maneuvers,
      unpaved,
      hasHighway: !!s.has_highway,
      hasToll: !!s.has_toll,
      hasFerry: !!s.has_ferry,
    };
  }

  /** Main route first, then any alternates. */
  function parseValhalla(json) {
    const out = [];
    if (json && json.trip) out.push(parseValhallaTrip(json.trip));
    for (const alt of (json && json.alternates) || []) {
      if (alt && alt.trip) out.push(parseValhallaTrip(alt.trip));
    }
    return out.filter((r) => r.coords.length > 1);
  }

  function osrmKind(m) {
    const mod = (m.modifier || "").replace(" ", "-");
    if (m.type === "depart") return "depart";
    if (m.type === "arrive") return "arrive";
    if (m.type === "roundabout" || m.type === "rotary") return "roundabout";
    if (mod === "uturn") return "uturn";
    if (mod === "straight" || !mod) return "straight";
    return mod; // left, right, slight-left, sharp-right, ...
  }

  function osrmText(kind, name) {
    const on = name ? " onto " + name : "";
    switch (kind) {
      case "depart": return "Head out" + (name ? " on " + name : "");
      case "arrive": return "You have arrived";
      case "roundabout": return "Take the roundabout" + on;
      case "uturn": return "Make a U-turn" + on;
      case "straight": return "Continue" + (name ? " on " + name : "");
      default: return "Turn " + kind.replace("-", " ").replace("slight", "slightly").replace("sharp", "sharply") + on;
    }
  }

  function parseOSRM(json) {
    const out = [];
    for (const r of (json && json.routes) || []) {
      const coords = (r.geometry && r.geometry.coordinates) || [];
      if (coords.length < 2) continue;
      const maneuvers = [];
      let along = 0;
      for (const leg of r.legs || []) {
        for (const st of leg.steps || []) {
          const kind = osrmKind(st.maneuver || {});
          const plain = kind === "straight" && st.maneuver && st.maneuver.type === "new name";
          if (!plain) {
            const text = osrmText(kind, st.name);
            maneuvers.push({
              text, say: text, kind, along, length: st.distance || 0,
              rough: false, mask: !!JUNCTION_KINDS[kind],
            });
          }
          along += st.distance || 0;
        }
      }
      out.push({
        coords, distance: r.distance || 0, duration: r.duration || 0, maneuvers,
        unpaved: 0, hasHighway: false, hasToll: false, hasFerry: false,
      });
    }
    return out;
  }

  /* ---------- position on route ---------- */

  /** Closest point on the line to p. `from`/`window` limit the search for speed. */
  function nearestOnRoute(coords, cum, p, from, window) {
    const n = coords.length;
    const lo = Math.max(0, (from || 0) - 5);
    const hi = Math.min(n - 2, window ? (from || 0) + window : n - 2);
    const k = Math.cos(p[1] * RAD) * EARTH * RAD;
    const m = EARTH * RAD;
    let best = { dist: Infinity, seg: lo, along: 0, point: coords[lo] };
    for (let i = lo; i <= hi; i++) {
      const ax = (coords[i][0] - p[0]) * k;
      const ay = (coords[i][1] - p[1]) * m;
      const bx = (coords[i + 1][0] - p[0]) * k;
      const by = (coords[i + 1][1] - p[1]) * m;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const d = Math.hypot(ax + dx * t, ay + dy * t);
      if (d < best.dist) {
        best = {
          dist: d,
          seg: i,
          along: cum[i] + (cum[i + 1] - cum[i]) * t,
          point: [
            coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t,
            coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t,
          ],
        };
      }
    }
    return best;
  }

  /** Where each riding day ends when a route is cut into days of `dayMeters`. */
  function splitDays(coords, cum, dayMeters) {
    const out = [];
    const total = cum[cum.length - 1];
    if (!(dayMeters > 0)) return out;
    for (let d = dayMeters, day = 1; d < total - dayMeters * 0.1; d += dayMeters, day++) {
      out.push({ day, along: d, coord: pointAt(coords, cum, d) });
    }
    return out;
  }

  /* ---------- offline map tiles ---------- */

  function lngLatToTile(lng, lat, z) {
    const n = Math.pow(2, z);
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
    const x = Math.floor(((lng + 180) / 360) * n);
    const y = Math.floor(
      ((1 - Math.log(Math.tan(clampedLat * RAD) + 1 / Math.cos(clampedLat * RAD)) / Math.PI) / 2) * n
    );
    return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
  }

  /** Tile keys ("z/x/y") covering a strip around a route — far smaller than a whole region. */
  function tilesForCorridor(coords, opts) {
    const o = opts || {};
    const minZoom = o.minZoom == null ? 0 : o.minZoom;
    const maxZoom = o.maxZoom == null ? 14 : o.maxZoom;
    const buffer = o.buffer == null ? 1 : o.buffer;
    const pts = resample(coords, cumulative(coords), 400);
    const keys = new Set();
    for (let z = minZoom; z <= maxZoom; z++) {
      const n = Math.pow(2, z);
      const pad = z >= 13 ? buffer : z >= 11 ? Math.min(1, buffer) : 0;
      for (const p of pts) {
        const t = lngLatToTile(p[0], p[1], z);
        for (let dx = -pad; dx <= pad; dx++) {
          for (let dy = -pad; dy <= pad; dy++) {
            const x = t[0] + dx;
            const y = t[1] + dy;
            if (x >= 0 && y >= 0 && x < n && y < n) keys.add(z + "/" + x + "/" + y);
          }
        }
      }
    }
    return Array.from(keys);
  }

  /** Tile keys covering a box [west, south, east, north]. Stops at `limit` and flags it. */
  function tilesForBounds(bounds, opts) {
    const o = opts || {};
    const minZoom = o.minZoom == null ? 0 : o.minZoom;
    const maxZoom = o.maxZoom == null ? 14 : o.maxZoom;
    const limit = o.limit || 20000;
    const keys = [];
    for (let z = minZoom; z <= maxZoom; z++) {
      const a = lngLatToTile(bounds[0], bounds[3], z);
      const b = lngLatToTile(bounds[2], bounds[1], z);
      for (let x = a[0]; x <= b[0]; x++) {
        for (let y = a[1]; y <= b[1]; y++) {
          if (keys.length >= limit) {
            keys.truncated = true;
            return keys;
          }
          keys.push(z + "/" + x + "/" + y);
        }
      }
    }
    return keys;
  }

  /** Rough download size before fetching anything. */
  function estimateBytes(keys) {
    let total = 0;
    for (const k of keys) {
      const z = parseInt(k, 10);
      total += z < 8 ? 120e3 : z < 12 ? 70e3 : z < 14 ? 40e3 : 30e3;
    }
    return total;
  }

  function tileUrl(template, key) {
    const [z, x, y] = key.split("/");
    return template.replace("{z}", z).replace("{x}", x).replace("{y}", y);
  }

  /** Map-data build stamped in the tile URL, e.g. ".../20261118_001001_pt/{z}/..." */
  function tilesetVersion(template) {
    const m = /\/(\d{4})(\d{2})(\d{2})_\d{6}[^/]*\//.exec(template || "");
    if (!m) return { id: template || "", date: null };
    return { id: m[0].replace(/\//g, ""), date: m[1] + "-" + m[2] + "-" + m[3] };
  }

  /* ---------- GPX ---------- */

  function xmlEscape(s) {
    return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));
  }

  function toGPX(name, coords) {
    const pts = coords
      .map((c) => '<trkpt lat="' + c[1].toFixed(6) + '" lon="' + c[0].toFixed(6) + '"/>')
      .join("\n      ");
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<gpx version="1.1" creator="R1 Project" xmlns="http://www.topografix.com/GPX/1/1">\n' +
      "  <trk>\n    <name>" + xmlEscape(name) + "</name>\n    <trkseg>\n      " +
      pts + "\n    </trkseg>\n  </trk>\n</gpx>\n"
    );
  }

  /** Reads track points (or route points when there is no track) exactly as recorded. */
  function parseGPX(text) {
    const grab = (tag) => {
      const out = [];
      const re = new RegExp("<" + tag + "\\b([^>]*)>", "g");
      let m;
      while ((m = re.exec(text))) {
        const lat = /\blat\s*=\s*["']([^"']+)["']/.exec(m[1]);
        const lon = /\blon\s*=\s*["']([^"']+)["']/.exec(m[1]);
        if (!lat || !lon) continue;
        const la = parseFloat(lat[1]);
        const lo = parseFloat(lon[1]);
        if (isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180) out.push([lo, la]);
      }
      return out;
    };
    let coords = grab("trkpt");
    if (coords.length < 2) coords = grab("rtept");
    const nm = /<(?:trk|rte|metadata)>[\s\S]*?<name>([\s\S]*?)<\/name>/.exec(text);
    const name = nm
      ? nm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim()
      : "";
    return { name, coords };
  }

  /* ---------- formatting ---------- */

  function fmtDist(m, units) {
    if (units === "km") {
      if (m < 1000) return Math.round(m / 10) * 10 + " m";
      const km = m / 1000;
      return (km < 100 ? km.toFixed(1) : Math.round(km)) + " km";
    }
    const mi = m / 1609.344;
    if (mi < 0.19) return Math.max(50, Math.round((m * 3.28084) / 50) * 50) + " ft";
    return (mi < 100 ? mi.toFixed(1) : Math.round(mi)) + " mi";
  }

  function fmtDur(s) {
    const min = Math.round(s / 60);
    if (min < 60) return min + " min";
    const h = Math.floor(min / 60);
    const r = min % 60;
    return h + " h" + (r ? " " + r + " min" : "");
  }

  function fmtBytes(b) {
    if (b < 1e6) return Math.max(1, Math.round(b / 1e3)) + " KB";
    if (b < 1e9) return (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + " MB";
    return (b / 1e9).toFixed(1) + " GB";
  }

  const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  function compass(brg) {
    return COMPASS[Math.round((((brg % 360) + 360) % 360) / 45) % 8];
  }

  return {
    haversine, bearing, destination, cumulative, pointAt, resample, circumradius,
    twistAnalysis, twistFeatures, spurFraction,
    PROFILES, profileCosting, candidateVias, pickBest, loopVias,
    decodePolyline, buildValhallaRequest, parseValhalla, parseOSRM,
    nearestOnRoute, splitDays,
    lngLatToTile, tilesForCorridor, tilesForBounds, estimateBytes, tileUrl, tilesetVersion,
    toGPX, parseGPX, fmtDist, fmtDur, fmtBytes, compass,
  };
});
