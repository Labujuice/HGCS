/**
 * MavlinkClient: Transport + parser + request/response state machines
 * (command ACK, mission upload/download/clear, parameter list/get/set).
 * This is the API the UI layer drives; one client per link, vehicles are
 * addressed by sysid (multi-vehicle on one link works).
 */
import {
  MavlinkParser, encodeMessage, messageName, packetLossPercent,
  type ParserStats,
} from './codec.ts';
import { MESSAGE_IDS } from './messages.ts';
import type { MavFields, MavMessage, Transport } from './types.ts';

export interface ClientOptions {
  sysid?: number;          // GCS system id (default 255)
  compid?: number;         // GCS component id (default 190 = mission planner)
  version?: 1 | 2;
  heartbeatIntervalMs?: number; // 0 = manual sendHeartbeat only
}

export interface MissionItemInput {
  seq?: number;
  command: number;
  frame?: number;          // default GLOBAL_RELATIVE_ALT (3)
  current?: number;
  autocontinue?: number;   // default 1
  param1?: number; param2?: number; param3?: number; param4?: number;
  /** MISSION_ITEM_INT x/y: latitude/longitude * 1e7 (or local x/y metres*1e4 for local frames). */
  x?: number; y?: number; z?: number;
  /** Convenience: degrees; converted to x/y * 1e7 when x/y are omitted. */
  lat?: number; lon?: number; alt?: number;
  missionType?: number;
}

export interface ParamValue {
  name: string; value: number; type: number; index: number; count: number;
}

// ---- MAVLink FTP (FILE_TRANSFER_PROTOCOL, msgid 110) -----------------------
// Payload: 12-byte header (seq u16, session u8, opcode u8, size u8,
// req_opcode u8, burst_complete u8, padding u8, offset u32 LE) + up to
// 239 data bytes. Replies use opcode Ack (128) / Nak (129); a Nak is an
// ERROR (data[0] = FTP error code, data[1] = errno for FailErrno), never
// a successful result. Directory listings are NUL-separated entries:
// "F<name>\t<size>", "D<name>", "S<name>" (skip).

export const FTP_OPCODE = {
  TERMINATE_SESSION: 1, RESET_SESSIONS: 2, LIST_DIRECTORY: 3,
  OPEN_FILE_RO: 4, READ_FILE: 5, CREATE_FILE: 6, WRITE_FILE: 7,
  REMOVE_FILE: 8, CREATE_DIRECTORY: 9, REMOVE_DIRECTORY: 10,
  OPEN_FILE_WO: 11, TRUNCATE_FILE: 12, RENAME: 13, CALC_FILE_CRC32: 14,
  BURST_READ_FILE: 15, ACK: 128, NAK: 129,
} as const;

export const FTP_ERROR = {
  NONE: 0, FAIL: 1, FAIL_ERRNO: 2, INVALID_DATA_SIZE: 3,
  INVALID_SESSION: 4, NO_SESSIONS_AVAILABLE: 5, EOF: 6,
  UNKNOWN_COMMAND: 7, FILE_EXISTS: 8, FILE_PROTECTED: 9, FILE_NOT_FOUND: 10,
} as const;

export interface FtpPacket {
  seq: number;
  session: number;
  opcode: number;
  size: number;
  reqOpcode: number;
  burstComplete: boolean;
  offset: number;
  data: Uint8Array;
}

export class MavFtpError extends Error {
  /** FTP error code (data[0] of the Nak). */
  code: number;
  /** Errno when code is FAIL_ERRNO (data[1]), else undefined. */
  errno?: number;
  reqOpcode: number;
  constructor(code: number, reqOpcode: number, errno?: number) {
    super(`MAVLink FTP Nak for opcode ${reqOpcode}: error ${code}`
      + (errno !== undefined ? ` (errno ${errno})` : ''));
    this.name = 'MavFtpError';
    this.code = code;
    this.reqOpcode = reqOpcode;
    this.errno = errno;
  }
  get isEof(): boolean {
    return this.code === FTP_ERROR.EOF;
  }
}

