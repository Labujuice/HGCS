import React, { useMemo, useRef, useState } from "react";
import type { HGCSApi } from "../../app/api";
import { missionItemLabel } from "../../app/api";
import { exportPlan, importPlan, exportKML, importKML, exportGPX, importGPX } from "../../features/planio";
import type { MissionItem } from "../../features/planio";
import { corridorScan, structureToMission, surveyToMission } from "../../features/survey";
import { fixedWingTakeoffPattern, fixedWingLandingPattern } from "../../features/fwplan";
import { missionStats, buildElevationUrl, parseElevationResponse } from "../../features/geo";
import { formatDistance, downloadText } from "../format";

export type EditMode = "none" | "waypoint" | "survey" | "fence" | "rally" | "roi";
interface Props {
  api: HGCSApi;
  editMode: EditMode;
  setEditMode(m: EditMode): void;
  surveyPoints: Array<{ latitude: number; longitude: number }>;
  setSurveyPoints(p: Array<{ latitude: number; longitude: number }>): void;
  selectedWp: number | null;
  setSelectedWp(i: number | null): void;
}

const COMMANDS: Array<[number, string]> = [
  [22, "Takeoff"], [16, "Waypoint"], [19, "Loiter Time"], [18, "Loiter Turns"],
  [17, "Loiter Unlim"], [21, "Land"], [20, "RTL"], [84, "VTOL Takeoff"], [85, "VTOL Land"],
  [177, "Jump"], [178, "Change Speed"], [179, "Set Home"], [180, "Set Parameter"],
  [181, "Set Relay"], [182, "Repeat Relay"], [184, "Repeat Servo"], [183, "Set Servo"], [80, "ROI"],
];

const download = downloadText; // revokes its object URL

