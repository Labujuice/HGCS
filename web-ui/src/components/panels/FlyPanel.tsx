import React, { useEffect, useRef, useState } from "react";
import type { HGCSApi } from "../../app/api";
import { preflightChecks } from "../../features/preflight";
import { gamepadToManualControl } from "../../features/joystick";

const PX4_MODES = ["Manual", "Altitude", "Position", "Hold", "Mission", "Return", "Land", "Takeoff", "Offboard", "Acro", "Stabilized", "Rattitude", "Follow Me"];
const APM_COPTER_MODES = ["Stabilize", "Acro", "AltHold", "Auto", "Guided", "Loiter", "RTL", "Circle", "Land", "Drift", "Sport", "Flip", "AutoTune", "PosHold", "Brake", "Throw", "Avoid_ADSB", "Guided_NoGPS", "Smart_RTL", "FlowHold", "Follow", "ZigZag", "SystemID", "Heli_Autorotate", "Auto RTL", "Turtle"];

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
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  // Joystick: guard optional Gamepad API so a denial never freezes the app.
  useEffect(() => {
    if (!joystickOn) return;
    let raf = 0; let alive = true;
    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      try {
        const pads = navigator.getGamepads ? navigator.getGamepads() : [];
        const pad = pads && Array.from(pads).find(Boolean);
        if (pad) {
          const mc = gamepadToManualControl(Array.from(pad.axes), pad.buttons.map((b) => b.pressed));
          api.sendManualControl(mc.x, mc.y, mc.z, mc.r, mc.buttons);
        }
      } catch { /* optional API denied: keep UI alive */ }
    };
    tick();
    return () => { alive = false; cancelAnimationFrame(raf); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joystickOn]);

  useEffect(() => {
    if (!videoOn || videoKind !== "webrtc" || !videoUrl) return;
    // Minimal WHEP client (POST SDP offer, receive answer).
    const pc = new RTCPeerConnection();
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.ontrack = (e) => { if (videoRef.current) videoRef.current.srcObject = e.streams[0]; };
    (async () => {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const res = await fetch(videoUrl, { method: "POST", headers: { "Content-Type": "application/sdp" }, body: offer.sdp });
      const answer = await res.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
    })().catch((e) => console.warn("WebRTC/WHEP failed", e));
    return () => pc.close();
  }, [videoOn, videoKind, videoUrl]);

  const checks = v ? preflightChecks({
    gpsFix: v.gpsFix, satellites: v.gpsSats, batteryPercent: v.batteryPercent,
    batteryVoltage: v.batteryVoltage, mode: v.mode, armed: v.armed,
    heartbeatAgeSec: (Date.now() - v.lastHeartbeatMs) / 1000, homeSet: !!v.home, fenceEnabled: api.plan.fence.polygons.length + api.plan.fence.circles.length > 0,
  } as any) : [];

  const modes = v?.autopilot === 3 ? APM_COPTER_MODES : PX4_MODES;

  const screenshot = () => {
    const el = videoRef.current as any;
    const img = document.querySelector<HTMLImageElement>("#hgcs-video-img");
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext("2d")!;
    try { ctx.drawImage(el && videoKind !== "mjpeg" ? el : img, 0, 0, 640, 360); } catch { ctx.fillStyle = "#111"; ctx.fillRect(0, 0, 640, 360); }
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
      const blob = new Blob(chunksRef.current, { type: "video/webm" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "hgcs-video.webm"; a.click();
    };
    rec.start(); recorderRef.current = rec;
  };

  return (
    <>
      <div className="hgcs-card">
        <h3>Vehicles / 多機</h3>
        {Object.values(api.vehicles).length === 0 && <div>No vehicle. Connect Mock or Serial (ttyACM) above.</div>}
        <table className="hgcs-table"><tbody>
          {Object.values(api.vehicles).map((veh) => (
            <tr key={veh.sysid} className={veh.sysid === api.activeSysid ? "sel" : ""}>
              <td><input type="checkbox" checked={api.selectedSysids.includes(veh.sysid)} onChange={() => api.toggleSelected(veh.sysid)} /></td>
              <td><button className="hgcs-btn small" onClick={() => api.setActiveSysid(veh.sysid)}>#{veh.sysid}</button></td>
              <td>{veh.autopilot === 3 ? "ArduPilot" : veh.autopilot === 12 ? "PX4" : `AP${veh.autopilot}`}</td>
              <td>{veh.mode}</td><td>{veh.armed ? "ARMED" : "disarmed"}</td>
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
          <div className="hgcs-mono">Airspeed {v.airspeed.toFixed(1)} m/s · Groundspeed {v.groundspeed.toFixed(1)} m/s · cannot hover — use Loiter / FW land pattern in Plan. Orbit = loiter circle.</div>
        ) : (
          <div className="hgcs-mono">Hover capable · Orbit/GoTo hold position · vertical takeoff/land.</div>
        )}
      </div>
      <div className="hgcs-card">
        <h3>Preflight / 飛行前檢查</h3>
        {checks.map((c: any) => (
          <div key={c.name} className={c.ok ? "hgcs-check-ok" : "hgcs-check-bad"}>
            {c.ok ? "✓" : "✗"} {c.name} — {c.detail}
          </div>
        ))}
        {!v && <div>—</div>}
      </div>

      <div className="hgcs-card">
        <h3>Flight control</h3>
        <div className="hgcs-row">
          <label className="hgcs-field">Mode
            <select value={v?.mode ?? ""} onChange={(e) => api.setMode(e.target.value)} disabled={!v}>
              <option value="">{v?.mode ?? "(none)"}</option>
              {modes.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <label className="hgcs-field">Takeoff alt (m)
            <input type="number" value={takeoffAlt} onChange={(e) => setTakeoffAlt(+e.target.value)} />
          </label>
        </div>
        <div className="hgcs-row">
          <button className="hgcs-btn warn" disabled={!v} onClick={() => { setPendingArm(!(v?.armed)); setSlide(0); }}>
            {v?.armed ? "Disarm…" : "Arm…"}
          </button>
          <button className="hgcs-btn primary" disabled={!v} onClick={() => api.takeoff(takeoffAlt)}>Takeoff</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.land()}>Land</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.rtl()}>RTL</button>
          <button className="hgcs-btn" disabled={!v} onClick={() => api.pause()}>Pause/Hold</button>
          <button className="hgcs-btn danger" disabled={!v} onClick={() => { if (confirm("KILL motors now?")) api.kill(); }}>Kill</button>
        </div>
        {pendingArm !== null && (
          <div>
            <div>Slide to confirm {pendingArm ? "ARM" : "DISARM"}</div>
            <input className="hgcs-slider" type="range" min={0} max={100} value={slide}
              onChange={(e) => { const val = +e.target.value; setSlide(val); if (val >= 100) { api.arm(pendingArm); setPendingArm(null); } }} />
          </div>
        )}
        <div className="hgcs-grid">
          <label className="hgcs-field">GoTo/Orbit alt<input type="number" value={gotoAlt} onChange={(e) => setGotoAlt(+e.target.value)} /></label>
          <label className="hgcs-field">Orbit radius<input type="number" value={orbitRadius} onChange={(e) => setOrbitRadius(+e.target.value)} /></label>
          <label className="hgcs-field">Orbit speed<input type="number" value={orbitSpeed} onChange={(e) => setOrbitSpeed(+e.target.value)} /></label>
          <label className="hgcs-field">Speed m/s<input type="number" value={speed} onChange={(e) => setSpeed(+e.target.value)} /></label>
          <label className="hgcs-field">Altitude m<input type="number" value={alt} onChange={(e) => setAlt(+e.target.value)} /></label>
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
          <label className="hgcs-field">Gimbal pitch<input type="number" value={gimbalPitch} onChange={(e) => setGimbalPitch(+e.target.value)} /></label>
          <label className="hgcs-field">Gimbal yaw<input type="number" value={gimbalYaw} onChange={(e) => setGimbalYaw(+e.target.value)} /></label>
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
        {videoOn && videoKind !== "mjpeg" && (
          <video id="hgcs-video" ref={videoRef} autoPlay muted controls style={{ width: "100%" }} onLoadedMetadata={(e) => { e.currentTarget.dataset.loaded = String(e.currentTarget.videoWidth); }}
            src={videoKind === "hls" ? videoUrl : undefined} />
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
