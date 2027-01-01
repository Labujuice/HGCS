# scripts/ — 測試與截圖工具

需要 **Node.js >= 22.6**（`web-ui/package.json` 的 `engines`；測試與
`sih_drive.mjs` 靠 Node type-stripping 直接 import `.ts`，Node 20 會直接失敗）
與 Python 3（bridge / harness，純標準函式庫）。

## sih_harness.py / sih_drive.mjs — PX4 SIH 端到端

```bash
PX4_DIR=/path/to/PX4-Autopilot python3 scripts/sih_harness.py copter|fixedwing|both
```

路徑：PX4 SIH → PTY serial → `bridge/` 虛擬 ttyACM → 前端 MAVLink 堆疊
（`sih_drive.mjs`，與瀏覽器 Web Serial 跑的是同一份 TS 程式碼）。

### 取得 PX4 SIH build（`$PX4_DIR`）

harness 不再內建任何作者本機路徑；`PX4_DIR` 必須指向一個已 build 的
PX4-Autopilot checkout，且 `$PX4_DIR/build/px4_sitl_default/bin/px4` 存在：

```bash
git clone https://github.com/PX4/PX4-Autopilot.git
cd PX4-Autopilot
git checkout v1.18.0        # 本 harness 針對的版本（SIH airframe 10040/10041）
make px4_sitl_default       # 產出 build/px4_sitl_default/bin/px4
PX4_DIR=$PWD python3 /path/to/HGCS/scripts/sih_harness.py both
```

### harness 專用 PX4 參數（fixedwing pre-boot 寫入）

這兩個參數是**模擬環境的 workaround，不是實機建議值**，寫在這裡避免
「偷偷塞參數才過」的灌水疑慮（PR#9 review P1-8）：

| 參數 | 值 | 原因 |
|---|---|---|
| `EKF2_MAG_TYPE` | `1` | FW SIH 在地面用預設 mag fusion 時 EKF yaw 永遠不對齊（`Preflight Fail: no heading reference`，arm 被拒）。`1` = 直接融合磁力計航向，與 PX4 SIH rover airframe 相同選擇，讓航向在 arm 前收斂。 |
| `RWTO_TKOFF` | `0` | SIH 沒有跑道、沒有地面滑跑加速段；要求 runway takeoff 會讓 AUTO MISSION 起飛在模擬裡不可行，故關閉。 |

兩者都必須在 EKF2 啟動前持久化（`param save` 後重開機），所以 harness
對 fixedwing 先 pre-boot 一次寫入、存檔、再正式啟動。

`sih_drive.mjs` 的 PASS 條件（修復後）：AUTO MISSION 模式切換檢查
`COMMAND_ACK.result === 0`；mission download 逐項比對
command/frame/lat/lon/alt/param1–4（容差：座標 ≤2e-7°、高度 ≤0.01 m、
參數 ≤1e-4）；FW mission/loiter 以 `MISSION_CURRENT` seq 推進到 loiter
項目（seq≥2）或 `MISSION_ITEM_REACHED`（seq≥1）為證據，不再用
高度/空速重複充數。

## screenshot.sh / pwa_offline_test.sh — headless Chrome

Chrome 路徑解析順序：`$CHROME` 環境變數優先，否則依序探測 PATH 上的
`google-chrome`、`google-chrome-stable`、`chromium`、`chromium-browser`、
`chrome-headless-shell`。都找不到時直接 FAIL 並提示設定 `CHROME`：

```bash
CHROME=/path/to/chrome-headless-shell bash scripts/pwa_offline_test.sh
bash scripts/screenshot.sh /tmp/fly.png "mock=2&view=fly"
```

## terrain_check.mjs

Open-Meteo 地形高度線上檢查（需網路），用法見檔頭註解。
