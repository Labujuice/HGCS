// Mission plan import/export: QGC .plan JSON, KML, GPX, and parameter files.
// All parsing is regex/string based (no DOM) so it runs in Node tests.
// MissionItem uses numeric MAVLink command/frame ids, unlike the string
// command union of components/Map.tsx's Waypoint — the two are separate
// layers (map editing vs. wire/file format) and intentionally not merged.

export interface LatLon {
  lat: number;
  lon: number;
}

export interface LatLonAlt extends LatLon {
  alt: number;
}

export interface MissionItem {
  /** MAV_CMD id, e.g. 16 = NAV_WAYPOINT, 22 = NAV_TAKEOFF, 21 = NAV_LAND. */
  command: number;
  /** MAV_FRAME id, e.g. 3 = GLOBAL_RELATIVE_ALT. */
  frame: number;
  lat: number;
  lon: number;
  alt: number;
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  autocontinue?: boolean;
  /** Set for QGC ComplexItem (e.g. "survey"); exported as a ComplexItem. */
  complexType?: string;
}

/**
 * Geofence zones. `inclusion: true` (the default) = inclusion/protected
 * zone: the vehicle must stay INSIDE (MAV_CMD 5001 polygon / 5003 circle).
 * `inclusion: false` = exclusion/no-fly zone: the vehicle must stay
 * OUTSIDE (5002 polygon / 5004 circle). Never drop or invert this flag:
 * uploading an inclusion zone as exclusion makes the autopilot treat the
 * safe area as a no-fly zone.
 */
export interface FencePolygon {
  inclusion: boolean;
  points: LatLon[];
}

export interface FenceCircle extends LatLon {
  radius: number;
  inclusion: boolean;
}

export interface PlanData {
  mission: MissionItem[];
  fence: {
    polygons: FencePolygon[];
    circles: FenceCircle[];
  };
  rally: LatLonAlt[];
  home?: LatLonAlt;
}

export function makeFencePolygon(points: LatLon[], inclusion = true): FencePolygon {
  return { inclusion, points };
}

export function makeFenceCircle(
  lat: number,
  lon: number,
  radius: number,
  inclusion = true,
): FenceCircle {
  return { lat, lon, radius, inclusion };
}

/** MAV_CMD for a fence polygon vertex: 5001 inclusion, 5002 exclusion. */
export function fencePolygonCommand(inclusion: boolean): 5001 | 5002 {
  return inclusion ? 5001 : 5002;
}

/** MAV_CMD for a fence circle: 5003 inclusion, 5004 exclusion. */
export function fenceCircleCommand(inclusion: boolean): 5003 | 5004 {
  return inclusion ? 5003 : 5004;
}

export function emptyPlan(): PlanData {
  return { mission: [], fence: { polygons: [], circles: [] }, rally: [] };
}

export function makeMissionItem(partial: Partial<MissionItem> = {}): MissionItem {
  return {
    command: 16,
    frame: 3,
    lat: 0,
    lon: 0,
    alt: 0,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    autocontinue: true,
    ...partial,
  };
}

// ---------------------------------------------------------------- .plan JSON

interface QgcSimpleItem {
  AMSLAltAboveTerrain: null;
  Altitude: number;
  AltitudeMode: number;
  autoContinue: boolean;
  command: number;
  doJumpId: number;
  frame: number;
  params: number[];
  type: "SimpleItem";
}

function toQgcItem(item: MissionItem, index: number): Record<string, unknown> {
  const params = [
    item.param1,
    item.param2,
    item.param3,
    item.param4,
    item.lat,
    item.lon,
    item.alt,
  ];
  if (item.complexType) {
    // Minimal ComplexItem. QGC keeps the generated SimpleItems under
    // TransectStyleComplexItem.Items; we also keep `params`/`command` at the
    // top level (extra fields QGC ignores) so our own import round-trips.
    return {
      autoContinue: item.autocontinue ?? true,
      command: item.command,
      complexItemType: item.complexType,
      doJumpId: index + 1,
      frame: item.frame,
      params,
      TransectStyleComplexItem: {
        CameraCalc: {},
        Items: [
          {
            AMSLAltAboveTerrain: null,
            Altitude: item.alt,
            AltitudeMode: 1,
            autoContinue: item.autocontinue ?? true,
            command: item.command,
            doJumpId: index + 1,
            frame: item.frame,
            params,
            type: "SimpleItem",
          } satisfies QgcSimpleItem,
        ],
        Refly90Degrees: false,
        TurnAroundDistance: 0,
        VisualTransectPoints: [[item.lat, item.lon]],
        version: 1,
      },
      type: "ComplexItem",
      version: 1,
    };
  }
  return {
    AMSLAltAboveTerrain: null,
    Altitude: item.alt,
    AltitudeMode: 1,
    autoContinue: item.autocontinue ?? true,
    command: item.command,
    doJumpId: index + 1,
    frame: item.frame,
    params,
    type: "SimpleItem",
  } satisfies QgcSimpleItem;
}

