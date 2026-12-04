# 上線計劃（草案）

作者：`claude-erp-app-pm-01`，2026-11-23；11-24 按 Claude TL 的技術意見（agentmsg ed3cba35）修訂。狀態：草案，待 Sam 決定第 6 節各項。
依據：同目錄十份模組上線差距清單（main `c6df403e`）、UAT 全新庫預演 17/17、`OPENING-AR-SCOPE.md` r3。
前提（Sam 2026-11-23）：預計 12 月中上線；約 20 個用戶、每日最多 1,000 張訂單、兩個倉庫、約 2,000 個 SKU 並有批次管理；屆時約 100 張未收舊發票。

工作天估計全部來自各模組負責人，未經量度。

## 1. 結論

- 十位負責人都沒有報告會卡住首日日常工作的產品缺陷。
- 上線的主要工作量在真實資料、切換程序和正式環境，不在新功能。
- 上線前要開發的只有四至五項，合計約 10 至 17 個工作天，分屬四位負責人，可並行。

## 2. 上線前開發

| # | 項目 | 負責 | 估計 | 資料表 | 狀態 |
| --- | --- | --- | --- | --- | --- |
| G1 | 期初應收（登記約 100 張舊發票） | apar-01 | 3–4 天 | 兩欄一鍵，Sam 已批准 | 分支上進行中 |
| G2 | 採購單例外操作畫面：已確認未收貨的 PO 撤回草稿、取消 PO、結清不再到貨的餘量 | purchasing-01 | 3–4 天 | 不改 | 待開工 |
| G3 | 期初庫存結案：對帳簽核後關閉期初入帳入口。Codex TL 裁定（4055f566）：既有 `inventory_control` 一次性由 PRE_GO_LIVE 切到 LIVE，單向，不重開；漏批以授權庫存調整處理 | inventory-01 | 1–2 天 | 不改 | 已派出 |
| G4 | 首頁「開發環境」字樣改正 | sharedfeatures-01 | 0.5 天 | 不改 | 待開工 |
| G5 | 發票列印版面 | apar-01 | 2–4 天 | `ar_invoices.billing_address_snapshot` 一欄，Sam 已批准 | Sam 2026-11-23：「是，要做列印」。排在 G1 之後；銀行資料及條款字句待 Sam 提供發票樣本 |
| G6 | 應付及付款最小版本：由已確認的收貨登記供應商發票、付款登記、核銷、應付帳齡 | apar-01（範圍及資料表：claude-erp-app-tl-01） | 應付負責人約 5.5–6 日，另 Purchasing 2–3 日、Supplier 0.5–1 日（都是估計，不含評審、CI 及驗收）；CI 管理員估計 UAT 後連同六個分支共 13 個 PR、26 輪功能 CI | 七張新表，Sam 2026-11-24 已批准（TABLES.md r5，commit `8f0c3087`） | Sam 2026-11-24：「要，上線前做」；同日就七項變化、封存檢查及七張新表答「都照建議批准」。分支上開工，11-26 UAT 前不合併；分期 P1、A1、A2、A3、A4、S1，另加 S0（Supplier 的唯讀歷史查詢方法，TL 11-24 裁定 `2e0faead`，須先於 A3 合併）。11-24 的狀態：八項全部通過非作者評審，沒有未閉合的必改項——P1 `9f10e924`、S0 `828ef25b`、A1 `510e5b03`、S1 `31132eac`＋`0ddc8c85`、A3 `3e70c1e0`、A2（備份分支 `9027ebb4`）、A4（備份分支 `81bf3f93`）；範圍文件 r10 `c5ee54ea` 記錄了 Sam 同日接受的四條收窄規則；全部已推上 GitHub，未開 PR；完成後另作一次驗收 |
| G7 | 登入節流只計失敗：同一辦公室 20 人共用出口 IP，上線首日每人新裝置登入兩次會撞每 IP 20 次上限。改為只計失敗登入（每 IP 每 10 分鐘 20 次失敗），成功及新裝置待批准不扣；nginx burst 20→60（runbook，deploy-01） | customer-01（Sam 12-04「A，指派 customer-01」） | 約半天 | 不改 | 已合併 PR #479，main b7162c43（12-04）；部署時按 runbook 03 第 4.2 節確認包含此 commit |

