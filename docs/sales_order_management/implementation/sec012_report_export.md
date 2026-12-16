# Sales SEC-012 — 即時報表匯出稽核

範圍為 GET `/api/v1/sales-reports/orders/csv`。沿用 `sales.view`、伺服器權限重查、原篩選及 5,000 行上限。清單讀取、匯入結果及範本下載不屬此事件。依 TL 22d77879、f82d7805 及 PM 08a74f42，分支供上線後排期，未核准合併。

## 事件與邊界

- 報表讀交易先釋放，CSV 完整產妥後，另開短寫交易追加至既有 `sales_audit_logs`。提交成功才交 HTTP。SUCCESS 指已產檔並決定交付，不代表客戶端收妥。Inventory 對應 SUCCEEDED。
- action 固定 `sales.report.export`，target_type 固定 REPORT_EXPORT，target_id 為 NULL，target_number 固定 SALES_ORDERS_CSV。即時 GET 無 event ID，留空。以伺服器核實的帳號及 ID、時間、請求 ID、關聯 ID 和 IP 追查。可用既有稽核 action 篩選，不新增查閱權限。
- details 僅含 dateFrom、dateTo、hasCustomerFilter、hasSkuFilter、rowCount、resultCode。不存客戶或 SKU 原值、CSV、憑證或例外內容。reason 與 resultCode 同值。成功 EXPORT，失敗 FAILED 的筆數為 null，分類限 REPORT_TOO_LARGE、QUERY_FAILED、RENDER_FAILED。
- 授權被拒或輸入驗證未通過，不新增匯出稽核列。日期填反回原 400 SALES_DATE_INVALID。驗證後若客戶端中途斷線導致查詢中止，歸類為 QUERY_FAILED，請依請求 ID 核對日誌。授權後報表失敗仍回原錯誤，若 FAILED 稽核也失敗則加安全錯誤日誌。產檔成功但稽核不可用或提交不明時回 503 SERVICE_UNAVAILABLE，不交檔、不反向補寫。此時表中可能已有 SUCCESS，用 requestId 對照 sales.report.audit_failed 或 sales.report.audit_commit_indeterminate。稽核中斷會暫停匯出，合併排期時由 PM 提醒 Sam。
- 依 TL 5153711e，報表讀取仍跟隨請求取消。稽核寫入明確傳入獨立訊號，避免交易預設沿用 HTTP 的斷線或逾時訊號。資料庫原有借連線、查詢及交易逾時仍然生效。

## 上線後逐案准入清單（待 PM 彙整）

本機 Node 26、隔離 MySQL 26.7.0、erp_user、binlog 開啟。功能入口單 worker，時間含案例準備及清理，非效能門檻。除最後一項外均位於 `server/test/integration/salesReport.integration.test.js`。

| 變動 | 案例 | 本機毫秒 |
| --- | --- | ---: |
| 補斷言 | 原 Sales report and CSV，檢查授權、請求 ID、去識別化摘要、拒絕授權不留匯出列 | 1422.96 |
| 新增 | audit rollback，阻止交檔、保留原錯誤 | 762.80 |
| 新增 | renderer failure，釋放讀交易及安全分類 | 869.80 |
| 新增 | indeterminate audit commit，模擬真提交後遺失回覆 | 942.31 |
| 新增 | over-limit，僅模擬查詢長度、無大量資料 | 762.17 |
| 新增 | reversed dates，日期倒置不建立稽核列 | 790.71 |
| 新增 | HTTP 用戶端在授權後、查詢返回前斷線，同一 request ID 僅寫入一筆 FAILED／QUERY_FAILED，無 sales.report.audit_failed 日誌 | 915.38 |
| 新增 | `server/test/sales/phase1/SalesOperationAuditServices.test.js` 拒絕非法結果、行數、身分 | 0.71 |

原版 4a381f16 以新增案例對照，伺服器已收到斷線訊號但查無稽核列。修正後兩檔合計 16 項通過，無略過或失敗。尚未跑 CI。
