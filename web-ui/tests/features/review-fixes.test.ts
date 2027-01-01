// PR#9 review-fix regression tests (worker D).
//
// Some interfaces under test are being landed concurrently by other workers;
// the agreed contracts are:
//   - planio: fence polygons/circles carry an `inclusion` boolean, and a
//     fence->mission-items helper emits NAV_FENCE_* commands 5001..5004
//     (5001 polygon inclusion, 5002 polygon exclusion,
//      5003 circle inclusion,  5004 circle exclusion).
//   - joystick: encodeManualControl(mc) -> wire fields (z offset to
//     0..1000, x/y/r clamped to -1000..1000, buttons truncated to uint16).
//   - modes: a normalize/lookup helper resolving ArduPilot mode names
//     case/underscore/space-insensitively for copter/plane/rover/sub.
//   - settings: formatAltitude/formatSpeed/formatDistance(value, units).
//   - logs: TlogMessage.offset = byte offset of the MAVLink packet in the
//     file (record start + 8-byte timestamp), i.e. bytes[offset] is magic.
// Missing interfaces fail with an explicit message naming the contract so
// integration can align them; nothing here passes vacuously.
import { test } from "node:test";
import assert from "node:assert/strict";

import { importPlan, exportPlan, applyMapWaypoints } from "../../src/features/planio.ts";
import type { MissionItem } from "../../src/features/planio.ts";
import { parseTlog } from "../../src/features/logs.ts";
import { gamepadToManualControl } from "../../src/features/joystick.ts";
import {
  APM_COPTER_MODES, APM_PLANE_MODES, APM_ROVER_MODES, APM_SUB_MODES,
} from "../../src/mavlink/modes.ts";
import { VehicleState } from "../../src/mavlink/vehicle.ts";
import { MavlinkParser } from "../../src/mavlink/codec.ts";
import { MavlinkClient, MavFtpError } from "../../src/mavlink/protocol.ts";
import { createMemoryPair } from "../../src/mavlink/transport.ts";
import { MockVehicle } from "../../src/mavlink/mockVehicle.ts";

type AnyFn = (...args: never[]) => unknown;

function pickExport(mod: Record<string, unknown>, names: string[], contract: string): AnyFn {
  for (const n of names) if (typeof mod[n] === "function") return mod[n] as AnyFn;
  assert.fail(`missing agreed interface: ${contract} (looked for ${names.join("/")})`);
}

// ------------------------------------------------------------------ fence
const FENCE_PLAN = JSON.stringify({
  fileType: "Plan",
  mission: { items: [], plannedHomePosition: [0, 0, 0] },
  geoFence: {
    polygons: [
      { inclusion: true, polygon: [[24.77, 121.04], [24.77, 121.05], [24.78, 121.05]] },
      { inclusion: false, polygon: [[24.80, 121.06], [24.80, 121.07], [24.81, 121.07], [24.81, 121.06]] },
    ],
    circles: [
      { inclusion: true, circle: { center: [24.775, 121.045], radius: 500 } },
      { inclusion: false, circle: { center: [24.805, 121.065], radius: 120 } },
    ],
  },
  rallyPoints: { points: [] },
});

test("fence: importPlan preserves inclusion=false (not dropped/inverted)", () => {
  const plan = importPlan(FENCE_PLAN) as unknown as {
    fence: { polygons: unknown[]; circles: { inclusion?: boolean; radius: number }[] };
  };
  assert.equal(plan.fence.polygons.length, 2, "exclusion polygon must not be dropped");
  assert.equal(plan.fence.circles.length, 2, "exclusion circle must not be dropped");
  const polyInclusion = plan.fence.polygons.map(
    (p) => (p as { inclusion?: boolean }).inclusion,
  );
  assert.deepEqual(polyInclusion, [true, false]);
  assert.deepEqual(plan.fence.circles.map((c) => c.inclusion), [true, false]);
  // Round-trip through .plan export keeps the flags.
  const doc = JSON.parse(exportPlan(plan as never));
  assert.deepEqual(doc.geoFence.polygons.map((p: { inclusion: boolean }) => p.inclusion), [true, false]);
  assert.deepEqual(doc.geoFence.circles.map((c: { inclusion: boolean }) => c.inclusion), [true, false]);
});

