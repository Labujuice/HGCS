// Gamepad -> MAVLink MANUAL_CONTROL mapping (pure functions).
// gamepadToManualControl axes are -1000..1000: x = pitch (forward +),
// y = roll (right +), z = throttle (up +, centred stick = 0), r = yaw
// (clockwise +). On the wire MANUAL_CONTROL.z is 0..1000 (500 = neutral)
// and buttons is uint16 — ALWAYS pass through encodeManualControl before
// sending, and throttle sends to <= MANUAL_CONTROL_MAX_HZ (never send
// unthrottled from requestAnimationFrame: 60-144 Hz floods a 57600-baud
// telemetry radio).

export interface JoystickMapping {
  /** Axis indices into the gamepad axes array. */
  xAxis: number;
  yAxis: number;
  zAxis: number;
  rAxis: number;
  invertX?: boolean;
  invertY?: boolean;
  invertZ?: boolean;
  invertR?: boolean;
  /** Deadzone fraction 0..1 applied per axis (default 0.1). */
  deadzone?: number;
}

/**
 * Default mapping for a standard-mapping gamepad: left stick = roll/pitch,
 * right stick = yaw/throttle. Stick up reads -1, so pitch and throttle
 * are inverted to make "push up" positive.
 */
export const DEFAULT_MAPPING: JoystickMapping = {
  xAxis: 1,
  yAxis: 0,
  zAxis: 3,
  rAxis: 2,
  invertX: true,
  invertZ: true,
  deadzone: 0.1,
};

export type ButtonInput =
  | boolean
  | number
  | { pressed: boolean; value?: number };

export interface ManualControl {
  x: number;
  y: number;
  /** Throttle -1000..1000 here; encodeManualControl maps it to wire 0..1000. */
  z: number;
  r: number;
  /** Bitmask of pressed buttons (bit i = button i); uint16 on the wire. */
  buttons: number;
}

/** Wire-format MANUAL_CONTROL fields, ready for sendMessage(69, ...). */
export interface ManualControlWire {
  x: number; // -1000..1000
  y: number; // -1000..1000
  z: number; // 0..1000 (500 = neutral throttle)
  r: number; // -1000..1000
  buttons: number; // uint16 bitmask
}

const clampAxis = (v: number): number =>
  Math.round(Math.max(-1000, Math.min(1000, Number.isFinite(v) ? v : 0)));

/**
 * Convert centred-stick axes (-1000..1000) to MANUAL_CONTROL wire values:
 * z is offset/clamped to 0..1000 (-1000 -> 0, 0 -> 500, 1000 -> 1000),
 * x/y/r are clamped to -1000..1000, buttons masked to uint16.
 */
export function encodeManualControl(input: {
  x: number;
  y: number;
  z: number;
  r?: number;
  buttons?: number;
}): ManualControlWire {
  return {
    x: clampAxis(input.x),
    y: clampAxis(input.y),
    z: Math.round((clampAxis(input.z) + 1000) / 2),
    r: clampAxis(input.r ?? 0),
    buttons: (input.buttons ?? 0) & 0xffff,
  };
}

/** MANUAL_CONTROL send-rate cap; 25 Hz is plenty for stick input. */
export const MANUAL_CONTROL_MAX_HZ = 25;
export const MANUAL_CONTROL_MIN_INTERVAL_MS = 1000 / MANUAL_CONTROL_MAX_HZ; // 40 ms

/** True when at least 1/maxHz has elapsed since the last send. */
export function shouldSendManualControl(
  lastSentMs: number,
  nowMs: number,
  maxHz: number = MANUAL_CONTROL_MAX_HZ,
): boolean {
  return nowMs - lastSentMs >= 1000 / Math.max(1, maxHz);
}

/**
 * Stateful rate limiter for a requestAnimationFrame joystick loop:
 *   const throttle = createManualControlThrottle();
 *   // per frame: if (throttle.trySend()) send(encodeManualControl(...));
 */
export function createManualControlThrottle(
  maxHz: number = MANUAL_CONTROL_MAX_HZ,
): { trySend(nowMs?: number): boolean; reset(): void } {
  const intervalMs = 1000 / Math.max(1, maxHz);
  let lastSentMs = Number.NEGATIVE_INFINITY;
  return {
    trySend(nowMs: number = Date.now()): boolean {
      if (nowMs - lastSentMs < intervalMs) return false;
      lastSentMs = nowMs;
      return true;
    },
    reset(): void {
      lastSentMs = Number.NEGATIVE_INFINITY;
    },
  };
}

function axisValue(
  axes: readonly number[],
  index: number,
  invert: boolean | undefined,
  deadzone: number,
): number {
  let v = axes[index] ?? 0;
  if (!Number.isFinite(v)) v = 0;
  v = Math.max(-1, Math.min(1, v));
  if (invert) v = -v;
  const dz = Math.max(0, Math.min(0.99, deadzone));
  const magnitude = Math.abs(v);
  if (magnitude <= dz) return 0;
  // Rescale so the usable travel still spans the full range.
  const scaled = ((magnitude - dz) / (1 - dz)) * Math.sign(v);
  return Math.round(scaled * 1000);
}

export function gamepadToManualControl(
  axes: readonly number[],
  buttons: readonly ButtonInput[],
  mapping: JoystickMapping = DEFAULT_MAPPING,
): ManualControl {
  const dz = mapping.deadzone ?? 0.1;
  let mask = 0;
  // MANUAL_CONTROL.buttons is uint16: only the first 16 buttons fit.
  buttons.slice(0, 16).forEach((button, i) => {
    const pressed =
      typeof button === "boolean"
        ? button
        : typeof button === "number"
          ? button > 0.5
          : button.pressed;
    if (pressed) mask = (mask | (1 << i)) & 0xffff;
  });
  return {
    x: axisValue(axes, mapping.xAxis, mapping.invertX, dz),
    y: axisValue(axes, mapping.yAxis, mapping.invertY, dz),
    z: axisValue(axes, mapping.zAxis, mapping.invertZ, dz),
    r: axisValue(axes, mapping.rAxis, mapping.invertR, dz),
    buttons: mask,
  };
}
