// App settings persistence (storage injectable for tests) and unit
// conversion. Stored values are always metric internally; convertUnit is
// display-only.

export type Units = "metric" | "imperial";
export type Theme = "light" | "dark" | "auto";

export interface AppSettings {
  units: Units;
  /** Tile source id, e.g. "osm", "satellite", "custom". */
  mapSource: string;
  customTileUrl?: string;
  theme: Theme;
  language: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  units: "metric",
  mapSource: "osm",
  theme: "auto",
  language: "zh-TW",
};

export const SETTINGS_STORAGE_KEY = "hgcs.settings.v1";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Load settings, merging over defaults; corrupt/absent data yields defaults. */
export function loadSettings(
  storage: StorageLike | undefined = defaultStorage(),
  key: string = SETTINGS_STORAGE_KEY,
): AppSettings {
  if (!storage) return { ...DEFAULT_SETTINGS };
  try {
    const raw = storage.getItem(key);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      units: parsed.units === "imperial" ? "imperial" : "metric",
      mapSource:
        typeof parsed.mapSource === "string" && parsed.mapSource
          ? parsed.mapSource
          : DEFAULT_SETTINGS.mapSource,
      customTileUrl:
        typeof parsed.customTileUrl === "string" ? parsed.customTileUrl : undefined,
      theme:
        parsed.theme === "light" || parsed.theme === "dark" ? parsed.theme : "auto",
      language:
        typeof parsed.language === "string" && parsed.language
          ? parsed.language
          : DEFAULT_SETTINGS.language,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  settings: AppSettings,
  storage: StorageLike | undefined = defaultStorage(),
  key: string = SETTINGS_STORAGE_KEY,
): void {
  storage?.setItem(key, JSON.stringify(settings));
}

export type UnitKind = "distance" | "altitude" | "speed" | "temperature" | "area";

// Metric base units: m, m, m/s, degC, m^2. Imperial: ft, ft, mph, degF, acre.
const IMPERIAL_FACTOR: Record<Exclude<UnitKind, "temperature">, number> = {
  distance: 3.280839895, // m -> ft
  altitude: 3.280839895,
  speed: 2.236936292, // m/s -> mph
  area: 0.000247105, // m^2 -> acre
};

export function convertUnit(value: number, kind: UnitKind, units: Units): number {
  if (units === "metric") return value;
  if (kind === "temperature") return (value * 9) / 5 + 32;
  return value * IMPERIAL_FACTOR[kind];
}

export function unitLabel(kind: UnitKind, units: Units): string {
  if (units === "metric") {
    return { distance: "m", altitude: "m", speed: "m/s", temperature: "°C", area: "m²" }[kind];
  }
  return { distance: "ft", altitude: "ft", speed: "mph", temperature: "°F", area: "acre" }[kind];
}

export function formatUnit(
  value: number,
  kind: UnitKind,
  units: Units,
  digits = 1,
): string {
  return `${convertUnit(value, kind, units).toFixed(digits)} ${unitLabel(kind, units)}`;
}

// Display formatters for the UI (F8): metric m / m/s, imperial ft / mph.
// Internal values stay metric; pass settings.units at every display site.
export function formatAltitude(metres: number, units: Units, digits = 1): string {
  return formatUnit(metres, "altitude", units, digits);
}

export function formatSpeed(metresPerSec: number, units: Units, digits = 1): string {
  return formatUnit(metresPerSec, "speed", units, digits);
}

export function formatDistance(metres: number, units: Units, digits = 1): string {
  return formatUnit(metres, "distance", units, digits);
}
