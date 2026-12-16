import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CustomerService } from "../src/modules/customer/CustomerService.js";

const view = ["customer.view"];
const bankView = [...view, "customer.bank.view"];
const fixtures = `WITH customers(id, status, updated_at) AS (VALUES (1,'active',1),(2,'active',2),(3,'archived',3)),
  customer_bank_accounts(customer_id,status) AS (VALUES (1,'active'),(2,'inactive')),
  customer_attachments(customer_id,sensitivity,document_type,status) AS (VALUES
    (1,'bank_sensitive','bank_proof','active'),
    (2,'general','contract','inactive'),(2,'bank_sensitive','other','active'),
    (3,'general','contract','active')) `;

async function results(missing, permissions) {
  const db = new DatabaseSync(":memory:");
  try {
    const connection = {
      async query(sql, params) {
        if (sql.includes("SELECT c.*")) return [params.map(id => ({ id, status: "active", updated_at: 1 }))];
        return [db.prepare(fixtures + sql).all(...params)];
      }
    };
    const service = new CustomerService({
      database: { withTransaction: work => work(connection) },
      time: { nowMs: () => 1 },
      actorVerifier: async reader => { assert.equal(reader, connection); return { permissions }; }
    });
    const page = await service.list({ actorId: 1, claimedPermissions: bankView, missing, includeArchived: true });
    assert.equal(page.total, page.items.length);
    return page.items.map(item => item.id);
  } finally {
    db.close();
  }
}

for (const [filter, expected, allowed, denied, code] of [
  ["bank", [3, 2], bankView, view, "BANK_PERMISSION_LOST"],
  ["generalAttachment", [2, 1], view, [], "CUSTOMER_ATTACHMENT_PERMISSION_LOST"],
  ["bankProof", [3, 2], bankView, view, "BANK_PERMISSION_LOST"]
]) {
  test(`Customer missing ${filter} filters active records for an authorized reader`, async () => {
    assert.deepEqual(await results(filter, allowed), expected);
  });
  test(`Customer missing ${filter} rejects stale grants in a combined filter`, async () => {
    await assert.rejects(results(["paymentTerm", filter], denied),
      error => error.statusCode === 403 && error.publicCode === code);
  });
}

test("Customer with only bank proof lacks general attachments for both readers but has bank proof", async () => {
  assert.deepEqual(await results("generalAttachment", bankView), await results("generalAttachment", view));
  assert.ok((await results("generalAttachment", view)).includes(1));
  assert.ok(!(await results("bankProof", bankView)).includes(1));
});

test("Customer with only inactive general evidence still lacks it when filters intersect", async () => {
  assert.deepEqual(await results(["generalAttachment", "bankProof", "bank"], bankView), [2]);
});
