// Run: node --test tests/features/features.test.ts   (from web-ui/)
// Node 24 type-stripping imports the .ts sources directly; no build step.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  exportPlan,
  importPlan,
  exportKML,
  importKML,
  exportGPX,
  importGPX,
  exportParams,
  importParams,
  diffParams,
  makeMissionItem,
  type PlanData,
} from "../../src/features/planio.ts";
import {
  haversine,
  bearing,
  destinationPoint,
  missionStats,
  terrainProfile,
  buildElevationUrl,
  parseElevationResponse,
  fetchElevation,
  pointInPolygon,
  fenceViolation,
} from "../../src/features/geo.ts";
import {
  surveyToMission,
  corridorScan,
  corridorToMission,
  structureScan,
  perimeterScan,
} from "../../src/features/survey.ts";
import {
  searchParams,
  categorizeParam,
  validateParamValue,
  type ParamDef,
} from "../../src/features/params.ts";
import { parseTlog, ulogHeaderStats, dataflashStats } from "../../src/features/logs.ts";
import {
  loadSettings,
  saveSettings,
  convertUnit,
  formatUnit,
  DEFAULT_SETTINGS,
} from "../../src/features/settings.ts";
import { preflightChecks, preflightPassed, failsafeParams } from "../../src/features/preflight.ts";
import { gamepadToManualControl } from "../../src/features/joystick.ts";
import {
  fixedWingTakeoffPattern,
  fixedWingLandingPattern,
} from "../../src/features/fwplan.ts";

