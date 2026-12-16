import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";

import { normalizeSupplierConfig } from "../src/modules/supplier/normalizeSupplierConfig.js";
import { SupplierBankCrypto } from "../src/modules/supplier/SupplierBankCrypto.js";
import { SupplierBankService } from "../src/modules/supplier/SupplierBankService.js";
import { ApplicationError } from "../src/framework/errors/ApplicationError.js";
import { MySqlDatabaseOperationError } from "../src/services/mysqldatabase/MySqlDatabaseService.js";

/**
 * 呢個檔案用假連線，所以佢證唔到 SQL 本身跑唔跑得 —— 嗰半喺
 * `test/integration/supplierBank.integration.test.js` 打真 MySQL。呢度證嘅係**決定**：
 * 邊啲欄位會被讀、次序、明文會唔會漏去 audit 或者錯誤訊息、邊個分支會拒絕。
 *
 * crypto 刻意用真嘅 `SupplierBankCrypto`，唔用 stub：一個 stub crypto 會令「明文有冇
 * 漏出去」呢類斷言變成喺度比較測試自己砌嘅假值，證唔到任何嘢。
 */
const ACCOUNT = "123-456789-001";
const NORMALIZED = "123456789001";

function realCrypto() {
  const config = normalizeSupplierConfig({
    bankEncryption: { activeKeyId: "enc-1", keyRing: JSON.stringify({ "enc-1": randomBytes(32).toString("base64") }) },
    bankLookup: { activeKeyId: "look-1", keyRing: JSON.stringify({ "look-1": randomBytes(32).toString("base64") }) }
  });
  return new SupplierBankCrypto({ encryption: config.bankEncryption, lookup: config.bankLookup });
}

function bankRow(overrides = {}) {
  return {
    id: 41, supplier_id: 7, account_holder_name: "Example Supplier Limited", bank_name: "Example Bank",
    bank_country_code: "HK", bank_code: "999", branch_code: "001", swift_bic: "EXAMPLEHH",
    account_currency_code: "HKD", last_four: "9001", account_length: 12,
    is_default: 0, status: "active", version: 1, created_at: 100, updated_at: 100,
    crypto_context: "ctx-41", encryption_key_id: "enc-1", blind_index_key_id: "look-1",
    ...overrides
  };
}

/**
 * 模仿 `MySqlDatabaseExecutor.run()`：佢將**每一句** statement 錯誤包成
 * `MySqlDatabaseOperationError{ code: "DATABASE_OPERATION_FAILED", cause }`，所以
 * driver 嗰個 code 唔會留喺 `error.code`，佢跌咗落 `cause`。
 *
 * REV-036 H-1 就係喺呢度走甩嘅：個 fake 之前直接拋一個 `code: "ER_DUP_ENTRY"` 嘅
 * raw error，於是一個「淨係睇 error.code」嘅守衛喺測試度望落好正常，而喺生產環境
 * 永遠係 false。一個假嘢冇模仿到嘅嗰層，就係測試睇唔到嘅嗰層 —— 第二次。
 */
function wrappedDuplicate(constraint) {
  const driver = new Error(`Duplicate entry '12553-look-1-\u00e2\u0013l' for key 'supplier_bank_accounts.${constraint}'`);
  driver.code = "ER_DUP_ENTRY";
  driver.errno = 1062;
  driver.sqlMessage = driver.message;
  // REV-037：掟**真嗰個 class**，唔係自己描述一次。`MySqlDatabaseOperationError`
  // 繼承 `ApplicationError`，所以佢帶住 statusCode 500 —— 一個 plain Error 唔係，
  // 於是佢過唔到下面 withTransaction 嗰個 ApplicationError 測試，會再包多一層：
  // 生產兩節，假嘢三節。今日冇嘢倚賴呢個分別，但兩個 double 同佢哋模仿嗰樣嘢住喺
  // 同一個 repo 度，所以 import 返佢就冇得再漂移。
  return new MySqlDatabaseOperationError("MySQL database execute failed", { cause: driver });
}

