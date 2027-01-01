// Integration: HGCS frontend stack <-> MockVehicle (copter + fixedwing),
// covering Fly/Setup actions that the UI buttons send. Untested = unscored,
// so every scorecard item claimed here has a real command/ack round-trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MavlinkClient } from "../../src/mavlink/protocol.ts";
import { createMemoryPair } from "../../src/mavlink/transport.ts";
import { MockVehicle } from "../../src/mavlink/mockVehicle.ts";
import { MavlinkParser, encodeMessage } from "../../src/mavlink/codec.ts";
import { fenceViolation } from "../../src/features/geo.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rig(kind: "copter" | "fixedwing" = "copter", autopilot: "px4" | "ardupilot" = "px4", sysid = 1) {
  const [a, b] = createMemoryPair();
  const mv = new MockVehicle(b, { sysid, autopilot, vehicleKind: kind, intervalMs: 50 } as any);
  mv.start();
  const client = new MavlinkClient(a, { heartbeatIntervalMs: 200 });
  const msgs: any[] = [];
  client.onMessage((m) => msgs.push(m));
  await client.open();
  await sleep(300);
  return { mv, client, msgs, sysid };
}

test("fly actions: arm/takeoff/pause/goto/orbit/roi/speed/rtl/land/kill acks", async () => {
  const { mv, client, sysid } = await rig();
  const cmd = async (c: number, p: number[] = []) => (await client.sendCommandLong(sysid, c, p)).result;
  assert.equal(await cmd(400, [1]), 0, "arm");
  assert.equal(await cmd(22, [0, 0, 0, NaN, 24.7746, 121.0446, 20]), 0, "takeoff");
  // Real altitude assertion (was `|| true`, PR#9 review P1-6): poll the mock
  // state until it climbs past 3 m, with a generous deadline so slow CI
  // does not flake, then assert the observed value.
  const climbDeadline = Date.now() + 15000;
  while (mv.state.alt <= 3 && Date.now() < climbDeadline) await sleep(100);
  assert.ok(mv.state.alt > 3, `takeoff altitude only reached ${mv.state.alt} m`);
  assert.equal(await cmd(193, [0]), 0, "pause");
  const gotoAck = await client.sendCommandInt(sysid, 192, [-1, 0, 0, NaN], Math.round(24.7756 * 1e7), Math.round(121.0456 * 1e7), 30, 6);
  assert.equal(gotoAck.result, 0, "goto reposition");
  const orbitAck = await client.sendCommandInt(sysid, 34, [30, 5, 0, 0], Math.round(24.7746 * 1e7), Math.round(121.0446 * 1e7), 30, 6);
  assert.equal(orbitAck.result, 0, "orbit");
  assert.equal(await cmd(195, [0, 0, 0, 0, 24.7746, 121.0446, 0]), 0, "roi");
  assert.equal(await cmd(197), 0, "clear roi");
  assert.equal(await cmd(178, [0, 8, -1]), 0, "change speed");
  assert.equal(await cmd(20), 0, "rtl");
  await sleep(500);
  assert.equal(await cmd(21), 0, "land");
  assert.equal(await cmd(400, [0, 21196]), 0, "kill/force disarm");
  mv.stop(); await client.close();
});

test("setup actions: calibration/motor/servo/camera/gimbal acks", async () => {
  const { mv, client, msgs, sysid } = await rig();
  const cmd = async (c: number, p: number[] = []) => (await client.sendCommandLong(sysid, c, p)).result;
  for (const [name, p] of [["gyro", [1,0,0,0,0,0,0]], ["compass", [0,1,0,0,0,0,0]],
    ["accel", [0,0,0,0,1,0,0]], ["level", [0,0,0,0,0,0,1]], ["rc", [0,0,0,1,0,0,0]]] as const) {
    assert.equal(await cmd(241, [...p]), 0, `calibrate ${name}`);
  }
  assert.equal(await cmd(209, [1, 0, 10, 2, 1]), 0, "motor test");
  assert.equal(await cmd(183, [1, 1500]), 0, "servo test");
  assert.equal(await cmd(2000, [0, 0, 1]), 0, "photo");
  assert.equal(await cmd(2500, [0, 0]), 0, "video start");
  assert.equal(await cmd(2501, [0]), 0, "video stop");
  assert.equal(await cmd(1000, [-45, 0, NaN, NaN, 0]), 0, "gimbal");
  // Firmware version: MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES is 520, not
  // 512 (MAV_CMD_REQUEST_MESSAGE). Mock supports it, so assert ACCEPTED
  // strictly and that an AUTOPILOT_VERSION (148) actually arrives
  // (was `ver === 0 || ver === 3` on the wrong command, PR#9 review P1-7).
  const ver = await cmd(520, [1]);
  assert.equal(ver, 0, `autopilot capabilities (520) ack result=${ver}`);
  const verDeadline = Date.now() + 5000;
  while (!msgs.some((m) => m.msgid === 148) && Date.now() < verDeadline) await sleep(50);
  assert.ok(msgs.some((m) => m.msgid === 148), "AUTOPILOT_VERSION (148) not received");
  mv.stop(); await client.close();
});

