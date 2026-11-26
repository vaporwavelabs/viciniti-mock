// Run with: node --test r1/tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../core.js");

const START = [-117.0, 33.0];

function straight(lengthM, n = 50) {
  return Array.from({ length: n + 1 }, (_, i) => C.destination(START, 90, (lengthM * i) / n));
}

// A road that weaves left-right in arcs of the given radius.
function weave(radius, arcs = 8) {
  const pts = [];
  let centre = C.destination(START, 0, radius);
  let from = 180;
  for (let a = 0; a < arcs; a++) {
    const dir = a % 2 === 0 ? -1 : 1;
    for (let d = 0; d <= 120; d += 4) pts.push(C.destination(centre, from + dir * d, radius));
    const end = pts[pts.length - 1];
    const out = from + dir * 120;
    centre = C.destination(end, out, radius);
    from = out + 180;
  }
  return pts;
}

test("distance and bearing basics", () => {
  const b = C.destination(START, 90, 1000);
  assert.ok(Math.abs(C.haversine(START, b) - 1000) < 0.5);
  assert.ok(Math.abs(C.bearing(START, b) - 90) < 0.1);
});

test("straight road scores zero", () => {
  const a = C.twistAnalysis(straight(5000));
  assert.equal(a.score, 0);
  assert.equal(a.curvyPct, 0);
});

test("tighter curves score higher, capped at 200", () => {
  const gentle = C.twistAnalysis(weave(150));
  const tight = C.twistAnalysis(weave(25));
  assert.ok(gentle.score > 100, "gentle weave " + gentle.score);
  assert.ok(tight.score >= gentle.score);
  assert.ok(tight.score <= 200);
  assert.ok(tight.tightCorners >= 1);
  assert.ok(gentle.curvyPct > 80);
});

test("mixed road lands between straight and twisty", () => {
  const road = straight(6000).concat(weave(80).map((p) => [p[0] + 0.0648, p[1]]));
  const s = C.twistAnalysis(road).score;
  assert.ok(s > 10 && s < 190, "score " + s);
});

test("junction turns are not counted as curves", () => {
  const a = straight(1000, 20);
  const corner = a[a.length - 1];
  const b = Array.from({ length: 20 }, (_, i) => C.destination(corner, 0, 50 * (i + 1)));
  const road = a.concat(b);
  const raw = C.twistAnalysis(road);
  const masked = C.twistAnalysis(road, { mask: [1000] });
  assert.ok(raw.score > 0);
  assert.equal(masked.score, 0);
});

test("twist features cover the whole line", () => {
  const an = C.twistAnalysis(straight(2000).concat(weave(60).map((p) => [p[0] + 0.0216, p[1]])));
  const fc = C.twistFeatures(an);
  assert.ok(fc.features.length > 2);
  const count = fc.features.reduce((n, f) => n + f.geometry.coordinates.length - 1, 0);
  assert.equal(count, an.points.length - 1);
});

test("out-and-back spur is detected", () => {
  const out = straight(3000);
  const spur = out.concat(out.slice().reverse());
  assert.ok(C.spurFraction(spur) > 0.4);
  assert.ok(C.spurFraction(out) < 0.01);
});

test("pickBest prefers curvier route within budget and rejects long detours", () => {
  const mk = (score, distance, coords) => ({ route: { distance, coords }, analysis: { score } });
  const line = straight(3000);
  const base = mk(20, 10000, line);
  const better = mk(90, 12500, line);
  const tooFar = mk(180, 16000, line);
  assert.equal(C.pickBest([base, better, tooFar], "winding"), better);
  assert.equal(C.pickBest([base, better, tooFar], "twisty"), tooFar);
  assert.equal(C.pickBest([base, better], "fastest"), base);
  const spur = mk(95, 12500, line.concat(line.slice().reverse()));
  assert.equal(C.pickBest([base, better, spur], "winding"), better);
});

test("candidate vias scale with profile and skip short hops", () => {
  const b = C.destination(START, 45, 40000);
  assert.equal(C.candidateVias(START, b, "fastest").length, 0);
  assert.equal(C.candidateVias(START, b, "winding").length, 4);
  assert.equal(C.candidateVias(START, b, "twisty").length, 8);
  assert.equal(C.candidateVias(START, C.destination(START, 0, 1500), "twisty").length, 0);
  const v = C.candidateVias(START, b, "winding")[0][0];
  const mid = C.destination(START, 45, 20000);
  assert.ok(Math.abs(C.haversine(mid, v) - 6000) < 50);
});

