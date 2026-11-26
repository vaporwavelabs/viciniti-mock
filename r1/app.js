/* R1 Project — app.
 * Map, planner, round trips, navigation, offline regions and saved routes.
 * The maths lives in core.js; this file is UI and network.
 */
(() => {
  "use strict";

  const C = window.R1Core;
  const STYLE_URL = "https://tiles.openfreemap.org/styles/dark";
  const VALHALLA = "https://valhalla1.openstreetmap.de";
  const OSRM = "https://router.project-osrm.org";
  const PHOTON = "https://photon.komoot.io/api/";
  const TILE_CACHE = "r1-tiles-v1";
  const ASSET_CACHE = "r1-assets-v1";
  const TILE_KEY = "https://r1.offline/tiles/";
  const MAX_WAYPOINTS = 12;
  const MAX_REGION_TILES = 8000;
  const LEVEL_COLORS = ["#7f93a8", "#ffd166", "#ff9f43", "#ff5d5d", "#ff3dbb"];

  /* ---------- small helpers ---------- */

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
    return el;
  }

  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (e) {
        return false;
      }
    },
  };

  let toastTimer = 0;
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 4200);
  }

  function setStatus(id, msg, kind) {
    const el = $(id);
    el.hidden = !msg;
    el.textContent = msg || "";
    el.className = "status" + (kind ? " " + kind : "");
  }

  function fail(kind, message) {
    const e = new Error(message);
    e.kind = kind;
    return e;
  }

  /* ---------- settings and state ---------- */

  const usesMiles = /-(US|GB|LR|MM)\b/i.test(navigator.language || "en-US");
  const settings = Object.assign(
    { units: usesMiles ? "mi" : "km", profile: "winding", surface: "paved",
      avoidTolls: false, avoidFerries: false, voice: true, dayLen: 0, loopDir: "any" },
    store.get("r1.settings", {})
  );
  const saveSettings = () => store.set("r1.settings", settings);

  const state = {
    online: navigator.onLine,
    engine: "valhalla",
    valhallaFails: 0,
    waypoints: [],
    route: null,
    planToken: 0,
    legCache: new Map(),
    markers: [],
    dayMarkers: [],
    mapReady: false,
    pos: null,
    watchId: null,
    wantCentre: false,
    wantStart: false,
    puck: null,
    nav: null,
    wakeLock: null,
    tab: "plan",
    loopStart: null,
    loopOptions: [],
    loopToken: 0,
    mapMeta: null,
    download: null,
  };

  const dist = (m) => C.fmtDist(m, settings.units);
  const unitM = () => (settings.units === "km" ? 1000 : 1609.344);

  /* ---------- map ---------- */

  if (!window.maplibregl) {
    setStatus("status", "The map library could not load. Connect to the internet once so R1 can set itself up.", "warn");
    return;
  }

  const view = store.get("r1.view", { center: [-117.16, 32.9], zoom: 9 });
  const map = new maplibregl.Map({
    container: "map",
    style: STYLE_URL,
    center: view.center,
    zoom: view.zoom,
    attributionControl: false,
  });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), "top-right");

  map.on("load", () => {
    map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "route-case", type: "line", source: "route",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#05080c", "line-width": 9, "line-opacity": 0.85 },
    });
    map.addLayer({
      id: "route-line", type: "line", source: "route",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-width": 5,
        "line-color": ["match", ["get", "level"],
          1, LEVEL_COLORS[1], 2, LEVEL_COLORS[2], 3, LEVEL_COLORS[3], 4, LEVEL_COLORS[4],
          LEVEL_COLORS[0]],
      },
    });
    state.mapReady = true;
    drawRoute(false);
  });

  map.on("error", (e) => {
    if (!state.mapReady && !state.online) {
      setStatus("status", "No saved map for this area yet. Saved routes still open from the Saved tab.", "warn");
    }
    if (e && e.error && /Failed to fetch|NetworkError/i.test(e.error.message || "")) probe();
  });

  map.on("moveend", () => {
    const c = map.getCenter();
    store.set("r1.view", { center: [c.lng, c.lat], zoom: map.getZoom() });
  });

  map.on("dragstart", () => {
    if (state.nav) state.nav.follow = false;
  });

  map.on("click", (e) => {
    if (state.nav) return;
    const c = [e.lngLat.lng, e.lngLat.lat];
    if (state.tab === "plan") addWaypoint(c);
    else if (state.tab === "loop") {
      state.loopStart = c;
      toast("Loop start set");
    }
  });

  function drawRoute(fit) {
    if (!state.mapReady) return;
    const r = state.route;
    map.getSource("route").setData(
      r ? C.twistFeatures(r.analysis) : { type: "FeatureCollection", features: [] }
    );
    state.dayMarkers.forEach((m) => m.remove());
    state.dayMarkers = [];
    if (!r) return;
    if (settings.dayLen > 0) {
      for (const d of C.splitDays(r.coords, r.cum, settings.dayLen * unitM())) {
        const el = h("div", { class: "pin day", text: "D" + (d.day + 1) });
        state.dayMarkers.push(new maplibregl.Marker({ element: el }).setLngLat(d.coord).addTo(map));
      }
    }
    if (fit) {
      const b = new maplibregl.LngLatBounds(r.coords[0], r.coords[0]);
      for (const c of r.coords) b.extend(c);
      const sheet = $("sheet").getBoundingClientRect();
      map.fitBounds(b, {
        padding: { top: 90, left: 40, right: 40, bottom: Math.min(sheet.height, innerHeight * 0.55) + 30 },
        maxZoom: 15, duration: 600,
      });
    }
  }

  /* ---------- connectivity (automatic, no manual offline switch) ---------- */

  function setOnline(v) {
    if (v === state.online) return;
    state.online = v;
    renderNet();
    if (v) {
      toast("Back online");
      if (state.waypoints.length > 1 && !state.route) planRoute();
      if (state.tab === "offline") renderOffline();
    } else {
      toast("No signal — using saved maps and routes");
    }
  }

  function renderNet() {
    const el = $("net");
    el.textContent = state.online
      ? state.engine === "osrm" ? "Online · backup router" : "Online"
      : "Offline · saved maps";
    el.className = "pill" + (state.online ? (state.engine === "osrm" ? " warn" : "") : " off");
    document.body.classList.toggle("offline", !state.online);
  }

  async function probe() {
    if (!navigator.onLine) return setOnline(false);
    if (location.protocol === "file:") return setOnline(true);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const res = await fetch("manifest.webmanifest?probe=" + Date.now(), { cache: "no-store", signal: ctl.signal });
      setOnline(res.ok);
    } catch (e) {
      setOnline(false);
    } finally {
      clearTimeout(timer);
    }
  }

  window.addEventListener("online", probe);
  window.addEventListener("offline", () => setOnline(false));
  setInterval(probe, 30000);

  /* ---------- routing engines ---------- */

  async function timedFetch(url, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      return await fetch(url, { signal: ctl.signal });
    } catch (e) {
      throw fail("engine", "Could not reach the routing service");
    } finally {
      clearTimeout(timer);
    }
  }

  async function valhallaRoute(points, costing, alternates) {
    const req = C.buildValhallaRequest(points, costing, alternates);
    const url = VALHALLA + "/route?json=" + encodeURIComponent(JSON.stringify(req));
    let res = await timedFetch(url, 25000);
    if (res.status === 429) {
      await sleep(1600);
      res = await timedFetch(url, 25000);
    }
    let json = null;
    try {
      json = await res.json();
    } catch (e) { /* handled below */ }
    if (!res.ok) {
      if (res.status === 400 && json && json.error) throw fail("route", json.error);
      throw fail("engine", "Routing service error " + res.status);
    }
    const routes = C.parseValhalla(json);
    if (!routes.length) throw fail("route", "No route found between those points");
    return routes;
  }

  async function osrmRoute(points) {
    const path = points.map((p) => p.c[0].toFixed(6) + "," + p.c[1].toFixed(6)).join(";");
    const res = await timedFetch(
      OSRM + "/route/v1/driving/" + path + "?overview=full&geometries=geojson&steps=true", 25000
    );
    let json = null;
    try {
      json = await res.json();
    } catch (e) { /* handled below */ }
    if (!json || json.code !== "Ok") {
      if (json && json.code === "NoRoute") throw fail("route", "No route found between those points");
      throw fail("engine", "Routing service error " + res.status);
    }
    const routes = C.parseOSRM(json);
    if (!routes.length) throw fail("route", "No route found between those points");
    return routes;
  }

  /** Motorcycle router first; if it is down, fall back to the plain backup router. */
  async function engineRoute(points, costing, alternates) {
    if (state.engine === "valhalla") {
      try {
        const routes = await valhallaRoute(points, costing, alternates);
        state.valhallaFails = 0;
        return routes;
      } catch (e) {
        if (e.kind !== "engine") throw e;
        const routes = await osrmRoute(points);
        if (++state.valhallaFails >= 2) {
          state.engine = "osrm";
          renderNet();
        }
        routes.backup = true;
        return routes;
      }
    }
    const routes = await osrmRoute(points);
    routes.backup = true;
    return routes;
  }

  const analyse = (r) =>
    C.twistAnalysis(r.coords, { mask: r.maneuvers.filter((m) => m.mask).map((m) => m.along) });

  /** One leg. Winding and Twisty scout several detours and keep the best-scoring one. */
  async function planLeg(a, b, profile, onProgress) {
    const costing = C.profileCosting(profile, settings);
    const key = [a, b].map((c) => c[0].toFixed(5) + "," + c[1].toFixed(5)).join("|") +
      "|" + profile + "|" + JSON.stringify(costing) + "|" + state.engine;
    if (state.legCache.has(key)) return state.legCache.get(key);

    const scout = C.PROFILES[profile].scout;
    const base = await engineRoute([{ c: a }, { c: b }], costing, scout ? 2 : 0);
    let backup = !!base.backup;
    const cands = base.map((route) => ({ route, analysis: analyse(route) }));
    const vias = C.candidateVias(a, b, profile);
    for (let i = 0; i < vias.length; i++) {
      onProgress("scouting curvier roads " + (i + 1) + "/" + vias.length);
      await sleep(250);
      try {
        const pts = [{ c: a }, ...vias[i].map((c) => ({ c, via: true })), { c: b }];
        const routes = await engineRoute(pts, costing, 0);
        backup = backup || !!routes.backup;
        cands.push({ route: routes[0], analysis: analyse(routes[0]) });
      } catch (e) {
        if (e.kind === "engine") break; // keep what we have
      }
    }
    const best = C.pickBest(cands, profile).route;
    best.backup = backup;
    best.profile = profile;
    state.legCache.set(key, best);
    return best;
  }

  /** Add the derived fields every route needs (distance table, twist analysis). */
  function finishRoute(r) {
    r.cum = C.cumulative(r.coords);
    r.length = r.cum[r.cum.length - 1];
    if (!r.distance) r.distance = r.length;
    r.analysis = analyse(r);
    return r;
  }

  function joinLegs(legs, stops) {
    const coords = [];
    const maneuvers = [];
    const stopAlong = [0];
    let distance = 0;
    let duration = 0;
    let unpaved = 0;
    let offset = 0;
    legs.forEach((leg, i) => {
      const cum = C.cumulative(leg.coords);
      for (let j = coords.length ? 1 : 0; j < leg.coords.length; j++) coords.push(leg.coords[j]);
      for (const m of leg.maneuvers) {
        if (i > 0 && m.kind === "depart") continue;
        maneuvers.push(Object.assign({}, m, { along: m.along + offset }));
      }
      offset += cum[cum.length - 1];
      stopAlong.push(offset);
      distance += leg.distance;
      duration += leg.duration;
      unpaved += leg.unpaved || 0;
    });
    return finishRoute({
      coords, maneuvers, distance, duration, unpaved,
      hasHighway: legs.some((l) => l.hasHighway),
      hasToll: legs.some((l) => l.hasToll),
      hasFerry: legs.some((l) => l.hasFerry),
      backup: legs.some((l) => l.backup),
      stops: stops.map((s, i) => ({ c: s.c, name: s.name || null, along: stopAlong[i] || 0 })),
    });
  }

  function routeName() {
    const w = state.waypoints;
    const a = w[0] && w[0].name;
    const b = w.length > 1 && w[w.length - 1].name;
    if (a && b) return a + " → " + b;
    if (b) return "Ride to " + b;
    return "Ride · " + new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  async function planRoute() {
    const token = ++state.planToken;
    const wps = state.waypoints.slice();
    if (wps.length < 2) {
      setRoute(null);
      setStatus("status", "");
      return;
    }
    if (!state.online) {
      setStatus("status", "No signal. New routes need a connection — your saved routes and maps still work.", "warn");
      return;
    }
    setStatus("status", "Finding your route…", "busy");
    try {
      const legs = [];
      for (let i = 0; i < wps.length - 1; i++) {
        const profile = wps[i].profile || settings.profile;
        const leg = await planLeg(wps[i].c, wps[i + 1].c, profile, (msg) => {
          if (token === state.planToken) {
            setStatus("status", (wps.length > 2 ? "Leg " + (i + 1) + ": " : "") + msg + "…", "busy");
          }
        });
        if (token !== state.planToken) return;
        legs.push(leg);
      }
      const route = joinLegs(legs, wps);
      route.name = routeName();
      setStatus("status", "");
      setRoute(route, true);
    } catch (e) {
      if (token !== state.planToken) return;
      setStatus("status", e.kind === "route" ? e.message : "Could not reach the routing service. Check your signal and try again.", "warn");
      if (e.kind !== "route") probe();
    }
  }

  function setRoute(route, fit) {
    state.route = route;
    drawRoute(!!fit);
    renderRouteCard();
    $("dlRoute").disabled = !route;
  }

  /* ---------- waypoints ---------- */

  const letter = (i) => String.fromCharCode(65 + i);

  function addWaypoint(c, name, atStart) {
    if (state.waypoints.length >= MAX_WAYPOINTS) return toast("That's the limit of " + MAX_WAYPOINTS + " stops");
    const wp = { c, name: name || null, profile: null };
    if (atStart) state.waypoints.unshift(wp);
    else state.waypoints.push(wp);
    renderWaypoints();
    planRoute();
  }

  function setWaypoints(list, replan) {
    state.waypoints = list;
    renderWaypoints();
    if (replan) planRoute();
  }

  function renderWaypoints() {
    state.markers.forEach((m) => m.remove());
    state.markers = [];
    const box = $("wps");
    box.replaceChildren();
    const wps = state.waypoints;
    $("planHint").hidden = wps.length > 1;
    wps.forEach((wp, i) => {
      const el = h("div", { class: "pin", text: letter(i) });
      const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(wp.c).addTo(map);
      marker.on("dragend", () => {
        const p = marker.getLngLat();
        wp.c = [p.lng, p.lat];
        wp.name = null;
        renderWaypoints();
        planRoute();
      });
      state.markers.push(marker);

      box.append(
        h("div", { class: "wp" },
          h("span", { class: "badge", text: letter(i) }),
          h("span", { class: "wp-name", text: wp.name || wp.c[1].toFixed(4) + ", " + wp.c[0].toFixed(4) }),
          h("button", {
            class: "x", type: "button", "aria-label": "Remove stop " + letter(i), text: "×",
            onclick: () => {
              state.waypoints.splice(i, 1);
              renderWaypoints();
              planRoute();
            },
          })
        )
      );
      if (i < wps.length - 1) {
        const sel = h("select", {
          "aria-label": "Route style from " + letter(i) + " to " + letter(i + 1),
          onchange: (e) => {
            wp.profile = e.target.value || null;
            planRoute();
          },
        },
          h("option", { value: "", text: "Default (" + C.PROFILES[settings.profile].label + ")" }),
          Object.keys(C.PROFILES).map((k) => h("option", { value: k, text: C.PROFILES[k].label }))
        );
        sel.value = wp.profile || "";
        box.append(h("div", { class: "leg" }, h("span", { text: letter(i) + " → " + letter(i + 1) }), sel));
      }
    });
  }

  /* ---------- route card ---------- */

  function renderRouteCard() {
    const card = $("routeCard");
    const r = state.route;
    card.hidden = !r;
    card.replaceChildren();
    if (!r) return;
    const an = r.analysis;
    const stat = (value, label) => h("div", { class: "stat" }, h("b", { text: value }), h("span", { text: label }));

    const notes = [];
    notes.push(an.curvyPct + "% curves");
    if (an.tightCorners) notes.push(an.tightCorners + " tight corner" + (an.tightCorners > 1 ? "s" : ""));
    if (r.unpaved > 50) notes.push(dist(r.unpaved) + " unpaved or rough");
    if (r.hasHighway) notes.push("uses highway");
    if (r.hasToll) notes.push("tolls");
    if (r.hasFerry) notes.push("ferry");

    const dayInput = h("input", {
      id: "dayLen", type: "number", min: "0", step: "10", inputmode: "numeric",
      value: settings.dayLen || "", placeholder: "off", "aria-label": "Daily distance",
      onchange: (e) => {
        settings.dayLen = Math.max(0, parseFloat(e.target.value) || 0);
        saveSettings();
        drawRoute(false);
        renderRouteCard();
      },
    });
    const days = settings.dayLen > 0 ? C.splitDays(r.coords, r.cum, settings.dayLen * unitM()).length + 1 : 0;

    card.append(...[
      h("div", { class: "route-name", text: r.name || "Route" }),
      h("div", { class: "stats" },
        stat(dist(r.distance), "distance"),
        stat(r.duration ? C.fmtDur(r.duration) : "—", "ride time"),
        h("div", { class: "stat score" }, h("b", { text: String(an.score) }), h("span", { text: "twist score / 200" }))
      ),
      h("div", { class: "meter", role: "img", "aria-label": "Twist score " + an.score + " out of 200" },
        h("i", { style: "width:" + Math.max(2, an.score / 2) + "%" })),
      h("div", { class: "notes", text: notes.join(" · ") }),
      h("div", { class: "legend", "aria-hidden": "true" },
        ["Straight", "Sweeping", "Curvy", "Tight", "Hairpin"].map((t, i) =>
          h("span", {}, h("i", { style: "background:" + LEVEL_COLORS[i] }), t))),
      r.backup && h("div", { class: "status warn", text: "Backup router used for part of this route, so highway, toll and surface preferences were not applied." }),
      r.imported && h("div", { class: "status", text: "Imported track shown exactly as recorded — it is not re-routed." }),
      h("div", { class: "row" },
        h("button", { class: "btn mint", type: "button", text: "Start ride", onclick: startNav }),
        h("button", { class: "btn ghost", type: "button", text: "Save", onclick: saveCurrentRoute })
      ),
      h("div", { class: "row" },
        h("button", { class: "btn ghost", type: "button", text: "Save map for offline", onclick: () => { showTab("offline"); askDownload("route"); } }),
        h("button", { class: "btn ghost", type: "button", text: "Export GPX", onclick: exportGPX })
      ),
      h("label", { class: "daysplit" },
        h("span", { text: "Split into days of" }), dayInput, h("span", { text: settings.units }),
        days > 1 && h("b", { text: "→ " + days + " days" })),
    ].filter(Boolean));
  }

  /* ---------- search ---------- */

  let searchTimer = 0;
  let searchSeq = 0;
  $("q").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    const box = $("results");
    if (q.length < 3) {
      box.hidden = true;
      return;
    }
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      if (!state.online) {
        box.replaceChildren(h("div", { class: "result muted", text: "Search needs a connection. Tap the map instead." }));
        box.hidden = false;
        return;
      }
      try {
        const c = map.getCenter();
        const res = await timedFetch(
          PHOTON + "?limit=5&q=" + encodeURIComponent(q) + "&lat=" + c.lat.toFixed(3) + "&lon=" + c.lng.toFixed(3), 8000
        );
        const json = await res.json();
        if (seq !== searchSeq) return;
        const items = (json.features || []).filter((f) => f.geometry && f.geometry.coordinates);
        box.replaceChildren(
          ...(items.length
            ? items.map((f) => {
                const p = f.properties || {};
                const name = p.name || p.street || p.city || "Place";
                const where = [p.city !== name && p.city, p.state, p.country].filter(Boolean).join(", ");
                return h("button", {
                  class: "result", type: "button",
                  onclick: () => {
                    box.hidden = true;
                    $("q").value = "";
                    addWaypoint(f.geometry.coordinates.slice(0, 2), name);
                    map.flyTo({ center: f.geometry.coordinates, zoom: Math.max(map.getZoom(), 11) });
                  },
                }, h("b", { text: name }), h("span", { text: where }));
              })
            : [h("div", { class: "result muted", text: "Nothing found" })])
        );
        box.hidden = false;
      } catch (err) {
        if (seq !== searchSeq) return;
        box.replaceChildren(h("div", { class: "result muted", text: "Search is unavailable right now. Tap the map instead." }));
        box.hidden = false;
      }
    }, 350);
  });

  /* ---------- location ---------- */

  function startWatch() {
    if (state.watchId != null || !navigator.geolocation) {
      if (!navigator.geolocation) toast("This device does not share location");
      return;
    }
    state.watchId = navigator.geolocation.watchPosition(onPosition, (err) => {
      if (err.code === 1) {
        toast("Location is blocked. Allow it in your browser settings to navigate.");
        navigator.geolocation.clearWatch(state.watchId);
        state.watchId = null;
      }
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  }

  function onPosition(p) {
    const c = [p.coords.longitude, p.coords.latitude];
    state.pos = {
      c,
      speed: p.coords.speed != null && p.coords.speed >= 0 ? p.coords.speed : 0,
      heading: p.coords.heading != null && !isNaN(p.coords.heading) && p.coords.speed > 1.5 ? p.coords.heading : null,
      acc: p.coords.accuracy || 0,
    };
    if (!state.puck) {
      state.puck = new maplibregl.Marker({ element: h("div", { class: "puck" }) }).setLngLat(c).addTo(map);
    } else state.puck.setLngLat(c);
    if (state.wantStart) {
      state.wantStart = false;
      addWaypoint(c, "My location", true);
    }
    if (state.wantCentre) {
      state.wantCentre = false;
      map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 13) });
    }
    if (state.nav) updateNav();
  }

  $("recentre").addEventListener("click", () => {
    if (!state.nav) return;
    state.nav.follow = true;
    updateNav();
  });

  $("locate").addEventListener("click", () => {
    if (state.pos) map.flyTo({ center: state.pos.c, zoom: Math.max(map.getZoom(), 13) });
    else state.wantCentre = true;
    startWatch();
  });

  $("useGps").addEventListener("click", () => {
    if (state.pos) addWaypoint(state.pos.c, "My location", true);
    else {
      state.wantStart = true;
      toast("Finding your location…");
      startWatch();
    }
  });

  $("clearWps").addEventListener("click", () => {
    state.planToken++;
    setWaypoints([], false);
    setRoute(null);
    setStatus("status", "");
  });

  /* ---------- navigation ---------- */

  const ARROWS = {
    left: "↰", right: "↱", "sharp-left": "↰", "sharp-right": "↱", "slight-left": "↖",
    "slight-right": "↗", uturn: "↶", roundabout: "⟳", arrive: "⚑", ferry: "⛴",
  };

  function say(text) {
    if (!settings.voice || !("speechSynthesis" in window) || !text) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.05;
      speechSynthesis.speak(u);
    } catch (e) { /* speech is optional */ }
  }

  function spokenDist(m) {
    if (settings.units === "km") {
      return m < 950 ? Math.max(50, Math.round(m / 50) * 50) + " metres" : (m / 1000).toFixed(1) + " kilometres";
    }
    const mi = m / 1609.344;
    return mi < 0.19 ? Math.max(100, Math.round((m * 3.28084) / 100) * 100) + " feet" : mi.toFixed(1) + " miles";
  }

  async function startNav() {
    const r = state.route;
    if (!r) return;
    state.nav = { seg: 0, along: 0, mi: 0, off: 0, spoken: new Set(), follow: true, rerouting: false, lastReroute: 0 };
    document.body.classList.add("nav");
    $("navTop").hidden = false;
    $("navBar").hidden = false;
    $("recentre").hidden = false;
    $("sheet").hidden = true;
    $("navSpeedUnit").textContent = settings.units === "km" ? "km/h" : "mph";
    $("navText").textContent = "Waiting for GPS…";
    $("navDist").textContent = "—";
    say("Starting " + (r.name || "your ride"));
    startWatch();
    try {
      if ("wakeLock" in navigator) state.wakeLock = await navigator.wakeLock.request("screen");
    } catch (e) { /* screen may dim; not fatal */ }
    if (state.pos) updateNav();
  }

  function stopNav(arrived) {
    state.nav = null;
    document.body.classList.remove("nav");
    $("navTop").hidden = true;
    $("navBar").hidden = true;
    $("navBanner").hidden = true;
    $("recentre").hidden = true;
    $("sheet").hidden = false;
    if (state.wakeLock) {
      state.wakeLock.release().catch(() => {});
      state.wakeLock = null;
    }
    map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
    if (arrived) toast("You have arrived");
  }
  $("navEnd").addEventListener("click", () => stopNav(false));

  document.addEventListener("visibilitychange", async () => {
    if (state.nav && document.visibilityState === "visible" && "wakeLock" in navigator) {
      try {
        state.wakeLock = await navigator.wakeLock.request("screen");
      } catch (e) { /* ignore */ }
    }
  });

  function updateNav() {
    const nav = state.nav;
    const r = state.route;
    const pos = state.pos;
    if (!nav || !r || !pos) return;

    let near = C.nearestOnRoute(r.coords, r.cum, pos.c, nav.seg, 80);
    if (near.dist > 80) {
      const full = C.nearestOnRoute(r.coords, r.cum, pos.c);
      if (full.dist < near.dist - 20 && full.along > nav.along - 500) near = full;
    }

    const limit = Math.max(50, Math.min(pos.acc, 120));
    if (near.dist > limit) nav.off++;
    else {
      nav.off = 0;
      nav.seg = near.seg;
      nav.along = near.along;
      $("navBanner").hidden = true;
    }
    if (nav.off >= 3) offRoute(near);

    // Next instruction
    const ms = r.maneuvers;
    while (nav.mi < ms.length && (ms[nav.mi].along <= nav.along + 8 || ms[nav.mi].kind === "depart")) nav.mi++;
    const m = ms[nav.mi];
    const remaining = Math.max(0, r.length - nav.along);
    if (m) {
      const d = m.along - nav.along;
      $("navArrow").textContent = ARROWS[m.kind] || "↑";
      $("navDist").textContent = dist(d);
      $("navText").textContent = m.text;
      const far = Math.max(250, Math.min(800, pos.speed * 18));
      const close = Math.max(40, Math.min(150, pos.speed * 5));
      if (d <= close && !nav.spoken.has(nav.mi + "c")) {
        nav.spoken.add(nav.mi + "c").add(nav.mi + "f");
        say(m.say);
      } else if (d <= far && d > close * 1.8 && !nav.spoken.has(nav.mi + "f")) {
        nav.spoken.add(nav.mi + "f");
        say("In " + spokenDist(d) + ", " + m.say);
      }
    } else {
      $("navArrow").textContent = r.imported ? "↑" : "⚑";
      $("navDist").textContent = dist(remaining);
      $("navText").textContent = r.imported ? "Follow the track" : "Continue to your destination";
    }

    const speed = pos.speed * (settings.units === "km" ? 3.6 : 2.23694);
    $("navSpeed").textContent = String(Math.round(speed));
    $("navRemain").textContent = dist(remaining);
    const secs = r.duration ? (remaining / r.length) * r.duration : pos.speed > 3 ? remaining / pos.speed : 0;
    $("navEta").textContent = secs
      ? new Date(Date.now() + secs * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : "—";

    if (remaining < 35 && nav.along > r.length * 0.5 && near.dist <= limit) {
      say("You have arrived");
      stopNav(true);
      return;
    }

    if (nav.follow) {
      const i = Math.min(nav.seg, r.coords.length - 2);
      map.easeTo({
        center: pos.c, zoom: 16, pitch: 55,
        bearing: pos.heading != null ? pos.heading : C.bearing(r.coords[i], r.coords[i + 1]),
        duration: 900,
      });
    }
  }

  async function offRoute(near) {
    const nav = state.nav;
    const r = state.route;
    const pos = state.pos;
    const banner = $("navBanner");
    const guide = "Off route by " + dist(near.dist) + " — it's to your " + C.compass(C.bearing(pos.c, near.point));

    if (!state.online || r.imported) {
      banner.textContent = guide + (r.imported ? "" : ". Will reroute when signal returns.");
      banner.hidden = false;
      return;
    }
    if (nav.rerouting || Date.now() - nav.lastReroute < 8000) return;
    nav.rerouting = true;
    banner.textContent = "Rerouting…";
    banner.hidden = false;
    try {
      const ahead = r.stops.filter((s) => s.along > nav.along + 60);
      if (!ahead.length) ahead.push(r.stops[r.stops.length - 1]);
      const pts = [{ c: pos.c, name: "My location" }, ...ahead];
      const costing = C.profileCosting(settings.profile, settings);
      const legs = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const first = { c: pts[i].c, heading: i === 0 ? pos.heading : null };
        const routes = await engineRoute([first, { c: pts[i + 1].c }], costing, 0);
        legs.push(routes[0]);
      }
      if (state.nav !== nav) return;
      const fresh = joinLegs(legs, pts);
      fresh.name = r.name;
      setRoute(fresh, false);
      Object.assign(nav, { seg: 0, along: 0, mi: 0, off: 0, spoken: new Set() });
      say("Rerouting");
      banner.hidden = true;
    } catch (e) {
      banner.textContent = guide;
      probe();
    } finally {
      nav.rerouting = false;
      nav.lastReroute = Date.now();
    }
  }

  /* ---------- round trips ---------- */

  const LOOP_DIRS = [["any", "Any"], ["0", "N"], ["90", "E"], ["180", "S"], ["270", "W"]];

  function renderLoopControls() {
    const box = $("loopDirs");
    box.replaceChildren(
      ...LOOP_DIRS.map(([v, label]) =>
        h("button", {
          type: "button", role: "radio", "aria-checked": String(settings.loopDir === v), text: label,
          onclick: () => {
            settings.loopDir = v;
            saveSettings();
            renderLoopControls();
          },
        }))
    );
    $("loopLenOut").textContent = $("loopLen").value + " " + settings.units;
  }
  $("loopLen").addEventListener("input", renderLoopControls);

  async function loopRoute(start, target, brg, scale) {
    const vias = C.loopVias(start, target, brg, scale);
    const profile = settings.profile === "fastest" ? "nohwy" : settings.profile;
    const pts = [{ c: start }, ...vias.map((c) => ({ c, via: true })), { c: start }];
    const routes = await engineRoute(pts, C.profileCosting(profile, settings), 0);
    const r = routes[0];
    r.backup = !!routes.backup;
    r.vias = vias;
    return r;
  }

  $("loopGo").addEventListener("click", async () => {
    const start = state.loopStart || (state.pos && state.pos.c) || (state.waypoints[0] && state.waypoints[0].c);
    if (!start) {
      state.wantCentre = true;
      startWatch();
      return toast("Finding your location — or tap the map to pick where the loop starts");
    }
    if (!state.online) return setStatus("loopStatus", "No signal. Loops need a connection to plan.", "warn");
    const token = ++state.loopToken;
    const target = parseFloat($("loopLen").value) * unitM();
    const dirs = settings.loopDir === "any"
      ? [0, 90, 180, 270]
      : [-40, 0, 40].map((d) => (parseFloat(settings.loopDir) + d + 360) % 360);
    state.loopOptions = [];
    renderLoops();
    for (let i = 0; i < dirs.length; i++) {
      setStatus("loopStatus", "Planning loop " + (i + 1) + " of " + dirs.length + "…", "busy");
      try {
        let r = await loopRoute(start, target, dirs[i], 0.72);
        const ratio = r.distance / target;
        if (ratio > 1.25 || ratio < 0.75) {
          await sleep(300);
          const again = await loopRoute(start, target, dirs[i], Math.max(0.3, Math.min(1.1, 0.72 / ratio)));
          if (Math.abs(again.distance - target) < Math.abs(r.distance - target)) r = again;
        }
        if (token !== state.loopToken) return;
        const stops = [{ c: start, name: "Loop start" }, ...r.vias.map((c) => ({ c })), { c: start, name: "Loop start" }];
        const route = joinLegs([r], [stops[0], stops[stops.length - 1]]);
        route.name = dist(route.distance) + " loop · " + C.compass(dirs[i]);
        // Keep the shaping points as stops so a reroute mid-ride still completes the loop.
        route.stops = stops.map((s, k) => ({
          c: s.c, name: s.name || null,
          along: k === 0 ? 0 : k === stops.length - 1 ? route.length
            : C.nearestOnRoute(route.coords, route.cum, s.c).along,
        }));
        state.loopOptions.push(route);
        state.loopOptions.sort((a, b) => b.analysis.score - a.analysis.score);
        renderLoops();
      } catch (e) {
        if (e.kind === "engine") {
          probe();
          break;
        }
      }
      await sleep(300);
    }
    if (token !== state.loopToken) return;
    setStatus("loopStatus", state.loopOptions.length ? "" : "No loops found from there. Try a different start or length.",
      state.loopOptions.length ? "" : "warn");
  });

  function renderLoops() {
    $("loopList").replaceChildren(
      ...state.loopOptions.map((r) =>
        h("button", {
          class: "item", type: "button",
          onclick: () => {
            state.planToken++;
            setWaypoints(r.stops.map((s) => ({ c: s.c, name: s.name || null, profile: null })), false);
            setRoute(r, true);
            setStatus("status", "");
            showTab("plan");
          },
        },
          h("b", { text: r.name }),
          h("span", { text: C.fmtDur(r.duration) + " · twist " + r.analysis.score + " · " + r.analysis.curvyPct + "% curves" })))
    );
  }

  /* ---------- GPX and saved routes ---------- */

  function exportGPX() {
    const r = state.route;
    if (!r) return;
    const blob = new Blob([C.toGPX(r.name || "R1 route", r.coords)], { type: "application/gpx+xml" });
    const a = h("a", { href: URL.createObjectURL(blob), download: (r.name || "r1-route").replace(/[^\w\- ]+/g, "").trim() + ".gpx" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  $("gpxIn").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const parsed = C.parseGPX(await file.text());
      if (parsed.coords.length < 2) return toast("No track found in that file");
      const coords = parsed.coords;
      const route = finishRoute({
        coords, maneuvers: [], distance: 0, duration: 0, unpaved: 0, imported: true,
        name: parsed.name || file.name.replace(/\.gpx$/i, ""),
        stops: [{ c: coords[0], along: 0 }, { c: coords[coords.length - 1], along: 0 }],
      });
      route.stops[1].along = route.length;
      state.planToken++;
      setWaypoints([], false);
      setRoute(route, true);
      setStatus("status", "");
    } catch (err) {
      toast("Could not read that file");
    }
  });

  const round5 = (c) => [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5];

  function saveCurrentRoute() {
    const r = state.route;
    if (!r) return;
    const list = store.get("r1.routes", []);
    list.unshift({
      id: Date.now().toString(36),
      name: r.name || "Route",
      at: Date.now(),
      distance: r.distance, duration: r.duration, unpaved: r.unpaved || 0, score: r.analysis.score,
      imported: !!r.imported,
      coords: r.coords.map(round5),
      maneuvers: r.maneuvers.map((m) => ({ text: m.text, say: m.say, kind: m.kind, along: Math.round(m.along), mask: m.mask })),
      stops: r.stops.map((s) => ({ c: round5(s.c), name: s.name || null, along: Math.round(s.along || 0) })),
    });
    if (!store.set("r1.routes", list.slice(0, 30))) return toast("Storage is full — delete a saved route first");
    toast("Route saved — it will open without signal");
    renderSaved();
  }

  function renderSaved() {
    const list = store.get("r1.routes", []);
    const box = $("savedList");
    if (!list.length) {
      box.replaceChildren(h("p", { class: "hint", text: "Routes you save appear here and open without signal." }));
      return;
    }
    box.replaceChildren(
      ...list.map((rec) =>
        h("div", { class: "item split" },
          h("button", {
            type: "button", class: "grow",
            onclick: () => {
              const route = finishRoute({
                coords: rec.coords, maneuvers: rec.maneuvers, distance: rec.distance, duration: rec.duration,
                unpaved: rec.unpaved, imported: rec.imported, name: rec.name,
                stops: rec.stops.map((s) => Object.assign({}, s)),
              });
              route.stops[route.stops.length - 1].along = route.length;
              state.planToken++;
              setWaypoints(rec.imported ? [] : rec.stops.map((s) => ({ c: s.c, name: s.name, profile: null })), false);
              setRoute(route, true);
              setStatus("status", "");
              showTab("plan");
            },
          },
            h("b", { text: rec.name }),
            h("span", { text: dist(rec.distance) + " · twist " + rec.score + " · " + new Date(rec.at).toLocaleDateString() })),
          h("button", {
            type: "button", class: "x", "aria-label": "Delete " + rec.name, text: "×",
            onclick: () => {
              store.set("r1.routes", store.get("r1.routes", []).filter((x) => x.id !== rec.id));
              renderSaved();
            },
          })))
    );
  }

  /* ---------- offline map regions ---------- */

  const canOffline = "caches" in window && "serviceWorker" in navigator && window.isSecureContext;
  const getRegions = () => store.get("r1.regions", []);

  /** Where the map tiles, fonts and icons live right now (read from the live style). */
  async function loadMapMeta() {
    if (state.mapMeta && Date.now() - state.mapMeta.at < 600000) return state.mapMeta;
    const style = await (await fetch(STYLE_URL)).json();
    const src = Object.values(style.sources || {}).find((s) => s.type === "vector");
    if (!src) throw new Error("no vector source");
    let template = src.tiles && src.tiles[0];
    if (!template && src.url) template = (await (await fetch(src.url)).json()).tiles[0];
    const assets = [];
    if (style.glyphs) {
      const stacks = new Set();
      for (const layer of style.layers || []) {
        const f = layer.layout && layer.layout["text-font"];
        if (Array.isArray(f) && f.every((x) => typeof x === "string")) stacks.add(f.join(","));
      }
      for (const stack of stacks) {
        for (const range of ["0-255", "256-511", "8192-8447"]) {
          assets.push(style.glyphs.replace("{fontstack}", stack).replace("{range}", range));
        }
      }
    }
    if (typeof style.sprite === "string") {
      for (const suffix of [".json", ".png", "@2x.json", "@2x.png"]) assets.push(style.sprite + suffix);
    }
    state.mapMeta = { at: Date.now(), template, version: C.tilesetVersion(template), assets };
    return state.mapMeta;
  }

  async function renderOffline() {
    const info = $("offInfo");
    if (!canOffline) {
      info.textContent = "Offline maps need the app opened over https (not as a local file).";
      $("dlRoute").disabled = $("dlView").disabled = true;
      return;
    }
    $("dlRoute").disabled = !state.route;
    let line = "Save just the strip of map around a route, or the area on screen — usually a few MB, not a whole country.";
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        if (e.usage != null && e.quota) line += " Using " + C.fmtBytes(e.usage) + " of " + C.fmtBytes(e.quota) + " available.";
      }
    } catch (e) { /* estimate is optional */ }
    info.textContent = line;

    let current = null;
    if (state.online) {
      try {
        current = (await loadMapMeta()).version;
      } catch (e) { /* no update check without signal */ }
    }
    const regions = getRegions();
    $("regions").replaceChildren(
      ...(regions.length ? regions : []).map((rg) => {
        const stale = current && current.id && rg.version && rg.version !== current.id;
        return h("div", { class: "item split" },
          h("div", { class: "grow" },
            h("b", { text: rg.name }),
            h("span", { text: C.fmtBytes(rg.bytes) + " · " + rg.count + " tiles · saved " + new Date(rg.at).toLocaleDateString() }),
            h("span", { text: "Map data from " + (rg.date || "unknown date") + (stale ? " — newer data (" + (current.date || "new") + ") is available" : state.online && current ? " — up to date" : "") })),
          stale && h("button", { type: "button", class: "btn mint small", text: "Update", onclick: () => startDownload(rg.keys.split(" "), rg.name, rg.id) }),
          h("button", { type: "button", class: "x", "aria-label": "Delete " + rg.name, text: "×", onclick: () => deleteRegion(rg.id) }));
      }),
      ...(regions.length ? [] : [h("p", { class: "hint", text: "No saved maps yet." })])
    );
  }

  function askDownload(kind) {
    if (!canOffline) return renderOffline();
    if (!state.online) return toast("Connect to save a map");
    if (state.download) return toast("A download is already running");
    let keys;
    let name;
    if (kind === "route") {
      const r = state.route;
      if (!r) return toast("Plan or open a route first");
      keys = C.tilesForCorridor(r.coords, { minZoom: 0, maxZoom: 14, buffer: 1 });
      name = (r.name || "Route") + " corridor";
    } else {
      const b = map.getBounds();
      keys = C.tilesForBounds([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
        { minZoom: 0, maxZoom: 14, limit: MAX_REGION_TILES + 1 });
      const c = map.getCenter();
      name = "Area near " + c.lat.toFixed(2) + ", " + c.lng.toFixed(2);
    }
    const box = $("dlConfirm");
    const close = () => (box.hidden = true);
    if (keys.length > MAX_REGION_TILES) {
      box.replaceChildren(
        h("div", { text: kind === "route"
          ? "This route is too long to save in one piece. Split it into days and save each day's ride."
          : "That area is too big to save in one piece. Zoom in closer and try again." }),
        h("div", { class: "row" }, h("button", { class: "btn ghost", type: "button", text: "OK", onclick: close })));
    } else {
      box.replaceChildren(
        h("b", { text: name }),
        h("div", { text: keys.length + " map tiles · about " + C.fmtBytes(C.estimateBytes(keys)) + ". Tiles you already have are skipped." }),
        h("div", { class: "row" },
          h("button", { class: "btn mint", type: "button", text: "Download", onclick: () => { close(); startDownload(keys, name); } }),
          h("button", { class: "btn ghost", type: "button", text: "Cancel", onclick: close })));
    }
    box.hidden = false;
  }
  $("dlRoute").addEventListener("click", () => askDownload("route"));
  $("dlView").addEventListener("click", () => askDownload("view"));

  async function startDownload(keys, name, replaceId) {
    if (state.download) return;
    const ctl = new AbortController();
    state.download = ctl;
    $("dlProgress").hidden = false;
    $("dlBar").style.width = "0%";
    $("dlLabel").textContent = "Preparing…";
    $("dlCancel").onclick = () => ctl.abort();
    const added = [];
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const meta = await loadMapMeta();
      const cache = await caches.open(TILE_CACHE);
      const queue = keys.slice();
      let done = 0;
      let bytes = 0;
      let failed = 0;
      const worker = async () => {
        while (queue.length && !ctl.signal.aborted) {
          const key = queue.pop();
          const id = TILE_KEY + key;
          try {
            let res = replaceId ? null : await cache.match(id);
            if (!res) {
              res = await fetch(C.tileUrl(meta.template, key), { signal: ctl.signal });
              if (res.ok) {
                await cache.put(id, res.clone());
                added.push(id);
              } else if (res.status !== 404 && res.status !== 204) failed++;
            }
            if (res.ok) {
              const size = (await res.blob()).size; // read first: workers share `bytes`
              bytes += size;
            }
          } catch (e) {
            if (!ctl.signal.aborted) failed++;
          }
          done++;
          if (done % 5 === 0 || done === keys.length) {
            $("dlBar").style.width = Math.round((100 * done) / keys.length) + "%";
            $("dlLabel").textContent = "Downloading " + name + " — " + done + " of " + keys.length + " · " + C.fmtBytes(bytes);
          }
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      if (ctl.signal.aborted) throw fail("cancel", "cancelled");
      if (failed > keys.length * 0.2) throw fail("engine", "too many failures");

      const assets = await caches.open(ASSET_CACHE);
      await Promise.all(meta.assets.map(async (url) => {
        try {
          if (!(await assets.match(url))) {
            const res = await fetch(url);
            if (res.ok) await assets.put(url, res);
          }
        } catch (e) { /* fonts fill in as the map is viewed */ }
      }));

      const regions = getRegions().filter((r) => r.id !== replaceId);
      regions.unshift({
        id: replaceId || Date.now().toString(36), name, keys: keys.join(" "), count: keys.length, bytes,
        at: Date.now(), version: meta.version.id, date: meta.version.date,
      });
      if (!store.set("r1.regions", regions)) throw fail("engine", "storage full");
      toast(name + " saved for offline" + (failed ? " (" + failed + " tiles missed)" : ""));
    } catch (e) {
      // Leave no half-saved region behind, unless another region owns the tile.
      const owned = new Set(getRegions().flatMap((r) => r.keys.split(" ")));
      const cache = await caches.open(TILE_CACHE);
      await Promise.all(added.filter((id) => !owned.has(id.slice(TILE_KEY.length))).map((id) => cache.delete(id)));
      toast(e.kind === "cancel" ? "Download cancelled" : "Download failed — check your signal and storage, then try again");
      if (e.kind !== "cancel") probe();
    } finally {
      state.download = null;
      $("dlProgress").hidden = true;
      renderOffline();
    }
  }

  async function deleteRegion(id) {
    const regions = getRegions();
    const gone = regions.find((r) => r.id === id);
    if (!gone) return;
    const rest = regions.filter((r) => r.id !== id);
    const keep = new Set(rest.flatMap((r) => r.keys.split(" ")));
    const cache = await caches.open(TILE_CACHE);
    await Promise.all(gone.keys.split(" ").filter((k) => !keep.has(k)).map((k) => cache.delete(TILE_KEY + k)));
    store.set("r1.regions", rest);
    toast("Removed " + gone.name);
    renderOffline();
  }

  /* ---------- tabs, preferences, startup ---------- */

  function showTab(name) {
    state.tab = name;
    document.querySelectorAll(".tabs [role=tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
    for (const p of ["plan", "loop", "offline", "saved"]) $("p-" + p).hidden = p !== name;
    $("sheet").classList.remove("collapsed");
    if (name === "offline") renderOffline();
    if (name === "saved") renderSaved();
    if (name === "loop") renderLoopControls();
  }
  document.querySelectorAll(".tabs [role=tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("grip").addEventListener("click", () => $("sheet").classList.toggle("collapsed"));

  function renderProfiles() {
    $("profiles").replaceChildren(
      ...Object.keys(C.PROFILES).map((k) =>
        h("button", {
          type: "button", role: "radio", "aria-checked": String(settings.profile === k), text: C.PROFILES[k].label,
          onclick: () => {
            settings.profile = k;
            saveSettings();
            renderProfiles();
            renderWaypoints();
            planRoute();
          },
        }))
    );
  }

  function bindPref(id, key, replan) {
    const el = $(id);
    if (el.type === "checkbox") el.checked = !!settings[key];
    else el.value = settings[key];
    el.addEventListener("change", () => {
      settings[key] = el.type === "checkbox" ? el.checked : el.value;
      saveSettings();
      if (replan) planRoute();
      if (key === "units") {
        renderRouteCard();
        renderLoopControls();
        drawRoute(false);
      }
    });
  }
  bindPref("surface", "surface", true);
  bindPref("avoidTolls", "avoidTolls", true);
  bindPref("avoidFerries", "avoidFerries", true);
  bindPref("voice", "voice", false);
  bindPref("units", "units", false);


  renderProfiles();
  renderWaypoints();
  renderLoopControls();
  renderNet();
  $("dlRoute").disabled = true;
  probe();

  if (canOffline) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
