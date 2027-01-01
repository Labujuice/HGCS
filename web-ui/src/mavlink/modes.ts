/**
 * Flight-mode tables: PX4 (custom_mode main/sub encoding) and ArduPilot
 * (copter / plane / rover / sub plain integer modes).
 */

// ---- PX4 -----------------------------------------------------------------
// custom_mode = (sub_mode << 24) | (main_mode << 16); low 16 bits unused.
export const PX4_MAIN_MODE = {
  MANUAL: 1, ALTCTL: 2, POSCTL: 3, AUTO: 4, ACRO: 5, OFFBOARD: 6,
  STABILIZED: 7, RATTITUDE: 8, SIMPLE: 9,
} as const;
export const PX4_AUTO_SUB_MODE = {
  READY: 1, TAKEOFF: 2, LOITER: 3, MISSION: 4, RTL: 5, LAND: 6, RTGS: 7,
  FOLLOW_TARGET: 8, PRECLAND: 9, VTOL_TAKEOFF: 10, EXTERNAL1: 11, EXTERNAL2: 12,
} as const;

export interface Px4Mode { name: string; main: number; sub: number }

/** QGC-style display names. */
export const PX4_MODES: Px4Mode[] = [
  { name: 'Manual', main: 1, sub: 0 },
  { name: 'Altitude', main: 2, sub: 0 },
  { name: 'Position', main: 3, sub: 0 },
  { name: 'Acro', main: 5, sub: 0 },
  { name: 'Offboard', main: 6, sub: 0 },
  { name: 'Stabilized', main: 7, sub: 0 },
  { name: 'Rattitude', main: 8, sub: 0 },
  { name: 'Takeoff', main: 4, sub: 2 },
  { name: 'Hold', main: 4, sub: 3 },
  { name: 'Mission', main: 4, sub: 4 },
  { name: 'Return', main: 4, sub: 5 },
  { name: 'Land', main: 4, sub: 6 },
  { name: 'Follow Me', main: 4, sub: 8 },
  { name: 'Precision Land', main: 4, sub: 9 },
];

export function encodePx4CustomMode(main: number, sub = 0): number {
  return (((sub & 0xff) << 24) | ((main & 0xff) << 16)) >>> 0;
}

export function decodePx4CustomMode(customMode: number): { main: number; sub: number } {
  return { main: (customMode >> 16) & 0xff, sub: (customMode >> 24) & 0xff };
}

export function px4ModeName(customMode: number): string {
  const { main, sub } = decodePx4CustomMode(customMode);
  const hit = PX4_MODES.find((m) => m.main === main && m.sub === sub);
  if (hit) return hit.name;
  if (main === PX4_MAIN_MODE.AUTO) return `Auto (${sub})`;
  return `Mode ${main}/${sub}`;
}

export function px4ModeByName(name: string): Px4Mode | undefined {
  return PX4_MODES.find((m) => m.name.toLowerCase() === name.toLowerCase());
}

// ---- ArduPilot -------------------------------------------------------------
export const APM_COPTER_MODES: Record<string, number> = {
  STABILIZE: 0, ACRO: 1, ALT_HOLD: 2, AUTO: 3, GUIDED: 4, LOITER: 5, RTL: 6,
  CIRCLE: 7, LAND: 9, DRIFT: 11, SPORT: 13, FLIP: 14, AUTOTUNE: 15,
  POSHOLD: 16, BRAKE: 17, THROW: 18, AVOID_ADSB: 19, GUIDED_NOGPS: 20,
  SMART_RTL: 21, FLOWHOLD: 22, FOLLOW: 23, ZIGZAG: 24, SYSTEMID: 25,
  AUTOROTATE: 26, AUTO_RTL: 27, TURTLE: 28,
};
export const APM_PLANE_MODES: Record<string, number> = {
  MANUAL: 0, CIRCLE: 1, STABILIZE: 2, TRAINING: 3, ACRO: 4, FBWA: 5,
  FBWB: 6, CRUISE: 7, AUTOTUNE: 8, AUTO: 10, RTL: 11, LOITER: 12,
  TAKEOFF: 13, AVOID_ADSB: 14, GUIDED: 15, INITIALISING: 16, QSTABILIZE: 17,
  QHOVER: 18, QLOITER: 19, QLAND: 20, QRTL: 21, QAUTOTUNE: 22, QACRO: 23,
  THERMAL: 24, LOITER_ALT_QLAND: 25,
};
export const APM_ROVER_MODES: Record<string, number> = {
  MANUAL: 0, ACRO: 1, STEERING: 3, HOLD: 4, LOITER: 5, FOLLOW: 6,
  SIMPLE: 7, DOCK: 8, CIRCLE: 9, AUTO: 10, RTL: 11, SMART_RTL: 12,
  GUIDED: 15, INITIALISING: 16,
};
export const APM_SUB_MODES: Record<string, number> = {
  STABILIZE: 0, ACRO: 1, ALT_HOLD: 2, AUTO: 3, GUIDED: 4, CIRCLE: 7,
  SURFACE: 9, POSHOLD: 16, MANUAL: 19, MOTOR_DETECT: 20, SURFTRAK: 21,
};