function harness({ row = bankRow(), duplicates = [], outsideRing = [], statementFails = null, permissions = ["supplier.view", "supplier.bank.view", "supplier.bank.mgmt"], crypto = realCrypto(), sealRow = null, roles = [] } = {}) {
  const events = [];
  const current = row;
  const connection = {
    async query(sql, params) {
      events.push(["query", sql, params]);
      if (sql.includes("FROM suppliers") && sql.includes("FOR UPDATE")) return [[{ id: 7, supplier_code: "SUP-007" }]];
      if (sql.includes("FROM suppliers WHERE id")) return [[{ id: 7 }]];
      if (sql.includes("JOIN suppliers s")) return [duplicates];
      if (sql.includes("blind_index_key_id NOT IN")) return [outsideRing];
      if (sql.includes("account_ciphertext") && sql.includes("WHERE id = ?")) {
        return [[sealRow ? { ...current, ...sealRow } : null].filter(Boolean)];
      }
      if (sql.includes("FROM supplier_bank_accounts") && sql.includes("status = ? ORDER BY id FOR UPDATE")) {
        return [[{ id: 40, is_default: 1, status: "active" }]];
      }
      if (sql.includes("FROM supplier_bank_accounts")) return [[current].filter(Boolean)];
      return [[]];
    },
    async execute(sql, params) {
      events.push(["execute", sql, params]);
      if (statementFails && sql.includes(statementFails.on)) throw wrappedDuplicate(statementFails.constraint);
      if (sql.includes("INSERT INTO supplier_bank_accounts")) return [{ insertId: 41, affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    }
  };
  const audited = [];
  const service = new SupplierBankService({
    database: {
      // 同 MySqlDatabaseService 一樣：ApplicationError 原樣傳上去，其餘一律重新包成
      // DATABASE_TRANSACTION_FAILED（即係使用者收到 500）。REV-035 H-1 就係因為呢
      // 層之前冇模仿到而走甩咗。
      async withTransaction(work) {
        try {
          return await work(connection);
        } catch (error) {
          if (error instanceof ApplicationError) throw error;
          const wrapped = new Error("MySQL database transaction failed", { cause: error });
          wrapped.code = "DATABASE_TRANSACTION_FAILED";
          wrapped.statusCode = 500;
          throw wrapped;
        }
      },
      query: (...args) => connection.query(...args)
    },
    logger: { warn() {} },
    time: { nowMs: () => 200 },
    crypto,
    authorize: async () => ({ id: 1, username: "tester", permissions, roles }),
    audit: { async record(txn, entry) { audited.push(entry); events.push(["audit", entry.action]); } }
  });
  return { service, events, audited, connection, crypto };
}

const actor = { actorId: 1, claimedRoles: [], claimedPermissions: ["supplier.bank.mgmt"], requestId: "req-1", ip: "127.0.0.1" };
const bankDetails = {
  accountHolderName: "Example Supplier Limited", bankName: "Example Bank",
  bankCountryCode: "hk", bankCode: "999", branchCode: "001", swiftBic: "examplehh", accountCurrencyCode: "hkd"
};

/** 每一句 SQL 拼埋一齊，攞嚟證某啲欄位名由頭到尾冇出現過。 */
function allSql(events) {
  return events.filter(([kind]) => kind !== "audit").map(([, sql]) => sql).join("\n");
}

test("the service refuses to exist without a crypto, so there is no unencrypted fallback", () => {
  // 一個「冇 key 就唔加密」嘅後備路徑會令一個忘記配置 key ring 嘅環境靜靜哋用明文
  // 寫入 —— 而嗰個環境唔會有任何嘢出聲。
  const base = { database: {}, logger: { warn() {} }, time: { nowMs: () => 1 } };
  assert.throws(() => new SupplierBankService(base), TypeError);
  assert.throws(() => new SupplierBankService({ ...base, crypto: { encryptAccountNumber() {} } }), TypeError);
  assert.doesNotThrow(() => new SupplierBankService({ ...base, crypto: realCrypto() }));
});

test("the masked list never selects an encrypted column", async () => {
  // BR-020：最穩陣嘅做法係啲密文根本冇離開過資料庫。
  const { service, events } = harness();
  const result = await service.list({ ...actor, supplierId: 7 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].maskedAccountNumber, "**** 9001");
  assert.equal(result.items[0].accountNumber, undefined);

  const sql = allSql(events);
  for (const forbidden of ["account_ciphertext", "account_iv", "account_auth_tag", "account_blind_index", "encryption_key_id"]) {
    assert.ok(!sql.includes(forbidden), `the list path must not read ${forbidden}`);
  }
  assert.ok(!sql.includes("SELECT *"), "a SELECT * would pull the ciphertext along with everything else");
});

test("TC-104 (AUD-002): create encrypts, indexes and audits, and no plaintext reaches the audit entry", async () => {
  const { service, events, audited } = harness();
  const result = await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "新增已核對的收款帳戶" });

  assert.equal(result.id, 41);
  assert.equal(result.bankCountryCode, "HK", "codes are upper-cased");
  const insert = events.find(([kind, sql]) => kind === "execute" && sql.includes("INSERT INTO supplier_bank_accounts"));
  const params = insert[2];
  assert.ok(params.some((value) => Buffer.isBuffer(value) && value.length === 12), "a 96-bit IV is stored");
  assert.ok(params.some((value) => Buffer.isBuffer(value) && value.length === 16), "a 128-bit tag is stored");
  assert.ok(params.some((value) => Buffer.isBuffer(value) && value.length === 32), "a blind index is stored");
  assert.ok(!params.includes(ACCOUNT) && !params.includes(NORMALIZED), "the account is never a bind parameter in the clear");

  const entry = audited.at(-1);
  assert.equal(entry.action, "supplier.bank.create");
  const serialized = JSON.stringify(entry);
  assert.ok(!serialized.includes(ACCOUNT) && !serialized.includes(NORMALIZED),
    "FR-BANK-007: an audit entry must not carry the account");
  assert.ok(!serialized.includes("enc-1") && !serialized.includes("look-1"),
    "nor the key IDs, which would narrow an attacker's search");
});

test("TC-070 (BANK-009): a same-Supplier duplicate is blocked and a cross-Supplier one is only a warning", async () => {
  // 兩間公司共用一個收款帳號係合法嘅業務情況，唔應該封死；同一間公司入兩次就係錯。
  const mine = harness({ duplicates: [{ id: 40, supplier_id: 7, supplier_code: "SUP-007" }] });
  await assert.rejects(
    () => mine.service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "重覆帳戶測試原因" }),
    (error) => error.publicCode === "BANK_ACCOUNT_DUPLICATE" && error.statusCode === 409
  );

  const theirs = harness({ duplicates: [{ id: 90, supplier_id: 9, supplier_code: "SUP-009" }] });
  const result = await theirs.service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "跨供應商重覆測試原因" });
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, "BANK_ACCOUNT_DUPLICATE_OTHER_SUPPLIER");
  assert.deepEqual(result.warnings[0].supplierCodes, ["SUP-009"]);
  assert.ok(!JSON.stringify(result.warnings).includes(NORMALIZED), "a warning must not carry the other Supplier's account");
});