export const PlanPanel: React.FC<Props> = ({ api, editMode, setEditMode, surveyPoints, setSurveyPoints, selectedWp, setSelectedWp }) => {
  const plan = api.plan;
  const [spacing, setSpacing] = useState(30);
  const [angle, setAngle] = useState(0);
  const [surveyAlt, setSurveyAlt] = useState(50);
  const [corridorWidth, setCorridorWidth] = useState(60);
  const [terrain, setTerrain] = useState<string>("");
  const [status, setStatus] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const stats = useMemo(() => {
    try { return missionStats(plan.mission as any, 10); } catch { return { distanceM: 0, etaSec: 0, count: plan.mission.length }; }
  }, [plan.mission]);

  const setMission = (mission: MissionItem[]) => api.setPlan({ ...plan, mission });

  // Keep selectedWp attached to the same item across reorder/delete so the
  // detail editor never silently switches to a neighbour or goes stale.
  const moveItemUp = (i: number) => {
    if (i <= 0) return;
    setMission(plan.mission.map((x, j) => j === i - 1 ? plan.mission[i] : j === i ? plan.mission[i - 1] : x));
    if (selectedWp === i) setSelectedWp(i - 1); // moved item carries selection up
    else if (selectedWp === i - 1) setSelectedWp(i); // swapped-down item too
  };
  const deleteItem = (i: number) => {
    const next = plan.mission.filter((_, j) => j !== i);
    setMission(next);
    if (selectedWp == null) return;
    if (selectedWp === i) {
      // Select the item that slid into this slot (or the new last item).
      setSelectedWp(next.length === 0 ? null : Math.min(i, next.length - 1));
    } else if (selectedWp > i) {
      setSelectedWp(selectedWp - 1);
    }
  };
  const updateItem = (i: number, patch: Partial<MissionItem>) =>
    setMission(plan.mission.map((it, j) => (j === i ? { ...it, ...patch } : it)));

  const sample = () => {
    const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
    const lat = v?.lat ?? 24.7746, lon = v?.lon ?? 121.0446;
    setMission([
      { command: 22, frame: 3, lat, lon, alt: 30, param1: 0, param2: 0, param3: 0, param4: 0 },
      { command: 16, frame: 3, lat: lat + 0.001, lon, alt: 50, param1: 5, param2: 0, param3: 0, param4: 0 },
      { command: 16, frame: 3, lat: lat + 0.001, lon: lon + 0.001, alt: 50, param1: 0, param2: 0, param3: 0, param4: 0 },
      { command: 16, frame: 3, lat, lon: lon + 0.001, alt: 50, param1: 0, param2: 0, param3: 0, param4: 0 },
      { command: 20, frame: 3, lat: 0, lon: 0, alt: 0, param1: 0, param2: 0, param3: 0, param4: 0 },
    ] as MissionItem[]);
    setStatus("Sample mission loaded");
  };

  const genSurvey = (kind: "survey" | "corridor" | "structure") => {
    const pts = surveyPoints.map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
    if (kind === "survey") {
      if (pts.length < 3) { setStatus("Survey needs >=3 polygon points (double-click map in Survey mode)"); return; }
      const items = surveyToMission(pts.map((p) => ({ lat: p.latitude, lon: p.longitude })), { spacing, angleDeg: angle, alt: surveyAlt });
      setMission([...plan.mission, ...items]);
      setStatus(`Survey: ${items.length} items appended`);
    } else if (kind === "corridor") {
      if (pts.length < 2) { setStatus("Corridor needs >=2 line points"); return; }
      const path = corridorScan(pts.map((p) => ({ lat: p.latitude, lon: p.longitude })), corridorWidth, spacing);
      const items = path.map((p) => ({ command: 16, frame: 3, lat: p.lat, lon: p.lon, alt: surveyAlt, param1: 0, param2: 0, param3: 0, param4: 0 })) as MissionItem[];
      setMission([...plan.mission, ...items]);
      setStatus(`Corridor scan appended (${items.length} items)`);
    } else {
      const c = pts[0] ?? { latitude: 24.7746, longitude: 121.0446 };
      const items = structureToMission({ lat: c.latitude, lon: c.longitude }, corridorWidth, surveyAlt, 3);
      setMission([...plan.mission, ...items]);
      setStatus(`Structure scan appended (${items.length} items)`);
    }
  };

  const onFile = async (f: File) => {
    const text = await f.text();
    try {
      if (f.name.endsWith(".plan") || f.name.endsWith(".json")) api.setPlan(importPlan(text));
      else if (f.name.endsWith(".kml")) api.setPlan(importKML(text));
      else if (f.name.endsWith(".gpx")) api.setPlan(importGPX(text));
      else { setStatus("Unsupported file (use .plan/.kml/.gpx)"); return; }
      setStatus(`Imported ${f.name}`);
    } catch (e: any) { setStatus(`Import failed: ${e.message}`); }
  };

  const fetchTerrain = async () => {
    try {
      const pts = plan.mission.filter((i) => i.lat !== 0);
      if (!pts.length) { setStatus("No geo mission items for terrain"); return; }
      const url = buildElevationUrl(pts.map((i) => ({ lat: i.lat, lon: i.lon })) as any);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`elevation HTTP ${res.status}`);
      const elev = parseElevationResponse(await res.json());
      // Terrain elevation is AMSL. Waypoint alt depends on pt.frame:
      // frame 0/5 (GLOBAL/GLOBAL_INT) alt is already AMSL, frame 3/6
      // (GLOBAL_RELATIVE_ALT[_INT]) is relative to home and converts via
      // home AMSL = vehicle altMsl - altRel. Clearance always compares
      // AMSL with AMSL, never AGL minus AMSL, and AMSL-frame items must
      // not get homeAmsl added a second time.
      const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
      const homeAmsl = v && (v.altMsl !== 0 || v.altRel !== 0)
        ? v.altMsl - v.altRel
        : (plan.home?.alt ?? null);
      const isAmslFrame = (frame: number) => frame === 0 || frame === 5;
      const wpAmslOf = (pt: MissionItem): number | null =>
        isAmslFrame(pt.frame) ? pt.alt : homeAmsl == null ? null : homeAmsl + pt.alt;
      setTerrain(pts.map((pt, i) => {
        const groundAmsl = elev[i] ?? 0;
        const wpAmsl = wpAmslOf(pt);
        if (wpAmsl == null) {
          return `#${i + 1} ground=${groundAmsl.toFixed(0)}m AMSL wpAlt=${pt.alt.toFixed(0)}m rel-home clearance=unknown (no vehicle/home AMSL)`;
        }
        const altNote = isAmslFrame(pt.frame) ? "AMSL frame" : `${pt.alt.toFixed(0)}m rel`;
        return `#${i + 1} ground=${groundAmsl.toFixed(0)}m AMSL wp=${wpAmsl.toFixed(0)}m AMSL (${altNote}) clearance=${(wpAmsl - groundAmsl).toFixed(0)}m`;
      }).join("\n"));
      if (homeAmsl == null && pts.some((pt) => !isAmslFrame(pt.frame))) {
        setStatus("Terrain fetched; connect a vehicle (or set home) for relative-alt clearance");
      } else {
        setStatus(`Terrain profile fetched (Open-Meteo elevation${homeAmsl == null ? "" : `, home AMSL ${homeAmsl.toFixed(0)}m`})`);
      }
    } catch (e: any) { setStatus(`Terrain fetch failed (offline?): ${e.message}`); }
  };

  const run = async (label: string, fn: () => Promise<string>) => {
    setStatus(`${label}…`);
    try { setStatus(await fn()); } catch (e: any) { setStatus(`${label} failed: ${e.message}`); }
  };

  return (
    <>
      <div className="hgcs-card">
        <h3>Plan edit mode (double-click map)</h3>
        <div className="hgcs-tabs">
          {(["waypoint", "survey", "fence", "rally", "roi", "none"] as EditMode[]).map((m) => (
            <button key={m} className={editMode === m ? "active" : ""} onClick={() => setEditMode(m)}>{m}</button>
          ))}
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={sample}>Sample mission</button>
          <button className="hgcs-btn small" onClick={() => { localStorage.setItem("hgcs-plan", exportPlan(plan)); setStatus("Saved locally"); }}>Save local</button>
          <button className="hgcs-btn small" onClick={() => { const t = localStorage.getItem("hgcs-plan"); if (t) { api.setPlan(importPlan(t)); setStatus("Loaded local plan"); } }}>Load local</button>
          <button className="hgcs-btn small" onClick={() => { setMission([]); setSelectedWp(null); }}>Clear editor</button>
        </div>
        <div>Mission: {stats.count} items · {formatDistance(stats.distanceM, api.settings.units)} · ETA {(stats.etaSec / 60).toFixed(1)} min @10m/s</div>
        {status && <div className="hgcs-notice">{status}</div>}
      </div>

      <div className="hgcs-card">
        <h3>Mission items</h3>
        <div className="hgcs-scroll">
          <table className="hgcs-table"><thead><tr><th>#</th><th>Command</th><th>Alt</th><th>p1</th><th></th></tr></thead>
            <tbody>
              {plan.mission.map((it, i) => (
                <tr key={i} className={i === selectedWp ? "sel" : ""} onClick={() => setSelectedWp(i)}>
                  <td>{i + 1}</td>
                  <td>
                    <select className="hgcs-input" value={it.command} onChange={(e) => updateItem(i, { command: +e.target.value })}>
                      {COMMANDS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
                      {!COMMANDS.some(([c]) => c === it.command) && <option value={it.command}>{missionItemLabel(it)}</option>}
                    </select>
                    <div style={{ color: "#94a3b8" }}>{it.lat.toFixed(5)}, {it.lon.toFixed(5)}</div>
                  </td>
                  <td><input className="hgcs-input" style={{ width: 56 }} type="number" value={it.alt} onChange={(e) => updateItem(i, { alt: +e.target.value })} /></td>
                  <td><input className="hgcs-input" style={{ width: 48 }} type="number" value={it.param1} onChange={(e) => updateItem(i, { param1: +e.target.value })} /></td>
                  <td>
                    <button className="hgcs-btn small" onClick={(e) => { e.stopPropagation(); moveItemUp(i); }}>↑</button>
                    <button className="hgcs-btn small" onClick={(e) => { e.stopPropagation(); deleteItem(i); }}>✕</button>
                  </td>
                </tr>
              ))}
            </tbody></table>
        </div>
        {selectedWp != null && plan.mission[selectedWp] && (
          <div className="hgcs-grid">
            {(["lat", "lon", "alt", "param1", "param2", "param3", "param4"] as const).map((k) => (
              <label key={k} className="hgcs-field">{k}
                <input type="number" step="any" value={(plan.mission[selectedWp] as any)[k]}
                  onChange={(e) => updateItem(selectedWp, { [k]: +e.target.value } as any)} />
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="hgcs-card">
        <h3>Survey / Corridor / Structure</h3>
        <div>Polygon/line points: {surveyPoints.length} <button className="hgcs-btn small" onClick={() => setSurveyPoints([])}>clear</button></div>
        <div className="hgcs-grid">
          <label className="hgcs-field">Spacing m<input type="number" value={spacing} onChange={(e) => setSpacing(+e.target.value)} /></label>
          <label className="hgcs-field">Angle deg<input type="number" value={angle} onChange={(e) => setAngle(+e.target.value)} /></label>
          <label className="hgcs-field">Altitude m<input type="number" value={surveyAlt} onChange={(e) => setSurveyAlt(+e.target.value)} /></label>
          <label className="hgcs-field">Width/Radius m<input type="number" value={corridorWidth} onChange={(e) => setCorridorWidth(+e.target.value)} /></label>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={() => {
            const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
            const home = { lat: v?.lat ?? 24.7746, lon: v?.lon ?? 121.0446 };
            const items = [...fixedWingTakeoffPattern(home as any, v?.heading ?? 90, surveyAlt), ...fixedWingLandingPattern(home as any, v?.heading ?? 90, surveyAlt)];
            setMission([...plan.mission, ...(items as MissionItem[])]);
            setStatus(`FW takeoff+landing pattern appended (${items.length} items)`);
          }}>FW takeoff/land pattern</button>
          <button className="hgcs-btn small" onClick={() => genSurvey("survey")}>Generate survey</button>
          <button className="hgcs-btn small" onClick={() => genSurvey("corridor")}>Corridor</button>
          <button className="hgcs-btn small" onClick={() => genSurvey("structure")}>Structure</button>
        </div>
      </div>

      <div className="hgcs-card">
        <h3>Geofence / Rally</h3>
        <div>Fence polygons: {plan.fence.polygons.length} · circles: {plan.fence.circles.length} (green=inclusion/protected, red=exclusion/no-fly)</div>
        {plan.fence.polygons.map((poly: any, i: number) => (
          <div key={`poly-${i}`} className="hgcs-row">
            <span>Polygon {i + 1}: {(poly.points ?? poly).length} pts — {poly.inclusion === false ? "EXCLUSION (no-fly)" : "INCLUSION (protected)"}</span>
            <button className="hgcs-btn small" onClick={() => api.setPlan({ ...plan, fence: { ...plan.fence,
              polygons: plan.fence.polygons.map((q: any, j: number) => j === i ? { inclusion: q.inclusion === false, points: q.points ?? q } : q) } })}>
              Toggle inclusion</button>
          </div>
        ))}
        {plan.fence.circles.map((c: any, i: number) => (
          <div key={`circ-${i}`} className="hgcs-row">
            <span>Circle {i + 1}: r{c.radius}m — {c.inclusion === false ? "EXCLUSION (no-fly)" : "INCLUSION (protected)"}</span>
            <button className="hgcs-btn small" onClick={() => api.setPlan({ ...plan, fence: { ...plan.fence,
              circles: plan.fence.circles.map((q: any, j: number) => j === i ? { ...q, inclusion: q.inclusion === false } : q) } })}>
              Toggle inclusion</button>
          </div>
        ))}
        <div>Rally points: {plan.rally.length}</div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={() => {
            const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
            const lat = v?.lat ?? 24.7746, lon = v?.lon ?? 121.0446;
            api.setPlan({ ...plan, fence: { ...plan.fence, circles: [...plan.fence.circles, { lat, lon, radius: 200, inclusion: true }] } });
          }}>Add inclusion circle r200 @vehicle</button>
          <button className="hgcs-btn small" onClick={() => {
            const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
            const lat = v?.lat ?? 24.7746, lon = v?.lon ?? 121.0446;
            api.setPlan({ ...plan, fence: { ...plan.fence, circles: [...plan.fence.circles, { lat, lon, radius: 200, inclusion: false }] } });
          }}>Add exclusion circle r200 @vehicle</button>
          <button className="hgcs-btn small" onClick={() => api.setPlan({ ...plan, fence: { polygons: [], circles: [] } })}>Clear fence</button>
          <button className="hgcs-btn small" onClick={() => api.setPlan({ ...plan, rally: [] })}>Clear rally</button>
        </div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>Fence mode: double-click map adds polygon points (current polygon). Rally mode: double-click adds rally point.</div>
      </div>

      <div className="hgcs-card">
        <h3>Transfer / Files / Terrain</h3>
        {(["mission", "fence", "rally"] as const).map((kind) => (
          <div key={kind} className="hgcs-row">
            <span style={{ width: 56 }}>{kind}</span>
            <button className="hgcs-btn small primary" onClick={() => run(`Upload ${kind}`, () => api.uploadMission(kind))}>Upload</button>
            <button className="hgcs-btn small" onClick={() => run(`Download ${kind}`, () => api.downloadMission(kind))}>Download</button>
            <button className="hgcs-btn small" onClick={() => run(`Clear ${kind}`, () => api.clearMission(kind))}>Clear on vehicle</button>
          </div>
        ))}
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={() => download("mission.plan", exportPlan(plan))}>Export .plan</button>
          <button className="hgcs-btn small" onClick={() => download("mission.kml", exportKML(plan))}>Export KML</button>
          <button className="hgcs-btn small" onClick={() => download("mission.gpx", exportGPX(plan))}>Export GPX</button>
          <button className="hgcs-btn small" onClick={() => fileRef.current?.click()}>Import file…</button>
          <input ref={fileRef} type="file" accept=".plan,.json,.kml,.gpx" style={{ display: "none" }}
            onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={fetchTerrain}>Terrain profile (online elevation)</button>
        </div>
        {terrain && <div className="hgcs-mono hgcs-scroll">{terrain}</div>}
      </div>
    </>
  );
};