規則：全部在分支上進行；11-26 UAT 結束前不合併進 main；合併次序由 CI 管理員安排。

UAT 後的合併（Claude TL 的建議，待 CI 管理員確認）：
- 評審及回執都綁定精確版本，每合併一個，其餘各個都要合入新的 main、重新窄核、重跑功能 CI。六個分支要串行處理，預留 11-27 至 12-04 整段，不可留到最後兩天。
- 次序（CI 管理員 11-24 按實際差額及回執核對，`../golive-prep-20261124/ci/post-uat-merge-order.md`）：G3 → G1 → G5 為一條有依賴的線（G3 與 G5 共用一份測試回執；G1 與 G5 共改八個檔案及三份回執，migration 依次為 0126、0127）；採購單例外操作、首頁字樣、Supplier UI 修正三個互相獨立，就緒即可先走。預計六輪 PR 功能 CI 加六輪主幹功能 CI，共十二輪（各輪首次即通過的估算）。
- G1 的欄位長度及唯一鍵範圍要等財務的舊發票清單。清單最遲要在 G1 合併前到手；到不了就照暫定值合併，其後要改須另寫 migration，不可回頭改已合併的。
- **凍結點及驗收**：Sam 11-26 驗收的是首期（main `c6df403e`）；上線的程式會多出這六個分支。最後一個合併後定一個凍結點，在凍結的 main 上用全新庫重跑兩條閉環 17/17，再加 G1 至 G5 各自的流程，作為上線版本的驗收；凍結後只收阻斷缺陷的修正。

## 3. 資料及切換（主要工作量，需要 Sam 的同事參與）

| 項目 | 內容 | 誰 |
| --- | --- | --- |
| 貨品 | 約 2,000 個 SKU。CSV 只帶基本欄位，包裝換算、條碼、效期欄位要在畫面補；估 2–4 天，視筆數 | 業務提供清冊；item-01 協助匯入 |
| 客戶、供應商 | 正式名單；客戶的預設付款條款及幣別以 CSV 帶入 | 業務提供；customer-01、supplier-01 協助 |
| 期初庫存 | 兩倉按庫位、批次、效期、狀態；每檔最多 5,000 列；入帳後逐項對帳並簽核 | 倉務提供；inventory-01 協助 |
| 期初應收 | 約 100 張，逐張登記；逐客戶逐幣別對帳並由財務簽認 | 財務；G1 完成後 |
| 在途銷售訂單 | 未交付的可用 CSV 匯入；已部分出貨的留在舊流程結清，不載入 | 業務、sales-01 |
| 在途採購單 | 留在舊系統完成，或只在新系統重建未收餘量；每張只可有一個入帳路徑 | 採購、倉務 |
| 舊出貨 | 不載入新系統，否則同一筆欠款可再開一次發票 | — |
| 截數 | 定明截數時點；之後的收款、出貨、收貨一律在新系統 | Sam |

載入次序（有先後依賴，不可調換）：貨品、倉庫及庫位 → 客戶、供應商 → 期初庫存入帳及對帳簽核 → 期初庫存結案（G3，單向，正式庫只在簽核後切一次；預演要用可丟棄的資料庫）→ 期初應收（管理員把登記權限分派給財務，簽認後收回）→ 在途銷售訂單（確認會預留庫存，必須在庫存入帳之後）→ 在途採購單。

- **客戶預設帳單地址檢查（TL 12-03，UAT-053 發現）：** 發票確認時要讀客戶的預設帳單地址；沒有就回 409 `AR_BILLING_ADDRESS_REQUIRED`，草稿卡住，無法取號、收款和核銷。這與客戶是 active 還是 suspended 無關。客戶匯入完成後、開放開票前，在目標庫執行一次以下唯讀查詢，結果應為 0 行：
  `SELECT c.id,c.customer_code,c.status FROM customers c WHERE c.status IN ('active','suspended') AND NOT EXISTS (SELECT 1 FROM customer_addresses a JOIN customer_address_purposes p ON p.address_id=a.id AND p.customer_id=a.customer_id WHERE a.customer_id=c.id AND a.status='active' AND p.purpose_code='billing' AND p.is_default=1);`
  有結果的客戶，由 Customer 管理員補一個 billing 預設地址（suspended 客戶也可補）。客戶匯入 CSV 的 `addressPurposes` 欄須含 `billing*`（星號表示預設），例如 `billing*|shipping*`。只有舊欠款、上線後不再交易的客戶不必補，因為期初應收登記不讀地址。
