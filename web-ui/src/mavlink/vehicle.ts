/**
 * VehicleState: aggregates the MAVLink stream of one vehicle into the
 * telemetry snapshot the UI renders (QGC Vehicle equivalent, read side).
 *
 * Retained deliberately (not dead code): this is the canonical, tested
 * telemetry aggregator — tests/mavlink/protocol.test.ts drives it against
 * the mock vehicle. App.tsx currently duplicates this logic inline; the
 * integrator should adopt VehicleState (or at least isAutopilotCompid /
 * isAutopilotHeartbeat below) rather than re-deriving it, so heartbeat
 * filtering and heading handling stay correct in one place.
 */
import { messageName } from './codec.ts';
import { modeName } from './modes.ts';
import { isAutopilotCompid, type MavMessage } from './types.ts';

/** True when msg is a HEARTBEAT from the autopilot (not camera/gimbal/GCS). */
export function isAutopilotHeartbeat(msg: MavMessage): boolean {
  return msg.msgid === 0 && isAutopilotCompid(msg.compid);
}

export interface StatusText { severity: number; text: string; timestamp: number }
export interface AdsbVehicle {
  icao: number; callsign: string; lat: number; lon: number; alt: number;
  heading: number; horVelocity: number; verVelocity: number; timestamp: number;
}

export interface Telemetry {
  armed: boolean;
  mode: string;
  customMode: number;
  baseMode: number;
  autopilot: number;
  vehicleType: number;
  systemStatus: number;
  battery: { voltage: number; current: number; remaining: number; consumedMah: number };
  gps: { fixType: number; satellites: number; lat: number; lon: number; alt: number; eph: number; cog: number; vel: number };
  pose: { roll: number; pitch: number; yaw: number; rollspeed: number; pitchspeed: number; yawspeed: number };
  position: {
    lat: number; lon: number; alt: number; relativeAlt: number; heading: number;
    vx: number; vy: number; vz: number; groundspeed: number; airspeed: number; climb: number; throttle: number;
  };
  local: { x: number; y: number; z: number; vx: number; vy: number; vz: number };
  home: { lat: number; lon: number; alt: number } | null;
  statustexts: StatusText[];
  rcChannels: number[];
  rcRssi: number;
  servoOutputs: number[];
  vibration: { x: number; y: number; z: number; clipping: number[] };
  adsb: AdsbVehicle[];
  missionCurrent: number;
  wind: { speed: number; direction: number };
  distanceSensor: { currentDistance: number; minDistance: number; maxDistance: number };
  terrain: { terrainHeight: number; currentHeight: number };
  landedState: number;
  vtolState: number;
}

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' ? v : fallback);
const rad2deg = (r: number): number => (r * 180) / Math.PI;

export class VehicleState {
  sysid: number;
  compid = 1;
  telemetry: Telemetry;
  lastHeartbeat = 0;
  lastMessage = 0;
  messageCounts: Record<string, number> = {};
  private adsbMap = new Map<number, AdsbVehicle>();

