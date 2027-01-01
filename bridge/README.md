# HGCS virtual-serial bridge（Windows / Linux / macOS 同一份）

瀏覽器不能開原始 UDP/TCP socket，但可以透過 **Web Serial** 開序列裝置。
這個小 bridge 把 UDP / TCP / 真實序列裝置的位元組流轉到一個**虛擬序列裝置**，
HGCS 網頁只要在裝置選擇器選這個虛擬裝置，就能吃到 SITL 或數傳的資料。

**一份檔案、三平台、不用編譯、零 pip 依賴**：`hgcs_bridge.py` 純 Python 3
標準函式庫，`python hgcs_bridge.py` 直接執行（Windows 上通常是 `python`，
Linux/macOS 是 `python3`）。不需要 pyserial、不需要 GUI toolkit
（舊 tkinter 界面已移除，改成本地 web 界面，三平台同一界面）。

```
PX4/ArduPilot SITL ──UDP 14540──┐
ArduPilot SITL ──────TCP 5760───┤
數傳電台 ──/dev/ttyUSB0 或 COM3─┤
                                ▼
                        hgcs_bridge.py
                                │
              Linux/macOS: PTY pair → /tmp/ttyACM_HGCS (symlink，未實測
                           Chrome 能否列舉，見下方 ⚠️)
              Windows:     com0com 虛擬 COM pair 一端 (COM10)
                                │  Web Serial（瀏覽器選 link 或另一端 COM11）
                                ▼
                           HGCS 網頁
```

bridge 是協定無關的位元組轉發器：不解析 MAVLink、不改內容，雙向轉發。

## 安裝 / 執行（三平台共通）

只需要 Python 3.10+（`python --version` / `python3 --version` 確認）。
沒有要 `pip install` 的東西，把 `hgcs_bridge.py` 拷到任何目錄都能跑。

| 平台 | 虛擬裝置 | 額外一次性步驟 |
|---|---|---|
| Linux | PTY pair，symlink 預設 `/tmp/ttyACM_HGCS` | 開真實序列裝置需 `dialout` 群組（見權限） |
| macOS | PTY pair（`/dev/ttysNNN`），symlink 預設 `/tmp/ttyACM_HGCS` | 無 |
| Windows | com0com 虛擬 COM pair 一端（`--virtual-com COM10`），瀏覽器選另一端（COM11） | **安裝 com0com 驅動並建 pair**（見下方 Windows 段） |

## 小界面：本地 web 界面（推薦）

```sh
python hgcs_bridge.py --web            # Windows
python3 bridge/hgcs_bridge.py --web   # Linux / macOS
```

- 在 `http://127.0.0.1:8765/` 起一個 stdlib `http.server` 界面並自動開瀏覽器
  （`webbrowser` 模組）；`--no-browser` 不自動開、`--web-port 9000` 換 port。
- `--gui` 是相容別名，開的是同一個 web 界面（不再有 tkinter 視窗）。
- 界面可選來源類型（UDP listen/connect、TCP connect/listen、TTY/COM）、
  host/port、device/baud、虛擬裝置路徑（Linux/macOS link）或虛擬 COM
  （Windows）、啟動/停止，並顯示虛擬裝置狀態、bytes 計數與 log。
- 來源選項可預填界面：`python hgcs_bridge.py --tcp-connect 127.0.0.1:5760 --web`
- 界面只綁 `127.0.0.1`（`--web-host` 可改，但它能啟停 bridge，
  不要隨便對外開放）。