test("without supplier.view the cross-Supplier warning names no Supplier at all", async () => {
  const { service } = harness({
    duplicates: [{ id: 90, supplier_id: 9, supplier_code: "SUP-009" }],
    permissions: ["supplier.bank.view", "supplier.bank.mgmt"]
  });
  const result = await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "無 supplier.view 測試原因" });
  assert.deepEqual(result.warnings[0].supplierCodes, [], "a Supplier Code identifies a company; it is not free to hand out");
});

test("duplicate checking uses every lookup key, not just the active one", async () => {
  // 設計 §5.8：輪替期間同一個帳號喺新舊 key 之下計出唔同 index，淨係查 active key
  // 就變成一條繞過重覆檢查嘅路。
  const config = normalizeSupplierConfig({
    bankEncryption: { activeKeyId: "enc-1", keyRing: JSON.stringify({ "enc-1": randomBytes(32).toString("base64") }) },
    bankLookup: {
      activeKeyId: "look-2",
      keyRing: JSON.stringify({ "look-1": randomBytes(32).toString("base64"), "look-2": randomBytes(32).toString("base64") })
    }
  });
  const crypto = new SupplierBankCrypto({ encryption: config.bankEncryption, lookup: config.bankLookup });
  const { service, events } = harness({ crypto });
  await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "輪替期間查重測試原因" });

  const lookup = events.find(([kind, sql]) => kind === "query" && sql.includes("JOIN suppliers s"));
  const indexes = lookup[2].filter((value) => Buffer.isBuffer(value));
  assert.equal(indexes.length, 2, "both ring keys must be searched");
  assert.notEqual(indexes[0].toString("hex"), indexes[1].toString("hex"));
});

test("TC-068 (BANK-007): a Supplier with a row on a lookup key outside the ring cannot add or change an account", async () => {
  // DEF-027：嗰行冇 key 重算 index，查重撞唔中佢，所以「冇重覆」呢個答案唔可信。
  const refused = async (write) => {
    const errors = [];
    const run = harness({ outsideRing: [{ id: 40 }] });
    run.service.logger = { error: (...args) => errors.push(args), warn() {} };
    const thrown = await write(run.service).then(() => null, (error) => error);
    return { ...run, errors, thrown };
  };
  const create = await refused((service) => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "查重唔晒測試原因" }));
  const update = await refused((service) => service.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, accountNumber: "999-000111-222", reason: "查重唔晒測試原因" }));

  for (const [label, run] of [["create", create], ["update", update]]) {
    assert.equal(run.thrown?.statusCode, 503, `${label}: 503`);
    assert.equal(run.thrown?.publicCode, "BANK_KEY_UNAVAILABLE");
    assert.ok(!run.events.some(([kind, sql]) => kind === "execute" && /INSERT INTO supplier_bank_accounts|UPDATE supplier_bank_accounts/u.test(sql)),
      `${label}: nothing is written`);
    assert.equal(run.audited.length, 0, `${label}: nothing is audited`);
    assert.deepEqual(run.errors.map(([event, , context]) => [event, context]),
      [["supplier.bank.duplicate_check_unavailable", { supplierId: 7 }]], `${label}: logged once, as an error`);
    const check = run.events.find(([, sql]) => sql.includes("blind_index_key_id NOT IN"));
    assert.deepEqual(check[2].slice(0, 2), [7, "look-1"], `${label}: scoped to this Supplier, against the ring`);
  }
  assert.equal(update.events.find(([, sql]) => sql.includes("blind_index_key_id NOT IN"))[2].at(-1), 41,
    "the row being rewritten does not block itself");

  // 對照：改名唔產生新 index，冇嘢要查，照做得。
  const rename = harness({ outsideRing: [{ id: 40 }] });
  await rename.service.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "改名測試原因" });
  assert.equal(rename.audited.length, 1);
});

test("update re-encrypts only when the account itself changed", async () => {
  // 每次重新加密都係一次 audit 上嘅「帳號改過」訊號。改個銀行名唔應該睇落似改過帳號。
  const unchanged = harness();
  await unchanged.service.update({ ...actor, ...bankDetails, bankName: "Renamed Bank", supplierId: 7, bankAccountId: 41, version: 1, reason: "只改銀行名稱測試原因" });
  const plainUpdate = unchanged.events.find(([kind, sql]) => kind === "execute" && sql.includes("UPDATE supplier_bank_accounts"));
  assert.ok(!plainUpdate[1].includes("account_ciphertext"), "an unchanged account must not be re-encrypted");
  assert.equal(unchanged.audited.at(-1).detail.changes.accountNumberChanged, false);

  const changed = harness();
  await changed.service.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, accountNumber: "999-888777-666", reason: "更換帳號測試原因" });
  const sealedUpdate = changed.events.find(([kind, sql]) => kind === "execute" && sql.includes("UPDATE supplier_bank_accounts"));
  assert.ok(sealedUpdate[1].includes("account_ciphertext") && sealedUpdate[1].includes("account_blind_index"));
  assert.equal(changed.audited.at(-1).detail.changes.accountNumberChanged, true);
  assert.ok(!JSON.stringify(changed.audited.at(-1)).includes("999888777666"));
});