test("loop vias form a ring through the start", () => {
  const target = 100000;
  const vias = C.loopVias(START, target, 0);
  assert.equal(vias.length, 3);
  const r = (target * 0.72) / (2 * Math.PI);
  const centre = C.destination(START, 0, r);
  for (const v of vias) assert.ok(Math.abs(C.haversine(centre, v) - r) < 5);
  assert.ok(vias[1][1] > START[1], "far point is north of start");
});

test("polyline decoding (precision 6 and 5)", () => {
  const enc = (coords, f) => {
    let out = "";
    let pl = 0;
    let pg = 0;
    const one = (v) => {
      v = v < 0 ? ~(v << 1) : v << 1;
      while (v >= 0x20) {
        out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
        v >>= 5;
      }
      out += String.fromCharCode(v + 63);
    };
    for (const c of coords) {
      const la = Math.round(c[1] * f);
      const lo = Math.round(c[0] * f);
      one(la - pl);
      one(lo - pg);
      pl = la;
      pg = lo;
    }
    return out;
  };
  const coords = [[-117.123456, 32.654321], [-117.2, 32.7], [-116.9, 32.65]];
  const got = C.decodePolyline(enc(coords, 1e6), 6);
  got.forEach((c, i) => {
    assert.ok(Math.abs(c[0] - coords[i][0]) < 1e-6 && Math.abs(c[1] - coords[i][1]) < 1e-6);
  });
  assert.deepEqual(C.decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@", 5), [
    [-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252],
  ]);
});

test("Valhalla request and response shaping", () => {
  const req = C.buildValhallaRequest(
    [{ c: [-117, 33] }, { c: [-116.9, 33.1], via: true }, { c: [-116.8, 33] }],
    C.profileCosting("winding", { surface: "paved", avoidTolls: true }),
    2
  );
  assert.equal(req.costing, "motorcycle");
  assert.equal(req.locations[1].type, "through");
  assert.equal(req.costing_options.motorcycle.use_highways, 0);
  assert.equal(req.costing_options.motorcycle.use_tolls, 0);
  assert.equal(req.costing_options.motorcycle.use_trails, 0);
  assert.equal(req.alternates, undefined, "alternates only for two-point requests");
  assert.equal(C.profileCosting("fastest", { surface: "gravel" }).use_trails, 1);
  assert.equal(C.profileCosting("fastest", {}).use_highways, 1);

  // "_p~iF~ps|U_ulLnnqC" at precision 6 is a two-point shape.
  const shape = "_izlhA~rlgdF_{geC~ywl@";
  const routes = C.parseValhalla({
    trip: {
      summary: { length: 12.5, time: 900, has_highway: true },
      legs: [{
        shape,
        maneuvers: [
          { type: 1, instruction: "Head north.", begin_shape_index: 0, length: 10 },
          { type: 15, instruction: "Turn left.", begin_shape_index: 1, length: 2.5, rough: true },
          { type: 4, instruction: "Arrive.", begin_shape_index: 1, length: 0 },
        ],
      }],
    },
    alternates: [{ trip: { summary: { length: 14, time: 1000 }, legs: [{ shape, maneuvers: [] }] } }],
  });
  assert.equal(routes.length, 2);
  assert.equal(routes[0].distance, 12500);
  assert.equal(routes[0].maneuvers[1].kind, "left");
  assert.equal(routes[0].maneuvers[1].mask, true);
  assert.equal(routes[0].maneuvers[0].mask, false);
  assert.equal(routes[0].unpaved, 2500);
  assert.ok(routes[0].maneuvers[1].along > 0);
  assert.equal(routes[0].hasHighway, true);
});

