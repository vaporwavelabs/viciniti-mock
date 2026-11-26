# Viciniti mobile mock

Open **index.html** in a browser. No build.

Live preview:
https://raw.githack.com/vaporwavelabs/viciniti-mock/main/index.html

Flow: Get Started → Join Ride → Coast loop → live HUD.

---

# R1 Project

Motorcycle route planner in `r1/`. Open **r1/index.html** over https (no build step).

What it does

- **Twisty routing** – four route styles (Fastest, No highways, Winding, Twisty). Winding and
  Twisty scout several detours per leg and keep the one with the best twist score for the
  extra distance. Each leg of a trip can use its own style, and the default style is yours to set.
- **Twist score (0–200)** – measured from the turning radius of the road itself; the route line
  is coloured from straight to hairpin. Junction turns are not counted as curves.
- **Road preferences** – pavement only / some unpaved / gravel friendly, avoid tolls, avoid
  ferries. The route card reports unpaved distance, highway, toll and ferry use.
- **Round trips** – pick a length and a direction, get loops ranked by twist score.
- **Offline maps** – save just the corridor around a route (or the area on screen) instead of
  a country-sized package. Size is shown before download; each saved region shows the date of
  its map data and offers an update when newer data exists.
- **Automatic online/offline** – no manual switch. Saved maps and saved routes keep working
  without signal; off-route guidance points you back and reroutes when signal returns.
- **Ride mode** – turn-by-turn with voice, speed, distance left, arrival time, screen kept awake.
- **GPX** – export any route; imported tracks are followed exactly as recorded, never re-routed.
- **Multi-day** – split a long route into days of a set distance.

Services used (all open, no keys): OpenFreeMap tiles, Valhalla motorcycle routing (FOSSGIS
public server) with the OSRM demo server as backup, Photon place search. The public routing
servers are shared fair-use services — fine for prototyping, not for a launched product.

Tests: `node --test r1/tests/core.test.js`
