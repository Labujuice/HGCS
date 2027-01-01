// Shared UI <-> integration contract. Panels consume HGCSApi; App.tsx implements it
// on top of src/mavlink (all-frontend MAVLink) + src/features (plan/params/logs).
import type { PlanData, MissionItem } from "../features/planio";
import type { AppSettings } from "../features/settings";

export type View = "fly" | "plan" | "setup" | "analyze" | "settings";

export interface VehicleView {
  sysid: number;
  autopilot: number; // MAV_AUTOPILOT: 12=PX4, 3=ArduPilot
  vehicleType: number;
  armed: boolean;
  mode: string;
  customMode: number;
  lat: number; lon: number; altRel: number; altMsl: number;
  heading: number; roll: number; pitch: number; yaw: number;
  groundspeed: number; airspeed: number; climb: number;
  batteryVoltage: number; batteryPercent: number; batteryCurrent: number;
  gpsFix: number; gpsSats: number;
  home?: { lat: number; lon: number; alt: number };
  rcChannels: number[];
  servoOutputs: number[];
  vibration: { x: number; y: number; z: number; clip: number[] };
  adsb: Array<{ icao: number; lat: number; lon: number; alt: number; heading: number; callsign: string }>;
  lastHeartbeatMs: number;
  linkName: string;
  firmware?: string;
  sensorHealth?: string;
  missionCurrent?: number;
}

export interface LinkView {
  id: string;
  name: string;
  kind: "mock" | "serial";
  detail: string;
  connected: boolean;
  rxPackets: number;
  crcErrors: number;
  msgRate: number;
  /** Packets lost per MAVLink sequence gaps (parser stats.droppedPackets). */
  droppedPackets?: number;
  /** Number of sequence-gap events (parser stats.seqGapEvents). */
  seqGapEvents?: number;
  /** Bytes skipped while resynchronising (parser stats.droppedBytes). */
  droppedBytes?: number;
  /** droppedPackets / (rxPackets + droppedPackets) * 100. */
  packetLossPercent?: number;
  sysids: number[];
}

export interface ParamView { name: string; value: number; type: number }
export interface InspectorEntry { msgid: number; name: string; count: number; rateHz: number; fields: Record<string, unknown>; lastMs: number }
export interface LogEntryView { id: number; size: number; timeUtc: number }
export interface StatusTextView { ms: number; severity: number; text: string; sysid: number }

export interface HGCSApi {
  view: View;
  setView(v: View): void;
  vehicles: Record<number, VehicleView>;
  activeSysid: number | null;
  setActiveSysid(id: number): void;
  selectedSysids: number[];
  toggleSelected(id: number): void;
  links: LinkView[];
  settings: AppSettings;
  updateSettings(p: Partial<AppSettings>): void;
  plan: PlanData;
  setPlan(p: PlanData): void;
  params: Record<number, ParamView[]>;
  inspector: Record<number, Record<number, InspectorEntry>>;
  statustexts: StatusTextView[];
  eventLog: string[];
  notice: string;
  // connection
  connectMock(count: number, autopilot: "px4" | "ardupilot"): Promise<void>;
  connectSerial(baud: number): Promise<void>;
  disconnectLink(id: string): Promise<void>;
  serialSupported: boolean;
  // flight (target: active, or selected group when broadcast=true)
  arm(armed: boolean, broadcast?: boolean): Promise<void>;
  takeoff(alt: number): Promise<void>;
  land(broadcast?: boolean): Promise<void>;
  rtl(broadcast?: boolean): Promise<void>;
  pause(): Promise<void>;
  kill(): Promise<void>;
  setMode(modeName: string): Promise<void>;
  goTo(lat: number, lon: number, alt: number): Promise<void>;
  orbit(lat: number, lon: number, radius: number, speed: number, yawBehavior: number, alt?: number): Promise<void>;
  setRoi(lat: number, lon: number, alt: number): Promise<void>;
  clearRoi(): Promise<void>;
  changeSpeed(speed: number): Promise<void>;
  changeAltitude(alt: number): Promise<void>;
  followMe(enabled: boolean): void;
  followMeOn: boolean;
  sendManualControl(x: number, y: number, z: number, r: number, buttons: number): void;
  cameraAction(action: "photo" | "video-start" | "video-stop"): Promise<void>;
  gimbal(pitch: number, yaw: number): Promise<void>;
  // mission
  uploadMission(kind: "mission" | "fence" | "rally"): Promise<string>;
  downloadMission(kind: "mission" | "fence" | "rally"): Promise<string>;
  clearMission(kind: "mission" | "fence" | "rally"): Promise<string>;
  // setup
  loadParams(): Promise<string>;
  setParam(name: string, value: number): Promise<string>;
  calibrate(kind: "compass" | "accel" | "level" | "gyro" | "rc" | "airspeed"): Promise<string>;
  motorTest(motor: number, throttlePct: number, seconds: number): Promise<string>;
  servoTest(channel: number, pwm: number): Promise<string>;
  requestAutopilotVersion(): Promise<string>;
  // analyze
  listLogs(): Promise<LogEntryView[]>;
  downloadLog(id: number, size: number): Promise<Uint8Array>;
  eraseLogs(): Promise<string>;
  sendNsh(text: string): void;
  nshOutput: string;
  mavftpList(path: string): Promise<string>;
  /** Download a file over MAVLink FTP (client.ftpDownloadFile); optional until App wires it. */
  mavftpDownload?(path: string): Promise<Uint8Array>;
  tlogRecording: boolean;
  setTlogRecording(on: boolean): void;
  downloadTlog(): void;
  replayTlog(file: File): Promise<string>;
  plotSeries: Record<string, Array<{ t: number; v: number }>>;
}

