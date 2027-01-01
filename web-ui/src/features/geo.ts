// Pure geodesy / mission-geometry helpers. No DOM, no network in tests:
// fetchElevation takes an injectable fetch implementation.
import type { LatLon, MissionItem, PlanData } from "./planio.ts";

export const EARTH_RADIUS_M = 6371000;

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Great-circle distance in metres. */
export function haversine(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing from a to b, degrees clockwise from north, 0..360. */
export function bearing(a: LatLon, b: LatLon): number {
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(toRad(b.lat));
  const x =
    Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) -
    Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Point reached travelling distanceM metres from p along bearingDeg. */
export function destinationPoint(p: LatLon, bearingDeg: number, distanceM: number): LatLon {
  const d = distanceM / EARTH_RADIUS_M;
  const br = toRad(bearingDeg);
  const lat1 = toRad(p.lat);
  const lon1 = toRad(p.lon);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(br),
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(br) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
    );
  return { lat: toDeg(lat2), lon: ((toDeg(lon2) + 540) % 360) - 180 };
}

export interface MissionStats {
  distanceM: number;
  etaSec: number;
  count: number;
}

/**
 * Total path length (3-D legs: horizontal haversine combined with the
 * altitude delta) and ETA at a constant cruise speed.
 * Items without a position (lat=lon=0, e.g. DO_JUMP) are skipped for
 * distance but still counted in `count`.
 */
export function missionStats(
  items: Pick<MissionItem, "lat" | "lon" | "alt">[],
  speedMps: number,
): MissionStats {
  const positioned = items.filter((i) => i.lat !== 0 || i.lon !== 0);
  let distanceM = 0;
  for (let i = 1; i < positioned.length; i++) {
    const horiz = haversine(positioned[i - 1], positioned[i]);
    const vert = positioned[i].alt - positioned[i - 1].alt;
    distanceM += Math.hypot(horiz, vert);
  }
  return {
    distanceM,
    etaSec: speedMps > 0 ? distanceM / speedMps : Number.POSITIVE_INFINITY,
    count: items.length,
  };
}

export interface TerrainSample {
  index: number;
  lat: number;
  lon: number;
  alt: number;
  terrainM: number;
  /** alt - terrainM; negative means the item is below terrain. */
  clearanceM: number;
}

export function terrainProfile(
  items: Pick<MissionItem, "lat" | "lon" | "alt">[],
  elevationFn: (lat: number, lon: number) => number,
): TerrainSample[] {
  return items.map((item, index) => {
    const terrainM = elevationFn(item.lat, item.lon);
    return {
      index,
      lat: item.lat,
      lon: item.lon,
      alt: item.alt,
      terrainM,
      clearanceM: item.alt - terrainM,
    };
  });
}

export async function terrainProfileAsync(
  items: Pick<MissionItem, "lat" | "lon" | "alt">[],
  elevationFn: (points: LatLon[]) => Promise<number[]>,
): Promise<TerrainSample[]> {
  const elevations = await elevationFn(items.map((i) => ({ lat: i.lat, lon: i.lon })));
  return items.map((item, index) => ({
    index,
    lat: item.lat,
    lon: item.lon,
    alt: item.alt,
    terrainM: elevations[index],
    clearanceM: item.alt - elevations[index],
  }));
}

/** Open-Meteo elevation API URL for a batch of points (pure string building). */
export function buildElevationUrl(points: LatLon[]): string {
  const lat = points.map((p) => p.lat.toFixed(6)).join(",");
  const lon = points.map((p) => p.lon.toFixed(6)).join(",");
  return `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`;
}

