// Gamepad -> MAVLink MANUAL_CONTROL mapping (pure function).
// Output axes are -1000..1000: x = pitch (forward +), y = roll (right +),
// z = throttle (up +), r = yaw (clockwise +). Note MANUAL_CONTROL's z is
// conventionally 0..1000 on the wire; the integrator offsets if needed.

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
  z: number;
  r: number;
  /** Bitmask of pressed buttons (bit i = button i), up to 32 buttons. */
  buttons: number;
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
  buttons.slice(0, 32).forEach((button, i) => {
    const pressed =
      typeof button === "boolean"
        ? button
        : typeof button === "number"
          ? button > 0.5
          : button.pressed;
    if (pressed) mask = (mask | (1 << i)) >>> 0;
  });
  return {
    x: axisValue(axes, mapping.xAxis, mapping.invertX, dz),
    y: axisValue(axes, mapping.yAxis, mapping.invertY, dz),
    z: axisValue(axes, mapping.zAxis, mapping.invertZ, dz),
    r: axisValue(axes, mapping.rAxis, mapping.invertR, dz),
    buttons: mask,
  };
}