JSON API（界面就是用這組 API，也可自己 script 呼叫）：

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/` | 單頁 HTML 界面（內嵌在同一檔案） |
| GET | `/api/status` | JSON：running、status、virtual_device、source_port、stats 計數、log、defaults |
| POST | `/api/start` | JSON body：`{"kind":"udp-listen","host":"127.0.0.1","port":14540,"link_path":"/tmp/ttyACM_HGCS"}`；TTY 用 `{"kind":"tty","device":"COM3","baud":57600,"virtual_com":"COM10"}` |
| POST | `/api/stop` | 停止 bridge（可重複呼叫） |

錯誤回 `400 {"ok": false, "error": "..."}`，未知路徑回 404 JSON。

**CSRF 防護（重要）**：綁 `127.0.0.1` 不足以防 drive-by——你瀏覽的任何
惡意網頁都能用 CORS simple request（`text/plain`、免 preflight）盲打
`http://127.0.0.1:8765/api/start` 啟停 bridge、在任意可寫路徑建 symlink。
所以 `POST /api/start` / `/api/stop` 有三道檢查，任一不過就拒絕且
**不啟動/不停止**：

- `Origin` / `Referer` 若存在，必須是 bridge 自己的 loopback 同源
  （`localhost` / `127.0.0.1` / `::1` 且 port 與 web 界面相同），
  否則 `403`（含 `Origin: null`、其他 localhost port）。
- `Sec-Fetch-Site` 若存在，必須是 `same-origin` 或 `none`，否則 `403`。
- `Content-Type` 必須是 `application/json`，否則 `415`。跨源網頁送不出
  這個 content type 而不觸發 CORS preflight，本 server 永遠不核准
  preflight，所以 simple request 這條路被堵死。

本機 CLI / curl 不送 `Origin`，可以正常呼叫，但仍必須送 JSON：

```sh
curl -H 'Content-Type: application/json' \
  -d '{"kind":"udp-listen","host":"127.0.0.1","port":14540}' \
  http://127.0.0.1:8765/api/start
curl -H 'Content-Type: application/json' -d '{}' \
  http://127.0.0.1:8765/api/stop
```

欄位型別嚴格驗證：`port: null`（web UI port 框清空時會送出）、
`port: "abc"`、負數/超範圍 port、`host: 123`、`reconnect: "yes"` 等
一律回 `400` JSON，不會讓 handler 斷線。布林欄位只接受 JSON
`true`/`false` 或字串 `"true"`/`"false"`（`"false"` 不會被
Python 的 `bool("false") == True` 誤判成啟用）。`Content-Length`
負數/非數字回 `400`、超過 64 KiB 回 `413`。

## CLI（headless）

```sh
# PX4 / ArduPilot SITL 送 UDP 到本機 14540（最常見，Linux/macOS）
python3 bridge/hgcs_bridge.py --udp-listen 14540 --link /tmp/ttyACM_HGCS

# 只綁本機介面（建議，比較安全）
python3 bridge/hgcs_bridge.py --udp-listen 127.0.0.1:14540

# 主動連 SITL 的 UDP endpoint
python3 bridge/hgcs_bridge.py --udp-connect 127.0.0.1:14550

# ArduPilot SITL TCP 5760（bridge 當 client）
python3 bridge/hgcs_bridge.py --tcp-connect 127.0.0.1:5760

# bridge 當 TCP server，等飛控/SITL 連進來（一次一個 client）
python3 bridge/hgcs_bridge.py --tcp-listen 5760

# 真實數傳電台 / USB 序列裝置（Linux/macOS）
python3 bridge/hgcs_bridge.py --tty /dev/ttyUSB0 --baud 57600

# Windows：UDP 來源 + com0com 虛擬 COM（瀏覽器選 COM11）
python hgcs_bridge.py --udp-listen 14540 --virtual-com COM10

# Windows：真實 COM3 數傳 + com0com 虛擬 COM
python hgcs_bridge.py --tty COM3 --baud 57600 --virtual-com COM10
```

IPv6 字面位址用中括號：`--tcp-connect [::1]:5760`、
`--udp-listen [::1]:14540`（UDP/TCP connect/listen 都依位址族選
AF_INET6/AF_INET；主機名稱同時解析出 v4/v6 時優先 v4，維持舊行為）。

`--help` 有完整選項。Ctrl-C（或 SIGTERM）停止並移除 symlink / 釋放 COM。

行為細節（三平台共通）：

- **UDP listen**：回送給「最近一個送資料給我們的來源位址」。在收到第一個
  datagram 之前，網頁送出的 bytes 無處可送，會被丟棄並計入 dropped。