test("re-encrypting an account keeps the row's crypto context, because it is the row's identity", async () => {
  // 換咗 crypto_context，AAD 就綁去一個新身分，而 `crypto_context` 欄位本身唔會被
  // 更新 —— 所以個 row 之後永遠解唔返。
  //
  // 第一版呢個測試斷言 UPDATE 嘅參數入面冇 "ctx-41"，而佢**過唔到**變異測試：
  // `crypto_context` 根本唔喺 SET 清單入面，所以無論用新定舊 context 加密，個參數
  // 清單都唔會有佢。個斷言喺兩邊都成立，即係乜都冇分辨到。
  //
  // 真正嘅性質係：重新加密之後嗰段密文，要用**行入面存住嗰個** context 解得返。
  const { service, events, crypto } = harness();
  await service.update({
    ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1,
    // 刻意用一個長度唔等於 12／16／32 嘅帳號，咁下面先分得出邊個 buffer 係邊個 ——
    // GCM 密文長度等於明文 byte 數，一個十二位嘅帳號會同個 IV 一樣長。
    accountNumber: "999-888777-666555-444", reason: "保留 crypto context 測試原因"
  });

  const update = events.find(([kind, sql]) => kind === "execute" && sql.includes("account_ciphertext"));
  const buffers = update[2].filter((value) => Buffer.isBuffer(value));
  const ciphertext = buffers.find((value) => value.length === 18);
  const iv = buffers.find((value) => value.length === 12);
  const authTag = buffers.find((value) => value.length === 16);
  assert.ok(ciphertext && iv && authTag, "the update must carry a ciphertext, an IV and a tag");
  assert.equal(
    crypto.decryptAccountNumber({
      supplierId: 7, cryptoContext: "ctx-41", ciphertext, iv, authTag, encryptionKeyId: "enc-1"
    }),
    "999888777666555444",
    "the row's stored context must still open the re-encrypted account"
  );
  assert.ok(!allSql(events).includes("crypto_context = ?"), "and the column is never rewritten");
});

test("setting a default clears the old one in the same transaction, after locking the active rows", async () => {
  // 設計 §2.6：先鎖 Supplier 全部 Active Bank rows，再清舊 default、設新 default。
  const { service, events } = harness();
  await service.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "更改預設帳戶測試原因" });

  const order = events.filter(([kind]) => kind !== "audit").map(([, sql]) => sql);
  const lockAll = order.findIndex((sql) => sql.includes("status = ? ORDER BY id FOR UPDATE"));
  const clearOld = order.findIndex((sql) => sql.includes("SET is_default = 0"));
  const setNew = order.findIndex((sql) => sql.includes("SET is_default = 1"));
  assert.ok(lockAll >= 0 && lockAll < clearOld && clearOld < setNew,
    `lock all active rows, then clear, then set; got ${lockAll}/${clearOld}/${setNew}`);
  assert.equal(events.at(-1)[1], "supplier.bank.default");
});

test("deactivating clears the default so a later reactivation cannot silently retake the slot", async () => {
  const { service, events, audited } = harness({ row: bankRow({ is_default: 1 }) });
  await service.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "停用帳戶測試原因" });
  const update = events.find(([kind, sql]) => kind === "execute" && sql.includes("UPDATE supplier_bank_accounts"));
  assert.ok(update[1].includes("is_default = 0") && update[1].includes("status = ?"));
  assert.deepEqual(audited.at(-1).detail.after, { status: "inactive", isDefault: false });
});

test("DEF-047 (HD-142 A): every bank reveal and write by a system-admin is reported once it commits, with ids only", async () => {
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });
  const sealRow = { account_ciphertext: sealed.ciphertext, account_iv: sealed.iv, account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId };
  const run = async (roles, call) => {
    const { service } = harness({ crypto, sealRow, roles });
    const warned = [];
    service.logger = { warn: (...args) => warned.push(args), error() {} };
    await call(service);
    return warned;
  };
  const calls = {
    "supplier.bank.create": (service) => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "break-glass 新增帳戶原因" }),
    "supplier.bank.update": (service) => service.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "break-glass 修改帳戶原因" }),
    "supplier.bank.default": (service) => service.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "break-glass 預設帳戶原因" }),
    "supplier.bank.deactivate": (service) => service.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "break-glass 停用帳戶原因" }),
    "supplier.bank.reveal": (service) => service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "break-glass 查看帳號原因" })
  };
  for (const [action, call] of Object.entries(calls)) {
    const warned = await run(["system-admin"], call);
    assert.equal(warned.length, 1, `${action} by a system-admin is reported`);
    const [event, , context] = warned[0];
    assert.equal(event, "supplier.bank.privileged_use");
    assert.deepEqual(context, { action, supplierId: 7, bankAccountId: 41, actorUserId: 1, requestId: "req-1" });
    assert.deepEqual(await run(["supplier-bank-officer"], call), [], `${action} by an ordinary role is not`);
  }
  for (const value of [ACCOUNT, NORMALIZED]) {
    assert.ok(!JSON.stringify(await run(["system-admin"], calls["supplier.bank.reveal"])).includes(value), "no account data in the report");
  }
});