test("fence: upload commands are 5001/5002/5003/5004 by inclusion x shape", async () => {
  const planio = (await import("../../src/features/planio.ts")) as Record<string, unknown>;
  // Landed interface (features worker): per-zone command selectors.
  const polyCmd = pickExport(planio, ["fencePolygonCommand"], "planio fencePolygonCommand") as (
    inclusion: boolean,
  ) => number;
  const circleCmd = pickExport(planio, ["fenceCircleCommand"], "planio fenceCircleCommand") as (
    inclusion: boolean,
  ) => number;
  assert.equal(polyCmd(true), 5001, "NAV_FENCE_POLYGON_VERTEX_INCLUSION");
  assert.equal(polyCmd(false), 5002, "NAV_FENCE_POLYGON_VERTEX_EXCLUSION");
  assert.equal(circleCmd(true), 5003, "NAV_FENCE_CIRCLE_INCLUSION");
  assert.equal(circleCmd(false), 5004, "NAV_FENCE_CIRCLE_EXCLUSION");
  // And the imported zones feed those selectors the right flags (the
  // pre-fix bug uploaded every inclusion zone as 5002/5004 exclusion).
  const plan = importPlan(FENCE_PLAN);
  assert.deepEqual(plan.fence.polygons.map((z) => polyCmd(z.inclusion)), [5001, 5002]);
  assert.deepEqual(plan.fence.circles.map((z) => circleCmd(z.inclusion)), [5003, 5004]);
  assert.deepEqual(plan.fence.polygons.map((z) => z.points.length), [3, 4]);
  assert.deepEqual(plan.fence.circles.map((z) => z.radius), [500, 120]);
});

// ------------------------------------------------------------- APM modes
test("modes: ArduPilot name normalize resolves every table entry, any spelling", async () => {
  const modes = (await import("../../src/mavlink/modes.ts")) as Record<string, unknown>;
  const fn = pickExport(
    modes,
    ["normalizeApmModeName", "apmModeByName", "lookupApmMode", "normalizeModeName", "apmModeNumber"],
    "modes normalize lookup",
  ) as (...args: unknown[]) => unknown;
  const tables = {
    copter: APM_COPTER_MODES, plane: APM_PLANE_MODES,
    rover: APM_ROVER_MODES, sub: APM_SUB_MODES,
  } as const;
  const vehicleType = { copter: 2, plane: 1, rover: 10, sub: 12 } as const;
  // Detect calling convention once: (name, kind) | (kind, name) | (name, vehicleType).
  const conventions: ((name: string, kind: keyof typeof tables) => unknown)[] = [
    (n, k) => fn(n, k),
    (n, k) => fn(k, n),
    (n, k) => fn(n, vehicleType[k]),
    (n) => fn(n),
  ];
  const call = conventions.find((c) => c("Guided", "copter") === APM_COPTER_MODES.GUIDED);
  assert.ok(call, "normalize lookup must resolve UI spelling 'Guided' -> copter GUIDED=4");
  const spellings = (canonical: string) => [
    canonical,
    canonical.toLowerCase(),
    canonical.replace(/_/g, " ").toLowerCase(), // "alt hold"
    canonical.split("_").map((w) => w[0] + w.slice(1).toLowerCase()).join(""), // "AltHold"
    canonical.split("_").map((w) => w[0] + w.slice(1).toLowerCase()).join(" "), // "Alt Hold"
  ];
  for (const [kind, table] of Object.entries(tables) as [keyof typeof tables, Record<string, number>][]) {
    for (const [name, value] of Object.entries(table)) {
      for (const s of spellings(name)) {
        assert.equal(call(s, kind), value, `${kind} mode '${s}' should be ${value}`);
      }
    }
  }
  // UI spellings that broke 25/26 mode switches in the review.
  assert.equal(call("AltHold", "copter"), 2);
  assert.equal(call("Auto", "copter"), 3);
  assert.equal(call("RTL", "copter"), 6);
  assert.equal(call("PosHold", "copter"), 16);
  assert.equal(call("Guided", "plane"), 15);
  assert.equal(call("QHover", "plane"), APM_PLANE_MODES.QHOVER);
  // Unknown names must not silently resolve.
  const unknown = call("NO_SUCH_MODE", "copter");
  assert.ok(unknown === undefined || unknown === null || Number.isNaN(unknown as number),
    `unknown mode resolved to ${String(unknown)}`);
});

