# 指定香港出貨日的單據張數

NFR-018 的離線摘要，供 IT 使用既有唯讀帳號按需查閱。在完整專案根目錄執行 `node server/scripts/fulfillmentShipmentDayCounts.js 2027-01-04`，將參數換成要查的香港日期。

由受控環境注入 `APP_TIME_ZONE=Asia/Hong_Kong`、`DB_USER=erp_recon`、`DB_PASSWORD`、`DB_NAME` 和 `DB_HOST`、適用的 `DB_PORT` 或本機 `DB_SOCKET_PATH`。依部署規定設定 `DB_SSL_ENABLED`、`DB_SSL_CA` 及憑證驗證。不讀應用程式的 .env，勿把密碼放在命令列。

成功時結束碼 0，標準輸出一行 JSON。以下為示例。

```json
{"shipmentDate":"2027-01-04","SHIPPED":2,"REVERSED":1}
```

- 與出貨單列表使用相同的 `shipments.shipment_date`。以香港業務日工具驗證日期，只計現行表內符合該出貨日的單據張數，每張計一次。不加總行數、SKU 或貨品件數。
- `SHIPPED` 和 `REVERSED` 分別代表查詢當下的已出貨、已沖銷。後來才沖銷的單仍歸原出貨日，因此重查歷史日期的結果可能改變。沖銷中的 `REVERSING` 及其他狀態均不計入。
- 成功但無符合單據時兩項皆為 0。日期、時區、連線或查詢失敗時結束碼 1，只回報 `SHIPMENT_DAY_COUNTS_UNAVAILABLE`，不可當作零張。

獨立連線只執行一條 SELECT，客戶端查詢期限取既有查詢、交易和 20 秒上限中的最短者。沒有排程、寫入或重試。這項摘要不取代 05 卡的庫存異動及 Sales 數量核對。
