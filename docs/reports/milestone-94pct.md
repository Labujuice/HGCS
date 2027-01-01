# 里程碑 94.3% (83/88) — PX4 SIH 雙機型 + 收尾

截圖: milestone-94pct.png (FW Fly), milestone-10pct.png (copter 多機+真地圖)
- SIH copter: heartbeat/GPS/mission up+down/arm/takeoff 15.1m/land/disarm 全 PASS。
- SIH fixed-wing: heartbeat type=1/GPS/mission 5/5 up+down (含 FW landing approach
  entrance waypoint, glide slope <5deg)/arm/AUTO MISSION/takeoff 39.8m/airspeed 8.2m/s PASS。
  關鍵修正: 每機型隔離 rootfs (參數污染)、EKF2_MAG_TYPE=1 預啟動持久化 (heading reference)、
  RWTO_TKOFF=0 手拋、arm 先於 AUTO MISSION (health check mode group)。
- I4 計 0: FW 落地彈跳、窗口內未乾淨 disarm (landed=false), 不假裝完整 land。
- 一鍵 harness: `python3 scripts/sih_harness.py both` (I8)。
- 測試: web-ui 52/52, bridge 14/14, PWA offline+tiles PASS, terrain online PASS, HLS/MJPEG 實流。
未計分 5 項: A1 真實 ttyACM 實機、D14 韌體刷寫、F6 錄影實測、G3 Follow-me 實機、I4 FW land。
