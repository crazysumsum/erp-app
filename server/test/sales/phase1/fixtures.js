import { randomUUID, randomBytes } from "node:crypto";
import mysql from "mysql2/promise";
import { MySqlDatabaseService } from "../../../src/services/mysqldatabase/MySqlDatabaseService.js";
import { RequestContextService } from "../../../src/services/context/RequestContextService.js";

// Direct service fixtures need a current request store, while HTTP/Job stores
// retain their real identity. Keep the actual database and executor unchanged.
export function enterSalesFixtureRequests(database) {
  const original=database.withTransaction;
  database.withTransaction=function(work,options){
    if(this.context.get())return original.call(this,work,options);
    return this.context.storage.run({databaseTransaction:null,signal:null},()=>original.call(this,work,options));
  };
  return ()=>{database.withTransaction=original;};
}

// Existing Sales unit programs supply domain facts; only these fixed lifecycle
// and empty Fulfillment-classification facts are added. This is not native proof.
export function salesMemoryDatabase(program) {
  const connection={
    async query(input,parameters=[],options){
      const sql=input.sql??input;
      if(sql==="SELECT GET_LOCK(?,0) AS acquired")return [[{acquired:1}]];
      if(sql==="SELECT RELEASE_LOCK(?) AS released")return [[{released:1}]];
      if(["SET TRANSACTION ISOLATION LEVEL REPEATABLE READ","SET TRANSACTION ISOLATION LEVEL READ COMMITTED"].includes(sql))return [[],[]];
      if(sql==="SELECT * FROM fulfillment_operation_requests WHERE event_id=? LIMIT 2 FOR SHARE")return [[],[]];
      return program.query(sql,parameters,options);
    },
    execute:(input,parameters,options)=>program.execute(input.sql??input,parameters,options),
    beginTransaction:async()=>program.beginTransaction?.(),
    commit:async()=>program.commit?.(),
    rollback:async()=>program.rollback?.(),
    release(){},destroy(){}
  };
  const context=new RequestContextService({services:{require:()=>({timestamp:()=>1})}});
  const database=new MySqlDatabaseService({context,logger:{},pool:{query:(...args)=>connection.query(...args),getConnection:async()=>connection},
    config:{database:"sales-fixture-memory",queryTimeoutMs:2500,acquireTimeoutMs:5000,transactionTimeoutMs:5000,abandonedConnectionAction:"destroy"}});
  enterSalesFixtureRequests(database);
  return database;
}

export async function lockSalesFixture(db) {
  // ponytail: serialize fixture DDL per schema; real transaction races run inside each test.
  const [[row]] = await db.query("SELECT GET_LOCK(CONCAT(DATABASE(), ':sales-p1-fixture-ddl'), 30) AS acquired");
  if (row.acquired !== 1) throw new Error("Sales fixture DDL lease unavailable");
  // The connection owns this lease until its registered cleanup calls end().
}

export async function createTestCurrency(db, _cleanup, now) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const code = [...randomBytes(3)].map(byte => String.fromCharCode(65 + byte % 26)).join("");
    try {
      await db.execute("INSERT INTO currencies (code,name,decimal_places,status,version,created_at,updated_at) VALUES (?, 'Test currency', 2, 'active', 1, ?, ?)", [code, now, now]);
      // Committed multi-connection fixtures retain their private master codes.
      return code;
    } catch (error) { if (error.code !== "ER_DUP_ENTRY") throw error; }
  }
  throw new Error("Unable to allocate a private test currency");
}