/** Serialise to QGroundControl .plan JSON. */
export function exportPlan(plan: PlanData): string {
  const doc = {
    fileType: "Plan",
    groundStation: "HGCS",
    version: 1,
    mission: {
      cruiseSpeed: 15,
      firmwareType: 12,
      globalPlanAltitudeMode: 1,
      hoverSpeed: 5,
      items: plan.mission.map(toQgcItem),
      plannedHomePosition: plan.home
        ? [plan.home.lat, plan.home.lon, plan.home.alt]
        : [0, 0, 0],
      vehicleType: 2,
      version: 2,
    },
    geoFence: {
      circles: plan.fence.circles.map((c) => ({
        circle: { center: [c.lat, c.lon], radius: c.radius },
        inclusion: c.inclusion !== false,
        version: 1,
      })),
      polygons: plan.fence.polygons.map((poly) => ({
        inclusion: poly.inclusion !== false,
        polygon: poly.points.map((p) => [p.lat, p.lon]),
        version: 1,
      })),
      version: 2,
    },
    rallyPoints: {
      points: plan.rally.map((p) => [p.lat, p.lon, p.alt]),
      version: 2,
    },
  };
  return JSON.stringify(doc, null, 2);
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function itemFromQgc(raw: Record<string, unknown>): MissionItem[] {
  if (raw.type === "ComplexItem") {
    // Prefer our own top-level params (exact round-trip); otherwise flatten
    // the generated SimpleItems QGC stored inside the complex item.
    if (Array.isArray(raw.params)) {
      return [
        {
          ...simpleFromQgc(raw),
          complexType:
            typeof raw.complexItemType === "string" ? raw.complexItemType : "complex",
        },
      ];
    }
    const transect = raw.TransectStyleComplexItem as
      | { Items?: unknown[] }
      | undefined;
    const nested = transect?.Items ?? (raw.items as unknown[] | undefined) ?? [];
    return nested
      .filter((n): n is Record<string, unknown> => typeof n === "object" && n !== null)
      .flatMap(itemFromQgc);
  }
  return [simpleFromQgc(raw)];
}

function simpleFromQgc(raw: Record<string, unknown>): MissionItem {
  const params = Array.isArray(raw.params) ? raw.params : [];
  return {
    command: num(raw.command, 16),
    frame: num(raw.frame, 3),
    param1: num(params[0]),
    param2: num(params[1]),
    param3: num(params[2]),
    param4: num(params[3]),
    lat: num(params[4]),
    lon: num(params[5]),
    alt: params.length > 6 ? num(params[6]) : num(raw.Altitude),
    autocontinue: raw.autoContinue !== false,
  };
}

/** Parse QGroundControl .plan JSON. Throws on malformed input. */
export function importPlan(text: string): PlanData {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("plan file is not valid JSON");
  }
  if (doc.fileType !== undefined && doc.fileType !== "Plan") {
    throw new Error(`unexpected fileType: ${String(doc.fileType)}`);
  }
  const plan = emptyPlan();
  const mission = (doc.mission ?? {}) as Record<string, unknown>;
  const items = Array.isArray(mission.items) ? mission.items : [];
  plan.mission = items
    .filter((i): i is Record<string, unknown> => typeof i === "object" && i !== null)
    .flatMap(itemFromQgc);

  const home = mission.plannedHomePosition;
  if (Array.isArray(home) && (num(home[0]) !== 0 || num(home[1]) !== 0)) {
    plan.home = { lat: num(home[0]), lon: num(home[1]), alt: num(home[2]) };
  }

  const fence = (doc.geoFence ?? {}) as Record<string, unknown>;
  if (Array.isArray(fence.polygons)) {
    for (const p of fence.polygons as Record<string, unknown>[]) {
      const ring = Array.isArray(p.polygon) ? p.polygon : [];
      plan.fence.polygons.push({
        // Preserve exclusion zones (inclusion: false); absent = inclusion.
        inclusion: p.inclusion !== false,
        points: ring
          .filter((pt): pt is unknown[] => Array.isArray(pt))
          .map((pt) => ({ lat: num(pt[0]), lon: num(pt[1]) })),
      });
    }
  }
  if (Array.isArray(fence.circles)) {
    for (const c of fence.circles as Record<string, unknown>[]) {
      const circle = (c.circle ?? {}) as Record<string, unknown>;
      const center = Array.isArray(circle.center) ? circle.center : [];
      plan.fence.circles.push({
        lat: num(center[0]),
        lon: num(center[1]),
        radius: num(circle.radius),
        inclusion: c.inclusion !== false,
      });
    }
  }

  const rally = (doc.rallyPoints ?? {}) as Record<string, unknown>;
  if (Array.isArray(rally.points)) {
    plan.rally = rally.points
      .filter((pt): pt is unknown[] => Array.isArray(pt))
      .map((pt) => ({ lat: num(pt[0]), lon: num(pt[1]), alt: num(pt[2]) }));
  }
  return plan;
}

