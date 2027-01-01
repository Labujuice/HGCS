import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlightMap } from "./components/Map";
import type { Waypoint, MapVehicle } from "./components/Map";
import { PFD } from "./components/PFD";
import { FlyPanel } from "./components/panels/FlyPanel";
import { PlanPanel } from "./components/panels/PlanPanel";
import type { EditMode } from "./components/panels/PlanPanel";
import { SetupPanel } from "./components/panels/SetupPanel";
import { AnalyzePanel } from "./components/panels/AnalyzePanel";
import { SettingsPanel } from "./components/panels/SettingsPanel";
import { TILE_SOURCES } from "./components/format";
import { formatAltitude, formatSpeed, convertUnit, unitLabel, downloadBlob, t } from "./components/format";
import type { HGCSApi, VehicleView, LinkView, ParamView, InspectorEntry, LogEntryView, StatusTextView, View } from "./app/api";
import { MAV_CMD } from "./app/api";
import { MavlinkClient } from "./mavlink/protocol";
import { WebSerialTransport, createMemoryPair, isWebSerialSupported } from "./mavlink/transport";
import { MockVehicle } from "./mavlink/mockVehicle";
import { messageName, MavlinkParser } from "./mavlink/codec";
import { PX4_MODES, decodePx4CustomMode, encodePx4CustomMode, lookupApmMode, modeName } from "./mavlink/modes";
import { emptyPlan, fencePolygonCommand, fenceCircleCommand } from "./features/planio";
import type { PlanData, MissionItem } from "./features/planio";
import { loadSettings, saveSettings } from "./features/settings";
import type { AppSettings } from "./features/settings";
import { parseTlog, tlogPacket } from "./features/logs";
import type { TlogMessage } from "./features/logs";
import { fenceViolation } from "./features/geo";
import { generateLawnmowerPath } from "./utils/surveyGenerator";

// All-frontend HGCS: MAVLink stack + mock vehicle run in the browser.
// Real/virtual ttyACM via Web Serial; UDP/TCP/TTY sources reach the page
// through bridge/hgcs_bridge.py -> virtual ttyACM (browsers have no UDP/TCP).

interface LinkRuntime {
  id: string; name: string; kind: "mock" | "serial"; detail: string;
  client: any; transport: any; mocks: any[]; sysids: Set<number>;
  rx: number; rateWindow: number[]; heartbeatTimer?: any;
  intentionalClose: boolean; reconnecting: boolean; reconnectAttempts: number;
  reconnectTimer?: any; lastRxMs: number; lastHeartbeatMs: number;
}

const num = (v: any, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: any) => (typeof v === "string" ? v.replace(/\0.*$/, "") : Array.isArray(v) ? String.fromCharCode(...v.filter((c: number) => c > 0)) : "");
const errText = (e: any) => (e instanceof Error ? e.message : String(e));

// COMMAND_ACK MAV_RESULT names; anything but ACCEPTED/IN_PROGRESS is an error.
const ACK_RESULT: Record<number, string> = {
  0: "ACCEPTED", 1: "TEMPORARILY_REJECTED", 2: "DENIED", 3: "UNSUPPORTED",
  4: "FAILED", 5: "IN_PROGRESS", 6: "CANCELLED",
};

// MAVLink FTP opcodes (FILE_TRANSFER_PROTOCOL payload).
const FTP = { TERMINATE: 1, LIST: 3, OPEN_RO: 4, READ: 5, ACK: 128, NAK: 129 } as const;
const FTP_ERROR: Record<number, string> = {
  1: "Fail", 2: "FailErrno", 3: "InvalidDataSize", 4: "InvalidSession",
  5: "NoSessionsAvailable", 6: "EOF", 7: "UnknownCommand", 8: "FailFileExists",
  9: "FailFileProtected", 10: "FileNotFound",
};
interface FtpWaiter {
  sysid: number; reqOpcode: number;
  resolve: (r: { opcode: number; session: number; offset: number; data: Uint8Array }) => void;
  reject: (e: Error) => void; timer: any;
}

function defaultVehicle(sysid: number, linkName: string): VehicleView {
  return {
    sysid, autopilot: 12, vehicleType: 2, armed: false, mode: "—", customMode: 0,
    lat: 24.7746, lon: 121.0446, altRel: 0, altMsl: 0, heading: 0,
    roll: 0, pitch: 0, yaw: 0, groundspeed: 0, airspeed: 0, climb: 0,
    batteryVoltage: 0, batteryPercent: 0, batteryCurrent: 0, gpsFix: 0, gpsSats: 0,
    rcChannels: [], servoOutputs: [], vibration: { x: 0, y: 0, z: 0, clip: [] },
    adsb: [], lastHeartbeatMs: 0, linkName,
  };
}

interface ReplayState {
  name: string; total: number; idx: number; playing: boolean;
  speed: number; firstUs: number; lastUs: number; curUs: number;
}

