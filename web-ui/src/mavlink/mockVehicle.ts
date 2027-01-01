/**
 * MockVehicle: a simulated flight controller on one Transport endpoint.
 * Speaks enough MAVLink for the whole QGC-parity UI to be developed and
 * tested without hardware: telemetry streams, COMMAND_LONG/INT, mission
 * upload/download/clear (mission/fence/rally), parameters, logs, NSH over
 * SERIAL_CONTROL, basic MAVLink FTP, STATUSTEXT events, and simple flight
 * dynamics (arm -> takeoff -> waypoint/reposition/orbit/loiter -> land/RTL).
 *
 * Two dynamics models, mirroring PX4 SIH targets:
 *  - 'copter'    (sihsim_quadx):    hovers, vertical takeoff/land, orbit.
 *  - 'fixedwing' (sihsim_airplane): cannot hover; keeps a minimum airspeed,
 *    turns with bank angle / finite turn radius, loiters in a circle, and
 *    lands on a descending approach instead of dropping vertically.
 * Two instances (sysid 1 and 2) can run side by side on separate links.
 */
import { MavlinkParser, encodeMessage } from './codec.ts';
import { MESSAGE_IDS } from './messages.ts';
import { apmModeName, decodePx4CustomMode, encodePx4CustomMode, px4ModeName } from './modes.ts';
import type { MavFields, MavMessage, Transport } from './types.ts';
import { MAV_CMD, MAV_RESULT } from './types.ts';

export type VehicleKind = 'copter' | 'fixedwing';

export interface MockVehicleOptions {
  sysid?: number;
  compid?: number;
  vehicleKind?: VehicleKind;
  autopilot?: 'px4' | 'ardupilot';
  vehicleType?: number;
  homeLat?: number;
  homeLon?: number;
  homeAlt?: number; // MSL metres
  intervalMs?: number; // dynamics/telemetry tick (default 100)
  timeScale?: number; // simulation speed multiplier (default 1; tests/demo fast-forward)
}

export interface MockParam { name: string; value: number; type: number }
export interface MockMissionItem {
  seq: number; command: number; frame: number; current: number; autocontinue: number;
  param1: number; param2: number; param3: number; param4: number;
  x: number; y: number; z: number; missionType: number;
}

const DEG = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const wrapDeg = (d: number): number => ((d % 360) + 360) % 360;
function angleDiffDeg(target: number, current: number): number {
  let d = wrapDeg(target - current);
  if (d > 180) d -= 360;
  return d;
}

/** ~44 PX4-flavoured parameters (name, value, MAV_PARAM_TYPE). */
function defaultParams(sysid: number, kind: VehicleKind): MockParam[] {
  const R = 9; const I = 6; // REAL32 / INT32
  const base: [string, number, number][] = [
    ['SYS_AUTOSTART', kind === 'fixedwing' ? 2100 : 4001, I],
    ['MAV_SYS_ID', sysid, I], ['MAV_COMP_ID', 1, I], ['COM_RC_IN_MODE', 0, I],
    ['NAV_RCL_ACT', 2, I], ['NAV_DLL_ACT', 0, I], ['RTL_RETURN_ALT', 60, R],
    ['RTL_DESCEND_ALT', 30, R], ['RTL_LAND_DELAY', 0, R], ['MIS_TAKEOFF_ALT', 2.5, R],
    ['MPC_XY_VEL_MAX', 12, R], ['MPC_Z_VEL_MAX_UP', 3, R], ['MPC_Z_VEL_MAX_DN', 1.5, R],
    ['MPC_TKO_SPEED', 1.5, R], ['MPC_LAND_SPEED', 0.7, R], ['MPC_MAN_TILT_MAX', 35, R],
    ['BAT_N_CELLS', 4, I], ['BAT_V_CHARGED', 4.2, R], ['BAT_V_EMPTY', 3.5, R],
    ['BAT_CAPACITY', 5000, R], ['GPS_1_CONFIG', 1, I], ['EKF2_GPS_CTRL', 7, I],
    ['EKF2_HGT_REF', 1, I], ['CAL_MAG0_ID', 12345, I], ['CAL_GYRO0_ID', 6789, I],
    ['CAL_ACC0_ID', 1011, I], ['RC_MAP_THROTTLE', 3, I], ['RC_MAP_ROLL', 1, I],
    ['RC_MAP_PITCH', 2, I], ['RC_MAP_YAW', 4, I], ['COM_ARM_WO_GPS', 0, I],
    ['COM_DISARM_PRFLT', 10, R], ['GF_ACTION', 2, I], ['GF_MAX_HOR_DIST', 0, R],
    ['GF_MAX_VER_DIST', 0, R], ['NAV_ACC_RAD', 2, R], ['MIS_YAW_ERR', 12, R],
    ['PWM_MAIN_FUNC1', 101, I], ['PWM_MAIN_FUNC2', 102, I], ['PWM_MAIN_FUNC3', 103, I],
    ['PWM_MAIN_FUNC4', 104, I], ['SDLOG_MODE', 0, I], ['IMU_GYRO_RATEMAX', 400, I],
    ['FW_AIRSPD_MIN', 10, R], ['FW_AIRSPD_TRIM', 15, R], ['FW_AIRSPD_MAX', 20, R],
    ['FW_LND_ANG', 8, R], ['FW_THR_CRUISE', 0.6, R],
  ];
  return base.map(([name, value, type]) => ({ name, value, type }));
}

export class MockVehicle {
  readonly sysid: number;
  readonly compid: number;
  readonly vehicleKind: VehicleKind;
  readonly autopilot: 'px4' | 'ardupilot';
  readonly vehicleType: number;
  params: MockParam[];
  missions = new Map<number, MockMissionItem[]>([[0, []], [1, []], [2, []]]);

  state = {
    armed: false,
    mode: 'Position',
    customMode: encodePx4CustomMode(3, 0),
    lat: 0, lon: 0, alt: 0, // alt = metres above home
    heading: 0, airspeed: 0, groundspeed: 0, climb: 0,
    roll: 0, pitch: 0, throttle: 0,
    batteryVoltage: 16.4, batteryRemaining: 96,
    missionCurrent: 0, landed: true,
    targetLat: 0, targetLon: 0, targetAlt: 0,
    roiLat: 0, roiLon: 0, roiAlt: 0, hasRoi: false,
    cruiseSpeed: 5, cameraCapturing: false, videoStreaming: false,
    motorTest: null as null | { motor: number; throttle: number },
    killed: false,
  };

  private transport: Transport;
  private parser = new MavlinkParser();
  private seq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickCount = 0;
  private bootMs = Date.now();
  private intervalMs: number;
  private timeScale: number;
  private homeLat: number;
  private homeLon: number;
  private homeAlt: number;
  private upload: { missionType: number; count: number; items: Map<number, MockMissionItem> } | null = null;
  private behavior: 'idle' | 'takeoff' | 'goto' | 'mission' | 'loiter' | 'orbit' | 'land' | 'rtl' | 'pause' = 'idle';
  private orbitRadius = 30;
  private orbitCenter = { lat: 0, lon: 0 };
  private loiterCenter = { lat: 0, lon: 0 };
  private loiterRadius = 60;
  private logs = [
    { id: 1, size: 184320, timeUtc: 1767225600 },
    { id: 2, size: 96256, timeUtc: 1767312000 },
    { id: 3, size: 245760, timeUtc: 1767398400 },
  ];
  private nshBuffer = '';
  private manual = { x: 0, y: 0, z: 0, r: 0 };
  private streamRates = new Map<number, number>();
  private ftpSeq = 0;
  private ftpSessions = new Map<number, { path: string; size: number }>();
  private ftpNextSession = 1;