export async function migrationFixture(t, tables) {
  const db = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    socketPath: process.env.DB_SOCKET_PATH, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  let admin;
  const ddl = { async query(sql, args = []) {
    if (!/^\s*(CREATE|DROP) TRIGGER\b/iu.test(sql)) throw new TypeError("Sales fixture admin connection is for trigger DDL only");
    if (!admin) {
      if (process.env.DB_ADMIN_USER === undefined && process.env.DB_ADMIN_PASSWORD === undefined) admin = db;
      else {
        if (!process.env.DB_ADMIN_USER || process.env.DB_ADMIN_PASSWORD === undefined) throw new Error("Sales fixture requires both DB_ADMIN_USER and DB_ADMIN_PASSWORD");
        admin = await mysql.createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
          socketPath: process.env.DB_SOCKET_PATH, user: process.env.DB_ADMIN_USER, password: process.env.DB_ADMIN_PASSWORD, database: process.env.DB_NAME });
      }
    }
    return admin.query(sql, args);
  } };
  const prefix = `p1_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const names = Object.fromEntries(tables.map((table, index) => [table, `${prefix}_${index}`]));
  const cleanup = [], beforeParents = [];
  t.after(async () => { try { for (const table of Object.values(names).reverse()) await db.query(`DROP TABLE IF EXISTS ${table}`);
    for (const action of [...beforeParents.reverse(), ...cleanup.reverse()]) await action(); } finally { try { if (admin && admin !== db) await admin.end(); } finally { await db.end(); } } });
  await lockSalesFixture(db);
  const scoped = { async query(sql, args = []) {
    // Quoted metadata names must follow the fixture tables. Only trigger messages stay literal.
    sql = sql.split(/(\bMESSAGE_TEXT\s*=\s*'(?:[^']|'')*')/iu).map((part, index) => {
      if (index % 2) return part;
      for (const [source, target] of Object.entries(names)) part = part.replace(new RegExp(`\\b${source}\\b`, "gu"), target);
      part = part.replace(/\b(fk|chk|trg)_sales_([a-z_]+)\b/gu, `$1_${prefix}_$2`);
      return part;
    }).join("");
    const connection = /^\s*CREATE TRIGGER\b/iu.test(sql) ? ddl : db;
    const result = await connection.query(sql, args.map(arg => names[arg] ?? (typeof arg === "string" ? arg.replace(/^trg_sales_/u, `trg_${prefix}_`) : arg)));
    if (Array.isArray(result[0])) for (const row of result[0]) {
      const original = Object.keys(names).find(name => names[name] === row.target);
      if (original) row.target = original;
      if (typeof row.name === "string") row.name = row.name.replace(`trg_${prefix}_`, "trg_sales_");
    }
    return result;
  } };
  const now = Date.now();
  async function insert(table, row, key = "id") {
    const [result] = await db.query(`INSERT INTO ${table} SET ?`, row);
    const id = key === "id" ? Number(result.insertId) : row[key];
    if (table !== "payment_terms" && table !== "currencies") cleanup.push(() => db.execute(`DELETE FROM ${table} WHERE ${key} = ?`, [id]));
    return id;
  }
  const currency = await createTestCurrency(db, cleanup, now);
  const uomId = await insert("item_uoms", { code: prefix, name: "Each", status: "active", created_at: now, updated_at: now });
  const customerId = await insert("customers", { customer_code: prefix, customer_code_key: prefix, legal_name: prefix,
    legal_name_key: prefix, default_currency_code: currency, status: "active", version: 1, created_at: now, updated_at: now });
  const itemId = await insert("items", { name: prefix, status: "active", created_at: now, updated_at: now });
  const skuId = await insert("item_skus", { item_id: itemId, sku_code: prefix, sku_name: prefix, status: "active", created_at: now, updated_at: now });
  const skuUomId = await insert("item_sku_uoms", { sku_id: skuId, uom_id: uomId, to_base_factor: 1, is_base: 1,
    is_default_sale: 1, created_at: now, updated_at: now });
  const warehouseId = await insert("inventory_warehouses", { warehouse_code: prefix, normalized_code: prefix, warehouse_name: prefix,
    status: "ACTIVE", created_at: now, updated_at: now });
  return { db, ddl, scoped, names, now, currency, customerId, itemId, skuId, skuUomId, warehouseId, insert, cleanup, beforeParents };
}
