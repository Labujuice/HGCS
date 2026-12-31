// Online terrain elevation check (C14): real Open-Meteo fetch + profile math.
// Run: node scripts/terrain_check.mjs   (needs internet; exits 2 offline)
import { buildElevationUrl, parseElevationResponse, terrainProfile } from "../web-ui/src/features/geo.ts";

const items = [
  { lat: 24.7746, lon: 121.0446, alt: 50 },
  { lat: 24.7846, lon: 121.0546, alt: 60 },
];
const url = buildElevationUrl(items);
let res;
try {
  res = await fetch(url);
} catch (e) {
  console.log(`SKIP terrain online fetch (offline): ${e.message}`);
  process.exit(2);
}
if (!res.ok) { console.log(`FAIL terrain HTTP ${res.status}`); process.exit(1); }
const elev = parseElevationResponse(await res.json());
let i = 0;
const profile = terrainProfile(items, () => elev[i++] ?? 0);
console.log("elevations", elev, "profile", profile);
const ok = elev.length === 2 && elev.every((e) => e > -500 && e < 9000)
  && profile.every((p) => Math.abs(p.clearanceM - (p.alt - p.terrainM)) < 1e-9);
console.log(ok ? "PASS terrain online elevation + profile" : "FAIL terrain profile");
process.exit(ok ? 0 : 1);
