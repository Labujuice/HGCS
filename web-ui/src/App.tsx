import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlightMap } from "./components/Map";
import type { Waypoint, MapVehicle } from "./components/Map";
import { PFD } from "./components/PFD";
import { FlyPanel } from "./components/panels/FlyPanel";
import { PlanPanel } from "./components/panels/PlanPanel";
import type { EditMode } from "./components/panels/PlanPanel";
import { SetupPanel } from "./components/panels/SetupPanel";
import { AnalyzePanel } from "./components/panels/AnalyzePanel";
import { SettingsPanel, TILE_SOURCES } from "./components/panels/SettingsPanel";
import type { HGCSApi, VehicleView, LinkView, ParamView, InspectorEntry, LogEntryView, StatusTextView, View } from "./app/api";
import { MAV_CMD } from "./app/api";
import { MavlinkClient } from "./mavlink/protocol";
import { WebSerialTransport, createMemoryPair, isWebSerialSupported } from "./mavlink/transport";
import { MockVehicle } from "./mavlink/mockVehicle";
import { messageName } from "./mavlink/codec";
import { PX4_MODES, APM_COPTER_MODES, decodePx4CustomMode, encodePx4CustomMode, modeName } from "./mavlink/modes";
import { emptyPlan } from "./features/planio";
import type { PlanData, MissionItem } from "./features/planio";
import { loadSettings, saveSettings } from "./features/settings";
import type { AppSettings } from "./features/settings";
import { parseTlog } from "./features/logs";
import { fenceViolation } from "./features/geo";
import { generateLawnmowerPath } from "./utils/surveyGenerator";

// All-frontend HGCS: MAVLink stack + mock vehicle run in the browser.
// Real/virtual ttyACM via Web Serial; UDP/TCP/TTY sources reach the page
// through bridge/hgcs_bridge.py -> virtual ttyACM (browsers have no UDP/TCP).

interface LinkRuntime {
  id: string; name: string; kind: "mock" | "serial"; detail: string;
  client: any; transport: any; mocks: any[]; sysids: Set<number>;
  rx: number; crc: number; rateWindow: number[]; heartbeatTimer?: any;
}

const num = (v: any, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: any) => (typeof v === "string" ? v.replace(/\0.*$/, "") : Array.isArray(v) ? String.fromCharCode(...v.filter((c: number) => c > 0)) : "");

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