test("DEF-047: a COMMIT that fails reports nothing, and one retried after a deadlock reports once (REV-124 R4)", async () => {
  // 失敗喺語句度（下面嗰個 test）同失敗喺 commit 度係兩回事：報告放咗入 transaction 入面，前者捉到、後者捉唔到。
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });
  const sealRow = { account_ciphertext: sealed.ciphertext, account_iv: sealed.iv, account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId };
  const calls = {
    create: (s) => s.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "commit 失敗新增原因" }),
    update: (s) => s.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "commit 失敗修改原因" }),
    setDefault: (s) => s.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "commit 失敗預設原因" }),
    deactivate: (s) => s.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "commit 失敗停用原因" }),
    reveal: (s) => s.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "commit 失敗查看原因" })
  };
  for (const [name, call] of Object.entries(calls)) {
    for (const mode of ["deadlock-once", "always-fail"]) {
      const { service } = harness({ crypto, sealRow, roles: ["system-admin"] });
      const warned = [];
      service.logger = { warn: (...args) => warned.push(args), error() {} };
      let commits = 0;
      const transaction = service.database.withTransaction.bind(service.database);
      // 工作做完，跟住 COMMIT 失敗（第一次，或者次次）。
      service.database = { ...service.database, async withTransaction(work) {
        const result = await transaction(work);
        commits += 1;
        if (mode === "always-fail" || commits === 1) throw Object.assign(new Error("deadlock at commit"), { code: "ER_LOCK_DEADLOCK" });
        return result;
      } };
      const reports = () => warned.filter(([event]) => event === "supplier.bank.privileged_use").length;
      // Reveal 唔會重試（佢唔喺 retryOnceOnDeadlock 入面），所以一次失敗就係失敗。
      if (mode === "always-fail" || name === "reveal") {
        await assert.rejects(() => call(service));
        assert.equal(reports(), 0, `${name} ${mode}: nothing is reported`);
      } else {
        await call(service);
        assert.equal(reports(), 1, `${name} ${mode}: exactly one report after the retry commits`);
      }
    }
  }
});

test("DEF-047: a system-admin bank operation that fails is not reported", async () => {
  const { service } = harness({ roles: ["system-admin"], statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint: "uq_supplier_bank_blind_index" } });
  const warned = [];
  service.logger = { warn: (...args) => warned.push(args), error() {} };
  await assert.rejects(() => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "break-glass 新增帳戶原因" }));
  assert.deepEqual(warned.filter(([event]) => event === "supplier.bank.privileged_use"), []);
});

test("a bank account belonging to another Supplier is not found rather than refused", async () => {
  // 設計 §6.3：唔屬於你嘅嘢一律回 404，唔可以靠錯誤碼分辨「存在但唔俾你掂」。
  const { service } = harness({ row: null });
  for (const call of [
    (service) => service.update({ ...actor, ...bankDetails, supplierId: 8, bankAccountId: 41, version: 1, reason: "IDOR 測試原因" }),
    (service) => service.setDefault({ ...actor, supplierId: 8, bankAccountId: 41, version: 1, reason: "IDOR 測試原因" }),
    (service) => service.deactivate({ ...actor, supplierId: 8, bankAccountId: 41, version: 1, reason: "IDOR 測試原因" })
  ]) {
    await assert.rejects(() => call(service), (error) => error.statusCode === 404);
  }
});

test("TC-115 (AUTH-005): every write re-checks the permission, so a revoked token cannot keep writing", async () => {
  // assertActorFresh 只比對 claim 同現況，佢唔執行任何 permission。一個誠實地冇
  // bank.mgmt 嘅 caller 要喺呢度停低。
  const { service } = harness({ permissions: ["supplier.view"] });
  for (const call of [
    (s) => s.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "撤權測試原因" }),
    (s) => s.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "撤權測試原因" }),
    (s) => s.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "撤權測試原因" }),
    (s) => s.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "撤權測試原因" })
  ]) {
    await assert.rejects(() => call(service), (error) => error.publicCode === "BANK_PERMISSION_LOST");
  }
});

test("reveal needs bank.view specifically, not bank.mgmt", async () => {
  // AC-023：只有 supplier.view 嘅人直接要求完整值亦都被後端拒絕。而 bank.mgmt 係
  // 「管理」唔係「查看」—— 設計 §6.6 兩條 route 嘅 policy 就係唔同。
  const { service } = harness({ permissions: ["supplier.view", "supplier.bank.mgmt"] });
  await assert.rejects(
    () => service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "查看完整帳號測試原因" }),
    (error) => error.publicCode === "BANK_PERMISSION_LOST"
  );
});

test("reveal writes the audit inside the transaction and only returns the account after it commits", async () => {
  // 次序係呢個 method 嘅全部重點：一個「先回帳號、事後補 audit」嘅實作喺 audit 寫入
  // 失敗嗰陣會派咗個帳號出去而冇任何紀錄 —— 而嗰個正正係最需要紀錄嘅情況。
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });
  const { service, audited, events } = harness({
    crypto,
    sealRow: {
      account_ciphertext: sealed.ciphertext, account_iv: sealed.iv,
      account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId
    }
  });
  const result = await service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "查看完整帳號測試原因" });

  assert.equal(result.accountNumber, NORMALIZED);
  assert.equal(audited.at(-1).action, "supplier.bank.reveal");
  assert.equal(events.at(-1)[0], "audit", "the audit is the last thing the transaction does");
  assert.deepEqual(audited.at(-1).detail, { after: { revealed: true } },
    "the audit records that someone looked, not what they saw");
  assert.ok(!JSON.stringify(audited.at(-1)).includes(NORMALIZED));
});

test("TC-105 (AUD-003): a reveal whose audit fails returns no account at all", async () => {
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });
  const { service } = harness({
    crypto,
    sealRow: {
      account_ciphertext: sealed.ciphertext, account_iv: sealed.iv,
      account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId
    }
  });
  service.audit = { async record() { throw new Error("audit store unavailable"); } };
  let thrown = null;
  try {
    await service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "稽核失敗測試原因" });
  } catch (error) {
    thrown = error;
  }
  // 稽核儲存壞咗係 server 自己嘅問題，所以佢確實應該係 500 —— 重點係**冇帳號**
  // 走出去，唔係個狀態碼。
  assert.ok(thrown, "a reveal whose audit fails must not resolve");
  assert.equal(thrown.code, "DATABASE_TRANSACTION_FAILED");
  assert.ok(!JSON.stringify({ m: thrown.message, c: String(thrown.cause?.message ?? "") }).includes(NORMALIZED),
    "and the failure must not carry the account it was about to return");
});

