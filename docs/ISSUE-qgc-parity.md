# Issue: HGCS 功能衝到與最新 QGroundControl 一模一樣 (QGC 功能對齊)

> 狀態: 進行中 (本地 branch `feat/qgc-parity-all-frontend`, **未 push**, 待 Kenny 指示)
> 目標版本: QGroundControl **v5.1.x stable** (2026-10 發布, 目前最新 stable; master dev 不計入分母)
> 門檻: **功能相似度 >= 80%**, 講的是功能不是介面。介面可以不同, 功能行為要對齊。
> 計分規則: 每一項功能**必須有通過的測試證據** (unit / integration / mock e2e / bridge loopback)
> 才計分。寫了 UI 但沒測 = 0 分, 不交一張皮。
> 回報規則: 每推進 5-10% 回報一次, 附功能截圖 + 小報告 (`docs/reports/`)。

## 背景: 為什麼要改架構

舊 HGCS 是雙層解耦: Python Gateway 接 MAVLink (UDP/TCP/Serial), 轉 JSON 經
WebSocket 給前端。分離的主要原因是**瀏覽器前端拿不到原始網路 socket**:
網頁不能開 UDP/TCP socket 直接跟飛控講 MAVLink。

新架構改成**全前端**:

1. **網頁全前端**: MAVLink 解析/組包、任務/參數協定狀態機、Mock 模擬器全部搬進
   TypeScript 前端, 不再依賴 Python Gateway 才能運作。
2. **真實 TTY 裝置**: 用 Web Serial API 直接接 `/dev/ttyACM*`、`/dev/ttyUSB*`、
   Windows COM port (Pixhawk USB、數傳電台)。需 Chromium 系瀏覽器 + HTTPS/localhost。
3. **虛擬 TTY ACM 裝置**: 瀏覽器一樣不能開 UDP/TCP, 所以提供一個**小 bridge 界面**
   (`bridge/`): 把 UDP socket / TCP socket / 其他 TTY 裝置的位元組流, 轉到一個
   虛擬 TTY ACM 裝置 (Linux PTY pair, 對外呈現為 `ttyACM_HGCS` 連結) 上。
   前端網頁用 Web Serial 選這個虛擬裝置, 就能吃到 UDP/TCP/TTY 來源的資料,
   例如 PX4 SITL 的 UDP 14540、ArduPilot SITL 的 TCP 5760。
   - Linux/macOS: bridge 用標準函式庫 PTY, 免裝套件。
   - Windows: 用 com0com 虛擬 COM pair, bridge 接其中一端 (pyserial, 選配)。
4. 舊 `gateway/` 保留為 legacy, 不再是必要路徑; 文件標明。

## 功能分母 (88 項, 每項 ~1.136%; 2026-12-31 19:32 Kenny 新增 I 類 SIH 雙機型, 80->88, 門檻 >=71/88)

以 QGC v5.1 使用者可見功能盤點, 分八類。完整逐項狀態/測試證據見
`docs/QGC_PARITY_SCORECARD.md`, 由測試結果更新, 不手填宣稱。

| 類別 | 項數 | 範圍 |
|---|---|---|
| A. 通訊鏈路 | 8 | Web Serial 真實 TTY、虛擬 ttyACM bridge (UDP/TCP/TTY)、Mock、多機、鏈路狀態/心跳逾時、重連/鏈路管理 |
| B. Fly 飛行 | 14 | PFD/HUD、地圖+軌跡、Arm/Disarm、Takeoff/Land/RTL/Pause、PX4/ArduPilot 模式、GoTo、Orbit、ROI、改速/改高、訊息、電池/GPS |
| C. Plan 任務 | 16 | 航點編輯、多種 mission command、Survey、Geofence、Rally、上傳/下載/清除、.plan/KML/GPX、地形、任務統計 |
| D. Setup 設定 | 14 | 參數列表/搜尋/寫入/匯入匯出/差異、羅盤/加速度計/水平校準、RC、飛行模式設定、電源、馬達測試、舵面輸出、韌體資訊 |
| E. Analyze 分析 | 10 | MAVLink Inspector、Console/NSH、Log 列表/下載、tlog 錄製/回放、ulog/bin 基本檢視、即時繪圖、震動、MAVFTP |
| F. 應用/地圖/影片 | 10 | 離線 PWA/地圖快取、地圖來源設定、影片 (MJPEG/HLS/WebRTC)、錄影/截圖、搖桿、單位/設定持久化 |
| G. 多機/群飛 | 4 | 多機廣播指令、群組選擇、Follow-me、ADS-B 交通顯示 |
| H. 安全 | 4 | 飛行前檢查、圍欄告警、Failsafe 設定、緊急停止/Kill |
| I. PX4 SIH 模擬 | 8 | SIH copter (sihsim_quadx) + fixed-wing (sihsim_airplane) 經 bridge/虛擬 ttyACM 輸入, 雙機型 Fly/Plan 完整流程, 機型專屬功能不缺, 一鍵 harness |