  constructor(transport: Transport, options: MockVehicleOptions = {}) {
    this.transport = transport;
    this.sysid = options.sysid ?? 1;
    this.compid = options.compid ?? 1;
    this.vehicleKind = options.vehicleKind ?? 'copter';
    this.autopilot = options.autopilot ?? 'px4';
    this.vehicleType = options.vehicleType ?? (this.vehicleKind === 'fixedwing' ? 1 : 2);
    this.homeLat = options.homeLat ?? 24.7739;
    this.homeLon = options.homeLon ?? 120.9876;
    this.homeAlt = options.homeAlt ?? 30;
    this.intervalMs = options.intervalMs ?? 100;
    this.timeScale = options.timeScale ?? 1;
    this.params = defaultParams(this.sysid, this.vehicleKind);
    this.state.lat = this.homeLat;
    this.state.lon = this.homeLon;
    this.state.targetLat = this.homeLat;
    this.state.targetLon = this.homeLon;
    if (this.vehicleKind === 'fixedwing') this.state.cruiseSpeed = 15;
    if (this.autopilot === 'ardupilot') {
      this.state.customMode = this.vehicleKind === 'fixedwing' ? 0 : 0;
      this.state.mode = apmModeName(0, this.vehicleType);
    }
    transport.onData((data) => {
      for (const msg of this.parser.push(data)) this.handle(msg);
    });
  }

