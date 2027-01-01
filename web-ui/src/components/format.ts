// UI formatting helpers: unit display (F8), zh/en strings, safe downloads,
// HTML escaping for Leaflet divIcon/popup interpolation.
import { formatAltitude, formatSpeed, formatDistance, convertUnit, unitLabel } from "../features/settings";
import type { Units } from "../features/settings";

export { formatAltitude, formatSpeed, formatDistance, convertUnit, unitLabel };
export type { Units };

export function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Trigger a browser download and revoke the object URL afterwards. */
export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function downloadText(name: string, text: string): void {
  downloadBlob(name, new Blob([text], { type: "text/plain" }));
}

// ── i18n (F8): main navigation + primary buttons, zh-TW / en ──────────
const STRINGS: Record<string, { zh: string; en: string }> = {
  fly: { zh: "飛行", en: "Fly" },
  plan: { zh: "任務規劃", en: "Plan" },
  setup: { zh: "設定載具", en: "Setup" },
  analyze: { zh: "分析", en: "Analyze" },
  settings: { zh: "應用設定", en: "Settings" },
  connection: { zh: "連線", en: "Connection" },
  connectMock: { zh: "連接模擬機", en: "Connect Mock" },
  disconnect: { zh: "中斷", en: "Disconnect" },
  noVehicle: { zh: "無載具 — 請連接 Mock 或 Serial ttyACM", en: "No vehicle — connect Mock or Serial ttyACM" },
  armed: { zh: "已解鎖", en: "ARMED" },
  disarmed: { zh: "未解鎖", en: "DISARMED" },
  linkOk: { zh: "鏈路正常", en: "LINK OK" },
  linkLost: { zh: "鏈路中斷", en: "LINK LOST" },
  arm: { zh: "解鎖…", en: "Arm…" },
  disarm: { zh: "上鎖…", en: "Disarm…" },
  takeoff: { zh: "起飛", en: "Takeoff" },
  land: { zh: "降落", en: "Land" },
  rtl: { zh: "返航", en: "RTL" },
  pause: { zh: "暫停/懸停", en: "Pause/Hold" },
  kill: { zh: "緊急停機", en: "Kill" },
  vehicles: { zh: "載具 / 多機", en: "Vehicles" },
  preflight: { zh: "飛行前檢查", en: "Preflight" },
  flightControl: { zh: "飛行控制", en: "Flight control" },
  mode: { zh: "模式", en: "Mode" },
  replay: { zh: "tlog 回放", en: "tlog replay" },
  play: { zh: "播放", en: "Play" },
  pauseReplay: { zh: "暫停", en: "Pause" },
  exitReplay: { zh: "離開回放", en: "Exit replay" },
};

export function isZh(language: string | undefined): boolean {
  return (language ?? "zh-TW").toLowerCase().startsWith("zh");
}
export function t(language: string | undefined, key: string): string {
  const s = STRINGS[key];
  if (!s) return key;
  return isZh(language) ? s.zh : s.en;
}

export const TILE_SOURCES: Record<string, { url: string; attribution: string }> = {
  satellite: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles © Esri — Source: Esri, Maxar, GeoEye, Earthstar Geographics",
  },
  osm: {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "© OpenStreetMap contributors",
  },
  topo: {
    url: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
    attribution: "© OpenTopoMap (CC-BY-SA)",
  },
  dark: {
    url: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
    attribution: "© OpenStreetMap contributors © CARTO",
  },
};

