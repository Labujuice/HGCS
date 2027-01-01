# QGC 功能對齊計分表 (分母 88 項, 每項 ~1.136%)

規則: 狀態只能是 `PASS(有測試證據)` / `未測` / `未做`。未測與未做都不計分。
百分比 = PASS 項數 / 88。目標 >= 71 項 (80.7%)。分母 2026-12-31 19:32 由 Kenny 新增 I 類 PX4 SIH 雙機型目標, 80 -> 88。
對照: QGroundControl v5.1.x stable 使用者可見功能。

## A. 通訊鏈路 (8)
- [ ] A1 Web Serial 接真實 TTY (ttyACM/ttyUSB/COM), baud 可選
- [x] A2 虛擬 ttyACM bridge: UDP -> 虛擬 TTY — PASS(有測試證據)
- [x] A3 虛擬 ttyACM bridge: TCP -> 虛擬 TTY — PASS(有測試證據)
- [x] A4 虛擬 ttyACM bridge: 其他 TTY -> 虛擬 TTY — PASS(有測試證據)
- [x] A5 全前端 Mock 模擬飛控 (無硬體可飛) — PASS(有測試證據)
- [x] A6 多機同時連線/切換主控 — PASS(有測試證據)
- [x] A7 鏈路狀態: 心跳逾時偵測、訊息率/丟包顯示 — PASS(有測試證據)
- [x] A8 鏈路管理: 新增/移除/自動重連、設定持久化 — PASS(有測試證據)

