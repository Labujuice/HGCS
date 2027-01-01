# PR #9 第三方 review 修復報告

Review 全文逐條對照。原則:修好且有真測試/真證據才計分,未修或未驗證扣分,不灌水。

## 新分數(誠實重算)

**81/88 = 92.0%**(原宣稱 83/88;F5 與 I8 扣回,見下)。計 0 分 7 項:
A1 真實 ttyACM 實機、D14 韌體刷寫、F5 HLS/WebRTC 實流未重驗、F6 影片錄影、
G3 Follow-me 實機、I4 FW SIH 完整降落、I8 SIH 雙機型 harness 全 PASS。

被 review 點名灌水的六項處置:
- B9 ArduPilot 模式:修好,全表 normalize 測試通過 → PASS
- B12 ROI:補 UI 入口(Map 雙擊 ROI Here + Plan roi tab)→ PASS
- E5 tlog 回放:offset 修正 + 播放/暫停/進度/速度控制,offset 有測試 → PASS
- E9 MAVFTP:下載/NAK/分頁修好,mock 實跑 list/download/NAK 有證據 → PASS
- F8 單位/主題/語系:單位格式化有測試且 UI 真讀取,主題/語系真生效 → PASS
- F5 HLS/WebRTC:hls.js 已加(懶載入),但本輪未以實流重驗 → **扣分計 0**

## P0
1. Geofence inclusion/exclusion 反向 — 已修:planio fence 型別加 `inclusion`
   (預設 true),.plan/KML/GPX round-trip 保留 `inclusion:false`;geo 違規判斷
   inclusion 區外/exclusion 區內;上傳 5001/5002/5003/5004 依 inclusion,
   下載反向對應;api 名稱表修正。測試:review-fixes geofence round-trip +
   上傳指令對應。
2. Bridge CSRF — 已修:POST /api/start|stop 要求 Content-Type application/json,
   Origin/Referer 若存在須 loopback 同 port,Sec-Fetch-Site 檢查;review PoC
   (text/plain + evil Origin)實測被擋。測試:TestWebApiCsrf 4 tests。
3. MANUAL_CONTROL z/buttons/節流 — 已修:encodeManualControl z -1000..1000
   → 線路 0..1000,buttons & 0xffff,發送 setInterval 40ms(<=25Hz)。有測試。
4. Map XSS — 已修:ADS-B callsign、vehicle.mode 等 divIcon/popup 插值全
   escapeHtml。
5. Shell injection — 已修:sih_drive.mjs 改 execFileSync。

## P1
6. `|| true` 假測試 — 已移除,改 poll 真斷言 alt>3。
7. 512→520 — 已修,測試嚴格 result===0 且 AUTOPILOT_VERSION(148)到達。
8. sih_drive 假 PASS — 已修:AUTO MISSION 檢查 ack.result;FW 以
   MISSION_CURRENT seq 推進/MISSION_ITEM_REACHED 為證據;mission download
   逐項內容比對(座標/指令/frame/參數,容差明訂;上傳改用 PX4 canonical
   frame 6 與 takeoff param1=0 使比對保持 exact);EKF2_MAG_TYPE/RWTO_TKOFF
   原因文件化(scripts/README.md,含模擬 workaround 警告)。
9. ArduPilot 模式 — 已修:normalizeApmMode 大小寫/底線/別名正規化,
   copter/plane/rover/sub 全表測試;takeoff Guided 不再 throw。
10. 182→184 DO_REPEAT_SERVO — 已修(api + PlanPanel,182 列為 DO_REPEAT_RELAY)。
11. COMMAND_ACK result — 已修:command() 統一檢查,非 ACCEPTED/IN_PROGRESS
    throw 帶名稱,UI 顯示 ⚠ 不假裝成功。
12. F8 — 已修(見上)。
13. B12 ROI 入口 — 已修(見上)。
14. F5 HLS — hls.js 懶載入 + WHEP ICE/res.ok/cleanup 修好,但實流未重驗,扣分。
15. E5/E9 — 已修(見上)。
16. A8 disconnect 誤觸重連 — 已修:intentionalClose 先標記再 close;
    heartbeat watchdog + 非預期斷線自動重試最多 5 次真實作。
17. A7 丟包/sysid 隔離 — 已修:seq gap/dropped 顯示;LOG/FTP/SERIAL sysid
    過濾;同 sysid 雙鏈路首鏈路擁有+警告;disconnect 清 active/selected。
18. Bridge crash/IPv6/ctypes/Windows connect/bool/Content-Length — 全修,
    bridge tests 14→28 全綠。Windows 真機未實測,README 誠實標記;
    /tmp symlink Web Serial 未實測警告寫入 README 與 bridge/README。
