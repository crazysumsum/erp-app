# FR-114～116 排隊匯出交付與上線後准入清單

2026-12-17，基準 `4a007c78`。表結構依 `f7f5f206` 的[簽核稿](queued_order_export_table.md)，操作依[驗收設計](queued_order_export_flow.md)。兩份設計保留簽核時版本。限分支交付，正式上線後才安排審查合併及 CI 准入。清單本身不授予准入。

## 部署與行為

- 先套用 0144，核對 schema，再啟用程式。勿與長交易同時建表。鎖等待上限 10 秒，失敗後先確認鎖及實際建表結果。停用時保留工作表及紀錄。
- 所有工作節點須共用私有 `server/storage/sales-exports`，同一服務帳號，資料夾 0700、成品 0600，不能由靜態站台提供。叢集工作 `sales.exportWorker` 每 5 秒領一筆，排程逾時 30 秒，工作租約 60 秒。產生 CSV 時為同一 REPEATABLE READ 交易，只有 SELECT，每批最多 500 張。發布前另開短交易重驗申請人、租約、條件與雜湊。
- 只有本人持有 `sales.view` 可申請及下載。未完成頁另存 `filters.outstanding=true`，可與 `view=mine` 並用。限 ACTIVE。工作頁可見時每 2 秒更新有未完成項目的當頁。斷線後在原對話框重試會沿用事件及已套用條件。離開後可從工作頁核對已成立的工作。
- 下載期限固定為完成後七日，依資料庫時鐘計算。每日 `sales.fileRetention` 最多清理 50 份到期成品。失敗時保留路徑，檢查 `sales.export_retention_failed`。提交結果不明且無法鎖讀時保留檔案，逾期接手時才清理前一個憑證的檔案。下載稽核只表示已準備交付。
- 既有報表即時 CSV 不變。未驗證容量、效能、正式共享儲存或多節點部署。250,000 張為預設限制，不能據此推定達標。此分支不增加容量案例，後續非功能工作由 Sales 在 UAT 後另依核准程序處理。

## 既有功能入口新增 13 案

以下為一次本機功能驗證的實測。單 worker、合成資料、無新增 CI job 或排程。工時不代表 CI 預估。新增後須交 PM 及 CI 管理員按合併候選重新核對。

| 測試檔 | 案例 | 耗時 |
| --- | --- | ---: |
| salesQueuedExport.integration.test.js | FR-114 migration re-entry restores session locks and enforces both JSON byte boundaries | 1121.560 ms |
| salesQueuedExport.integration.test.js | FR-114/115 export replays once and matches all active views, exact amounts, CSV safety and private download | 773.100 ms |
| salesQueuedExport.integration.test.js | FR-116 expired attempts can be reclaimed but invalid filters, revoked permission and excess rows cannot publish | 695.130 ms |
| salesQueuedExport.integration.test.js | FR-115 rechecks ownership, rejects symlinks and withholds files on failed download audit | 707.178 ms |
| salesQueuedExport.integration.test.js | FR-116 publish acknowledgement loss keeps the committed file and only one completion | 707.233 ms |
| salesQueuedExport.integration.test.js | FR-114 stable equal sort values span batches, with no totals for mixed units | 656.213 ms |
| salesQueuedExport.integration.test.js | FR-116 unknown publication and unsettled read retain the attempt for safe takeover | 674.241 ms |
| SalesExportApi.test.js | TC-045 Export job list accepts bounded pages and never accepts an owner override | 1.128 ms |
| SalesExportApi.test.js | TC-045 Export HTTP handlers use view permission and create always declares202 | 0.092 ms |
| SalesExportApi.test.js | TC-045 Export contracts close filter and safe summary boundaries | 0.115 ms |
| SalesExportApi.test.js | TC-045 Export operation identity contains only id and cannot masquerade as a document | 0.107 ms |
| SalesExportApi.test.js | FR-114 only admits active list filters, with an independent outstanding constraint | 0.278 ms |
| sales-active-inquiry.spec.js | FR-114/116 viewer queues applied outstanding filters, retries offline and downloads before expiry | 3.7 s |

伺服器 9 個受影響測試檔合計 45 通過，0 失敗，0 跳過，16.94 秒。前端訂單讀取 12 通過，0.88 秒。真實 Chromium 查詢與匯出 2 通過，8.4 秒。前端建置及變更檔 ESLint 通過。私有 MySQL 26.7.0 已核對空庫及既有 0141 升級，新表 0 列，既有庫 6 筆稽核資料保留。測試以連線包裝模擬 metadata 不符及提交確認遺失，不破壞實際結構。

初次功能測試將 BIGINT 基本數量誤當六位小數，已改為整數並逐欄核對列表。離線提示的兩層 alert 造成定位衝突，改驗對話框內提示文字。最終瀏覽器無非預期網路或主控台錯誤。Node 下載路徑在共用 `framework/http/fileResponse.js` 的 pipeline 出現 `MaxListenersExceededWarning`，既有匯入下載亦可見同類警告，留交框架覆核。建置有 chunk 大小提示。