test("a reveal of a tampered row fails instead of returning something", async () => {
  // 解密喺交易入面做：解唔到就成個交易 rollback，唔會留低一筆「有人睇過」但其實
  // 乜都冇睇到嘅稽核。
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });
  const broken = Buffer.from(sealed.ciphertext);
  broken[0] ^= 0x01;
  const { service, audited } = harness({
    crypto,
    sealRow: {
      account_ciphertext: broken, account_iv: sealed.iv,
      account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId
    }
  });
  // 設計 §8.3、§6：一個竄改咗嘅行係通用 500 —— 唔話俾 caller 聽點解。之前佢係一個具名
  // 422 BANK_ACCOUNT_UNREADABLE，同「key 唔喺 ring」收埋做同一個 code（DEF-026）。
  // 日誌照樣分得出兩者（見下面嗰條 log 測試）。
  let thrown = null;
  try {
    await service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "竄改資料測試原因" });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown);
  assert.equal(thrown.statusCode, 500);
  assert.equal(thrown.publicCode, "INTERNAL_SERVER_ERROR", "an integrity failure is not explained to the caller");
  assert.equal(thrown.code, "BANK_ACCOUNT_INTEGRITY_FAILED");
  assert.ok(!thrown.publicMessage.includes(NORMALIZED));
  assert.equal(audited.length, 0, "no audit row may claim a reveal that never produced an account");
});

test("an account the normalizer cannot represent is refused, and the error does not echo it", async () => {
  // DEF-021／HD-029 喺 service 層嘅出口：設計 §6.6 講明 validation error 同
  // ApplicationError.details 都唔可以包含 accountNumber。
  const { service } = harness();
  let thrown = null;
  try {
    await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: "ÅB12345", reason: "非法字元測試原因" });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "a character the normalizer cannot represent must not be silently deleted");
  // REV-035 H-1：HD-029 揀呢個做法嘅理由係「用戶見到、改得到」。一個 500 兩樣都唔係，
  // 所以個 contract 係 400 加一個具名 code，唔淨係「有拋嘢」。
  assert.equal(thrown.statusCode, 400, "a rejected account is the caller's input problem, not a server fault");
  assert.equal(thrown.publicCode, "BANK_ACCOUNT_INVALID");
  assert.deepEqual(thrown.publicDetails ?? thrown.details, { field: "accountNumber" });
  assert.ok(!JSON.stringify({ message: thrown.message, details: thrown.details ?? null }).includes("B12345"),
    "a validation error must never echo the account it rejected");

  // REV-035 H-2 嗰批：NFKC 之前會將佢哋洗白成純 [0-9A-Z]，所以佢哋一定要行到呢度。
  for (const laundered of ["12\u00b2345", "1\u2461345", "\u1d2e12345", "\u24b712345", "\u00df12345"]) {
    await assert.rejects(
      () => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: laundered, reason: "相容性折疊測試原因" }),
      (error) => error.statusCode === 400 && error.publicCode === "BANK_ACCOUNT_INVALID",
      `${JSON.stringify(laundered)} must not be folded into a different account`
    );
  }

  // 而一個完全冇帳號嘅 create 亦都係 400，唔係 500 —— 之前佢一路行到 crypto 先死。
  await assert.rejects(
    () => service.create({ ...actor, ...bankDetails, supplierId: 7, reason: "缺少帳號測試原因" }),
    (error) => error.statusCode === 400 && error.publicCode === "BANK_ACCOUNT_INVALID"
  );
});

test("every write demands a reason, because the audit is useless without one", async () => {
  const { service } = harness();
  for (const call of [
    (s) => s.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "短" }),
    (s) => s.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "" }),
    (s) => s.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1 }),
    (s) => s.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "    " }),
    (s) => s.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "x" })
  ]) {
    await assert.rejects(() => call(service), (error) => error.publicCode === "SUPPLIER_REASON_REQUIRED");
  }
});

test("a stale version is a conflict on every write path", async () => {
  const { service } = harness();
  for (const call of [
    (s) => s.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 99, reason: "版本衝突測試原因" }),
    (s) => s.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 99, reason: "版本衝突測試原因" }),
    (s) => s.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 99, reason: "版本衝突測試原因" })
  ]) {
    await assert.rejects(() => call(service), (error) => error.publicCode === "VERSION_CONFLICT");
  }
});

test("an inactive account is mask-only and cannot be revealed or logged as revealed", async () => {
  const { service, audited, events } = harness({ row: bankRow({ status: "inactive" }), sealRow: {} });
  const result = await service.list({ ...actor, supplierId: 7, includeInactive: true });
  assert.deepEqual(result.items, [{ id: 41, maskedAccountNumber: "**** 9001", status: "inactive" }]);
  assert.ok(!allSql(events).includes("account_ciphertext"));
  await assert.rejects(() => service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "核對停用帳戶" }),
    (error) => error.statusCode === 409 && error.publicCode === "BANK_ACCOUNT_INACTIVE");
  assert.equal(audited.length, 0);
});

test("an inactive account cannot be updated, defaulted or deactivated again", async () => {
  const { service } = harness({ row: bankRow({ status: "inactive" }) });
  for (const call of [
    (s) => s.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, reason: "已停用測試原因" }),
    (s) => s.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "已停用測試原因" }),
    (s) => s.deactivate({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "已停用測試原因" })
  ]) {
    await assert.rejects(() => call(service), (error) => error.publicCode === "BANK_ACCOUNT_INACTIVE");
  }
});


