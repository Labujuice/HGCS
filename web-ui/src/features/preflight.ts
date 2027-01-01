// Preflight checklist evaluation and failsafe parameter reference.
// Pure functions over a state snapshot the integrator supplies; missing
// data fails the check explicitly ("no data") instead of passing silently.

export interface PreflightState {
  /** GPS fix type: 0/1 none, 2 = 2D, 3 = 3D, 4+ = DGPS/RTK. */
  gpsFix?: number;
  satellites?: number;
  batteryPercent?: number;
  batteryVoltage?: number;
  mode?: string;
  armed?: boolean;
  fenceEnabled?: boolean;
  fenceViolated?: boolean;
  /** Seconds since the last heartbeat from the vehicle. */
  heartbeatAgeSec?: number;
  homeSet?: boolean;
  ekfOk?: boolean;
  compassOk?: boolean;
}

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PreflightThresholds {
  minGpsFix: number;
  minSatellites: number;
  minBatteryPercent: number;
  maxHeartbeatAgeSec: number;
}

export const DEFAULT_THRESHOLDS: PreflightThresholds = {
  minGpsFix: 3,
  minSatellites: 6,
  minBatteryPercent: 30,
  maxHeartbeatAgeSec: 5,
};

export function preflightChecks(
  state: PreflightState,
  thresholds: Partial<PreflightThresholds> = {},
): PreflightCheck[] {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const checks: PreflightCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) =>
    checks.push({ name, ok, detail });

  if (state.gpsFix === undefined) add("GPS fix", false, "no GPS data");
  else
    add(
      "GPS fix",
      state.gpsFix >= t.minGpsFix,
      `fix type ${state.gpsFix} (need >= ${t.minGpsFix})`,
    );

  if (state.satellites === undefined) add("Satellites", false, "no satellite data");
  else
    add(
      "Satellites",
      state.satellites >= t.minSatellites,
      `${state.satellites} satellites (need >= ${t.minSatellites})`,
    );

  if (state.batteryPercent === undefined && state.batteryVoltage === undefined) {
    add("Battery", false, "no battery data");
  } else if (state.batteryPercent !== undefined) {
    add(
      "Battery",
      state.batteryPercent >= t.minBatteryPercent,
      `${state.batteryPercent}% (need >= ${t.minBatteryPercent}%)`,
    );
  } else {
    // Voltage alone cannot be judged without cell count; report, don't pass.
    add("Battery", false, `${state.batteryVoltage} V (percent unknown)`);
  }

  if (!state.mode) add("Flight mode", false, "mode unknown");
  else add("Flight mode", true, state.mode);

  if (state.fenceViolated) add("Geofence", false, "position violates fence");
  else if (state.fenceEnabled === undefined)
    add("Geofence", false, "fence state unknown");
  else if (!state.fenceEnabled) add("Geofence", false, "geofence disabled");
  else add("Geofence", true, "enabled, position inside");

  if (state.heartbeatAgeSec === undefined) add("Link heartbeat", false, "no heartbeat");
  else
    add(
      "Link heartbeat",
      state.heartbeatAgeSec <= t.maxHeartbeatAgeSec,
      `last heartbeat ${state.heartbeatAgeSec}s ago (max ${t.maxHeartbeatAgeSec}s)`,
    );

  add("Home position", state.homeSet === true, state.homeSet ? "set" : "not set");

  if (state.ekfOk !== undefined)
    add("Estimator", state.ekfOk, state.ekfOk ? "EKF healthy" : "EKF unhealthy");
  if (state.compassOk !== undefined)
    add("Compass", state.compassOk, state.compassOk ? "healthy" : "unhealthy");

  return checks;
}

export function preflightPassed(checks: PreflightCheck[]): boolean {
  return checks.length > 0 && checks.every((c) => c.ok);
}

export interface FailsafeParam {
  name: string;
  description: string;
}

const PX4_FAILSAFE: FailsafeParam[] = [
  { name: "NAV_RCL_ACT", description: "RC loss failsafe action" },
  { name: "NAV_DLL_ACT", description: "Data-link (GCS) loss failsafe action" },
  { name: "COM_RC_LOSS_T", description: "RC loss timeout (s)" },
  { name: "COM_DL_LOSS_T", description: "Data-link loss timeout (s)" },
  { name: "COM_LOW_BAT_ACT", description: "Low battery failsafe action" },
  { name: "BAT_LOW_THR", description: "Low battery threshold (fraction)" },
  { name: "BAT_CRIT_THR", description: "Critical battery threshold (fraction)" },
  { name: "GF_ACTION", description: "Geofence violation action" },
  { name: "GF_MAX_HOR_DIST", description: "Geofence max horizontal distance (m)" },
  { name: "GF_MAX_VER_DIST", description: "Geofence max vertical distance (m)" },
  { name: "RTL_RETURN_ALT", description: "RTL return altitude (m)" },
  { name: "RTL_DESCEND_ALT", description: "RTL descend/loiter altitude (m)" },
  { name: "FD_FAIL_P", description: "Failure detector: pitch threshold" },
  { name: "FD_FAIL_R", description: "Failure detector: roll threshold" },
  { name: "COM_POSCTL_NAVL", description: "Position-loss behaviour in POSCTL" },
  { name: "NAV_ACC_RAD", description: "Waypoint acceptance radius (m)" },
];

const ARDUPILOT_FAILSAFE: FailsafeParam[] = [
  { name: "FS_THR_ENABLE", description: "Throttle/RC failsafe enable and action" },
  { name: "FS_GCS_ENABLE", description: "GCS failsafe enable and action" },
  { name: "FS_OPTIONS", description: "Failsafe option bitmask" },
  { name: "FS_EKF_ACTION", description: "EKF failsafe action" },
  { name: "BATT_FS_LOW_ACT", description: "Low battery failsafe action" },
  { name: "BATT_FS_CRT_ACT", description: "Critical battery failsafe action" },
  { name: "BATT_LOW_VOLT", description: "Low battery voltage threshold" },
  { name: "BATT_CRT_VOLT", description: "Critical battery voltage threshold" },
  { name: "FENCE_ENABLE", description: "Geofence enable" },
  { name: "FENCE_ACTION", description: "Geofence breach action" },
  { name: "FENCE_RADIUS", description: "Geofence radius (m)" },
  { name: "FENCE_ALT_MAX", description: "Geofence max altitude (m)" },
  { name: "RTL_ALT", description: "RTL altitude (cm)" },
  { name: "RTL_SPEED", description: "RTL speed (cm/s)" },
  { name: "ARMING_CHECK", description: "Pre-arm check bitmask" },
];

/** Failsafe-related parameter names for an autopilot ("px4" | "ardupilot"). */
export function failsafeParams(autopilot: string): FailsafeParam[] {
  const key = autopilot.trim().toLowerCase();
  if (key === "px4" || key === "px4autopilot") return [...PX4_FAILSAFE];
  if (key === "ardupilot" || key === "apm" || key === "arducopter" || key === "arduplane")
    return [...ARDUPILOT_FAILSAFE];
  return [];
}
