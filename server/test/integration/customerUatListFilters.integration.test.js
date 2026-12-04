import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";

const integrationTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const FILTER_OPTIONS = "/api/v1/customer-lookups/filter-options";

async function fixture(t) {
  const source = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: { ...source, application: { ...source.application, port: 0 } } });
  const db = app.services.require("mysqldatabase");
  const tag = `uatflt-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const ids = [];
  const roles = [];
  const subjects = [];
  const currencies = [];
  t.after(async () => {
    try {
      for (const [table, id] of ids.reverse()) await db.execute(`DELETE FROM ${table} WHERE id = ?`, [id]);
      for (const code of currencies) await db.execute("DELETE FROM currencies WHERE code = ?", [code]);
      for (const id of subjects) await db.execute("DELETE FROM fr_token_versions WHERE subject = ?", [id]);
      for (const id of roles) {
        await db.execute("DELETE FROM role_permissions WHERE role_id = ?", [id]);
        await db.execute("DELETE FROM roles WHERE id = ?", [id]);
      }
    } finally {
      await app.shutdown("customer_uat_list_filters_complete");
    }
  });

  async function insert(table, fields) {
    const columns = Object.keys(fields);
    const [result] = await db.execute(
      `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, Object.values(fields)
    );
    const id = Number(result.insertId);
    ids.push([table, id]);
    return id;
  }
  const actor = async (label, status = "active") => {
    const username = `${tag}-${label}`;
    const name = `Synthetic ${label}`;
    const id = await insert("users", { username, display_name: name, password_hash: "unused", status, created_at: now, updated_at: now });
    return { id, name, username };
  };
  async function token(permissions, label = "viewer") {
    const user = await actor(label);
    const role = `${tag}-${label}-role`;
    const [entry] = await db.execute("INSERT INTO roles (name, created_at) VALUES (?, ?)", [role, now]);
    roles.push(entry.insertId);
    await db.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [user.id, entry.insertId]);
    for (const permission of permissions) {
      const [grant] = await db.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE name = ?", [entry.insertId, permission]);
      assert.equal(grant.affectedRows, 1);
    }
    const subject = String(user.id);
    subjects.push(subject);
    const version = await app.services.require("tokenRevocation").currentVersion(subject);
    return app.services.require("jwt").issue({ roles: [role], permissions }, { subject, version, authTime: Math.floor(now / 1000) });
  }

  const term = (name, status) => insert("payment_terms", {
    code: `${tag}-${name}`, code_key: `${tag}-${name}`, name, calculation_type: "IMMEDIATE",
    status, version: 1, created_at: now, updated_at: now
  });
  const catalog = (table, name) => insert(table, {
    code: tag, code_key: tag, name, status: "inactive", version: 1, created_at: now, updated_at: now
  });
  async function currency(status) {
    // The fixture may run alongside other integration files. Retry only on a synthetic code collision.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
      try {
        await db.execute("INSERT INTO currencies (code, name, decimal_places, status, version, created_at, updated_at) VALUES (?, ?, 2, ?, 1, ?, ?)",
          [code, `Synthetic ${code}`, status, now, now]);
        currencies.push(code);
        return code;
      } catch (error) {
        if ((error.cause?.code ?? error.code) !== "ER_DUP_ENTRY") throw error;
      }
    }
    throw new Error("No free synthetic currency code after 20 attempts");
  }
  const customer = (label, fields) => insert("customers", {
    customer_code: `${tag}-${label}`, customer_code_key: `${tag}-${label}`,
    legal_name: `${tag} ${label}`, legal_name_key: `${tag} ${label}`,
    created_at: now, updated_at: now, ...fields
  });
  const { url } = await app.start();
  async function get(credential, route, query) {
    const target = new URL(route, url);
    if (query) target.search = new URLSearchParams(query).toString();
    const response = await fetch(target, { headers: { Authorization: `Bearer ${credential}` } });
    return { status: response.status, body: await response.json() };
  }
  return { db, tag, now, actor, token, term, catalog, currency, customer, get };
}