test("duplicate detection asks the same question as the unique index, inactive rows included", async () => {
  // REV-035 H-3：個 UNIQUE(supplier_id, blind_index_key_id, account_blind_index) 冇
  // status 謂詞，所以 service 過濾 status = 'active' 就會同資料庫唔同意。而「停用咗，
  // 再加返同一個帳號」正正係使用者會行嘅路（FR-BANK-005 令停用係唯一嘅退役方式），
  // 結果會由一個清楚嘅 409 變成一個 ER_DUP_ENTRY 500。
  const { service, events } = harness({ duplicates: [{ id: 40, supplier_id: 7, supplier_code: "SUP-007" }] });
  await assert.rejects(
    () => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "查重範圍測試原因" }),
    (error) => error.publicCode === "BANK_ACCOUNT_DUPLICATE"
  );
  const lookup = events.find(([kind, sql]) => kind === "query" && sql.includes("JOIN suppliers s"));
  assert.ok(!lookup[1].includes("b.status"),
    "filtering by status makes the service disagree with the index that actually enforces the rule");
});

test("a create that loses the race is a 409, not a 500 carrying the blind index", async () => {
  // 設計 §2.5：DB unique 係競態下最後防線，service 預查只為回傳較清晰嘅公開錯誤 ——
  // 所以兩者要講同一句。查重讀唔上鎖，所以兩個並發嘅 create 都可以讀到「冇重覆」。
  const duplicate = harness({ statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint: "uq_supplier_bank_blind_index" } });
  let thrown = null;
  try {
    await duplicate.service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "競態查重測試原因" });
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown.statusCode, 409);
  assert.equal(thrown.publicCode, "BANK_ACCOUNT_DUPLICATE");
  assert.ok(!JSON.stringify({ m: thrown.message, c: String(thrown.cause?.message ?? "") }).includes("Duplicate entry"),
    "the driver's message embeds the raw blind index; it must not travel with the domain error");

  // 撞到 default slot 嗰條就係另一件事，唔可以報成「重覆帳戶」。
  const raced = harness({ statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint: "uq_supplier_bank_default" } });
  await assert.rejects(
    () => raced.service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, isDefault: true, reason: "預設競態測試原因" }),
    (error) => error.publicCode === "BANK_ACCOUNT_DEFAULT_RACE"
  );
});

test("the masked list is gated on supplier.view", async () => {
  // REV-035 M-1：每條寫入路徑同 reveal 都有第二層檢查，唯獨呢條讀路徑冇。
  const { service } = harness({ permissions: ["supplier.bank.view", "supplier.bank.mgmt"] });
  await assert.rejects(
    () => service.list({ ...actor, supplierId: 7 }),
    (error) => error.publicCode === "BANK_PERMISSION_LOST" && error.statusCode === 403
  );
  const allowed = harness({ permissions: ["supplier.view"] });
  const result = await allowed.service.list({ ...actor, supplierId: 7 });
  assert.equal(result.items.length, 1, "supplier.view alone is enough for the masked list (AC-023)");
});

test("a caller who never had the permission gets 403, not a conflict", async () => {
  // 409 會叫佢「重新載入再試」，一個永遠唔會成功嘅建議。
  const { service } = harness({ permissions: ["supplier.view"] });
  await assert.rejects(
    () => service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "權限測試原因" }),
    (error) => error.statusCode === 403
  );
});

test("a bank account not found reports a well-formed code", async () => {
  // supplierChildNotFound("bank account") 會砌出 SUPPLIER_BANK ACCOUNT_NOT_FOUND ——
  // 一個帶住空格嘅 error code，client 上面對唔到任何嘢。
  const { service } = harness({ row: null });
  let thrown = null;
  try {
    await service.setDefault({ ...actor, supplierId: 8, bankAccountId: 41, version: 1, reason: "找不到測試原因" });
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown.publicCode, "SUPPLIER_BANK_NOT_FOUND");
  assert.ok(!thrown.publicCode.includes(" "));
  assert.match(thrown.publicMessage, /銀行帳戶/u, "and a label a person can read, not 子資料");
});


test("the duplicate translation covers update and setDefault, not just create", async () => {
  // REV-036 M-2：預查正正就係輸競態嗰個，所以翻譯要蓋埋佢哋 —— 否則一個輸咗競態嘅
  // update 或者 setDefault 一樣係 500。
  const updating = harness({
    statementFails: { on: "SET account_holder_name", constraint: "uq_supplier_bank_blind_index" }
  });
  await assert.rejects(
    () => updating.service.update({ ...actor, ...bankDetails, supplierId: 7, bankAccountId: 41, version: 1, accountNumber: ACCOUNT, reason: "更新競態測試原因" }),
    (error) => error.statusCode === 409 && error.publicCode === "BANK_ACCOUNT_DUPLICATE"
  );

  const defaulting = harness({
    statementFails: { on: "SET is_default = 1", constraint: "uq_supplier_bank_default" }
  });
  await assert.rejects(
    () => defaulting.service.setDefault({ ...actor, supplierId: 7, bankAccountId: 41, version: 1, reason: "預設競態測試原因" }),
    (error) => error.statusCode === 409 && error.publicCode === "BANK_ACCOUNT_DEFAULT_RACE"
  );
});

