// Survey pattern generation. Polygon lawnmower reuses the existing
// utils/surveyGenerator (latitude/longitude points); corridor/structure/
// perimeter scans are built on geo.ts primitives.
import { generateLawnmowerPath } from "../utils/surveyGenerator.ts";
import { bearing, destinationPoint, haversine } from "./geo.ts";
import type { LatLon, LatLonAlt, MissionItem } from "./planio.ts";
import { makeMissionItem } from "./planio.ts";

export interface SurveyOptions {
  /** Line spacing in metres. */
  spacing: number;
  /** Scan-line direction, degrees (passed to generateLawnmowerPath). */
  angleDeg?: number;
  alt: number;
  reverseStart?: boolean;
  /** MAV_CMD for generated items, default 16 (NAV_WAYPOINT). */
  command?: number;
  frame?: number;
  /** param1 (hold time) for generated items. */
  holdTime?: number;
}

function toMission(
  points: (LatLon & { alt?: number })[],
  opts: { alt: number; command?: number; frame?: number; holdTime?: number },
): MissionItem[] {
  return points.map((p) =>
    makeMissionItem({
      command: opts.command ?? 16,
      frame: opts.frame ?? 3,
      lat: p.lat,
      lon: p.lon,
      alt: p.alt ?? opts.alt,
      param1: opts.holdTime ?? 0,
    }),
  );
}

/** Lawnmower survey over a polygon, as mission items. */
export function surveyToMission(polygon: LatLon[], opts: SurveyOptions): MissionItem[] {
  const path = generateLawnmowerPath(
    polygon.map((p) => ({ latitude: p.lat, longitude: p.lon })),
    opts.spacing,
    opts.angleDeg ?? 0,
    opts.reverseStart ?? false,
  );
  return toMission(
    path.map((p) => ({ lat: p.latitude, lon: p.longitude })),
    opts,
  );
}

/**
 * Corridor scan along a polyline: parallel offset lines covering `width`
 * metres, `spacing` metres apart, flown boustrophedon. Offset lines follow
 * the polyline bends (joint normals are averaged), so point count is
 * lines × polyline points.
 */
export function corridorScan(
  points: LatLon[],
  width: number,
  spacing: number,
): LatLon[] {
  if (points.length < 2 || width <= 0 || spacing <= 0) return [];
  const offsets: number[] = [];
  if (width <= spacing) {
    offsets.push(0);
  } else {
    for (let o = -width / 2 + spacing / 2; o <= width / 2 - spacing / 2 + 1e-9; o += spacing) {
      offsets.push(o);
    }
  }
  // Per-vertex normal bearing (average of adjacent segment normals).
  const normals = points.map((_, i) => {
    const segBearings: number[] = [];
    if (i > 0) segBearings.push(bearing(points[i - 1], points[i]));
    if (i < points.length - 1) segBearings.push(bearing(points[i], points[i + 1]));
    // Average as unit vectors to avoid wrap-around issues.
    let x = 0;
    let y = 0;
    for (const b of segBearings) {
      x += Math.sin((b * Math.PI) / 180);
      y += Math.cos((b * Math.PI) / 180);
    }
    const dir = (Math.atan2(x, y) * 180) / Math.PI;
    return dir + 90; // right-hand normal
  });

  const path: LatLon[] = [];
  offsets.forEach((offset, lineIdx) => {
    const line = points.map((p, i) =>
      offset === 0 ? { ...p } : destinationPoint(p, normals[i], offset),
    );
    if (lineIdx % 2 === 1) line.reverse();
    path.push(...line);
  });
  return path;
}

export function corridorToMission(
  points: LatLon[],
  width: number,
  spacing: number,
  opts: { alt: number; command?: number; frame?: number; holdTime?: number },
): MissionItem[] {
  return toMission(corridorScan(points, width, spacing), opts);
}

export interface StructureScanOptions {
  pointsPerLayer?: number;
  /** Vertical spacing between layers, metres (default 5). */
  layerSpacing?: number;
  startBearingDeg?: number;
  /** Alternate orbit direction per layer (default true). */
  alternateDirection?: boolean;
}

/**
 * Structure scan: concentric orbit rings of `radius` around `center`,
 * `layers` rings starting at `height` and rising by layerSpacing.
 * Each ring closes back on its start point.
 */
export function structureScan(
  center: LatLon,
  radius: number,
  height: number,
  layers: number,
  opts: StructureScanOptions = {},
): LatLonAlt[] {
  const perLayer = Math.max(3, opts.pointsPerLayer ?? 12);
  const layerSpacing = opts.layerSpacing ?? 5;
  const start = opts.startBearingDeg ?? 0;
  const points: LatLonAlt[] = [];
  for (let layer = 0; layer < layers; layer++) {
    const alt = height + layer * layerSpacing;
    const reverse = (opts.alternateDirection ?? true) && layer % 2 === 1;
    for (let i = 0; i <= perLayer; i++) {
      const step = reverse ? perLayer - i : i;
      const brg = start + (step * 360) / perLayer;
      points.push({ ...destinationPoint(center, brg, radius), alt });
    }
  }
  return points;
}

export function structureToMission(
  center: LatLon,
  radius: number,
  height: number,
  layers: number,
  opts: StructureScanOptions & { command?: number; frame?: number; holdTime?: number } = {},
): MissionItem[] {
  return toMission(structureScan(center, radius, height, layers, opts), {
    alt: height,
    ...opts,
  });
}

/**
 * Perimeter scan: fly the polygon vertices (closed loop) at `alt`.
 * `insetM` shrinks the loop toward the centroid by that many metres
 * (approximate; exact polygon offsetting is out of scope).
 */
export function perimeterScan(
  polygon: LatLon[],
  alt: number,
  insetM = 0,
): LatLonAlt[] {
  if (polygon.length < 3) return [];
  let ring = polygon;
  if (insetM > 0) {
    const centroid = {
      lat: polygon.reduce((s, p) => s + p.lat, 0) / polygon.length,
      lon: polygon.reduce((s, p) => s + p.lon, 0) / polygon.length,
    };
    ring = polygon.map((p) => {
      const dist = haversine(p, centroid);
      const move = Math.min(insetM, dist);
      return destinationPoint(p, bearing(p, centroid), move);
    });
  }
  return [...ring, ring[0]].map((p) => ({ ...p, alt }));
}

export function perimeterToMission(
  polygon: LatLon[],
  alt: number,
  opts: { insetM?: number; command?: number; frame?: number; holdTime?: number } = {},
): MissionItem[] {
  return toMission(perimeterScan(polygon, alt, opts.insetM ?? 0), { alt, ...opts });
}