- **已知限制：期初應收不能系統列印。** 期初登記的發票沒有地址快照，列印會回 `AR_INVOICE_PRINT_SNAPSHOT_MISSING`。舊發票如需副本，請沿用原有系統或文件。

退路（尚未定，須在總預演前寫明）：上線當日的放行條件；載入或對帳失敗時回到舊系統的做法，包括舊系統在簽認前保持可用、截數後已發生的單據如何補記。

備份：切換當日在「載入前」及「簽認後」各做一次；另定明日常備份的頻率及保存期。

## 4. 正式環境及人員

- 部署負責人（Sam 12-04「都照建議」）：由 GCP 測試環境的部署負責人（P4）兼任，正副管理員沿用 GCP 的 P5 人選；具體人名待 Sam 提供。須核對：角色及裝置、Customer 與 Supplier 共用的金鑰（不符會令系統無法啟動）、匯入用的檔案目錄及背景工作、備份及還原演練、資料庫連線逾時設定（UAT 負責人 11-25 建庫時記錄 `wait_timeout` 及應用連線 keepalive 的實際值，供部署負責人對照）。
- 發票列印的四個參數由伺服器設定提供（Sam 2026-11-23：「這些設成參數不要寫死」）：公司名稱（必填）、公司抬頭其餘內容（選填）、付款資料（必填）、頁尾字句（選填）。必填兩項未設定時不能列印發票；正式值在部署時填入。
- 每個會被開票的客戶須有預設帳單地址，否則發票不能確認。
- 列印發票須使用 Chrome 或 Edge：每頁的發票編號及頁碼只有這類瀏覽器會印出。
- 時區（Claude TL 11-24 的建議）：伺服器的 Node 程序設 `TZ=UTC`，與 CI 相同；業務日期由 `APP_TIME_ZONE` 決定（香港公司用 `Asia/Hong_Kong`；與預演所用的 `Asia/Taipei` 同為 UTC+8、無夏令時間，日期相同）。原因：資料庫驅動把 DATE 欄以本機時區的 Date 物件回傳，若伺服器設在 UTC+8，未被發現的讀取路徑會早一天（UAT-004 屬此類）。11-25 驗收庫照此設定並核對日期顯示。
- 啟動檢查（Sam 11-26 批准「方法2」，sharedfeatures-01 `codex/server-utc-startup`，TL 非作者 PASS，排在小修正整合 PR 合併）：正式入口啟動時若 `TZ` 不是 `UTC`／`Etc/UTC` 或實際 offset 不為 0，系統拒絕啟動並在 stderr 寫明實際 TZ 與 offset；`NODE_ENV` 未設一律當正式環境。**部署及 UAT 環境必須明確設：`NODE_ENV=production`、`TZ=UTC`、`APP_TIME_ZONE=Asia/Hong_Kong`**（即使主機系統時區已是 UTC，沒有明確設 `TZ=UTC` 也會拒啟）。另須設 `CUSTOMER_IMPORT_ROOT`（客戶匯入目錄；11-26 獨立驗收 SD-01 發現 `.env.example` 缺此行，已派 customer-01 補）。根本修正（mysql2 `dateStrings`）延到上線後。
- 11-30 補充：fulfillment 原生測試 REVERSE-PHASEB 與 TASK036-RECOVERY 在程序 TZ 設香港時失敗，fulfillment-01 已判定為同一原因（mysql2 以本地午夜讀 DATE），屬測試 fixture，列上線後 P3；產品路徑在 TZ=UTC 下寫入正確日期。再次確認：正式與 UAT 的 `TZ=UTC` 不可更改。
- 金鑰：正式及 UAT 環境的 `JWT_SECRET`、`SUPPLIER_BANK_*`、`CUSTOMER_BANK_*` 必須由部署負責人在部署時新生成（例如 `openssl rand`），不可沿用倉庫內任何出現過的值（CI 設定、`.env.example`、文件或測試資料內的值）。
- 網絡：API 不直接對互聯網開放。遠端使用須經 VPN 或 IP 白名單。正式環境必須設 `NODE_ENV=production`。
- 多台部署（雙活，TL 11-27 審核）：檔案存放採共享儲存（Sam 11-27「共享儲存 (a)」）。部署負責人須照下列設定：
  - 整個 `server/storage` 掛成同一個共享 mount，例如 NFS。用 mount point 或 bind mount，不用 symlink；所有實例用同一個 uid；目錄權限 0700。
  - `CUSTOMER_IMPORT_ROOT`、`CUSTOMER_ATTACHMENT_*_ROOT`、`SUPPLIER_IMPORT_ROOT`、`ITEM_IMPORT_DIRECTORY`、`ITEM_MEDIA_DIRECTORY` 一律設為絕對路徑，並放在同一個 mount 之下。每個 root 與它的 tmp 必須在同一個檔案系統。
  - 共享儲存本身要納入備份，並監看可用性，因為它是新的單點。
  - 上線前做跨機驗收：在 A 機上傳，在 B 機下載或處理。範圍是四種匯入（Item、Customer、Supplier、Sales）、客戶附件、SKU 圖片及客戶匯出，全部都要成功。
  - 每台 app 的 `TRUST_PROXY` 設為 nginx 的 IP。nginx 以覆寫方式傳送 `X-Forwarded-For` 及 `X-Forwarded-Proto`；防火牆只容許 nginx 連到 app。
  - nginx 設定：`client_max_body_size 51m`；`proxy_read_timeout` 及 `proxy_send_timeout` 各 130 秒；upstream 不開 keepalive；不改寫路徑；錯誤頁回傳 JSON；登入加 `limit_req`；不對非冪等請求重試。
  - migration 只由部署管線執行一次。升級時整體短暫停機，不做滾動更新。重啟時一次一台。
  - 所有主機及 MySQL 都跑 NTP，偏差小於 1 秒。各台的環境變數必須一致，以雜湊比對。日誌集中收集。
  - 帳號撤銷在其他實例最多約 30 秒後才生效，上線文件要寫明。