export default function App() {
  const [view, setView] = useState<View>("fly");
  const [vehicles, setVehicles] = useState<Record<number, VehicleView>>({});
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

  const linksRef = useRef<Map<string, LinkRuntime>>(new Map());
  const vehiclesRef = useRef(vehicles); vehiclesRef.current = vehicles;
  const activeRef = useRef(activeSysid); activeRef.current = activeSysid;
  const planRef = useRef(plan); planRef.current = plan;
  const tlogRef = useRef<{ on: boolean; chunks: Uint8Array[] }>({ on: false, chunks: [] });
  const logDownloadRef = useRef<{ resolve?: (b: Uint8Array) => void; data: Map<number, Uint8Array>; size: number; id: number } | null>(null);
  const logListRef = useRef<{ resolve?: (l: LogEntryView[]) => void; entries: LogEntryView[] } | null>(null);
  const ftpRef = useRef<{ resolve?: (s: string) => void; chunks: string[] } | null>(null);
  const followWatchRef = useRef<number | null>(null);
  const linkSeq = useRef(0);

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

  const refreshLinks = useCallback(() => {
    setLinks(Array.from(linksRef.current.values()).map((l) => ({
      id: l.id, name: l.name, kind: l.kind, detail: l.detail, connected: true,
      rxPackets: l.rx, crcErrors: l.crc,
      msgRate: l.rateWindow.filter((t) => Date.now() - t < 1000).length,
      sysids: Array.from(l.sysids),
    })));
  }, []);

  // ── Incoming MAVLink ──────────────────────────────────────────────
  const handleMessage = useCallback((link: LinkRuntime, msg: any) => {
    const now = Date.now();
    link.rx++; link.rateWindow.push(now);
    if (link.rateWindow.length > 2000) link.rateWindow = link.rateWindow.slice(-1000);
    const sysid = msg.sysid;
    if (sysid > 0 && sysid !== 255) {
      if (!link.sysids.has(sysid)) {
        link.sysids.add(sysid);
        log(`Vehicle #${sysid} discovered on ${link.name}`);
        try { link.client.requestDataStream?.(sysid, 0, 4); } catch { /* optional */ }
        if (activeRef.current == null) setActiveSysid(sysid);
        setSelectedSysids((prev) => (prev.includes(sysid) ? prev : [...prev, sysid]));
      }
    }
    if (tlogRef.current.on && msg.raw) {
      const ts = new Uint8Array(8);
      const us = BigInt(now) * 1000n;
      for (let i = 0; i < 8; i++) ts[7 - i] = Number((us >> BigInt(i * 8)) & 0xffn);
      tlogRef.current.chunks.push(ts, msg.raw);
    }
    // Inspector
    setInspector((prev) => {
      const perVeh = { ...(prev[sysid] ?? {}) };
      const old = perVeh[msg.msgid];
      const stamps = [...((old as any)?.stamps ?? []), now].filter((t: number) => now - t < 3000);
      perVeh[msg.msgid] = {
        msgid: msg.msgid, name: messageName(msg.msgid) || `MSG_${msg.msgid}`,
        count: (old?.count ?? 0) + 1, rateHz: stamps.length / 3,
        fields: msg.fields, lastMs: now, ...({ stamps } as any),
      };
      return { ...prev, [sysid]: perVeh };
    });

    const f = msg.fields ?? {};
    if (msg.msgid === 253) { // STATUSTEXT
      setStatustexts((prev) => [...prev.slice(-200), { ms: now, severity: num(f.severity), text: str(f.text), sysid }]);
    }
    if (msg.msgid === 126) { // SERIAL_CONTROL (NSH)
      const data: number[] = Array.isArray(f.data) ? f.data : [];
      const text = String.fromCharCode(...data.slice(0, num(f.count, data.length)).filter((c) => c > 0));
      if (text) setNshOutput((prev) => (prev + text).slice(-8000));
    }
    if (msg.msgid === 118 && logListRef.current) { // LOG_ENTRY
      logListRef.current.entries.push({ id: num(f.id), size: num(f.size), timeUtc: num(f.time_utc) });
      if (num(f.num_logs) > 0 && logListRef.current.entries.length >= num(f.num_logs)) {
        logListRef.current.resolve?.(logListRef.current.entries); logListRef.current = null;
      }
    }
    if (msg.msgid === 120 && logDownloadRef.current) { // LOG_DATA
      const d: number[] = Array.isArray(f.data) ? f.data : [];
      logDownloadRef.current.data.set(num(f.ofs), new Uint8Array(d.slice(0, num(f.count, d.length))));
      const got = Array.from(logDownloadRef.current.data.values()).reduce((a, b) => a + b.length, 0);
      if (got >= logDownloadRef.current.size) {
        const out = new Uint8Array(logDownloadRef.current.size);
        for (const [ofs, chunk] of logDownloadRef.current.data) out.set(chunk.subarray(0, Math.max(0, out.length - ofs)), ofs);
        logDownloadRef.current.resolve?.(out); logDownloadRef.current = null;
      }
    }
    if (msg.msgid === 110 && ftpRef.current) { // FILE_TRANSFER_PROTOCOL
      const payload: number[] = Array.isArray(f.payload) ? f.payload : [];
      // MAVLink FTP payload: seq(2) session(1) opcode(1) size(1) req_opcode(1) burst(1) offset(4) data...
      const opcode = payload[3], size = payload[4] ?? 0;
      const data = payload.slice(12, 12 + size);
      ftpRef.current.chunks.push(String.fromCharCode(...data.filter((c) => c > 0)));
      if (opcode === 129 || opcode === 128) { // Ack / Nak (approx: resolve on ack)
        ftpRef.current.resolve?.(ftpRef.current.chunks.join("") || `(FTP opcode ${opcode})`);
        ftpRef.current = null;
      }
    }
    if (sysid === 255 || sysid === 0) return;

    setVehicles((prev) => {
      const v: VehicleView = { ...(prev[sysid] ?? defaultVehicle(sysid, link.name)), linkName: link.name };
      switch (msg.msgid) {
        case 0: { // HEARTBEAT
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
      return { ...prev, [sysid]: v };
    });

    if (sysid === activeRef.current && [33, 74, 30, 1].includes(msg.msgid)) {
      const v = vehiclesRef.current[sysid];
      if (v) setPlotSeries((prev) => {
        const next = { ...prev };
        for (const k of ["altRel", "groundspeed", "batteryVoltage", "roll", "pitch"] as const) {
          next[k] = [...(prev[k] ?? []).slice(-300), { t: now, v: (v as any)[k] ?? 0 }];
        }
        return next;
      });
    }
    // Geofence alert (H2)
    if (msg.msgid === 33) {
      const v = vehiclesRef.current[sysid];
      const fence = planRef.current.fence;
      if (v && (fence.polygons.length || fence.circles.length)) {
        try {
          const check: any = fenceViolation({ lat: v.lat, lon: v.lon } as any, fence as any);
          if (check && (check.violated || check.inside === false)) {
            setStatustexts((prev) => prev[prev.length - 1]?.text.includes("GEOFENCE") ? prev
              : [...prev.slice(-200), { ms: now, severity: 4, text: `GEOFENCE violation vehicle #${sysid}`, sysid }]);
          }
        } catch { /* fence check optional */ }
      }
    }
  }, [log]);

  const registerLink = useCallback((link: LinkRuntime) => {
    linksRef.current.set(link.id, link);
    link.client.onMessage((msg: any) => handleMessage(link, msg));
    // GCS heartbeat 1 Hz
    link.heartbeatTimer = setInterval(() => {
      try { link.client.sendHeartbeat?.(); } catch { /* ignore */ }
      link.crc = link.client.parser?.stats?.crcErrors ?? link.crc;
      refreshLinks();
    }, 1000);
    refreshLinks();
  }, [handleMessage, refreshLinks]);

  // ── Connection ────────────────────────────────────────────────────
  const connectMock = useCallback(async (count: number, autopilot: "px4" | "ardupilot", kind: "copter" | "fixedwing" = mockKind) => {
    const id = `link-${++linkSeq.current}`;
    const [clientEnd, vehicleEnd] = createMemoryPair();
    const client = new MavlinkClient(clientEnd);
    const mocks: any[] = [];
    // Multiple mock vehicles share one endpoint (multi-vehicle on one link,
    // addressed by sysid) — same as several vehicles on one telemetry radio.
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
      client, transport: clientEnd, mocks, sysids: new Set(), rx: 0, crc: 0, rateWindow: [],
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
      client, transport, mocks: [], sysids: new Set(), rx: 0, crc: 0, rateWindow: [],
    };
    registerLink(link);
    try { localStorage.setItem("hgcs-serial-baud", String(baudRate)); } catch { /* ignore */ }
    // Auto-reconnect a previously granted port after unplug/replug (A8).
    let reconnects = 0;
    transport.onClose?.(() => {
      if (!linksRef.current.has(id) || reconnects >= 10) return;
      reconnects++;
      say(`Serial link lost, auto-reconnect attempt ${reconnects} in 2s…`);
      setTimeout(async () => {
        if (!linksRef.current.has(id)) return;
        try { await transport.open(); say("Serial reconnected"); }
        catch { /* next close/error cycle retries via heartbeat watchdog */ }
      }, 2000);
    });
    say(`Serial link opened @${baudRate} (real or virtual ttyACM)`);
  }, [registerLink, say]);

  const disconnectLink = useCallback(async (id: string) => {
    const link = linksRef.current.get(id); if (!link) return;
    clearInterval(link.heartbeatTimer);
    link.mocks.forEach((m) => { try { m.stop(); } catch { /* ignore */ } });
    try { await link.transport.close(); } catch { /* ignore */ }
    linksRef.current.delete(id);
    setVehicles((prev) => {
      const next = { ...prev };
      link.sysids.forEach((s) => delete next[s]);
      return next;
    });
    refreshLinks();
    say(`Disconnected ${link.name}`);
  }, [refreshLinks, say]);

  // ── Command helpers ───────────────────────────────────────────────
  const linkFor = useCallback((sysid: number): LinkRuntime | undefined =>
    Array.from(linksRef.current.values()).find((l) => l.sysids.has(sysid)), []);
  const targets = useCallback((broadcast?: boolean): number[] => {
    if (broadcast && selectedSysids.length) return selectedSysids;
    return activeRef.current != null ? [activeRef.current] : [];
  }, [selectedSysids]);

  const command = useCallback(async (sysid: number, cmd: number, p: number[] = []) => {
    const link = linkFor(sysid);
    if (!link) throw new Error(`No link for vehicle #${sysid}`);
    const params = [...p, 0, 0, 0, 0, 0, 0, 0].slice(0, 7);
    const ack: any = await link.client.sendCommandLong(sysid, cmd, params);
    const result = ack?.fields?.result ?? ack?.result;
    log(`CMD ${cmd} -> #${sysid} ack result=${result ?? "?"}`);
    return ack;
  }, [linkFor, log]);

  const api: HGCSApi = {
    view, setView, vehicles, activeSysid, setActiveSysid,
    selectedSysids, toggleSelected: (id) => setSelectedSysids((p) => p.includes(id) ? p.filter((x) => x !== id) : [...p, id]),
    links, settings, updateSettings, plan, setPlan, params, inspector,
    statustexts, eventLog, notice, nshOutput, followMeOn,
    serialSupported: (() => { try { return isWebSerialSupported(); } catch { return false; } })(),
    connectMock: (count, autopilot) => connectMock(count, autopilot),
    connectSerial, disconnectLink,

    arm: async (armed, broadcast) => { for (const s of targets(broadcast)) await command(s, MAV_CMD.COMPONENT_ARM_DISARM, [armed ? 1 : 0]); say(armed ? "Arm sent" : "Disarm sent"); },
    takeoff: async (alt) => {
      const s = activeRef.current; if (s == null) return;
      const v = vehiclesRef.current[s];
      if (v?.autopilot === 3) { await api.setMode("Guided"); }
      await command(s, MAV_CMD.NAV_TAKEOFF, [0, 0, 0, NaN, v?.lat ?? 0, v?.lon ?? 0, alt]);
      say(`Takeoff to ${alt}m sent`);
    },
    land: async (broadcast) => { for (const s of targets(broadcast)) await command(s, MAV_CMD.NAV_LAND); say("Land sent"); },
    rtl: async (broadcast) => { for (const s of targets(broadcast)) await command(s, MAV_CMD.NAV_RTL); say("RTL sent"); },
    pause: async () => { const s = activeRef.current; if (s != null) await command(s, MAV_CMD.DO_PAUSE_CONTINUE, [0]); say("Pause/Hold sent"); },
    kill: async () => { const s = activeRef.current; if (s != null) await command(s, MAV_CMD.COMPONENT_ARM_DISARM, [0, 21196]); say("KILL sent"); },
    setMode: async (modeNameWanted) => {
      const s = activeRef.current; if (s == null) return;
      const v = vehiclesRef.current[s];
      if (v?.autopilot === 3) {
        const table: any = APM_COPTER_MODES;
        const entry = Array.isArray(table) ? table.find((m: any) => (m.name ?? m) === modeNameWanted) : null;
        const value = entry?.value ?? entry?.mode ?? table?.[modeNameWanted];
        if (value == null) throw new Error(`Unknown ArduPilot mode ${modeNameWanted}`);
        await command(s, MAV_CMD.DO_SET_MODE, [1, value]);
      } else {
        const table: any = PX4_MODES;
        const entry = Array.isArray(table) ? table.find((m: any) => (m.name ?? m) === modeNameWanted) : null;
        if (!entry) throw new Error(`Unknown PX4 mode ${modeNameWanted}`);
        const custom = encodePx4CustomMode(entry.main, entry.sub);
        const { main, sub } = decodePx4CustomMode(custom);
        await command(s, MAV_CMD.DO_SET_MODE, [1, main, sub]);
      }
      say(`Mode -> ${modeNameWanted}`);
    },
    goTo: async (lat, lon, alt) => {
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      await link.client.sendMessage(192 - 192 + 75, { // COMMAND_INT
        target_system: s, target_component: 1, frame: 6, command: MAV_CMD.DO_REPOSITION,
        current: 0, autocontinue: 0, param1: -1, param2: 0, param3: 0, param4: NaN,
        x: Math.round(lat * 1e7), y: Math.round(lon * 1e7), z: alt,
      });
      say(`Go To ${lat.toFixed(5)},${lon.toFixed(5)} @${alt}m`);
    },
    orbit: async (lat, lon, radius, speed, yawBehavior) => {
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      await link.client.sendMessage(75, {
        target_system: s, target_component: 1, frame: 6, command: MAV_CMD.DO_ORBIT,
        current: 0, autocontinue: 0, param1: radius, param2: speed, param3: yawBehavior, param4: 0,
        x: Math.round(lat * 1e7), y: Math.round(lon * 1e7), z: vehiclesRef.current[s]?.altRel ?? 30,
      });
      say(`Orbit r=${radius}m v=${speed}m/s`);
    },
    setRoi: async (lat, lon, alt) => {
      const s = activeRef.current; if (s == null) return;
      setRoiPoint({ latitude: lat, longitude: lon });
      await command(s, MAV_CMD.DO_SET_ROI_LOCATION, [0, 0, 0, 0, lat, lon, alt]);
      say("ROI set");
    },
    clearRoi: async () => { const s = activeRef.current; setRoiPoint(null); if (s != null) await command(s, MAV_CMD.DO_SET_ROI_NONE); },
    changeSpeed: async (speed) => { const s = activeRef.current; if (s != null) await command(s, MAV_CMD.DO_CHANGE_SPEED, [0, speed, -1]); say(`Speed ${speed} m/s`); },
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
      const s = activeRef.current; if (s == null) return;
      const link = linkFor(s); if (!link) return;
      try { link.client.sendMessage(69, { target: s, x, y, z, r, buttons }); } catch { /* ignore */ }
    },
    cameraAction: async (action) => {
      const s = activeRef.current; if (s == null) return;
      if (action === "photo") await command(s, MAV_CMD.IMAGE_START_CAPTURE, [0, 0, 1]);
      else if (action === "video-start") await command(s, MAV_CMD.VIDEO_START_CAPTURE, [0, 0]);
      else await command(s, MAV_CMD.VIDEO_STOP_CAPTURE, [0]);
      say(`Camera ${action}`);
    },
    gimbal: async (pitch, yaw) => {
      const s = activeRef.current; if (s == null) return;
      await command(s, MAV_CMD.DO_GIMBAL_MANAGER_PITCHYAW, [pitch, yaw, NaN, NaN, 0]);
      await command(s, MAV_CMD.DO_MOUNT_CONTROL, [pitch, 0, yaw, 0, 0, 0, 2]);
      say(`Gimbal pitch=${pitch} yaw=${yaw}`);
    },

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
        for (const poly of p.fence.polygons) for (const pt of poly as any[])
          items.push({ command: 5002, frame: 3, lat: pt.lat, lon: pt.lon, alt: 0, param1: poly.length, param2: 0, param3: 0, param4: 0 });
        for (const c of p.fence.circles as any[])
          items.push({ command: 5004, frame: 3, lat: c.lat, lon: c.lon, alt: 0, param1: c.radius, param2: 0, param3: 0, param4: 0 });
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
        let cur: any[] = [];
        for (const i of items) {
          if (i.command === 5004) circles.push({ lat: i.lat, lon: i.lon, radius: i.param1 });
          else { cur.push({ lat: i.lat, lon: i.lon }); if (cur.length >= (i.param1 || 1)) { polys.push(cur); cur = []; } }
        }
        if (cur.length) polys.push(cur);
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
      // MAV_CMD_PREFLIGHT_CALIBRATION params: gyro, mag, ground pressure, RC, accel, airspeed, level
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
      await command(s, 512, [1]); // MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES
      return "Autopilot version requested (see Vehicle summary)";
    },

    listLogs: async () => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      return new Promise<LogEntryView[]>((resolve, reject) => {
        logListRef.current = { resolve, entries: [] };
        link.client.sendMessage(117, { target_system: s, target_component: 1, start: 0, end: 0xffff });
        setTimeout(() => { if (logListRef.current) { const e = logListRef.current.entries; logListRef.current = null; e.length ? resolve(e) : reject(new Error("No LOG_ENTRY response (timeout)")); } }, 5000);
      });
    },
    downloadLog: async (id, size) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      return new Promise<Uint8Array>((resolve, reject) => {
        logDownloadRef.current = { resolve, data: new Map(), size, id };
        link.client.sendMessage(119, { target_system: s, target_component: 1, id, ofs: 0, count: size });
        setTimeout(() => { if (logDownloadRef.current) { logDownloadRef.current = null; reject(new Error("Log download timeout")); } }, 15000);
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
      const bytes = Array.from(new TextEncoder().encode(text));
      const data = [...bytes, ...new Array(Math.max(0, 70 - bytes.length)).fill(0)].slice(0, 70);
      setNshOutput((prev) => prev + text);
      try { link.client.sendMessage(126, { device: 10, flags: 0, timeout: 0, baudrate: 0, count: bytes.length, data }); } catch { /* ignore */ }
    },
    mavftpList: async (path) => {
      const s = activeRef.current; if (s == null) throw new Error("No active vehicle");
      const link = linkFor(s); if (!link) throw new Error("No link");
      // MAVLink FTP ListDirectory opcode=3, payload header 12 bytes + path
      const payload = new Array(251).fill(0);
      payload[3] = 3;
      const pathBytes = Array.from(new TextEncoder().encode(path));
      payload[4] = pathBytes.length;
      pathBytes.forEach((b, i) => { payload[12 + i] = b; });
      return new Promise<string>((resolve, reject) => {
        ftpRef.current = { resolve, chunks: [] };
        link.client.sendMessage(110, { target_network: 0, target_system: s, target_component: 1, payload });
        setTimeout(() => { if (ftpRef.current) { ftpRef.current = null; reject(new Error("MAVFTP timeout (vehicle may not support FTP)")); } }, 6000);
      });
    },
    tlogRecording,
    setTlogRecording: (on) => { tlogRef.current.on = on; if (on) tlogRef.current.chunks = []; setTlogRecordingState(on); say(`tlog recording ${on ? "ON" : "OFF"}`); },
    downloadTlog: () => {
      const blob = new Blob(tlogRef.current.chunks as any, { type: "application/octet-stream" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "hgcs.tlog"; a.click();
      say(`tlog downloaded (${blob.size} bytes)`);
    },
    replayTlog: async (file) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed: any = parseTlog(bytes);
      const msgs = parsed.messages ?? [];
      // Replay through a fresh parser into a virtual vehicle view.
      const { MavlinkParser } = await import("./mavlink/codec");
      const parser = new MavlinkParser();
      const fakeLink: LinkRuntime = { id: "replay", name: "tlog replay", kind: "mock", detail: "", client: {}, transport: {}, mocks: [], sysids: new Set(), rx: 0, crc: 0, rateWindow: [] };
      let count = 0;
      // parseTlog gives offsets when available; fall back to scanning raw packets.
      if (msgs.length && msgs[0].offset != null) {
        for (const m of msgs) {
          const pkt = bytes.subarray(m.offset, m.offset + (m.length ?? 0));
          for (const decoded of parser.push(pkt)) { handleMessage(fakeLink, decoded); count++; }
        }
      } else {
        for (const decoded of parser.push(bytes)) { handleMessage(fakeLink, decoded); count++; }
      }
      return `Replayed tlog: ${count} MAVLink messages (${msgs.length} tlog records)`;
    },
    plotSeries,
  };

  // ── Map adapters ──────────────────────────────────────────────────
  const mapVehicles: Record<number, MapVehicle> = useMemo(() => {
    const out: Record<number, MapVehicle> = {};
    for (const v of Object.values(vehicles)) out[v.sysid] = {
      id: v.sysid, latitude: v.lat, longitude: v.lon, heading: v.heading,
      armed: v.armed, mode: v.mode, altitude: v.altRel,
      autopilot: v.autopilot === 3 ? "ArduPilot" : "PX4",
    };
    return out;
  }, [vehicles]);

  const mapWaypoints: Waypoint[] = useMemo(() => plan.mission
    .filter((i) => i.lat !== 0 || i.command === 20)
    .map((i) => ({
      command: (i.command === 22 ? "TAKEOFF" : i.command === 21 ? "LAND" : i.command === 20 ? "RTL"
        : [17, 18, 19].includes(i.command) ? "LOITER" : "WAYPOINT") as Waypoint["command"],
      latitude: i.lat || (activeSysid != null ? vehicles[activeSysid]?.lat ?? 24.7746 : 24.7746),
      longitude: i.lon || (activeSysid != null ? vehicles[activeSysid]?.lon ?? 121.0446 : 121.0446),
      altitude: i.alt, hold_time: i.param1,
    })), [plan.mission, vehicles, activeSysid]);

  const onMapWaypoints = useCallback((wps: Waypoint[]) => {
    const cmdMap: Record<string, number> = { TAKEOFF: 22, WAYPOINT: 16, LAND: 21, RTL: 20, LOITER: 19 };
    const p = planRef.current;
    // Preserve non-geo items (jump/do) at end; geo items replaced from map.
    const nonGeo = p.mission.filter((i) => i.lat === 0 && i.command !== 20);
    setPlan({
      ...p,
      mission: [...wps.map((w) => ({
        command: cmdMap[w.command], frame: 3, lat: w.latitude, lon: w.longitude,
        alt: w.altitude, param1: w.hold_time ?? 0, param2: 0, param3: 0, param4: 0,
      })) as MissionItem[], ...nonGeo],
    });
  }, [setPlan]);

  const surveyGrid = useMemo(() => {
    if (surveyPoints.length < 3) return [];
    try { return generateLawnmowerPath(surveyPoints, 30, 0); } catch { return []; }
  }, [surveyPoints]);

  const onMapPoint = useCallback((lat: number, lon: number) => {
    const p = planRef.current;
    if (editMode === "fence") {
      const polys = p.fence.polygons.length ? [...p.fence.polygons] : [[]];
      polys[polys.length - 1] = [...polys[polys.length - 1], { lat, lon } as any];
      setPlan({ ...p, fence: { ...p.fence, polygons: polys } });
    } else if (editMode === "rally") {
      setPlan({ ...p, rally: [...p.rally, { lat, lon, alt: 30 } as any] });
    } else if (editMode === "roi") {
      api.setRoi(lat, lon, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode, setPlan]);

  const guidedRef = useRef({ alt: 30, radius: 30, speed: 5 });
  const onGuided = useCallback((action: "go_to" | "orbit", lat: number, lon: number) => {
    const g = (window as any).__hgcsGuided ?? guidedRef.current;
    if (action === "go_to") api.goTo(lat, lon, g.alt ?? 30);
    else api.orbit(lat, lon, g.radius ?? 30, g.speed ?? 5, 0);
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
      view, vehicles, activeSysid, links, plan, notice,
      vehicleCount: Object.keys(vehicles).length,
    };
  }, [view, vehicles, activeSysid, links, plan, notice]);

  const active = activeSysid != null ? vehicles[activeSysid] : undefined;
  const tile = (settings as any).mapSource === "custom"
    ? { url: (settings as any).customTileUrl || TILE_SOURCES.satellite.url, attribution: "custom" }
    : TILE_SOURCES[(settings as any).mapSource] ?? TILE_SOURCES.satellite;
  const linkLost = active ? Date.now() - active.lastHeartbeatMs > 3000 : false;

  return (
    <div className="hgcs-root">
      <div className="hgcs-topbar">
        <div className="hgcs-logo">HGCS<small>HTML GROUND CONTROL · ALL-FRONTEND</small></div>
        <nav className="hgcs-nav">
          {(["fly", "plan", "setup", "analyze", "settings"] as View[]).map((v) => (
            <button key={v} className={view === v ? "active" : ""} onClick={() => setView(v)}>
              {v === "fly" ? "Fly" : v === "plan" ? "Plan" : v === "setup" ? "Setup" : v === "analyze" ? "Analyze" : "Settings"}
            </button>
          ))}
        </nav>
        <div className="hgcs-status">
          {active ? <>
            <span>#{active.sysid} {active.autopilot === 3 ? "ArduPilot" : "PX4"}</span>
            <span className={active.armed ? "bad" : "ok"}>{active.armed ? "ARMED" : "DISARMED"}</span>
            <span>{active.mode}</span>
            <span>🔋{active.batteryPercent}% {active.batteryVoltage.toFixed(1)}V</span>
            <span>GPS fix{active.gpsFix} · {active.gpsSats} sats</span>
            <span className={linkLost ? "bad" : "ok"}>{linkLost ? "LINK LOST" : "LINK OK"}</span>
          </> : <span className="warn-t">No vehicle — connect Mock or Serial ttyACM</span>}
        </div>
      </div>

      <div className="hgcs-main">
        <div className="hgcs-mapwrap">
          <FlightMap
            vehicles={mapVehicles}
            activeVehicleId={activeSysid}
            waypoints={mapWaypoints}
            selectedWpIndex={selectedWp}
            onWaypointsChange={onMapWaypoints}
            onSelectWp={setSelectedWp}
            isFlyView={view === "fly"}
            onMapGuidedAction={onGuided}
            editMode={view === "plan" ? editMode : "none"}
            surveyPolygonPoints={surveyPoints}
            onSurveyPointsChange={setSurveyPoints}
            surveyGridPoints={surveyGrid}
            tileUrl={tile.url}
            tileAttribution={tile.attribution}
            fencePolygons={plan.fence.polygons.map((poly: any) => poly.map((p: any) => ({ latitude: p.lat, longitude: p.lon })))}
            fenceCircles={plan.fence.circles.map((c: any) => ({ latitude: c.lat, longitude: c.lon, radius: c.radius }))}
            rallyPoints={plan.rally.map((r: any) => ({ latitude: r.lat, longitude: r.lon }))}
            adsbTraffic={(active?.adsb ?? []).map((a) => ({ icao: a.icao, latitude: a.lat, longitude: a.lon, heading: a.heading, callsign: a.callsign }))}
            homePoint={active?.home ? { latitude: active.home.lat, longitude: active.home.lon } : null}
            roiPoint={roiPoint}
            onMapPoint={onMapPoint}
          />
          {active && view === "fly" && (
            <PFD roll={active.roll} pitch={active.pitch} heading={active.heading}
              altitude={active.altRel} airspeed={active.airspeed} groundspeed={active.groundspeed} />
          )}
          {active && (
            <div className="hgcs-telemetry">
              <div><span>Alt rel</span><b>{active.altRel.toFixed(1)}m</b></div>
              <div><span>Gnd spd</span><b>{active.groundspeed.toFixed(1)}</b></div>
              <div><span>Air spd</span><b>{active.airspeed.toFixed(1)}</b></div>
              <div><span>Heading</span><b>{Math.round(active.heading)}°</b></div>
              <div><span>Climb</span><b>{active.climb.toFixed(1)}</b></div>
              <div><span>Mode</span><b>{active.mode}</b></div>
            </div>
          )}
        </div>

        <div className="hgcs-side">
          <div className="hgcs-card">
            <h3>Connection / 連線</h3>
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
              <button className="hgcs-btn primary" onClick={() => connectMock(mockCount, mockAutopilot).catch((e) => say(e.message))}>Connect Mock</button>
              <button className="hgcs-btn" disabled={!api.serialSupported}
                onClick={() => connectSerial(baud).catch((e) => say(`Serial failed: ${e.message}`))}>
                Serial ttyACM…
              </button>
            </div>
            <div style={{ fontSize: 11, color: "#94a3b8" }}>
              {api.serialSupported
                ? "Pick a real /dev/ttyACM* / ttyUSB* / COM, or the virtual ttyACM from bridge (UDP/TCP/TTY → virtual TTY). See Settings for bridge commands."
                : "Web Serial unsupported here — use desktop Chrome/Edge for ttyACM; Mock still works."}
            </div>
            {links.map((l) => (
              <div key={l.id} className="hgcs-row">
                <span>{l.name}</span><span className="hgcs-mono">{l.msgRate} msg/s rx={l.rxPackets} crcErr={l.crcErrors}</span>
                <button className="hgcs-btn small" onClick={() => disconnectLink(l.id)}>Disconnect</button>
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