const approx = (a: number, b: number, eps: number, msg?: string) =>
  assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} !~= ${b} (eps ${eps})`);

function samplePlan(): PlanData {
  return {
    home: { lat: 24.8, lon: 120.97, alt: 30 },
    mission: [
      makeMissionItem({ command: 22, lat: 24.8, lon: 120.97, alt: 20 }),
      makeMissionItem({
        command: 16,
        lat: 24.801,
        lon: 120.971,
        alt: 50,
        param1: 5,
        param2: 2,
        param4: 90,
        autocontinue: false,
      }),
      makeMissionItem({ command: 16, lat: 24.802, lon: 120.97, alt: 50, complexType: "survey" }),
      makeMissionItem({ command: 21, lat: 24.8, lon: 120.97, alt: 0 }),
    ],
    fence: {
      polygons: [
        {
          inclusion: true,
          points: [
            { lat: 24.79, lon: 120.96 },
            { lat: 24.79, lon: 120.98 },
            { lat: 24.81, lon: 120.98 },
            { lat: 24.81, lon: 120.96 },
          ],
        },
        {
          inclusion: false,
          points: [
            { lat: 24.82, lon: 120.99 },
            { lat: 24.82, lon: 121.0 },
            { lat: 24.83, lon: 121.0 },
          ],
        },
      ],
      circles: [
        { lat: 24.8, lon: 120.97, radius: 500, inclusion: true },
        { lat: 24.85, lon: 121.02, radius: 100, inclusion: false },
      ],
    },
    rally: [{ lat: 24.8005, lon: 120.9705, alt: 40 }],
  };
}

function assertPlanRoundTrip(back: PlanData, orig: PlanData) {
  assert.equal(back.mission.length, orig.mission.length);
  back.mission.forEach((item, i) => {
    const o = orig.mission[i];
    assert.equal(item.command, o.command);
    assert.equal(item.frame, o.frame);
    approx(item.lat, o.lat, 1e-9);
    approx(item.lon, o.lon, 1e-9);
    approx(item.alt, o.alt, 1e-9);
    approx(item.param1, o.param1, 1e-9);
    approx(item.param4, o.param4, 1e-9);
    assert.equal(item.autocontinue, o.autocontinue);
    assert.equal(item.complexType, o.complexType);
  });
  assert.deepEqual(back.fence.polygons, orig.fence.polygons);
  assert.deepEqual(back.fence.circles, orig.fence.circles);
  assert.deepEqual(back.rally, orig.rally);
  assert.deepEqual(back.home, orig.home);
}

// ------------------------------------------------------------------ planio

test("plan: QGC .plan round-trip", () => {
  const plan = samplePlan();
  const text = exportPlan(plan);
  const doc = JSON.parse(text);
  assert.equal(doc.fileType, "Plan");
  assert.equal(doc.mission.items[0].type, "SimpleItem");
  assert.equal(doc.mission.items[2].type, "ComplexItem");
  assertPlanRoundTrip(importPlan(text), plan);
});

test("plan: import QGC-style complex item without top-level params flattens", () => {
  const doc = {
    fileType: "Plan",
    version: 1,
    mission: {
      items: [
        {
          type: "ComplexItem",
          complexItemType: "survey",
          TransectStyleComplexItem: {
            Items: [
              { type: "SimpleItem", command: 16, frame: 3, autoContinue: true, params: [0, 0, 0, 0, 1, 2, 30] },
              { type: "SimpleItem", command: 16, frame: 3, autoContinue: true, params: [0, 0, 0, 0, 3, 4, 30] },
            ],
          },
        },
      ],
      plannedHomePosition: [0, 0, 0],
    },
    geoFence: { circles: [], polygons: [] },
    rallyPoints: { points: [] },
  };
  const plan = importPlan(JSON.stringify(doc));
  assert.equal(plan.mission.length, 2);
  assert.equal(plan.mission[1].lat, 3);
  assert.equal(plan.home, undefined);
});

test("plan: import rejects garbage", () => {
  assert.throws(() => importPlan("not json"));
  assert.throws(() => importPlan('{"fileType":"Nope"}'));
});

test("plan: KML round-trip", () => {
  const plan = samplePlan();
  assertPlanRoundTrip(importKML(exportKML(plan)), plan);
});

test("plan: GPX round-trip", () => {
  const plan = samplePlan();
  assertPlanRoundTrip(importGPX(exportGPX(plan)), plan);
});

test("plan: generic KML/GPX points import as waypoints", () => {
  const kml = `<kml><Document><Placemark><name>A</name><Point><coordinates>120.97,24.8,50</coordinates></Point></Placemark></Document></kml>`;
  const fromKml = importKML(kml);
  assert.equal(fromKml.mission.length, 1);
  assert.equal(fromKml.mission[0].alt, 50);
  const gpx = `<gpx version="1.1"><wpt lat="24.8" lon="120.97"><ele>50</ele><name>A</name></wpt></gpx>`;
  const fromGpx = importGPX(gpx);
  assert.equal(fromGpx.mission[0].command, 16);
  assert.throws(() => importGPX("<html></html>"));
});

test("params file: .param and JSON round-trip, QGC 5-column import", () => {
  const params = { RTL_ALT: 1500, FENCE_ENABLE: 1, WPNAV_SPEED: 500.5 };
  assert.deepEqual(importParams(exportParams(params)), params);
  assert.deepEqual(importParams(exportParams(params, "json")), params);
  assert.deepEqual(importParams("1\t1\tRTL_ALT\t1500\t6\n# comment\nFENCE_ENABLE,1\n"), {
    RTL_ALT: 1500,
    FENCE_ENABLE: 1,
  });
});

test("params file: diffParams added/removed/changed", () => {
  const diff = diffParams({ A: 1, B: 2, C: 3 }, { B: 2, C: 30, D: 4 });
  assert.deepEqual(diff.added, [{ name: "D", value: 4 }]);
  assert.deepEqual(diff.removed, [{ name: "A", value: 1 }]);
  assert.deepEqual(diff.changed, [{ name: "C", from: 3, to: 30 }]);
});

// --------------------------------------------------------------------- geo

test("geo: haversine / bearing / destinationPoint", () => {
  const a = { lat: 24.8, lon: 120.97 };
  const north = destinationPoint(a, 0, 1000);
  approx(north.lat, 24.8 + 1000 / 111195, 1e-4);
  approx(haversine(a, north), 1000, 1);
  approx(bearing(a, north), 0, 0.01);
  const east = destinationPoint(a, 90, 1000);
  approx(bearing(a, east), 90, 0.01);
  approx(haversine(a, east), 1000, 1);
  assert.equal(haversine(a, a), 0);
});

test("geo: missionStats distance/eta/count, positionless items skipped", () => {
  const items = [
    makeMissionItem({ lat: 24.8, lon: 120.97, alt: 0 }),
    makeMissionItem({ command: 177, lat: 0, lon: 0, alt: 0 }), // DO_JUMP
    makeMissionItem({ lat: 24.8, lon: 120.97, alt: 100 }),
  ];
  const stats = missionStats(items, 10);
  approx(stats.distanceM, 100, 0.01); // pure vertical leg
  approx(stats.etaSec, 10, 0.01);
  assert.equal(stats.count, 3);
  assert.equal(missionStats([], 10).distanceM, 0);
  assert.equal(missionStats(items, 0).etaSec, Number.POSITIVE_INFINITY);
});

test("geo: terrainProfile + elevation URL/parse/fetch (fake fetch)", async () => {
  const items = [makeMissionItem({ lat: 1, lon: 2, alt: 100 })];
  const profile = terrainProfile(items, () => 30);
  assert.equal(profile[0].clearanceM, 70);

  const url = buildElevationUrl([{ lat: 24.8, lon: 120.97 }, { lat: 24.81, lon: 120.98 }]);
  assert.ok(url.startsWith("https://api.open-meteo.com/v1/elevation?latitude=24.800000,24.810000"));
  assert.deepEqual(parseElevationResponse({ elevation: [10, 20] }, 2), [10, 20]);
  assert.throws(() => parseElevationResponse({ elevation: [10] }, 2));
  assert.throws(() => parseElevationResponse({}));

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ elevation: [42] }),
  });
  assert.deepEqual(await fetchElevation([{ lat: 1, lon: 2 }], fakeFetch), [42]);
  assert.deepEqual(await fetchElevation([], fakeFetch), []);
});

test("geo: pointInPolygon + fenceViolation", () => {
  const square = [
    { lat: 0, lon: 0 },
    { lat: 0, lon: 1 },
    { lat: 1, lon: 1 },
    { lat: 1, lon: 0 },
  ];
  assert.equal(pointInPolygon({ lat: 0.5, lon: 0.5 }, square), true);
  assert.equal(pointInPolygon({ lat: 2, lon: 0.5 }, square), false);
  assert.equal(pointInPolygon({ lat: 0, lon: 0.5 }, square), true); // boundary
  assert.equal(pointInPolygon({ lat: 0.5, lon: 0.5 }, []), false);

  const fence = {
    polygons: [{ inclusion: true, points: square }],
    circles: [{ lat: 0.5, lon: 0.5, radius: 1000, inclusion: true }],
  };
  assert.equal(fenceViolation({ lat: 0.5, lon: 0.5 }, fence).violated, false);
  const out = fenceViolation({ lat: 0.9, lon: 0.9 }, fence); // in polygon, outside circle
  assert.equal(out.violated, true);
  assert.equal(out.reasons.length, 1);
  assert.equal(fenceViolation({ lat: 5, lon: 5 }, { polygons: [], circles: [] }).violated, false);
  // Exclusion (no-fly) zones: inside one is a violation, outside is fine --
  // the inverse of inclusion, and the PR#9 P0 was confusing the two.
  const noFly = {
    polygons: [{ inclusion: false, points: square }],
    circles: [{ lat: 5, lon: 5, radius: 1000, inclusion: false }],
  };
  assert.equal(fenceViolation({ lat: 0.5, lon: 0.5 }, noFly).violated, true);
  assert.equal(fenceViolation({ lat: 5, lon: 5 }, noFly).violated, true);
  assert.equal(fenceViolation({ lat: 2, lon: 2 }, noFly).violated, false);
});

// ------------------------------------------------------------------ survey

const SQUARE = [
  { lat: 24.8, lon: 120.97 },
  { lat: 24.8, lon: 120.971 },
  { lat: 24.801, lon: 120.971 },
  { lat: 24.801, lon: 120.97 },
]; // ~101 m x 111 m

test("survey: surveyToMission lawnmower point count and bounds", () => {
  const items = surveyToMission(SQUARE, { spacing: 25, angleDeg: 0, alt: 50 });
  assert.ok(items.length >= 6, `expected >=6 items, got ${items.length}`);
  assert.ok(items.every((i) => i.command === 16 && i.alt === 50));
  assert.ok(items.every((i) => i.lat >= 24.7999 && i.lat <= 24.8011));
  assert.equal(surveyToMission(SQUARE.slice(0, 2), { spacing: 25, alt: 50 }).length, 0);
});

test("survey: corridorScan offsets and boustrophedon", () => {
  const line = [
    { lat: 24.8, lon: 120.97 },
    { lat: 24.8, lon: 120.972 }, // due east
  ];
  const path = corridorScan(line, 100, 50); // offsets -25, +25
  assert.equal(path.length, 4);
  // Offset -25 along the southward right-hand normal = 25 m north side.
  assert.ok(path[0].lat > 24.8);
  approx(haversine(path[0], line[0]), 25, 1);
  assert.ok(path[2].lat < 24.8);
  // Boustrophedon: second line starts at the east end.
  assert.ok(path[2].lon > path[3].lon);
  assert.equal(corridorScan(line, 40, 50).length, 2); // width <= spacing: centre line
  assert.equal(corridorToMission(line, 100, 50, { alt: 60 })[0].alt, 60);
  assert.deepEqual(corridorScan([line[0]], 100, 50), []);
});

test("survey: structureScan rings and perimeterScan", () => {
  const center = { lat: 24.8, lon: 120.97 };
  const pts = structureScan(center, 30, 20, 3, { pointsPerLayer: 8, layerSpacing: 5 });
  assert.equal(pts.length, 3 * 9); // closed rings
  approx(haversine(center, pts[0]), 30, 0.5);
  assert.equal(pts[0].alt, 20);
  assert.equal(pts[9].alt, 25);
  assert.equal(pts[18].alt, 30);
  approx(pts[0].lat, pts[8].lat, 1e-9); // ring closes

  const per = perimeterScan(SQUARE, 40);
  assert.equal(per.length, 5);
  assert.deepEqual({ lat: per[4].lat, lon: per[4].lon }, SQUARE[0]);
  const inset = perimeterScan(SQUARE, 40, 10);
  const centroid = { lat: 24.8005, lon: 120.9705 };
  assert.ok(haversine(inset[0], centroid) < haversine(SQUARE[0], centroid));
});

// ------------------------------------------------------------------ params

test("params: search ranking, categorize, validate", () => {
  const params: ParamDef[] = [
    { name: "RTL_ALT", value: 1500, description: "return altitude" },
    { name: "RTL_SPEED", value: 500 },
    { name: "WPNAV_SPEED", value: 500, description: "rtl cruise" },
    { name: "BATT_LOW_VOLT", value: 14 },
  ];
  assert.deepEqual(
    searchParams(params, "rtl").map((p) => p.name),
    ["RTL_ALT", "RTL_SPEED", "WPNAV_SPEED"],
  );
  assert.equal(searchParams(params, "").length, 4);
  assert.equal(searchParams(params, "zzz").length, 0);

  assert.equal(categorizeParam("FS_THR_ENABLE"), "Failsafe");
  assert.equal(categorizeParam("NAV_RCL_ACT"), "Failsafe");
  assert.equal(categorizeParam("FENCE_ENABLE"), "Geofence");
  assert.equal(categorizeParam("GF_ACTION"), "Geofence");
  assert.equal(categorizeParam("EKF2_AID_MASK"), "Estimator");
  assert.equal(categorizeParam("BATT_FS_LOW_ACT"), "Failsafe");
  assert.equal(categorizeParam("WHATEVER_X"), "Other");

  assert.equal(validateParamValue({ name: "A", type: "INT32" }, 3).ok, true);
  assert.equal(validateParamValue({ name: "A", type: "INT32" }, 3.5).ok, false);
  assert.equal(validateParamValue({ name: "A", type: 9, min: 0, max: 10 }, 11).ok, false);
  assert.equal(validateParamValue({ name: "A" }, Number.NaN).ok, false);
});

// -------------------------------------------------------------------- logs

function tlogRecord(timestampUs: number, packet: number[]): number[] {
  const ts: number[] = [];
  let t = timestampUs;
  for (let i = 0; i < 8; i++) {
    ts.unshift(t % 256);
    t = Math.floor(t / 256);
  }
  return [...ts, ...packet];
}

test("logs: parseTlog splits v1/v2/signed packets, counts, resync, truncation", () => {
  // v1 heartbeat-ish: magic len=0 seq sysid=1 compid=1 msgid=0 cksum
  const v1 = [0xfe, 0, 0, 1, 1, 0, 0xaa, 0xbb];
  // v2 msgid 33 (GLOBAL_POSITION_INT), payload 4, sysid 1 compid 1
  const v2 = [0xfd, 4, 0, 0, 1, 1, 1, 33, 0, 0, 1, 2, 3, 4, 0xaa, 0xbb];
  // v2 signed: incompat bit0 set, +13 signature bytes
  const v2signed = [0xfd, 0, 1, 0, 2, 2, 1, 0, 0, 0, 0xaa, 0xbb, ...Array(13).fill(7)];
  const bytes = new Uint8Array([
    ...tlogRecord(1_000_000, v1),
    ...tlogRecord(2_000_000, v2),
    0x00, 0x01, 0x02, // garbage between records
    ...tlogRecord(3_500_000, v2signed),
  ]);
  const result = parseTlog(bytes);
  assert.equal(result.stats.count, 3);
  assert.equal(result.messages[0].version, 1);
  assert.equal(result.messages[1].msgid, 33);
  assert.equal(result.messages[2].sysid, 2);
  assert.equal(result.stats.durationUs, 2_500_000);
  assert.equal(result.stats.byMsgid[0], 2);
  assert.ok(result.stats.skippedBytes >= 3);
  assert.equal(result.stats.truncated, false);

  const cut = parseTlog(new Uint8Array([...tlogRecord(1_000_000, v1), 0, 0, 0]));
  assert.equal(cut.stats.count, 1);
  assert.equal(cut.stats.truncated, true);
  assert.equal(parseTlog(new Uint8Array()).stats.count, 0);
});

test("logs: ulogHeaderStats fake header + definitions + data", () => {
  const enc = new TextEncoder();
  const record = (type: string, payload: Uint8Array) => {
    const out = new Uint8Array(3 + payload.length);
    new DataView(out.buffer).setUint16(0, payload.length, true);
    out[2] = type.charCodeAt(0);
    out.set(payload, 3);
    return out;
  };
  const header = new Uint8Array(16);
  header.set([0x55, 0x4c, 0x6f, 0x67, 0x01, 0x12, 0x35, 1]); // magic + version 1
  new DataView(header.buffer).setBigUint64(8, 123456789n, true);
  const bytes = new Uint8Array([
    ...header,
    ...record("F", enc.encode("vehicle_status:uint64_t timestamp;uint8_t arming_state;")),
    ...record("F", enc.encode("sensor_combined:uint64_t timestamp;float gyro_rad[3];")),
    ...record("I", enc.encode("char[4] sys_namePX4")),
    ...record("P", enc.encode("float MPC_XY_VEL_MAX\x00\x00\x80\x3f")),
    ...record("A", new Uint8Array([1, 0, 0])), // opens data section
    ...record("D", new Uint8Array(10)),
    ...record("D", new Uint8Array(10)),
    ...record("O", new Uint8Array(2)),
  ]);
  const stats = ulogHeaderStats(bytes);
  assert.equal(stats.valid, true);
  assert.equal(stats.version, 1);
  assert.equal(stats.timestampUs, 123456789);
  assert.equal(stats.formatCount, 2);
  assert.deepEqual(stats.formats, ["vehicle_status", "sensor_combined"]);
  assert.equal(stats.infoCount, 1);
  assert.equal(stats.paramCount, 1);
  assert.equal(stats.dataMessagesByType.D, 2);
  assert.equal(stats.dataMessageCount, 4); // A + D + D + O

  assert.equal(ulogHeaderStats(new Uint8Array([1, 2, 3])).valid, false);
  const badMagic = new Uint8Array(16);
  assert.equal(ulogHeaderStats(badMagic).valid, false);
});

test("logs: dataflashStats FMT definitions and message counts", () => {
  const fmt = (id: number, length: number, name: string, format: string, labels: string) => {
    const out = new Uint8Array(89);
    out.set([0xa3, 0x95, 128, id, length]);
    const put = (s: string, at: number) => out.set(new TextEncoder().encode(s), at);
    put(name, 5);
    put(format, 9);
    put(labels, 25);
    return out;
  };
  const msg = (id: number, length: number) => {
    const out = new Uint8Array(length);
    out.set([0xa3, 0x95, id]);
    return out;
  };
  const bytes = new Uint8Array([
    0x00, 0x11, // leading garbage
    ...fmt(200, 12, "GPS", "QBBI", "TimeUS,Status,NSats,Lat"),
    ...msg(200, 12),
    ...msg(200, 12),
    ...fmt(201, 8, "ATT", "Qfff", "TimeUS,Roll,Pitch,Yaw"),
    ...msg(201, 8),
    ...msg(99, 3), // unknown id: resync past it
  ]);
  const stats = dataflashStats(bytes);
  assert.equal(stats.formats.length, 2);
  assert.equal(stats.formats[0].name, "GPS");
  assert.deepEqual(stats.formats[0].labels, ["TimeUS", "Status", "NSats", "Lat"]);
  assert.equal(stats.messageCounts.FMT, 2);
  assert.equal(stats.messageCounts.GPS, 2);
  assert.equal(stats.messageCounts.ATT, 1);
  assert.equal(stats.totalMessages, 5);
  assert.ok(stats.skippedBytes >= 2);
});

// ---------------------------------------------------------------- settings

test("settings: persistence with fake storage, corrupt data, units", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS);
  saveSettings(
    { units: "imperial", mapSource: "custom", customTileUrl: "https://x/{z}/{x}/{y}.png", theme: "dark", language: "en" },
    storage,
  );
  const loaded = loadSettings(storage);
  assert.equal(loaded.units, "imperial");
  assert.equal(loaded.customTileUrl, "https://x/{z}/{x}/{y}.png");
  assert.equal(loaded.theme, "dark");

  store.set("hgcs.settings.v1", "{corrupt");
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS);
  store.set("hgcs.settings.v1", JSON.stringify({ units: "furlongs", theme: "neon" }));
  const sanitised = loadSettings(storage);
  assert.equal(sanitised.units, "metric");
  assert.equal(sanitised.theme, "auto");

  approx(convertUnit(100, "distance", "imperial"), 328.08, 0.01);
  assert.equal(convertUnit(100, "distance", "metric"), 100);
  assert.equal(convertUnit(0, "temperature", "imperial"), 32);
  approx(convertUnit(10, "speed", "imperial"), 22.37, 0.01);
  assert.equal(formatUnit(100, "altitude", "imperial", 0), "328 ft");
});

// --------------------------------------------------------------- preflight

test("preflight: all-good passes, missing/bad data fails with detail", () => {
  const good = preflightChecks({
    gpsFix: 3,
    satellites: 12,
    batteryPercent: 90,
    mode: "AUTO",
    fenceEnabled: true,
    fenceViolated: false,
    heartbeatAgeSec: 1,
    homeSet: true,
    ekfOk: true,
  });
  assert.equal(preflightPassed(good), true);

  const bad = preflightChecks({
    gpsFix: 1,
    satellites: 3,
    batteryPercent: 10,
    fenceEnabled: false,
    heartbeatAgeSec: 30,
    homeSet: false,
  });
  assert.equal(preflightPassed(bad), false);
  assert.ok(bad.every((c) => !c.ok));
  assert.ok(bad.find((c) => c.name === "Flight mode")?.detail.includes("unknown"));

  const empty = preflightChecks({});
  assert.ok(empty.length >= 7 && empty.every((c) => !c.ok));

  assert.ok(failsafeParams("px4").some((p) => p.name === "NAV_RCL_ACT"));
  assert.ok(failsafeParams("ardupilot").some((p) => p.name === "FS_THR_ENABLE"));
  assert.deepEqual(failsafeParams("unknown"), []);
});

// ---------------------------------------------------------------- joystick

test("joystick: deadzone, inversion, scaling, button bitmask", () => {
  // Centred sticks inside deadzone -> all zero.
  assert.deepEqual(gamepadToManualControl([0.05, -0.05, 0, 0.09], []), {
    x: 0, y: 0, z: 0, r: 0, buttons: 0,
  });
  // Full deflection: left stick up-left, right stick right-down.
  const full = gamepadToManualControl([-1, -1, 1, 1], [{ pressed: true }, { pressed: false }, true]);
  assert.equal(full.x, 1000); // stick up = forward
  assert.equal(full.y, -1000);
  assert.equal(full.r, 1000);
  assert.equal(full.z, -1000); // right stick down = throttle down
  assert.equal(full.buttons, 0b101);
  // Half deflection outside deadzone rescales: (0.55-0.1)/0.9 = 0.5
  const half = gamepadToManualControl([0.55, 0, 0, 0], []);
  assert.equal(half.y, 500);
  // Missing axes / NaN are safe.
  assert.deepEqual(gamepadToManualControl([], []), { x: 0, y: 0, z: 0, r: 0, buttons: 0 });
  assert.equal(gamepadToManualControl([Number.NaN, 0, 0, 0], []).y, 0);
});

// ------------------------------------------------------------------ fwplan

test("fwplan: fixed-wing takeoff pattern geometry", () => {
  const home = { lat: 24.8, lon: 120.97 };
  const items = fixedWingTakeoffPattern(home, 90, 60); // launch east, climb to 60 m
  assert.deepEqual(items.map((i) => i.command), [22, 16, 18]); // TAKEOFF, WP, LOITER_TURNS
  assert.equal(items[0].lat, home.lat);
  assert.equal(items[0].param4, 90);
  // Airborne points on the heading ray, distances/altitudes increasing.
  approx(bearing(home, items[1]), 90, 0.5);
  approx(bearing(home, items[2]), 90, 0.5);
  approx(haversine(home, items[2]), Math.max(300, 60 * 8), 2);
  assert.equal(items[1].alt, 30);
  assert.equal(items[2].alt, 60);
  assert.ok(items[2].param3 > 0); // loiter radius
  assert.throws(() => fixedWingTakeoffPattern(home, 90, 0));
});

test("fwplan: fixed-wing landing approach on runway extension line", () => {
  const threshold = { lat: 24.8, lon: 120.97 };
  const heading = 270; // land westbound: approach comes from the east
  const alt = 40;
  const items = fixedWingLandingPattern(threshold, heading, alt);
  assert.deepEqual(items.map((i) => i.command), [19, 16, 16, 21]); // LOITER_TIME, WP, WP, LAND

  const [, approachFix, shortFinal, land] = items;
  // Approach points lie on the centreline extension opposite the heading.
  approx(bearing(threshold, approachFix), 90, 0.5);
  approx(bearing(threshold, shortFinal), 90, 0.5);
  approx(bearing(approachFix, threshold), heading, 0.5); // flying the heading inbound
  // Distances: approach fix max(400, alt*12), short final halfway.
  approx(haversine(threshold, approachFix), Math.max(400, alt * 12), 2);
  approx(haversine(threshold, shortFinal), Math.max(400, alt * 12) / 2, 2);
  // Descending profile ending at the threshold.
  assert.equal(approachFix.alt, alt);
  assert.equal(shortFinal.alt, alt / 2);
  assert.equal(land.alt, 0);
  approx(land.lat, threshold.lat, 1e-12);
  approx(land.lon, threshold.lon, 1e-12);
  assert.equal(land.param4, heading);
  // Holding loiter is offset off the glide path, at approach altitude.
  assert.equal(items[0].alt, alt);
  assert.ok(Math.abs(bearing(threshold, items[0]) - 90) > 5);
  approx(haversine(approachFix, items[0]), 200, 2);
  assert.throws(() => fixedWingLandingPattern(threshold, heading, -1));
});