integrationTest("Customer list filters retain inclusive Hong Kong date bounds and safe list/detail labels", async (t) => {
  const { db, tag, now, actor, token, term, catalog, currency, customer, get } = await fixture(t);
  const viewer = await token(["customer.view"]);
  const hkStart = Date.parse("2026-12-04T00:00:00.000+08:00");
  const hkEnd = Date.parse("2026-12-04T23:59:59.999+08:00");
  const [activeCode, inactiveCode] = [await currency("ACTIVE"), await currency("INACTIVE")];
  const [firstTerm, secondTerm] = [await term("Synthetic terms A", "ACTIVE"), await term("Synthetic terms B", "INACTIVE")];
  const [firstManager, secondManager] = [await actor("manager-a"), await actor("manager-b", "disabled")];
  const category = await catalog("customer_categories", "Synthetic category");
  const industry = await catalog("customer_industries", "Synthetic industry");
  const territory = await catalog("customer_territories", "Synthetic territory");
  const first = await customer("one", {
    default_currency_code: activeCode, default_payment_term_id: firstTerm, account_manager_user_id: firstManager.id,
    category_id: category, industry_id: industry, territory_id: territory, general_email: "synthetic@example.invalid",
    created_at: hkStart, updated_at: hkEnd
  });
  const second = await customer("two", {
    default_currency_code: inactiveCode, default_payment_term_id: secondTerm, account_manager_user_id: secondManager.id,
    created_at: hkStart - 1, updated_at: hkEnd + 1
  });
  for (const [id, status] of [[first, "normal"], [second, "on_hold"]]) {
    await db.execute("INSERT INTO customer_credit_profiles (customer_id, credit_status, last_change_reason, created_at, updated_at) VALUES (?, ?, 'Synthetic state', ?, ?)", [id, status, now, now]);
  }
  const path = "/api/v1/customers";
  const positiveFilters = [
    { currencyCode: activeCode }, { paymentTermId: firstTerm }, { accountManagerUserId: firstManager.id },
    { creditStatus: "normal" }, { createdFrom: hkStart, createdTo: hkEnd }, { updatedFrom: hkStart, updatedTo: hkEnd }
  ];
  for (const filter of positiveFilters) {
    const hits = await get(viewer, path, { q: tag, ...filter });
    assert.equal(hits.status, 200);
    assert.deepEqual(hits.body.data.items.map(row => row.id), [first], JSON.stringify(filter));
    const misses = await get(viewer, path, { q: `${tag}-two`, ...filter });
    assert.equal(misses.status, 200);
    assert.equal(misses.body.data.total, 0, JSON.stringify(filter));
  }
  const combined = await get(viewer, path, Object.assign({ q: tag }, ...positiveFilters));
  const [row] = combined.body.data.items;
  assert.equal(row.defaultPaymentTermName, "Synthetic terms A");
  assert.equal(row.accountManagerName, firstManager.name);
  assert.equal(row.generalEmail, "synthetic@example.invalid");
  assert.equal(row.creditStatus, "normal");
  const detailResult = await get(viewer, `${path}/${second}`);
  assert.equal(detailResult.status, 200);
  assert.equal(detailResult.body.data.defaultPaymentTermName, "Synthetic terms B");
  assert.equal(detailResult.body.data.accountManagerName, secondManager.name);
  const { body: { data: detail } } = await get(viewer, `${path}/${first}`);
  assert.deepEqual([detail.categoryName, detail.industryName, detail.territoryName], ["Synthetic category", "Synthetic industry", "Synthetic territory"]);
});

integrationTest("Customer filter options expose only referenced labels to customer.view", async (t) => {
  const { actor, token, term, currency, customer, get } = await fixture(t);
  const viewer = await token(["customer.view"]);
  const referenced = await currency("INACTIVE");
  const unreferenced = await currency("ACTIVE");
  const referencedTerm = await term("Synthetic linked term", "INACTIVE");
  const unusedTerm = await term("Synthetic unused term", "ACTIVE");
  const manager = await actor("linked-manager", "disabled");
  const unused = await actor("unused-manager");
  await customer("linked", { default_currency_code: referenced, default_payment_term_id: referencedTerm, account_manager_user_id: manager.id });
  const result = await get(viewer, FILTER_OPTIONS);
  assert.equal(result.status, 200);
  const { currencies, paymentTerms, accountManagers } = result.body.data;
  assert.equal(currencies.find(row => row.code === referenced)?.status, "INACTIVE");
  assert.equal(currencies.some(row => row.code === unreferenced), false);
  assert.equal(paymentTerms.find(row => row.id === referencedTerm)?.status, "INACTIVE");
  assert.equal(paymentTerms.some(row => row.id === unusedTerm), false);
  assert.deepEqual(accountManagers.find(row => row.id === manager.id), { id: manager.id, name: manager.name });
  assert.equal(accountManagers.some(row => row.id === unused.id), false);
  const unprivileged = await token(["customer.approval"], "no-view");
  const denied = await get(unprivileged, FILTER_OPTIONS);
  assert.equal(denied.status, 403);
  assert.equal(Object.hasOwn(denied.body, "data"), false);
});
