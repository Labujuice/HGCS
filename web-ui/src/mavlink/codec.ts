/**
 * MAVLink v1/v2 framing, CRC (X.25 + CRC_EXTRA), payload encode/decode and a
 * streaming parser tolerant of partial frames, coalesced frames, leading
 * noise and corrupt packets (resynchronises on the next magic byte).
 */
import { MESSAGE_DEFS } from './messages.ts';
import type { MavFields, MavMessage } from './types.ts';

export function crc16(data: Uint8Array, crc = 0xffff): number {
  for (let i = 0; i < data.length; i++) {
    let tmp = data[i] ^ (crc & 0xff);
    tmp ^= (tmp << 4) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  }
  return crc;
}

export function crcExtra(msgid: number): number | undefined {
  return MESSAGE_DEFS.get(msgid)?.crcExtra;
}

export function messageName(msgid: number): string {
  return MESSAGE_DEFS.get(msgid)?.name ?? `UNKNOWN_${msgid}`;
}

const TYPE_SIZE: Record<string, number> = {
  uint64: 8, int64: 8, double: 8, uint32: 4, int32: 4, float: 4,
  uint16: 2, int16: 2, uint8: 1, int8: 1, char: 1,
};

function parseType(type: string): { base: string; array: number } {
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(type);
  return { base: m?.[1] ?? 'uint8', array: m?.[2] ? Number(m[2]) : 0 };
}

function writeScalar(view: DataView, offset: number, base: string, value: number): void {
  switch (base) {
    case 'uint8': case 'char': view.setUint8(offset, value & 0xff); break;
    case 'int8': view.setInt8(offset, value); break;
    case 'uint16': view.setUint16(offset, value & 0xffff, true); break;
    case 'int16': view.setInt16(offset, value, true); break;
    case 'uint32': view.setUint32(offset, value >>> 0, true); break;
    case 'int32': view.setInt32(offset, value | 0, true); break;
    case 'uint64': view.setBigUint64(offset, BigInt(Math.trunc(value)) & ((1n << 64n) - 1n), true); break;
    case 'int64': view.setBigInt64(offset, BigInt(Math.trunc(value)), true); break;
    case 'float': view.setFloat32(offset, value, true); break;
    case 'double': view.setFloat64(offset, value, true); break;
    default: view.setUint8(offset, value & 0xff);
  }
}

function readScalar(view: DataView, offset: number, base: string): number {
  switch (base) {
    case 'uint8': case 'char': return view.getUint8(offset);
    case 'int8': return view.getInt8(offset);
    case 'uint16': return view.getUint16(offset, true);
    case 'int16': return view.getInt16(offset, true);
    case 'uint32': return view.getUint32(offset, true);
    case 'int32': return view.getInt32(offset, true);
    // 64-bit values surface as JS numbers (exact up to 2^53; timestamps in
    // usec stay exact for ~285 years of epoch time).
    case 'uint64': return Number(view.getBigUint64(offset, true));
    case 'int64': return Number(view.getBigInt64(offset, true));
    case 'float': return view.getFloat32(offset, true);
    case 'double': return view.getFloat64(offset, true);
    default: return view.getUint8(offset);
  }
}

export function encodePayload(msgid: number, fields: MavFields, version: 1 | 2 = 2): Uint8Array {
  const def = MESSAGE_DEFS.get(msgid);
  if (!def) throw new Error(`unknown MAVLink message id ${msgid}`);
  const full = new Uint8Array(def.length);
  const view = new DataView(full.buffer);
  let offset = 0;
  for (const field of def.fields) {
    const { base, array } = parseType(field.type);
    const size = TYPE_SIZE[base] ?? 1;
    const value = fields[field.name];
    if (array > 0) {
      if (base === 'char') {
        const text = typeof value === 'string' ? value : '';
        for (let i = 0; i < array; i++) {
          full[offset + i] = i < text.length ? text.charCodeAt(i) & 0x7f : 0;
        }
      } else {
        const arr = Array.isArray(value) ? value : [];
        for (let i = 0; i < array; i++) {
          writeScalar(view, offset + i * size, base, Number(arr[i] ?? 0));
        }
      }
      offset += size * array;
    } else {
      writeScalar(view, offset, base, typeof value === 'number' ? value : 0);
      offset += size;
    }
  }
  if (version === 1) return full.slice(0, def.baseLength);
  // MAVLink v2: trailing zero bytes may be truncated (keep at least 1 byte).
  let end = full.length;
  while (end > 1 && full[end - 1] === 0) end--;
  return full.slice(0, end);
}