test("OSRM response shaping", () => {
  const routes = C.parseOSRM({
    routes: [{
      distance: 1500, duration: 120,
      geometry: { coordinates: [[-117, 33], [-117, 33.01], [-116.99, 33.01]] },
      legs: [{ steps: [
        { distance: 1100, name: "Oak St", maneuver: { type: "depart" } },
        { distance: 400, name: "Pine Rd", maneuver: { type: "turn", modifier: "sharp right" } },
        { distance: 0, name: "", maneuver: { type: "arrive" } },
      ] }],
    }],
  });
  assert.equal(routes[0].maneuvers.length, 3);
  assert.equal(routes[0].maneuvers[1].kind, "sharp-right");
  assert.equal(routes[0].maneuvers[1].along, 1100);
  assert.match(routes[0].maneuvers[1].text, /sharply right onto Pine Rd/);
});

test("nearest point on route and day splits", () => {
  const road = straight(10000, 100);
  const cum = C.cumulative(road);
  const off = C.destination(C.pointAt(road, cum, 4000), 0, 120);
  const near = C.nearestOnRoute(road, cum, off);
  assert.ok(Math.abs(near.dist - 120) < 2);
  assert.ok(Math.abs(near.along - 4000) < 5);
  const windowed = C.nearestOnRoute(road, cum, off, 38, 20);
  assert.ok(Math.abs(windowed.along - 4000) < 5);
  const days = C.splitDays(road, cum, 4000);
  assert.deepEqual(days.map((d) => d.day), [1, 2]);
  assert.equal(C.splitDays(road, cum, 20000).length, 0);
});

test("corridor tiles stay small and include the route's own tiles", () => {
  const road = straight(100000, 400);
  const keys = C.tilesForCorridor(road, { minZoom: 0, maxZoom: 14 });
  const t = C.lngLatToTile(road[200][0], road[200][1], 14);
  assert.ok(keys.includes("14/" + t[0] + "/" + t[1]));
  assert.ok(keys.includes("0/0/0"));
  assert.ok(keys.length < 1200, "tiles " + keys.length);
  const box = C.tilesForBounds([-117.3, 32.6, -116.9, 33.0], { minZoom: 0, maxZoom: 14 });
  assert.ok(box.length > keys.length / 4);
  const capped = C.tilesForBounds([-125, 30, -100, 49], { maxZoom: 14, limit: 500 });
  assert.equal(capped.length, 500);
  assert.equal(capped.truncated, true);
  assert.ok(C.estimateBytes(keys) > 1e6);
});

test("tile URLs and map-data version", () => {
  const tpl = "https://tiles.example/planet/20261118_001001_pt/{z}/{x}/{y}.pbf";
  assert.equal(C.tileUrl(tpl, "14/2861/6611"), "https://tiles.example/planet/20261118_001001_pt/14/2861/6611.pbf");
  assert.deepEqual(C.tilesetVersion(tpl), { id: "20261118_001001_pt", date: "2026-11-18" });
  assert.equal(C.tilesetVersion("https://x/{z}/{x}/{y}.pbf").date, null);
});

test("GPX round trip keeps the exact line", () => {
  const road = weave(60, 2);
  const gpx = C.toGPX("Palomar <south> & back", road);
  const parsed = C.parseGPX(gpx);
  assert.equal(parsed.name, "Palomar <south> & back");
  assert.equal(parsed.coords.length, road.length);
  parsed.coords.forEach((c, i) => assert.ok(C.haversine(c, road[i]) < 0.2));
  const rte = C.parseGPX('<gpx><rte><name>R</name><rtept lon="-117.1" lat="33.2"/><rtept lat="33.3" lon="-117.2"></rtept></rte></gpx>');
  assert.deepEqual(rte.coords, [[-117.1, 33.2], [-117.2, 33.3]]);
});

test("formatting", () => {
  assert.equal(C.fmtDist(1609.344 * 12.34, "mi"), "12.3 mi");
  assert.equal(C.fmtDist(120, "mi"), "400 ft");
  assert.equal(C.fmtDist(850, "km"), "850 m");
  assert.equal(C.fmtDist(12340, "km"), "12.3 km");
  assert.equal(C.fmtDur(5100), "1 h 25 min");
  assert.equal(C.fmtDur(600), "10 min");
  assert.equal(C.fmtBytes(14.2e6), "14 MB");
  assert.equal(C.compass(50), "NE");
  assert.equal(C.compass(359), "N");
});