- 角色名稱（TL 11-27 裁定，中文角色名修正一併上線）：部署前在目標庫執行 `SELECT id FROM roles WHERE name REGEXP '[[:cntrl:]]';`，結果須為空；若有，先改名再部署。
- 主檔用語（11-27 UI/UX 方案 B）：上線前在貨幣主檔把 HKD 的名稱改為「港元」（代碼不變），其他預設主檔名稱也一併檢查是否為中文。
- 權限收斂（F-09，合併後）：部署前後各執行一次 `docs/user_management/TASK-F-09.md` 裡的兩段唯讀 SELECT。一段盤點所有管理員帳號（含停用的）是否兼有業務角色，結果應為零列；另一段逐項核對管理員保留的 15 項權限。實際撤權由 F-09 migration 執行。
- **角色及權限（TL 12-03 r2，依 499ec3f3 的 52 個權限）：** F-09 後業務權限全部要經角色介面配給業務角色；權限互不繼承，`*.mgmt` 不含 `*.view`，每個角色都要連查看權限一併勾選。正式環境按下表建立角色：
  - system-admin：由 migration 決定，只有 15 個管理權限，不在角色介面加任何業務權限。
  - 銷售：`sales.view sales.mgmt sales.operation customer.view item.view`
  - 倉務：`fulfillment.view fulfillment.operation purchasing.view receiving.operation inventory.view inventory.operation item.view sales.view returns.view returns.customer.mgmt returns.supplier.mgmt`
  - 倉務主管：倉務的全部 ＋ `receiving.expiry.override fulfillment.reverse`
  - 採購：`purchasing.view purchasing.mgmt supplier.view item.view inventory.view`
  - 採購主管：`purchasing.view purchasing.approval purchasing.settings supplier.view item.view`
  - 財務：`ar.view ar.invoice.mgmt ar.receipt.mgmt ar.credit.mgmt ar.refund.mgmt ar.opening.mgmt ap.view ap.invoice.mgmt ap.payment.mgmt ap.credit.mgmt ap.refund.mgmt fulfillment.view customer.view sales.view business_master.view supplier.view purchasing.view supplier.bank.view supplier.bank.mgmt returns.view inventory.view`
  - 財務主管：財務的全部 ＋ `ap.invoice.price.override`（應付改價只給此角色；只有一位財務時，可把兩個角色配給同一帳號）
  - 庫存主管：`inventory.view inventory.mgmt inventory.adjust inventory.operation purchasing.view`
    - 庫存調整不另拆角色（Sam 12-04「A 不拆」）。系統已支援拆分；日後倉務有兩位或以上主管、需要覆核時，可另設「庫存調整」（view＋adjust＋operation＋purchasing.view），並從庫存主管移除 adjust，不需改程式。UAT 專用的「庫存調整（UAT-088）」不列入正式清單。
  - 不配給任何角色：`inventory.fefo.override`、`customer.bank.view`、`customer.bank.mgmt`、`sales.import`（要用訂單 CSV 匯入時另行決定）。
  - 客戶建檔頁的幣別選單已改用 Customer 專用查詢（只需 `customer.view`，只回 ACTIVE 幣別；PR #473，main 0296bddd）。12-03 暫定「`customer.mgmt` 須同時持 `business_master.view`」的要求撤回。
  - 配置完成後，所有帳號重新登入一次（S-04：改角色或權限會撤銷持有人的登入）。
