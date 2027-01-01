import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MESSAGE_IDS } from '../../src/mavlink/messages.ts';
import { MockVehicle } from '../../src/mavlink/mockVehicle.ts';
import type { MockVehicleOptions } from '../../src/mavlink/mockVehicle.ts';
import { MavlinkClient } from '../../src/mavlink/protocol.ts';
import { createMemoryPair } from '../../src/mavlink/transport.ts';
import { MAV_CMD } from '../../src/mavlink/types.ts';
import { VehicleState } from '../../src/mavlink/vehicle.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await sleep(stepMs);
  }
}

interface Rig { client: MavlinkClient; vehicle: MockVehicle; state: VehicleState; stop: () => Promise<void> }

async function rig(options: MockVehicleOptions = {}): Promise<Rig> {
  const [clientEnd, vehicleEnd] = createMemoryPair();
  const client = new MavlinkClient(clientEnd);
  const vehicle = new MockVehicle(vehicleEnd, { intervalMs: 50, timeScale: 4, ...options });
  const state = new VehicleState(vehicle.sysid);
  client.onMessage((msg) => { if (msg.sysid === vehicle.sysid) state.applyMessage(msg); });
  await client.open();
  await vehicle.start();
  return {
    client, vehicle, state,
    stop: async () => { vehicle.stop(); await client.close(); },
  };
}

test('heartbeat + telemetry aggregation + linkLost', async () => {
  const { state, stop } = await rig();
  try {
    await waitUntil(() => state.lastHeartbeat > 0);
    assert.equal(state.telemetry.autopilot, 12);
    assert.equal(state.telemetry.vehicleType, 2);
    assert.equal(state.telemetry.armed, false);
    assert.equal(state.linkLost(Date.now(), 5000), false);
    assert.equal(state.linkLost(Date.now() + 60000, 5000), true);
    await waitUntil(() => state.telemetry.gps.fixType === 3);
    assert.ok(state.telemetry.battery.voltage > 12);
    assert.ok(state.telemetry.home !== null);
    assert.ok(state.telemetry.rcChannels.length === 18);
    assert.ok(state.telemetry.servoOutputs.length === 16);
  } finally { await stop(); }
});