// --------------------------------------------------------------- joystick
test("joystick: encodeManualControl z offset, clamping, uint16 buttons", async () => {
  const joy = (await import("../../src/features/joystick.ts")) as Record<string, unknown>;
  const encode = pickExport(joy, ["encodeManualControl"], "joystick encodeManualControl") as (
    mc: unknown, target?: number,
  ) => unknown;
  const wire = (mc: unknown): Record<string, number> => {
    const out = encode(mc, 1);
    if (out instanceof Uint8Array) {
      const msgs = new MavlinkParser().push(out);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].msgid, 69, "MANUAL_CONTROL msgid");
      return msgs[0].fields as Record<string, number>;
    }
    return out as Record<string, number>;
  };
  // Centred throttle (-1000..1000 domain 0) -> wire 500; full down 0; full up 1000.
  assert.equal(wire({ x: 0, y: 0, z: 0, r: 0, buttons: 0 }).z, 500);
  assert.equal(wire({ x: 0, y: 0, z: -1000, r: 0, buttons: 0 }).z, 0);
  assert.equal(wire({ x: 0, y: 0, z: 1000, r: 0, buttons: 0 }).z, 1000);
  // Out-of-range inputs clamp to the MANUAL_CONTROL ranges, never wrap.
  const clamped = wire({ x: 5000, y: -5000, z: 5000, r: -5000, buttons: 0x1ffff });
  assert.equal(clamped.x, 1000);
  assert.equal(clamped.y, -1000);
  assert.equal(clamped.z, 1000);
  assert.equal(clamped.r, -1000);
  assert.equal(clamped.buttons, 0xffff, "buttons is uint16 on the wire");
  // End-to-end from a gamepad: centred sticks -> z=500, >16 buttons truncated.
  const centred = gamepadToManualControl([0, 0, 0, 0], Array(20).fill(true));
  const w = wire(centred);
  assert.equal(w.z, 500);
  assert.equal(w.buttons, 0xffff);
  const fullDown = gamepadToManualControl([0, 0, 0, 1], []);
  assert.equal(wire(fullDown).z, 0, "right stick fully down = throttle 0, not -1000");
});

// --------------------------------------------------------------- settings
test("settings: formatAltitude/Speed/Distance honour metric/imperial", async () => {
  const settings = (await import("../../src/features/settings.ts")) as Record<string, unknown>;
  const fmt = (name: string) => pickExport(settings, [name], `settings ${name}`) as (
    v: number, units: unknown,
  ) => string;
  const call = (f: (v: number, u: unknown) => string, v: number, units: string) => {
    const direct = f(v, units);
    return typeof direct === "string" && /\d/.test(direct) ? direct : f(v, { units });
  };
  const alt = fmt("formatAltitude"), spd = fmt("formatSpeed"), dst = fmt("formatDistance");
  assert.match(call(alt, 100, "metric"), /100(\.0)?\s*m\b/);
  assert.match(call(alt, 100, "imperial"), /328(\.\d)?\s*ft\b/);
  assert.match(call(dst, 100, "metric"), /100(\.0)?\s*m\b/);
  assert.match(call(dst, 100, "imperial"), /328(\.\d)?\s*ft\b/);
  assert.match(call(spd, 10, "metric"), /10(\.0)?\s*m\/s\b/);
  assert.match(call(spd, 10, "imperial"), /22(\.\d)?\s*mph\b/);
});

// ---------------------------------------------------- heading 0 / compid
function msg(msgid: number, compid: number, fields: Record<string, number>) {
  return {
    msgid, sysid: 1, compid, seq: 0, fields,
    raw: new Uint8Array(), timestamp: Date.now(), version: 2 as const,
  };
}

test("vehicle: VFR_HUD heading 0 (due north) is applied, not ignored", () => {
  const v = new VehicleState(1);
  v.applyMessage(msg(74, 1, { airspeed: 10, groundspeed: 10, heading: 90, throttle: 50, climb: 0 }));
  assert.equal(v.telemetry.position.heading, 90);
  v.applyMessage(msg(74, 1, { airspeed: 10, groundspeed: 10, heading: 0, throttle: 50, climb: 0 }));
  assert.equal(v.telemetry.position.heading, 0, "heading 0 must overwrite 90");
});