- 投產決定（F-09 TC-136）：最終候選版本確定後，由 PM 彙整 CI、驗收證據及未結 P0／P1，交 Sam 決定 GO 或 NO-GO。
- 穩定性（11-27 審計）：上線前修 S-01、S-02、S-03(a)，都不改表。另外加三個 event 索引（S-03(b)，Sam 11-27「批准加索引」）：sales_audit_logs(event_id)、sales_order_status_history(event_id)、inventory_operation_requests(source_event_id)。其餘 S-04 至 S-18 上線後處理，S-14 及 S-16 優先。
- 資料庫（請部署負責人核對，Claude TL 提出，未在正式環境條件下量度）：migration 會建立 trigger，MySQL 開啟 binlog 時須設 `log_bin_trust_function_creators` 或以有足夠權限的帳號執行；執行 migration 的管理帳號與應用程式帳號分開；MySQL 版本、字元集及定序與測試一致。
- 應用程式設定：`FULFILLMENT_LIFECYCLE_ENABLED=true`（沒有它銷售的履約流程不可用）；`AR_INVOICE_COMPANY_NAME`（應收發票列印的公司名稱；未設時列印只見「公司名稱尚未設定」，`.env.example` 目前未列，11-27 UI/UX 檢查發現）；`APP_TIME_ZONE` 明確設定（業務日期及發票年度編號都取這個時區）；JWT 密鑰、CORS 允許的來源、`NODE_ENV`；Customer 及 Supplier 的銀行金鑰要另存備份，遺失即已加密的銀行資料無法讀回。
- 執行方式：單一還是多個應用程式實例（排程工作不可重複執行）；反向代理及 HTTPS、代理之後客戶端 IP 的取得；日誌目錄、輪替及磁碟空間；附件及匯入檔的目錄。
- 第一個管理員：全新正式庫內第一個系統管理員帳號如何建立、第一部裝置由誰核准，寫成步驟並在預演時走一次。
- 指定正副管理員；用戶分批完成首次登入、裝置核准及改密碼；演練一次緊急核准及撤銷。
- 首期沒有出貨沖銷、收貨沖銷、退貨、貸項及退款：誤出貨、錯收貨、退貨以系統外登記處理，須指定倉務、銷售、財務的負責人。

## 5. 時間表（以 12 月中為目標倒推）

| 時段 | 事項 |
| --- | --- |
| 11-23 至 11-25 | G1、G2、G4 在分支開工；G3 由 TL 定做法；11-25 建正式驗收庫 |
| 11-26 | Sam 驗收首期兩條閉環 |
| 11-27 至 11-30 | 六個分支逐個合併（G3 → G1 → G5 一條線；其餘三個就緒先走）；UAT 缺陷修正；舊發票清單須在 G1 合併前到手 |
| 12-01 至 12-04 | 應付（G6）六個 PR 逐個合併：A1、A3 先走，P1、S1 就緒插入，A2 等 A1 及 P1，A4 最後。連同六個分支共 13 個 PR、26 輪功能 CI（CI 管理員 11-24 的估計，`e92d4ae6`；次序：A3 等 S0 及 A1，A2 等 A3 及 P1，A4 最後） |
| 12-07 | 新的凍結點（原定 12-04）。12-04 完成合併及 CI，12-07 為評審及准入交接的緩衝。前提：11-26 UAT 如期收尾、六個分支 11-30 前完成、每個 PR 首輪 CI 通過、現有評審人手。任何一項落空，凍結點及其後各項順延 |
| 12-08 至 12-10 | 切換總預演，同時是上線版本的驗收：凍結的 main、全新庫、真實資料、兩條閉環 17/17、G1 至 G5 各自的流程、應付的主流程（Sam 另作一次驗收）、第一個管理員的建立、備份及還原 |
| 12-11 | 修正預演發現的問題；Sam 決定是否上線 |
| 12 月中 | 截數、正式資料載入、對帳簽核、開放使用 |

