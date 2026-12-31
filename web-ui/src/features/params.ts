// Parameter metadata helpers: search, categorisation, value validation.
// Covers common PX4 and ArduPilot parameter prefixes; anything unknown
// falls into "Other" rather than being guessed.

export interface ParamDef {
  name: string;
  value: number;
  /** MAV_PARAM_TYPE name ("REAL32", "INT32", ...) or numeric id. */
  type?: string | number;
  description?: string;
  min?: number;
  max?: number;
  unit?: string;
}

/**
 * Case-insensitive substring search over name and description.
 * Prefix matches on the name rank first, then other name matches,
 * then description-only matches. Empty query returns everything.
 */
export function searchParams(params: ParamDef[], query: string): ParamDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...params];
  const scored: { param: ParamDef; rank: number }[] = [];
  for (const param of params) {
    const name = param.name.toLowerCase();
    let rank = -1;
    if (name.startsWith(q)) rank = 0;
    else if (name.includes(q)) rank = 1;
    else if (param.description?.toLowerCase().includes(q)) rank = 2;
    if (rank >= 0) scored.push({ param, rank });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.param.name.localeCompare(b.param.name))
    .map((s) => s.param);
}

const CATEGORY_RULES: [RegExp, string][] = [
  // Failsafe first: FS_/NAV_*_ACT etc. would otherwise hit Navigation.
  [/^(FS_|NAV_RCL_ACT|NAV_DLL_ACT|COM_LOW_BAT_ACT|COM_RC_LOSS|FD_|BATT_FS|BATT_CRT|BATT_LOW)/, "Failsafe"],
  [/^(GF_|FENCE_|FENCE$)/, "Geofence"],
  [/^(BAT_|BATT_|BATT$)/, "Battery"],
  [/^(EKF2_|EKF3_|EK3_|EK2_|AHRS_|INS_)/, "Estimator"],
  [/^(SENS_|IMU_|CAL_|COMPASS|MAG_|BARO|ARSPD)/, "Sensors"],
  [/^(GPS_|GPS$|GPS\d_)/, "GPS"],
  [/^(RTL_|NAV_|WPNAV_|WP_|LOIT_|GUID_|CIRCLE_|MIS_|MISSION)/, "Navigation"],
  [/^(MC_|MPC_|ATC_|FW_|TECS_|VTOL_|Q_|ROLL_|PITCH_|YAW_)/, "Control"],
  [/^(MOT_|SERVO|PWM_|CA_|ACTUATOR)/, "Motors/Servos"],
  [/^(RC_|RC\d|RC$|MANUAL|COM_RC_)/, "RC"],
  [/^(SERIAL\d_|MAV_|TELEM|OSD_|ADSB_)/, "Serial/Telemetry"],
  [/^(SYS_|COM_|CBRK_|ARMING|ARM_|BRD_|FRAME_|MAV_SYS)/, "System"],
  [/^(CAM_|TRIG_|GIMBAL|MNT_|LGR_|PARACHUTE|GRIPPER|SPRAYER)/, "Payload"],
];

export function categorizeParam(name: string): string {
  const upper = name.toUpperCase();
  for (const [pattern, category] of CATEGORY_RULES) {
    if (pattern.test(upper)) return category;
  }
  return "Other";
}

export function groupParamsByCategory(
  params: ParamDef[],
): Record<string, ParamDef[]> {
  const groups: Record<string, ParamDef[]> = {};
  for (const param of params) {
    const category = categorizeParam(param.name);
    (groups[category] ??= []).push(param);
  }
  return groups;
}

const INTEGER_TYPES = new Set([
  "UINT8",
  "INT8",
  "UINT16",
  "INT16",
  "UINT32",
  "INT32",
  "UINT64",
  "INT64",
]);
// MAV_PARAM_TYPE ids: 1..8 integer, 9 REAL32, 10 REAL64.
function isIntegerType(type: string | number | undefined): boolean {
  if (typeof type === "string") return INTEGER_TYPES.has(type.toUpperCase());
  if (typeof type === "number") return type >= 1 && type <= 8;
  return false;
}

export interface ParamValidation {
  ok: boolean;
  errors: string[];
}

export function validateParamValue(
  def: Pick<ParamDef, "name" | "type" | "min" | "max">,
  value: number,
): ParamValidation {
  const errors: string[] = [];
  if (!Number.isFinite(value)) {
    errors.push(`${def.name}: value is not a finite number`);
    return { ok: false, errors };
  }
  if (isIntegerType(def.type) && !Number.isInteger(value)) {
    errors.push(`${def.name}: expected an integer, got ${value}`);
  }
  if (def.min !== undefined && value < def.min) {
    errors.push(`${def.name}: ${value} is below minimum ${def.min}`);
  }
  if (def.max !== undefined && value > def.max) {
    errors.push(`${def.name}: ${value} is above maximum ${def.max}`);
  }
  return { ok: errors.length === 0, errors };
}
