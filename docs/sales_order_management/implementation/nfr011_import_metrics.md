# Sales NFR-011 — CSV 匯入指標與告警

依 PM 08a74f42、設計 §12.4。適用首期 CSV 匯入，使用現有結構化日誌。此分支待上線後排期。沒有外部通知、新排程、權限或資料庫結構變更。正式啟用前維持 IT 每日人手檢查。

## 取樣及告警

沿用 `sales.importWorker` 的 cluster 排程（每兩秒有執行機會）。只在現有 worker 執行環境內、業務交易外查詢。每個執行程序首次執行即取樣，其後最少隔 60 秒，包括上次查詢失敗。只用記憶體節流，重啟或執行節點切換可能另取一筆，不能當作全叢集精確一次。無 worker 運行時沒有樣本，也不會發出工作停止告警。

每次一條唯讀 SELECT，查詢 timeout 設為 1,000 毫秒，沿用 worker 的中止訊號。使用 `sales_import_jobs` 狀態索引及 `sales_intake_orders` 的批次、狀態索引可支持的條件。只取 QUEUED／PROCESSING 且 confirmed_at 有值的批次，左連接同批次內 QUEUED／PROCESSING 的來源。CHANNEL 無批次，不計入。查詢不鎖行、不掃描 CSV 或 payload。逾時或讀取失敗發出 sales.import_metrics_unavailable，不當成零積壓，不改業務重試決定。

| 事件 | 判定與單位 |
| --- | --- |
| sales.import_queue | depth 為待處理及處理中的來源數，含退避待重試者。oldestAgeMs 從這些來源所屬批次最早確認時間算起，排除人手等候確認。沒有來源則兩者為零。 |
| sales.import_queue_overdue | 最老等待嚴格超過 10 分鐘時記 error，每次取樣至多一筆。 |
| sales.import_batch_overdue | 10,000 張來源單的標準批次，確認後嚴格超過 30 分鐘。取最老處理中批次，包含所有子單已完成但仍在產結果檔的批次，phase 為 active。批次終結的寫交易提交後另按 completed_at 減 confirmed_at 再判定一次，phase 為 completed。兩種事件不可相加作逾時批次數。 |

## 讀取計數

- sales.import_prechecked 在整批預檢完成提交後記 valid、invalid、duplicate。預檢有效數不等於成功建單數。
- sales.import_retries 在重新領取來源後記 retries，僅算領取前 attempt_count 大於零的 CSV 行程，每次重新領取計一次。首次領取、未重新領取的等待及同次提交結果重查均不計。
- sales.import_completed 於批次終結交易提交後記 accepted（批次收到的來源訂單總數，含無效及重複）、succeeded、failed、invalid、duplicate 及 durationMs。按時段加總終結批次的計數看吞吐，不再加預檢數。終結時計算的耗時包含排隊、處理及結果檔準備。
- 固定事件和數值欄位，不以客戶、SKU、帳號、檔名、外部訂單號或例外內容作標籤。日誌不作交易依據。程序在提交後中斷或日誌不可用時，從「批量匯入」及「匯入例外」核對實際結果。不得據缺少日誌重送。

## 上線後逐案准入清單（待 PM 彙整）

本機 Node 26、單 worker，隔離 MySQL 26.7.0、erp_user、binlog 開啟。新增案例均在 `server/test/sales/phase3/salesImportMetrics.test.js`。下表為本機單次功能測試耗時，非效能門檻。

| 變動 | 驗證項目 | 毫秒 |
| --- | --- | ---: |
| 新增 | 每分鐘節流及 10 分鐘嚴格邊界 | 1.200 |
| 新增 | 仍在收尾但沒有排隊來源的 30 分鐘邊界 | 0.121 |
| 新增 | 查詢失敗、節流、中止及不誤報零值 | 0.089 |
| 新增 | 預檢、重試計數及日誌失效隔離 | 0.106 |
| 新增 | 取樣之間終結的批次，以純計數檢查告警 | 0.097 |
| 新增 | 真庫一批三筆合成來源，按確認時間和狀態計數 | 18.313 |
| 補斷言 | `server/test/sales/phase3/SalesImportJob.test.js` TC-035，註冊執行環境及一次唯讀取樣 | 2.967 |

五個相關功能檔案 29 項及既有 TC-035／038 真庫指定 4 項全過，無失敗或略過。邊界用假時鐘或純數值，沒有建立 10,000 張單，未執行容量、效能或 CI。
