// SIH driver: drives PX4 SIH through the virtual ttyACM device using the
// exact HGCS frontend MAVLink stack (web-ui/src/mavlink). Run with Node >=22
// type stripping:  node scripts/sih_drive.mjs <device> <copter|fixedwing>
// Prints one JSON result line prefixed RESULT= and PASS/FAIL lines.
//
// Harness-only PX4 parameters (set by scripts/sih_harness.py pre-boot for
// fixedwing, NOT defaults a real vehicle should copy blindly):
//   EKF2_MAG_TYPE=1  FW SIH: with the default mag fusion the EKF yaw never
//     aligns on the ground ("Preflight Fail: no heading reference", arming
//     denied). 1 = fuse magnetometer heading directly (same choice as the
//     PX4 SIH rover airframe), so heading converges before arm.
//   RWTO_TKOFF=0     Disables the runway-takeoff requirement: SIH has no
//     runway/airspeed-on-ground roll, so requiring runway takeoff makes
//     AUTO MISSION takeoff infeasible in simulation.
// Both are persisted (param save) before the real boot because EKF2 reads
// EKF2_MAG_TYPE at startup. See docs/ISSUE-qgc-parity.md / scripts/README.md.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { MavlinkClient } from "../web-ui/src/mavlink/protocol.ts";

const device = process.argv[2];
const kind = process.argv[3] || "copter";
if (!device) { console.error("usage: sih_drive.mjs <device> <copter|fixedwing>"); process.exit(2); }
// execFileSync with an argv array: `device` is never interpolated into a
// shell string (shell-injection fix, PR#9 review P0-5).
try { execFileSync("stty", ["-F", device, "115200", "raw", "-echo"]); } catch { /* PTY may already be raw */ }

