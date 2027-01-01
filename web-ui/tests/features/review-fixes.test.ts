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

import { importPlan, exportPlan } from "../../src/features/planio.ts";
import { parseTlog } from "../../src/features/logs.ts";
import { gamepadToManualControl } from "../../src/features/joystick.ts";
import {
  APM_COPTER_MODES, APM_PLANE_MODES, APM_ROVER_MODES, APM_SUB_MODES,
} from "../../src/mavlink/modes.ts";
import { VehicleState } from "../../src/mavlink/vehicle.ts";
import { MavlinkParser } from "../../src/mavlink/codec.ts";
import { MavlinkClient } from "../../src/mavlink/protocol.ts";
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