已知瀏覽器硬限制 (誠實列出, 不假裝):
- RTSP 原生解碼瀏覽器做不到; 影片以 MJPEG/HLS/WebRTC 為準, RTSP 需外部轉流。
- 韌體刷寫 (bootloader) 若做不到完整驗證, 該項計 0 分並寫明, 不灌水。
- Web Serial 僅 Chromium 系桌面瀏覽器; Safari/iOS 不支援。

## 完整測試計畫

1. **Unit (前端, vitest/node test)**: MAVLink v1/v2 組包/解包、CRC/CRC_EXTRA、
   簽名欄位、串流切包 (半包/黏包/雜訊重同步)、各訊息編解碼往返、
   mission/param 協定狀態機 (以假飛控腳本驅動)、.plan/KML/GPX 往返、
   survey 幾何、單位換算。
2. **Integration**: 前端 MAVLink 堆疊 <-> 內建 Mock 飛控 (同進程假鏈路):
   連線/心跳、Arm/Takeoff/模式切換、任務上傳/下載、參數讀寫、校準指令流程。
3. **Bridge loopback**: UDP echo 來源 -> bridge -> PTY slave 讀寫往返;
   TCP 同上; TTY (PTY pair) 轉發往返; 斷線重連。全部自動化腳本, 印 PASS/FAIL 計數。
4. **Mock e2e + 截圖**: headless Chromium 開 build 後的網頁 (localhost),
   進 Mock 模式, 逐里程碑截圖 (Fly/Plan/Setup/Analyze/bridge 說明頁),
   檢查畫面有遙測更新、無 console error、按鈕流程可走。
5. **真機/SITL**: 本環境無飛控硬體與 SITL, 明確標記未驗證; 提供 Kenny 本機
   驗證步驟 (PX4 SITL UDP -> bridge -> 虛擬 ttyACM -> 網頁; Pixhawk USB 直連)。
6. **計分**: `docs/QGC_PARITY_SCORECARD.md` 逐項標 通過測試/未測/未做,
   百分比 = 通過項/80。未測不計分。

## 里程碑回報

每 5-10% 一次: 截圖 (`docs/reports/milestone-XXpct.png`) + 報告
(`docs/reports/milestone-XXpct.md`: 新增功能、測試計數、目前百分比、未驗證項)。
目標: 明早 (2026-01-01) 接近/達到 80%, 之後交第三方 review; review 前不 push。

## 不做 / 邊界

- 不 push、不開 PR、不改 main, 直到 Kenny 明說。
- 不為了衝分數刪減分母或把未測功能算進去。
- 介面不要求跟 QGC 一樣; 功能行為與協定正確性優先。

## 模擬輸入: PX4 SIH (Kenny 2026-12-31 新增)

- 模擬 input 使用 **PX4 SIH** (比較輕量也比較快), **fixed-wing 跟 copter 都要做完, 功能不能有缺**。
- 本機 PX4 v1.18: `~/workspace/ekf-tuning/px4-v118`, airframes `10040_sihsim_quadx` / `10041_sihsim_airplane`。
- 路徑: SIH -> bridge/虛擬 ttyACM -> 前端 Web Serial。先前經驗: sandbox UDP send 可能 EPERM,
  PTY serial bridge 可繞過, `MAVLINK20=1` 任務上傳才通; 實測哪條路通寫進報告。
- 全前端 Mock 保留為離線 fallback, 動力學分 copter/FW 兩型; 模擬驗證以 SIH 為準。
- 里程碑百分比改用 /88 計。