export function decodePayload(msgid: number, payload: Uint8Array): MavFields {
  const def = MESSAGE_DEFS.get(msgid);
  if (!def) return {};
  // Zero-pad truncated v2 payloads (and short v1 payloads) to full length.
  const full = new Uint8Array(def.length);
  full.set(payload.subarray(0, def.length));
  const view = new DataView(full.buffer);
  const fields: MavFields = {};
  let offset = 0;
  for (const field of def.fields) {
    const { base, array } = parseType(field.type);
    const size = TYPE_SIZE[base] ?? 1;
    if (array > 0) {
      if (base === 'char') {
        let text = '';
        for (let i = 0; i < array; i++) {
          const c = full[offset + i];
          if (c === 0) break;
          text += String.fromCharCode(c);
        }
        fields[field.name] = text;
      } else {
        const arr: number[] = [];
        for (let i = 0; i < array; i++) arr.push(readScalar(view, offset + i * size, base));
        fields[field.name] = arr;
      }
      offset += size * array;
    } else {
      fields[field.name] = readScalar(view, offset, base);
      offset += size;
    }
  }
  return fields;
}

export function encodeMessage(
  msgid: number, fields: MavFields, sysid: number, compid: number,
  seq: number, version: 1 | 2 = 2,
): Uint8Array {
  const def = MESSAGE_DEFS.get(msgid);
  if (!def) throw new Error(`unknown MAVLink message id ${msgid}`);
  const payload = encodePayload(msgid, fields, version);
  let header: number[];
  if (version === 1) {
    if (msgid > 255) throw new Error(`message ${msgid} does not fit MAVLink v1`);
    header = [0xfe, payload.length, seq & 0xff, sysid & 0xff, compid & 0xff, msgid & 0xff];
  } else {
    header = [0xfd, payload.length, 0, 0, seq & 0xff, sysid & 0xff, compid & 0xff,
      msgid & 0xff, (msgid >> 8) & 0xff, (msgid >> 16) & 0xff];
  }
  const frame = new Uint8Array(header.length + payload.length + 2);
  frame.set(header, 0);
  frame.set(payload, header.length);
  let crc = crc16(frame.subarray(1, header.length + payload.length));
  crc = crc16(new Uint8Array([def.crcExtra]), crc);
  frame[header.length + payload.length] = crc & 0xff;
  frame[header.length + payload.length + 1] = (crc >> 8) & 0xff;
  return frame;
}

export interface ParserStats {
  rxPackets: number;
  crcErrors: number;
  bytesRx: number;
  droppedBytes: number;
  unknownPackets: number;
  /** Packets lost, inferred from MAVLink sequence gaps (per sender). */
  droppedPackets: number;
  /** Number of times a sequence gap was observed. */
  seqGapEvents: number;
}

/** Packet-loss percentage from parser stats: dropped / (rx + dropped). */
export function packetLossPercent(stats: ParserStats): number {
  const total = stats.rxPackets + stats.droppedPackets;
  return total > 0 ? (stats.droppedPackets / total) * 100 : 0;
}

const freshStats = (): ParserStats => ({
  rxPackets: 0, crcErrors: 0, bytesRx: 0, droppedBytes: 0,
  unknownPackets: 0, droppedPackets: 0, seqGapEvents: 0,
});