test("vehicle: non-autopilot HEARTBEAT (camera/gimbal/GCS) does not overwrite vehicle", () => {
  const v = new VehicleState(1);
  // Autopilot heartbeat: quadrotor, PX4, armed, custom_mode AUTO/MISSION.
  v.applyMessage(msg(0, 1, {
    type: 2, autopilot: 12, base_mode: 128 | 1, custom_mode: 0x04040000, system_status: 4,
  }));
  assert.equal(v.telemetry.vehicleType, 2);
  assert.equal(v.telemetry.armed, true);
  const modeBefore = v.telemetry.mode;
  // Camera component heartbeat (compid 100, type 30=CAMERA, autopilot INVALID=8).
  v.applyMessage(msg(0, 100, {
    type: 30, autopilot: 8, base_mode: 0, custom_mode: 0, system_status: 4,
  }));
  assert.equal(v.telemetry.vehicleType, 2, "camera heartbeat overwrote vehicleType");
  assert.equal(v.telemetry.autopilot, 12, "camera heartbeat overwrote autopilot");
  assert.equal(v.telemetry.armed, true, "camera heartbeat overwrote armed");
  assert.equal(v.telemetry.mode, modeBefore, "camera heartbeat overwrote mode");
  // GCS heartbeat (compid 190, type 6) likewise.
  v.applyMessage(msg(0, 190, {
    type: 6, autopilot: 8, base_mode: 0, custom_mode: 0, system_status: 4,
  }));
  assert.equal(v.telemetry.vehicleType, 2);
  assert.equal(v.telemetry.armed, true);
});

// ------------------------------------------------------------------- tlog
test("tlog: TlogMessage.offset points at the packet magic in the file", () => {
  const rec = (tsUs: number, packet: number[]) => {
    const ts: number[] = [];
    let t = tsUs;
    for (let i = 0; i < 8; i++) { ts.unshift(t % 256); t = Math.floor(t / 256); }
    return [...ts, ...packet];
  };
  const v1 = [0xfe, 0, 0, 1, 1, 0, 0xaa, 0xbb];
  const v2 = [0xfd, 4, 0, 0, 1, 1, 1, 33, 0, 0, 1, 2, 3, 4, 0xaa, 0xbb];
  const bytes = new Uint8Array([...rec(1_000_000, v1), ...rec(2_000_000, v2)]);
  const { messages } = parseTlog(bytes) as unknown as {
    messages: { offset?: number; packetLength: number }[];
  };
  assert.equal(messages.length, 2);
  assert.equal(messages[0].offset, 8, "first packet after its 8-byte timestamp");
  assert.equal(messages[1].offset, 8 + v1.length + 8);
  for (const m of messages) {
    assert.ok(m.offset !== undefined && (bytes[m.offset] === 0xfe || bytes[m.offset] === 0xfd),
      "bytes[offset] must be the MAVLink magic so replay can slice the raw packet");
    assert.equal(bytes[m.offset + m.packetLength - 1] !== undefined, true);
  }
});

// -------------------------------------------------------------------- FTP
test("ftp: NAK (opcode 129) is surfaced, list entries keep NUL separators", async () => {
  const [a, b] = createMemoryPair();
  const mv = new MockVehicle(b, { sysid: 1, vehicleKind: "copter", intervalMs: 50 } as never);
  mv.start();
  const client = new MavlinkClient(a, { heartbeatIntervalMs: 200 });
  const ftpReplies: { opcode: number; reqOpcode: number; data: number[] }[] = [];
  client.onMessage((m) => {
    if (m.msgid !== 110) return; // FILE_TRANSFER_PROTOCOL
    const payload = m.fields.payload as number[];
    ftpReplies.push({
      opcode: payload[3], reqOpcode: payload[5],
      data: payload.slice(12, 12 + payload[4]),
    });
  });
  await client.open();
  const sendFtp = async (opcode: number, path: string) => {
    const payload = new Array<number>(251).fill(0);
    payload[3] = opcode;
    payload[4] = path.length;
    [...path].forEach((c, i) => { payload[12 + i] = c.charCodeAt(0); });
    await client.sendMessage(110, {
      target_network: 0, target_system: 1, target_component: 1, payload,
    });
  };
  const waitReply = async (reqOpcode: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const hit = ftpReplies.find((r) => r.reqOpcode === reqOpcode);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`no FTP reply for opcode ${reqOpcode}`);
  };
  // Unsupported opcode -> NAK 129 with an errno byte; must not look like ACK.
  await sendFtp(99, "/nope");
  const nak = await waitReply(99);
  assert.equal(nak.opcode, 129, "unsupported FTP opcode must NAK, not ACK");
  assert.ok(nak.data.length >= 1 && nak.data[0] !== 0, "NAK carries errno");
  // ListDirectory -> ACK 128, entries NUL-separated (filtering \0 glues names).
  await sendFtp(3, "/");
  const ack = await waitReply(3);
  assert.equal(ack.opcode, 128);
  const text = String.fromCharCode(...ack.data);
  const entries = text.split("\0").filter(Boolean);
  assert.ok(entries.length >= 2, `expected >=2 NUL-separated entries, got ${JSON.stringify(text)}`);
  assert.ok(entries.some((e) => e.startsWith("D")), "directory entry present");
  mv.stop();
  await client.close();
});