export function encodeFtpPayload(options: {
  opcode: number;
  session?: number;
  seq?: number;
  offset?: number;
  data?: Uint8Array | number[];
  /** Override header size byte (e.g. ReadFile requests carry no data). */
  size?: number;
}): number[] {
  const data = options.data ?? [];
  if (data.length > 239) throw new Error(`FTP payload data ${data.length} > 239 bytes`);
  const payload = new Array<number>(251).fill(0);
  const seq = options.seq ?? 0;
  payload[0] = seq & 0xff;
  payload[1] = (seq >> 8) & 0xff;
  payload[2] = options.session ?? 0;
  payload[3] = options.opcode;
  payload[4] = options.size ?? data.length;
  const offset = options.offset ?? 0;
  payload[8] = offset & 0xff;
  payload[9] = (offset >> 8) & 0xff;
  payload[10] = (offset >> 16) & 0xff;
  payload[11] = (offset >> 24) & 0xff;
  for (let i = 0; i < data.length; i++) payload[12 + i] = data[i] & 0xff;
  return payload;
}

export function decodeFtpPayload(payload: readonly number[] | Uint8Array): FtpPacket {
  const size = Math.min(payload[4] ?? 0, 239);
  return {
    seq: (payload[0] ?? 0) | ((payload[1] ?? 0) << 8),
    session: payload[2] ?? 0,
    opcode: payload[3] ?? 0,
    size,
    reqOpcode: payload[5] ?? 0,
    burstComplete: (payload[6] ?? 0) !== 0,
    offset: ((payload[8] ?? 0) | ((payload[9] ?? 0) << 8)
      | ((payload[10] ?? 0) << 16) | ((payload[11] ?? 0) << 24)) >>> 0,
    data: Uint8Array.from({ length: size }, (_, i) => payload[12 + i] ?? 0),
  };
}

export interface FtpEntry {
  type: 'file' | 'directory' | 'skip';
  name: string;
  /** File size in bytes (files only, when the server reported it). */
  size?: number;
}

/** Parse a ListDirectory Ack payload (NUL-separated F/D/S entries). */
export function parseFtpDirectoryListing(data: Uint8Array | string): FtpEntry[] {
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
  const entries: FtpEntry[] = [];
  for (const raw of text.split('\0')) {
    if (!raw) continue;
    const kind = raw[0];
    const rest = raw.slice(1);
    if (kind === 'F') {
      const tab = rest.lastIndexOf('\t');
      if (tab >= 0) {
        entries.push({ type: 'file', name: rest.slice(0, tab), size: Number(rest.slice(tab + 1)) });
      } else {
        entries.push({ type: 'file', name: rest });
      }
    } else if (kind === 'D') {
      entries.push({ type: 'directory', name: rest });
    } else {
      // 'S' skip entries and anything unrecognised: keep, marked skip.
      entries.push({ type: 'skip', name: rest });
    }
  }
  return entries;
}

/**
 * Assemble file content from offset-tagged FTP chunks (any arrival order).
 * Throws when bytes in [0, totalSize) are missing; data past totalSize is
 * truncated. Overlapping chunks overwrite (retransmits carry same bytes).
 */
export function assembleFtpChunks(
  chunks: { offset: number; data: Uint8Array }[],
  totalSize?: number,
): Uint8Array {
  const total = totalSize
    ?? chunks.reduce((max, c) => Math.max(max, c.offset + c.data.length), 0);
  const out = new Uint8Array(total);
  const covered = new Uint8Array(total);
  for (const chunk of chunks) {
    const n = Math.min(chunk.data.length, total - chunk.offset);
    if (n <= 0) continue;
    out.set(chunk.data.subarray(0, n), chunk.offset);
    covered.fill(1, chunk.offset, chunk.offset + n);
  }
  const gap = covered.indexOf(0);
  if (gap >= 0) throw new Error(`FTP download incomplete: missing bytes at offset ${gap}`);
  return out;
}