export class MavlinkParser {
  stats: ParserStats = freshStats();
  private buffer = new Uint8Array(0);
  /** Last sequence number seen per sender, key `${sysid}:${compid}`. */
  private lastSeqBySender = new Map<string, number>();

  reset(): void {
    this.buffer = new Uint8Array(0);
    this.stats = freshStats();
    this.lastSeqBySender.clear();
  }

  private trackSeq(sysid: number, compid: number, seq: number): void {
    const key = `${sysid}:${compid}`;
    const last = this.lastSeqBySender.get(key);
    if (last === undefined) { // first packet from this sender
      this.lastSeqBySender.set(key, seq);
      return;
    }
    const gap = (seq - last - 1 + 256) % 256;
    if (gap > 128) {
      // Seq went backwards: out-of-order or duplicate packet on a lossy
      // wireless link (e.g. 10 -> 12 -> 11), not a ~254-packet loss burst.
      // Keep `last` at the highest seq seen so the next in-order packet
      // is not miscounted either.
      return;
    }
    if (gap > 0) {
      this.stats.droppedPackets += gap;
      this.stats.seqGapEvents++;
    }
    this.lastSeqBySender.set(key, seq);
  }

  push(data: Uint8Array): MavMessage[] {
    this.stats.bytesRx += data.length;
    const merged = new Uint8Array(this.buffer.length + data.length);
    merged.set(this.buffer, 0);
    merged.set(data, this.buffer.length);
    this.buffer = merged;
    const out: MavMessage[] = [];

    for (;;) {
      // Resynchronise on a magic byte.
      let start = -1;
      for (let i = 0; i < this.buffer.length; i++) {
        if (this.buffer[i] === 0xfe || this.buffer[i] === 0xfd) { start = i; break; }
      }
      if (start < 0) {
        this.stats.droppedBytes += this.buffer.length;
        this.buffer = new Uint8Array(0);
        break;
      }
      if (start > 0) {
        this.stats.droppedBytes += start;
        this.buffer = this.buffer.slice(start);
      }
      const buf = this.buffer;
      const version = buf[0] === 0xfe ? 1 : 2;
      const headerLen = version === 1 ? 6 : 10;
      if (buf.length < headerLen) break; // wait for more
      const payloadLen = buf[1];
      const signed = version === 2 && (buf[2] & 0x01) !== 0;
      const frameLen = headerLen + payloadLen + 2 + (signed ? 13 : 0);
      if (buf.length < frameLen) break; // partial frame, wait for more

      const seq = buf[version === 1 ? 2 : 4];
      const sysid = buf[version === 1 ? 3 : 5];
      const compid = buf[version === 1 ? 4 : 6];
      const msgid = version === 1 ? buf[5] : buf[7] | (buf[8] << 8) | (buf[9] << 16);
      const def = MESSAGE_DEFS.get(msgid);
      if (!def) {
        // Cannot verify CRC for unknown ids: skip one byte and resync so a
        // real frame starting inside this candidate is not lost.
        this.stats.unknownPackets++;
        this.stats.droppedBytes += 1;
        this.buffer = buf.slice(1);
        continue;
      }
      let crc = crc16(buf.subarray(1, headerLen + payloadLen));
      crc = crc16(new Uint8Array([def.crcExtra]), crc);
      const wireCrc = buf[headerLen + payloadLen] | (buf[headerLen + payloadLen + 1] << 8);
      if (crc !== wireCrc) {
        this.stats.crcErrors++;
        this.stats.droppedBytes += 1;
        this.buffer = buf.slice(1); // resync from next byte
        continue;
      }
      const raw = buf.slice(0, frameLen);
      out.push({
        msgid, sysid, compid, seq,
        fields: decodePayload(msgid, buf.subarray(headerLen, headerLen + payloadLen)),
        raw, timestamp: Date.now(), version,
      });
      this.stats.rxPackets++;
      this.trackSeq(sysid, compid, seq);
      this.buffer = buf.slice(frameLen);
    }
    return out;
  }
}