- **TCP connect / TTY**：來源斷線後自動重連（預設每 1 秒，
  `--reconnect-delay` 可調，`--no-reconnect` 關閉）。重連期間虛擬裝置
  不消失，網頁不用重選裝置；網頁送出的 bytes 先緩衝（上限 8 MiB/方向，
  超過丟棄並計數）。
- **TCP listen**：client 斷線後自動等下一個 client。
- **Baud** 只對 `--tty` 來源有意義（Windows 虛擬端另有 `--virtual-baud`）；
  PTY/UDP/TCP 沒有 baud 概念，網頁端 Web Serial 選的 baud
  對虛擬裝置不影響轉發。

## Windows：com0com 一次性設定

Windows 沒有 PTY，虛擬裝置必須靠 com0com 驅動建一對虛擬 COM。
這是**平台限制**，不是 bridge 能繞過的：沒有 com0com 就沒有虛擬裝置。
bridge 本身不需要 pyserial——它用 `ctypes` 直呼 Win32 API
（`CreateFileW` / `ReadFile` / `WriteFile` / `SetCommState`（DCB 設
baud/8N1）/ `SetCommTimeouts` / `CloseHandle`）開 COM port，
真實 COM 來源（`--tty COM3`）與虛擬端（`--virtual-com COM10`）都走這條路。

