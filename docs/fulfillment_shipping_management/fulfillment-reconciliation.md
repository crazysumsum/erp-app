# 出貨和沖銷唯讀對帳

這是 TASK-044／NFR-012 的運維命令列工具。**SALES_QUANTITY 未覆蓋，仍按 05 卡人手核對**。首期每日檢查卡 A 的七項核對中，工具負責以下六項。沒有排程、修復或業務 API。

## 執行

在完整專案根目錄執行 `node server/scripts/reconcileFulfillment.js 2027-01-04`，日期改為要查的香港日。一次查一天，從當天零時起至翌日零時前。當天尚未結束時結果只反映當前快照。日界附近仍可能有未提交的交易，交接時保留 05 卡的 15 分鐘重疊核對，必要時重查前一天。

由獲授權的 IT 人員在獨立程序注入以下環境設定，不載入應用程式的 .env，不把密碼寫入命令列或檢查紀錄。

- 明確設定 `APP_TIME_ZONE=Asia/Hong_Kong`。暫用純函數模組 `client/src/framework/time/businessDay.js`，待伺服器統一日界函數落地後替換。日期不合法、時區缺漏或不符均拒絕執行。
- 指定既有唯讀帳號 `DB_USER=erp_recon`、`DB_PASSWORD`、`DB_NAME` 及 `DB_HOST`、適用的 `DB_PORT` 或 `DB_SOCKET_PATH`。沿用部署要求的 `DB_SSL_ENABLED`、`DB_SSL_CA` 和憑證驗證，禁止用應用程式帳號或管理員代替。
- 每次使用獨立連線，單一 REPEATABLE READ 唯讀一致快照。兩個方向各按主鍵遞增，每批最多 100 個來源 ID。每條查詢的 MySQL 提示為 30 秒，另有原查詢時限及整筆交易最多 20 秒的較短約束。讀取失敗或超時即棄用連線，不發布部分結果。

## 與 05 卡 SQL A 的對應

| 差異代碼 | 檢查 |
| --- | --- |
| SHIPMENT_HEADER | 已出貨時間、確認事件、行數或已沖銷單的沖銷記錄不符 |
| ISSUE_QUANTITY | 每行出貨數量與發出明細合計不符 |
| ISSUE_SOURCE | 缺少庫存異動、操作或 Claim，或原事件、來源、方向、庫位、批號、預留、分配、數量及完成結果不符 |
| REVERSE_QUANTITY | 已沖銷單未全數沖回，或其他狀態出現已沖回量 |
| REVERSE_SOURCE | 缺漏或多出沖銷明細，或回補異動與原發出、來源及完成結果不符 |
| UNLINKED_OR_DUPLICATE_MOVEMENT | 從履約出貨的庫存發出及回補異動反查，找不到對應明細或單據狀態不符 |

前五項按出貨單最後業務更新時間選取 SHIPPED、REVERSING、REVERSED，反查按異動過帳時間選取。配對沿用 SQL A，允許同一行多筆合法明細，批號及可空識別以 NULL 安全比較。讀取範圍限於 shipments、shipment_lines、shipment_issue_details、shipment_reversals、shipment_reversal_details、fulfillment_allocations 及已核准的 inventory_movements 14 欄和 inventory_operation_requests 9 欄。禁止其他模組匯入報表 SQL。產品查詢必須另走 Inventory 介面。

與卡 A 的範圍差別為固定香港日、按 ID 分批、統計所有差異並最多列出 100 筆樣例。第七項需要 Sales 資料，超出此次跨模組授權，工具不讀取 Sales 表。原卡的 SO 數量比較及異常交接程序繼續保留。

## 結果

- 結束碼 0 表示六項已完成且無差異。核對 `shipments` 和 `movements` 的範圍筆數，兩者皆零時要確認日期及環境。
- 結束碼 2 表示有差異。`differences` 是差異總筆數，`examples` 只含固定代碼、內部 ID 和預期／實際數量。如總數超過樣例數，按 05 卡處理餘下差異。交由責任人查證，勿自行改庫、補發或沖銷。
- 結束碼 1 表示未完成，標準錯誤報 `RECONCILIATION_INCOMPLETE`。先查環境、連線和時限，保留人工核對，不得視為零差異。
