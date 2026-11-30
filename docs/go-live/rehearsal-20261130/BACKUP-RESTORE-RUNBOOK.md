# 備份及還原：可照做的步驟（演練版，2026-11-30）

依據：本目錄 `REPORT.md` 第 2 節的實測（main `f9738622`、MySQL 26.7.0、binlog 開啟）。尖括號內是部署負責人要換成正式值的地方。**這份文件不含任何密碼或金鑰**；帳號設定一律用 0600 的 `--defaults-extra-file`，不要把密碼寫在指令列。

## 0. 先決條件（部署時一次過）

1. MySQL 帳號（實測足夠）：
   ```sql
   -- migrate／還原用（擁有所有 trigger 的 DEFINER）
   CREATE USER 'erp_migrate'@'<app 主機>' IDENTIFIED BY '<另存>';
   GRANT ALL PRIVILEGES ON <庫名>.* TO 'erp_migrate'@'<app 主機>';
   -- 應用程式
   CREATE USER 'erp_app'@'<app 主機>' IDENTIFIED BY '<另存>';
   GRANT SELECT, INSERT, UPDATE, DELETE ON <庫名>.* TO 'erp_app'@'<app 主機>';
   -- 備份
   CREATE USER 'erp_backup'@'<備份主機>' IDENTIFIED BY '<另存>';
   GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES, EVENT ON <庫名>.* TO 'erp_backup'@'<備份主機>';
   -- 對帳（只讀）
   CREATE USER 'erp_ro'@'<對帳主機>' IDENTIFIED BY '<另存>';
   GRANT SELECT ON <庫名>.* TO 'erp_ro'@'<對帳主機>';
   SET PERSIST log_bin_trust_function_creators = 1;   -- binlog 開啟時 migrate 及還原都要
   ```
2. 金鑰另存（**不放進資料庫備份，也不放進同一個備份位置**）：`JWT_SECRET`、`SUPPLIER_BANK_*` 四項、`CUSTOMER_BANK_*` 四項。銀行金鑰遺失或錯配時系統照常啟動，但揭示銀行帳號回 500，資料無法讀回。
3. 共享儲存：整個 `server/storage` 是同一個 mount（含寫死路徑的 `sales-imports`、`uploads`）。

## 1. 備份（切換日「載入前」「簽認後」各一次；日常每日一次）

```sh
# 1. 資料庫（線上一致快照；不鎖表）
mysqldump --defaults-extra-file=<erp_backup.cnf> --single-transaction --routines --triggers --events \
  --hex-blob --no-tablespaces --set-gtid-purged=OFF --skip-masking-policies --default-character-set=utf8mb4 \
  <庫名> | gzip -6 > <備份目錄>/<日期>/db.sql.gz
# 用 PIPESTATUS／pipestatus 檢查 mysqldump 本身的結束碼，不是只看 gzip 的

# 2. 共享儲存（必須在資料庫之後做：資料庫指向的檔案這時一定已存在）
tar -czf <備份目錄>/<日期>/storage.tgz -C <共享 mount 的上一層> storage

# 3. 記錄：大小、檔案數、SHA-256
stat <檔案>; tar -tzf storage.tgz | grep -vc '/$'; shasum -a 256 db.sql.gz storage.tgz
```

注意：

- 不加 `--skip-masking-policies` 時，MySQL 26.7 的 mysqldump 會印「SELECT command denied … column_masking_policy」但結束碼仍是 0。本系統沒有 masking policy，加這個參數即可；監看腳本要同時看 stderr。
- 資料庫與檔案不是同一刻的快照：先 DB 後檔案時，最多多出幾個沒被引用的檔案（無害，系統的孤兒清理會處理）；反過來做則可能缺檔（下載回 500）。
- binlog 已開啟，可另外保留 binlog 作時間點還原（本次未演練）。

## 2. 還原（到新庫、新目錄）

```sh
# 1. 停所有 app 實例（整體停機）
# 2. 建新庫及權限（以 MySQL 管理員）
CREATE DATABASE <新庫> CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON <新庫>.* TO 'erp_migrate'@'<app 主機>';
GRANT SELECT, INSERT, UPDATE, DELETE ON <新庫>.* TO 'erp_app'@'<app 主機>';
# 3. 以 erp_migrate 還原（必須是 dump 內 DEFINER 的同一帳號）
gunzip -c db.sql.gz | mysql --defaults-extra-file=<erp_migrate.cnf> <新庫>
# 4. 還原檔案到新的共享目錄，權限 0700、與 app 同一 uid
tar -xzf storage.tgz -C <新 mount 的上一層>
# 5. app 環境：DB_NAME=<新庫>；全部 *_ROOT／ITEM_* 指向新目錄；金鑰用原來那組（另存的）
# 6. 用同一版本的程式啟動一台，先不開放用戶
```

失敗時的樣子：

- 用其他帳號（非 DEFINER、沒有 SUPER／SET_ANY_DEFINER）還原：第一個 trigger 就失敗（ERROR 1227），**留下半個庫**。要 DROP 後重來。
- 目標 MySQL 沒有 `erp_migrate@<同一主機>` 帳號：同上。若一定要換帳號，先把 dump 內的 `DEFINER=` 改成目標帳號再還原。

## 3. 還原後的核對（全部通過才開放）

1. `GET /api/v1/health` → `database: connected`。
2. 以只讀帳號跑 `recon.sql`：第一部分全部 0 列；與備份時（或簽核時）的輸出 `diff`，應完全相同。
3. 用一個帳號登入（設備綁定隨庫還原，不用重新核准）；若 `JWT_SECRET` 換了，所有人要重新登入。
4. 下載一張 SKU 圖片、一個匯入結果檔、一個客戶匯出檔：要 200，不是 500。
5. 揭示一個供應商銀行帳號（要密碼及原因，會留稽核記錄）：要 200。回 500 代表銀行金鑰不對。
6. 應收、應付帳齡的合計與簽核表相同。
