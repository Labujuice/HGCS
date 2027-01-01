import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MavlinkParser, crcExtra, decodePayload, encodeMessage, encodePayload, messageName,
} from '../../src/mavlink/codec.ts';
import { MESSAGE_DEFS, MESSAGE_IDS } from '../../src/mavlink/messages.ts';

const TYPE_SIZE: Record<string, number> = {
  uint64: 8, int64: 8, double: 8, uint32: 4, int32: 4, float: 4,
  uint16: 2, int16: 2, uint8: 1, int8: 1, char: 1,
};
function isExtensionField(msgid: number, name: string): boolean {
  const def = MESSAGE_DEFS.get(msgid);
  if (!def) return false;
  let offset = 0;
  for (const f of def.fields) {
    if (f.name === name) return offset >= def.baseLength;
    const m = /^(\w+)(?:\[(\d+)\])?$/.exec(f.type);
    offset += (TYPE_SIZE[m?.[1] ?? 'uint8'] ?? 1) * (m?.[2] ? Number(m[2]) : 1);
  }
  return false;
}

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

test('CRC_EXTRA matches known MAVLink values', () => {
  // Well-known values from the MAVLink dialect (also cross-checked against
  // common.xml generation, see messages.ts header).
  const known: Record<number, number> = {
    0: 50, 1: 124, 2: 137, 11: 89, 20: 214, 21: 159, 22: 220, 23: 168,
    24: 24, 30: 39, 33: 104, 36: 222, 39: 254, 40: 230, 42: 28, 43: 132,
    44: 221, 45: 232, 46: 11, 47: 153, 49: 39, 51: 196, 65: 118, 66: 148,
    69: 243, 73: 38, 74: 20, 75: 158, 76: 152, 77: 143, 110: 84, 117: 128,
    118: 56, 119: 116, 122: 203, 126: 220, 147: 154, 148: 178, 241: 90,
    242: 104, 245: 130, 246: 184, 253: 83,
  };
  for (const [id, extra] of Object.entries(known)) {
    assert.equal(crcExtra(Number(id)), extra, `${messageName(Number(id))} crcExtra`);
  }
});

test('required message set is present', () => {
  const required = [0, 1, 20, 21, 22, 23, 24, 30, 33, 36, 39, 40, 41, 42, 43,
    44, 45, 46, 47, 51, 73, 74, 75, 76, 77, 65, 69, 66, 110, 117, 118, 119,
    120, 121, 122, 126, 147, 148, 241, 242, 245, 246, 253, 49, 136, 125,
    26, 32, 31];
  for (const id of required) assert.ok(MESSAGE_DEFS.has(id), `msgid ${id} defined`);
});

test('HEARTBEAT encodes to the known v1/v2 wire bytes', () => {
  // Independently computed with a Python X.25 implementation.
  const fields = {
    custom_mode: 0x03040000, type: 2, autopilot: 12, base_mode: 209,
    system_status: 4, mavlink_version: 3,
  };
  assert.equal(hex(encodeMessage(0, fields, 1, 1, 7, 2)),
    'fd09000007010100000000000403020cd104038655');
  assert.equal(hex(encodeMessage(0, fields, 1, 1, 7, 1)),
    'fe090701010000000403020cd10403d854');
});

test('COMMAND_LONG arm encodes to known wire bytes (v2 zero truncation)', () => {
  const frame = encodeMessage(76, {
    param1: 1, param2: 0, param3: 0, param4: 0, param5: 0, param6: 0, param7: 0,
    command: 400, target_system: 1, target_component: 1, confirmation: 0,
  }, 255, 190, 0, 2);
  assert.equal(hex(frame),
    'fd20000000ffbe4c00000000803f000000000000000000000000000000000000000000000000900101019e4e');
  const [msg] = new MavlinkParser().push(frame);
  assert.equal(msg.fields.command, 400);
  assert.equal(msg.fields.param1, 1);
  assert.equal(msg.fields.confirmation, 0); // padded back after truncation
});