test("the duplicate translation reads the driver code through the wrapper, not off the top-level error", async () => {
  // REV-036 H-1 嘅直接控制：個 fake 而家包一層，所以一個「淨係睇 error.code」嘅守衛
  // 會喺呢度紅。少咗呢個測試，嗰個修正同一個壞守衛分辨唔出。
  const { service } = harness({
    statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint: "uq_supplier_bank_blind_index" }
  });
  let thrown = null;
  try {
    await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "包裝錯誤測試原因" });
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown.publicCode, "BANK_ACCOUNT_DUPLICATE",
    "the driver code lives on error.cause once MySqlDatabaseExecutor has wrapped the statement");
  // 而一個**唔同**約束嘅 duplicate 唔可以當成「重覆帳戶」。
  const other = harness({
    statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint: "uq_supplier_bank_crypto_context" }
  });
  await assert.rejects(
    () => other.service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, reason: "其他約束測試原因" }),
    // 未經翻譯就原樣上去 —— MySqlDatabaseOperationError 繼承 ApplicationError，所以
    // withTransaction 唔會再包一層。生產嘅錯誤鏈係兩節：operation error → driver。
    // 一個我哋唔識嘅約束唔應該扮成「重覆帳戶」，佢應該照樣係一個 500。
    (error) => error.code === "DATABASE_OPERATION_FAILED" && error.statusCode === 500
      && error.cause?.code === "ER_DUP_ENTRY",
    "an unrelated constraint must pass through untranslated"
  );
});

test("an unreadable row is logged as an error, and tampering and a missing key are told apart", async () => {
  // REV-036 M-1：systemLogger 係 error(event, message, context)。第一版傳兩個
  // argument，個 payload 跌咗入 message 個位。之前呢度係 warn；設計 §12 要求 integrity
  // 同 key 錯誤即時 critical alert，所以而家係 error，而兩種情況有兩個唔同 event。
  const crypto = realCrypto();
  const sealed = crypto.encryptAccountNumber({ supplierId: 7, cryptoContext: "ctx-41", accountNumber: ACCOUNT });

  const logged = async (sealRow) => {
    const errors = [];
    const { service } = harness({ crypto, sealRow });
    service.logger = { error: (...args) => errors.push(args), warn() {} };
    const thrown = await service.reveal({ ...actor, supplierId: 7, bankAccountId: 41, reason: "日誌測試原因" })
      .then(() => null, (error) => error);
    return { errors, thrown };
  };

  const broken = Buffer.from(sealed.ciphertext);
  broken[0] ^= 0x01;
  const tampered = await logged({ account_ciphertext: broken, account_iv: sealed.iv,
    account_auth_tag: sealed.authTag, encryption_key_id: sealed.encryptionKeyId });
  const missing = await logged({ account_ciphertext: sealed.ciphertext, account_iv: sealed.iv,
    account_auth_tag: sealed.authTag, encryption_key_id: "gone-key" });

  for (const [label, run, event, status, publicCode] of [
    ["tampered", tampered, "supplier.bank.integrity_failed", 500, "INTERNAL_SERVER_ERROR"],
    ["missing key", missing, "supplier.bank.key_unavailable", 503, "BANK_KEY_UNAVAILABLE"]
  ]) {
    assert.equal(run.errors.length, 1, `${label}: logged once`);
    assert.equal(run.errors[0].length, 3, `${label}: error takes (event, message, context)`);
    const [loggedEvent, message, context] = run.errors[0];
    assert.equal(loggedEvent, event, `${label}: its own event`);
    assert.equal(typeof message, "string");
    assert.equal(context.bankAccountId, 41);
    assert.ok(!JSON.stringify(run.errors[0]).includes(NORMALIZED), `${label}: the log must not carry the account`);
    assert.ok(!JSON.stringify(run.errors[0]).includes("gone-key"), `${label}: nor the key id`);
    assert.equal(run.thrown?.statusCode, status, `${label}: ${status}`);
    assert.equal(run.thrown?.publicCode, publicCode);
    assert.ok(!String(run.thrown?.publicMessage).includes("gone-key"), `${label}: the public message does not name the key`);
  }
});


test("an INSERT that can violate two constraints is asked about both", async () => {
  // REV-037 H-1：邊條約束會爆係由**資料**決定，唔係由 caller 嘅意圖決定。一句帶
  // is_default = 1 嘅 INSERT 兩條都違反得到，所以淨係問一條就會走甩另一條 —— 而
  // 一個 Supplier 嘅第一個銀行帳戶通常就係剔住「設為預設」嘅，即係 create 最常見
  // 嗰個形狀。四格全部要覆蓋，唔可以淨係對角線嗰兩格。
  const cells = [
    [false, "uq_supplier_bank_blind_index", "BANK_ACCOUNT_DUPLICATE"],
    [true, "uq_supplier_bank_default", "BANK_ACCOUNT_DEFAULT_RACE"],
    // 呢格就係壞咗嗰格：想做預設，但爆嘅係帳號重覆。
    [true, "uq_supplier_bank_blind_index", "BANK_ACCOUNT_DUPLICATE"]
  ];
  for (const [isDefault, constraint, expected] of cells) {
    const { service } = harness({
      statementFails: { on: "INSERT INTO supplier_bank_accounts", constraint }
    });
    let thrown = null;
    try {
      await service.create({ ...actor, ...bankDetails, supplierId: 7, accountNumber: ACCOUNT, isDefault, reason: "雙約束測試原因" });
    } catch (error) {
      thrown = error;
    }
    assert.equal(thrown.publicCode, expected, `isDefault=${isDefault} violating ${constraint}`);
    assert.equal(thrown.statusCode, 409);
    assert.ok(!JSON.stringify({ m: thrown.message, c: String(thrown.cause?.message ?? "") }).includes("Duplicate entry"),
      "the driver's message carries the raw blind index and must not travel with the domain error");
  }
});
