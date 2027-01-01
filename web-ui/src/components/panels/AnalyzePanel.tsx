import React, { useEffect, useRef, useState } from "react";
import type { HGCSApi, LogEntryView } from "../../app/api";
import { ulogHeaderStats, dataflashStats } from "../../features/logs";
import { downloadBlob } from "../format";

export const AnalyzePanel: React.FC<{ api: HGCSApi }> = ({ api }) => {
  const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
  const [tab, setTab] = useState<"inspector" | "console" | "logs" | "plot">("inspector");
  const [status, setStatus] = useState("");
  const [logs, setLogs] = useState<LogEntryView[]>([]);
  const [nshInput, setNshInput] = useState("");
  const [ftpPath, setFtpPath] = useState("/");
  const [ftpOut, setFtpOut] = useState("");
  const [logFileInfo, setLogFileInfo] = useState("");
  const [plotField, setPlotField] = useState("altRel");
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const inspector = (api.activeSysid != null && api.inspector[api.activeSysid]) || {};
  const series = api.plotSeries[plotField] ?? [];

  useEffect(() => {
    const canvas = canvasRef.current; if (!canvas || tab !== "plot") return;
    const ctx = canvas.getContext("2d")!;
    const W = canvas.width, H = canvas.height;
    ctx.fillStyle = "#0b1220"; ctx.fillRect(0, 0, W, H);
    if (series.length < 2) { ctx.fillStyle = "#94a3b8"; ctx.fillText("No data yet — connect a vehicle", 10, 20); return; }
    const vals = series.map((p) => p.v);
    const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
    ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 2; ctx.beginPath();
    series.forEach((p, i) => {
      const x = (i / (series.length - 1)) * (W - 20) + 10;
      const y = H - 15 - ((p.v - min) / span) * (H - 40);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = "#e5edf7";
    ctx.fillText(`${plotField}: last=${vals[vals.length - 1].toFixed(2)} min=${min.toFixed(2)} max=${max.toFixed(2)} n=${series.length}`, 10, 14);
  }, [series, tab, plotField]);

  const run = async (label: string, fn: () => Promise<string>) => {
    setStatus(`${label}…`);
    try { setStatus(await fn()); } catch (e: any) { setStatus(`${label} failed: ${e.message}`); }
  };

  return (
    <>
      <div className="hgcs-card">
        <h3>Analyze</h3>
        <div className="hgcs-tabs">
          {(["inspector", "console", "logs", "plot"] as const).map((t) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>{t}</button>
          ))}
        </div>
        {status && <div className="hgcs-notice">{status}</div>}
        <div className="hgcs-mono">
          Vibration x/y/z: {v ? `${v.vibration.x.toFixed(2)}/${v.vibration.y.toFixed(2)}/${v.vibration.z.toFixed(2)} clip=${v.vibration.clip.join(",")}` : "—"}
        </div>
      </div>

      {tab === "inspector" && (
        <div className="hgcs-card"><h3>MAVLink Inspector (vehicle #{api.activeSysid ?? "—"})</h3>
          <div className="hgcs-scroll"><table className="hgcs-table">
            <thead><tr><th>Message</th><th>Count</th><th>Hz</th><th>Latest fields</th></tr></thead>
            <tbody>{Object.values(inspector).sort((a, b) => b.count - a.count).map((e) => (
              <tr key={e.msgid}><td>{e.name} ({e.msgid})</td><td>{e.count}</td><td>{e.rateHz.toFixed(1)}</td>
                <td style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" }}>{JSON.stringify(e.fields).slice(0, 160)}</td></tr>
            ))}</tbody></table></div>
        </div>
      )}

      {tab === "console" && (
        <div className="hgcs-card"><h3>MAVLink Console / PX4 NSH</h3>
          <div className="hgcs-scroll hgcs-mono" style={{ minHeight: 160 }}>{api.nshOutput || "nsh> (try: help, ver, status, free)"}</div>
          <div className="hgcs-row">
            <input className="hgcs-input" style={{ flex: 1 }} value={nshInput} placeholder="NSH command"
              onChange={(e) => setNshInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { api.sendNsh(nshInput + "\n"); setNshInput(""); } }} />
            <button className="hgcs-btn small" onClick={() => { api.sendNsh(nshInput + "\n"); setNshInput(""); }}>Send</button>
          </div>
          <h3 style={{ marginTop: 12 }}>MAVFTP</h3>
          <div className="hgcs-row">
            <input className="hgcs-input" value={ftpPath} onChange={(e) => setFtpPath(e.target.value)} />
            <button className="hgcs-btn small" disabled={!v} onClick={async () => setFtpOut(await api.mavftpList(ftpPath).catch((e) => `FTP failed: ${e.message}`))}>List</button>
            <button className="hgcs-btn small" disabled={!v || !api.mavftpDownload} onClick={async () => {
              try {
                const data = await api.mavftpDownload!(ftpPath);
                const name = ftpPath.split("/").filter(Boolean).pop() || "mavftp-download.bin";
                downloadBlob(name, new Blob([data as any]));
                setFtpOut(`Downloaded ${ftpPath}: ${data.length} bytes`);
              } catch (e: any) { setFtpOut(`FTP download failed: ${e.message}`); }
            }}>Download file</button>
          </div>
          <div style={{ fontSize: 11, opacity: 0.75 }}>List a directory, or enter a file path (e.g. /APM/LOGS/00000001.BIN) and Download file.</div>
          {ftpOut && <div className="hgcs-mono hgcs-scroll">{ftpOut}</div>}
        </div>
      )}

      {tab === "logs" && (
        <>
          <div className="hgcs-card"><h3>Vehicle logs</h3>
            <div className="hgcs-row">
              <button className="hgcs-btn small primary" disabled={!v} onClick={async () => {
                try { const l = await api.listLogs(); setLogs(l); setStatus(`${l.length} logs on vehicle`); }
                catch (e: any) { setStatus(`List logs failed: ${e.message}`); }
              }}>List logs</button>
              <button className="hgcs-btn small danger" disabled={!v} onClick={() => { if (confirm("Erase all vehicle logs?")) run("Erase logs", () => api.eraseLogs()); }}>Erase</button>
            </div>
            <table className="hgcs-table"><tbody>
              {logs.map((l) => (
                <tr key={l.id}><td>#{l.id}</td><td>{(l.size / 1024).toFixed(1)} KiB</td>
                  <td>{l.timeUtc ? new Date(l.timeUtc * 1000).toLocaleString() : "—"}</td>
                  <td><button className="hgcs-btn small" onClick={async () => {
                    const data = await api.downloadLog(l.id, l.size);
                    downloadBlob(`log-${l.id}.bin`, new Blob([data as any]));
                    setStatus(`Downloaded log ${l.id}: ${data.length} bytes`);
                  }}>Download</button></td></tr>
              ))}
            </tbody></table>
          </div>
          <div className="hgcs-card"><h3>tlog record / replay, ulog/bin inspect</h3>
            <div className="hgcs-row">
              <button className="hgcs-btn small" onClick={() => api.setTlogRecording(!api.tlogRecording)}>
                tlog record: {api.tlogRecording ? "ON" : "OFF"}
              </button>
              <button className="hgcs-btn small" onClick={() => api.downloadTlog()}>Download tlog</button>
            </div>
            <label className="hgcs-field">Replay .tlog
              <input type="file" accept=".tlog" onChange={(e) => e.target.files?.[0] && run("Replay tlog", () => api.replayTlog(e.target.files![0]))} />
            </label>
            <label className="hgcs-field">Inspect .ulg / DataFlash .bin
              <input type="file" accept=".ulg,.bin,.log" onChange={async (e) => {
                const f = e.target.files?.[0]; if (!f) return;
                const bytes = new Uint8Array(await f.arrayBuffer());
                try {
                  const info = f.name.endsWith(".ulg") ? ulogHeaderStats(bytes) : dataflashStats(bytes);
                  setLogFileInfo(`${f.name} (${bytes.length} bytes): ${JSON.stringify(info).slice(0, 900)}`);
                } catch (err: any) { setLogFileInfo(`Parse failed: ${err.message}`); }
              }} />
            </label>
            {logFileInfo && <div className="hgcs-mono hgcs-scroll">{logFileInfo}</div>}
          </div>
        </>
      )}

      {tab === "plot" && (
        <div className="hgcs-card"><h3>Realtime plot</h3>
          <select className="hgcs-input" value={plotField} onChange={(e) => setPlotField(e.target.value)}>
            {Object.keys(api.plotSeries).map((k) => <option key={k}>{k}</option>)}
          </select>
          <canvas ref={canvasRef} width={340} height={180} style={{ width: "100%", marginTop: 8 }} />
        </div>
      )}

      <div className="hgcs-card"><h3>Event log</h3>
        <div className="hgcs-scroll hgcs-mono">{api.eventLog.slice(-60).join("\n")}</div>
        <button className="hgcs-btn small" onClick={() =>
          downloadBlob("hgcs-events.log", new Blob([api.eventLog.join("\n")]))
        }>Export event log</button>
      </div>
    </>
  );
};