class FileTransport {
  name = `tty:${device}`;
  constructor() { this.cbs = []; this.fd = null; }
  async open() {
    this.fd = fs.openSync(device, "r+");
    const buf = Buffer.alloc(65536);
    const pump = () => {
      fs.read(this.fd, buf, 0, buf.length, null, (err, n) => {
        if (err) { setTimeout(pump, 50); return; }
        if (n > 0) { const d = new Uint8Array(buf.subarray(0, n)); for (const cb of this.cbs) cb(d); }
        pump();
      });
    };
    pump();
  }
  async close() { try { fs.closeSync(this.fd); } catch { /* ignore */ } }
  async send(data) { fs.writeSync(this.fd, data); }
  onData(cb) { this.cbs.push(cb); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };

const client = new MavlinkClient(new FileTransport(), { heartbeatIntervalMs: 1000 });
const state = { heartbeat: null, lat: 0, lon: 0, altRel: 0, airspeed: 0, armed: false, mode: 0, statustext: [],
  missionSeq: -1, maxMissionSeq: -1, reachedSeqs: [] };
client.onMessage((m) => {
  const f = m.fields;
  if (m.msgid === 0) { state.heartbeat = f; state.armed = (f.base_mode & 128) !== 0; state.mode = f.custom_mode; }
  if (m.msgid === 33) { state.lat = f.lat / 1e7; state.lon = f.lon / 1e7; state.altRel = f.relative_alt / 1000; }
  if (m.msgid === 74) state.airspeed = f.airspeed;
  if (m.msgid === 253) state.statustext.push(String(f.text).replace(/\0.*$/, ""));
  if (m.msgid === 42) { // MISSION_CURRENT
    state.missionSeq = f.seq;
    state.maxMissionSeq = Math.max(state.maxMissionSeq, f.seq);
  }
  if (m.msgid === 46) state.reachedSeqs.push(f.seq); // MISSION_ITEM_REACHED
});
await client.open();

const deadline = Date.now() + 40000;
while (!state.heartbeat && Date.now() < deadline) await sleep(200);
check("heartbeat via virtual ttyACM", !!state.heartbeat, JSON.stringify(state.heartbeat ?? {}));
if (!state.heartbeat) { console.log("RESULT=" + JSON.stringify({ kind, results })); process.exit(1); }
const expectType = kind === "fixedwing" ? 1 : 2;
check(`vehicle type ${kind}`, state.heartbeat.type === expectType, `type=${state.heartbeat.type} autopilot=${state.heartbeat.autopilot}`);

// Wait for GPS position
const gpsDeadline = Date.now() + 60000;
while ((state.lat === 0 || state.lon === 0) && Date.now() < gpsDeadline) await sleep(500);
check("GPS position", state.lat !== 0, `${state.lat},${state.lon}`);
const lat0 = state.lat, lon0 = state.lon;
const off = (n, e) => [lat0 + n / 111320, lon0 + e / (111320 * Math.cos(lat0 * Math.PI / 180))];

let items;
if (kind === "copter") {
  const [la, lo] = off(50, 0);
  items = [
    { command: 22, frame: 6, lat: lat0, lon: lon0, alt: 15 },
    { command: 16, frame: 6, lat: la, lon: lo, alt: 15, param1: 2 },
    { command: 19, frame: 6, lat: lat0, lon: lon0, alt: 15, param1: 5 },
    { command: 21, frame: 6, lat: lat0, lon: lon0, alt: 0 },
  ];
} else {
  const [la, lo] = off(400, 0); const [lb, lob] = off(400, 400); const [lc, loc] = off(-600, 0); // glide slope <5deg at 40m entrance
  items = [
    { command: 22, frame: 6, lat: la, lon: lo, alt: 40, param1: 0 },
    { command: 16, frame: 6, lat: lb, lon: lob, alt: 40, param2: 100 }, // acceptance radius: FW turn radius makes default too tight
    { command: 19, frame: 6, lat: la, lon: lo, alt: 40, param1: 15, param3: 120 },
    { command: 16, frame: 6, lat: lc, lon: loc, alt: 20 }, // PX4 FW landing approach entrance must be WAYPOINT/ORBIT_TO_ALT
    { command: 21, frame: 6, lat: lat0, lon: lon0, alt: 0, param4: 0 },
  ];
}
try {
  const ack = await client.missionUpload(1, items, 0);
  check("mission upload ACK", (ack.type ?? 0) === 0, JSON.stringify(ack));
} catch (e) { check("mission upload ACK", false, e.message); }

try {
  const dl = await client.missionDownload(1, 0);
  // Content comparison, not just count. Tolerances: command/frame exact;
  // lat/lon <= 2e-7 deg (~2 cm; wire format is int32 deg*1e7, so 1e-7 is
  // quantisation, 2e-7 allows one rounding step either side); alt <= 0.01 m
  // and param1..4 <= 1e-4 (float32 wire values). Downloaded items carry
  // x/y as int32 deg*1e7 and z as altitude (see protocol.missionDownload).
  const mismatches = [];
  if (dl.length !== items.length) mismatches.push(`count ${dl.length}/${items.length}`);
  items.forEach((want, i) => {
    const got = dl[i];
    if (!got) return;
    const bad = (label, a, b, tol) => { if (Math.abs(a - b) > tol) mismatches.push(`seq${i}.${label} got ${a} want ${b}`); };
    if (got.command !== want.command) mismatches.push(`seq${i}.command got ${got.command} want ${want.command}`);
    if (got.frame !== want.frame) mismatches.push(`seq${i}.frame got ${got.frame} want ${want.frame}`);
    bad("lat", got.x / 1e7, want.lat, 2e-7);
    bad("lon", got.y / 1e7, want.lon, 2e-7);
    bad("alt", got.z, want.alt, 0.01);
    for (const k of ["param1", "param2", "param3", "param4"]) bad(k, got[k] ?? 0, want[k] ?? 0, 1e-4);
  });
  check("mission download content (cmd/frame/lat/lon/alt/params)", mismatches.length === 0,
    mismatches.length ? mismatches.join("; ") : `${dl.length} items match within tolerance`);
} catch (e) { check("mission download content (cmd/frame/lat/lon/alt/params)", false, e.message); }

// Arm first (health checks are mode-group dependent; AUTO MISSION arm can be
// denied by mission feasibility), then switch to AUTO MISSION.
await sleep(15000);
{
  // EKF heading/health may need time to converge (FW SIH mag sim): retry arm.
  let armedOk = false, last = "";
  for (let attempt = 0; attempt < 24 && !armedOk; attempt++) {
    try {
      const ack = await client.sendCommandLong(1, 400, [1], 0, { timeoutMs: 5000 });
      last = `result=${ack.result} attempt=${attempt}`;
      armedOk = ack.result === 0;
    } catch (e) { last = e.message; }
    if (!armedOk) await sleep(5000);
  }
  check("arm ACK accepted", armedOk, last);
}
try {
  const ack = await client.sendCommandLong(1, 176, [1, 4, 4], 0, { timeoutMs: 5000 });
  check("set AUTO MISSION mode", ack.result === 0, `ack.result=${ack.result} (0=ACCEPTED)`);
} catch (e) { check("set AUTO MISSION mode", false, e.message); }

// Monitor flight: altitude gain (+ airspeed for FW), then mission progress / landing
const flyDeadline = Date.now() + (kind === "fixedwing" ? 240000 : 180000);
let maxAlt = 0, maxAir = 0, sawArmed = false, landed = false;
// FW mission evidence: MISSION_CURRENT seq must advance past takeoff (seq0)
// and the first waypoint (seq1) to the loiter item (seq2), or the vehicle
// must report MISSION_ITEM_REACHED for seq>=1. Altitude/airspeed alone do
// NOT prove mission progress (PR#9 review P1-8).
const fwMissionEvidence = () =>
  state.maxMissionSeq >= 2 || state.reachedSeqs.some((s) => s >= 1);
while (Date.now() < flyDeadline) {
  maxAlt = Math.max(maxAlt, state.altRel);
  maxAir = Math.max(maxAir, state.airspeed);
  if (state.armed) sawArmed = true;
  if (sawArmed && !state.armed && maxAlt > 5) { landed = true; break; }
  if (kind === "fixedwing" && fwMissionEvidence() && maxAlt > 25 && maxAir > 6) break;
  await sleep(1000);
}
check("armed + takeoff altitude", sawArmed && maxAlt > (kind === "fixedwing" ? 25 : 8), `maxAlt=${maxAlt.toFixed(1)}`);
if (kind === "fixedwing") check("FW airspeed in flight", maxAir > 6, `maxAirspeed=${maxAir.toFixed(1)}`);
check(kind === "fixedwing" ? "FW mission/loiter reached (land may exceed window)" : "landed + disarmed",
  kind === "fixedwing" ? fwMissionEvidence() : landed,
  `landed=${landed} alt=${state.altRel.toFixed(1)} armed=${state.armed} ` +
  `maxMissionSeq=${state.maxMissionSeq} reachedSeqs=${JSON.stringify(state.reachedSeqs)}`);
console.log("STATUSTEXT " + state.statustext.slice(-8).join(" | "));
console.log("RESULT=" + JSON.stringify({ kind, maxAlt, maxAir, landed,
  maxMissionSeq: state.maxMissionSeq, reachedSeqs: state.reachedSeqs, results }));
await client.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