export const MAV_CMD = {
  NAV_WAYPOINT: 16, NAV_LOITER_UNLIM: 17, NAV_LOITER_TURNS: 18, NAV_LOITER_TIME: 19,
  NAV_RTL: 20, NAV_LAND: 21, NAV_TAKEOFF: 22, NAV_ROI: 80,
  NAV_VTOL_TAKEOFF: 84, NAV_VTOL_LAND: 85, NAV_GUIDED_ENABLE: 92,
  DO_ORBIT: 34, DO_JUMP: 177, DO_CHANGE_SPEED: 178, DO_SET_HOME: 179,
  DO_SET_PARAMETER: 180, DO_SET_RELAY: 181, DO_REPEAT_RELAY: 182,
  DO_SET_SERVO: 183, DO_REPEAT_SERVO: 184,
  DO_REPOSITION: 192, DO_PAUSE_CONTINUE: 193, DO_SET_ROI_LOCATION: 195,
  DO_SET_ROI_NONE: 197, DO_MOUNT_CONTROL: 205, DO_FENCE_ENABLE: 207,
  DO_MOTOR_TEST: 209, DO_SET_MODE: 176, PREFLIGHT_CALIBRATION: 241,
  COMPONENT_ARM_DISARM: 400, IMAGE_START_CAPTURE: 2000,
  VIDEO_START_CAPTURE: 2500, VIDEO_STOP_CAPTURE: 2501,
  DO_GIMBAL_MANAGER_PITCHYAW: 1000,
  NAV_FENCE_RETURN_POINT: 5000,
  NAV_FENCE_POLYGON_VERTEX_INCLUSION: 5001,
  NAV_FENCE_POLYGON_VERTEX_EXCLUSION: 5002,
  NAV_FENCE_CIRCLE_INCLUSION: 5003,
  NAV_FENCE_CIRCLE_EXCLUSION: 5004,
  NAV_RALLY_POINT: 5100,
} as const;

export function missionItemLabel(item: MissionItem): string {
  const names: Record<number, string> = {
    16: "Waypoint", 17: "Loiter (unlim)", 18: "Loiter (turns)", 19: "Loiter (time)",
    20: "RTL", 21: "Land", 22: "Takeoff", 80: "ROI", 84: "VTOL Takeoff",
    85: "VTOL Land", 177: "Jump", 178: "Change Speed", 179: "Set Home",
    180: "Set Parameter", 181: "Set Relay", 182: "Repeat Relay", 183: "Set Servo",
    184: "Repeat Servo",
    5000: "Fence Return Point",
    5001: "Fence Polygon Inclusion", 5002: "Fence Polygon Exclusion",
    5003: "Fence Circle Inclusion", 5004: "Fence Circle Exclusion",
    5100: "Rally Point",
  };
  return names[item.command] ?? `CMD ${item.command}`;
}
