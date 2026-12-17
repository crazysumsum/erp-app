import { refundError } from "./refundErrors.js";
import { REFUND_KINDS } from "./refundTypes.js";

function summary(row, kind) {
  return {
    id: Number(row.id), number: row.refund_number, status: row.status, version: Number(row.version),
    creditNoteId: row.credit_note_id === null ? null : Number(row.credit_note_id), creditNoteNumber: row.credit_note_number,
    [kind.original.key]: row.original_id === null ? null : Number(row.original_id), [kind.original.numberKey]: row.original_number,
    [kind.partyKey]: Number(row[kind.party]), partyName: row.party_name,
    currencyCode: row.currency_code, currencyDecimalPlaces: Number(row.currency_decimal_places),
    refundDate: row.refund_date, amount: row.amount, paymentMethod: row.payment_method, reference: row.reference
  };
}

function availableActions(row, permitted) {
  if (!permitted) return [];
  if (row.status === "DRAFT") return row.source_status === "CONFIRMED" ? ["confirm", "cancel"] : ["cancel"];
  return row.status === "CONFIRMED" ? ["void"] : [];
}

export class RefundInquiryService {
  constructor({ database, kind }) {
    this.database = database;
    this.kind = REFUND_KINDS[kind];
  }

  async list(query = {}) {
    const { refund, original } = this.kind;
    const { page = 1, pageSize = 20, creditNoteId, status, [original.key]: originalId } = query;
    if (creditNoteId !== undefined && originalId !== undefined) throw refundError("REFUND_INPUT_INVALID", { field: "source" });
    const clauses = [], parameters = [];
    if (creditNoteId !== undefined) {
      clauses.push("r.credit_note_id = ?");
      parameters.push(creditNoteId);
    }
    if (originalId !== undefined) {
      clauses.push(`r.${original.column} = ?`);
      parameters.push(originalId);
    }
    if (status !== undefined) {
      clauses.push("r.status = ?");
      parameters.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.database.withTransaction(async tx => {
      const [[{ total }]] = await tx.query(`SELECT COUNT(*) AS total FROM ${refund} r ${where}`, parameters);
      const [rows] = await tx.query(`SELECT ${this.#summaryColumns()} ${this.#from()}
        ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`, [...parameters, pageSize, (page - 1) * pageSize]);
      return { items: rows.map(row => summary(row, this.kind)), total: Number(total), page, pageSize };
    }, { isolationLevel: "REPEATABLE READ" });
  }

  async get(id, permissions) {
    const [[row]] = await this.database.query(`SELECT ${this.#summaryColumns()}, r.notes, r.void_reason,
      r.created_by_label, r.confirmed_by_label, r.voided_by_label, r.created_at, r.confirmed_at, r.voided_at,
      COALESCE(c.status, o.status) AS source_status ${this.#from()} WHERE r.id = ?`, [id]);
    if (!row) throw refundError("REFUND_NOT_FOUND");
    return {
      ...summary(row, this.kind), notes: row.notes, voidReason: row.void_reason,
      createdByLabel: row.created_by_label, confirmedByLabel: row.confirmed_by_label, voidedByLabel: row.voided_by_label,
      createdAt: Number(row.created_at), confirmedAt: row.confirmed_at === null ? null : Number(row.confirmed_at),
      voidedAt: row.voided_at === null ? null : Number(row.voided_at),
      allowedActions: availableActions(row, permissions.includes(this.kind.permission))
    };
  }

  #summaryColumns() {
    const { party, original } = this.kind;
    const name = party.replace("_id", "_name_snapshot");
    return `r.id, r.refund_number, r.status, r.version, r.credit_note_id, r.${party}, r.currency_code, r.amount, r.payment_method, r.reference,
      DATE_FORMAT(r.refund_date, '%Y-%m-%d') AS refund_date, c.credit_note_number,
      r.${original.column} AS original_id, o.${original.number} AS original_number,
      COALESCE(c.currency_decimal_places, o.currency_decimal_places) AS currency_decimal_places,
      COALESCE(c.${name}, o.${name}) AS party_name`;
  }

  #from() {
    const { refund, credit, original } = this.kind;
    return `FROM ${refund} r
      LEFT JOIN ${credit} c ON c.id = r.credit_note_id
      LEFT JOIN ${original.table} o ON o.id = r.${original.column}`;
  }
}
