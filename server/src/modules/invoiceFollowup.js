import { apError } from "./accounts-payable/apErrors.js";
import { arError } from "./ar/arErrors.js";

const sources = {
  ap: { invoices: "ap_invoices", followups: "ap_invoice_followups", party: "supplier_id", key: "supplierId", error: apError },
  ar: { invoices: "ar_invoices", followups: "ar_invoice_followups", party: "customer_id", key: "customerId", error: arError }
};

export async function readFollowup(tx, side, id) {
  const [[row]] = await tx.query(`SELECT notes, version, updated_at, updated_by_label FROM ${sources[side].followups} WHERE invoice_id = ?`, [id]);
  return row ? { notes: row.notes, version: Number(row.version), updatedAt: Number(row.updated_at), updatedByLabel: row.updated_by_label }
    : { notes: "", version: 0, updatedAt: null, updatedByLabel: null };
}

// 先鎖原票，與作廢及兩人同時首次儲存互斥。跟進版本不影響原件。
export async function writeFollowup(tx, side, id, payload, { actor, nowMs }) {
  const { invoices, followups, party, key, error } = sources[side];
  const [[invoice]] = await tx.query(`SELECT status, invoice_number, ${party} FROM ${invoices} WHERE id = ? FOR UPDATE`, [id]);
  if (!invoice) throw error(`${side.toUpperCase()}_INVOICE_NOT_FOUND`);
  if (invoice.status !== "CONFIRMED") throw error(`${side.toUpperCase()}_STATE_CONFLICT`);
  const [[previous]] = await tx.query(`SELECT version, CHAR_LENGTH(notes) AS length FROM ${followups} WHERE invoice_id = ? FOR UPDATE`, [id]);
  const previousVersion = Number(previous?.version ?? 0);
  if (previousVersion !== payload.version || previousVersion >= 4294967295) throw error("VERSION_CONFLICT", { currentVersion: previousVersion });
  const version = previousVersion + 1, length = [...payload.notes].length;
  const values = [payload.notes, version, nowMs, actor.id, actor.username, id];
  if (previous) {
    await tx.execute(`UPDATE ${followups} SET notes = ?, version = ?, updated_at = ?, updated_by = ?, updated_by_label = ? WHERE invoice_id = ?`, values);
  } else {
    await tx.execute(`INSERT INTO ${followups} (notes, version, updated_at, updated_by, updated_by_label, invoice_id) VALUES (?, ?, ?, ?, ?, ?)`, values);
  }
  return {
    summary: { id, version, length },
    audit: { action: "invoice.followup_updated", targetType: "INVOICE", targetId: id, label: invoice.invoice_number, [key]: Number(invoice[party]),
      detail: { previousVersion, version, previousLength: Number(previous?.length ?? 0), newLength: length } }
  };
}