最大的不確定性：正式資料何時到手，以及 2,000 個 SKU 中有多少要人手補欄位。

## 6. 需要 Sam 決定

1. 發票是否由本系統直接向客戶出具（決定 G5 做不做）；做的話請提供現用發票樣本。
2. 正式環境的部署負責人及正副管理員。
3. 正式資料（SKU 清冊、客戶、供應商、期初庫存、未收舊發票清單）的提供日期。
4. 在途銷售訂單及採購單的切換規則。11-23 的建議「已部分出貨或部分收貨的留在舊系統結清」與「截數後庫存只在新系統」有衝突（Codex TL 11-24 指出），改為建議：舊單在舊系統於截數時結束，未交或未收的餘量在新系統重建為新單，每張只有一個入帳系統。待 Sam 決定。
5. 逐案測試准入的暫停是否由 11-26 延續到上線。
6. 確認上線時以人手流程處理沖銷及退貨（與先前「首期不做沖銷」的決定一致）。
7. 上線版本的驗收方式：是否接受以 12-07 至 12-09 的總預演作為 G1 至 G5 的驗收，還是 Sam 要另外親自驗收這五項。
8. 上線當日的放行條件及退路。

## 7. 上線後首月（未排期）

同倉移庫畫面、出貨沖銷、收貨沖銷、退貨、貸項及退款、客戶對帳單、各類 CSV 匯出、裝置撤銷畫面、按 SKU 選供應商、貨品清單進階篩選、客戶頁維護預設條款、Supplier UI 三項修正、追貨頁。

## 8. 不做

舊規模的容量驗證、歸檔、背景恢復框架、批量機制、總帳（沿用現有帳務）；應付已改為上線前做最小版本，見 G6、預收款、手動發票、序號管理。

## 上線前補充測試（Sam 11-30「排進今天計劃」）

| 項目 | 執行 | 狀態 |
|---|---|---|
| 部署演練（從零部署、啟動檢查、回滾、雙活加共享儲存、跨機驗收） | 上線演練 agent（私人環境） | 11-30 進行中 |
| 備份與還原演練（DB 加 storage，記錄時間，寫出步驟） | 上線演練 agent | 11-30 進行中 |
| 切換演練（主檔、期初庫存、約 100 張期初應收，全部用系統匯入功能） | 上線演練 agent | 11-30 進行中 |
| 對帳檢查（唯讀 SQL：庫存、應收、應付、匯入合計） | 上線演練 agent | 11-30 進行中 |
| 日期邊界（香港跨日、跨月、跨年編號、帳齡分組、閏年） | 邊界測試 agent | 11-30 進行中 |
| 瀏覽器及裝置（WebKit、Firefox、平板、手機視窗） | 邊界測試 agent | 11-30 進行中 |
| 真實實機及打印機 | Sam 指派的同事 | 待安排 |
| 容量基線（每天 1,000 張單、20 人同時使用） | Sam 12-04「照建議」批准方案 A：本機獨立實例、合成資料，預載 3 個月，20 人 1 倍高峰 60 分鐘；新增報表 ≤10 秒、非同步匯出 ≤3 秒提交及 60 秒內完成兩條門檻。腳本驗證（第 0 階段）可在 UAT 簽署前做；預載及正式量度在本機 UAT 簽署後做 | 腳本撰寫中 |

以上演練都用合成資料，在私人環境進行，正式部署環境的步驟由部署負責人確認。

## 部署演練補充（上線演練 agent，11-30 私人環境結果）

結論：通過，沒有阻礙上線的問題；以下各項要補進部署步驟。