// ---------------------------------------------------------------------- KML

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * KML export. Mission items/rally/home are Point placemarks; command, frame
 * and params ride in ExtendedData so our own import is lossless. Fence
 * polygons are Polygon placemarks; fence circles are exported as a Point
 * with a radius data field (KML has no circle primitive).
 */
export function exportKML(plan: PlanData): string {
  const placemarks: string[] = [];
  const point = (
    name: string,
    p: LatLonAlt,
    data: Record<string, string | number>,
  ) => {
    const ext = Object.entries(data)
      .map(([k, v]) => `        <Data name="${k}"><value>${xmlEscape(String(v))}</value></Data>`)
      .join("\n");
    placemarks.push(
      `    <Placemark>\n      <name>${xmlEscape(name)}</name>\n` +
        `      <ExtendedData>\n${ext}\n      </ExtendedData>\n` +
        `      <Point><coordinates>${p.lon},${p.lat},${p.alt}</coordinates></Point>\n    </Placemark>`,
    );
  };
  if (plan.home) point("home", plan.home, { kind: "home" });
  plan.mission.forEach((item, i) =>
    point(`WP${i + 1}`, item, {
      kind: "mission",
      command: item.command,
      frame: item.frame,
      param1: item.param1,
      param2: item.param2,
      param3: item.param3,
      param4: item.param4,
      autocontinue: item.autocontinue === false ? 0 : 1,
      ...(item.complexType ? { complexType: item.complexType } : {}),
    }),
  );
  plan.rally.forEach((p, i) => point(`rally-${i + 1}`, p, { kind: "rally" }));
  plan.fence.circles.forEach((c, i) =>
    point(`fence-circle-${i + 1}`, { ...c, alt: 0 }, {
      kind: "fence-circle",
      radius: c.radius,
      inclusion: c.inclusion === false ? 0 : 1,
    }),
  );
  plan.fence.polygons.forEach((poly, i) => {
    const pts = poly.points;
    const ring = [...pts, ...(pts.length ? [pts[0]] : [])]
      .map((p) => `${p.lon},${p.lat},0`)
      .join(" ");
    placemarks.push(
      `    <Placemark>\n      <name>fence-polygon-${i + 1}</name>\n` +
        `      <ExtendedData><Data name="kind"><value>fence-polygon</value></Data>` +
        `<Data name="inclusion"><value>${poly.inclusion === false ? 0 : 1}</value></Data></ExtendedData>\n` +
        `      <Polygon><outerBoundaryIs><LinearRing><coordinates>${ring}</coordinates></LinearRing></outerBoundaryIs></Polygon>\n    </Placemark>`,
    );
  });
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>HGCS mission</name>\n` +
    placemarks.join("\n") +
    `\n  </Document>\n</kml>\n`
  );
}

function parseCoordTuples(text: string): LatLonAlt[] {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tuple) => {
      const [lon, lat, alt] = tuple.split(",").map(Number);
      return { lat: lat ?? 0, lon: lon ?? 0, alt: alt ?? 0 };
    })
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

/** Parse KML (ours or generic point/polygon placemarks). */
export function importKML(text: string): PlanData {
  const plan = emptyPlan();
  const placemarkRe = /<Placemark\b[^>]*>([\s\S]*?)<\/Placemark>/g;
  let match: RegExpExecArray | null;
  let sawPlacemark = false;
  while ((match = placemarkRe.exec(text)) !== null) {
    sawPlacemark = true;
    const body = match[1];
    const name = xmlUnescape(/<name>([\s\S]*?)<\/name>/.exec(body)?.[1]?.trim() ?? "");
    const data: Record<string, string> = {};
    const dataRe = /<Data name="([^"]+)">\s*<value>([\s\S]*?)<\/value>\s*<\/Data>/g;
    let d: RegExpExecArray | null;
    while ((d = dataRe.exec(body)) !== null) data[d[1]] = xmlUnescape(d[2].trim());

    const polygonCoords = /<Polygon>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/.exec(body);
    if (polygonCoords) {
      const ring = parseCoordTuples(polygonCoords[1]).map(({ lat, lon }) => ({ lat, lon }));
      // Drop the closing duplicate vertex KML rings carry.
      if (
        ring.length > 1 &&
        ring[0].lat === ring[ring.length - 1].lat &&
        ring[0].lon === ring[ring.length - 1].lon
      ) {
        ring.pop();
      }
      if (ring.length >= 3) {
        plan.fence.polygons.push({ inclusion: data.inclusion !== "0", points: ring });
      }
      continue;
    }
    const pointCoords = /<Point>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/.exec(body);
    if (!pointCoords) continue;
    const [p] = parseCoordTuples(pointCoords[1]);
    if (!p) continue;
    const kind = data.kind ?? (name === "home" ? "home" : name.startsWith("rally") ? "rally" : "mission");
    if (kind === "home") {
      plan.home = p;
    } else if (kind === "rally") {
      plan.rally.push(p);
    } else if (kind === "fence-circle") {
      plan.fence.circles.push({
        lat: p.lat,
        lon: p.lon,
        radius: Number(data.radius ?? 0),
        inclusion: data.inclusion !== "0",
      });
    } else {
      plan.mission.push({
        command: Number(data.command ?? 16),
        frame: Number(data.frame ?? 3),
        lat: p.lat,
        lon: p.lon,
        alt: p.alt,
        param1: Number(data.param1 ?? 0),
        param2: Number(data.param2 ?? 0),
        param3: Number(data.param3 ?? 0),
        param4: Number(data.param4 ?? 0),
        autocontinue: data.autocontinue !== "0",
        ...(data.complexType ? { complexType: data.complexType } : {}),
      });
    }
  }
  if (!sawPlacemark && !/<kml[\s>]/.test(text)) {
    throw new Error("not a KML document");
  }
  return plan;
}

// ---------------------------------------------------------------------- GPX

/**
 * GPX 1.1 export: mission/rally/home as waypoints. Command/frame/params go
 * in an <extensions> block (hgcs namespace) for lossless re-import; generic
 * GPX readers still see plain waypoints with elevation. Fence polygons are
 * exported as closed tracks.
 */
export function exportGPX(plan: PlanData): string {
  const wpt = (name: string, p: LatLonAlt, ext: Record<string, string | number>) => {
    const extXml = Object.entries(ext)
      .map(([k, v]) => `      <hgcs:${k}>${xmlEscape(String(v))}</hgcs:${k}>`)
      .join("\n");
    return (
      `  <wpt lat="${p.lat}" lon="${p.lon}">\n    <ele>${p.alt}</ele>\n` +
      `    <name>${xmlEscape(name)}</name>\n    <extensions>\n${extXml}\n    </extensions>\n  </wpt>`
    );
  };
  const parts: string[] = [];
  if (plan.home) parts.push(wpt("home", plan.home, { kind: "home" }));
  plan.mission.forEach((item, i) =>
    parts.push(
      wpt(`WP${i + 1}`, item, {
        kind: "mission",
        command: item.command,
        frame: item.frame,
        param1: item.param1,
        param2: item.param2,
        param3: item.param3,
        param4: item.param4,
        autocontinue: item.autocontinue === false ? 0 : 1,
        ...(item.complexType ? { complexType: item.complexType } : {}),
      }),
    ),
  );
  plan.rally.forEach((p, i) => parts.push(wpt(`rally-${i + 1}`, p, { kind: "rally" })));
  plan.fence.circles.forEach((c, i) =>
    parts.push(wpt(`fence-circle-${i + 1}`, { ...c, alt: 0 }, {
      kind: "fence-circle",
      radius: c.radius,
      inclusion: c.inclusion === false ? 0 : 1,
    })),
  );
  plan.fence.polygons.forEach((poly, i) => {
    const ring = [...poly.points, ...(poly.points.length ? [poly.points[0]] : [])];
    const pts = ring
      .map((p) => `      <trkpt lat="${p.lat}" lon="${p.lon}"><ele>0</ele></trkpt>`)
      .join("\n");
    parts.push(
      `  <trk>\n    <name>fence-polygon-${i + 1}</name>\n    <extensions><hgcs:kind>fence-polygon</hgcs:kind><hgcs:inclusion>${poly.inclusion === false ? 0 : 1}</hgcs:inclusion></extensions>\n    <trkseg>\n${pts}\n    </trkseg>\n  </trk>`,
    );
  });
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<gpx version="1.1" creator="HGCS" xmlns="http://www.topografix.com/GPX/1/1" xmlns:hgcs="urn:hgcs:gpx">\n` +
    parts.join("\n") +
    `\n</gpx>\n`
  );
}