export type ApmVehicleKind = 'copter' | 'plane' | 'rover' | 'sub';

export function apmModeTable(kind: ApmVehicleKind): Record<string, number> {
  switch (kind) {
    case 'plane': return APM_PLANE_MODES;
    case 'rover': return APM_ROVER_MODES;
    case 'sub': return APM_SUB_MODES;
    default: return APM_COPTER_MODES;
  }
}

export function apmKindFromVehicleType(vehicleType: number): ApmVehicleKind {
  if (vehicleType === 1 || (vehicleType >= 19 && vehicleType <= 25)) return 'plane';
  if (vehicleType === 10 || vehicleType === 11) return 'rover';
  if (vehicleType === 12) return 'sub';
  return 'copter';
}

export function apmModeName(customMode: number, vehicleType = 2): string {
  const table = apmModeTable(apmKindFromVehicleType(vehicleType));
  for (const [name, value] of Object.entries(table)) {
    if (value === customMode) return name;
  }
  return `Mode ${customMode}`;
}

// UI display names ("Guided", "AltHold", "Auto RTL", "Heli_Autorotate")
// differ from the canonical table keys ("GUIDED", "ALT_HOLD", "AUTO_RTL",
// "AUTOROTATE"). Normalise by upper-casing and dropping separators, then
// resolve a few display aliases that normalisation alone cannot bridge.
const APM_MODE_ALIASES: Record<string, string> = {
  HELIAUTOROTATE: 'AUTOROTATE',
  STABILIZED: 'STABILIZE',
  INITIALIZING: 'INITIALISING',
  DEPTHHOLD: 'ALT_HOLD', // ArduSub display name
  POSITIONHOLD: 'POSHOLD',
  RETURN: 'RTL',
  RETURNTOHOME: 'RTL',
  RETURNTOLAUNCH: 'RTL',
};

function normalizeModeKey(name: string): string {
  return name.toUpperCase().replace(/[\s_-]+/g, '');
}

/**
 * Look up an ArduPilot mode value by name, accepting any casing/separator
 * style ("Guided", "GUIDED", "AltHold", "alt_hold", "AUTO", "Auto RTL").
 * `vehicleType` is a MAV_TYPE number (default 2 = quadrotor/copter) or an
 * ApmVehicleKind; it selects the copter/plane/rover/sub table.
 * Returns undefined when the mode does not exist for that vehicle kind.
 */
export function lookupApmMode(
  name: string,
  vehicleType: number | ApmVehicleKind = 2,
): number | undefined {
  const kind = typeof vehicleType === 'string'
    ? vehicleType
    : apmKindFromVehicleType(vehicleType);
  const table = apmModeTable(kind);
  const wanted = normalizeModeKey(name);
  const aliased = APM_MODE_ALIASES[wanted];
  for (const [key, value] of Object.entries(table)) {
    if (normalizeModeKey(key) === wanted) return value;
    if (aliased !== undefined && key === aliased) return value;
  }
  return undefined;
}

/** Like lookupApmMode, but throws when the mode is unknown. */
export function normalizeApmMode(
  name: string,
  vehicleType: number | ApmVehicleKind = 2,
): number {
  const value = lookupApmMode(name, vehicleType);
  if (value === undefined) {
    const kind = typeof vehicleType === 'string'
      ? vehicleType
      : apmKindFromVehicleType(vehicleType);
    throw new Error(`Unknown ArduPilot mode: ${name} (${kind})`);
  }
  return value;
}

/**
 * Display name for a heartbeat's custom_mode.
 * autopilot: MAV_AUTOPILOT (12 = PX4, 3 = ArduPilotMega).
 */
export function modeName(autopilot: number, customMode: number, vehicleType = 2): string {
  if (autopilot === 12) return px4ModeName(customMode);
  if (autopilot === 3) return apmModeName(customMode, vehicleType);
  return `Mode ${customMode}`;
}
