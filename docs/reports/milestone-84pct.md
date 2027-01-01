# 里程碑 84.1% (74/88) — PX4 SIH copter 全流程 + 雙機型 UI

截圖: milestone-84pct.png (FW Fly), view-fly-fw.png, milestone-10pct.png (copter 多機)
- PX4 SIH copter (sihsim_quadx): SIH -> PTY serial -> bridge -> 虛擬 ttyACM -> 前端 TS 堆疊,
  heartbeat/GPS/mission upload+download/AUTO MISSION/arm/takeoff 15.2m/land/disarm 全 PASS
  (`python3 scripts/sih_harness.py copter`)。UDP 在 sandbox EPERM, PTY serial 路徑已證。
- Mock 分 copter/FW 兩型 (FW 不 hover、空速、loiter 繞圈、進場降落), UI 依機型顯示專屬功能。
- 測試總計 (實際輸出): web-ui npm test 全 PASS (mavlink+features+integration), bridge 9/9, PWA offline PASS。
- 門檻 >=71/88 已跨, 但 I2/I4/I6/I8 (SIH fixed-wing) 尚未 PASS (arm health: airspeed selector/
  heading, 參數隔離處理中), 不假裝完成; 目標是雙機型都通才算收尾。
未驗證清單見 QGC_PARITY_SCORECARD.md 證據索引。