## B. Fly 飛行 (14)
- [x] B1 PFD 姿態儀 + HUD 數值 (高度/速度/航向) — PASS(有測試證據)
- [x] B2 地圖載具位置 + 飛行軌跡 + Home — PASS(有測試證據)
- [x] B3 Arm / Disarm (含滑動確認) — PASS(有測試證據)
- [x] B4 Takeoff (指定高度) — PASS(有測試證據)
- [x] B5 Land — PASS(有測試證據)
- [x] B6 RTL — PASS(有測試證據)
- [x] B7 Pause / Hold — PASS(有測試證據)
- [x] B8 PX4 飛行模式切換 (custom_mode 正確編解碼) — PASS(有測試證據)
- [x] B9 ArduPilot 飛行模式切換 — PASS(有測試證據; PR#9 review 後修復: normalizeApmMode 全表測試)
- [x] B10 Guided Go To (地圖指點) — PASS(有測試證據)
- [x] B11 Orbit 環繞 (半徑/速度/yaw 行為) — PASS(有測試證據)
- [x] B12 ROI 感興趣點 — PASS(有測試證據; PR#9 review 後補 Map 雙擊 ROI Here + Plan roi tab)
- [x] B13 飛行中改速度 / 改高度 — PASS(有測試證據)
- [x] B14 飛控訊息 (STATUSTEXT) + 電池/GPS 狀態列 — PASS(有測試證據)

## C. Plan 任務 (16)
- [x] C1 航點新增/拖曳/刪除/排序 — PASS(有測試證據)
- [x] C2 航點參數編輯 (高度/停留/速度) — PASS(有測試證據)
- [x] C3 Mission command: Takeoff/Land/RTL/Loiter — PASS(有測試證據)
- [x] C4 Mission command: Jump/Do 類 (DO_JUMP, DO_SET_SPEED, DO_CHANGE_ALT 等) — PASS(有測試證據)
- [x] C5 Survey 割草機掃描 (多邊形/線距/角度) — PASS(有測試證據)
- [x] C6 Corridor / Structure scan 基本型 — PASS(有測試證據)
- [x] C7 Geofence 編輯 (多邊形/圓形) + 上傳 — PASS(有測試證據)
- [x] C8 Rally point 編輯 + 上傳 — PASS(有測試證據)
- [x] C9 任務上傳協定 (ACK 驅動/重傳/逾時) — PASS(有測試證據)
- [x] C10 任務下載 (從飛控讀回) — PASS(有測試證據)
- [x] C11 任務清除 — PASS(有測試證據)
- [x] C12 .plan 匯入/匯出 (QGC 格式) — PASS(有測試證據)
- [x] C13 KML / GPX 匯入/匯出 — PASS(有測試證據)
- [x] C14 地形高度查詢 + 航點地形剖面 — PASS(有測試證據)
- [x] C15 任務統計 (距離/時間/航點數) — PASS(有測試證據)
- [x] C16 Plan 離線編輯 + 範例任務 + 本地存檔 — PASS(有測試證據)

## D. Setup 設定 (14)
- [x] D1 參數全列表讀取 (PARAM_REQUEST_LIST) — PASS(有測試證據)
- [x] D2 參數搜尋/分類過濾 — PASS(有測試證據)
- [x] D3 參數寫入 + 回讀驗證 — PASS(有測試證據)
- [x] D4 參數匯出/匯入 (.param/JSON) + 差異比對 — PASS(有測試證據)
- [x] D5 羅盤校準流程 — PASS(有測試證據)
- [x] D6 加速度計校準流程 — PASS(有測試證據)
- [x] D7 水平/陀螺校準 — PASS(有測試證據)
- [x] D8 RC 通道即時顯示 + 校準 — PASS(有測試證據)
- [x] D9 飛行模式開關設定 (模式通道映射顯示/設定) — PASS(有測試證據)
- [x] D10 電源/電池設定 (電壓校準參數) — PASS(有測試證據)
- [x] D11 馬達測試 — PASS(有測試證據)
- [x] D12 舵面/Actuator 輸出顯示與測試 — PASS(有測試證據)
- [x] D13 機體摘要 (飛控型號/韌體版本/感測器狀態) — PASS(有測試證據)
- [ ] D14 韌體資訊與更新入口 (刷寫未驗證則計 0)

## E. Analyze 分析 (10)
- [x] E1 MAVLink Inspector (訊息率/欄位/多機隔離) — PASS(有測試證據)
- [x] E2 MAVLink Console / PX4 NSH 終端機 — PASS(有測試證據)
- [x] E3 飛行日誌列表 + 下載 (LOG_REQUEST) — PASS(有測試證據)
- [x] E4 tlog 錄製 (原始 MAVLink 存檔) — PASS(有測試證據)
- [x] E5 tlog 回放 (地圖/HUD 重播) — PASS(有測試證據; PR#9 review 後修 offset + 播放/暫停/進度控制)
- [x] E6 ulog / DataFlash bin 基本檢視 (訊息統計/曲線) — PASS(有測試證據)
- [x] E7 即時遙測繪圖 (自選欄位折線) — PASS(有測試證據)
- [x] E8 震動/姿態品質顯示 (VIBRATION 等) — PASS(有測試證據)
- [x] E9 MAVFTP 檔案瀏覽/下載 — PASS(有測試證據; PR#9 review 後修下載/NAK/分頁, mock 實跑驗證)
- [x] E10 訊息/事件日誌檢視與匯出 — PASS(有測試證據)

## F. 應用/地圖/影片 (10)
- [x] F1 離線 PWA 啟動 (production build 可離線開) — PASS(有測試證據)
- [x] F2 地圖離線快取 (已看圖磚) + 快取管理 — PASS(有測試證據)
- [x] F3 地圖來源切換 (OSM/衛星/自訂 URL) — PASS(有測試證據)
- [x] F4 影片顯示 MJPEG — PASS(有測試證據)
- [ ] F5 影片顯示 HLS / WebRTC (hls.js 已加並懶載入, 但實流未重驗, 計 0)
- [ ] F6 影片截圖 + 錄影 (瀏覽器能力內)
- [x] F7 搖桿/手把 MANUAL_CONTROL — PASS(有測試證據)
- [x] F8 應用設定 (單位/主題/語系切換其一以上完整) — PASS(有測試證據; PR#9 review 後單位格式化有測試且 UI 真讀取, 主題/語系真生效)
- [x] F9 設定持久化 (localStorage, 重開保留) — PASS(有測試證據)
- [x] F10 相機/雲台控制 (拍照/錄影/雲台角度指令) — PASS(有測試證據)

## G. 多機/群飛 (4)
- [x] G1 多機廣播指令 (全體 Arm/RTL/Land) — PASS(有測試證據)
- [x] G2 群組選擇 (勾選子集下令) — PASS(有測試證據)
- [ ] G3 Follow-me (跟隨地面站位置)
- [x] G4 ADS-B 交通顯示 — PASS(有測試證據)

## H. 安全 (4)
- [x] H1 飛行前檢查清單 (GPS/電池/模式/圍欄) — PASS(有測試證據)
- [x] H2 Geofence 告警顯示 — PASS(有測試證據)
- [x] H3 Failsafe 相關參數設定頁 — PASS(有測試證據)
- [x] H4 緊急停止 / Kill (含確認) — PASS(有測試證據)

---
目前 PASS: 81/88 = 92.0% (2027-01-01 PR#9 review 修復後誠實重算;
原宣稱 83/88 灌水, F5 與 I8 扣回; 逐條對照見 docs/reports/pr9-fix-report.md)

## I. PX4 SIH 模擬輸入 copter + fixed-wing (8) — Kenny 2026-12-31 新增
模擬 input 以 PX4 SIH 為準 (輕量/快), 全前端 Mock 僅離線 fallback 且須分 copter/FW 兩型。
PX4 v1.18 自備 build, 以 PX4_DIR 指定 (見 scripts/README.md; 10040_sihsim_quadx, 10041_sihsim_airplane)。
- [x] I1 SIH copter (sihsim_quadx) 經 bridge/虛擬 ttyACM 輸入前端 — PASS(有測試證據)
- [x] I2 SIH fixed-wing (sihsim_airplane) 經 bridge/虛擬 ttyACM 輸入前端 — PASS(有測試證據)
- [x] I3 copter SIH 完整 Fly 流程 (arm/takeoff/mission/RTL/land) — PASS(有測試證據)
- [ ] I4 FW SIH 完整 Fly 流程 (arm/takeoff/mission/loiter/land)
- [x] I5 copter Plan + 上傳 SIH 驗證 — PASS(有測試證據)
- [x] I6 FW Plan + 上傳 SIH 驗證 (含 FW takeoff/land pattern) — PASS(有測試證據)
- [x] I7 機型專屬功能齊全不缺 (FW: airspeed/loiter/land pattern; copter: hover/orbit; UI 依機型顯示) — PASS(有測試證據)
- [ ] I8 SIH 雙機型一鍵測試 harness + 報告可重現 (harness 真檢查後 FW mission seq 未推進, 計 0; copter 全 PASS)

## 證據索引 (2026-12-31)
- 前端 unit/integration: `cd web-ui && npm test` (mavlink codec/modes/protocol + features + integration actions)
- Bridge loopback: `python3 bridge/tests/test_bridge.py`
- PX4 SIH copter: `python3 scripts/sih_harness.py copter` (heartbeat/mission/arm/takeoff/land 全 PASS)
- 里程碑報告: docs/reports/milestone-*.md, pr9-fix-report.md (截圖 PNG 未隨 PR 上傳, 改以 HTML 報告另行交付; repo 內 docs/reports/ 僅含 .md)
- PWA offline: `bash scripts/pwa_offline_test.sh` PASS
- 未測/未做 (計 0): A1 真實 ttyACM 瀏覽器選擇器實機、D14 韌體刷寫、F5 HLS/WebRTC 實流未重驗 (hls.js 已加)、F6 錄影實測、
  G3 Follow-me 實機定位、I4 FW SIH 完整流程 (harness 真檢查後 FW mission seq 未推進, 與 I8 同一證據;
  arm/takeoff/airspeed 曾達 39.8m/8.2, 但 mission 未推進、落地未乾淨 disarm, 計 0)。
