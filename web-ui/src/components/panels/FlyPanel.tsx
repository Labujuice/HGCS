import React, { useEffect, useRef, useState } from "react";
import type { HGCSApi } from "../../app/api";
import { preflightChecks } from "../../features/preflight";
import { fenceViolation } from "../../features/geo";
import { gamepadToManualControl, encodeManualControl } from "../../features/joystick";
import { PX4_MODES, apmModeTable, apmKindFromVehicleType } from "../../mavlink/modes";
import { formatAltitude, formatSpeed, downloadBlob, t } from "../format";

// Mode list comes from mavlink/modes.ts tables (copter/plane/rover/sub by
// vehicle type); values are table keys so App's lookupApmMode always hits.
const prettyMode = (key: string) =>
  key.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export const FlyPanel: React.FC<{ api: HGCSApi }> = ({ api }) => {
  const v = api.activeSysid != null ? api.vehicles[api.activeSysid] : undefined;
  const [takeoffAlt, setTakeoffAlt] = useState(20);
  const [slide, setSlide] = useState(0);
  const [pendingArm, setPendingArm] = useState<boolean | null>(null);
  const [gotoAlt, setGotoAlt] = useState(30);
  const [orbitRadius, setOrbitRadius] = useState(30);
  const [orbitSpeed, setOrbitSpeed] = useState(5);
  const [speed, setSpeed] = useState(8);
  const [alt, setAlt] = useState(30);
  const [videoKind, setVideoKind] = useState<"mjpeg" | "hls" | "webrtc">(() =>
    (new URLSearchParams(location.search).get("video") as any) || "mjpeg");
  const [videoUrl, setVideoUrl] = useState(() => new URLSearchParams(location.search).get("videoUrl") || "");
  const [videoOn, setVideoOn] = useState(() => !!new URLSearchParams(location.search).get("videoUrl"));
  const [joystickOn, setJoystickOn] = useState(false);
  const [gimbalPitch, setGimbalPitch] = useState(-45);
  const [gimbalYaw, setGimbalYaw] = useState(0);
  // Numeric inputs: ignore NaN so a half-typed value never sends NaN to
  // the vehicle (goto/orbit/speed/altitude/gimbal commands).
  const numInput = (set: (n: number) => void) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = +e.target.value;
      if (!Number.isNaN(n)) set(n);
    };
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  // Joystick: <=25 Hz (40 ms interval, never rAF-rate) and wire-encoded via
  // encodeManualControl (z offset to 0..1000, buttons uint16). Guard the
  // optional Gamepad API so a denial never freezes the app.
  useEffect(() => {
    if (!joystickOn) return;
    const id = setInterval(() => {
      try {
        const pads = navigator.getGamepads ? navigator.getGamepads() : [];
        const pad = pads && Array.from(pads).find(Boolean);
        if (pad) {
          const mc = gamepadToManualControl(Array.from(pad.axes), pad.buttons.map((b) => b.pressed));
          const wire = encodeManualControl(mc);
          api.sendManualControl(wire.x, wire.y, wire.z, wire.r, wire.buttons);
        }
      } catch { /* optional API denied: keep UI alive */ }
    }, 40);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joystickOn]);

  const [videoError, setVideoError] = useState("");
  // HLS via hls.js (Chrome/Edge/Firefox have no native HLS); native only
  // where the browser supports it (Safari). Destroy on unmount/URL change.
  useEffect(() => {
    if (!videoOn || videoKind !== "hls" || !videoUrl) return;
    const video = videoRef.current;
    if (!video) return;
    setVideoError("");
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = videoUrl;
      return () => { video.removeAttribute("src"); video.load(); };
    }
    // Lazy-load hls.js only when HLS playback is actually requested so
    // its ~580 kB chunk stays out of the initial bundle.
    let hls: any = null;
    let cancelled = false;
    import("hls.js").then(({ default: Hls }) => {
      if (cancelled) return;
      if (!Hls.isSupported()) { setVideoError("HLS not supported in this browser"); return; }
      hls = new Hls();
      hls.on(Hls.Events.ERROR, (_e: any, data: any) => {
        if (data.fatal) setVideoError(`HLS error: ${data.type}/${data.details}`);
      });
      hls.loadSource(videoUrl);
      hls.attachMedia(video);
    }).catch((e) => { if (!cancelled) setVideoError(`HLS load failed: ${e?.message ?? e}`); });
    return () => { cancelled = true; hls?.destroy(); };
  }, [videoOn, videoKind, videoUrl]);

  useEffect(() => {
    if (!videoOn || videoKind !== "webrtc" || !videoUrl) return;
    // Minimal WHEP client: wait for ICE gathering, check res.ok, and clean
    // up srcObject + peer connection on unmount.
    const pc = new RTCPeerConnection();
    let cancelled = false;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.ontrack = (e) => { if (videoRef.current) videoRef.current.srcObject = e.streams[0]; };
    (async () => {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (pc.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          const check = () => {
            if (pc.iceGatheringState === "complete") {
              pc.removeEventListener("icegatheringstatechange", check); resolve();
            }
          };
          pc.addEventListener("icegatheringstatechange", check);
          setTimeout(resolve, 3000); // don't hang forever on a stuck gather
        });
      }
      if (cancelled) return;
      const res = await fetch(videoUrl, {
        method: "POST", headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription?.sdp ?? offer.sdp,
      });
      if (!res.ok) throw new Error(`WHEP HTTP ${res.status} ${res.statusText}`);
      const answer = await res.text();
      if (cancelled) return;
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
    })().catch((e) => { if (!cancelled) setVideoError(`WebRTC/WHEP failed: ${e.message}`); });
    return () => {
      cancelled = true;
      if (videoRef.current) videoRef.current.srcObject = null;
      pc.close();
    };
  }, [videoOn, videoKind, videoUrl]);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const fenceEnabled = api.plan.fence.polygons.length + api.plan.fence.circles.length > 0;
  let fenceViolated = false;
  if (v && fenceEnabled) {
    try { fenceViolated = fenceViolation({ lat: v.lat, lon: v.lon }, api.plan.fence).violated; }
    catch { fenceViolated = false; }
  }
  const checks = v ? preflightChecks({
    gpsFix: v.gpsFix, satellites: v.gpsSats, batteryPercent: v.batteryPercent,
    batteryVoltage: v.batteryVoltage, mode: v.mode, armed: v.armed,
    heartbeatAgeSec: Math.max(0, (nowMs - v.lastHeartbeatMs) / 1000),
    homeSet: !!v.home, fenceEnabled, fenceViolated,
  }) : [];

  const units = api.settings.units;
  const lang = api.settings.language;
  const [modeError, setModeError] = useState("");
  const modes: Array<{ value: string; label: string }> = v?.autopilot === 3
    ? Object.keys(apmModeTable(apmKindFromVehicleType(v.vehicleType))).map((k) => ({ value: k, label: prettyMode(k) }))
    : PX4_MODES.map((m) => ({ value: m.name, label: m.name }));

  const screenshot = () => {
    // No playing video -> say so instead of silently downloading a black PNG.
    const source: any = videoKind !== "mjpeg"
      ? videoRef.current
      : document.querySelector<HTMLImageElement>("#hgcs-video-img");
    const ready = videoOn && source &&
      (videoKind === "mjpeg" ? source.naturalWidth > 0 : source.videoWidth > 0);
    if (!ready) {
      setVideoError("No video frame to capture — start MJPEG/HLS/WebRTC playback first, then take the screenshot.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext("2d")!;
    try {
      ctx.drawImage(source, 0, 0, 640, 360);
    } catch (e: any) {
      setVideoError(`Screenshot failed: ${e?.message ?? e}`);
      return;
    }
    setVideoError("");
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png"); a.download = "hgcs-video.png"; a.click();
  };
  const toggleRecord = () => {
    if (recorderRef.current) { recorderRef.current.stop(); recorderRef.current = null; return; }
    const el: any = videoRef.current;
    if (!el?.captureStream) return;
    chunksRef.current = [];
    const rec = new MediaRecorder(el.captureStream());
    rec.ondataavailable = (e) => chunksRef.current.push(e.data);
    rec.onstop = () => {
      downloadBlob("hgcs-video.webm", new Blob(chunksRef.current, { type: "video/webm" }));
    };
    rec.start(); recorderRef.current = rec;
  };

  return (
    <>
      <div className="hgcs-card">
        <h3>{t(lang, "vehicles")}</h3>
        {Object.values(api.vehicles).length === 0 && <div>No vehicle. Connect Mock or Serial (ttyACM) above.</div>}
        <table className="hgcs-table"><tbody>
          {Object.values(api.vehicles).map((veh) => (
            <tr key={veh.sysid} className={veh.sysid === api.activeSysid ? "sel" : ""}>
              <td><input type="checkbox" checked={api.selectedSysids.includes(veh.sysid)} onChange={() => api.toggleSelected(veh.sysid)} /></td>
              <td><button className="hgcs-btn small" onClick={() => api.setActiveSysid(veh.sysid)}>#{veh.sysid}</button></td>
              <td>{veh.autopilot === 3 ? "ArduPilot" : veh.autopilot === 12 ? "PX4" : `AP${veh.autopilot}`}</td>
              <td>{veh.mode}</td><td>{veh.armed ? t(lang, "armed") : t(lang, "disarmed")}</td>
              <td>{formatAltitude(veh.altRel, units)}</td>
              <td>{formatSpeed(veh.groundspeed, units)}</td>
              <td>{veh.batteryPercent}%</td>
            </tr>
          ))}
        </tbody></table>
        <div className="hgcs-row">
          <span>Group (checked) broadcast:</span>
          <button className="hgcs-btn small" onClick={() => api.arm(true, true)}>Arm all</button>
          <button className="hgcs-btn small" onClick={() => api.rtl(true)}>RTL all</button>
          <button className="hgcs-btn small" onClick={() => api.land(true)}>Land all</button>
        </div>
      </div>

      <div className="hgcs-card">
        <h3>{v?.vehicleType === 1 ? "Fixed-wing" : "Copter"} specific</h3>
        {v?.vehicleType === 1 ? (
          <div className="hgcs-mono">Airspeed {formatSpeed(v.airspeed, units)} · Groundspeed {formatSpeed(v.groundspeed, units)} · Alt {formatAltitude(v.altRel, units)} · cannot hover — use Loiter / FW land pattern in Plan. Orbit = loiter circle.</div>
        ) : (
          <div className="hgcs-mono">Hover capable · Orbit/GoTo hold position · vertical takeoff/land.</div>
        )}
      </div>
      <div className="hgcs-card">
        <h3>{t(lang, "preflight")}</h3>
        {checks.map((c: any) => (
          <div key={c.name} className={c.ok ? "hgcs-check-ok" : "hgcs-check-bad"}>
            {c.ok ? "✓" : "✗"} {c.name} — {c.detail}
          </div>
        ))}
        {!v && <div>—</div>}
      </div>

      <div className="hgcs-card">
        <h3>{t(lang, "flightControl")}</h3>
        <div className="hgcs-row">
          <label className="hgcs-field">{t(lang, "mode")}
            <select value={modes.some((m) => m.value === v?.mode) ? v?.mode : ""}
              onChange={(e) => { setModeError(""); api.setMode(e.target.value).catch((err) => setModeError(err.message)); }}
              disabled={!v}>
              <option value="">{v?.mode ?? "(none)"}</option>
              {modes.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </label>
          <label className="hgcs-field">Takeoff alt (m)
            <input type="number" value={takeoffAlt} onChange={numInput(setTakeoffAlt)} />
          </label>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn warn" disabled={!v} onClick={() => { setPendingArm(!(v?.armed)); setSlide(0); }}>
            {v?.armed ? t(lang, "disarm") : t(lang, "arm")}
          </button>
          <button className="hgcs-btn primary" disabled={!v} onClick={() => api.takeoff(takeoffAlt)}>{t(lang, "takeoff")}</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.land()}>{t(lang, "land")}</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.rtl()}>{t(lang, "rtl")}</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.pause()}>{t(lang, "pause")}</button>
          <button className="hgcs-btn danger" disabled={!v} onClick={() => { if (confirm("KILL motors now?")) api.kill(); }}>{t(lang, "kill")}</button>
        </div>
        {modeError && <div className="hgcs-notice">⚠ {modeError}</div>}
        {pendingArm !== null && (
          <div>
            <div>Slide to confirm {pendingArm ? "ARM" : "DISARM"}</div>
            <input className="hgcs-slider" type="range" min={0} max={100} value={slide}
              onChange={(e) => { const val = +e.target.value; setSlide(val); if (val >= 100) { api.arm(pendingArm); setPendingArm(null); } }} />
          </div>
        )}
        <div className="hgcs-grid">
          <label className="hgcs-field">GoTo/Orbit alt<input type="number" value={gotoAlt} onChange={numInput(setGotoAlt)} /></label>
          <label className="hgcs-field">Orbit radius<input type="number" value={orbitRadius} onChange={numInput(setOrbitRadius)} /></label>
          <label className="hgcs-field">Orbit speed<input type="number" value={orbitSpeed} onChange={numInput(setOrbitSpeed)} /></label>
          <label className="hgcs-field">Speed m/s<input type="number" value={speed} onChange={numInput(setSpeed)} /></label>
          <label className="hgcs-field">Altitude m<input type="number" value={alt} onChange={numInput(setAlt)} /></label>
        </div>
        <div className="hgcs-row">
          <span>Double-click map: Go To / Orbit / ROI (uses values above)</span>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.changeSpeed(speed)}>Set speed</button>
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.changeAltitude(alt)}>Set altitude</button>
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.clearRoi()}>Clear ROI</button>
          <button className="hgcs-btn small" onClick={() => api.followMe(!api.followMeOn)}>
            Follow-me: {api.followMeOn ? "ON" : "OFF"}
          </button>
        </div>
        <GuidedSync alt={gotoAlt} radius={orbitRadius} speed={orbitSpeed} />
      </div>

      <div className="hgcs-card">
        <h3>Camera / Gimbal / Joystick</h3>
        <div className="hgcs-row">
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.cameraAction("photo")}>Photo</button>
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.cameraAction("video-start")}>Rec start</button>
          <button className="hgcs-btn small" disabled={!v} onClick={() => api.cameraAction("video-stop")}>Rec stop</button>
          <button className="hgcs-btn small" onClick={() => setJoystickOn(!joystickOn)}>Joystick MANUAL_CONTROL: {joystickOn ? "ON" : "OFF"}</button>
        </div>
        <div className="hgcs-grid">
          <label className="hgcs-field">Gimbal pitch<input type="number" value={gimbalPitch} onChange={numInput(setGimbalPitch)} /></label>
          <label className="hgcs-field">Gimbal yaw<input type="number" value={gimbalYaw} onChange={numInput(setGimbalYaw)} /></label>
        </div>
        <button className="hgcs-btn small" disabled={!v} onClick={() => api.gimbal(gimbalPitch, gimbalYaw)}>Set gimbal</button>
      </div>

      <div className="hgcs-card">
        <h3>Video (MJPEG / HLS / WebRTC-WHEP)</h3>
        <div className="hgcs-row">
          <select className="hgcs-input" value={videoKind} onChange={(e) => setVideoKind(e.target.value as any)}>
            <option value="mjpeg">MJPEG</option><option value="hls">HLS</option><option value="webrtc">WebRTC (WHEP)</option>
          </select>
          <input className="hgcs-input" style={{ flex: 1 }} placeholder="http://…/stream.mjpg | .m3u8 | WHEP URL" value={videoUrl} onChange={(e) => setVideoUrl(e.target.value)} />
          <button className="hgcs-btn small" onClick={() => setVideoOn(!videoOn)}>{videoOn ? "Stop" : "Play"}</button>
        </div>
        <div style={{ fontSize: 11, color: "#94a3b8" }}>RTSP cannot be decoded natively by browsers; transcode RTSP→MJPEG/HLS/WebRTC externally.</div>
        {videoOn && videoKind === "mjpeg" && <img id="hgcs-video-img" src={videoUrl} alt="MJPEG video" style={{ width: "100%" }} onLoad={(e) => { e.currentTarget.dataset.loaded = String(e.currentTarget.naturalWidth); }} />}
        {videoError && <div className="hgcs-notice">⚠ {videoError}</div>}
        {videoOn && videoKind !== "mjpeg" && (
          <video id="hgcs-video" ref={videoRef} autoPlay muted controls playsInline style={{ width: "100%" }} onLoadedMetadata={(e) => { e.currentTarget.dataset.loaded = String(e.currentTarget.videoWidth); }} />
        )}
        <div className="hgcs-row">
          <button className="hgcs-btn small" onClick={screenshot}>Screenshot</button>
          <button className="hgcs-btn small" onClick={toggleRecord}>Record toggle (webm)</button>
        </div>
      </div>

      <div className="hgcs-card">
        <h3>Vehicle messages</h3>
        <div className="hgcs-scroll hgcs-mono">
          {api.statustexts.slice(-30).map((s, i) => <div key={i}>[{new Date(s.ms).toLocaleTimeString()}] #{s.sysid} sev{s.severity}: {s.text}</div>)}
        </div>
      </div>
    </>
  );
};

const GuidedSync: React.FC<{ alt: number; radius: number; speed: number }> = ({ alt, radius, speed }) => {
  useEffect(() => { (window as any).__hgcsGuided = { alt, radius, speed }; }, [alt, radius, speed]);
  return null;
};