- **MySQL：**
  - 開啟 binlog 時，要先 `SET PERSIST log_bin_trust_function_creators=1`，否則 migrate 會失敗。半途失敗後可以重跑。
  - migrate 帳號固定為同一個，例如 `erp_migrate@<app 主機>`，因為 trigger 的 DEFINER 就是這個帳號，還原時同名帳號必須存在。
  - 應用帳號只需 SELECT、INSERT、UPDATE、DELETE 權限；DDL 權限只給 migrate 帳號。
- **環境變數**（補進清單）：
  - `SALES_IMPORT_CHANNEL_CODES`：未設定時，銷售匯入會全部被拒，錯誤訊息也看不出原因。
  - `AR_INVOICE_PAYMENT_INSTRUCTIONS`：發票列印必填。
  - clamd 三項：客戶附件掃描用。
- **共享儲存是硬性要求：** 必須掛整個 `server/storage`。程式內的 `storage/sales-imports` 及 `storage/uploads/tmp` 是寫死的相對路徑；如果只把各 `*_ROOT` 放上共享儲存，多機下銷售匯入會隨機失敗（已重現）。所有 app 主機的安裝路徑要相同。`server/logs` 也要放在持久目錄。
- **回滾：** 只能回退程式，沒有 down migration。目前已有的 migration 都只是加表或加欄，舊版程式可以在新 schema 上運作；新增功能則會隨回滾消失。
- **權限變更（S-04 後）：**
  - 改用戶角色、改角色權限或刪除角色後，持有人的登入在同一筆交易內撤銷，讀取和寫入一起失效，須重新登入。
  - 單一實例即時生效；多實例下其他實例約 30 秒內生效。
  - 停用帳號仍是即時收回的方式（實測 0.2 秒生效）。
- **共享儲存上的檔案缺失：** 部分下載會回 500。運維遇到「檔案類操作回 500」時，先檢查共享儲存。
- **時鐘：** 伺服器時鐘向前跳超過約 300 秒時（例如 VM 恢復、NTP 大幅校正），登入類 API 會 fail-closed 回 503，約 12 秒後恢復；跳 200 秒內不受影響。NTP 偏差須保持在 1 秒以內。
- **未驗：** nginx 設定；客戶附件（演練環境沒有 clamd）。

## 切換、對帳、備份還原演練補充（11-30 私人環境，合成資料）

- **切換：** 通過，沒有阻礙上線的產品缺陷。商品匯入有三項要在上線前修，已派 item-01：
  - CUT-01：價格的小數位限制太嚴。
  - CUT-02：草稿商品不能批量啟用。TL 已裁定，改為批量啟用時一併啟用該商品的草稿 SKU。
  - CUT-04：SKU 更新時會失去基本單位。
- **切換人手工作量：** 期初應收沒有 CSV 匯入，約 100 張要逐張在畫面登記；2,000 個 SKU 需要補包裝換算及效期。12-08 總預演要用真實資料量度這兩項的人手時間。
- **期初應付：** 系統沒有期初應付功能，待 Sam 確認上線時有沒有未付的供應商舊帳。
- **對帳：** 通過。唯讀 SQL `recon.sql` 及預期結果在本機交接目錄；切換後與上線第一週各跑一次。
- **備份還原：** 通過。可以照做的步驟見 `docs/go-live/rehearsal-20261130/BACKUP-RESTORE-RUNBOOK.md`，要點：
  - 先 DB 後檔案；mysqldump 要加 `--skip-masking-policies`。
  - 一律用同名同主機的 `erp_migrate` 帳號還原（trigger DEFINER），否則還原到第一個 trigger 就會失敗，留下半個庫。
  - 金鑰另外保存。還原後要實測揭示一個銀行帳號，這是驗收的一部分。金鑰錯配時程式照常啟動，只有揭示銀行資料時才回 500。
  - 還原只適用於簽認前；簽認後已有正式交易，要逐單更正。
  - 備份頻率、保存期及 binlog（Sam 12-04「都照建議」）：每日一次 DB 加檔案，保存 30 日；binlog 保留 7 日，可做時間點還原；切換日在載入前、簽認後各備份一次；每月抽一次做還原演練；金鑰另以密碼管理工具及離線方式保存。

## 瀏覽器及裝置測試（11-30）