/** Parse an Open-Meteo elevation response body ({ elevation: number[] }). */
export function parseElevationResponse(json: unknown, expectedCount?: number): number[] {
  if (typeof json !== "object" || json === null) {
    throw new Error("elevation response is not an object");
  }
  const elevation = (json as { elevation?: unknown }).elevation;
  if (!Array.isArray(elevation) || elevation.some((v) => typeof v !== "number")) {
    throw new Error("elevation response has no numeric elevation array");
  }
  if (expectedCount !== undefined && elevation.length !== expectedCount) {
    throw new Error(
      `elevation response count ${elevation.length} != requested ${expectedCount}`,
    );
  }
  return elevation as number[];
}

export type FetchLike = (
  url: string,
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Fetch terrain elevations (metres AMSL) for points via Open-Meteo. */
export async function fetchElevation(
  points: LatLon[],
  fetchFn: FetchLike = (url) => fetch(url),
): Promise<number[]> {
  if (points.length === 0) return [];
  const res = await fetchFn(buildElevationUrl(points));
  if (!res.ok) throw new Error(`elevation request failed: HTTP ${res.status}`);
  return parseElevationResponse(await res.json(), points.length);
}

/** Ray-casting point-in-polygon; points on an edge count as inside. */
export function pointInPolygon(point: LatLon, polygon: LatLon[]): boolean {
  if (polygon.length < 3) return false;
  // Boundary check (in degree space; adequate for fence-scale polygons).
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[j];
    const b = polygon[i];
    const cross =
      (point.lon - a.lon) * (b.lat - a.lat) - (point.lat - a.lat) * (b.lon - a.lon);
    if (
      Math.abs(cross) < 1e-12 &&
      point.lon >= Math.min(a.lon, b.lon) - 1e-12 &&
      point.lon <= Math.max(a.lon, b.lon) + 1e-12 &&
      point.lat >= Math.min(a.lat, b.lat) - 1e-12 &&
      point.lat <= Math.max(a.lat, b.lat) + 1e-12
    ) {
      return true;
    }
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lon;
    const yi = polygon[i].lat;
    const xj = polygon[j].lon;
    const yj = polygon[j].lat;
    if (
      yi > point.lat !== yj > point.lat &&
      point.lon < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi
    ) {
      inside = !inside;
    }
  }
  return inside;
}

export interface FenceCheck {
  violated: boolean;
  reasons: string[];
}

/**
 * Geofence check honouring each zone's `inclusion` flag:
 * - inclusion zones (inclusion !== false): when any exist, the position
 *   must be inside at least one inclusion polygon and at least one
 *   inclusion circle (each shape class checked independently, as before);
 * - exclusion zones (inclusion === false, no-fly): being inside ANY
 *   exclusion polygon or circle is a violation.
 * An empty fence never violates.
 */
export function fenceViolation(pos: LatLon, fence: PlanData["fence"]): FenceCheck {
  const reasons: string[] = [];
  const inclusionPolys = fence.polygons.filter((p) => p.inclusion !== false);
  const exclusionPolys = fence.polygons.filter((p) => p.inclusion === false);
  const inclusionCircles = fence.circles.filter((c) => c.inclusion !== false);
  const exclusionCircles = fence.circles.filter((c) => c.inclusion === false);
  if (
    inclusionPolys.length > 0 &&
    !inclusionPolys.some((poly) => pointInPolygon(pos, poly.points))
  ) {
    reasons.push("outside all inclusion polygons");
  }
  if (exclusionPolys.some((poly) => pointInPolygon(pos, poly.points))) {
    reasons.push("inside an exclusion (no-fly) polygon");
  }
  if (
    inclusionCircles.length > 0 &&
    !inclusionCircles.some((c) => haversine(pos, c) <= c.radius)
  ) {
    reasons.push("outside all inclusion circles");
  }
  if (exclusionCircles.some((c) => haversine(pos, c) <= c.radius)) {
    reasons.push("inside an exclusion (no-fly) circle");
  }
  return { violated: reasons.length > 0, reasons };
}

export function isInsideFence(pos: LatLon, fence: PlanData["fence"]): boolean {
  return !fenceViolation(pos, fence).violated;
}
