# 里程碑 ~10% (9/88) — 全前端鏈路通

截圖: milestone-10pct.png (Fly, Mock 2 機)
- MAVLink TS 堆疊 (codec/CRC_EXTRA 依 common.xml、parser 重同步、protocol 狀態機) + MockVehicle copter/FW
- Web Serial transport (真實/虛擬 ttyACM), bridge UDP/TCP/TTY -> 虛擬 ttyACM loopback 9/9 PASS
- 分母變更: Kenny 新增 I 類 PX4 SIH copter+FW, 80 -> 88, 門檻 >=71/88
- 測試: bridge 9/9, features 24/24, mavlink+integration 見後續里程碑
未驗證: 真實 ttyACM 瀏覽器選擇器、SIH FW。