test('encode/decode round-trip across message shapes', () => {
  const cases: [number, Record<string, number | string | number[]>][] = [
    [MESSAGE_IDS.PARAM_VALUE, { param_id: 'MPC_XY_VEL_MAX', param_value: 12.5, param_type: 9, param_count: 44, param_index: 10 }],
    [MESSAGE_IDS.GPS_RAW_INT, { time_usec: 1767225600000000, lat: 247739000, lon: 1209876000, alt: 30000, eph: 80, epv: 120, vel: 0, cog: 0, fix_type: 3, satellites_visible: 14 }],
    [MESSAGE_IDS.MISSION_ITEM_INT, { target_system: 1, target_component: 1, seq: 2, frame: 3, command: 16, current: 0, autocontinue: 1, param1: 0, param2: 2, param3: 0, param4: 90, x: 247740000, y: 1209880000, z: 25.5, mission_type: 1 }],
    [MESSAGE_IDS.STATUSTEXT, { severity: 4, text: 'Prearm: GPS not ready', id: 0, chunk_seq: 0 }],
    [MESSAGE_IDS.BATTERY_STATUS, { id: 0, battery_function: 0, type: 0, temperature: 2500, voltages: [4100, 4090, 4110, 4105, 65535, 65535, 65535, 65535, 65535, 65535], current_battery: 1250, current_consumed: 500, energy_consumed: -1, battery_remaining: 87 }],
    [MESSAGE_IDS.ATTITUDE, { time_boot_ms: 123456, roll: 0.1, pitch: -0.05, yaw: 1.57, rollspeed: 0.01, pitchspeed: 0, yawspeed: -0.02 }],
    [MESSAGE_IDS.SERIAL_CONTROL, { device: 10, flags: 2, timeout: 0, baudrate: 0, count: 5, data: [104, 101, 108, 112, 10], target_system: 1, target_component: 1 }],
    [MESSAGE_IDS.LOG_DATA, { id: 2, ofs: 900, count: 4, data: [1, 2, 3, 4] }],
    [MESSAGE_IDS.MANUAL_CONTROL, { x: -500, y: 250, z: 600, r: 0, buttons: 0, target: 1 }],
    [MESSAGE_IDS.AUTOPILOT_VERSION, { capabilities: 0x3fff, uid: 42, flight_sw_version: 0x01120000, vendor_id: 0, product_id: 0 }],
  ];
  for (const [msgid, fields] of cases) {
    for (const version of [1, 2] as const) {
      if (version === 1 && msgid > 255) continue;
      const frame = encodeMessage(msgid, fields, 1, 1, 3, version);
      const [msg] = new MavlinkParser().push(frame);
      assert.ok(msg, `${messageName(msgid)} v${version} parsed`);
      for (const [key, value] of Object.entries(fields)) {
        // MAVLink v1 carries only base fields; extension fields
        // (e.g. MISSION_ITEM_INT.mission_type) are dropped on the wire.
        if (version === 1 && isExtensionField(msgid, key)) continue;
        const got = msg.fields[key];
        if (typeof value === 'number' && !Number.isInteger(value)) {
          assert.ok(Math.abs(Number(got) - value) < 1e-6, `${messageName(msgid)}.${key}`);
        } else if (Array.isArray(value)) {
          assert.deepEqual((got as number[]).slice(0, value.length), value,
            `${messageName(msgid)}.${key}`);
        } else {
          assert.equal(got, value, `${messageName(msgid)}.${key} v${version}`);
        }
      }
    }
  }
});

test('v2 truncated payload decodes with zero padding', () => {
  // All-zero COMMAND_ACK truncates to a 1-byte payload.
  const payload = encodePayload(MESSAGE_IDS.COMMAND_ACK,
    { command: 0, result: 0, target_system: 0, target_component: 0 }, 2);
  assert.equal(payload.length, 1);
  const fields = decodePayload(MESSAGE_IDS.COMMAND_ACK, payload);
  assert.equal(fields.command, 0);
  assert.equal(fields.result, 0);
});

test('parser handles partial, coalesced and noisy streams', () => {
  const a = encodeMessage(0, { type: 2, autopilot: 12, base_mode: 81, custom_mode: 0x00030000, system_status: 3, mavlink_version: 3 }, 1, 1, 0, 2);
  const b = encodeMessage(30, { time_boot_ms: 1000, roll: 0, pitch: 0, yaw: 0, rollspeed: 0, pitchspeed: 0, yawspeed: 0 }, 1, 1, 1, 2);
  const parser = new MavlinkParser();
  // Noise, then half of a, then rest of a + all of b coalesced.
  assert.equal(parser.push(new Uint8Array([0x00, 0x11, 0x22])).length, 0);
  assert.equal(parser.push(a.subarray(0, 5)).length, 0);
  const msgs = parser.push(new Uint8Array([...a.subarray(5), ...b]));
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].msgid, 0);
  assert.equal(msgs[1].msgid, 30);
  assert.equal(parser.stats.rxPackets, 2);
  assert.equal(parser.stats.crcErrors, 0);
  assert.ok(parser.stats.droppedBytes >= 3);
});

