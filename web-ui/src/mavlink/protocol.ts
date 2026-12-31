/**
 * MavlinkClient: Transport + parser + request/response state machines
 * (command ACK, mission upload/download/clear, parameter list/get/set).
 * This is the API the UI layer drives; one client per link, vehicles are
 * addressed by sysid (multi-vehicle on one link works).
 */
import { MavlinkParser, encodeMessage, messageName } from './codec.ts';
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

interface Waiter {
  predicate: (msg: MavMessage) => boolean;
  resolve: (msg: MavMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate: (m) => m.msgid === msgid && predicate(m),
        resolve, reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== waiter);
          reject(new Error(`timeout waiting for ${messageName(msgid)} (${msgid})`));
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
      const mt = msg.fields.mission_type;
      if (typeof mt === 'number' && mt !== missionType && msg.msgid !== MESSAGE_IDS.MISSION_ACK) return;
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
        (m) => m.sysid === targetSys, timeoutMs).catch(() => null);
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
        const p = Promise.race([
          this.waitForMessage(MESSAGE_IDS.MISSION_ITEM_INT,
            (m) => m.sysid === targetSys && m.fields.seq === seq, timeoutMs),
          this.waitForMessage(MESSAGE_IDS.MISSION_ITEM,
            (m) => m.sysid === targetSys && m.fields.seq === seq, timeoutMs),
        ]).catch(() => null);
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
        (m) => m.sysid === targetSys, timeoutMs).catch(() => null);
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
        if (total > 0 && byIndex.size >= total) { off(); resolve(); }
      });
      setTimeout(() => { off(); resolve(); }, timeoutMs);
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
}