test('arm, takeoff, hover, land (copter)', async () => {
  const { client, vehicle, state, stop } = await rig();
  try {
    await waitUntil(() => state.lastHeartbeat > 0);
    let ack = await client.sendCommandLong(1, MAV_CMD.COMPONENT_ARM_DISARM, [1]);
    assert.equal(ack.result, 0);
    await waitUntil(() => vehicle.state.armed);
    ack = await client.sendCommandLong(1, MAV_CMD.NAV_TAKEOFF, [0, 0, 0, 0, 0, 0, 10]);
    assert.equal(ack.result, 0);
    await waitUntil(() => vehicle.state.alt > 8);
    const lat = vehicle.state.lat;
    const lon = vehicle.state.lon;
    await sleep(600);
    // Hover: altitude holds, position stays put.
    assert.ok(Math.abs(vehicle.state.alt - 10) < 1, `alt ${vehicle.state.alt}`);
    assert.ok(Math.abs(vehicle.state.lat - lat) < 1e-5, 'hover lat drift');
    assert.ok(Math.abs(vehicle.state.lon - lon) < 1e-5, 'hover lon drift');
    assert.ok(state.telemetry.armed);
    ack = await client.sendCommandLong(1, MAV_CMD.NAV_LAND, [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(ack.result, 0);
    await waitUntil(() => vehicle.state.landed && vehicle.state.alt === 0);
    await waitUntil(() => !vehicle.state.armed);
  } finally { await stop(); }
});

test('PX4 mode switch via DO_SET_MODE', async () => {
  const { client, vehicle, state, stop } = await rig();
  try {
    await waitUntil(() => state.lastHeartbeat > 0);
    const ack = await client.sendCommandLong(1, MAV_CMD.DO_SET_MODE, [1, 4, 3]);
    assert.equal(ack.result, 0);
    await waitUntil(() => state.telemetry.mode === 'Hold');
    assert.equal(vehicle.state.mode, 'Hold');
    await client.sendCommandLong(1, MAV_CMD.DO_SET_MODE, [1, 3, 0]);
    await waitUntil(() => state.telemetry.mode === 'Position');
  } finally { await stop(); }
});

test('mission upload/download/clear incl. fence and rally', async () => {
  const { client, vehicle, stop } = await rig();
  try {
    const items = [
      { command: MAV_CMD.NAV_TAKEOFF, frame: 3, x: 247739000, y: 1209876000, z: 15 },
      { command: MAV_CMD.NAV_WAYPOINT, frame: 3, x: 247750000, y: 1209886000, z: 30, param2: 2 },
      { command: MAV_CMD.NAV_WAYPOINT, frame: 3, x: 247760000, y: 1209876000, z: 30 },
      { command: MAV_CMD.NAV_LAND, frame: 3, x: 247739000, y: 1209876000, z: 0 },
    ];
    const ack = await client.missionUpload(1, items, 0);
    assert.equal(ack.type, 0);
    assert.equal(vehicle.missions.get(0)?.length, 4);

    const fence = [
      { command: 5001, frame: 3, x: 247730000, y: 1209870000, z: 50, param1: 4 },
      { command: 5001, frame: 3, x: 247750000, y: 1209870000, z: 50 },
      { command: 5001, frame: 3, x: 247750000, y: 1209890000, z: 50 },
      { command: 5001, frame: 3, x: 247730000, y: 1209890000, z: 50 },
    ];
    await client.missionUpload(1, fence, 1);
    const rally = [{ command: 5100, frame: 3, x: 247735000, y: 1209872000, z: 40 }];
    await client.missionUpload(1, rally, 2);
    assert.equal(vehicle.missions.get(1)?.length, 4);
    assert.equal(vehicle.missions.get(2)?.length, 1);
    assert.equal(vehicle.missions.get(0)?.length, 4, 'mission untouched by fence/rally');

    const downloaded = await client.missionDownload(1, 0);
    assert.equal(downloaded.length, 4);
    assert.equal(downloaded[1].command, MAV_CMD.NAV_WAYPOINT);
    assert.equal(downloaded[1].x, 247750000);
    assert.equal(downloaded[1].z, 30);
    const fenceDown = await client.missionDownload(1, 1);
    assert.equal(fenceDown.length, 4);
    assert.equal(fenceDown[0].command, 5001);

    await client.missionClear(1, 1);
    assert.equal(vehicle.missions.get(1)?.length, 0);
    assert.equal((await client.missionDownload(1, 1)).length, 0);
    await client.missionClear(1, 0);
    assert.equal(vehicle.missions.get(0)?.length, 0);
  } finally { await stop(); }
});

test('param list, set with echo, read back', async () => {
  const { client, stop } = await rig();
  try {
    const params = await client.paramRequestList(1);
    assert.ok(params.length >= 40, `got ${params.length} params`);
    const target = params.find((p) => p.name === 'MPC_XY_VEL_MAX');
    assert.ok(target);
    const echoed = await client.paramSet(1, 'MPC_XY_VEL_MAX', 7.5, target.type);
    assert.equal(echoed.value, 7.5);
    const read = await client.paramRequestRead(1, 'MPC_XY_VEL_MAX');
    assert.equal(read.value, 7.5);
  } finally { await stop(); }
});

test('command ack: unsupported command and reposition/orbit/ROI/speed', async () => {
  const { client, vehicle, stop } = await rig();
  try {
    const ack = await client.sendCommandLong(1, 9999, []);
    assert.equal(ack.result, 3); // UNSUPPORTED
    await client.sendCommandLong(1, MAV_CMD.COMPONENT_ARM_DISARM, [1]);
    await client.sendCommandLong(1, MAV_CMD.NAV_TAKEOFF, [0, 0, 0, 0, 0, 0, 20]);
    await waitUntil(() => vehicle.state.alt > 15);
    const goto = await client.sendCommandLong(1, MAV_CMD.DO_REPOSITION,
      [5, 0, 0, 0, 24.7744, 120.9881, 25]);
    assert.equal(goto.result, 0);
    await waitUntil(() => Math.abs(vehicle.state.lat - 24.7744) < 0.0002, 8000);
    const orbit = await client.sendCommandLong(1, MAV_CMD.DO_ORBIT,
      [30, 5, 0, 0, 24.7744, 120.9881, 25]);
    assert.equal(orbit.result, 0);
    const roi = await client.sendCommandLong(1, MAV_CMD.DO_SET_ROI_LOCATION,
      [0, 0, 0, 0, 24.7739, 120.9876, 0]);
    assert.equal(roi.result, 0);
    assert.ok(vehicle.state.hasRoi);
    const speed = await client.sendCommandLong(1, MAV_CMD.DO_CHANGE_SPEED, [0, 8, -1]);
    assert.equal(speed.result, 0);
    assert.equal(vehicle.state.cruiseSpeed, 8);
    const motor = await client.sendCommandLong(1, MAV_CMD.DO_MOTOR_TEST, [2, 0, 15, 1]);
    assert.equal(motor.result, 0);
    const kill = await client.sendCommandLong(1, MAV_CMD.DO_FLIGHTTERMINATION, [1]);
    assert.equal(kill.result, 0);
    assert.ok(vehicle.state.killed);
    assert.equal(vehicle.state.armed, false);
  } finally { await stop(); }
});

test('NSH over SERIAL_CONTROL, logs, FTP list', async () => {
  const { client, stop } = await rig();
  try {
    const nshReply = new Promise<string>((resolve) => {
      let text = '';
      const off = client.onMessage((msg) => {
        if (msg.msgid !== MESSAGE_IDS.SERIAL_CONTROL) return;
        const count = Number(msg.fields.count);
        const data = msg.fields.data as number[];
        text += String.fromCharCode(...data.slice(0, count));
        if (text.includes('nsh>')) { off(); resolve(text); }
      });
    });
    const help = 'help\n';
    await client.sendMessage(MESSAGE_IDS.SERIAL_CONTROL, {
      device: 10, flags: 2, timeout: 0, baudrate: 0, count: help.length,
      data: [...help].map((c) => c.charCodeAt(0)),
      target_system: 1, target_component: 1,
    });
    assert.match(await nshReply, /ver/);

    const entries: number[] = [];
    const offLogs = client.onMessage((msg) => {
      if (msg.msgid === MESSAGE_IDS.LOG_ENTRY) entries.push(Number(msg.fields.id));
    });
    await client.sendMessage(MESSAGE_IDS.LOG_REQUEST_LIST, {
      target_system: 1, target_component: 1, start: 0, end: 0xffff,
    });
    await waitUntil(() => entries.length >= 3);
    offLogs();
    assert.deepEqual(entries.slice(0, 3), [1, 2, 3]);

    const ftpReply = client.waitForMessage(MESSAGE_IDS.FILE_TRANSFER_PROTOCOL, () => true, 2000);
    const payload = new Array<number>(251).fill(0);
    payload[3] = 3; // ListDirectory
    const path = '/';
    payload[4] = path.length;
    [...path].forEach((c, i) => { payload[12 + i] = c.charCodeAt(0); });
    await client.sendMessage(MESSAGE_IDS.FILE_TRANSFER_PROTOCOL, {
      target_network: 0, target_system: 1, target_component: 1, payload,
    });
    const reply = await ftpReply;
    const replyPayload = reply.fields.payload as number[];
    assert.equal(replyPayload[3], 128); // Ack
    assert.equal(replyPayload[5], 3);   // req_opcode echoed
  } finally { await stop(); }
});

test('two mock vehicles at once (sysid 1 copter, sysid 2 fixedwing)', async () => {
  const a = await rig({ sysid: 1, vehicleKind: 'copter' });
  const b = await rig({ sysid: 2, vehicleKind: 'fixedwing' });
  try {
    await waitUntil(() => a.state.lastHeartbeat > 0 && b.state.lastHeartbeat > 0);
    assert.equal(a.state.telemetry.vehicleType, 2); // QUADROTOR
    assert.equal(b.state.telemetry.vehicleType, 1); // FIXED_WING
    const ack = await b.client.sendCommandLong(2, MAV_CMD.COMPONENT_ARM_DISARM, [1]);
    assert.equal(ack.result, 0);
    assert.ok(b.vehicle.state.armed);
    assert.equal(a.vehicle.state.armed, false);
  } finally { await a.stop(); await b.stop(); }
});

test('fixedwing: takeoff keeps moving with airspeed, loiter circles, land descends', async () => {
  const { client, vehicle, state, stop } = await rig({ vehicleKind: 'fixedwing' });
  try {
    await waitUntil(() => state.lastHeartbeat > 0);
    assert.equal(state.telemetry.vehicleType, 1);
    await client.sendCommandLong(1, MAV_CMD.COMPONENT_ARM_DISARM, [1]);
    await client.sendCommandLong(1, MAV_CMD.NAV_TAKEOFF, [0, 0, 0, 0, 0, 0, 30]);
    await waitUntil(() => vehicle.state.alt > 20 && vehicle.state.airspeed > 10, 8000);
    // Cannot hover: position keeps changing while airborne.
    const lat0 = vehicle.state.lat;
    const lon0 = vehicle.state.lon;
    await sleep(1000);
    const moved = Math.hypot(
      (vehicle.state.lat - lat0) * 111320,
      (vehicle.state.lon - lon0) * 111320 * Math.cos(lat0 * Math.PI / 180));
    assert.ok(moved > 5, `FW moved only ${moved.toFixed(1)} m in 1 s`);
    assert.ok(vehicle.state.airspeed > 10, `airspeed ${vehicle.state.airspeed}`);
    assert.ok(state.telemetry.position.airspeed > 0, 'VFR_HUD airspeed reported');

    // Loiter: heading keeps rotating (circling), altitude roughly held.
    await client.sendCommandLong(1, MAV_CMD.NAV_LOITER_UNLIM,
      [0, 0, 60, 0, vehicle.state.lat, vehicle.state.lon, 30]);
    await sleep(500);
    const heading0 = vehicle.state.heading;
    await sleep(2000);
    let turn = Math.abs(vehicle.state.heading - heading0);
    if (turn > 180) turn = 360 - turn;
    assert.ok(turn > 15, `loiter heading changed only ${turn.toFixed(1)} deg`);
    assert.ok(vehicle.state.airspeed > 10);

    // Land: descending approach while still moving forward.
    const altBefore = vehicle.state.alt;
    await client.sendCommandLong(1, MAV_CMD.NAV_LAND, [0, 0, 0, 0, 0, 0, 0]);
    await waitUntil(() => vehicle.state.alt < altBefore - 5, 8000);
    assert.ok(vehicle.state.airspeed > 5, 'still flying forward during approach');
    await waitUntil(() => vehicle.state.landed, 15000);
    assert.equal(vehicle.state.alt, 0);
  } finally { await stop(); }
});

test('ardupilot mock: copter GUIDED mode name', async () => {
  const { client, vehicle, state, stop } = await rig({ autopilot: 'ardupilot' });
  try {
    await waitUntil(() => state.lastHeartbeat > 0);
    assert.equal(state.telemetry.autopilot, 3);
    await client.sendCommandLong(1, MAV_CMD.DO_SET_MODE, [1, 4]); // GUIDED
    await waitUntil(() => state.telemetry.mode === 'GUIDED');
    assert.equal(vehicle.state.mode, 'GUIDED');
  } finally { await stop(); }
});
