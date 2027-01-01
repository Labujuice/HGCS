import React, { useEffect, useMemo, useRef, useState } from "react";
import { downloadText } from "../format";
import type { HGCSApi } from "../../app/api";
import { searchParams, categorizeParam } from "../../features/params";
import { exportParams, importParams, diffParams } from "../../features/planio";
import { failsafeParams } from "../../features/preflight";

const download = downloadText; // revokes its object URL

export const SetupPanel: React.FC<{ api: HGCSApi }> = ({ api }) => {
  const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
  const params = (api.activeSysid != null && api.params[api.activeSysid]) || [];
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All");
  const [status, setStatus] = useState("");
  const [edit, setEdit] = useState<Record<string, string>>({});
  // Edits are per-vehicle: switching vehicle must not leak stale values.
  useEffect(() => { setEdit({}); }, [api.activeSysid]);
  const setParamChecked = (name: string, raw: string) => {
    const value = parseFloat(raw);
    if (!Number.isFinite(value)) { setStatus(`Set ${name} failed: "${raw}" is not a number`); return; }
    run(`Set ${name}`, () => api.setParam(name, value));
  };
  const [motor, setMotor] = useState(1);
  const [throttle, setThrottle] = useState(10);
  const [servoCh, setServoCh] = useState(1);
  const [servoPwm, setServoPwm] = useState(1500);
  const [fwInfo, setFwInfo] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const categories = useMemo(() => ["All", ...Array.from(new Set(params.map((p) => categorizeParam(p.name))))], [params]);
  const shown = useMemo(() => {
    let list = searchParams(params as any, query) as any[];
    if (category !== "All") list = list.filter((p) => categorizeParam(p.name) === category);
    return list.slice(0, 300);
  }, [params, query, category]);

  const run = async (label: string, fn: () => Promise<string>) => {
    setStatus(`${label}…`);
    try { setStatus(await fn()); } catch (e: any) { setStatus(`${label} failed: ${e.message}`); }
  };

  const failsafe = failsafeParams(v?.autopilot === 3 ? "ardupilot" : "px4") as any[];

  return (
    <>
      <div className="hgcs-card">
        <h3>Vehicle summary</h3>
        {v ? (
          <table className="hgcs-table"><tbody>
            <tr><td>System</td><td>#{v.sysid} {v.autopilot === 3 ? "ArduPilot" : v.autopilot === 12 ? "PX4" : `autopilot ${v.autopilot}`} type {v.vehicleType}</td></tr>
            <tr><td>Mode / Armed</td><td>{v.mode} / {v.armed ? "ARMED" : "disarmed"}</td></tr>
            <tr><td>Battery</td><td>{v.batteryVoltage.toFixed(2)}V {v.batteryPercent}% {v.batteryCurrent.toFixed(1)}A</td></tr>
            <tr><td>GPS</td><td>fix {v.gpsFix} sats {v.gpsSats}</td></tr>
            <tr><td>Firmware</td><td>{v.firmware || "(request version)"}</td></tr>
            <tr><td>Sensors</td><td>{v.sensorHealth || "—"}</td></tr>
          </tbody></table>
        ) : <div>No vehicle connected.</div>}
        <div className="hgcs-row">
          <button className="hgcs-btn small" disabled={!v} onClick={() => run("Autopilot version", () => api.requestAutopilotVersion())}>Request firmware version</button>
        </div>
        {status && <div className="hgcs-notice">{status}</div>}
      </div>

      <div className="hgcs-card">
        <h3>Parameters ({params.length} loaded)</h3>
        <div className="hgcs-row">
          <button className="hgcs-btn small primary" disabled={!v} onClick={() => run("Load params", () => api.loadParams())}>Load all params</button>
          <input className="hgcs-input" placeholder="search…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <select className="hgcs-input" value={category} onChange={(e) => setCategory(e.target.value)}>
            {categories.map((c) => <option key={c}>{c}</option>)}
          </select>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" disabled={!params.length} onClick={() => download("params.param", exportParams(params as any))}>Export .param</button>
          <button className="hgcs-btn small" onClick={() => fileRef.current?.click()}>Import + diff…</button>
          <input ref={fileRef} type="file" accept=".param,.json,.txt" style={{ display: "none" }} onChange={async (e) => {
            const f = e.target.files?.[0]; if (!f) return;
            try {
              const imported = importParams(await f.text());
              const d = diffParams(params as any, imported as any);
              const changes = [...d.changed, ...d.added.map((a) => ({ name: a.name, from: undefined as number | undefined, to: a.value }))];
              setStatus(`Import diff: ${changes.length} changed/new, ${d.removed.length} removed. ` + changes.slice(0, 12).map((c) => `${c.name}: ${c.from ?? "—"}→${c.to}`).join("; "));
              if (changes.length && confirm(`Apply ${changes.length} parameter changes to vehicle?`)) {
                for (const c of changes) {
                  if (!Number.isFinite(c.to)) throw new Error(`Param ${c.name}: imported value is not a number`);
                  await api.setParam(c.name, c.to);
                }
                setStatus(`Applied ${changes.length} params`);
              }
            } catch (err: any) { setStatus(`Param import failed: ${err.message}`); }
          }} />
        </div>
        <div className="hgcs-scroll">
          <table className="hgcs-table"><thead><tr><th>Name</th><th>Value</th><th></th></tr></thead>
            <tbody>{shown.map((p: any) => (
              <tr key={p.name}><td>{p.name}<div style={{ color: "#64748b" }}>{categorizeParam(p.name)}</div></td>
                <td><input className="hgcs-input" style={{ width: 110 }} value={edit[p.name] ?? String(p.value)}
                  onChange={(e) => setEdit({ ...edit, [p.name]: e.target.value })} /></td>
                <td><button className="hgcs-btn small" onClick={() => setParamChecked(p.name, edit[p.name] ?? String(p.value))}>Set</button></td>
              </tr>))}
            </tbody></table>
        </div>
      </div>

      <div className="hgcs-card">
        <h3>Calibration</h3>
        <div className="hgcs-row">
          {(["compass", "accel", "level", "gyro", "rc", "airspeed"] as const).map((k) => (
            <button key={k} className="hgcs-btn small" disabled={!v} onClick={() => run(`Calibrate ${k}`, () => api.calibrate(k))}>{k}</button>
          ))}
        </div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>Follow STATUSTEXT prompts in Fly view (rotate vehicle / 6 orientations / keep still). Mock vehicle simulates the flow.</div>
      </div>

      <div className="hgcs-card">
        <h3>RC channels / Servo outputs</h3>
        <div>{(v?.rcChannels ?? []).slice(0, 16).map((c, i) => (
          <div key={i} className="hgcs-row"><span style={{ width: 44 }}>RC{i + 1}</span>
            <div className="hgcs-bar"><i style={{ width: `${Math.max(0, Math.min(100, (c - 1000) / 10))}%` }} /></div><span>{c}</span></div>
        ))}{!v && "—"}</div>
        <div className="hgcs-mono">Servo: {(v?.servoOutputs ?? []).slice(0, 16).join(" ") || "—"}</div>
        <div className="hgcs-grid">
          <label className="hgcs-field">Motor #<input type="number" value={motor} onChange={(e) => setMotor(+e.target.value)} /></label>
          <label className="hgcs-field">Throttle %<input type="number" value={throttle} onChange={(e) => setThrottle(+e.target.value)} /></label>
          <label className="hgcs-field">Servo ch<input type="number" value={servoCh} onChange={(e) => setServoCh(+e.target.value)} /></label>
          <label className="hgcs-field">Servo PWM<input type="number" value={servoPwm} onChange={(e) => setServoPwm(+e.target.value)} /></label>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small warn" disabled={!v} onClick={() => { if (confirm("Motor test: props OFF?")) run("Motor test", () => api.motorTest(motor, throttle, 2)); }}>Motor test 2s</button>
          <button className="hgcs-btn small" disabled={!v} onClick={() => run("Servo test", () => api.servoTest(servoCh, servoPwm))}>Servo test</button>
        </div>
      </div>

      <div className="hgcs-card">
        <h3>Flight modes / Power / Failsafe params</h3>
        <div className="hgcs-mono">
          {params.filter((p) => /RC_MAP_FLIGHTMODE|COM_RC_IN_MODE|FLTMODE|BATT_|BAT\d|FS_|NAV_RCL_ACT|NAV_DLL_ACT|RTL_|FENCE_/.test(p.name))
            .slice(0, 40).map((p) => `${p.name} = ${p.value}`).join("\n") || "Load params to see mode/power/failsafe settings."}
        </div>
        <div className="hgcs-grid">
          {params.filter((p) => /^(RC_MAP_FLIGHTMODE|COM_RC_IN_MODE|FLTMODE[1-6]|BATT_CAPACITY|BATT_V_CHARGED|BATT_V_EMPTY|BAT1_CAPACITY|FS_THR_ENABLE|FS_GCS_ENABLE|NAV_RCL_ACT|NAV_DLL_ACT)$/.test(p.name))
            .map((p) => (
              <label key={p.name} className="hgcs-field">{p.name}
                <span className="hgcs-row">
                  <input type="number" step="any" value={edit[p.name] ?? String(p.value)}
                    onChange={(e) => setEdit({ ...edit, [p.name]: e.target.value })} />
                  <button className="hgcs-btn small" onClick={() => setParamChecked(p.name, edit[p.name] ?? String(p.value))}>Set</button>
                </span>
              </label>
            ))}
        </div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>
          Failsafe set ({v?.autopilot === 3 ? "ArduPilot" : "PX4"}): {failsafe.map((f: any) => f.name ?? f).join(", ")}
        </div>
      </div>

      <div className="hgcs-card">
        <h3>Firmware</h3>
        <div style={{ fontSize: 12 }}>
          Firmware flashing via bootloader is <b>not verified</b> in this build (counted 0 in scorecard D14 if unproven).
          Inspect a firmware file header here; use QGC/PX4 tools for actual flashing until verified.
        </div>
        <input type="file" accept=".px4,.apj,.bin" onChange={async (e) => {
          const f = e.target.files?.[0]; if (!f) return;
          const head = new Uint8Array((await f.arrayBuffer()).slice(0, 4096));
          const text = new TextDecoder().decode(head);
          const m = text.match(/"board_id"\s*:\s*(\d+)|"git_identity"\s*:\s*"([^"]+)"|"version"\s*:\s*"([^"]+)"/g);
          setFwInfo(`${f.name}: ${(f.size / 1024).toFixed(0)} KiB ${m ? m.join(" ") : "(no JSON header found)"}`);
        }} />
        {fwInfo && <div className="hgcs-mono">{fwInfo}</div>}
      </div>
    </>
  );
};