export default function App() {
  const [view, setView] = useState<View>("fly");
  const [vehicles, setVehicles] = useState<Record<number, VehicleView>>({});
  const [replayVehicles, setReplayVehicles] = useState<Record<number, VehicleView>>({});
  const [replay, setReplay] = useState<ReplayState | null>(null);
  const [activeSysid, setActiveSysid] = useState<number | null>(null);
  const [selectedSysids, setSelectedSysids] = useState<number[]>([]);
  const [links, setLinks] = useState<LinkView[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings() as AppSettings);
  const [plan, setPlanState] = useState<PlanData>(() => {
    try { const t = localStorage.getItem("hgcs-plan-autosave"); if (t) return JSON.parse(t); } catch { /* ignore */ }
    return emptyPlan();
  });
  const [params, setParams] = useState<Record<number, ParamView[]>>({});
  const [inspector, setInspector] = useState<Record<number, Record<number, InspectorEntry>>>({});
  const [statustexts, setStatustexts] = useState<StatusTextView[]>([]);
  const [eventLog, setEventLog] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [nshOutput, setNshOutput] = useState("");
  const [followMeOn, setFollowMeOn] = useState(false);
  const [tlogRecording, setTlogRecordingState] = useState(false);
  const [plotSeries, setPlotSeries] = useState<Record<string, Array<{ t: number; v: number }>>>({ altRel: [], groundspeed: [], batteryVoltage: [], roll: [], pitch: [] });
  const [editMode, setEditMode] = useState<EditMode>("waypoint");
  const [surveyPoints, setSurveyPoints] = useState<Array<{ latitude: number; longitude: number }>>([]);
  const [selectedWp, setSelectedWp] = useState<number | null>(null);
  const [roiPoint, setRoiPoint] = useState<{ latitude: number; longitude: number } | null>(null);
  const [baud, setBaud] = useState(115200);
  const [mockCount, setMockCount] = useState(2);
  const [mockKind, setMockKind] = useState<"copter" | "fixedwing">("copter");
  const [mockAutopilot, setMockAutopilot] = useState<"px4" | "ardupilot">("px4");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const linksRef = useRef<Map<string, LinkRuntime>>(new Map());
  // vehiclesRef is the synchronous source of truth (updated in handleMessage
  // before any setState flush), so readers never lag one packet behind.
  const vehiclesRef = useRef<Record<number, VehicleView>>({});
  const replayVehiclesRef = useRef<Record<number, VehicleView>>({});
  const inspectorRef = useRef<Record<number, Record<number, InspectorEntry>>>({});
  const statustextRef = useRef<StatusTextView[]>([]);
  const plotRef = useRef(plotSeries);
  const activeRef = useRef(activeSysid); activeRef.current = activeSysid;
  const planRef = useRef(plan); planRef.current = plan;
  const ownerRef = useRef<Map<number, string>>(new Map()); // sysid -> link id (first link wins)
  const dupWarnedRef = useRef<Set<string>>(new Set());
  const fenceAlertRef = useRef<Map<number, number>>(new Map());
  const lastPlotMsRef = useRef(0);
  const flushTimerRef = useRef<any>(null);
  const slowFlushTimerRef = useRef<any>(null);
  const tlogRef = useRef<{ on: boolean; chunks: Uint8Array[] }>({ on: false, chunks: [] });
  const logDownloadRef = useRef<{ sysid: number; resolve?: (b: Uint8Array) => void; data: Map<number, Uint8Array>; size: number; id: number } | null>(null);
  const logListRef = useRef<{ sysid: number; resolve?: (l: LogEntryView[]) => void; entries: LogEntryView[] } | null>(null);
  const ftpWaiterRef = useRef<FtpWaiter | null>(null);
  const ftpSeqRef = useRef(0);
  const nshSysidRef = useRef<number | null>(null);
  const followWatchRef = useRef<number | null>(null);
  const linkSeq = useRef(0);
  const replayRef = useRef<{
    bytes: Uint8Array; msgs: TlogMessage[]; parser: MavlinkParser;
    idx: number; playing: boolean; speed: number; timer?: any; playheadUs: number;
  } | null>(null);

  const log = useCallback((msg: string) => {
    setEventLog((prev) => [...prev.slice(-400), `${new Date().toISOString()} ${msg}`]);
  }, []);
  const say = useCallback((msg: string) => { setNotice(msg); log(msg); }, [log]);

  const setPlan = useCallback((p: PlanData) => {
    setPlanState(p);
    try { localStorage.setItem("hgcs-plan-autosave", JSON.stringify(p)); } catch { /* ignore */ }
  }, []);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => { const next = { ...prev, ...patch }; saveSettings(next as any); return next; });
  }, []);

  // F8 theme: data-theme on <html> + CSS variables (index.css light/dark).
  useEffect(() => {
    const pref = (settings as any).theme ?? "dark";
    const resolved = pref === "auto"
      ? (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark")
      : pref;
    document.documentElement.dataset.theme = resolved;
  }, [settings]);

  // 1 Hz clock so render never calls Date.now() (purity) yet LINK LOST updates.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Batched state flush: vehicles <=10 Hz, inspector/plot/statustext <=4 Hz,
  // regardless of the 50-200 Hz packet rate.
  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current) return;
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      setVehicles({ ...vehiclesRef.current });
      setReplayVehicles({ ...replayVehiclesRef.current });
    }, 100);
  }, []);
  const scheduleSlowFlush = useCallback(() => {
    if (slowFlushTimerRef.current) return;
    slowFlushTimerRef.current = setTimeout(() => {
      slowFlushTimerRef.current = null;
      setInspector({ ...inspectorRef.current });
      setStatustexts([...statustextRef.current]);
      setPlotSeries({ ...plotRef.current });
    }, 250);
  }, []);

  const refreshLinks = useCallback(() => {
    setLinks(Array.from(linksRef.current.values()).map((l) => {
      const stats = l.client.parser?.stats ?? {};
      const rx = stats.rxPackets ?? l.rx;
      const dropped = stats.droppedPackets ?? 0;
      return {
        id: l.id, name: l.name, kind: l.kind, detail: l.detail, connected: true,
        rxPackets: rx, crcErrors: stats.crcErrors ?? 0,
        droppedPackets: dropped, seqGapEvents: stats.seqGapEvents ?? 0,
        droppedBytes: stats.droppedBytes ?? 0,
        packetLossPercent: rx + dropped > 0 ? (dropped / (rx + dropped)) * 100 : 0,
        msgRate: l.rateWindow.filter((ts) => Date.now() - ts < 1000).length,
        sysids: Array.from(l.sysids),
      } as LinkView;
    }));
  }, []);

  // ── Incoming MAVLink ──────────────────────────────────────────────
  const handleMessage = useCallback((link: LinkRuntime, msg: any, isReplay = false) => {
    const now = Date.now();
    const sysid = msg.sysid;
    const compid = msg.compid ?? 1;
    if (!isReplay) {
      link.rx++; link.lastRxMs = now; link.rateWindow.push(now);
      if (link.rateWindow.length > 2000) link.rateWindow = link.rateWindow.slice(-1000);
      if (msg.msgid === 0) { link.lastHeartbeatMs = now; link.reconnectAttempts = 0; }
    }
    const f = msg.fields ?? {};
    const isAutopilot = compid === 0 || compid === 1;

    if (!isReplay) {
      // Discovery only from an autopilot HEARTBEAT (camera/gimbal/GCS
      // heartbeats must not create or overwrite a vehicle).
      if (msg.msgid === 0 && isAutopilot && sysid > 0 && sysid !== 255) {
        const owner = ownerRef.current.get(sysid);
        if (owner && owner !== link.id) {
          const key = `${link.id}:${sysid}`;
          if (!dupWarnedRef.current.has(key)) {
            dupWarnedRef.current.add(key);
            say(`⚠ Vehicle #${sysid} also seen on ${link.name}; keeping first link, ignoring duplicate sysid on this link`);
          }
        } else if (!link.sysids.has(sysid)) {
          ownerRef.current.set(sysid, link.id);
          link.sysids.add(sysid);
          log(`Vehicle #${sysid} discovered on ${link.name}`);
          try { link.client.requestDataStream?.(sysid, 0, 4); } catch { /* optional */ }
          if (activeRef.current == null) setActiveSysid(sysid);
          setSelectedSysids((prev) => (prev.includes(sysid) ? prev : [...prev, sysid]));
          refreshLinks();
        }
      }
      if (tlogRef.current.on && msg.raw) {
        const ts = new Uint8Array(8);
        const us = BigInt(now) * 1000n;
        for (let i = 0; i < 8; i++) ts[7 - i] = Number((us >> BigInt(i * 8)) & 0xffn);
        tlogRef.current.chunks.push(ts, msg.raw);
      }
      // Inspector (batched flush, not per packet)
      const perVeh = { ...(inspectorRef.current[sysid] ?? {}) };
      const old: any = perVeh[msg.msgid];
      const stamps = [...(old?.stamps ?? []), now].filter((ts: number) => now - ts < 3000).slice(-600);
      perVeh[msg.msgid] = {
        msgid: msg.msgid, name: messageName(msg.msgid) || `MSG_${msg.msgid}`,
        count: (old?.count ?? 0) + 1, rateHz: stamps.length / 3,
        fields: f, lastMs: now, ...({ stamps } as any),
      };
      inspectorRef.current = { ...inspectorRef.current, [sysid]: perVeh };
      scheduleSlowFlush();

      if (msg.msgid === 253) { // STATUSTEXT
        statustextRef.current = [...statustextRef.current.slice(-200),
          { ms: now, severity: num(f.severity), text: str(f.text), sysid }];
        scheduleSlowFlush();
      }
      if (msg.msgid === 126 && sysid === nshSysidRef.current) { // SERIAL_CONTROL (NSH)
        const data: number[] = Array.isArray(f.data) ? f.data : [];
        const text = String.fromCharCode(...data.slice(0, num(f.count, data.length)).filter((c) => c > 0));
        if (text) setNshOutput((prev) => (prev + text).slice(-8000));
      }
      if (msg.msgid === 118 && logListRef.current && sysid === logListRef.current.sysid) { // LOG_ENTRY
        logListRef.current.entries.push({ id: num(f.id), size: num(f.size), timeUtc: num(f.time_utc) });
        if (num(f.num_logs) > 0 && logListRef.current.entries.length >= num(f.num_logs)) {
          logListRef.current.resolve?.(logListRef.current.entries); logListRef.current = null;
        }
      }
      if (msg.msgid === 120 && logDownloadRef.current && sysid === logDownloadRef.current.sysid) { // LOG_DATA
        const d: number[] = Array.isArray(f.data) ? f.data : [];
        logDownloadRef.current.data.set(num(f.ofs), new Uint8Array(d.slice(0, num(f.count, d.length))));
        const got = Array.from(logDownloadRef.current.data.values()).reduce((a, b) => a + b.length, 0);
        if (got >= logDownloadRef.current.size) {
          const out = new Uint8Array(logDownloadRef.current.size);
          for (const [ofs, chunk] of logDownloadRef.current.data) out.set(chunk.subarray(0, Math.max(0, out.length - ofs)), ofs);
          logDownloadRef.current.resolve?.(out); logDownloadRef.current = null;
        }
      }
      if (msg.msgid === 110 && ftpWaiterRef.current && sysid === ftpWaiterRef.current.sysid) { // FILE_TRANSFER_PROTOCOL
        const payload: number[] = Array.isArray(f.payload) ? f.payload : [];
        // payload: seq(2 LE) session(1) opcode(1) size(1) req_opcode(1) burst(1) pad(1) offset(4 LE) data...
        const opcode = payload[3], size = payload[4] ?? 0, reqOpcode = payload[5];
        const offset = (payload[8] ?? 0) | ((payload[9] ?? 0) << 8) | ((payload[10] ?? 0) << 16) | ((payload[11] ?? 0) << 24);
        const data = new Uint8Array(payload.slice(12, 12 + size));
        const waiter = ftpWaiterRef.current;
        if (opcode === FTP.ACK && (reqOpcode === waiter.reqOpcode || reqOpcode === 0)) {
          ftpWaiterRef.current = null; clearTimeout(waiter.timer);
          waiter.resolve({ opcode, session: payload[2] ?? 0, offset, data });
        } else if (opcode === FTP.NAK) {
          ftpWaiterRef.current = null; clearTimeout(waiter.timer);
          const code = data[0] ?? 1;
          waiter.reject(Object.assign(
            new Error(`MAVFTP NAK: ${FTP_ERROR[code] ?? `error ${code}`}${code === 2 && data[1] != null ? ` (errno ${data[1]})` : ""}`),
            { ftpErrorCode: code }));
        }
      }
      // Duplicate-sysid link: never let it overwrite the owning link's vehicle.
      const owner = ownerRef.current.get(sysid);
      if (owner && owner !== link.id) return;
    }
    if (sysid === 255 || sysid === 0) return;
    // Vehicle state only from the autopilot component (ADSB may come from a
    // receiver component, but only for an already-known vehicle).
    if (!isAutopilot && msg.msgid !== 246) return;

    const store = isReplay ? replayVehiclesRef : vehiclesRef;
    const v: VehicleView = { ...(store.current[sysid] ?? defaultVehicle(sysid, link.name)), linkName: link.name };
    switch (msg.msgid) {
      case 0: { // HEARTBEAT (autopilot compid only, checked above)
        v.vehicleType = num(f.type, v.vehicleType);
        v.autopilot = num(f.autopilot, v.autopilot);
        v.armed = (num(f.base_mode) & 128) !== 0;
        v.customMode = num(f.custom_mode);
        try { v.mode = modeName(v.autopilot, v.customMode, v.vehicleType) || v.mode; } catch { /* keep */ }
        v.lastHeartbeatMs = now;
        break;
      }
      case 1: // SYS_STATUS
        v.batteryVoltage = num(f.voltage_battery) / 1000;
        v.batteryCurrent = num(f.current_battery) / 100;
        v.batteryPercent = num(f.battery_remaining);
        v.sensorHealth = `present=0x${num(f.onboard_control_sensors_present).toString(16)} enabled=0x${num(f.onboard_control_sensors_enabled).toString(16)} health=0x${num(f.onboard_control_sensors_health).toString(16)}`;
        break;
      case 24: // GPS_RAW_INT
        v.gpsFix = num(f.fix_type); v.gpsSats = num(f.satellites_visible);
        if (num(f.lat) !== 0) { v.lat = num(f.lat) / 1e7; v.lon = num(f.lon) / 1e7; }
        break;
      case 30: // ATTITUDE (rad)
        v.roll = num(f.roll) * 180 / Math.PI; v.pitch = num(f.pitch) * 180 / Math.PI; v.yaw = num(f.yaw) * 180 / Math.PI;
        break;
      case 33: // GLOBAL_POSITION_INT
        if (num(f.lat) !== 0) { v.lat = num(f.lat) / 1e7; v.lon = num(f.lon) / 1e7; }
        v.altMsl = num(f.alt) / 1000; v.altRel = num(f.relative_alt) / 1000;
        v.groundspeed = Math.hypot(num(f.vx), num(f.vy)) / 100;
        v.climb = -num(f.vz) / 100;
        if (num(f.hdg) !== 65535) v.heading = num(f.hdg) / 100;
        break;
      case 65: // RC_CHANNELS
        v.rcChannels = Array.from({ length: 18 }, (_, i) => num(f[`chan${i + 1}_raw`]));
        break;
      case 36: // SERVO_OUTPUT_RAW
        v.servoOutputs = Array.from({ length: 16 }, (_, i) => num(f[`servo${i + 1}_raw`]));
        break;
      case 74: // VFR_HUD
        v.airspeed = num(f.airspeed); v.groundspeed = num(f.groundspeed);
        v.heading = num(f.heading); v.climb = num(f.climb);
        break;
      case 42: v.missionCurrent = num(f.seq); break;
      case 147: // BATTERY_STATUS
        if (Array.isArray(f.voltages)) { const cells = f.voltages.filter((c: number) => c && c !== 65535); if (cells.length) v.batteryVoltage = cells.reduce((a: number, b: number) => a + b, 0) / 1000; }
        v.batteryPercent = num(f.battery_remaining, v.batteryPercent);
        v.batteryCurrent = num(f.current_battery) / 100;
        break;
      case 148: // AUTOPILOT_VERSION
        v.firmware = `flight_sw=${num(f.flight_sw_version)} vendor=${num(f.vendor_id)} product=${num(f.product_id)} uid=${num(f.uid)}`;
        break;
      case 241: // VIBRATION
        v.vibration = { x: num(f.vibration_x), y: num(f.vibration_y), z: num(f.vibration_z), clip: [num(f.clipping_0), num(f.clipping_1), num(f.clipping_2)] };
        break;
      case 242: // HOME_POSITION
        v.home = { lat: num(f.latitude) / 1e7, lon: num(f.longitude) / 1e7, alt: num(f.altitude) / 1000 };
        break;
      case 246: { // ADSB_VEHICLE
        const entry = { icao: num(f.ICAO_address), lat: num(f.lat) / 1e7, lon: num(f.lon) / 1e7, alt: num(f.altitude) / 1000, heading: num(f.heading) / 100, callsign: str(f.callsign) };
        v.adsb = [...v.adsb.filter((a) => a.icao !== entry.icao), entry];
        break;
      }
      default: break;
    }
    store.current = { ...store.current, [sysid]: v };
    scheduleFlush();

    if (isReplay) return;
    // Plot series at <=4 Hz from the just-updated vehicle (no stale read).
    if (sysid === activeRef.current && [33, 74, 30, 1].includes(msg.msgid) && now - lastPlotMsRef.current >= 250) {
      lastPlotMsRef.current = now;
      const next = { ...plotRef.current };
      for (const k of ["altRel", "groundspeed", "batteryVoltage", "roll", "pitch"] as const) {
        next[k] = [...(next[k] ?? []).slice(-300), { t: now, v: (v as any)[k] ?? 0 }];
      }
      plotRef.current = next;
      scheduleSlowFlush();
    }
    // Geofence alert (throttled to once per 10 s per vehicle)
    if (msg.msgid === 33) {
      const fence = planRef.current.fence;
      if (fence.polygons.length || fence.circles.length) {
        try {
          const check = fenceViolation({ lat: v.lat, lon: v.lon }, fence);
          if (check.violated && now - (fenceAlertRef.current.get(sysid) ?? 0) > 10000) {
            fenceAlertRef.current.set(sysid, now);
            statustextRef.current = [...statustextRef.current.slice(-200),
              { ms: now, severity: 4, text: `GEOFENCE violation vehicle #${sysid}: ${check.reasons.join("; ")}`, sysid }];
            scheduleSlowFlush();
          }
        } catch { /* fence check optional */ }
      }
    }
  }, [log, say, refreshLinks, scheduleFlush, scheduleSlowFlush]);

  // ── Connection ────────────────────────────────────────────────────
  const scheduleReconnect = useCallback((link: LinkRuntime, reason: string) => {
    if (link.intentionalClose || link.reconnecting) return;
    if (!linksRef.current.has(link.id)) return;
    if (link.reconnectAttempts >= 5) {
      say(`⚠ Serial auto-reconnect gave up after 5 attempts (${link.name}); reconnect manually`);
      return;
    }
    link.reconnecting = true;
    link.reconnectAttempts++;
    const delay = 2000 * link.reconnectAttempts;
    say(`Serial link lost (${reason}), auto-reconnect attempt ${link.reconnectAttempts}/5 in ${delay / 1000}s…`);
    link.reconnectTimer = setTimeout(async () => {
      // reconnecting stays true through close()+open(): close() fires
      // onClose synchronously and must not re-enter scheduleReconnect.
      if (link.intentionalClose || !linksRef.current.has(link.id)) { link.reconnecting = false; return; }
      try {
        try { await link.transport.close(); } catch { /* already closed */ }
        if (link.intentionalClose || !linksRef.current.has(link.id)) { link.reconnecting = false; return; }
        await link.transport.open();
        link.reconnecting = false;
        link.lastRxMs = Date.now(); link.lastHeartbeatMs = Date.now();
        say("Serial reconnected (waiting for heartbeat)");
      } catch {
        link.reconnecting = false;
        scheduleReconnect(link, "reopen failed");
      }
    }, delay);
  }, [say]);

  const registerLink = useCallback((link: LinkRuntime) => {
    linksRef.current.set(link.id, link);
    link.client.onMessage((msg: any) => handleMessage(link, msg));
    // GCS heartbeat 1 Hz + link stats + heartbeat watchdog (serial only):
    // a non-intentional heartbeat stall >5 s triggers bounded auto-reconnect.
    link.heartbeatTimer = setInterval(() => {
      try { link.client.sendHeartbeat?.(); } catch { /* ignore */ }
      if (link.kind === "serial" && !link.intentionalClose && !link.reconnecting
        && link.sysids.size > 0 && Date.now() - link.lastHeartbeatMs > 5000) {
        scheduleReconnect(link, "heartbeat watchdog: no heartbeat for >5s");
      }
      refreshLinks();
    }, 1000);
    refreshLinks();
  }, [handleMessage, refreshLinks, scheduleReconnect]);

  const connectMock = useCallback(async (count: number, autopilot: "px4" | "ardupilot", kind: "copter" | "fixedwing" = mockKind) => {
    const id = `link-${++linkSeq.current}`;
    const [clientEnd, vehicleEnd] = createMemoryPair();
    const client = new MavlinkClient(clientEnd);
    const mocks: any[] = [];
    for (let i = 0; i < count; i++) {
      const mv = new MockVehicle(vehicleEnd, {
        sysid: i + 1, autopilot, vehicleKind: kind,
        homeLat: 24.7746 + i * 0.0012, homeLon: 121.0446 + i * 0.0012,
      } as any);
      mv.start(); mocks.push(mv);
    }
    await clientEnd.open();
    registerLink({
      id, name: `Mock ${kind} x${count} (${autopilot})`, kind: "mock",
      detail: "in-browser simulated vehicle(s), offline fallback (SIH is the reference sim)",
      client, transport: clientEnd, mocks, sysids: new Set(), rx: 0, rateWindow: [],
      intentionalClose: false, reconnecting: false, reconnectAttempts: 0,
      lastRxMs: Date.now(), lastHeartbeatMs: Date.now(),
    });
    say(`Mock connected: ${count} ${kind} (${autopilot})`);
  }, [mockKind, registerLink, say]);

  const connectSerial = useCallback(async (baudRate: number) => {
    if (!isWebSerialSupported()) throw new Error("Web Serial not supported in this browser (use desktop Chrome/Edge)");
    const transport: any = new WebSerialTransport({ baudRate });
    await transport.open();
    const client = new MavlinkClient(transport);
    const id = `link-${++linkSeq.current}`;
    const link: LinkRuntime = {
      id, name: `Serial ${baudRate}`, kind: "serial",
      detail: "Web Serial: real ttyACM/ttyUSB/COM or virtual ttyACM from bridge",
      client, transport, mocks: [], sysids: new Set(), rx: 0, rateWindow: [],
      intentionalClose: false, reconnecting: false, reconnectAttempts: 0,
      lastRxMs: Date.now(), lastHeartbeatMs: Date.now(),
    };
    registerLink(link);
    try { localStorage.setItem("hgcs-serial-baud", String(baudRate)); } catch { /* ignore */ }
    // Unexpected close (unplug) -> bounded auto-reconnect. A manual
    // Disconnect sets intentionalClose + removes the link first, so it
    // never triggers this.
    transport.onClose?.(() => {
      if (link.intentionalClose || link.reconnecting || !linksRef.current.has(id)) return;
      scheduleReconnect(link, "port closed");
    });
    say(`Serial link opened @${baudRate} (real or virtual ttyACM)`);
  }, [registerLink, say, scheduleReconnect]);

  const disconnectLink = useCallback(async (id: string) => {
    const link = linksRef.current.get(id); if (!link) return;
    // Mark intentional and unregister BEFORE close(): close() synchronously
    // fires onClose, which must not start auto-reconnect for a manual stop.
    link.intentionalClose = true;
    linksRef.current.delete(id);
    clearInterval(link.heartbeatTimer);
    if (link.reconnectTimer) clearTimeout(link.reconnectTimer);
    link.mocks.forEach((m) => { try { m.stop(); } catch { /* ignore */ } });
    const gone = Array.from(link.sysids);
    gone.forEach((s) => {
      if (ownerRef.current.get(s) === id) ownerRef.current.delete(s);
      delete vehiclesRef.current[s];
    });
    vehiclesRef.current = { ...vehiclesRef.current };
    setVehicles({ ...vehiclesRef.current });
    setSelectedSysids((prev) => prev.filter((s) => !gone.includes(s)));
    if (activeRef.current != null && gone.includes(activeRef.current)) {
      const rest = Object.keys(vehiclesRef.current).map(Number);
      setActiveSysid(rest.length ? rest[0] : null);
    }
    refreshLinks();
    try { await link.transport.close(); } catch { /* ignore */ }
    say(`Disconnected ${link.name}`);
  }, [refreshLinks, say]);

  // ── Command helpers ───────────────────────────────────────────────
  const linkFor = useCallback((sysid: number): LinkRuntime | undefined =>
    Array.from(linksRef.current.values()).find((l) => l.sysids.has(sysid)), []);
  const targets = useCallback((broadcast?: boolean): number[] => {
    if (broadcast && selectedSysids.length) return selectedSysids;
    return activeRef.current != null ? [activeRef.current] : [];
  }, [selectedSysids]);

  // Throws on COMMAND_ACK result != ACCEPTED (IN_PROGRESS is reported but
  // not an error), so callers never claim Arm/Takeoff/Mode success on DENIED.
  const command = useCallback(async (sysid: number, cmd: number, p: number[] = []) => {
    const link = linkFor(sysid);
    if (!link) throw new Error(`No link for vehicle #${sysid}`);
    const params = [...p, 0, 0, 0, 0, 0, 0, 0].slice(0, 7);
    const ack: any = await link.client.sendCommandLong(sysid, cmd, params);
    const result = ack?.result ?? ack?.fields?.result;
    log(`CMD ${cmd} -> #${sysid} ack result=${result ?? "?"}${result != null ? ` (${ACK_RESULT[result] ?? "unknown"})` : ""}`);
    if (result != null && result !== 0 && result !== 5) {
      throw new Error(`CMD ${cmd} rejected by #${sysid}: ${ACK_RESULT[result] ?? `result ${result}`} (${result})`);
    }
    if (result === 5) say(`CMD ${cmd} in progress on #${sysid}…`);
    return ack;
  }, [linkFor, log, say]);

  // UI-action wrapper: surface failures in the notice bar instead of an
  // unhandled rejection, and only run the success message after success.
  const guard = useCallback(async (label: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { say(`⚠ ${label} failed: ${errText(e)}`); }
  }, [say]);

  // ── MAVFTP ────────────────────────────────────────────────────────
  const ftpRequest = useCallback((link: LinkRuntime, sysid: number, opcode: number,
    offset: number, data: Uint8Array, session = 0): Promise<{ session: number; offset: number; data: Uint8Array }> => {
    if (ftpWaiterRef.current) return Promise.reject(new Error("MAVFTP busy (another request in flight)"));
    const payload = new Array(251).fill(0);
    const seq = ftpSeqRef.current = (ftpSeqRef.current + 1) & 0xffff;
    payload[0] = seq & 0xff; payload[1] = (seq >> 8) & 0xff;
    payload[2] = session; payload[3] = opcode; payload[4] = data.length;
    payload[8] = offset & 0xff; payload[9] = (offset >> 8) & 0xff;
    payload[10] = (offset >> 16) & 0xff; payload[11] = (offset >> 24) & 0xff;
    data.forEach((b, i) => { payload[12 + i] = b; });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (ftpWaiterRef.current?.timer === timer) ftpWaiterRef.current = null;
        reject(new Error("MAVFTP timeout (vehicle may not support FTP)"));
      }, 6000);
      ftpWaiterRef.current = { sysid, reqOpcode: opcode, resolve, reject, timer };
      try {
        link.client.sendMessage(110, { target_network: 0, target_system: sysid, target_component: 1, payload });
      } catch (e) {
        clearTimeout(timer); ftpWaiterRef.current = null; reject(e as Error);
      }
    });
  }, []);

  const mavftpListImpl = useCallback(async (path: string): Promise<string> => {
    const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
    const link = linkFor(s); if (!link) throw new Error("No link");
    const pathBytes = new TextEncoder().encode(path);
    // ListDirectory entries are NUL-separated ("F<name>\t<size>" / "D<name>");
    // page with offset until a short page or NAK EOF.
    const entries: string[] = [];
    let offset = 0;
    for (let page = 0; page < 64; page++) {
      let data: Uint8Array;
      try {
        data = (await ftpRequest(link, s, FTP.LIST, offset, pathBytes)).data;
      } catch (e: any) {
        if (e?.ftpErrorCode === 6 && entries.length) break; // EOF after some entries
        throw e;
      }
      const text = new TextDecoder().decode(data);
      const parts = text.split("\0").filter((x) => x.length > 0);
      entries.push(...parts);
      offset += parts.length;
      if (data.length < 239 || parts.length === 0) break;
    }
    return entries.length ? entries.join("\n") : "(empty directory)";
  }, [linkFor, ftpRequest]);

  const mavftpDownloadImpl = useCallback(async (path: string): Promise<Uint8Array> => {
    const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
    const link = linkFor(s); if (!link) throw new Error("No link");
    const open = await ftpRequest(link, s, FTP.OPEN_RO, 0, new TextEncoder().encode(path));
    const session = open.session;
    const fileSize = open.data.length >= 4
      ? (open.data[0] | (open.data[1] << 8) | (open.data[2] << 16) | (open.data[3] << 24)) >>> 0
      : 0;
    const chunks = new Map<number, Uint8Array>();
    let received = 0;
    try {
      while (fileSize === 0 || received < fileSize) {
        let r: { offset: number; data: Uint8Array };
        try {
          r = await ftpRequest(link, s, FTP.READ, received, new Uint8Array(0), session);
        } catch (e: any) {
          if (e?.ftpErrorCode === 6) break; // EOF
          throw e;
        }
        if (r.data.length === 0) break;
        chunks.set(r.offset, r.data);
        received = Math.max(received, r.offset + r.data.length);
        if (fileSize > 0 && received >= fileSize) break;
      }
    } finally {
      try { await ftpRequest(link, s, FTP.TERMINATE, 0, new Uint8Array(0), session); } catch { /* best effort */ }
    }
    const out = new Uint8Array(fileSize > 0 ? fileSize : received);
    for (const [ofs, chunk] of chunks) out.set(chunk.subarray(0, Math.max(0, out.length - ofs)), ofs);
    return out;
  }, [linkFor, ftpRequest]);

  // ── tlog replay (isolated from live vehicles, interval-fed) ──────
  const replayLinkRef = useRef<LinkRuntime>({
    id: "replay", name: "tlog replay", kind: "mock", detail: "", client: {}, transport: {},
    mocks: [], sysids: new Set(), rx: 0, rateWindow: [], intentionalClose: true,
    reconnecting: false, reconnectAttempts: 0, lastRxMs: 0, lastHeartbeatMs: 0,
  });
  const syncReplayUi = useCallback(() => {
    const r = replayRef.current;
    if (!r) { setReplay(null); return; }
    setReplay({
      name: (r as any).name ?? "tlog", total: r.msgs.length, idx: r.idx,
      playing: r.playing, speed: r.speed,
      firstUs: r.msgs[0]?.timestampUs ?? 0,
      lastUs: r.msgs[r.msgs.length - 1]?.timestampUs ?? 0,
      curUs: r.msgs[Math.min(r.idx, r.msgs.length - 1)]?.timestampUs ?? 0,
    });
  }, []);
  const stopReplayTimer = useCallback(() => {
    const r = replayRef.current;
    if (r?.timer) { clearInterval(r.timer); r.timer = undefined; }
    if (r) r.playing = false;
  }, []);
  const feedReplay = useCallback((r: NonNullable<typeof replayRef.current>, uptoIdx: number) => {
    while (r.idx < uptoIdx && r.idx < r.msgs.length) {
      const m = r.msgs[r.idx++];
      for (const decoded of r.parser.push(tlogPacket(r.bytes, m))) {
        handleMessage(replayLinkRef.current, decoded, true);
      }
    }
  }, [handleMessage]);
  const startReplayTimer = useCallback(() => {
    const r = replayRef.current; if (!r) return;
    stopReplayTimer();
    r.playing = true;
    let lastTick = Date.now();
    // 20 Hz tick advancing a virtual playhead by real elapsed * speed;
    // frames are fed incrementally, never in one synchronous sweep.
    r.timer = setInterval(() => {
      const now = Date.now();
      r.playheadUs += (now - lastTick) * 1000 * r.speed;
      lastTick = now;
      let target = r.idx;
      while (target < r.msgs.length && r.msgs[target].timestampUs <= r.playheadUs) target++;
      if (target > r.idx) feedReplay(r, target);
      if (r.idx >= r.msgs.length) { stopReplayTimer(); say("tlog replay finished"); }
      syncReplayUi();
    }, 50);
    syncReplayUi();
  }, [feedReplay, stopReplayTimer, syncReplayUi, say]);
  const seekReplay = useCallback((targetIdx: number, thenPlay = false) => {
    const r = replayRef.current; if (!r) return;
    const wasPlaying = r.playing || thenPlay;
    stopReplayTimer();
    if (targetIdx < r.idx) {
      // Rewind: reset replay state and re-feed in bounded slices.
      replayVehiclesRef.current = {}; setReplayVehicles({});
      r.parser = new MavlinkParser(); r.idx = 0;
    }
    // Feed in slices of 500 frames per macrotask so a long seek stays responsive.
    const step = () => {
      feedReplay(r, Math.min(targetIdx, r.idx + 500));
      r.playheadUs = r.msgs[Math.min(r.idx, r.msgs.length - 1)]?.timestampUs ?? r.playheadUs;
      syncReplayUi();
      if (r.idx < targetIdx) setTimeout(step, 0);
      else if (wasPlaying) startReplayTimer();
    };
    step();
  }, [feedReplay, startReplayTimer, stopReplayTimer, syncReplayUi]);
  const exitReplay = useCallback(() => {
    stopReplayTimer();
    const prev = (replayRef.current as any)?.prevActiveSysid;
    replayRef.current = null;
    if (prev !== undefined) setActiveSysid(prev);
    replayVehiclesRef.current = {}; setReplayVehicles({});
    setReplay(null);
    say("Exited tlog replay (live vehicles unchanged)");
  }, [stopReplayTimer, say]);

  const shownVehicles = replay ? replayVehicles : vehicles;

  const api: HGCSApi = {
    view, setView, vehicles: shownVehicles, activeSysid, setActiveSysid,
    selectedSysids, toggleSelected: (id) => setSelectedSysids((p) => p.includes(id) ? p.filter((x) => x !== id) : [...p, id]),
    links, settings, updateSettings, plan, setPlan, params, inspector,
    statustexts, eventLog, notice, nshOutput, followMeOn,
    serialSupported: (() => { try { return isWebSerialSupported(); } catch { return false; } })(),
    connectMock: (count, autopilot) => connectMock(count, autopilot),
    connectSerial, disconnectLink,

    arm: (armed, broadcast) => guard(armed ? "Arm" : "Disarm", async () => {
      for (const s of targets(broadcast)) await command(s, MAV_CMD.COMPONENT_ARM_DISARM, [armed ? 1 : 0]);
      say(armed ? "Arm accepted" : "Disarm accepted");
    }),
    takeoff: (alt) => guard("Takeoff", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const v = vehiclesRef.current[s];
      if (v?.autopilot === 3) await api.setMode("Guided");
      await command(s, MAV_CMD.NAV_TAKEOFF, [0, 0, 0, NaN, v?.lat ?? 0, v?.lon ?? 0, alt]);
      say(`Takeoff to ${alt}m accepted`);
    }),
    land: (broadcast) => guard("Land", async () => {
      for (const s of targets(broadcast)) await command(s, MAV_CMD.NAV_LAND);
      say("Land accepted");
    }),
    rtl: (broadcast) => guard("RTL", async () => {
      for (const s of targets(broadcast)) await command(s, MAV_CMD.NAV_RTL);
      say("RTL accepted");
    }),
    pause: () => guard("Pause/Hold", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_PAUSE_CONTINUE, [0]); say("Pause/Hold accepted");
    }),
    kill: () => guard("Kill", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.COMPONENT_ARM_DISARM, [0, 21196]); say("KILL accepted");
    }),
    setMode: async (modeNameWanted) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const v = vehiclesRef.current[s];
      if (v?.autopilot === 3) {
        // lookupApmMode accepts Guided/AltHold/Auto etc. and selects the
        // copter/plane/rover/sub table from the vehicle type.
        const value = lookupApmMode(modeNameWanted, v.vehicleType);
        if (value == null) throw new Error(`Unknown ArduPilot mode ${modeNameWanted} for vehicle type ${v.vehicleType}`);
        await command(s, MAV_CMD.DO_SET_MODE, [1, value]);
      } else {
        const wanted = modeNameWanted.toLowerCase().replace(/[\s_-]+/g, "");
        const aliases: Record<string, string> = { rtl: "Return", loiter: "Hold", auto: "Mission", guided: "Position" };
        const entry = PX4_MODES.find((m) => m.name.toLowerCase().replace(/[\s_-]+/g, "") === wanted)
          ?? PX4_MODES.find((m) => m.name === aliases[wanted]);
        if (!entry) throw new Error(`Unknown PX4 mode ${modeNameWanted}`);
        const custom = encodePx4CustomMode(entry.main, entry.sub);
        const { main, sub } = decodePx4CustomMode(custom);
        await command(s, MAV_CMD.DO_SET_MODE, [1, main, sub]);
      }
      say(`Mode -> ${modeNameWanted} accepted`);
    },
    goTo: async (lat, lon, alt) => {
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      await link.client.sendMessage(75, { // COMMAND_INT
        target_system: s, target_component: 1, frame: 6, command: MAV_CMD.DO_REPOSITION,
        current: 0, autocontinue: 0, param1: -1, param2: 0, param3: 0, param4: NaN,
        x: Math.round(lat * 1e7), y: Math.round(lon * 1e7), z: alt,
      });
      say(`Go To ${lat.toFixed(5)},${lon.toFixed(5)} @${alt}m sent`);
    },
    orbit: async (lat, lon, radius, speed, yawBehavior) => {
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      await link.client.sendMessage(75, {
        target_system: s, target_component: 1, frame: 6, command: MAV_CMD.DO_ORBIT,
        current: 0, autocontinue: 0, param1: radius, param2: speed, param3: yawBehavior, param4: 0,
        x: Math.round(lat * 1e7), y: Math.round(lon * 1e7), z: vehiclesRef.current[s]?.altRel ?? 30,
      });
      say(`Orbit r=${radius}m v=${speed}m/s sent`);
    },
    setRoi: (lat, lon, alt) => guard("Set ROI", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_SET_ROI_LOCATION, [0, 0, 0, 0, lat, lon, alt]);
      setRoiPoint({ latitude: lat, longitude: lon });
      say("ROI set");
    }),
    clearRoi: () => guard("Clear ROI", async () => {
      const s = activeRef.current;
      if (s != null) await command(s, MAV_CMD.DO_SET_ROI_NONE);
      setRoiPoint(null); say("ROI cleared");
    }),
    changeSpeed: (speed) => guard("Change speed", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_CHANGE_SPEED, [0, speed, -1]); say(`Speed ${speed} m/s accepted`);
    }),
    changeAltitude: async (alt) => {
      const s = activeRef.current; if (s == null) return;
      const v = vehiclesRef.current[s];
      if (v) await api.goTo(v.lat, v.lon, alt);
    },
    followMe: (enabled) => {
      setFollowMeOn(enabled);
      if (followWatchRef.current != null) { navigator.geolocation?.clearWatch(followWatchRef.current); followWatchRef.current = null; }
      if (enabled && navigator.geolocation) {
        followWatchRef.current = navigator.geolocation.watchPosition(
          (pos) => { const v = activeRef.current != null ? vehiclesRef.current[activeRef.current] : undefined; api.goTo(pos.coords.latitude, pos.coords.longitude, v?.altRel || 30); },
          (e) => say(`Follow-me geolocation denied: ${e.message}`),
        );
      }
      say(`Follow-me ${enabled ? "ON" : "OFF"}`);
    },
    sendManualControl: (x, y, z, r, buttons) => {
      // Wire guard: z must already be offset to 0..1000 (FlyPanel uses
      // encodeManualControl); clamp here so a bad caller cannot send
      // negative throttle, and mask buttons to uint16.
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      const clamp = (val: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(hi, Number.isFinite(val) ? val : 0)));
      try {
        link.client.sendMessage(69, {
          target: s, x: clamp(x, -1000, 1000), y: clamp(y, -1000, 1000),
          z: clamp(z, 0, 1000), r: clamp(r, -1000, 1000), buttons: buttons & 0xffff,
        });
      } catch { /* ignore */ }
    },
    cameraAction: (action) => guard(`Camera ${action}`, async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      if (action === "photo") await command(s, MAV_CMD.IMAGE_START_CAPTURE, [0, 0, 1]);
      else if (action === "video-start") await command(s, MAV_CMD.VIDEO_START_CAPTURE, [0, 0]);
      else await command(s, MAV_CMD.VIDEO_STOP_CAPTURE, [0]);
      say(`Camera ${action} accepted`);
    }),
    gimbal: (pitch, yaw) => guard("Gimbal", async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_GIMBAL_MANAGER_PITCHYAW, [pitch, yaw, NaN, NaN, 0]);
      await command(s, MAV_CMD.DO_MOUNT_CONTROL, [pitch, 0, yaw, 0, 0, 0, 2]);
      say(`Gimbal pitch=${pitch} yaw=${yaw} accepted`);
    }),

    uploadMission: async (kind) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      const p = planRef.current;
      let items: any[] = [];
      let missionType = 0;
      if (kind === "mission") items = p.mission;
      else if (kind === "rally") {
        missionType = 2;
        items = p.rally.map((r: any) => ({ command: 5100, frame: 3, lat: r.lat, lon: r.lon, alt: r.alt ?? 30, param1: 0, param2: 0, param3: 0, param4: 0 }));
      } else {
        missionType = 1;
        // Inclusion zones MUST upload as 5001/5003, exclusion as 5002/5004 —
        // inverting this makes the autopilot treat the safe area as no-fly.
        for (const poly of p.fence.polygons) {
          const inclusion = (poly as any).inclusion !== false;
          const pts = (poly as any).points ?? poly;
          for (const pt of pts)
            items.push({ command: fencePolygonCommand(inclusion), frame: 3, lat: pt.lat, lon: pt.lon, alt: 0, param1: pts.length, param2: 0, param3: 0, param4: 0 });
        }
        for (const c of p.fence.circles as any[])
          items.push({ command: fenceCircleCommand(c.inclusion !== false), frame: 3, lat: c.lat, lon: c.lon, alt: 0, param1: c.radius, param2: 0, param3: 0, param4: 0 });
      }
      const mavItems = items.map((it: any, i: number) => ({
        seq: i, frame: it.frame ?? 3, command: it.command, current: i === 0 ? 1 : 0, autocontinue: 1,
        param1: it.param1 ?? 0, param2: it.param2 ?? 0, param3: it.param3 ?? 0, param4: it.param4 ?? 0,
        x: Math.round((it.lat ?? 0) * 1e7), y: Math.round((it.lon ?? 0) * 1e7), z: it.alt ?? 0,
        mission_type: missionType,
      }));
      await link.client.missionUpload(s, mavItems, missionType);
      return `Uploaded ${kind}: ${mavItems.length} items ACK ok`;
    },
    downloadMission: async (kind) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      const missionType = kind === "mission" ? 0 : kind === "fence" ? 1 : 2;
      const raw: any[] = await link.client.missionDownload(s, missionType);
      const items: MissionItem[] = raw.map((it: any) => ({
        command: it.command, frame: it.frame ?? 3,
        lat: it.lat ?? (it.x != null ? it.x / 1e7 : 0), lon: it.lon ?? (it.y != null ? it.y / 1e7 : 0),
        alt: it.alt ?? it.z ?? 0, param1: it.param1 ?? 0, param2: it.param2 ?? 0,
        param3: it.param3 ?? 0, param4: it.param4 ?? 0,
      })) as MissionItem[];
      const p = planRef.current;
      if (kind === "mission") setPlan({ ...p, mission: items });
      else if (kind === "rally") setPlan({ ...p, rally: items.map((i) => ({ lat: i.lat, lon: i.lon, alt: i.alt })) as any });
      else {
        const polys: any[] = []; const circles: any[] = [];
        let cur: any[] = []; let curInclusion = true;
        const flushPoly = () => { if (cur.length) { polys.push({ inclusion: curInclusion, points: cur }); cur = []; } };
        for (const i of items) {
          if (i.command === 5003 || i.command === 5004) {
            flushPoly();
            circles.push({ lat: i.lat, lon: i.lon, radius: i.param1, inclusion: i.command === 5003 });
          } else if (i.command === 5001 || i.command === 5002) {
            const inclusion = i.command === 5001;
            if (cur.length && inclusion !== curInclusion) flushPoly();
            curInclusion = inclusion;
            cur.push({ lat: i.lat, lon: i.lon });
            if (cur.length >= (i.param1 || 1)) flushPoly();
          }
        }
        flushPoly();
        setPlan({ ...p, fence: { polygons: polys, circles } });
      }
      return `Downloaded ${kind}: ${items.length} items`;
    },
    clearMission: async (kind) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      await link.client.missionClear(s, kind === "mission" ? 0 : kind === "fence" ? 1 : 2);
      return `Cleared ${kind} on vehicle`;
    },

    loadParams: async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      const raw: any = await link.client.paramRequestList(s);
      const list: ParamView[] = (Array.isArray(raw) ? raw : Object.entries(raw ?? {}).map(([name, value]: any) =>
        typeof value === "object" ? { name, value: value.value, type: value.type ?? 9 } : { name, value, type: 9 }))
        .map((p: any) => ({ name: p.name ?? p.param_id, value: num(p.value ?? p.param_value), type: p.type ?? p.param_type ?? 9 }))
        .sort((a: ParamView, b: ParamView) => a.name.localeCompare(b.name));
      setParams((prev) => ({ ...prev, [s]: list }));
      return `Loaded ${list.length} params from #${s}`;
    },
    setParam: async (name, value) => {
      if (!Number.isFinite(value)) throw new Error(`Param ${name}: value is not a number`);
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      const existing = (params[s] ?? []).find((p) => p.name === name);
      const echoed: any = await link.client.paramSet(s, name, value, existing?.type ?? 9);
      const readBack = echoed?.value ?? echoed?.fields?.param_value;
      setParams((prev) => ({ ...prev, [s]: (prev[s] ?? []).map((p) => p.name === name ? { ...p, value: readBack ?? value } : p) }));
      return `Param ${name}=${readBack ?? value} (readback)`;
    },
    calibrate: async (kind) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const map: Record<string, number[]> = {
        gyro: [1, 0, 0, 0, 0, 0, 0], compass: [0, 1, 0, 0, 0, 0, 0],
        rc: [0, 0, 0, 1, 0, 0, 0], accel: [0, 0, 0, 0, 1, 0, 0],
        airspeed: [0, 0, 0, 0, 0, 2, 0], level: [0, 0, 0, 0, 0, 0, 1],
      };
      await command(s, MAV_CMD.PREFLIGHT_CALIBRATION, map[kind]);
      return `Calibration ${kind} started — follow STATUSTEXT prompts`;
    },
    motorTest: async (motor, throttlePct, seconds) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_MOTOR_TEST, [motor, 0, throttlePct, seconds, 1]);
      return `Motor ${motor} test ${throttlePct}% ${seconds}s`;
    },
    servoTest: async (channel, pwm) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      await command(s, MAV_CMD.DO_SET_SERVO, [channel, pwm]);
      return `Servo ${channel} -> ${pwm}us`;
    },
    requestAutopilotVersion: async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      // MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES = 520 (512 is REQUEST_MESSAGE).
      await command(s, 520, [1]);
      return "Autopilot version requested (see Vehicle summary)";
    },

    listLogs: async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      return new Promise<LogEntryView[]>((resolve, reject) => {
        logListRef.current = { sysid: s, resolve, entries: [] };
        link.client.sendMessage(117, { target_system: s, target_component: 1, start: 0, end: 0xffff });
        setTimeout(() => { if (logListRef.current?.sysid === s) { const e = logListRef.current.entries; logListRef.current = null; if (e.length) resolve(e); else reject(new Error("No LOG_ENTRY response (timeout)")); } }, 5000);
      });
    },
    downloadLog: async (id, size) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      return new Promise<Uint8Array>((resolve, reject) => {
        logDownloadRef.current = { sysid: s, resolve, data: new Map(), size, id };
        link.client.sendMessage(119, { target_system: s, target_component: 1, id, ofs: 0, count: size });
        setTimeout(() => { if (logDownloadRef.current?.sysid === s) { logDownloadRef.current = null; reject(new Error("Log download timeout")); } }, 15000);
      });
    },
    eraseLogs: async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      await link.client.sendMessage(121, { target_system: s, target_component: 1 });
      return "Log erase sent";
    },
    sendNsh: (text) => {
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      nshSysidRef.current = s;
      const bytes = Array.from(new TextEncoder().encode(text));
      const data = [...bytes, ...new Array(Math.max(0, 70 - bytes.length)).fill(0)].slice(0, 70);
      setNshOutput((prev) => prev + text);
      try { link.client.sendMessage(126, { device: 10, flags: 0, timeout: 0, baudrate: 0, count: bytes.length, data }); } catch { /* ignore */ }
    },
    mavftpList: mavftpListImpl,
    mavftpDownload: mavftpDownloadImpl,
    tlogRecording,
    setTlogRecording: (on) => { tlogRef.current.on = on; if (on) tlogRef.current.chunks = []; setTlogRecordingState(on); say(`tlog recording ${on ? "ON" : "OFF"}`); },
    downloadTlog: () => {
      const blob = new Blob(tlogRef.current.chunks as any, { type: "application/octet-stream" });
      downloadBlob("hgcs.tlog", blob);
      say(`tlog downloaded (${blob.size} bytes)`);
    },
    replayTlog: async (file) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = parseTlog(bytes);
      if (!parsed.messages.length) throw new Error("No MAVLink records found in tlog");
      stopReplayTimer();
      replayVehiclesRef.current = {}; setReplayVehicles({});
      replayRef.current = {
        bytes, msgs: parsed.messages, parser: new MavlinkParser(),
        idx: 0, playing: false, speed: 1,
        playheadUs: parsed.messages[0].timestampUs,
        ...({ name: file.name, prevActiveSysid: activeRef.current } as any),
      };
      const firstHb = parsed.messages.find((m) => m.msgid === 0 && (m.compid === 0 || m.compid === 1));
      if (firstHb) setActiveSysid(firstHb.sysid);
      startReplayTimer();
      return `Replaying ${file.name}: ${parsed.messages.length} records (isolated from live vehicles; controls in side panel)`;
    },
    plotSeries,
  };

  // ── Map adapters ──────────────────────────────────────────────────
  const mapVehicles: Record<number, MapVehicle> = useMemo(() => {
    const out: Record<number, MapVehicle> = {};
    for (const v of Object.values(shownVehicles)) out[v.sysid] = {
      id: v.sysid, latitude: v.lat, longitude: v.lon, heading: v.heading,
      armed: v.armed, mode: v.mode, altitude: v.altRel,
      autopilot: v.autopilot === 3 ? "ArduPilot" : "PX4",
    };
    return out;
  }, [shownVehicles]);

  const geoIndices = useMemo(() => plan.mission
    .map((it, i) => ({ it, i }))
    .filter(({ it }) => it.lat !== 0 || it.command === 20)
    .map(({ i }) => i), [plan.mission]);

  const mapWaypoints: Waypoint[] = useMemo(() => geoIndices.map((mi) => {
    const i = plan.mission[mi];
    return {
      command: (i.command === 22 ? "TAKEOFF" : i.command === 21 ? "LAND" : i.command === 20 ? "RTL"
        : [17, 18, 19].includes(i.command) ? "LOITER" : "WAYPOINT") as Waypoint["command"],
      latitude: i.lat || (activeSysid != null ? vehicles[activeSysid]?.lat ?? 24.7746 : 24.7746),
      longitude: i.lon || (activeSysid != null ? vehicles[activeSysid]?.lon ?? 121.0446 : 121.0446),
      altitude: i.alt, hold_time: i.param1, missionIndex: mi,
    };
  }), [plan.mission, geoIndices, vehicles, activeSysid]);

  const onMapWaypoints = useCallback((wps: Waypoint[]) => {
    const cmdMap: Record<string, number> = { TAKEOFF: 22, WAYPOINT: 16, LAND: 21, RTL: 20, LOITER: 19 };
    const p = planRef.current;
    // Update existing mission items in place (dragging a waypoint must not
    // wipe param2-4/frame or move DO_* items); only genuinely new map
    // waypoints are inserted, after the preceding existing item.
    const mission = [...p.mission];
    let insertAfter = -1;
    for (const w of wps) {
      if (w.missionIndex != null && mission[w.missionIndex]) {
        const orig = mission[w.missionIndex];
        mission[w.missionIndex] = {
          ...orig, lat: w.latitude, lon: w.longitude, alt: w.altitude,
          param1: w.hold_time ?? orig.param1,
        };
        insertAfter = w.missionIndex;
      } else {
        const item = {
          command: cmdMap[w.command], frame: 3, lat: w.latitude, lon: w.longitude,
          alt: w.altitude, param1: w.hold_time ?? 0, param2: 0, param3: 0, param4: 0,
        } as MissionItem;
        // Insert before a trailing RTL if that is what follows.
        let at = insertAfter + 1;
        if (at < mission.length && mission[at].command === 20 && w.command !== "RTL") at = Math.max(insertAfter + 1, at);
        mission.splice(at, 0, item);
        insertAfter = at;
      }
    }
    setPlan({ ...p, mission });
  }, [setPlan]);

  const surveyGrid = useMemo(() => {
    if (surveyPoints.length < 3) return [];
    try { return generateLawnmowerPath(surveyPoints, 30, 0); } catch { return []; }
  }, [surveyPoints]);

  const onMapPoint = useCallback((lat: number, lon: number) => {
    const p = planRef.current;
    if (editMode === "fence") {
      const polys = p.fence.polygons.length ? [...p.fence.polygons] : [{ inclusion: true, points: [] as Array<{ lat: number; lon: number }> }];
      const last = polys[polys.length - 1] as any;
      polys[polys.length - 1] = { inclusion: last.inclusion !== false, points: [...(last.points ?? last), { lat, lon }] };
      setPlan({ ...p, fence: { ...p.fence, polygons: polys } });
    } else if (editMode === "rally") {
      setPlan({ ...p, rally: [...p.rally, { lat, lon, alt: 30 } as any] });
    } else if (editMode === "roi") {
      api.setRoi(lat, lon, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode, setPlan]);

  const guidedRef = useRef({ alt: 30, radius: 30, speed: 5 });
  const onGuided = useCallback((action: "go_to" | "orbit" | "roi", lat: number, lon: number) => {
    const g = (window as any).__hgcsGuided ?? guidedRef.current;
    if (action === "go_to") api.goTo(lat, lon, g.alt ?? 30);
    else if (action === "orbit") api.orbit(lat, lon, g.radius ?? 30, g.speed ?? 5, 0);
    else api.setRoi(lat, lon, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vehicles, activeSysid]);

  // ── Auto mock from URL (screenshots / e2e): ?mock=2&kind=fixedwing&view=plan
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const v = q.get("view") as View | null;
    if (v && ["fly", "plan", "setup", "analyze", "settings"].includes(v)) setView(v);
    const mapSrc = q.get("map");
    if (mapSrc) updateSettings({ mapSource: mapSrc } as any);
    const tileUrl = q.get("tileUrl");
    if (tileUrl) updateSettings({ mapSource: "custom", customTileUrl: tileUrl } as any);
    const mock = q.get("mock");
    if (mock && linksRef.current.size === 0) {
      const kind = q.get("kind") === "fixedwing" ? "fixedwing" : "copter";
      const ap = q.get("autopilot") === "ardupilot" ? "ardupilot" : "px4";
      setMockKind(kind as any);
      connectMock(Math.max(1, parseInt(mock) || 1), ap as any, kind as any).catch((e) => say(`Mock failed: ${e.message}`));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // E2E state snapshot
  useEffect(() => {
    (window as any).__HGCS__ = {
      view, vehicles: shownVehicles, activeSysid, links, plan, notice,
      vehicleCount: Object.keys(shownVehicles).length, replay: !!replay,
    };
  }, [view, shownVehicles, activeSysid, links, plan, notice, replay]);

  const active = activeSysid != null ? shownVehicles[activeSysid] : undefined;
  const units = settings.units;
  const lang = settings.language;
  const tile = (settings as any).mapSource === "custom"
    ? { url: (settings as any).customTileUrl || TILE_SOURCES.satellite.url, attribution: "custom" }
    : TILE_SOURCES[(settings as any).mapSource] ?? TILE_SOURCES.satellite;
  const linkLost = active && !replay ? nowMs - active.lastHeartbeatMs > 3000 : false;
  const replaySecs = replay ? Math.max(0, (replay.curUs - replay.firstUs) / 1e6) : 0;
  const replayTotalSecs = replay ? Math.max(0, (replay.lastUs - replay.firstUs) / 1e6) : 0;

  return (
    <div className="hgcs-root" data-theme={(settings as any).theme === "light" ? "light" : (settings as any).theme === "auto" ? undefined : "dark"}>
      <div className="hgcs-topbar">
        <div className="hgcs-logo">HGCS<small>HTML GROUND CONTROL · ALL-FRONTEND</small></div>
        <nav className="hgcs-nav">
          {(["fly", "plan", "setup", "analyze", "settings"] as View[]).map((v) => (
            <button key={v} className={view === v ? "active" : ""} onClick={() => setView(v)}>
              {t(lang, v)}
            </button>
          ))}
        </nav>
        <div className="hgcs-status">
          {replay && <span className="warn-t">▶ {t(lang, "replay")}: {replay.name}</span>}
          {active ? <>
            <span>#{active.sysid} {active.autopilot === 3 ? "ArduPilot" : "PX4"}</span>
            <span className={active.armed ? "bad" : "ok"}>{active.armed ? t(lang, "armed") : t(lang, "disarmed")}</span>
            <span>{active.mode}</span>
            <span>Alt {formatAltitude(active.altRel, units)}</span>
            <span>Spd {formatSpeed(active.groundspeed, units)}</span>
            <span>🔋{active.batteryPercent}% {active.batteryVoltage.toFixed(1)}V</span>
            <span>GPS fix{active.gpsFix} · {active.gpsSats} sats</span>
            <span className={linkLost ? "bad" : "ok"}>{linkLost ? t(lang, "linkLost") : t(lang, "linkOk")}</span>
          </> : <span className="warn-t">{t(lang, "noVehicle")}</span>}
        </div>
      </div>

      <div className="hgcs-main">
        <div className="hgcs-mapwrap">
          <FlightMap
            vehicles={mapVehicles}
            activeVehicleId={activeSysid}
            waypoints={mapWaypoints}
            selectedWpIndex={selectedWp != null && geoIndices.includes(selectedWp) ? geoIndices.indexOf(selectedWp) : null}
            onWaypointsChange={onMapWaypoints}
            onSelectWp={(idx) => setSelectedWp(idx != null ? geoIndices[idx] ?? null : null)}
            isFlyView={view === "fly"}
            onMapGuidedAction={onGuided}
            editMode={view === "plan" ? editMode : "none"}
            surveyPolygonPoints={surveyPoints}
            onSurveyPointsChange={setSurveyPoints}
            surveyGridPoints={surveyGrid}
            tileUrl={tile.url}
            tileAttribution={tile.attribution}
            fencePolygons={plan.fence.polygons.map((poly: any) => ({
              inclusion: poly.inclusion !== false,
              points: (poly.points ?? poly).map((p: any) => ({ latitude: p.lat, longitude: p.lon })),
            }))}
            fenceCircles={plan.fence.circles.map((c: any) => ({ latitude: c.lat, longitude: c.lon, radius: c.radius, inclusion: c.inclusion !== false }))}
            rallyPoints={plan.rally.map((r: any) => ({ latitude: r.lat, longitude: r.lon }))}
            adsbTraffic={(active?.adsb ?? []).map((a) => ({ icao: a.icao, latitude: a.lat, longitude: a.lon, heading: a.heading, callsign: a.callsign }))}
            homePoint={active?.home ? { latitude: active.home.lat, longitude: active.home.lon } : null}
            roiPoint={roiPoint}
            onMapPoint={onMapPoint}
          />
          {active && view === "fly" && (
            <PFD roll={active.roll} pitch={active.pitch} heading={active.heading}
              altitude={convertUnit(active.altRel, "altitude", units)}
              airspeed={convertUnit(active.airspeed, "speed", units)}
              groundspeed={convertUnit(active.groundspeed, "speed", units)}
              altUnit={unitLabel("altitude", units)} speedUnit={unitLabel("speed", units)} />
          )}
          {active && (
            <div className="hgcs-telemetry">
              <div><span>Alt rel</span><b>{formatAltitude(active.altRel, units)}</b></div>
              <div><span>Gnd spd</span><b>{formatSpeed(active.groundspeed, units)}</b></div>
              <div><span>Air spd</span><b>{formatSpeed(active.airspeed, units)}</b></div>
              <div><span>Heading</span><b>{Math.round(active.heading)}°</b></div>
              <div><span>Climb</span><b>{formatSpeed(active.climb, units)}</b></div>
              <div><span>Mode</span><b>{active.mode}</b></div>
            </div>
          )}
        </div>

        <div className="hgcs-side">
          {replay && (
            <div className="hgcs-card">
              <h3>▶ {t(lang, "replay")} — {replay.name} (live vehicles isolated)</h3>
              <div className="hgcs-row">
                <button className="hgcs-btn small primary" onClick={() => {
                  const r = replayRef.current; if (!r) return;
                  if (r.playing) { stopReplayTimer(); syncReplayUi(); }
                  else if (r.idx >= r.msgs.length) { seekReplay(0, true); }
                  else {
                    r.playheadUs = r.msgs[Math.min(r.idx, r.msgs.length - 1)]?.timestampUs ?? r.playheadUs;
                    startReplayTimer();
                  }
                }}>{replay.playing ? t(lang, "pauseReplay") : t(lang, "play")}</button>
                <select className="hgcs-input" value={replay.speed} onChange={(e) => {
                  const r = replayRef.current; if (r) { r.speed = +e.target.value; syncReplayUi(); }
                }}>
                  {[0.5, 1, 2, 4].map((s) => <option key={s} value={s}>{s}×</option>)}
                </select>
                <button className="hgcs-btn small" onClick={exitReplay}>{t(lang, "exitReplay")}</button>
              </div>
              <input className="hgcs-slider" type="range" min={0} max={Math.max(0, replay.total - 1)}
                value={replay.idx} onChange={(e) => seekReplay(+e.target.value)} />
              <div className="hgcs-mono">{replay.idx}/{replay.total} frames · {replaySecs.toFixed(1)}s / {replayTotalSecs.toFixed(1)}s</div>
            </div>
          )}
          <div className="hgcs-card">
            <h3>{t(lang, "connection")} / 連線</h3>
            <div className="hgcs-grid">
              <label className="hgcs-field">Mock count<input type="number" min={1} max={4} value={mockCount} onChange={(e) => setMockCount(+e.target.value)} /></label>
              <label className="hgcs-field">Mock kind
                <select value={mockKind} onChange={(e) => setMockKind(e.target.value as any)}>
                  <option value="copter">Copter</option><option value="fixedwing">Fixed-wing</option>
                </select></label>
              <label className="hgcs-field">Mock autopilot
                <select value={mockAutopilot} onChange={(e) => setMockAutopilot(e.target.value as any)}>
                  <option value="px4">PX4</option><option value="ardupilot">ArduPilot</option>
                </select></label>
              <label className="hgcs-field">Serial baud
                <select value={baud} onChange={(e) => setBaud(+e.target.value)}>
                  {[57600, 115200, 230400, 460800, 921600].map((b) => <option key={b} value={b}>{b}</option>)}
                </select></label>
            </div>
            <div className="hgcs-row">
              <button className="hgcs-btn primary" onClick={() => connectMock(mockCount, mockAutopilot).catch((e) => say(e.message))}>{t(lang, "connectMock")}</button>
              <button className="hgcs-btn" disabled={!api.serialSupported}
                onClick={() => connectSerial(baud).catch((e) => say(`Serial failed: ${e.message}`))}>
                Serial ttyACM…
              </button>
            </div>
            <div style={{ fontSize: 11, opacity: 0.75 }}>
              {api.serialSupported
                ? "Pick a real /dev/ttyACM* / ttyUSB* / COM, or the virtual ttyACM from bridge (UDP/TCP/TTY → virtual TTY). See Settings for bridge commands."
                : "Web Serial unsupported here — use desktop Chrome/Edge for ttyACM; Mock still works."}
            </div>
            {links.map((l) => (
              <div key={l.id} className="hgcs-row">
                <span>{l.name}</span>
                <span className="hgcs-mono">
                  {l.msgRate} msg/s rx={l.rxPackets} crcErr={l.crcErrors}
                  {" "}dropped={l.droppedPackets ?? 0} pkt ({(l.packetLossPercent ?? 0).toFixed(1)}%,
                  {" "}seqGap={l.seqGapEvents ?? 0}, droppedBytes={l.droppedBytes ?? 0})
                </span>
                <button className="hgcs-btn small" onClick={() => disconnectLink(l.id)}>{t(lang, "disconnect")}</button>
              </div>
            ))}
            {notice && <div className="hgcs-notice">{notice}</div>}
          </div>

          {view === "fly" && <FlyPanel api={api} />}
          {view === "plan" && <PlanPanel api={api} editMode={editMode} setEditMode={setEditMode}
            surveyPoints={surveyPoints} setSurveyPoints={setSurveyPoints}
            selectedWp={selectedWp} setSelectedWp={setSelectedWp} />}
          {view === "setup" && <SetupPanel api={api} />}
          {view === "analyze" && <AnalyzePanel api={api} />}
          {view === "settings" && <SettingsPanel api={api} />}
        </div>
      </div>
    </div>
  );
}