1. 安裝 [com0com](https://com0com.sourceforge.net/)（簽章版安裝程式；
   需管理員權限，裝完可能要重開機）。這是一次性驅動步驟。
2. 建立一對虛擬 COM，例如 `COM10 <-> COM11`：
   - 用 com0com 附的 setup GUI 新增 pair 並改名，或
   - 命令列（管理員）：`setupc.exe install PortName=COM10 PortName=COM11`
   - 選沒被占用的號碼；`COM10` 以上 bridge 會自動用 `\\.\COM10` 路徑開。
3. 跑 bridge 佔一端：`python hgcs_bridge.py --web`（界面填虛擬 COM = COM10）
   或 `python hgcs_bridge.py --udp-listen 14540 --virtual-com COM10`。
4. HGCS 網頁按 Connect，在 Web Serial 選擇器選**另一端** `COM11`。

注意：同一端不能被兩個程式同時開（bridge 佔 COM10 時瀏覽器選 COM10 會失敗，
要選 COM11）；bridge 沒跑時 COM11 開得起來但不會有資料。

## 網頁端怎麼選虛擬裝置

1. 先啟動 bridge（web 界面按啟動，或上面任一 CLI 指令），
   確認 log 印出虛擬裝置路徑 / COM。
2. 用 Chrome / Edge 開 HGCS 網頁（Web Serial 需要 https 或 `localhost`）。
3. 按 Connect，在裝置選擇器選虛擬裝置
   （Windows：COM11；Linux/macOS：先看下方 ⚠️——`/tmp/ttyACM_HGCS`
   symlink 未實測且很可能列舉不到）。
4. 之後網頁 reload / 斷線重連都不用重啟 bridge：虛擬裝置在 bridge
   執行期間一直存在。

> ⚠️ **未實測、且很可能選不到**：`/tmp/ttyACM_HGCS` 這個 symlink
> **從未在 Chrome Web Serial 上實測過**。Linux Chromium 的序列裝置
> 列舉走 udev，只認 `/dev` 底下被 udev 標記的 tty 裝置
> （`/dev/ttyACM*`、`/dev/ttyUSB*` 等），**不會掃 `/tmp`**；把
> symlink 命名成 `ttyACM_...` 也不會讓它變成 udev tty。所以預期
> 它**不會出現在 Web Serial 選擇器**，這是目前已知的主要未解問題，
> 不是「應該可以」。macOS 上 PTY 是 `/dev/ttysNNN`，Chrome 是否
> 列舉同樣未實測。
>
> 替代路徑（都還需要真實 Chrome 驗證）：
>
> 1. **link 建到 `/dev` 底下**（需要 root，或 udev rule 授權一般
>    使用者在 `/dev` 建 link）：
>    ```sh
>    sudo python3 bridge/hgcs_bridge.py --udp-listen 14540 --link /dev/ttyACM_HGCS
>    ```
>    注意：即使在 `/dev`，它仍是 symlink 而非 udev 登錄的裝置，
>    Chromium 是否列舉仍未實測。
> 2. **直接用 PTY slave 路徑**：bridge log / `/api/status` 的
>    `slave_path` 是真正的 PTY（如 `/dev/pts/3`）。若選擇器列得出
>    它就直接選它；`/dev/pts/*` 同樣不是 udev tty，可能也列不到。
> 3. **socat 建 link 到 `/dev`**（一樣需要 `/dev` 寫入權限/root）：
>    ```sh
>    sudo socat PTY,link=/dev/ttyACM_HGCS,rawer,echo=0,mode=666 \
>      UDP-LISTEN:14540,reuseaddr,fork
>    ```
> 4. Windows 不受此問題影響：com0com 虛擬 COM 是真的裝置，
>    瀏覽器選另一端 COM（但 Windows 路徑本身亦未實測，見下方）。

## 權限（Linux）

- 開真實序列裝置（`--tty /dev/ttyUSB0`、`/dev/ttyACM0`）通常需要
  使用者在 `dialout` 群組：
  ```sh
  sudo usermod -aG dialout $USER   # 之後重新登入
  ```
- `/tmp/ttyACM_HGCS` 不需要特殊權限；`/dev/ttyACM_HGCS` 需要 root。
- UDP/TCP listen 預設綁 `0.0.0.0`（`--host` 可改）。在不可信網路上
  請用 `--udp-listen 127.0.0.1:14540` 之類的本機綁定，避免別人把
  資料灌進你的地面站、或收到飛控遙測。

## 程式介面（給 scripts 用）

既有公開 API 保持相容：

```python
from hgcs_bridge import SourceConfig, VirtualTtyBridge

bridge = VirtualTtyBridge(
    SourceConfig.udp_listen(14540, host="127.0.0.1"),
    link_path="/tmp/ttyACM_HGCS",          # Linux/macOS
    # virtual_com="COM10",                 # Windows 改用這個
)
bridge.start()
print(bridge.stats)   # bytes_source_to_pty / bytes_pty_to_source 等
bridge.stop()
```

`SourceConfig` 工廠：`udp_listen` / `udp_connect` / `tcp_connect` /
`tcp_listen` / `tty`。`stats` 另有平台中立別名
`bytes_source_to_virtual` / `bytes_virtual_to_source`、`virtual_device`、
`virtual_com`、`source_port`、`running`。Web 界面另外公開
`BridgeController` / `make_web_server` / `run_web`（`run_gui` 為相容別名）。

## 替代方案：socat（Linux/macOS）

機器上有 socat 時，一行也能做類似的事（但沒有界面、計數與自動重連）：

```sh
socat PTY,link=/tmp/ttyACM_HGCS,rawer,echo=0 UDP-LISTEN:14540,reuseaddr,fork
socat PTY,link=/tmp/ttyACM_HGCS,rawer,echo=0 TCP:127.0.0.1:5760
```

## 測試

```sh
python3 bridge/tests/test_bridge.py
```

本機 loopback 自動化測試（UDP listen/connect、TCP connect/listen、
TCP 斷線重連、TTY 假裝置、64 KiB 隨機分段雙向不遺失、stop 清 symlink、
stats 計數、web 界面 API 全流程、CSRF simple-request PoC 阻擋、
壞欄位型別/`port: null` 回 400、負/過大 Content-Length、IPv6
`::1` 四種模式 roundtrip、Windows ctypes 結構檢查），
全部有 timeout 防卡死，結尾印 `PASS=/FAIL=` 計數。
（`python3 -m unittest discover -s bridge/tests -v` 亦可。）

## 未驗證清單（誠實標記）

- **Windows Win32 serial 路徑未在真實 Windows 實測**：開發機是 Linux。
  `WindowsSerialPort` 的 DCB/COMMTIMEOUTS 結構定義與呼叫順序依 MSDN，
  測試只做語法/結構檢查（import 不爆、DCB 28 bytes、欄位齊全、
  非 Windows 呼叫 `open()` 明確報錯）。com0com pair 上的實際雙向轉發、
  真實 COM 數傳、瀏覽器選 COM11，都需要 Windows 實機驗證。
- **macOS PTY 未實測**：與 Linux 共用同一份 PTY/termios 程式碼，
  但沒有在 macOS 上跑過；Chrome 在 macOS 是否列舉 PTY 亦未確認。
- **Chrome Web Serial 是否列舉 `/tmp` symlink 未實機驗證，且預期
  列舉不到**（Linux Chromium 走 udev、不掃 `/tmp`；見上方 ⚠️ 與
  替代路徑）。`/dev` symlink / PTY slave 路徑 / socat link 同樣
  未在真實 Chrome 驗證。
- **Windows non-blocking TCP connect 完成判定未實測**：已改為
  `select()` 等 writable/exceptional 後才查 `SO_ERROR`（Winsock 在
  握手完成前 `SO_ERROR == 0`，舊寫法會誤判已連線），並認
  `WSAEWOULDBLOCK` 等 Winsock 錯誤碼；但只有假 socket 單元測試 +
  結構檢查，沒在真實 Windows 跑過。`kernel32` 改
  `WinDLL(..., use_last_error=True)` 亦同：結構檢查而已。
- Windows 轉發迴圈是 poll 式（serial read 短 timeout + nonblocking socket），
  延遲/吞吐未量測；Linux/macOS 走 selector 事件迴圈。

## 故障排除

| 症狀 | 可能原因 / 處理 |
|---|---|
| `... already exists; refusing to hijack` | link 路徑已有檔案/裝置。確認沒有另一個 bridge 在跑，刪掉殘留 symlink 或換 `--link`。崩潰殘留的 stale symlink 會自動取代。 |
| `Address already in use` | UDP/TCP port 被占用（SITL 或舊 bridge）。換 port 或先停掉占用者（`ss -lunp` / `ss -ltnp` 查）。 |
| 網頁選擇器看不到虛擬裝置 | 見上方 ⚠️：試 `--link /dev/ttyACM_HGCS`（sudo）；確認用 Chrome/Edge 且是 https/localhost；確認 bridge 還在跑。Windows 確認 com0com pair 存在且選的是另一端。 |
| Windows 開 COM 失敗（Access denied / 找不到） | com0com pair 沒建、號碼打錯、或該端已被別的程式（瀏覽器/舊 bridge）占用。bridge 佔一端、瀏覽器選另一端。 |
| 連上了但沒資料（UDP） | listen/connect 方向搞反：SITL 主動送到 14540 用 `--udp-listen 14540`；SITL 等 GCS 連過去用 `--udp-connect`。UDP listen 模式下 bridge 要先收到一個 datagram 才知道回送位址。 |
| 連上了但沒資料（TTY） | baud 不對（數傳常見 57600 / 115200）、裝置路徑不對（Linux `ls /dev/ttyUSB* /dev/ttyACM*`；Windows 裝置管理員看 COM 號）、沒權限（dialout 群組）。 |
| TCP 一直重連 | 對方還沒起來或 port 不對；log 會印重連訊息，SITL 起來後會自動接上，不用重啟 bridge。 |
| web 界面打不開 | port 被占用換 `--web-port`；確認 bridge 程序還在跑；界面預設只綁 127.0.0.1，要從別台連需 `--web-host`（注意安全）。 |
| `UDP sendto() not permitted; using connected send()` | 某些 sandbox 環境擋 `sendto` syscall；bridge 自動改用 connected UDP。副作用：該 socket 之後只收目前 peer 的資料，peer 換位址需重啟 bridge。正常 Linux/macOS 不會發生。 |
| 資料有進沒出 / dropped 增加 | 看 web 界面或結束時印的計數：dropped 增加代表緩衝溢位（網頁沒在讀）或 UDP 尚無 peer。 |