/** Parse GPX waypoints (and fence-polygon tracks). */
export function importGPX(text: string): PlanData {
  if (!/<gpx[\s>]/.test(text)) throw new Error("not a GPX document");
  const plan = emptyPlan();
  const extValue = (body: string, key: string): string | undefined =>
    new RegExp(`<hgcs:${key}>([\\s\\S]*?)</hgcs:${key}>`).exec(body)?.[1]?.trim();

  const wptRe = /<wpt lat="([-\d.eE+]+)" lon="([-\d.eE+]+)"[^>]*>([\s\S]*?)<\/wpt>/g;
  let m: RegExpExecArray | null;
  while ((m = wptRe.exec(text)) !== null) {
    const body = m[3];
    const p: LatLonAlt = {
      lat: Number(m[1]),
      lon: Number(m[2]),
      alt: Number(/<ele>([-\d.eE+]+)<\/ele>/.exec(body)?.[1] ?? 0),
    };
    const name = xmlUnescape(/<name>([\s\S]*?)<\/name>/.exec(body)?.[1]?.trim() ?? "");
    const kind =
      extValue(body, "kind") ??
      (name === "home" ? "home" : name.startsWith("rally") ? "rally" : "mission");
    if (kind === "home") plan.home = p;
    else if (kind === "rally") plan.rally.push(p);
    else if (kind === "fence-circle") {
      plan.fence.circles.push({
        lat: p.lat,
        lon: p.lon,
        radius: Number(extValue(body, "radius") ?? 0),
        inclusion: extValue(body, "inclusion") !== "0",
      });
    } else {
      plan.mission.push({
        command: Number(extValue(body, "command") ?? 16),
        frame: Number(extValue(body, "frame") ?? 3),
        lat: p.lat,
        lon: p.lon,
        alt: p.alt,
        param1: Number(extValue(body, "param1") ?? 0),
        param2: Number(extValue(body, "param2") ?? 0),
        param3: Number(extValue(body, "param3") ?? 0),
        param4: Number(extValue(body, "param4") ?? 0),
        autocontinue: extValue(body, "autocontinue") !== "0",
        ...(extValue(body, "complexType")
          ? { complexType: extValue(body, "complexType") }
          : {}),
      });
    }
  }

  const trkRe = /<trk>([\s\S]*?)<\/trk>/g;
  while ((m = trkRe.exec(text)) !== null) {
    if (extValue(m[1], "kind") !== "fence-polygon") continue;
    const ring: LatLon[] = [];
    const ptRe = /<trkpt lat="([-\d.eE+]+)" lon="([-\d.eE+]+)"/g;
    let pt: RegExpExecArray | null;
    while ((pt = ptRe.exec(m[1])) !== null) {
      ring.push({ lat: Number(pt[1]), lon: Number(pt[2]) });
    }
    if (
      ring.length > 1 &&
      ring[0].lat === ring[ring.length - 1].lat &&
      ring[0].lon === ring[ring.length - 1].lon
    ) {
      ring.pop();
    }
    if (ring.length >= 3) {
      plan.fence.polygons.push({
        inclusion: extValue(m[1], "inclusion") !== "0",
        points: ring,
      });
    }
  }
  return plan;
}

