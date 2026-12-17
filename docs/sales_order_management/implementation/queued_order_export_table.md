# FR-114～116｜訂單列表匯出工作表簽核稿

**待簽核：只新增 `sales_export_jobs` 一張空表。** 2026-12-17 已決定所有銷售訂單列表匯出排隊、完成後可下載 7 日。本稿以 `4a007c78`（0141）為基準，表結構仍待單獨核准。沒有 migration、角色或權限變更。

每次申請保留一筆工作，讓使用者離開頁面後能查進度，也讓另一台伺服器在中斷後接手。CSV 放私有共享目錄，資料庫只記工作及相對路徑。現有「銷售報表」明細 CSV、匯入結果及歸檔不在本次範圍。

## 欄位與預設值

MySQL InnoDB，預設 `utf8mb4 / utf8mb4_unicode_ci`。標示 ASCII 的欄位用 `ascii_bin`。時間一律為 Unix 毫秒。「無」代表沒有預設值，新增時必須指定。空字串與 NULL 分開處理。

| 欄位 | 型別 | 可空 | 預設 | 用途 |
| --- | --- | --- | --- | --- |
| `id` | BIGINT UNSIGNED | 否 | 自動遞增 | 工作編號。 |
| `scope` | VARCHAR(20) ASCII | 否 | 無 | 本次只接受 ACTIVE，避免誤讀其他來源。 |
| `filters` | JSON | 否 | 無 | 申請時的列表視圖、有效篩選、排序及方向，排除分頁、身分及憑證。 |
| `filters_hash` | CHAR(64) ASCII | 否 | 無 | 正規化範圍與條件的 SHA-256 小寫十六進位摘要，用於核對及稽核。 |
| `status` | VARCHAR(20) ASCII | 否 | 無 | 申請時明寫 QUEUED，後續狀態見下。 |
| `row_count` | BIGINT UNSIGNED | 否 | 0 | 成功輸出的訂單數，不含表頭。零筆也可完成。 |
| `file_path` | VARCHAR(500) | 否 | 空字串 | 只在完成時記錄伺服器產生的成品相對路徑。刪檔後清空。 |
| `error_code` | VARCHAR(80) ASCII | 否 | 空字串 | 失敗時寫入安全分類碼，不保存原始例外。 |
| `lease_owner` | CHAR(36) ASCII | 是 | NULL | 每次領取工作的專用 UUID，防止舊執行者交付檔案。 |
| `lease_until` | BIGINT UNSIGNED | 是 | NULL | 本次領取的有效期限，逾期可接手。 |
| `created_by` | BIGINT UNSIGNED | 是 | NULL | 建立時必須取已驗證的使用者 ID。僅為容許帳號刪除後保留歷史而可空。 |
| `created_at` | BIGINT UNSIGNED | 否 | 無 | 申請時間及排隊次序。 |
| `started_at` | BIGINT UNSIGNED | 是 | NULL | 當次開始產檔的時間，接手重做時更新。 |
| `completed_at` | BIGINT UNSIGNED | 是 | NULL | 成功或失敗的終結時間，過期後保留。 |
| `expires_at` | BIGINT UNSIGNED | 是 | NULL | 成功完成時間加 604,800,000 毫秒，下載不延長。 |

## 索引與限制

全部採用 B-tree。除主鍵外均為非唯一索引，欄位依下列次序排列。

| 名稱 | 欄位 | 理由 |
| --- | --- | --- |
| PRIMARY | `id` | 單筆狀態與下載查找。 |
| `idx_sales_export_status` | `status, created_at, id` | 按申請時間及編號領取最早排隊工作。 |
| `idx_sales_export_actor` | `created_by, created_at, id` | 本人工作倒序分頁，亦支援使用者外鍵。 |
| `idx_sales_export_lease` | `status, lease_until, id` | 分批尋找逾期的 PROCESSING 工作，避免掃描全部歷史。 |
| `idx_sales_export_expiry` | `status, expires_at, id` | 按完成狀態及到期時間分批清檔。狀態等值在前，時間範圍在後。 |

- 外鍵 `fk_sales_export_jobs_created_by` 由 `created_by` 指向 `users.id`，刪除時 SET NULL，更新時 RESTRICT。失去擁有者即拒絕產檔及下載，不轉交其他人。沒有訂單外鍵、觸發器或跨模組寫入。
- CHECK `chk_sales_export_scope` 限 ACTIVE。`chk_sales_export_status` 限 QUEUED、PROCESSING、COMPLETED、FAILED、EXPIRED。
- CHECK `chk_sales_export_filters` 限 JSON 物件，MySQL 轉成 utf8mb4 文字後最多 16,384 位元組。服務先核對允許的欄位及大小，超限拒絕，不截斷。
- CHECK `chk_sales_export_lease` 要求 PROCESSING 同時具有領取人及期限，其餘狀態兩者均為 NULL。完成時間、七日期限、檔案可用性及狀態轉換由服務在交易內核對。
- 不把篩選摘要設成唯一鍵。同一條件在不同日期可合法重匯。沿用既有 `sales_operation_requests` 的唯一事件編號處理重送，不另建事件欄或去重表。

## 對現有資料及部署的影響

- 不改舊表結構、不掃描或回填訂單、不轉移歷史檔案。新工作開始後才增加資料列、索引寫入、操作與稽核紀錄及私人檔案。篩選可能含客戶搜尋字或外部單號，限制本人查閱，不把原值寫入日誌。
- 建表及建立外鍵會取得新表與 `users` 的 metadata lock，長交易可能令部署等待。選低峰時段，限制鎖等待，逾時停止並核查，不關外鍵檢查。正常建立空表無須重建 `users`。工作表與 CSV 佔用空間視匯出頻率及檔案大小而定。
- 核准後按當時主幹分配新 migration 編號。先建表，核對欄位、索引、外鍵及 CHECK，再啟用服務。已存在且完全相符才可重入，結構不同即停。MySQL DDL 獨立提交，回退時停新申請及執行者，保留表與紀錄，另安排到期清檔，不以刪表回退。
- 到期立即禁止新下載，私有成品每日清理。依既有設計，工作與稽核紀錄至少保留七年，備份另按政策管理。七日不代表備份副本同步清除。

**核准範圍**為上述 15 欄、主鍵、4 個非唯一索引、1 個外鍵及 4 個 CHECK。與[原設計 §4.17](../03_design_spec.md#417-sales_export_jobs)相比，本次限定 ACTIVE，另列接手索引及狀態優先的到期索引。日後支援 Archive 須另案審議。詳見[操作與驗收設計](queued_order_export_flow.md)。