  async start(): Promise<void> {
    await this.transport.open().catch(() => { /* memory pairs tolerate this */ });
    if (this.timer) return;
    this.bootMs = Date.now();
    this.sendHeartbeat();
    this.sendStatusText(6, `MockVehicle sysid ${this.sysid} (${this.vehicleKind}/${this.autopilot}) ready`);
    this.timer = setInterval(() => this.tick(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- sending helpers -----------------------------------------------------
  private send(msgid: number, fields: MavFields): void {
    const frame = encodeMessage(msgid, fields, this.sysid, this.compid, this.seq, 2);
    this.seq = (this.seq + 1) & 0xff;
    void this.transport.send(frame).catch(() => { /* peer closed */ });
  }

  sendStatusText(severity: number, text: string): void {
    this.send(MESSAGE_IDS.STATUSTEXT, { severity, text: text.slice(0, 50), id: 0, chunk_seq: 0 });
  }

  private sendHeartbeat(): void {
    const baseMode = 1 | 4 | 8 | 16 | 64 | (this.state.armed ? 128 : 0);
    this.send(MESSAGE_IDS.HEARTBEAT, {
      type: this.vehicleType,
      autopilot: this.autopilot === 'px4' ? 12 : 3,
      base_mode: baseMode,
      custom_mode: this.state.customMode,
      system_status: this.state.armed ? 4 : 3,
      mavlink_version: 3,
    });
  }

  private ack(command: number, result: number, targetSys = 255): void {
    this.send(MESSAGE_IDS.COMMAND_ACK, {
      command, result, progress: 255, result_param2: 0,
      target_system: targetSys, target_component: 190,
    });
  }

  private setModePx4(main: number, sub: number): void {
    this.state.customMode = encodePx4CustomMode(main, sub);
    this.state.mode = px4ModeName(this.state.customMode);
    this.sendStatusText(6, `Mode: ${this.state.mode}`);
    this.sendHeartbeat();
  }

  private setModeApm(mode: number): void {
    this.state.customMode = mode;
    this.state.mode = apmModeName(mode, this.vehicleType);
    this.sendStatusText(6, `Mode: ${this.state.mode}`);
    this.sendHeartbeat();
  }

  /** Set mode from a name in the active autopilot's table (UI/test helper). */
  setModeByName(name: string): boolean {
    if (this.autopilot === 'px4') {
      const table: Record<string, [number, number]> = {
        Manual: [1, 0], Altitude: [2, 0], Position: [3, 0], Acro: [5, 0],
        Offboard: [6, 0], Stabilized: [7, 0], Takeoff: [4, 2], Hold: [4, 3],
        Mission: [4, 4], Return: [4, 5], Land: [4, 6],
      };
      const hit = table[name];
      if (!hit) return false;
      this.setModePx4(hit[0], hit[1]);
      return true;
    }
    return false;
  }

  // ---- dynamics ------------------------------------------------------------
  private offsetMeters(lat: number, lon: number): { north: number; east: number } {
    return {
      north: (lat - this.state.lat) * 111320,
      east: (lon - this.state.lon) * 111320 * Math.cos(this.state.lat * DEG),
    };
  }

  private moveBy(north: number, east: number): void {
    this.state.lat += north / 111320;
    this.state.lon += east / (111320 * Math.cos(this.state.lat * DEG));
  }

  private distanceTo(lat: number, lon: number): number {
    const o = this.offsetMeters(lat, lon);
    return Math.hypot(o.north, o.east);
  }

  private bearingTo(lat: number, lon: number): number {
    const o = this.offsetMeters(lat, lon);
    return wrapDeg(Math.atan2(o.east, o.north) / DEG);
  }

  private tick(): void {
    this.tickCount++;
    const dt = (this.intervalMs / 1000) * this.timeScale;
    this.stepDynamics(dt);
    const t = this.tickCount;
    // Attitude/position at tick rate, heartbeat 2 Hz, slow streams 1 Hz
    // (scaled to the configured tick so tests can run faster).
    this.sendAttitude();
    this.sendGlobalPosition();
    if (t % Math.max(1, Math.round(500 / this.intervalMs)) === 0) this.sendHeartbeat();
    if (t % Math.max(1, Math.round(1000 / this.intervalMs)) === 0) {
      this.sendSysStatus();
      this.sendGps();
      this.sendVfrHud();
      this.sendBattery();
      this.sendRcChannels();
      this.sendServoOutputs();
      this.sendVibration();
      this.sendHome();
      this.sendExtendedSysState();
      this.sendLocalPosition();
      this.sendScaledImu();
    }
  }

  private stepDynamics(dt: number): void {
    const s = this.state;
    const fw = this.vehicleKind === 'fixedwing';
    if (!s.armed || s.killed) {
      s.airspeed = 0; s.groundspeed = 0; s.climb = 0; s.throttle = 0;
      s.roll *= 0.9; s.pitch *= 0.9;
      return;
    }
    s.batteryRemaining = Math.max(0, s.batteryRemaining - dt * 0.01);
    s.batteryVoltage = 13.2 + (s.batteryRemaining / 100) * 3.4;

    // Desired heading / speed / altitude from the current behaviour.
    let desiredHeading: number | null = null;
    let desiredAlt = s.targetAlt;
    let desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : 0;
    let verticalRate = 0;

    switch (this.behavior) {
      case 'takeoff': {
        desiredAlt = s.targetAlt;
        if (fw) {
          // Rolling takeoff: accelerate, climb out while moving forward.
          desiredSpeed = Math.max(15, s.cruiseSpeed);
          verticalRate = s.airspeed > 10 ? 2.5 : 0;
          if (s.alt >= desiredAlt - 0.5) this.enterLoiter();
        } else {
          desiredSpeed = 0;
          verticalRate = 2.0;
          if (s.alt >= desiredAlt - 0.2) { this.behavior = 'pause'; }
        }
        break;
      }
      case 'goto': {
        const dist = this.distanceTo(s.targetLat, s.targetLon);
        desiredHeading = this.bearingTo(s.targetLat, s.targetLon);
        desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : clamp(dist * 0.5, 0.5, s.cruiseSpeed);
        if (!fw && dist < 1.5) { this.behavior = 'pause'; desiredSpeed = 0; }
        if (fw && dist < 25) this.enterLoiter();
        break;
      }
      case 'mission': {
        const items = this.missions.get(0) ?? [];
        const item = items[s.missionCurrent];
        if (!item) { this.enterLoiter(); break; }
        if (item.command === MAV_CMD.NAV_TAKEOFF) {
          desiredAlt = item.z > 0 ? item.z : 15;
          desiredSpeed = fw ? Math.max(15, s.cruiseSpeed) : 0;
          verticalRate = fw ? (s.airspeed > 10 ? 2.5 : 0) : 2.0;
          if (s.alt >= desiredAlt - 0.5) this.reachMissionItem();
          break;
        }
        if (item.command === MAV_CMD.NAV_LAND || item.command === MAV_CMD.NAV_VTOL_LAND) {
          this.behavior = 'land';
          s.targetLat = item.x / 1e7; s.targetLon = item.y / 1e7;
          break;
        }
        if (item.command === MAV_CMD.NAV_RETURN_TO_LAUNCH) { this.behavior = 'rtl'; break; }
        if (item.command === MAV_CMD.NAV_LOITER_UNLIM || item.command === MAV_CMD.NAV_LOITER_TIME
          || item.command === MAV_CMD.NAV_LOITER_TURNS) {
          s.targetAlt = item.z > 0 ? item.z : s.alt;
          this.loiterCenter = { lat: item.x / 1e7, lon: item.y / 1e7 };
          this.loiterRadius = item.param3 > 10 ? item.param3 : 60;
          this.behavior = 'loiter';
          this.reachMissionItem(false);
          break;
        }
        // Waypoint-like items (NAV_WAYPOINT and friends).
        const lat = item.x / 1e7; const lon = item.y / 1e7;
        desiredAlt = item.z > 0 ? item.z : s.alt;
        s.targetAlt = desiredAlt;
        const dist = this.distanceTo(lat, lon);
        desiredHeading = this.bearingTo(lat, lon);
        desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : clamp(dist * 0.5, 0.5, s.cruiseSpeed);
        const accept = fw ? 30 : Math.max(2, item.param2 || 2);
        if (dist < accept) this.reachMissionItem();
        break;
      }
      case 'loiter': {
        // Circle the loiter centre (both kinds; copter may also just hover
        // when the radius is tiny, FW always flies the circle).
        desiredAlt = s.targetAlt;
        desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : Math.min(4, s.cruiseSpeed);
        const distC = this.distanceTo(this.loiterCenter.lat, this.loiterCenter.lon);
        const bearingC = this.bearingTo(this.loiterCenter.lat, this.loiterCenter.lon);
        // Tangent heading, biased in/out to hold the radius.
        const radialError = clamp((distC - this.loiterRadius) / this.loiterRadius, -1, 1);
        desiredHeading = wrapDeg(bearingC + 90 - radialError * 45);
        break;
      }
      case 'orbit': {
        desiredAlt = s.targetAlt;
        desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : clamp(this.orbitRadius * 0.2, 1, s.cruiseSpeed);
        const distC = this.distanceTo(this.orbitCenter.lat, this.orbitCenter.lon);
        const bearingC = this.bearingTo(this.orbitCenter.lat, this.orbitCenter.lon);
        const radialError = clamp((distC - this.orbitRadius) / this.orbitRadius, -1, 1);
        desiredHeading = wrapDeg(bearingC + 90 - radialError * 45);
        break;
      }
      case 'rtl': {
        desiredAlt = Math.max(s.alt, 30);
        s.targetAlt = desiredAlt;
        const dist = this.distanceTo(this.homeLat, this.homeLon);
        desiredHeading = this.bearingTo(this.homeLat, this.homeLon);
        desiredSpeed = fw ? Math.max(12, s.cruiseSpeed) : clamp(dist * 0.5, 0.5, s.cruiseSpeed);
        if (dist < (fw ? 40 : 2)) {
          if (fw) { this.loiterCenter = { lat: this.homeLat, lon: this.homeLon }; this.loiterRadius = 60; this.behavior = 'loiter'; }
          else this.behavior = 'land';
        }
        break;
      }
      case 'land': {
        desiredAlt = 0;
        if (fw) {
          // Approach: keep flying forward toward the landing point while
          // descending on a glide slope; flare/touchdown near the point.
          desiredSpeed = Math.max(11, s.cruiseSpeed * 0.85);
          desiredHeading = this.bearingTo(s.targetLat, s.targetLon);
          const dist = this.distanceTo(s.targetLat, s.targetLon);
          verticalRate = -clamp(s.alt / Math.max(5, dist / desiredSpeed), 1.2, 3.5);
          if (s.alt <= 0.05) this.touchdown();
        } else {
          const dist = this.distanceTo(s.targetLat, s.targetLon);
          desiredHeading = this.bearingTo(s.targetLat, s.targetLon);
          desiredSpeed = dist > 2 ? clamp(dist * 0.4, 0.5, 3) : 0;
          verticalRate = dist > 2 ? 0 : -1.2;
          if (s.alt <= 0.02 && dist <= 3) this.touchdown();
        }
        break;
      }
      case 'pause':
      case 'idle':
      default: {
        if (fw && !s.landed) {
          // A fixed wing cannot hover: holding means circling.
          this.enterLoiter();
        } else {
          desiredSpeed = 0;
          desiredAlt = s.alt;
        }
        break;
      }
    }

    // Altitude control (unless a behaviour set an explicit vertical rate).
    if (verticalRate === 0 && this.behavior !== 'land') {
      verticalRate = clamp((desiredAlt - s.alt) * 0.6, fw ? -2.5 : -1.5, fw ? 3 : 2.5);
      if (Math.abs(desiredAlt - s.alt) < 0.1) verticalRate = 0;
    }
    if (s.landed && this.behavior !== 'takeoff' && this.behavior !== 'mission') verticalRate = 0;
    s.climb = verticalRate;
    s.alt = Math.max(0, s.alt + verticalRate * dt);
    if (s.alt > 0.1) s.landed = false;
    s.pitch = clamp(verticalRate * 3, -12, 15);

    // Heading control: FW turn rate limited by bank (finite turn radius),
    // copter can yaw in place.
    if (desiredHeading !== null) {
      const err = angleDiffDeg(desiredHeading, s.heading);
      const maxTurnRate = fw ? 18 : 60; // deg/s
      const turn = clamp(err * 1.2, -maxTurnRate, maxTurnRate) * dt;
      s.heading = wrapDeg(s.heading + turn);
      s.roll = fw ? clamp((turn / Math.max(dt, 0.01)) * 1.6, -45, 45) : clamp(err * 0.3, -20, 20);
    } else if (fw && !s.landed) {
      s.roll *= 0.95;
    } else {
      s.roll = Math.sin(Date.now() / 900) * 1.5;
    }
    if (s.hasRoi && !fw) {
      s.heading = this.bearingTo(s.roiLat, s.roiLon);
    }

    // Speed control: FW never drops below stall-ish minimum while airborne.
    const minSpeed = fw && !s.landed ? 11 : 0;
    const targetSpeed = Math.max(desiredSpeed, minSpeed);
    const accel = fw ? 4 : 6;
    s.airspeed += clamp(targetSpeed - s.airspeed, -accel * dt, accel * dt);
    if (s.landed && this.behavior !== 'takeoff' && this.behavior !== 'mission') s.airspeed = 0;
    s.groundspeed = s.airspeed;
    s.throttle = s.armed ? clamp(35 + s.airspeed * 2 + Math.max(0, verticalRate) * 8, 0, 100) : 0;

    const dist = s.groundspeed * dt;
    if (dist > 0) {
      this.moveBy(Math.cos(s.heading * DEG) * dist, Math.sin(s.heading * DEG) * dist);
    }
  }

  private enterLoiter(): void {
    const s = this.state;
    this.loiterCenter = { lat: s.targetLat || s.lat, lon: s.targetLon || s.lon };
    if (this.distanceTo(this.loiterCenter.lat, this.loiterCenter.lon) < 5) {
      // Centre the circle ahead so a FW does not need an instant 180 turn.
      const ahead = this.vehicleKind === 'fixedwing' ? 60 : 0;
      this.loiterCenter = {
        lat: s.lat + (Math.cos(s.heading * DEG) * ahead) / 111320,
        lon: s.lon + (Math.sin(s.heading * DEG) * ahead) / (111320 * Math.cos(s.lat * DEG)),
      };
    }
    this.loiterRadius = this.vehicleKind === 'fixedwing' ? 60 : 30;
    if (s.targetAlt <= 0) s.targetAlt = Math.max(s.alt, 20);
    this.behavior = 'loiter';
    if (this.autopilot === 'px4') this.setModePx4(4, 3);
  }

  private touchdown(): void {
    const s = this.state;
    s.alt = 0; s.landed = true; s.airspeed = 0; s.groundspeed = 0; s.climb = 0;
    this.behavior = 'idle';
    this.sendStatusText(6, 'Landed');
    if (this.autopilot === 'px4') this.setModePx4(3, 0);
    // Auto-disarm shortly after landing, like PX4.
    s.armed = false;
    this.sendHeartbeat();
  }

  private reachMissionItem(advance = true): void {
    const s = this.state;
    this.send(MESSAGE_IDS.MISSION_ITEM_REACHED, { seq: s.missionCurrent });
    const items = this.missions.get(0) ?? [];
    if (advance) {
      if (s.missionCurrent + 1 < items.length) {
        s.missionCurrent++;
        this.send(MESSAGE_IDS.MISSION_CURRENT, { seq: s.missionCurrent, total: items.length });
      } else {
        this.sendStatusText(6, 'Mission complete');
        this.enterLoiter();
      }
    }
  }

  // ---- telemetry streams ---------------------------------------------------
  private bootMsNow(): number { return Date.now() - this.bootMs; }

  private sendAttitude(): void {
    const s = this.state;
    this.send(MESSAGE_IDS.ATTITUDE, {
      time_boot_ms: this.bootMsNow(),
      roll: s.roll * DEG, pitch: s.pitch * DEG,
      yaw: (s.heading > 180 ? s.heading - 360 : s.heading) * DEG,
      rollspeed: 0, pitchspeed: 0, yawspeed: 0,
    });
  }

  private sendGlobalPosition(): void {
    const s = this.state;
    this.send(MESSAGE_IDS.GLOBAL_POSITION_INT, {
      time_boot_ms: this.bootMsNow(),
      lat: Math.round(s.lat * 1e7), lon: Math.round(s.lon * 1e7),
      alt: Math.round((this.homeAlt + s.alt) * 1000),
      relative_alt: Math.round(s.alt * 1000),
      vx: Math.round(Math.cos(s.heading * DEG) * s.groundspeed * 100),
      vy: Math.round(Math.sin(s.heading * DEG) * s.groundspeed * 100),
      vz: Math.round(-s.climb * 100),
      hdg: Math.round(wrapDeg(s.heading) * 100) % 36000,
    });
  }

  private sendLocalPosition(): void {
    const s = this.state;
    const north = (s.lat - this.homeLat) * 111320;
    const east = (s.lon - this.homeLon) * 111320 * Math.cos(this.homeLat * DEG);
    this.send(MESSAGE_IDS.LOCAL_POSITION_NED, {
      time_boot_ms: this.bootMsNow(), x: north, y: east, z: -s.alt,
      vx: Math.cos(s.heading * DEG) * s.groundspeed,
      vy: Math.sin(s.heading * DEG) * s.groundspeed, vz: -s.climb,
    });
  }

  private sendSysStatus(): void {
    const s = this.state;
    this.send(MESSAGE_IDS.SYS_STATUS, {
      onboard_control_sensors_present: 0x07ffffff,
      onboard_control_sensors_enabled: 0x07ffffff,
      onboard_control_sensors_health: 0x07ffffff,
      load: 320, voltage_battery: Math.round(s.batteryVoltage * 1000),
      current_battery: s.armed ? 1250 : 85,
      drop_rate_comm: 0, errors_comm: 0,
      errors_count1: 0, errors_count2: 0, errors_count3: 0, errors_count4: 0,
      battery_remaining: Math.round(s.batteryRemaining),
    });
  }

  private sendGps(): void {
    const s = this.state;
    this.send(MESSAGE_IDS.GPS_RAW_INT, {
      time_usec: Date.now() * 1000,
      lat: Math.round(s.lat * 1e7), lon: Math.round(s.lon * 1e7),
      alt: Math.round((this.homeAlt + s.alt) * 1000),
      eph: 80, epv: 120, vel: Math.round(s.groundspeed * 100),
      cog: Math.round(wrapDeg(s.heading) * 100) % 36000,
      fix_type: 3, satellites_visible: 14,
    });
  }

  private sendVfrHud(): void {
    const s = this.state;
    this.send(MESSAGE_IDS.VFR_HUD, {
      airspeed: s.airspeed, groundspeed: s.groundspeed,
      alt: this.homeAlt + s.alt, climb: s.climb,
      heading: Math.round(wrapDeg(s.heading)), throttle: Math.round(s.throttle),
    });
  }

  private sendBattery(): void {
    const s = this.state;
    const cell = Math.round((s.batteryVoltage / 4) * 1000);
    this.send(MESSAGE_IDS.BATTERY_STATUS, {
      id: 0, battery_function: 0, type: 0, temperature: 2500,
      voltages: [cell, cell, cell, cell, 65535, 65535, 65535, 65535, 65535, 65535],
      current_battery: s.armed ? 1250 : 85,
      current_consumed: Math.round((100 - s.batteryRemaining) * 50),
      energy_consumed: -1, battery_remaining: Math.round(s.batteryRemaining),
    });
  }

  private sendRcChannels(): void {
    const chans: MavFields = { time_boot_ms: this.bootMsNow(), chancount: 8, rssi: 210 };
    for (let i = 1; i <= 18; i++) chans[`chan${i}_raw`] = i <= 8 ? 1500 : 0;
    chans.chan3_raw = this.state.armed ? 1400 : 1000;
    this.send(MESSAGE_IDS.RC_CHANNELS, chans);
  }

  private sendServoOutputs(): void {
    const s = this.state;
    const out: MavFields = { time_usec: this.bootMsNow() * 1000, port: 0 };
    for (let i = 1; i <= 16; i++) {
      out[`servo${i}_raw`] = s.motorTest && s.motorTest.motor === i
        ? Math.round(1000 + s.motorTest.throttle * 10)
        : s.armed ? Math.round(1150 + s.throttle * 4) : 1000;
    }
    this.send(MESSAGE_IDS.SERVO_OUTPUT_RAW, out);
  }

  private sendVibration(): void {
    this.send(MESSAGE_IDS.VIBRATION, {
      time_usec: Date.now() * 1000,
      vibration_x: 4.2, vibration_y: 3.8, vibration_z: 6.1,
      clipping_0: 0, clipping_1: 0, clipping_2: 0,
    });
  }

  private sendHome(): void {
    this.send(MESSAGE_IDS.HOME_POSITION, {
      latitude: Math.round(this.homeLat * 1e7), longitude: Math.round(this.homeLon * 1e7),
      altitude: Math.round(this.homeAlt * 1000),
      x: 0, y: 0, z: 0, q: [1, 0, 0, 0],
      approach_x: 0, approach_y: 0, approach_z: 0,
    });
    this.send(MESSAGE_IDS.GPS_GLOBAL_ORIGIN, {
      latitude: Math.round(this.homeLat * 1e7), longitude: Math.round(this.homeLon * 1e7),
      altitude: Math.round(this.homeAlt * 1000),
    });
  }

  private sendExtendedSysState(): void {
    this.send(MESSAGE_IDS.EXTENDED_SYS_STATE, {
      vtol_state: 0, landed_state: this.state.landed ? 1 : 2,
    });
  }

  private sendScaledImu(): void {
    this.send(MESSAGE_IDS.SCALED_IMU, {
      time_boot_ms: this.bootMsNow(), xacc: 12, yacc: -8, zacc: -981,
      xgyro: 1, ygyro: 0, zgyro: 2, xmag: 210, ymag: 45, zmag: -380, temperature: 3200,
    });
  }

  private sendAutopilotVersion(): void {
    this.send(MESSAGE_IDS.AUTOPILOT_VERSION, {
      capabilities: 0x3fff, flight_sw_version: (1 << 24) | (18 << 16),
      middleware_sw_version: (1 << 24) | (18 << 16), os_sw_version: 0,
      board_version: 0, flight_custom_version: [0, 0, 0, 0, 0, 0, 0, 0],
      middleware_custom_version: [0, 0, 0, 0, 0, 0, 0, 0],
      os_custom_version: [0, 0, 0, 0, 0, 0, 0, 0],
      vendor_id: 0, product_id: 0, uid: this.sysid,
    });
  }

  // ---- incoming messages ---------------------------------------------------
  private handle(msg: MavMessage): void {
    const f = msg.fields;
    const target = Number(f.target_system ?? f.target ?? this.sysid);
    switch (msg.msgid) {
      case MESSAGE_IDS.HEARTBEAT: return;
      case MESSAGE_IDS.PING:
        this.send(MESSAGE_IDS.PING, {
          time_usec: Number(f.time_usec ?? 0), seq: Number(f.seq ?? 0),
          target_system: msg.sysid, target_component: msg.compid,
        });
        return;
      case MESSAGE_IDS.COMMAND_LONG:
        if (target === this.sysid || target === 0) {
          this.handleCommand(Number(f.command),
            [1, 2, 3, 4, 5, 6, 7].map((i) => Number(f[`param${i}`] ?? 0)), msg.sysid);
        }
        return;
      case MESSAGE_IDS.COMMAND_INT: {
        if (target !== this.sysid && target !== 0) return;
        const params = [1, 2, 3, 4].map((i) => Number(f[`param${i}`] ?? 0));
        params.push(Number(f.x ?? 0) / 1e7, Number(f.y ?? 0) / 1e7, Number(f.z ?? 0));
        this.handleCommand(Number(f.command), params, msg.sysid);
        return;
      }
      case MESSAGE_IDS.SET_MODE: {
        if (target !== this.sysid) return;
        if (this.autopilot === 'px4') {
          const { main, sub } = decodePx4CustomMode(Number(f.custom_mode ?? 0));
          this.setModePx4(main, sub);
        } else {
          this.setModeApm(Number(f.custom_mode ?? 0));
        }
        return;
      }
      case MESSAGE_IDS.MISSION_COUNT: {
        if (target !== this.sysid) return;
        const missionType = Number(f.mission_type ?? 0);
        const count = Number(f.count ?? 0);
        this.upload = { missionType, count, items: new Map() };
        if (count === 0) {
          this.missions.set(missionType, []);
          this.sendMissionAck(missionType, 0, msg.sysid);
          this.upload = null;
        } else {
          this.requestMissionItem(0, missionType, msg.sysid);
        }
        return;
      }
      case MESSAGE_IDS.MISSION_ITEM_INT:
      case MESSAGE_IDS.MISSION_ITEM: {
        if (target !== this.sysid || !this.upload) return;
        const isInt = msg.msgid === MESSAGE_IDS.MISSION_ITEM_INT;
        const item: MockMissionItem = {
          seq: Number(f.seq), command: Number(f.command), frame: Number(f.frame),
          current: Number(f.current), autocontinue: Number(f.autocontinue),
          param1: Number(f.param1), param2: Number(f.param2),
          param3: Number(f.param3), param4: Number(f.param4),
          x: isInt ? Number(f.x) : Math.round(Number(f.x) * 1e7),
          y: isInt ? Number(f.y) : Math.round(Number(f.y) * 1e7),
          z: Number(f.z), missionType: this.upload.missionType,
        };
        this.upload.items.set(item.seq, item);
        if (this.upload.items.size >= this.upload.count) {
          const items = [...this.upload.items.values()].sort((a, b) => a.seq - b.seq);
          this.missions.set(this.upload.missionType, items);
          this.state.missionCurrent = 0;
          this.sendMissionAck(this.upload.missionType, 0, msg.sysid);
          this.sendStatusText(6, `Mission uploaded (${items.length} items, type ${this.upload.missionType})`);
          this.upload = null;
        } else {
          // Request the lowest missing sequence.
          let next = 0;
          while (this.upload.items.has(next)) next++;
          this.requestMissionItem(next, this.upload.missionType, msg.sysid);
        }
        return;
      }
      case MESSAGE_IDS.MISSION_REQUEST_LIST: {
        if (target !== this.sysid) return;
        const missionType = Number(f.mission_type ?? 0);
        this.send(MESSAGE_IDS.MISSION_COUNT, {
          target_system: msg.sysid, target_component: msg.compid,
          count: (this.missions.get(missionType) ?? []).length, mission_type: missionType,
        });
        return;
      }
      case MESSAGE_IDS.MISSION_REQUEST_INT:
      case MESSAGE_IDS.MISSION_REQUEST: {
        if (target !== this.sysid) return;
        const missionType = Number(f.mission_type ?? 0);
        const seq = Number(f.seq ?? 0);
        const item = (this.missions.get(missionType) ?? [])[seq];
        if (!item) { this.sendMissionAck(missionType, 4, msg.sysid); return; }
        this.send(MESSAGE_IDS.MISSION_ITEM_INT, {
          target_system: msg.sysid, target_component: msg.compid, seq: item.seq,
          frame: item.frame, command: item.command, current: item.current,
          autocontinue: item.autocontinue, param1: item.param1, param2: item.param2,
          param3: item.param3, param4: item.param4, x: item.x, y: item.y, z: item.z,
          mission_type: missionType,
        });
        return;
      }
      case MESSAGE_IDS.MISSION_CLEAR_ALL: {
        if (target !== this.sysid) return;
        const missionType = Number(f.mission_type ?? 0);
        if (missionType === 255) {
          for (const k of this.missions.keys()) this.missions.set(k, []);
        } else {
          this.missions.set(missionType, []);
        }
        this.sendMissionAck(missionType, 0, msg.sysid);
        return;
      }
      case MESSAGE_IDS.MISSION_SET_CURRENT: {
        if (target !== this.sysid) return;
        this.state.missionCurrent = Number(f.seq ?? 0);
        this.send(MESSAGE_IDS.MISSION_CURRENT, {
          seq: this.state.missionCurrent, total: (this.missions.get(0) ?? []).length,
        });
        return;
      }
      case MESSAGE_IDS.MISSION_ACK: return; // download finished on GCS side
      case MESSAGE_IDS.PARAM_REQUEST_LIST: {
        if (target !== this.sysid) return;
        this.params.forEach((p, i) => this.sendParam(p, i));
        return;
      }
      case MESSAGE_IDS.PARAM_REQUEST_READ: {
        if (target !== this.sysid) return;
        const index = Number(f.param_index ?? -1);
        const name = String(f.param_id ?? '');
        const idx = index >= 0 ? index : this.params.findIndex((p) => p.name === name);
        if (idx >= 0 && idx < this.params.length) this.sendParam(this.params[idx], idx);
        return;
      }
      case MESSAGE_IDS.PARAM_SET: {
        if (target !== this.sysid) return;
        const name = String(f.param_id ?? '');
        const idx = this.params.findIndex((p) => p.name === name);
        if (idx >= 0) {
          this.params[idx].value = Number(f.param_value);
          this.sendParam(this.params[idx], idx);
        } else {
          // Unknown params are still echoed so the UI does not hang.
          this.send(MESSAGE_IDS.PARAM_VALUE, {
            param_id: name, param_value: Number(f.param_value),
            param_type: Number(f.param_type ?? 9), param_count: this.params.length,
            param_index: this.params.length,
          });
        }
        return;
      }
      case MESSAGE_IDS.REQUEST_DATA_STREAM: {
        if (target !== this.sysid) return;
        this.streamRates.set(Number(f.req_stream_id), Number(f.start_stop) ? Number(f.req_message_rate) : 0);
        return;
      }
      case MESSAGE_IDS.MANUAL_CONTROL: {
        if (target !== this.sysid) return;
        this.manual = { x: Number(f.x), y: Number(f.y), z: Number(f.z), r: Number(f.r) };
        if (this.state.armed && !this.state.landed && this.vehicleKind === 'copter') {
          this.behavior = 'pause';
          this.moveBy((this.manual.x / 1000) * 0.5, (this.manual.y / 1000) * 0.5);
        }
        return;
      }
      case MESSAGE_IDS.RC_CHANNELS_OVERRIDE: return;
      case MESSAGE_IDS.SET_POSITION_TARGET_GLOBAL_INT: {
        if (target !== this.sysid) return;
        this.state.targetLat = Number(f.lat_int) / 1e7;
        this.state.targetLon = Number(f.lon_int) / 1e7;
        this.state.targetAlt = Number(f.alt ?? this.state.alt);
        if (this.state.armed) this.behavior = 'goto';
        return;
      }
      case MESSAGE_IDS.SET_POSITION_TARGET_LOCAL_NED: {
        if (target !== this.sysid) return;
        this.state.targetLat = this.homeLat + Number(f.x) / 111320;
        this.state.targetLon = this.homeLon + Number(f.y) / (111320 * Math.cos(this.homeLat * DEG));
        this.state.targetAlt = Math.max(0, -Number(f.z));
        if (this.state.armed) this.behavior = 'goto';
        return;
      }
      case MESSAGE_IDS.LOG_REQUEST_LIST: {
        if (target !== this.sysid) return;
        const start = Number(f.start ?? 0);
        const end = Number(f.end ?? 0xffff);
        for (const log of this.logs) {
          if (log.id >= start && log.id <= end) {
            this.send(MESSAGE_IDS.LOG_ENTRY, {
              id: log.id, num_logs: this.logs.length,
              last_log_num: this.logs[this.logs.length - 1]?.id ?? 0,
              time_utc: log.timeUtc, size: log.size,
            });
          }
        }
        return;
      }
      case MESSAGE_IDS.LOG_REQUEST_DATA: {
        if (target !== this.sysid) return;
        const id = Number(f.id);
        const log = this.logs.find((l) => l.id === id);
        if (!log) return;
        const ofs = Number(f.ofs ?? 0);
        const count = Math.min(Number(f.count ?? 90), 90, Math.max(0, log.size - ofs));
        const data = Array.from({ length: 90 }, (_, i) => (ofs + i) & 0xff);
        this.send(MESSAGE_IDS.LOG_DATA, { id, ofs, count, data });
        return;
      }
      case MESSAGE_IDS.LOG_ERASE: {
        if (target !== this.sysid) return;
        this.logs = [];
        this.sendStatusText(6, 'Logs erased');
        return;
      }
      case MESSAGE_IDS.LOG_REQUEST_END: return;
      case MESSAGE_IDS.SERIAL_CONTROL: {
        if (target !== this.sysid && target !== 0) return;
        this.handleSerialControl(f);
        return;
      }
      case MESSAGE_IDS.FILE_TRANSFER_PROTOCOL: {
        if (target !== this.sysid && target !== 0) return;
        this.handleFtp(f);
        return;
      }
      default:
        return;
    }
  }

  private requestMissionItem(seq: number, missionType: number, targetSys: number): void {
    this.send(MESSAGE_IDS.MISSION_REQUEST_INT, {
      target_system: targetSys, target_component: 190, seq, mission_type: missionType,
    });
  }

  private sendMissionAck(missionType: number, type: number, targetSys: number): void {
    this.send(MESSAGE_IDS.MISSION_ACK, {
      target_system: targetSys, target_component: 190, type, mission_type: missionType,
    });
  }

  private sendParam(p: MockParam, index: number): void {
    this.send(MESSAGE_IDS.PARAM_VALUE, {
      param_id: p.name, param_value: p.value, param_type: p.type,
      param_count: this.params.length, param_index: index,
    });
  }

  private handleCommand(command: number, p: number[], fromSys: number): void {
    const s = this.state;
    const fw = this.vehicleKind === 'fixedwing';
    const ok = (): void => this.ack(command, MAV_RESULT.ACCEPTED, fromSys);
    switch (command) {
      case MAV_CMD.COMPONENT_ARM_DISARM: {
        if (p[0] >= 0.5) {
          s.armed = true; s.killed = false;
          this.sendStatusText(6, 'Armed');
        } else {
          if (!s.landed && p[1] !== 21196) {
            this.ack(command, MAV_RESULT.DENIED, fromSys);
            this.sendStatusText(4, 'Disarm denied: in flight (use force 21196)');
            return;
          }
          s.armed = false; this.behavior = 'idle';
          this.sendStatusText(6, 'Disarmed');
        }
        this.sendHeartbeat();
        ok();
        return;
      }
      case MAV_CMD.NAV_TAKEOFF:
      case MAV_CMD.NAV_VTOL_TAKEOFF: {
        if (!s.armed) { this.ack(command, MAV_RESULT.DENIED, fromSys); return; }
        s.targetAlt = p[6] > 0 ? p[6] : 15;
        s.landed = fw ? s.landed : false;
        this.behavior = 'takeoff';
        if (this.autopilot === 'px4') this.setModePx4(4, 2);
        this.sendStatusText(6, `Takeoff to ${s.targetAlt} m`);
        ok();
        return;
      }
      case MAV_CMD.NAV_LAND:
      case MAV_CMD.NAV_VTOL_LAND: {
        if (p[4] !== 0 && p[5] !== 0) { s.targetLat = p[4]; s.targetLon = p[5]; }
        else { s.targetLat = fw ? this.homeLat : s.lat; s.targetLon = fw ? this.homeLon : s.lon; }
        this.behavior = 'land';
        if (this.autopilot === 'px4') this.setModePx4(4, 6);
        this.sendStatusText(6, 'Landing');
        ok();
        return;
      }
      case MAV_CMD.NAV_RETURN_TO_LAUNCH: {
        this.behavior = 'rtl';
        if (this.autopilot === 'px4') this.setModePx4(4, 5);
        else if (this.autopilot === 'ardupilot') this.setModeApm(fw ? 11 : 6);
        this.sendStatusText(6, 'Return to launch');
        ok();
        return;
      }
      case MAV_CMD.DO_PAUSE_CONTINUE: {
        if (p[0] >= 0.5) { // continue
          this.behavior = (this.missions.get(0) ?? []).length ? 'mission' : 'goto';
          if (this.autopilot === 'px4') this.setModePx4(4, 4);
        } else {
          this.behavior = 'pause';
          s.targetLat = s.lat; s.targetLon = s.lon; s.targetAlt = s.alt;
          if (this.autopilot === 'px4') this.setModePx4(4, 3);
          if (fw) this.enterLoiter();
        }
        ok();
        return;
      }
      case MAV_CMD.DO_SET_MODE: {
        if (this.autopilot === 'px4') {
          // PX4: param2 = main mode, param3 = sub mode.
          this.setModePx4(Math.round(p[1]), Math.round(p[2]));
          const { main, sub } = decodePx4CustomMode(s.customMode);
          if (main === 4 && sub === 3) { s.targetLat = s.lat; s.targetLon = s.lon; this.enterLoiter(); }
          if (main === 4 && sub === 4) this.behavior = 'mission';
          if (main === 4 && sub === 5) this.behavior = 'rtl';
          if (main === 4 && sub === 6) this.behavior = 'land';
          if (main === 4 && sub === 2 && s.armed) this.behavior = 'takeoff';
        } else {
          this.setModeApm(Math.round(p[1]));
          const mode = Math.round(p[1]);
          if (mode === 3 || mode === 10) this.behavior = 'mission';
          if (mode === 6 || mode === 11) this.behavior = 'rtl';
          if (mode === 9 || mode === 20) this.behavior = 'land';
          if (mode === 5 || mode === 12) { s.targetLat = s.lat; s.targetLon = s.lon; this.enterLoiter(); }
        }
        ok();
        return;
      }
      case MAV_CMD.DO_REPOSITION:
      case MAV_CMD.NAV_WAYPOINT: {
        // param5/6 = lat/lon degrees (COMMAND_LONG) or converted from
        // COMMAND_INT x/y; param7 = altitude.
        if (p[4] !== 0 || p[5] !== 0) { s.targetLat = p[4]; s.targetLon = p[5]; }
        if (p[6] > 0) s.targetAlt = p[6];
        if (p[0] > 0) s.cruiseSpeed = p[0];
        this.behavior = 'goto';
        if (this.autopilot === 'px4') this.setModePx4(4, 3);
        ok();
        return;
      }
      case MAV_CMD.DO_ORBIT: {
        this.orbitRadius = p[0] > 0 ? Math.abs(p[0]) : 30;
        this.orbitCenter = (p[4] !== 0 || p[5] !== 0)
          ? { lat: p[4], lon: p[5] } : { lat: s.lat, lon: s.lon };
        if (p[6] > 0) s.targetAlt = p[6];
        if (p[2] > 0) s.cruiseSpeed = Math.max(s.cruiseSpeed, p[2]);
        this.behavior = 'orbit';
        ok();
        return;
      }
      case MAV_CMD.DO_SET_ROI_LOCATION:
      case MAV_CMD.DO_SET_ROI: {
        s.roiLat = p[4]; s.roiLon = p[5]; s.roiAlt = p[6]; s.hasRoi = true;
        ok();
        return;
      }
      case MAV_CMD.DO_SET_ROI_NONE:
        s.hasRoi = false;
        ok();
        return;
      case MAV_CMD.DO_CHANGE_SPEED: {
        if (p[1] > 0) s.cruiseSpeed = p[1];
        ok();
        return;
      }
      case MAV_CMD.DO_CHANGE_ALTITUDE: {
        if (p[0] > 0) s.targetAlt = p[0];
        ok();
        return;
      }
      case MAV_CMD.DO_MOTOR_TEST: {
        s.motorTest = { motor: Math.max(1, Math.round(p[0])), throttle: clamp(p[2], 0, 100) };
        this.sendStatusText(6, `Motor test ${s.motorTest.motor} at ${s.motorTest.throttle}%`);
        setTimeout(() => { s.motorTest = null; }, Math.max(500, (p[3] || 2) * 1000));
        ok();
        return;
      }
      case MAV_CMD.IMAGE_START_CAPTURE:
        s.cameraCapturing = true;
        this.send(MESSAGE_IDS.CAMERA_IMAGE_CAPTURED, {
          time_boot_ms: this.bootMsNow(), time_utc: Date.now() * 1000,
          camera_id: 1, lat: Math.round(s.lat * 1e7), lon: Math.round(s.lon * 1e7),
          alt: Math.round((this.homeAlt + s.alt) * 1000), relative_alt: Math.round(s.alt * 1000),
          q: [1, 0, 0, 0], image_index: 1, capture_result: 1,
          file_url: '/DCIM/IMG_0001.jpg',
        });
        ok();
        return;
      case MAV_CMD.IMAGE_STOP_CAPTURE:
        s.cameraCapturing = false;
        ok();
        return;
      case MAV_CMD.VIDEO_START_CAPTURE:
      case MAV_CMD.VIDEO_START_STREAMING:
        s.videoStreaming = true;
        ok();
        return;
      case MAV_CMD.VIDEO_STOP_CAPTURE:
      case MAV_CMD.VIDEO_STOP_STREAMING:
        s.videoStreaming = false;
        ok();
        return;
      case MAV_CMD.DO_MOUNT_CONTROL:
      case MAV_CMD.DO_GIMBAL_MANAGER_PITCHYAW:
      case MAV_CMD.DO_MOUNT_CONFIGURE:
      case MAV_CMD.SET_CAMERA_MODE:
      case MAV_CMD.SET_CAMERA_ZOOM:
      case MAV_CMD.SET_CAMERA_FOCUS:
        ok();
        return;
      case MAV_CMD.PREFLIGHT_CALIBRATION: {
        const kinds = ['gyro', 'mag', 'baro', 'rc', 'accel', 'airspeed'];
        const which = kinds.find((_, i) => p[i] >= 0.5) ?? 'sensor';
        this.sendStatusText(6, `[cal] ${which} calibration started`);
        setTimeout(() => this.sendStatusText(6, `[cal] ${which} calibration done`), 300);
        ok();
        return;
      }
      case MAV_CMD.PREFLIGHT_STORAGE:
        this.sendStatusText(6, p[0] >= 0.5 ? 'Parameters saved' : 'Parameters loaded');
        ok();
        return;
      case MAV_CMD.PREFLIGHT_REBOOT_SHUTDOWN:
        this.sendStatusText(4, 'Reboot requested (mock: staying up)');
        ok();
        return;
      case MAV_CMD.DO_FLIGHTTERMINATION: {
        if (p[0] >= 0.5) {
          s.killed = true; s.armed = false; this.behavior = 'idle';
          this.sendStatusText(2, 'Flight termination');
          this.sendHeartbeat();
        }
        ok();
        return;
      }
      case MAV_CMD.MISSION_START: {
        s.missionCurrent = Math.max(0, Math.round(p[0]));
        this.behavior = 'mission';
        if (this.autopilot === 'px4') this.setModePx4(4, 4);
        this.send(MESSAGE_IDS.MISSION_CURRENT, {
          seq: s.missionCurrent, total: (this.missions.get(0) ?? []).length,
        });
        ok();
        return;
      }
      case MAV_CMD.DO_SET_MISSION_CURRENT:
        s.missionCurrent = Math.max(0, Math.round(p[0]));
        ok();
        return;
      case MAV_CMD.DO_SET_HOME: {
        if (p[4] !== 0 || p[5] !== 0) { this.homeLat = p[4]; this.homeLon = p[5]; }
        else { this.homeLat = s.lat; this.homeLon = s.lon; }
        this.sendHome();
        ok();
        return;
      }
      case MAV_CMD.DO_SET_SERVO:
      case MAV_CMD.DO_SET_RELAY:
      case MAV_CMD.DO_FENCE_ENABLE:
      case MAV_CMD.DO_PARACHUTE:
      case MAV_CMD.DO_GRIPPER:
      case MAV_CMD.DO_AUTOTUNE_ENABLE:
      case MAV_CMD.SET_MESSAGE_INTERVAL:
      case MAV_CMD.REQUEST_PROTOCOL_VERSION:
        ok();
        return;
      case MAV_CMD.REQUEST_MESSAGE: {
        const wanted = Math.round(p[0]);
        if (wanted === MESSAGE_IDS.AUTOPILOT_VERSION) this.sendAutopilotVersion();
        else if (wanted === MESSAGE_IDS.HOME_POSITION) this.sendHome();
        else if (wanted === MESSAGE_IDS.BATTERY_STATUS) this.sendBattery();
        ok();
        return;
      }
      case MAV_CMD.REQUEST_AUTOPILOT_CAPABILITIES:
        this.sendAutopilotVersion();
        ok();
        return;
      case MAV_CMD.REQUEST_CAMERA_INFORMATION: {
        this.send(MESSAGE_IDS.CAMERA_INFORMATION, {
          time_boot_ms: this.bootMsNow(), vendor_name: [77, 111, 99, 107],
          model_name: [67, 97, 109], firmware_version: 1, focal_length: 4.5,
          sensor_size_h: 6.17, sensor_size_v: 4.55, resolution_h: 4056,
          resolution_v: 3040, lens_id: 0, flags: 0, cam_definition_version: 0,
          cam_definition_uri: '',
        });
        ok();
        return;
      }
      case MAV_CMD.REQUEST_CAMERA_SETTINGS:
        this.send(MESSAGE_IDS.CAMERA_SETTINGS, {
          time_boot_ms: this.bootMsNow(), mode_id: 0, zoomLevel: 1, focusLevel: 0,
        });
        ok();
        return;
      case MAV_CMD.REQUEST_VIDEO_STREAM_INFORMATION:
        this.send(MESSAGE_IDS.VIDEO_STREAM_INFORMATION, {
          stream_id: 1, count: 1, type: 0, flags: 1, framerate: 30,
          resolution_h: 1920, resolution_v: 1080, bitrate: 4000000, rotation: 0,
          hfov: 90, name: 'MockCamera', uri: 'rtsp://mock/stream',
        });
        ok();
        return;
      case MAV_CMD.NAV_LOITER_UNLIM:
      case MAV_CMD.NAV_LOITER_TIME:
      case MAV_CMD.NAV_LOITER_TURNS: {
        if (p[4] !== 0 || p[5] !== 0) { s.targetLat = p[4]; s.targetLon = p[5]; }
        if (p[6] > 0) s.targetAlt = p[6];
        this.enterLoiter();
        ok();
        return;
      }
      case MAV_CMD.CONDITION_YAW:
        s.heading = wrapDeg(p[0]);
        ok();
        return;
      case MAV_CMD.RUN_PREARM_CHECKS:
        this.sendStatusText(6, 'Prearm checks passed');
        ok();
        return;
      default:
        this.ack(command, MAV_RESULT.UNSUPPORTED, fromSys);
        return;
    }
  }

  // ---- NSH over SERIAL_CONTROL ---------------------------------------------
  private handleSerialControl(f: MavFields): void {
    const count = Number(f.count ?? 0);
    const data = Array.isArray(f.data) ? f.data : [];
    let text = '';
    for (let i = 0; i < Math.min(count, data.length); i++) text += String.fromCharCode(data[i]);
    this.nshBuffer += text;
    let idx: number;
    while ((idx = this.nshBuffer.indexOf('\n')) >= 0) {
      const line = this.nshBuffer.slice(0, idx).replace(/\r/g, '').trim();
      this.nshBuffer = this.nshBuffer.slice(idx + 1);
      this.runNsh(line);
    }
    // Ctrl-C / bare prompt request.
    if (text.includes('\x03')) {
      this.nshBuffer = '';
      this.sendNsh('\r\nnsh> ');
    }
  }

  private sendNsh(text: string): void {
    // SERIAL_CONTROL payload is 70 bytes per frame; chunk longer output.
    for (let off = 0; off < text.length; off += 70) {
      const chunk = text.slice(off, off + 70);
      const data = Array.from({ length: 70 }, (_, i) => (i < chunk.length ? chunk.charCodeAt(i) : 0));
      this.send(MESSAGE_IDS.SERIAL_CONTROL, {
        device: 10, flags: 1, timeout: 0, baudrate: 0,
        count: chunk.length, data, target_system: 255, target_component: 190,
      });
    }
  }

  private runNsh(line: string): void {
    const s = this.state;
    const [cmd, ...args] = line.split(/\s+/).filter(Boolean);
    let out: string;
    switch ((cmd ?? '').toLowerCase()) {
      case '':
        out = '';
        break;
      case 'help':
        out = 'help ver status ps top free df ls param list reboot '
          + 'commander takeoff land disarm arm\n';
        break;
      case 'ver':
      case 'ver all':
        out = `MockVehicle PX4-style FW v1.18.0 sysid=${this.sysid} kind=${this.vehicleKind}\n`;
        break;
      case 'status':
      case 'commander':
        out = `armed=${s.armed} mode=${s.mode} alt=${s.alt.toFixed(1)}m `
          + `airspeed=${s.airspeed.toFixed(1)}m/s battery=${s.batteryRemaining.toFixed(0)}%\n`;
        break;
      case 'ps':
      case 'top':
        out = '  PID CMD\n    1 init\n   42 commander\n   43 navigator\n   44 mavlink\n';
        break;
      case 'free':
        out = 'total 1024k used 512k free 512k\n';
        break;
      case 'df':
        out = '/fs/microsd  8.0G  1.2G  6.8G\n';
        break;
      case 'ls':
        out = 'log/  dataman  parameters.bson\n';
        break;
      case 'param': {
        if (args[0] === 'list') {
          out = this.params.map((p) => `${p.name} = ${p.value}`).join('\n') + '\n';
        } else if (args[0] === 'show' && args[1]) {
          const p = this.params.find((x) => x.name === args[1]);
          out = p ? `${p.name} = ${p.value}\n` : `param ${args[1]} not found\n`;
        } else {
          out = 'usage: param list | param show <name>\n';
        }
        break;
      }
      case 'arm':
        s.armed = true; this.sendHeartbeat(); out = 'armed\n';
        break;
      case 'disarm':
        s.armed = false; this.sendHeartbeat(); out = 'disarmed\n';
        break;
      case 'takeoff':
        if (s.armed) { s.targetAlt = 15; this.behavior = 'takeoff'; out = 'takeoff\n'; }
        else out = 'not armed\n';
        break;
      case 'land':
        this.behavior = 'land'; out = 'landing\n';
        break;
      case 'reboot':
        out = 'reboot requested (mock: staying up)\n';
        break;
      default:
        out = `nsh: ${cmd}: command not found\n`;
        break;
    }
    this.sendNsh(`${out}nsh> `);
  }

  // ---- MAVLink FTP (basic) ---------------------------------------------------
  // Virtual file table matching the ListDirectory entries below, so
  // OpenFileRO/ReadFile behave like a real server: unknown paths Nak
  // FileNotFound (10), /empty is a genuine 0-byte file, sessions are
  // server-allocated and ReadFile on an unknown session Naks (4).
  // File content is the byte pattern (offset + i) & 0xff.
  private handleFtp(f: MavFields): void {
    const payload = Array.isArray(f.payload) ? [...f.payload] : [];
    while (payload.length < 251) payload.push(0);
    const session = payload[2];
    const opcode = payload[3];
    const size = payload[4];
    const offset = (payload[8] | (payload[9] << 8) | (payload[10] << 16) | (payload[11] << 24)) >>> 0;
    const reqData = payload.slice(12, 12 + size);
    // Path is NUL-terminated within the data field; stop at the first NUL
    // (filtering NULs out would glue separate strings together).
    const nul = reqData.indexOf(0);
    const rawPath = String.fromCharCode(...(nul >= 0 ? reqData.slice(0, nul) : reqData));
    const reqPath = (rawPath.startsWith('/') ? rawPath : `/${rawPath}`).replace(/\/+$/, '') || '/';

    const FILES: Record<string, number> = {
      '/parameters.bson': 4096,
      '/dataman': 8192,
      '/empty': 0,
      '/log/2026-12-31_1.ulg': 184320,
      '/log/2026-12-31_2.ulg': 96256,
    };

    const reply = (op: number, data: number[], replySession = session): void => {
      const out = new Array<number>(251).fill(0);
      this.ftpSeq = (this.ftpSeq + 1) & 0xffff;
      out[0] = this.ftpSeq & 0xff; out[1] = (this.ftpSeq >> 8) & 0xff;
      out[2] = replySession; out[3] = op; out[4] = Math.min(data.length, 239);
      out[5] = opcode; // req_opcode
      out[8] = offset & 0xff; out[9] = (offset >> 8) & 0xff;
      out[10] = (offset >> 16) & 0xff; out[11] = (offset >> 24) & 0xff;
      for (let i = 0; i < Math.min(data.length, 239); i++) out[12 + i] = data[i];
      this.send(MESSAGE_IDS.FILE_TRANSFER_PROTOCOL, {
        target_network: 0, target_system: 255, target_component: 190, payload: out,
      });
    };
    const ackText = (text: string): void => reply(128, [...text].map((c) => c.charCodeAt(0)));
    const nak = (errno: number): void => reply(129, [errno]);

    switch (opcode) {
      case 1: // TerminateSession
        this.ftpSessions.delete(session);
        reply(128, []);
        return;
      case 2: // ResetSessions
        this.ftpSessions.clear();
        reply(128, []);
        return;
      case 3: { // ListDirectory (offset = entries already sent)
        const all = reqPath === '/'
          ? ['Dlog', 'Fparameters.bson\t4096', 'Fdataman\t8192', 'Fempty\t0']
          : reqPath === '/log'
            ? ['F2026-12-31_1.ulg\t184320', 'F2026-12-31_2.ulg\t96256']
            : null;
        if (!all) { nak(10); return; } // FileNotFound
        if (offset >= all.length) { nak(6); return; } // EOF: no more entries
        ackText(all.slice(offset).map((e) => `${e}\0`).join(''));
        return;
      }
      case 4: { // OpenFileRO -> ack with file size (uint32 LE) + new session
        const fileSize = FILES[reqPath];
        if (fileSize === undefined) { nak(10); return; } // FileNotFound
        let id = 0;
        for (let tries = 0; tries < 255; tries++) {
          const cand = this.ftpNextSession;
          this.ftpNextSession = (this.ftpNextSession % 255) + 1;
          if (!this.ftpSessions.has(cand)) { id = cand; break; }
        }
        if (!id) { nak(5); return; } // NoSessionsAvailable
        this.ftpSessions.set(id, { path: reqPath, size: fileSize });
        reply(128, [fileSize & 0xff, (fileSize >> 8) & 0xff, (fileSize >> 16) & 0xff, (fileSize >> 24) & 0xff], id);
        return;
      }
      case 5: // ReadFile
      case 15: { // BurstReadFile
        const open = this.ftpSessions.get(session);
        if (!open) { nak(4); return; } // InvalidSession
        if (offset >= open.size) { nak(6); return; } // EOF (incl. empty file)
        const n = Math.min(239, open.size - offset);
        const chunk = Array.from({ length: n }, (_, i) => (offset + i) & 0xff);
        reply(128, chunk);
        return;
      }
      case 14: // CalcFileCRC32
        reply(128, [0xde, 0xad, 0xbe, 0xef]);
        return;
      default:
        nak(2); // ENOENT / unsupported in the mock
        return;
    }
  }
}