- Chromium（桌面、平板、手機）、Firefox 及 WebKit（Safari 引擎）共 7 個組合，主要流程各 18 步全部通過，沒有 console 錯誤，也沒有橫向溢出。
- 培訓須知：原生日期欄的格式跟隨瀏覽器的介面語言。英文介面的 Firefox 會顯示成 mm/dd/yyyy，容易讀錯日和月。同事的瀏覽器建議設為中文（香港）。
- 真實手機、平板、Safari 及打印機實際輸出（Sam 12-04「都照建議」）：在 GCP 真人測試階段補測，倉務一位（手機、平板、標籤）、財務一位（辦公室打印機印發票），人選待 Sam 指派。

## UAT 驗收庫重建（Sam 11-30「現在重建」）

- 原因：舊驗收庫 `erp_uat_accept_20261125` 停在 migration 0125，未安裝 0130 成本表；庫內 10 筆、572 EA 期初庫存沒有成本。0130 只建表、不回填，直接升級後這些 SKU 出貨會以 `INVENTORY_COST_SOURCE_MISSING` 終局失敗（DT-H1 覆測 B3，TL 判斷重建，不做 ENABLEMENT 工具）。
- 做法：以當下 main 為基準（11-30 為 `2fb1b7f3`，以 UAT 擁有者回報的實際 SHA 為準）新建 `erp_uat_accept_20261130`，流程照本文件部署清單；沿用 11-26 UAT 測試資料重入，期初庫存只經期初 CSV 連 `unitCostHkd` 匯入。之後合併的 PR 以 `npm run migrate` 升級套上，順帶演練升級路徑。
- 舊庫保留不刪，待新庫驗證通過並經 Sam 同意後才處置（刪除不可逆，屆時另行確認）。
- 驗收：唯讀交易重跑成本缺口查詢須 0 列；`fr_schema_migrations` 最後編號等於基準 SHA 的最大號。
- 對正式上線的意義：正式環境從空庫部署，期初一律經期初匯入（成本必填），不會出現此問題；前提是期初不可用庫存調整代替。
- UAT 時點（Sam 11-30）：「等所有代碼合併完成後再安排 UAT」。新驗收庫保持現狀，待上線前所有 PR（含 F-09）合併後一次以 `npm run migrate` 升級並重跑唯讀成本查詢；r7 總預演同期在獨立預演庫實跑；UAT 日期由 Sam 另定。

## 12-03 範圍核對補記（部署清單）

最終上線候選：main `c6e90e10`。以下來自 12-03 TL 範圍核對，部署時須逐項確認：

- **期初順序（決定 B）**：正式環境先啟用成本（0130 已在 migration 內），再做期初匯入，期初單位成本必填；不可用庫存調整代替期初。
- **成本啟用一次性初始化命令（SCOPE 5.1）**：未實作，正式環境不需要。按決定 B，正式環境從空庫部署，期初經匯入帶成本，不會有啟用前的無成本庫存。此項記為「不做」，不是缺口。
- **網絡**：API 不直接對互聯網開放，遠端經 VPN 或 IP 白名單；`NODE_ENV=production`（已列於上方網絡一節）。
- **只有一位管理員時的新設備**：用 `server/scripts/approveDevice.js` 核准，作為後備程序。
- **Customer 設定**：
  - `CUSTOMER_IMPORT_ROOT`：Customer CSV 匯入的私有目錄，須為絕對路徑，API／worker 可寫，並與 Supplier、Item 匯入及 Customer 附件分開。未設定時 Customer 匯入不可用（HTTP 503）。
  - Customer 四項銀行設定：須與對應的 `SUPPLIER_BANK_*` 一致（兩個 active ID 及兩個 key ring）；加密與查找使用不同的 key；實際值只經環境設定或 secret store 提供，不入 repo。
  - 參考說明已在 main 的 `server/.env.example`（:90–99、:110–114，經 #449 合入）。原分支 `codex/customer-sd01-env-example` 不需再合併。
- **期初應收（G1）**：正式入口是逐張登記，沒有 CSV 批次匯入。約 100 張未收舊發票要逐張輸入，並經財務簽認；須安排人手及時間（見切換指引）。
- **F-10（Sam 12-03 選 A）**：依 TL 安全審核 F-10 的本機部署清單處理；正式環境的資料庫帳號密碼及各項密鑰一律以新值建立。