test("mission with jump/do commands uploads and downloads", async () => {
  const { mv, client, sysid } = await rig();
  const items = [
    { command: 22, frame: 3, lat: 24.7746, lon: 121.0446, alt: 20 },
    { command: 178, frame: 3, lat: 0, lon: 0, alt: 0, param1: 0, param2: 8 },
    { command: 16, frame: 3, lat: 24.7756, lon: 121.0446, alt: 30, param1: 5 },
    { command: 177, frame: 3, lat: 0, lon: 0, alt: 0, param1: 2, param2: 1 },
    { command: 19, frame: 3, lat: 24.7746, lon: 121.0446, alt: 30, param1: 10 },
    { command: 20, frame: 3, lat: 0, lon: 0, alt: 0 },
  ];
  const ack: any = await client.missionUpload(sysid, items as any, 0);
  assert.equal(ack.type ?? 0, 0);
  const dl = await client.missionDownload(sysid, 0);
  assert.equal(dl.length, items.length);
  assert.deepEqual(dl.map((d: any) => d.command), items.map((i) => i.command));
  await client.missionClear(sysid, 0);
  const dl2 = await client.missionDownload(sysid, 0);
  assert.equal(dl2.length, 0);
  mv.stop(); await client.close();
});

test("multi-vehicle broadcast: arm/rtl both sysids on one link", async () => {
  const [a, b] = createMemoryPair();
  const mv1 = new MockVehicle(b, { sysid: 1, vehicleKind: "copter", intervalMs: 50 } as any);
  const mv2 = new MockVehicle(b, { sysid: 2, vehicleKind: "fixedwing", intervalMs: 50 } as any);
  mv1.start(); mv2.start();
  const client = new MavlinkClient(a, { heartbeatIntervalMs: 200 });
  const seen = new Set<number>();
  client.onMessage((m) => { if (m.msgid === 0) seen.add(m.sysid); });
  await client.open(); await sleep(600);
  assert.ok(seen.has(1) && seen.has(2), `heartbeats from ${[...seen]}`);
  for (const s of [1, 2]) assert.equal((await client.sendCommandLong(s, 400, [1])).result, 0);
  for (const s of [1, 2]) assert.equal((await client.sendCommandLong(s, 20)).result, 0);
  mv1.stop(); mv2.stop(); await client.close();
});

test("adsb vehicle message encode/decode + geofence violation logic", () => {
  const frame = encodeMessage(246, {
    ICAO_address: 0xABCDEF, lat: Math.round(24.78 * 1e7), lon: Math.round(121.05 * 1e7),
    altitude_type: 0, altitude: 300000, heading: 9000, hor_velocity: 5000,
    ver_velocity: 0, callsign: "TEST123", emitter_type: 1, tslc: 0, flags: 0, squawk: 1200,
  } as any, 1, 1, 0, 2);
  const parser = new MavlinkParser();
  const msgs = parser.push(frame);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].msgid, 246);
  const ring = [{ lat: 24.77, lon: 121.04 }, { lat: 24.77, lon: 121.05 }, { lat: 24.78, lon: 121.05 }, { lat: 24.78, lon: 121.04 }];
  const inclusion = { polygons: [{ inclusion: true, points: ring }], circles: [] };
  assert.equal(fenceViolation({ lat: 24.775, lon: 121.045 }, inclusion).violated, false);
  assert.equal(fenceViolation({ lat: 24.80, lon: 121.06 }, inclusion).violated, true);
  const exclusion = { polygons: [{ inclusion: false, points: ring }], circles: [] };
  assert.equal(fenceViolation({ lat: 24.775, lon: 121.045 }, exclusion).violated, true);
  assert.equal(fenceViolation({ lat: 24.80, lon: 121.06 }, exclusion).violated, false);
});

test("tlog record format round-trip through parser", async () => {
  const { mv, client, msgs } = await rig();
  await sleep(800);
  const raw = msgs.filter((m) => m.raw?.length);
  assert.ok(raw.length > 5, `captured ${raw.length} raw packets`);
  // Build tlog: 8-byte BE us timestamp + packet (same as App recording)
  const chunks: Uint8Array[] = [];
  for (const m of raw.slice(0, 20)) {
    const ts = new Uint8Array(8);
    const us = BigInt(Date.now()) * 1000n;
    for (let i = 0; i < 8; i++) ts[7 - i] = Number((us >> BigInt(i * 8)) & 0xffn);
    chunks.push(ts, m.raw);
  }
  const { parseTlog } = await import("../../src/features/logs.ts");
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const buf = new Uint8Array(total); let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  const parsed: any = parseTlog(buf);
  assert.ok((parsed.messages?.length ?? 0) >= 10, `tlog records ${parsed.messages?.length}`);
  mv.stop(); await client.close();
});