// ------------------------------------------- FTP client (protocol.ts path)
// Review2 #1: App now delegates to MavlinkClient.ftpListDirectory /
// ftpDownloadFile; these walk the real client against MockVehicle
// (previously only raw sendMessage(110) replies were checked).
async function ftpRig() {
  const [a, b] = createMemoryPair();
  const mv = new MockVehicle(b, { sysid: 1, vehicleKind: "copter", intervalMs: 50 } as never);
  mv.start();
  const client = new MavlinkClient(a, { heartbeatIntervalMs: 200 });
  // Record every FTP reply's req_opcode/offset so chunking is observable.
  const replies: { opcode: number; reqOpcode: number; offset: number; size: number }[] = [];
  client.onMessage((m) => {
    if (m.msgid !== 110) return;
    const p = m.fields.payload as number[];
    replies.push({
      opcode: p[3], reqOpcode: p[5], size: p[4],
      offset: ((p[8] ?? 0) | ((p[9] ?? 0) << 8) | ((p[10] ?? 0) << 16) | ((p[11] ?? 0) << 24)) >>> 0,
    });
  });
  await client.open();
  return {
    client, replies,
    stop: async () => { mv.stop(); await client.close(); },
  };
}

test("ftp client: ftpListDirectory parses entries and pages to EOF", async () => {
  const { client, replies, stop } = await ftpRig();
  try {
    const root = await client.ftpListDirectory(1, "/");
    assert.deepEqual(root, [
      { type: "directory", name: "log" },
      { type: "file", name: "parameters.bson", size: 4096 },
      { type: "file", name: "dataman", size: 8192 },
      { type: "file", name: "empty", size: 0 },
    ]);
    // Pagination: first page at offset 0, then offset=4 -> NAK EOF ends it.
    const listOffsets = replies.filter((r) => r.reqOpcode === 3).map((r) => r.offset);
    assert.deepEqual(listOffsets, [0, 4], "list must page with entry-count offset until EOF");
    const logs = await client.ftpListDirectory(1, "/log");
    assert.deepEqual(logs.map((e) => [e.name, e.size]), [
      ["2026-12-31_1.ulg", 184320], ["2026-12-31_2.ulg", 96256],
    ]);
  } finally { await stop(); }
});

test("ftp client: ftpDownloadFile assembles multi-chunk file (>239 bytes)", async () => {
  const { client, replies, stop } = await ftpRig();
  try {
    const data = await client.ftpDownloadFile(1, "/parameters.bson"); // 4096 bytes
    assert.equal(data.length, 4096);
    for (let i = 0; i < data.length; i++) {
      assert.equal(data[i], i & 0xff, `byte ${i} (mock pattern offset+i)`);
    }
    const reads = replies.filter((r) => r.reqOpcode === 5);
    assert.equal(reads.length, Math.ceil(4096 / 239), "one READ per <=239-byte chunk");
    assert.deepEqual(reads.map((r) => r.offset),
      Array.from({ length: reads.length }, (_, i) => i * 239),
      "READ offsets advance by chunk size, no repeats/gaps");
    assert.ok(reads.every((r) => r.opcode === 128 && r.size <= 239));
    assert.equal(reads[reads.length - 1].size, 4096 - 239 * (reads.length - 1),
      "final short chunk carries the remainder");
    // Session terminated afterwards (best-effort TerminateSession acked).
    assert.ok(replies.some((r) => r.reqOpcode === 1 && r.opcode === 128));
  } finally { await stop(); }
});

