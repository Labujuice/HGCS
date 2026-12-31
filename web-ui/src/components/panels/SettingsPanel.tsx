import React, { useState } from "react";
import type { HGCSApi } from "../../app/api";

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

export const SettingsPanel: React.FC<{ api: HGCSApi }> = ({ api }) => {
  const s: any = api.settings;
  const [cacheStats, setCacheStats] = useState("");
  const cacheMsg = (type: string) => new Promise<any>((resolve) => {
    const sw = navigator.serviceWorker?.controller;
    if (!sw) { resolve(null); return; }
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    sw.postMessage({ type }, [ch.port2]);
    setTimeout(() => resolve(null), 1500);
  });

  return (
    <>
      <div className="hgcs-card"><h3>Application settings (persisted)</h3>
        <div className="hgcs-grid">
          <label className="hgcs-field">Units
            <select value={s.units} onChange={(e) => api.updateSettings({ units: e.target.value } as any)}>
              <option value="metric">Metric (m, m/s)</option><option value="imperial">Imperial (ft, mph)</option>
            </select></label>
          <label className="hgcs-field">Language / 語系
            <select value={s.language ?? "zh-TW"} onChange={(e) => api.updateSettings({ language: e.target.value } as any)}>
              <option value="zh-TW">繁體中文</option><option value="en">English</option>
            </select></label>
          <label className="hgcs-field">Theme
            <select value={s.theme ?? "dark"} onChange={(e) => api.updateSettings({ theme: e.target.value } as any)}>
              <option value="dark">Dark</option><option value="light">Light (map panels stay dark)</option>
            </select></label>
          <label className="hgcs-field">Map source
            <select value={s.mapSource} onChange={(e) => api.updateSettings({ mapSource: e.target.value } as any)}>
              {Object.keys(TILE_SOURCES).map((k) => <option key={k} value={k}>{k}</option>)}
              <option value="custom">custom URL</option>
            </select></label>
        </div>
        {s.mapSource === "custom" && (
          <label className="hgcs-field">Custom tile URL {"{z}/{x}/{y}"}
            <input value={s.customTileUrl ?? ""} onChange={(e) => api.updateSettings({ customTileUrl: e.target.value } as any)} />
          </label>
        )}
        <div style={{ fontSize: 11, color: "#94a3b8" }}>Settings + plan + link choices persist in localStorage and survive reload.</div>
      </div>

      <div className="hgcs-card"><h3>Offline / PWA cache</h3>
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={async () => {
            const r = await cacheMsg("HGCS_CACHE_STATS");
            setCacheStats(r ? JSON.stringify(r.stats) : "Service worker not controlling yet (reload once after first load).");
          }}>Cache stats</button>
          <button className="hgcs-btn small" onClick={async () => {
            await cacheMsg("HGCS_CLEAR_TILE_CACHE"); setCacheStats("Tile cache cleared");
          }}>Clear map tile cache</button>
        </div>
        {cacheStats && <div className="hgcs-mono">{cacheStats}</div>}
        <div style={{ fontSize: 11, color: "#94a3b8" }}>
          Production build registers a service worker: app shell runtime-cached for offline launch,
          viewed map tiles cached (stale-while-revalidate) for field use.
        </div>
      </div>

      <div className="hgcs-card"><h3>Virtual ttyACM bridge (UDP/TCP/TTY → web)</h3>
        <div style={{ fontSize: 12 }}>
          Browsers cannot open UDP/TCP sockets. Run the small bridge, then in this page choose
          <b> Serial</b> and pick the virtual device it prints (<span className="hgcs-mono">/tmp/ttyACM_HGCS</span>).
        </div>
        <div className="hgcs-mono" style={{ marginTop: 8 }}>{`# PX4 SITL (UDP 14540)
python3 bridge/hgcs_bridge.py --udp-listen 14540 --link /tmp/ttyACM_HGCS

# ArduPilot SITL (TCP 5760)
python3 bridge/hgcs_bridge.py --tcp-connect 127.0.0.1:5760 --link /tmp/ttyACM_HGCS

# Another TTY (telemetry radio)
python3 bridge/hgcs_bridge.py --tty /dev/ttyUSB0 --baud 57600 --link /tmp/ttyACM_HGCS

# Small GUI
python3 bridge/hgcs_bridge.py --gui`}</div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>
          Real hardware needs no bridge: plug in Pixhawk / radio and pick /dev/ttyACM* or /dev/ttyUSB* directly.
          Windows: create a com0com virtual COM pair (see bridge/README.md).
        </div>
      </div>

      <div className="hgcs-card"><h3>About</h3>
        <div className="hgcs-mono">
          HGCS all-frontend build. MAVLink stack, mock vehicle, mission/param protocols run in the browser.
          Functional parity target: QGroundControl v5.1, scored in docs/QGC_PARITY_SCORECARD.md (untested = 0).
        </div>
      </div>
    </>
  );
};