interface Waiter {
  predicate: (msg: MavMessage) => boolean;
  resolve: (msg: MavMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * True when a mission-protocol message belongs to `missionType`
 * (0 mission / 1 fence / 2 rally). Messages without the field are accepted
 * for type 0 only implicitly via decode zero-padding; a fence/rally
 * transfer must not be satisfied by a plain-mission COUNT/ITEM/ACK.
 */
function matchesMissionType(msg: MavMessage, missionType: number): boolean {
  const mt = msg.fields.mission_type;
  return typeof mt !== 'number' || mt === missionType;
}

export class MavlinkClient {
  transport: Transport;
  parser = new MavlinkParser();
  sysid: number;
  compid: number;
  version: 1 | 2;
  private seq = 0;
  private listeners: ((msg: MavMessage) => void)[] = [];
  private waiters: Waiter[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs: number;
  private ftpSeq = 0;

  constructor(transport: Transport, options: ClientOptions = {}) {
    this.transport = transport;
    this.sysid = options.sysid ?? 255;
    this.compid = options.compid ?? 190;
    this.version = options.version ?? 2;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 0;
    transport.onData((data) => {
      for (const msg of this.parser.push(data)) this.dispatch(msg);
    });
  }

  async open(): Promise<void> {
    await this.transport.open();
    if (this.heartbeatIntervalMs > 0) {
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatIntervalMs);
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('client closed'));
    }
    await this.transport.close();
  }

  /** Link statistics incl. sequence-gap packet loss (for UI display). */
  get stats(): ParserStats {
    return this.parser.stats;
  }

  /** Packet-loss percentage from sequence gaps (0 when nothing received). */
  get packetLossPercent(): number {
    return packetLossPercent(this.parser.stats);
  }

  onMessage(cb: (msg: MavMessage) => void): () => void {
    this.listeners.push(cb);
    return () => { this.listeners = this.listeners.filter((l) => l !== cb); };
  }

  private dispatch(msg: MavMessage): void {
    for (const cb of [...this.listeners]) cb(msg);
    for (const w of [...this.waiters]) {
      if (w.predicate(msg)) {
        this.waiters = this.waiters.filter((x) => x !== w);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  }

  waitForMessage(
    msgid: number,
    predicate: (msg: MavMessage) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<MavMessage> {
    return this.waitFor(
      (m) => m.msgid === msgid && predicate(m),
      timeoutMs,
      `${messageName(msgid)} (${msgid})`,
    );
  }

  /** Wait for any message matching predicate (single waiter, no race leaks). */
  private waitFor(
    predicate: (msg: MavMessage) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<MavMessage> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve, reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== waiter);
          reject(new Error(`timeout waiting for ${label}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async sendMessage(msgid: number, fields: MavFields): Promise<void> {
    const frame = encodeMessage(msgid, fields, this.sysid, this.compid, this.seq, this.version);
    this.seq = (this.seq + 1) & 0xff;
    await this.transport.send(frame);
  }

  sendHeartbeat(): void {
    void this.sendMessage(MESSAGE_IDS.HEARTBEAT, {
      type: 6, autopilot: 8, base_mode: 0, custom_mode: 0, system_status: 4, mavlink_version: 3,
    }).catch(() => { /* link down; heartbeat timer will retry */ });
  }

  /**
   * Send COMMAND_LONG and resolve with the COMMAND_ACK fields.
   * Rejects on timeout. `result` 0 = MAV_RESULT_ACCEPTED.
   */
  async sendCommandLong(
    targetSys: number, command: number, params: number[] = [], confirmation = 0,
    options: { targetComponent?: number; timeoutMs?: number; retries?: number } = {},
  ): Promise<MavFields> {
    const timeoutMs = options.timeoutMs ?? 3000;
    const retries = options.retries ?? 0;
    const p = [...params, 0, 0, 0, 0, 0, 0, 0].slice(0, 7);
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ackPromise = this.waitForMessage(
        MESSAGE_IDS.COMMAND_ACK,
        (m) => m.sysid === targetSys && m.fields.command === command,
        timeoutMs,
      );
      await this.sendMessage(MESSAGE_IDS.COMMAND_LONG, {
        target_system: targetSys, target_component: options.targetComponent ?? 1,
        command, confirmation: confirmation + attempt,
        param1: p[0], param2: p[1], param3: p[2], param4: p[3],
        param5: p[4], param6: p[5], param7: p[6],
      });
      try {
        const ack = await ackPromise;
        return ack.fields;
      } catch (err) {
        lastErr = err as Error;
      }
    }
    throw lastErr ?? new Error(`COMMAND_LONG ${command} timed out`);
  }

  async sendCommandInt(
    targetSys: number, command: number, params: number[] = [],
    x = 0, y = 0, z = 0, frame = 3,
    options: { targetComponent?: number; timeoutMs?: number } = {},
  ): Promise<MavFields> {
    const p = [...params, 0, 0, 0, 0].slice(0, 4);
    const ackPromise = this.waitForMessage(
      MESSAGE_IDS.COMMAND_ACK,
      (m) => m.sysid === targetSys && m.fields.command === command,
      options.timeoutMs ?? 3000,
    );
    await this.sendMessage(MESSAGE_IDS.COMMAND_INT, {
      target_system: targetSys, target_component: options.targetComponent ?? 1,
      frame, command, current: 0, autocontinue: 0,
      param1: p[0], param2: p[1], param3: p[2], param4: p[3], x, y, z,
    });
    return (await ackPromise).fields;
  }

  sendSetMode(targetSys: number, baseMode: number, customMode: number): Promise<void> {
    return this.sendMessage(MESSAGE_IDS.SET_MODE, {
      target_system: targetSys, base_mode: baseMode, custom_mode: customMode,
    });
  }

  requestDataStream(targetSys: number, streamId: number, rateHz: number, start = true): Promise<void> {
    return this.sendMessage(MESSAGE_IDS.REQUEST_DATA_STREAM, {
      target_system: targetSys, target_component: 1,
      req_stream_id: streamId, req_message_rate: rateHz, start_stop: start ? 1 : 0,
    });
  }

  // ---- Mission protocol ----------------------------------------------------

  private itemFields(item: MissionItemInput, seq: number, targetSys: number, missionType: number): MavFields {
    return {
      target_system: targetSys, target_component: 1, seq,
      frame: item.frame ?? 3, command: item.command,
      current: item.current ?? (seq === 0 ? 1 : 0),
      autocontinue: item.autocontinue ?? 1,
      param1: item.param1 ?? 0, param2: item.param2 ?? 0,
      param3: item.param3 ?? 0, param4: item.param4 ?? 0,
      x: item.x ?? Math.round((item.lat ?? 0) * 1e7),
      y: item.y ?? Math.round((item.lon ?? 0) * 1e7),
      z: item.z ?? item.alt ?? 0,
      mission_type: missionType,
    };
  }

  /**
   * ACK-driven upload: MISSION_COUNT -> vehicle requests each item
   * (MISSION_REQUEST_INT or legacy MISSION_REQUEST) -> MISSION_ACK.
   * On timeout the count (before first request) or the last item is resent.
   */
  async missionUpload(
    targetSys: number, items: MissionItemInput[], missionType = 0,
    options: { timeoutMs?: number; retries?: number; onProgress?: (sent: number, total: number) => void } = {},
  ): Promise<MavFields> {
    const timeoutMs = options.timeoutMs ?? 1500;
    const maxRetries = options.retries ?? 5;
    let lastSentSeq = -1;
    let retries = 0;

    const sendCount = (): Promise<void> => this.sendMessage(MESSAGE_IDS.MISSION_COUNT, {
      target_system: targetSys, target_component: 1, count: items.length, mission_type: missionType,
    });

    // Incoming requests/acks are queued so none are missed between awaits.
    const queue: MavMessage[] = [];
    let notify: (() => void) | null = null;
    const off = this.onMessage((msg) => {
      if (msg.sysid !== targetSys) return;
      if (![MESSAGE_IDS.MISSION_REQUEST_INT, MESSAGE_IDS.MISSION_REQUEST, MESSAGE_IDS.MISSION_ACK].includes(msg.msgid)) return;
      if (!matchesMissionType(msg, missionType)) return;
      queue.push(msg);
      notify?.();
    });
    try {
      await sendCount();
      for (;;) {
        if (queue.length === 0) {
          const got = await Promise.race([
            new Promise<boolean>((r) => { notify = () => r(true); }),
            sleep(timeoutMs).then(() => false),
          ]);
          notify = null;
          if (!got) {
            if (++retries > maxRetries) throw new Error(`mission upload timed out (type ${missionType})`);
            if (lastSentSeq < 0) await sendCount();
            else await this.sendMessage(MESSAGE_IDS.MISSION_ITEM_INT,
              this.itemFields(items[lastSentSeq], lastSentSeq, targetSys, missionType));
            continue;
          }
        }
        const msg = queue.shift() as MavMessage;
        retries = 0;
        if (msg.msgid === MESSAGE_IDS.MISSION_ACK) {
          const type = Number(msg.fields.type ?? 0);
          if (type !== 0) throw new Error(`mission upload rejected: MISSION_ACK type ${type}`);
          return msg.fields;
        }
        const seq = Number(msg.fields.seq ?? 0);
        if (seq < 0 || seq >= items.length) continue;
        lastSentSeq = seq;
        await this.sendMessage(MESSAGE_IDS.MISSION_ITEM_INT,
          this.itemFields(items[seq], seq, targetSys, missionType));
        options.onProgress?.(seq + 1, items.length);
      }
    } finally {
      off();
    }
  }

  async missionDownload(
    targetSys: number, missionType = 0,
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<MissionItemInput[]> {
    const timeoutMs = options.timeoutMs ?? 2000;
    const retries = options.retries ?? 3;
    let countMsg: MavMessage | null = null;
    for (let attempt = 0; attempt <= retries && !countMsg; attempt++) {
      const p = this.waitForMessage(MESSAGE_IDS.MISSION_COUNT,
        (m) => m.sysid === targetSys && matchesMissionType(m, missionType),
        timeoutMs).catch(() => null);
      await this.sendMessage(MESSAGE_IDS.MISSION_REQUEST_LIST, {
        target_system: targetSys, target_component: 1, mission_type: missionType,
      });
      countMsg = await p;
    }
    if (!countMsg) throw new Error(`mission download: no MISSION_COUNT (type ${missionType})`);
    const count = Number(countMsg.fields.count ?? 0);
    const items: MissionItemInput[] = [];
    for (let seq = 0; seq < count; seq++) {
      let item: MavMessage | null = null;
      for (let attempt = 0; attempt <= retries && !item; attempt++) {
        const p = this.waitFor(
          (m) => (m.msgid === MESSAGE_IDS.MISSION_ITEM_INT
            || m.msgid === MESSAGE_IDS.MISSION_ITEM)
            && m.sysid === targetSys && m.fields.seq === seq
            && matchesMissionType(m, missionType),
          timeoutMs,
          `MISSION_ITEM seq ${seq} (type ${missionType})`,
        ).catch(() => null);
        await this.sendMessage(MESSAGE_IDS.MISSION_REQUEST_INT, {
          target_system: targetSys, target_component: 1, seq, mission_type: missionType,
        });
        item = await p;
      }
      if (!item) throw new Error(`mission download: item ${seq} timed out`);
      const f = item.fields;
      const isInt = item.msgid === MESSAGE_IDS.MISSION_ITEM_INT;
      items.push({
        seq, command: Number(f.command), frame: Number(f.frame),
        current: Number(f.current), autocontinue: Number(f.autocontinue),
        param1: Number(f.param1), param2: Number(f.param2),
        param3: Number(f.param3), param4: Number(f.param4),
        x: isInt ? Number(f.x) : Math.round(Number(f.x) * 1e7),
        y: isInt ? Number(f.y) : Math.round(Number(f.y) * 1e7),
        z: Number(f.z), missionType,
      });
    }
    await this.sendMessage(MESSAGE_IDS.MISSION_ACK, {
      target_system: targetSys, target_component: 1, type: 0, mission_type: missionType,
    });
    return items;
  }

  async missionClear(
    targetSys: number, missionType = 0,
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<MavFields> {
    const timeoutMs = options.timeoutMs ?? 2000;
    for (let attempt = 0; attempt <= (options.retries ?? 3); attempt++) {
      const p = this.waitForMessage(MESSAGE_IDS.MISSION_ACK,
        (m) => m.sysid === targetSys && matchesMissionType(m, missionType),
        timeoutMs).catch(() => null);
      await this.sendMessage(MESSAGE_IDS.MISSION_CLEAR_ALL, {
        target_system: targetSys, target_component: 1, mission_type: missionType,
      });
      const ack = await p;
      if (ack) {
        if (Number(ack.fields.type ?? 0) !== 0) {
          throw new Error(`mission clear rejected: MISSION_ACK type ${ack.fields.type}`);
        }
        return ack.fields;
      }
    }
    throw new Error('mission clear timed out');
  }

  missionSetCurrent(targetSys: number, seq: number): Promise<void> {
    return this.sendMessage(MESSAGE_IDS.MISSION_SET_CURRENT, {
      target_system: targetSys, target_component: 1, seq,
    });
  }

  // ---- Parameters ----------------------------------------------------------

  /**
   * Request the full parameter list. Resolves with everything received when
   * the list is complete; on timeout resolves with the partial list if any
   * arrived (UI can show it), rejects if nothing arrived at all.
   */
  async paramRequestList(
    targetSys: number,
    options: { timeoutMs?: number; onParam?: (p: ParamValue) => void } = {},
  ): Promise<ParamValue[]> {
    const timeoutMs = options.timeoutMs ?? 8000;
    const byIndex = new Map<number, ParamValue>();
    let total = -1;
    const done = new Promise<void>((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer); // do not leak the timer on early completion
        off();
        resolve();
      };
      const off = this.onMessage((msg) => {
        if (msg.msgid !== MESSAGE_IDS.PARAM_VALUE || msg.sysid !== targetSys) return;
        const p: ParamValue = {
          name: String(msg.fields.param_id ?? ''),
          value: Number(msg.fields.param_value),
          type: Number(msg.fields.param_type),
          index: Number(msg.fields.param_index),
          count: Number(msg.fields.param_count),
        };
        total = p.count;
        if (!byIndex.has(p.index)) options.onParam?.(p);
        byIndex.set(p.index, p);
        if (total > 0 && byIndex.size >= total) finish();
      });
      const timer = setTimeout(finish, timeoutMs);
    });
    await this.sendMessage(MESSAGE_IDS.PARAM_REQUEST_LIST, {
      target_system: targetSys, target_component: 1,
    });
    await done;
    if (byIndex.size === 0) throw new Error('param list: no PARAM_VALUE received');
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
  }

  async paramRequestRead(
    targetSys: number, nameOrIndex: string | number,
    options: { timeoutMs?: number } = {},
  ): Promise<ParamValue> {
    const byName = typeof nameOrIndex === 'string';
    const p = this.waitForMessage(MESSAGE_IDS.PARAM_VALUE,
      (m) => m.sysid === targetSys
        && (byName ? m.fields.param_id === nameOrIndex : m.fields.param_index === nameOrIndex),
      options.timeoutMs ?? 3000);
    await this.sendMessage(MESSAGE_IDS.PARAM_REQUEST_READ, {
      target_system: targetSys, target_component: 1,
      param_id: byName ? (nameOrIndex as string) : '',
      param_index: byName ? -1 : (nameOrIndex as number),
    });
    const msg = await p;
    return {
      name: String(msg.fields.param_id), value: Number(msg.fields.param_value),
      type: Number(msg.fields.param_type), index: Number(msg.fields.param_index),
      count: Number(msg.fields.param_count),
    };
  }

  /** Set a parameter and wait for the vehicle to echo it back. */
  async paramSet(
    targetSys: number, name: string, value: number, type = 9,
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<ParamValue> {
    const timeoutMs = options.timeoutMs ?? 2000;
    for (let attempt = 0; attempt <= (options.retries ?? 2); attempt++) {
      const p = this.waitForMessage(MESSAGE_IDS.PARAM_VALUE,
        (m) => m.sysid === targetSys && m.fields.param_id === name, timeoutMs).catch(() => null);
      await this.sendMessage(MESSAGE_IDS.PARAM_SET, {
        target_system: targetSys, target_component: 1,
        param_id: name, param_value: value, param_type: type,
      });
      const msg = await p;
      if (msg) {
        return {
          name, value: Number(msg.fields.param_value), type: Number(msg.fields.param_type),
          index: Number(msg.fields.param_index), count: Number(msg.fields.param_count),
        };
      }
    }
    throw new Error(`param set ${name} timed out (no echo)`);
  }

  // ---- MAVLink FTP ---------------------------------------------------------
  // Requests are sequential: one outstanding FTP request per client, matched
  // by sysid + req_opcode (the session in an OpenFileRO Ack is allocated by
  // the server, so it cannot be matched against the request).

  /**
   * Send one FTP request and resolve with the Ack packet.
   * Rejects with MavFtpError on Nak, Error on timeout.
   */
  async ftpRequest(
    targetSys: number, opcode: number,
    options: {
      session?: number; offset?: number; data?: Uint8Array | number[];
      size?: number; targetComponent?: number; timeoutMs?: number;
    } = {},
  ): Promise<FtpPacket> {
    const reply = this.waitFor(
      (m) => {
        if (m.msgid !== MESSAGE_IDS.FILE_TRANSFER_PROTOCOL || m.sysid !== targetSys) {
          return false;
        }
        const pkt = decodeFtpPayload(m.fields.payload as number[]);
        return (pkt.opcode === FTP_OPCODE.ACK || pkt.opcode === FTP_OPCODE.NAK)
          && pkt.reqOpcode === opcode;
      },
      options.timeoutMs ?? 3000,
      `FTP Ack/Nak for opcode ${opcode}`,
    );
    this.ftpSeq = (this.ftpSeq + 1) & 0xffff;
    await this.sendMessage(MESSAGE_IDS.FILE_TRANSFER_PROTOCOL, {
      target_network: 0,
      target_system: targetSys,
      target_component: options.targetComponent ?? 1,
      payload: encodeFtpPayload({
        opcode,
        session: options.session ?? 0,
        seq: this.ftpSeq,
        offset: options.offset ?? 0,
        data: options.data,
        size: options.size,
      }),
    });
    const pkt = decodeFtpPayload((await reply).fields.payload as number[]);
    if (pkt.opcode === FTP_OPCODE.NAK) {
      throw new MavFtpError(pkt.data[0] ?? FTP_ERROR.FAIL, opcode, pkt.data[1]);
    }
    return pkt;
  }

  /**
   * List a directory, following the offset pagination (offset = entries
   * already received) until the server Naks EOF or returns an empty page.
   */
  async ftpListDirectory(
    targetSys: number, path: string,
    options: { targetComponent?: number; timeoutMs?: number } = {},
  ): Promise<FtpEntry[]> {
    const entries: FtpEntry[] = [];
    let lastPageSignature = '';
    for (let page = 0; page < 256; page++) {
      let pkt: FtpPacket;
      try {
        pkt = await this.ftpRequest(targetSys, FTP_OPCODE.LIST_DIRECTORY, {
          offset: entries.length,
          data: new TextEncoder().encode(path),
          targetComponent: options.targetComponent,
          timeoutMs: options.timeoutMs ?? 5000,
        });
      } catch (err) {
        if (err instanceof MavFtpError && err.isEof) break; // no more entries
        throw err;
      }
      const pageEntries = parseFtpDirectoryListing(pkt.data);
      if (pageEntries.length === 0) break;
      // Guard against servers/mocks that ignore offset and resend page 1.
      const signature = pageEntries.map((e) => `${e.type}:${e.name}`).join('\0');
      if (signature === lastPageSignature) break;
      lastPageSignature = signature;
      entries.push(...pageEntries);
    }
    return entries;
  }

  /**
   * Download a whole file: OpenFileRO (Ack carries the file size), then
   * ReadFile at increasing offsets, assembled by chunk offset. The session
   * is terminated afterwards (best effort). Rejects on Nak / gaps.
   */
  async ftpDownloadFile(
    targetSys: number, path: string,
    options: {
      targetComponent?: number; timeoutMs?: number;
      onProgress?: (received: number, total: number) => void;
    } = {},
  ): Promise<Uint8Array> {
    const open = await this.ftpRequest(targetSys, FTP_OPCODE.OPEN_FILE_RO, {
      session: 0,
      data: new TextEncoder().encode(path),
      targetComponent: options.targetComponent,
      timeoutMs: options.timeoutMs ?? 5000,
    });
    const fileSize = open.data.length >= 4
      ? (open.data[0] | (open.data[1] << 8) | (open.data[2] << 16)
        | (open.data[3] << 24)) >>> 0
      : 0;
    const session = open.session;
    const chunks: { offset: number; data: Uint8Array }[] = [];
    let offset = 0;
    try {
      while (offset < fileSize) {
        let pkt: FtpPacket;
        try {
          pkt = await this.ftpRequest(targetSys, FTP_OPCODE.READ_FILE, {
            session,
            offset,
            size: 0,
            targetComponent: options.targetComponent,
            timeoutMs: options.timeoutMs ?? 5000,
          });
        } catch (err) {
          if (err instanceof MavFtpError && err.isEof) break;
          throw err;
        }
        if (pkt.data.length === 0) break;
        chunks.push({ offset: pkt.offset, data: pkt.data });
        const next = pkt.offset + pkt.data.length;
        if (next <= offset) {
          throw new Error(`FTP ReadFile made no progress at offset ${offset}`);
        }
        offset = next;
        options.onProgress?.(Math.min(offset, fileSize), fileSize);
      }
    } finally {
      await this.ftpRequest(targetSys, FTP_OPCODE.TERMINATE_SESSION, {
        session,
        targetComponent: options.targetComponent,
        timeoutMs: 1000,
      }).catch(() => { /* best effort */ });
    }
    return assembleFtpChunks(chunks, fileSize);
  }
}