  constructor(sysid: number) {
    this.sysid = sysid;
    this.telemetry = {
      armed: false, mode: '', customMode: 0, baseMode: 0, autopilot: 0,
      vehicleType: 0, systemStatus: 0,
      battery: { voltage: 0, current: 0, remaining: -1, consumedMah: 0 },
      gps: { fixType: 0, satellites: 0, lat: 0, lon: 0, alt: 0, eph: 0, cog: 0, vel: 0 },
      pose: { roll: 0, pitch: 0, yaw: 0, rollspeed: 0, pitchspeed: 0, yawspeed: 0 },
      position: { lat: 0, lon: 0, alt: 0, relativeAlt: 0, heading: 0, vx: 0, vy: 0, vz: 0, groundspeed: 0, airspeed: 0, climb: 0, throttle: 0 },
      local: { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
      home: null, statustexts: [], rcChannels: [], rcRssi: 0, servoOutputs: [],
      vibration: { x: 0, y: 0, z: 0, clipping: [0, 0, 0] }, adsb: [],
      missionCurrent: 0, wind: { speed: 0, direction: 0 },
      distanceSensor: { currentDistance: 0, minDistance: 0, maxDistance: 0 },
      terrain: { terrainHeight: 0, currentHeight: 0 }, landedState: 0, vtolState: 0,
    };
  }

  linkLost(now: number = Date.now(), timeoutMs = 5000): boolean {
    return this.lastHeartbeat === 0 || now - this.lastHeartbeat > timeoutMs;
  }

  applyMessage(msg: MavMessage): void {
    const t = this.telemetry;
    const f = msg.fields;
    this.lastMessage = msg.timestamp;
    const name = messageName(msg.msgid);
    this.messageCounts[name] = (this.messageCounts[name] ?? 0) + 1;
    switch (msg.msgid) {
      case 0: // HEARTBEAT
        // Only the autopilot's heartbeat defines vehicle type/mode/armed;
        // camera/gimbal/GCS heartbeats on the same sysid must not clobber
        // them (nor refresh lastHeartbeat / this.compid).
        if (!isAutopilotCompid(msg.compid)) break;
        this.compid = msg.compid;
        this.lastHeartbeat = msg.timestamp;
        t.vehicleType = num(f.type);
        t.autopilot = num(f.autopilot);
        t.baseMode = num(f.base_mode);
        t.customMode = num(f.custom_mode);
        t.systemStatus = num(f.system_status);
        t.armed = (t.baseMode & 128) !== 0;
        t.mode = modeName(t.autopilot, t.customMode, t.vehicleType);
        break;
      case 1: // SYS_STATUS
        t.battery.voltage = num(f.voltage_battery) / 1000;
        t.battery.current = num(f.current_battery) / 100;
        t.battery.remaining = num(f.battery_remaining, -1);
        break;
      case 147: { // BATTERY_STATUS
        const volts = Array.isArray(f.voltages) ? f.voltages : [];
        const sum = volts.filter((v) => v !== 65535).reduce((a, b) => a + b, 0);
        if (sum > 0) t.battery.voltage = sum / 1000;
        t.battery.current = num(f.current_battery) / 100;
        t.battery.remaining = num(f.battery_remaining, -1);
        t.battery.consumedMah = num(f.current_consumed);
        break;
      }
      case 24: // GPS_RAW_INT
        t.gps = {
          fixType: num(f.fix_type), satellites: num(f.satellites_visible),
          lat: num(f.lat) / 1e7, lon: num(f.lon) / 1e7, alt: num(f.alt) / 1000,
          eph: num(f.eph) / 100, cog: num(f.cog) / 100, vel: num(f.vel) / 100,
        };
        break;
      case 30: // ATTITUDE
        t.pose = {
          roll: rad2deg(num(f.roll)), pitch: rad2deg(num(f.pitch)), yaw: rad2deg(num(f.yaw)),
          rollspeed: num(f.rollspeed), pitchspeed: num(f.pitchspeed), yawspeed: num(f.yawspeed),
        };
        break;
      case 33: // GLOBAL_POSITION_INT
        t.position.lat = num(f.lat) / 1e7;
        t.position.lon = num(f.lon) / 1e7;
        t.position.alt = num(f.alt) / 1000;
        t.position.relativeAlt = num(f.relative_alt) / 1000;
        t.position.vx = num(f.vx) / 100;
        t.position.vy = num(f.vy) / 100;
        t.position.vz = num(f.vz) / 100;
        if (num(f.hdg) !== 65535) t.position.heading = num(f.hdg) / 100;
        break;
      case 32: // LOCAL_POSITION_NED
        t.local = { x: num(f.x), y: num(f.y), z: num(f.z), vx: num(f.vx), vy: num(f.vy), vz: num(f.vz) };
        break;
      case 74: // VFR_HUD
        t.position.airspeed = num(f.airspeed);
        t.position.groundspeed = num(f.groundspeed);
        // Heading 0 deg (due north) is a valid heading, not "no data".
        t.position.heading = num(f.heading);
        t.position.throttle = num(f.throttle);
        t.position.climb = num(f.climb);
        break;
      case 242: // HOME_POSITION
        t.home = { lat: num(f.latitude) / 1e7, lon: num(f.longitude) / 1e7, alt: num(f.altitude) / 1000 };
        break;
      case 49: // GPS_GLOBAL_ORIGIN
        if (!t.home) t.home = { lat: num(f.latitude) / 1e7, lon: num(f.longitude) / 1e7, alt: num(f.altitude) / 1000 };
        break;
      case 253: { // STATUSTEXT
        const text = typeof f.text === 'string' ? f.text : '';
        if (text) {
          t.statustexts.push({ severity: num(f.severity, 6), text, timestamp: msg.timestamp });
          if (t.statustexts.length > 100) t.statustexts.splice(0, t.statustexts.length - 100);
        }
        break;
      }
      case 65: { // RC_CHANNELS
        const chans: number[] = [];
        for (let i = 1; i <= 18; i++) chans.push(num(f[`chan${i}_raw`]));
        t.rcChannels = chans;
        t.rcRssi = num(f.rssi);
        break;
      }
      case 36: { // SERVO_OUTPUT_RAW
        const servos: number[] = [];
        for (let i = 1; i <= 16; i++) servos.push(num(f[`servo${i}_raw`]));
        t.servoOutputs = servos;
        break;
      }
      case 241: // VIBRATION
        t.vibration = {
          x: num(f.vibration_x), y: num(f.vibration_y), z: num(f.vibration_z),
          clipping: [num(f.clipping_0), num(f.clipping_1), num(f.clipping_2)],
        };
        break;
      case 246: { // ADSB_VEHICLE
        const icao = num(f.ICAO_address);
        this.adsbMap.set(icao, {
          icao, callsign: typeof f.callsign === 'string' ? f.callsign : '',
          lat: num(f.lat) / 1e7, lon: num(f.lon) / 1e7, alt: num(f.altitude) / 1000,
          heading: num(f.heading) / 100, horVelocity: num(f.hor_velocity) / 100,
          verVelocity: num(f.ver_velocity) / 100, timestamp: msg.timestamp,
        });
        t.adsb = [...this.adsbMap.values()];
        break;
      }
      case 42: // MISSION_CURRENT
        t.missionCurrent = num(f.seq);
        break;
      case 168: // WIND (ardupilotmega)
        t.wind = { speed: num(f.speed), direction: num(f.direction) };
        break;
      case 132: // DISTANCE_SENSOR
        t.distanceSensor = {
          currentDistance: num(f.current_distance) / 100,
          minDistance: num(f.min_distance) / 100,
          maxDistance: num(f.max_distance) / 100,
        };
        break;
      case 136: // TERRAIN_REPORT
        t.terrain = { terrainHeight: num(f.terrain_height), currentHeight: num(f.current_height) };
        break;
      case 245: // EXTENDED_SYS_STATE
        t.vtolState = num(f.vtol_state);
        t.landedState = num(f.landed_state);
        break;
      default:
        break;
    }
  }
}
