// Fixed-wing takeoff / landing mission patterns (PX4 SIH airplane and
// copter share the same MissionItem format; these are the FW-specific
// sequences). Headings are degrees clockwise from north; altitudes are
// metres relative to home/threshold (frame 3, GLOBAL_RELATIVE_ALT).
import { destinationPoint } from "./geo.ts";
import type { LatLon, LatLonAlt, MissionItem } from "./planio.ts";
import { makeMissionItem } from "./planio.ts";

// MAV_CMD ids used below.
export const CMD_NAV_WAYPOINT = 16;
export const CMD_NAV_LOITER_UNLIM = 17;
export const CMD_NAV_LOITER_TURNS = 18;
export const CMD_NAV_LOITER_TIME = 19;
export const CMD_NAV_LAND = 21;
export const CMD_NAV_TAKEOFF = 22;

export interface FixedWingTakeoffOptions {
  /** Climb-out distance from home to the loiter centre, metres.
   *  Default: max(300, alt * 8) — a shallow fixed-wing climb gradient. */
  climbDistanceM?: number;
  /** Loiter radius at the top of climb, metres (default 80). */
  loiterRadiusM?: number;
  /** Loiter turns to gain altitude (default 1). */
  loiterTurns?: number;
  frame?: number;
}

/**
 * Fixed-wing takeoff pattern:
 *   1. NAV_TAKEOFF at home, yaw = heading (launch direction)
 *   2. NAV_WAYPOINT halfway along the climb-out at alt/2
 *   3. NAV_LOITER_TURNS at the climb-out point at full alt, so the
 *      aircraft finishes climbing in a circle before departing.
 * Both airborne points lie on the heading ray from home.
 */
export function fixedWingTakeoffPattern(
  home: LatLon,
  headingDeg: number,
  alt: number,
  opts: FixedWingTakeoffOptions = {},
): MissionItem[] {
  if (!(alt > 0)) throw new Error("takeoff altitude must be positive");
  const frame = opts.frame ?? 3;
  const climbDistanceM = opts.climbDistanceM ?? Math.max(300, alt * 8);
  const mid = destinationPoint(home, headingDeg, climbDistanceM / 2);
  const top = destinationPoint(home, headingDeg, climbDistanceM);
  return [
    makeMissionItem({
      command: CMD_NAV_TAKEOFF,
      frame,
      lat: home.lat,
      lon: home.lon,
      alt,
      param4: headingDeg, // yaw / launch direction
    }),
    makeMissionItem({
      command: CMD_NAV_WAYPOINT,
      frame,
      lat: mid.lat,
      lon: mid.lon,
      alt: alt / 2,
      param4: headingDeg,
    }),
    makeMissionItem({
      command: CMD_NAV_LOITER_TURNS,
      frame,
      lat: top.lat,
      lon: top.lon,
      alt,
      param1: opts.loiterTurns ?? 1,
      param3: opts.loiterRadiusM ?? 80,
      param4: headingDeg,
    }),
  ];
}

export interface FixedWingLandingOptions {
  /** Distance from threshold to the final-approach fix, metres.
   *  Default: max(400, alt * 12) — roughly a 5 degree glide slope. */
  approachDistanceM?: number;
  /** Holding loiter radius, metres (default 80). */
  loiterRadiusM?: number;
  /** Holding loiter time, seconds (default 10). */
  loiterTimeSec?: number;
  /** Lateral offset of the holding point from the approach line, metres
   *  (default 200, to the right of the approach direction). */
  holdingOffsetM?: number;
  /** Altitude of the LAND item itself (threshold elevation rel. home, default 0). */
  thresholdAlt?: number;
  frame?: number;
}

/**
 * Fixed-wing landing pattern. `headingDeg` is the landing direction (the
 * direction of travel over the threshold); `alt` is the approach altitude
 * at the final-approach fix. Sequence:
 *   1. NAV_LOITER_TIME holding point abeam the approach fix, offset
 *      laterally so it does not sit on the glide path
 *   2. NAV_WAYPOINT final-approach fix on the runway centreline extension,
 *      approachDistanceM before the threshold, at alt
 *   3. NAV_WAYPOINT short-final point halfway in, at alt/2 (same line)
 *   4. NAV_LAND at the threshold, yaw = heading
 * Items 2-4 are collinear with the threshold along the landing heading,
 * giving a straight, descending final approach.
 */
export function fixedWingLandingPattern(
  threshold: LatLon,
  headingDeg: number,
  alt: number,
  opts: FixedWingLandingOptions = {},
): MissionItem[] {
  if (!(alt > 0)) throw new Error("approach altitude must be positive");
  const frame = opts.frame ?? 3;
  const approachDistanceM = opts.approachDistanceM ?? Math.max(400, alt * 12);
  const reciprocal = headingDeg + 180;
  const approachFix = destinationPoint(threshold, reciprocal, approachDistanceM);
  const shortFinal = destinationPoint(threshold, reciprocal, approachDistanceM / 2);
  const holding = destinationPoint(
    approachFix,
    headingDeg + 90,
    opts.holdingOffsetM ?? 200,
  );
  const item = (p: LatLonAlt, command: number, extra: Partial<MissionItem> = {}) =>
    makeMissionItem({
      command,
      frame,
      lat: p.lat,
      lon: p.lon,
      alt: p.alt,
      param4: headingDeg,
      ...extra,
    });
  return [
    item({ ...holding, alt }, CMD_NAV_LOITER_TIME, {
      param1: opts.loiterTimeSec ?? 10,
      param3: opts.loiterRadiusM ?? 80,
    }),
    item({ ...approachFix, alt }, CMD_NAV_WAYPOINT),
    item({ ...shortFinal, alt: alt / 2 }, CMD_NAV_WAYPOINT),
    item({ ...threshold, alt: opts.thresholdAlt ?? 0 }, CMD_NAV_LAND),
  ];
}