// ------------------------------------------------------------------- params

export type ParamMap = Record<string, number>;
export type ParamInput = ParamMap | { name: string; value: number }[];

export function normalizeParams(input: ParamInput): ParamMap {
  if (Array.isArray(input)) {
    const out: ParamMap = {};
    for (const p of input) out[p.name] = p.value;
    return out;
  }
  return { ...input };
}

/**
 * Export parameters. "param" = one `NAME value` per line (ArduPilot-style,
 * sorted by name); "json" = a JSON object.
 */
export function exportParams(params: ParamInput, format: "param" | "json" = "param"): string {
  const map = normalizeParams(params);
  const names = Object.keys(map).sort();
  if (format === "json") {
    const sorted: ParamMap = {};
    for (const n of names) sorted[n] = map[n];
    return JSON.stringify(sorted, null, 2);
  }
  return names.map((n) => `${n} ${map[n]}`).join("\n") + (names.length ? "\n" : "");
}

/**
 * Import parameters from JSON (object or [{name,value}]) or text lines:
 * `NAME value`, `NAME,value`, or QGC 5-column `sysid compid NAME value type`.
 * `#` comments and blank lines are ignored.
 */
export function importParams(text: string): ParamMap {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return normalizeParams(
        parsed as { name: string; value: number }[],
      );
    }
    const out: ParamMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number") out[k] = v;
    }
    return out;
  }
  const out: ParamMap = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const fields = line.split(/[\s,]+/).filter(Boolean);
    if (fields.length >= 5 && /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1])) {
      // QGC .param: sysid compid NAME value type
      const value = Number(fields[3]);
      if (Number.isFinite(value)) out[fields[2]] = value;
    } else if (fields.length >= 2) {
      const value = Number(fields[1]);
      if (Number.isFinite(value)) out[fields[0]] = value;
    }
  }
  return out;
}

