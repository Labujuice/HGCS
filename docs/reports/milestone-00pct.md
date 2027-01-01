# 里程碑 0% (基準) — 2026-12-31 19:29 CST

- Branch: `feat/qgc-parity-all-frontend` (本地, 未 push)
- Issue: `docs/ISSUE-qgc-parity.md`; 計分表: `docs/QGC_PARITY_SCORECARD.md` (80 項)
- 基準驗證: `npm install` + `npm run build` 通過 (tsc + vite, dist 418.78 kB JS);
  headless Chromium 開 dist 首頁可載入, 顯示 Not Connected / OFFLINE
  (舊架構需 Python Gateway 才有遙測; 地圖圖磚在 headless 未載入, 畫面近黑)。
- 截圖: `milestone-00pct-baseline.png`
- 計分: 0/80 = 0%。舊功能未經本輪測試, 依規則不計分。
- 下一步: 全前端 MAVLink 堆疊 + Web Serial/虛擬 ttyACM bridge + Mock,
  每 5-10% 附截圖與報告; 測試未過不計分。
