# 出貨及沖銷的原事件核對

這是 NFR-021 的離線唯讀檢查。IT 值班人員按每日檢查卡 05 B 核對時使用。**進行中事件不在本檢查範圍，仍按 05 卡人工判斷**。工具只檢查狀態與關聯是否矛盾，無法判斷等待是否過久、重試是否耗盡或作業是否成功。

## 執行條件

在專案根目錄執行 `node server/scripts/fulfillmentRecoveryAlerts.js`。不接受參數，不載入應用程式的 .env。從受控環境注入 `DB_USER=erp_recon`、`DB_PASSWORD`、`DB_NAME`，以及 `DB_HOST` 和適用的 `DB_PORT` 或本機 `DB_SOCKET_PATH`。沿用部署規定的 `DB_SSL_ENABLED`、`DB_SSL_CA` 和憑證驗證。勿在命令列填寫密碼。

專用連線以單一 SELECT 讀取 shipments、shipment_reversals 及 fulfillment_operation_requests。查詢採用 MySQL 的 30 秒上限提示，客戶端以 20 秒、原交易時限和原查詢時限中最短者為準。工具不持有業務行鎖、不更新資料、不觸發重試，也不發送告警。

## 判讀

成功讀取後，標準輸出只有範圍提示及按代碼彙總的 `counts`。結束碼 0 表示未查到關聯矛盾，2 表示存在下列差異。同一事件可能在兩個方向各計一次，請勿把合計當成異常單據數。

| 代碼 | 判斷 |
| --- | --- |
| MISSING_EVENT | SHIPPING 或 REVERSING 出貨單找不到原事件 |
| EVENT_STATE_MISMATCH | 出貨單還在處理，原操作已結束或歸檔 |
| EVENT_LINK_MISMATCH | 原操作的類型、目標或關聯識別與出貨單不符 |
| OPERATION_DOCUMENT_MISMATCH | 從未歸檔的處理中出貨／沖銷事件反查，找不到正確目標、狀態、事件或關聯識別 |
| REVERSAL_LINK_MISMATCH | 出貨單正在沖銷，找不到匹配的處理中沖銷單 |
| REVERSAL_DOCUMENT_MISMATCH | 從處理中沖銷單反查，出貨單、狀態、事件或關聯識別不符 |

結束碼 1 及 `RECOVERY_CHECK_INCOMPLETE` 表示未完成，不能當作沒有差異。先核對環境及唯讀連線。遇到差異或未完成，依 05 卡 B 保留交接紀錄，查證原事件，勿直接改庫、重送出貨或另開沖銷。合法租約、退避等待及人工檢查的五分鐘提示不會單獨觸發上述差異。