test("ftp client: NAK FileNotFound rejects download and list", async () => {
  const { client, stop } = await ftpRig();
  try {
    const isNotFound = (e: unknown) => e instanceof MavFtpError && e.code === 10;
    await assert.rejects(client.ftpDownloadFile(1, "/no-such-file.bin"), isNotFound,
      "downloading a nonexistent file must reject with MavFtpError code 10");
    await assert.rejects(client.ftpListDirectory(1, "/no-such-dir"), isNotFound);
    // A failed open must not poison the client: a real download still works.
    const data = await client.ftpDownloadFile(1, "/empty");
    assert.equal(data.length, 0);
  } finally { await stop(); }
});

test("ftp client: empty file downloads as 0 bytes without any READ", async () => {
  const { client, replies, stop } = await ftpRig();
  try {
    const data = await client.ftpDownloadFile(1, "/empty");
    assert.equal(data.length, 0, "0-byte file returns empty, not an error");
    assert.equal(replies.filter((r) => r.reqOpcode === 5).length, 0,
      "fileSize 0 must not issue a ReadFile (review2 App.tsx:618 bug)");
    assert.ok(replies.some((r) => r.reqOpcode === 4 && r.opcode === 128),
      "OpenFileRO still happened");
  } finally { await stop(); }
});

// --------------------------------------------- onMapWaypoints index shift
// Review2 #2: one call mixing an insert with drags of later existing items
// must not write dragged items at stale (pre-insert) missionIndex values.
const mi = (command: number, lat: number, extra: Partial<MissionItem> = {}): MissionItem => ({
  command, frame: 3, lat, lon: 121, alt: 30, param1: 0, param2: 0, param3: 0, param4: 0, ...extra,
});
const wp = (command: "TAKEOFF" | "WAYPOINT" | "RTL", lat: number, missionIndex?: number) => ({
  command, latitude: lat, longitude: 121.5, altitude: 40, hold_time: 2, missionIndex,
});

test("planio: applyMapWaypoints insert+drag in one call writes correct items", () => {
  const mission = [
    mi(22, 24.0),                       // TAKEOFF idx0
    mi(16, 24.1, { param2: 7 }),        // WP idx1 (param2 must survive drag)
    mi(16, 24.2),                       // WP idx2
    mi(20, 0),                          // RTL idx3
  ];
  const out = applyMapWaypoints(mission, [
    wp("TAKEOFF", 24.0, 0),
    wp("WAYPOINT", 24.05),              // NEW, inserted after takeoff
    wp("WAYPOINT", 24.11, 1),           // drag idx1 (now at position 2)
    wp("WAYPOINT", 24.22, 2),           // drag idx2 (now at position 3)
    wp("RTL", 24.0, 3),
  ]);
  assert.equal(out.length, 5);
  assert.deepEqual(out.map((i) => i.command), [22, 16, 16, 16, 20]);
  assert.deepEqual(out.map((i) => i.lat), [24.0, 24.05, 24.11, 24.22, 24.0],
    "inserted item keeps its lat; dragged items land on themselves, not neighbours");
  assert.equal(out[2].param2, 7, "drag preserves param2-4/frame of the original item");
  assert.equal(out[1].frame, 3);
  assert.equal(out[1].param1, 2, "new item hold_time -> param1");
  // Input untouched.
  assert.equal(mission.length, 4);
  assert.equal(mission[1].lat, 24.1);
});

test("planio: applyMapWaypoints new point before trailing RTL, multiple inserts", () => {
  const mission = [mi(22, 24.0), mi(16, 24.1), mi(20, 0)];
  const out = applyMapWaypoints(mission, [
    wp("TAKEOFF", 24.0, 0),
    wp("WAYPOINT", 24.1, 1),
    wp("WAYPOINT", 24.15),              // NEW
    wp("WAYPOINT", 24.18),              // NEW again
    wp("RTL", 24.0, 2),                 // RTL dragged after two inserts
  ]);
  assert.deepEqual(out.map((i) => i.command), [22, 16, 16, 16, 20],
    "new points insert before the trailing RTL, RTL stays last");
  assert.deepEqual(out.map((i) => i.lat), [24.0, 24.1, 24.15, 24.18, 24.0]);
  // Insert as the very first entry (no preceding existing item) + drag.
  const head = applyMapWaypoints(mission, [wp("WAYPOINT", 23.9), wp("WAYPOINT", 24.12, 1)]);
  assert.deepEqual(head.map((i) => i.lat), [23.9, 24.0, 24.12, 0]);
});
