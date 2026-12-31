#!/usr/bin/env python3
"""PX4 SIH -> bridge -> virtual ttyACM -> HGCS frontend MAVLink stack.

One-command reproducible harness (scorecard I8):
    python3 scripts/sih_harness.py copter
    python3 scripts/sih_harness.py fixedwing
    python3 scripts/sih_harness.py both

Path proven in this sandbox: UDP is blocked (EPERM on sendto), so PX4 SIH
MAVLink runs on a PTY serial device (`mavlink start -d <pty>` in NSH),
the HGCS bridge forwards that TTY to a virtual ttyACM symlink, and
scripts/sih_drive.mjs drives it with the exact frontend TS MAVLink stack
(the same code the browser runs over Web Serial).

PX4 source: $PX4_DIR or ~/workspace/ekf-tuning/px4-v118 (fallback px4-sitl).
"""
import os
import pty
import select
import signal
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from bridge.hgcs_bridge import SourceConfig, VirtualTtyBridge  # noqa: E402

AIRFRAMES = {
    "copter": ("10040", "quadx"),
    "fixedwing": ("10041", "airplane"),
}


def find_px4() -> str:
    for cand in [os.environ.get("PX4_DIR", ""),
                 os.path.expanduser("~/workspace/ekf-tuning/px4-v118"),
                 os.path.expanduser("~/workspace/ekf-tuning/px4-sitl")]:
        if cand and os.path.exists(os.path.join(cand, "build/px4_sitl_default/bin/px4")):
            return cand
    raise SystemExit("PX4 SIH binary not found (set PX4_DIR)")


def make_pty_pump():
    """Two PTY pairs pumped master<->master: PX4 slave <-> bridge-source slave."""
    m1, s1 = pty.openpty()
    m2, s2 = pty.openpty()

    def pump(a, b):
        while True:
            try:
                r, _, _ = select.select([a], [], [], 1)
                if r:
                    data = os.read(a, 65536)
                    if data:
                        os.write(b, data)
            except OSError:
                return

    threading.Thread(target=pump, args=(m1, m2), daemon=True).start()
    threading.Thread(target=pump, args=(m2, m1), daemon=True).start()
    return os.ttyname(s1), os.ttyname(s2)


def run_one(kind: str) -> int:
    autostart, model = AIRFRAMES[kind]
    px4_dir = find_px4()
    px4_pty, bridge_src_pty = make_pty_pump()
    link = f"/tmp/ttyACM_HGCS_SIH_{kind}"
    bridge = VirtualTtyBridge(
        SourceConfig.tty(bridge_src_pty, baud=115200), link_path=link)
    bridge.start()
    print(f"[harness] {kind}: virtual ttyACM at {link} -> {os.readlink(link)}", flush=True)

    env = dict(os.environ, PX4_SYS_AUTOSTART=autostart, PX4_SIM_MODEL=model,
               PX4_SIM_SPEED_FACTOR=os.environ.get("PX4_SIM_SPEED_FACTOR", "3"),
               MAVLINK20="1")
    log = open(f"/tmp/hgcs-sih-{kind}.log", "w")
    # Isolated rootfs per vehicle kind: PX4 persists parameters.bson in cwd,
    # and copter defaults (no airspeed sim) poison a later fixed-wing run
    # (observed: "Airspeed selector module down", arming denied).
    workdir = f"/tmp/hgcs-px4-{kind}"
    os.makedirs(os.path.join(workdir, "rootfs"), exist_ok=True)
    for name in ["bin", "etc"]:
        link_path = os.path.join(workdir, name)
        if not os.path.islink(link_path):
            if os.path.lexists(link_path):
                os.remove(link_path)
            os.symlink(os.path.join(px4_dir, "build/px4_sitl_default", name), link_path)
    def start_px4():
        return subprocess.Popen(
            ["./bin/px4", "-s", "etc/init.d-posix/rcS"],
            cwd=workdir, env=env,
            stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True)

    if kind == "fixedwing":
        # FW SIH: EKF yaw never aligns with default mag fusion on ground
        # ("Preflight Fail: no heading reference", arm denied). Force mag
        # fusion like the SIH rover airframe (EKF2_MAG_TYPE=1); it must be
        # persisted before EKF2 starts, so pre-boot once, save, reboot.
        pre = start_px4()
        time.sleep(9)
        for cmd in ["param set EKF2_MAG_TYPE 1", "param set RWTO_TKOFF 0", "param save", "shutdown"]:
            pre.stdin.write(cmd + "\n"); pre.stdin.flush(); time.sleep(1)
        try:
            pre.wait(timeout=15)
        except subprocess.TimeoutExpired:
            pre.kill()
        print("[harness] FW pre-boot done (EKF2_MAG_TYPE=1 persisted)", flush=True)
    proc = start_px4()
    try:
        time.sleep(9)
        cmds = [f"mavlink start -d {px4_pty} -b 115200 -r 1000000"]
        if kind == "fixedwing":
            cmds += ["commander check"]
        for cmd in cmds:
            proc.stdin.write(cmd + "\n")
            proc.stdin.flush()
            time.sleep(1)
        print(f"[harness] SIH {model} up, driving via frontend stack...", flush=True)
        drive = subprocess.run(
            ["node", os.path.join(ROOT, "scripts/sih_drive.mjs"), link, kind],
            timeout=420)
        print(f"[harness] {kind} driver exit={drive.returncode} bridge stats={bridge.stats}")
        return drive.returncode
    finally:
        try:
            proc.stdin.write("shutdown\n")
            proc.stdin.flush()
            time.sleep(2)
        except Exception:
            pass
        proc.send_signal(signal.SIGINT)
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        bridge.stop()
        log.close()


def main() -> int:
    kinds = ["copter", "fixedwing"] if (len(sys.argv) < 2 or sys.argv[1] == "both") else [sys.argv[1]]
    rc = 0
    for kind in kinds:
        if kind not in AIRFRAMES:
            print(f"unknown kind {kind}")
            return 2
        rc |= run_one(kind)
    print(f"SIH harness {'PASS' if rc == 0 else 'FAIL'} kinds={kinds}")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