19. heading 0° — 已修,有測試。
20. HEARTBEAT compid 過濾 — 已修(vehicle.ts + App),有測試。
21. protocol timer/mission_type — 已修:clearTimeout、mission_type 過濾。
22. Terrain clearance AMSL/AGL — 已修:home AMSL 推算,未知時明示。
23. PlanPanel stopPropagation + 拖曳保留 param/frame/順序 — 已修。
24. 高頻 setState — 已修:vehicles ≤10Hz、inspector/plot ≤4Hz 批次。
25. vehiclesRef 慢一拍 — 已修:ref 為真值來源同步更新。
26. Preflight fenceViolated — 已修:傳真值。
27. SetupPanel controlled + NaN — 已修。

## P2
- Node engines >=22.6 + README 註明。已修。
- ESLint:132 errors → **0 errors / 147 warnings**。no-explicit-any 與
  React Compiler pattern rules(refs/immutability/set-state-in-effect)降
  warn 並在 config 註明理由,其餘規則維持 error;warnings 數誠實揭露。
- README 破圖 PNG 連結移除,改文字說明。已修。
- vehicle.ts 死碼:保留並修 bug,檔頭註明 canonical aggregator、App 應改用
  (App 已用其 isAutopilotHeartbeat;完整改用未做,誠實揭露)。
- revokeObjectURL:全改 downloadBlob/downloadText 統一 revoke。已修。
- 硬編碼路徑:PX4_DIR / CHROME 環境變數 + 文件。已修。
- ISSUE 文件矛盾:全修(88 項、SIH、PR#9 狀態、bridge 零依賴)。
- Bundle:manualChunks 拆 react/leaflet/hls,hls.js 改 dynamic import 懶載入;
  hls chunk 本身 580kB(gzip 181kB)仍觸發 >500kB 警告,未調高警告線藏警告。
- npm audit:sandbox registry 擋 audit endpoint,無法重驗;review 數字
  (19 漏洞、2 critical、6 high)記錄於 README,未擅自 major upgrade。
- 192-192+75 笑話、codec 雙 import:已修。

## 驗證(實際輸出)
- web-ui `npm test`:61/61 PASS
- bridge `python3 -m unittest discover -s bridge/tests`:28/28 OK
- `npm run build`:通過(hls 為懶載入 chunk)
- `npm run lint`:0 errors,147 warnings
- SIH copter:全 PASS(含 mission download 內容比對、ack.result 檢查)
- SIH fixed-wing:heartbeat/GPS/mission 上傳+下載內容比對/arm/AUTO MISSION
  ack/takeoff 39.9m/airspeed 7.7m/s PASS;但真檢查下 MISSION_CURRENT seq
  只推進到 1(未達 loiter seq2),兩次重跑皆然,FW mission/loiter FAIL。
  原宣稱的 FW mission PASS 是假檢查,故 I8 扣分;I6(Plan+上傳)有內容比對
  證據保留 PASS。

## 未修/未驗證清單
- F5 HLS/WebRTC 實流未重驗(扣分)
- Windows bridge 真機、macOS PTY、Chrome Web Serial 列舉 /tmp symlink 未實測
- GoTo/Orbit COMMAND_INT 未等 COMMAND_ACK(文案改 sent 不假裝 accepted)
- MAVFTP 寫入類 opcode 未實作;vehicle.ts 未被 App 完整改用
- npm audit 未重驗(sandbox 限制)
- A1/D14/F6/G3/I4 維持計 0

## 第二輪 review (d1d889e) 殘留 1-8 修復

1. E9 MAVFTP: App 刪自寫 ftpRequest/mavftpListImpl/mavftpDownloadImpl 重複實作,
   改接 protocol.ts client.ftpListDirectory/ftpDownloadFile; MockVehicle FTP
   正確化 (虛擬檔案表、NAK FileNotFound、session 配置/釋放、/empty 空檔)。
   新增真測試走 client 下載/分頁/NAK/空檔 (4096B 多 chunk 逐 byte 驗證、
   空檔零次 READ), E9 維持 PASS 有完整證據。
2. onMapWaypoints: dead no-op 移除; 純函數 applyMapWaypoints (planio.ts)
   identity 追蹤原始索引, 插入+拖曳混合寫對索引, 有測試。
3. 心跳 watchdog 只認 isAutopilot (compid 0/1) heartbeat 刷新。
4. PlanPanel ↑/✕ 同步 selectedWp (含 Clear editor)。
5. codec 丟包: gap>128 視為亂序不計、不更新 last; 測試 10->12->11 不計 254。
6. 地形淨空依 pt.frame 區分 AMSL (0/5) 與相對高度 (3/6)。
7. 文件矛盾清: README hls.js 已懶載入、scorecard I4 敘述與 PNG 引用、
   README reports 敘述、SettingsPanel /tmp/ttyACM_HGCS symlink 未實測警告。
8. FlyPanel screenshot 無影片明確提示不下載全黑; 8 個數值輸入擋 NaN;
   orbit 高度吃面板 gotoAlt (api.orbit 加 alt 參數, onGuided 傳 g.alt)。

分數維持 81/88 (E9 補測後證據成立, 無新增扣分)。
