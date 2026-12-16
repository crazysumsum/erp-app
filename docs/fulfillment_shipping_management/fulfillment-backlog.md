# 出貨及沖銷積壓摘要

供 IT 值班人員按需查閱。這是 TASK-044／NFR-018 的兩項即時指標。首期每日檢查卡 B 仍負責查證原事件、租約和重試狀態。

## 執行

在專案根目錄以獨立程序執行 `node server/scripts/fulfillmentBacklog.js`。不接受參數，不載入應用程式的 .env。透過受控環境注入下列設定，不把密碼寫入命令列或交接紀錄。

- 指定 `DB_USER=erp_recon` 和目標 `DB_NAME`，使用既有唯讀帳號及其 `DB_PASSWORD`。
- 指定 `DB_HOST` 和適用的 `DB_PORT` 或本機 `DB_SOCKET_PATH`。依部署要求設定 `DB_SSL_ENABLED`、`DB_SSL_CA` 及憑證驗證。
- 僅查詢現行 `shipments` 的 `status` 和 `last_business_updated_at`。同一條 SELECT 以資料庫 UTC 時鐘及毫秒時間戳計算，查詢上限為 10 秒或較短的既有設定。沒有排程或資料寫入。

## 判讀

成功時結束碼為 0，標準輸出一行 JSON。以下為示例。

```json
{"SHIPPING":{"count":2,"oldestWaitMs":300000},"REVERSING":{"count":0,"oldestWaitMs":null}}
```

每個狀態的 `count` 包含所有處理中單據，未套用檢查卡的五分鐘提示門檻。`oldestWaitMs` 是距最早一筆最後業務更新的毫秒數。沒有積壓時為 `null`，剛進入狀態可為 0。積壓不代表失敗。依檢查卡 B 查證原事件，切勿重送或直接改庫。

設定、連線、查詢或時間資料異常時結束碼為 1，標準錯誤只報 `FULFILLMENT_BACKLOG_UNAVAILABLE`。此時積壓未知，先核對執行環境、唯讀連線和資料庫時鐘，再依檢查卡人工查證。
