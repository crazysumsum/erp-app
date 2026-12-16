# Sales CSV 匯入請求追蹤

依 PM f665e3e9，由 a9afd03f 獨立開發，僅供上線後排期。歷史稽核保持原樣。

## 追蹤方式

- `sales_import.prechecked` 從同批次的 `sales_import.uploaded` 取得上傳者的 request_id 及 correlation_id。
- `sales_order.created`、`sales_order.confirmed` 和 `sales_import.completed` 沿用該批次 `sales_import.confirmed` 的請求及關聯編號。來源訂單的 processing_event_id 及批次事件編號維持各自語義。重播原確認時不以重播請求覆蓋首次成功紀錄。
- 每次預檢完成、每張新建的 CSV 單及每次批次完成，各在既有交易中讀取一次。依 0076 的目標索引以 IMPORT_JOB、批次 ID、指定動作及 SUCCESS 查最多兩筆，不加鎖。僅採用唯一一筆且操作者相符的來源。沒有來源、歧義、帳號不符或格式異常保留空值。讀取發生資料庫錯誤時走原交易失敗流程。
- 只帶兩個追蹤欄位，不複製 IP、權限、使用者或單據內容。未更改 CHANNEL、外部鍵、庫存關聯、事件重播、結構或權限。查舊批次仍可用 event_id 對照。

## 上線後逐案准入清單（待 PM 彙整）

單 worker，本機 Node 26、隔離 MySQL 26.7.0、erp_user、binlog 開啟。時間為功能案例實測，非門檻。

| 新增案例 | 檔案 | 毫秒 |
| --- | --- | ---: |
| 上傳及確認追蹤分開，確認重播後保留原請求和事件 | `server/test/integration/salesImportPrecheck.integration.test.js` | 920.613 |
| 舊批次空追蹤仍可完成 | 同上 | 794.517 |
| 缺失、重複、格式不合或身分不符時不帶入追蹤 | `server/test/sales/phase3/salesImportCommands.test.js` | 0.132 |

原版的上傳追蹤對照失敗，修正後相關 8 檔 49 項及混合檔指定 9 項功能測試通過。混合檔須用 `npm test --workspace server --` 及功能案例名稱篩選，未跑效能、容量或 CI。