test('parser drops bad-CRC frames and resynchronises', () => {
  const good = encodeMessage(0, { type: 2, autopilot: 12, base_mode: 81, custom_mode: 0, system_status: 3, mavlink_version: 3 }, 1, 1, 0, 2);
  const bad = good.slice();
  bad[12] ^= 0xff; // corrupt payload
  const parser = new MavlinkParser();
  const msgs = parser.push(new Uint8Array([...bad, ...good]));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].msgid, 0);
  assert.equal(parser.stats.crcErrors, 1);
  assert.equal(parser.stats.rxPackets, 1);
});

test('parser skips v2 signature bytes on signed frames', () => {
  const frame = encodeMessage(0, { type: 2, autopilot: 12, base_mode: 81, custom_mode: 0, system_status: 3, mavlink_version: 3 }, 1, 1, 0, 2);
  const signed = new Uint8Array(frame.length + 13);
  signed.set(frame, 0);
  signed[2] |= 0x01; // incompat flag: signed
  // CRC must be recomputed over the modified header.
  const { crc16 } = { crc16: (d: Uint8Array, c = 0xffff): number => {
    let crc = c;
    for (const byte of d) {
      let tmp = byte ^ (crc & 0xff);
      tmp ^= (tmp << 4) & 0xff;
      crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
    }
    return crc;
  } };
  let crc = crc16(signed.subarray(1, signed.length - 15));
  crc = crc16(new Uint8Array([50]), crc);
  signed[signed.length - 15] = crc & 0xff;
  signed[signed.length - 14] = (crc >> 8) & 0xff;
  signed.fill(0xaa, signed.length - 13); // fake signature
  const parser = new MavlinkParser();
  const msgs = parser.push(new Uint8Array([...signed, ...frame]));
  assert.equal(msgs.length, 2);
  assert.equal(parser.stats.rxPackets, 2);
});

test('seq gap tracking tolerates out-of-order and duplicate packets', () => {
  const hb = (seq: number) => encodeMessage(0,
    { type: 2, autopilot: 12, base_mode: 81, custom_mode: 0, system_status: 3, mavlink_version: 3 },
    1, 1, seq, 2);
  const parser = new MavlinkParser();
  // 12 arriving before 11 infers one lost packet; the late 11 must not
  // then be counted as a 254-packet loss burst.
  for (const seq of [10, 12, 11, 13]) parser.push(hb(seq));
  assert.equal(parser.stats.droppedPackets, 1);
  assert.equal(parser.stats.seqGapEvents, 1);
  parser.push(hb(13)); // duplicate of the last seq
  parser.push(hb(11)); // stale retransmit
  assert.equal(parser.stats.droppedPackets, 1);
  assert.equal(parser.stats.seqGapEvents, 1);
});

test('seq gap tracking still counts real loss and wraps 255 -> 0', () => {
  const hb = (seq: number) => encodeMessage(0,
    { type: 2, autopilot: 12, base_mode: 81, custom_mode: 0, system_status: 3, mavlink_version: 3 },
    1, 1, seq, 2);
  const parser = new MavlinkParser();
  for (const seq of [250, 253]) parser.push(hb(seq)); // 251, 252 lost
  assert.equal(parser.stats.droppedPackets, 2);
  assert.equal(parser.stats.seqGapEvents, 1);
  for (const seq of [254, 255, 0, 1]) parser.push(hb(seq)); // clean wrap
  assert.equal(parser.stats.droppedPackets, 2);
  parser.push(hb(4)); // 2, 3 lost after the wrap
  assert.equal(parser.stats.droppedPackets, 4);
  assert.equal(parser.stats.seqGapEvents, 2);
});

test('messageName falls back for unknown ids', () => {
  assert.equal(messageName(76), 'COMMAND_LONG');
  assert.equal(messageName(9999), 'UNKNOWN_9999');
  assert.equal(crcExtra(9999), undefined);
});