export interface ParamDiff {
  added: { name: string; value: number }[];
  removed: { name: string; value: number }[];
  changed: { name: string; from: number; to: number }[];
}

/** Diff b against a: added/removed/changed, each sorted by name. */
export function diffParams(a: ParamInput, b: ParamInput): ParamDiff {
  const ma = normalizeParams(a);
  const mb = normalizeParams(b);
  const diff: ParamDiff = { added: [], removed: [], changed: [] };
  for (const name of Object.keys(mb).sort()) {
    if (!(name in ma)) diff.added.push({ name, value: mb[name] });
    else if (ma[name] !== mb[name]) {
      diff.changed.push({ name, from: ma[name], to: mb[name] });
    }
  }
  for (const name of Object.keys(ma).sort()) {
    if (!(name in mb)) diff.removed.push({ name, value: ma[name] });
  }
  return diff;
}

/** Map-editor waypoint shape (components/Map.tsx Waypoint, structural). */
export interface MapWaypointEdit {
  command: "TAKEOFF" | "WAYPOINT" | "LAND" | "RTL" | "LOITER";
  latitude: number;
  longitude: number;
  altitude: number;
  hold_time?: number;
  /** Index into the mission array this marker came from; absent = new. */
  missionIndex?: number;
}

/**
 * Apply a map-editor waypoint list to a mission: existing items
 * (missionIndex set) update in place — dragging must not wipe
 * param2-4/frame or move DO_* items — and genuinely new waypoints are
 * inserted after the preceding existing item (so a new point added
 * before a trailing RTL lands before it).
 *
 * Existing items are tracked by identity (their original index), not by
 * their current array position: inserting a new item shifts every later
 * position, so writing a subsequent dragged item at its stale
 * missionIndex would overwrite the inserted item / a neighbour. A single
 * call may mix inserts and drags in any order. Input is not mutated.
 */
export function applyMapWaypoints(
  mission: readonly MissionItem[],
  wps: readonly MapWaypointEdit[],
): MissionItem[] {
  const cmdMap: Record<MapWaypointEdit["command"], number> = {
    TAKEOFF: 22, WAYPOINT: 16, LAND: 21, RTL: 20, LOITER: 19,
  };
  const out = [...mission];
  // Parallel to `out`: original mission index of each slot, null = inserted.
  const origin: (number | null)[] = mission.map((_, i) => i);
  let insertAfter = -1; // position in `out` of the last placed item
  for (const w of wps) {
    const at = w.missionIndex != null ? origin.indexOf(w.missionIndex) : -1;
    if (at >= 0) {
      const orig = out[at];
      out[at] = {
        ...orig, lat: w.latitude, lon: w.longitude, alt: w.altitude,
        param1: w.hold_time ?? orig.param1,
      };
      insertAfter = at;
    } else {
      const pos = insertAfter + 1;
      out.splice(pos, 0, {
        command: cmdMap[w.command], frame: 3, lat: w.latitude, lon: w.longitude,
        alt: w.altitude, param1: w.hold_time ?? 0, param2: 0, param3: 0, param4: 0,
      });
      origin.splice(pos, 0, null);
      insertAfter = pos;
    }
  }
  return out;
}
