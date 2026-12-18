import { amountUnits, eventId, formatUnits, localDate, onlyFields, positiveId, reason, storedUnits, text } from "../ar/arCommand.js";
import { PAYMENT_METHODS } from "../ar/ArReceiptService.js";
import { confirmedRefundBalance, voidedRefundBalance } from "./refundBalance.js";
import { refundError } from "./refundErrors.js";
import { REFUND_KINDS } from "./refundTypes.js";

const MAX_VERSION = 4294967295;

function refundInput(parse, ...args) {
  try {
    return parse(...args);
  } catch (error) {
    if (error.code !== "AR_INPUT_INVALID") throw error;
    throw refundError("REFUND_INPUT_INVALID", error.publicDetails);
  }
}

function result(kind, row, action, voidReason) {
  const { id, refund_number: number, status, version, amount } = row;
  const source = row.credit_note_id == null
    ? { [kind.original.key]: Number(row[kind.original.column]) } : { creditNoteId: Number(row.credit_note_id) };
  return {
    summary: { id: Number(id), number, status, version: Number(version), amount },
    audit: {
      action: `refund.${action}`, targetType: "REFUND", targetId: Number(id), label: number ?? "",
      [kind.partyKey]: Number(row[kind.party]), ...(voidReason ? { reason: voidReason } : {}),
      detail: { version: Number(version), amount, currencyCode: row.currency_code, ...source }
    }
  };
}

function requireConfirmedSource(source, direct) {
  if (source.status !== "CONFIRMED") throw refundError(direct ? "REFUND_SOURCE_STATE_CONFLICT" : "REFUND_CREDIT_STATE_CONFLICT");
}

function assertRefundDate(time, nowMs, refundDate) {
  if (refundDate > time.fileDate(time.at(nowMs))) throw refundError("REFUND_INPUT_INVALID", { field: "refundDate" });
}

export class RefundService {
  constructor({ kind, commands, time, nextDocumentNumber, lockCreditNote, updateCreditNote, businessMaster }) {
    if (!Object.hasOwn(REFUND_KINDS, kind)) throw new TypeError("Unknown refund kind");
    Object.assign(this, { kind: REFUND_KINDS[kind], commands, time, nextDocumentNumber, lockCreditNote, updateCreditNote, businessMaster });
  }

  create({ claims, input, context }) {
    const { original } = this.kind;
    const body = refundInput(onlyFields, input, ["eventId", "creditNoteId", original.key, "refundDate", "amount", "paymentMethod", "reference", "notes"]);
    const direct = Object.hasOwn(body, original.key);
    if (direct === Object.hasOwn(body, "creditNoteId")) throw refundError("REFUND_INPUT_INVALID", { field: "source" });
    const key = direct ? original.key : "creditNoteId";
    if (!PAYMENT_METHODS.includes(body.paymentMethod)) throw refundError("REFUND_INPUT_INVALID", { field: "paymentMethod" });
    const request = {
      [key]: refundInput(positiveId, body[key], key),
      refundDate: refundInput(localDate, body.refundDate, "refundDate"),
      amount: formatUnits(refundInput(amountUnits, body.amount, "amount")),
      paymentMethod: body.paymentMethod,
      reference: refundInput(text, body.reference ?? "", "reference", { maximum: 190 }),
      notes: refundInput(text, body.notes ?? "", "notes", { maximum: 2000, multiline: true })
    };
    return this.#run("CREATE_REFUND", 0, claims, body.eventId, request, context, async (tx, { actor, nowMs }) => {
      assertRefundDate(this.time, nowMs, request.refundDate);
      const source = await this.#lockSource(tx, direct, request[key]);
      requireConfirmedSource(source, direct);
      const amount = formatUnits(refundInput(amountUnits, request.amount, "amount", Number(source.currency_decimal_places)));
      confirmedRefundBalance(source, amount, direct);
      await this.#lockCurrency(tx, source);
      const row = {
        [direct ? original.column : "credit_note_id"]: request[key], [this.kind.party]: source[this.kind.party], currency_code: source.currency_code,
        amount, refund_date: request.refundDate, payment_method: request.paymentMethod, reference: request.reference, notes: request.notes,
        created_by: actor.id, created_by_label: actor.username, created_at: nowMs, updated_at: nowMs
      };
      const [inserted] = await tx.query(`INSERT INTO ${this.kind.refund} SET ?`, [row]);
      return result(this.kind, { ...row, id: inserted.insertId, refund_number: null, status: "DRAFT", version: 1 }, "created");
    });
  }

  confirm(command) {
    return this.#transition(command, { commandType: "CONFIRM_REFUND", from: "DRAFT", action: "confirmed" },
      async (tx, { actor, nowMs }, source, refund, direct) => {
        requireConfirmedSource(source, direct);
        assertRefundDate(this.time, nowMs, refund.refund_date);
        const amount = formatUnits(refundInput(amountUnits, String(refund.amount), "amount", Number(source.currency_decimal_places)));
        await this.#changeBalance(tx, source, direct, confirmedRefundBalance(source, amount, direct), nowMs);
        const number = await this.nextDocumentNumber(tx, { documentType: "REFUND", time: this.time, nowMs });
        return { refund_number: number, status: "CONFIRMED", confirmed_by: actor.id, confirmed_by_label: actor.username, confirmed_at: nowMs };
      });
  }

  cancel(command) {
    return this.#transition(command, { commandType: "CANCEL_REFUND", from: "DRAFT", action: "cancelled" },
      async () => ({ status: "CANCELLED" }));
  }

  void(command) {
    return this.#transition(command, { commandType: "VOID_REFUND", from: "CONFIRMED", action: "voided", withReason: true },
      async (tx, { actor, nowMs }, source, refund, direct, request) => {
        requireConfirmedSource(source, direct);
        await this.#changeBalance(tx, source, direct, voidedRefundBalance(source, String(refund.amount)), nowMs);
        return { status: "VOID", void_reason: request.reason, voided_by: actor.id, voided_by_label: actor.username, voided_at: nowMs };
      });
  }

  #transition({ refundId, claims, input, context }, { commandType, from, action, withReason }, changesFor) {
    const id = refundInput(positiveId, refundId, "refundId");
    const body = refundInput(onlyFields, input, withReason ? ["eventId", "version", "reason"] : ["eventId", "version"]);
    const version = refundInput(positiveId, body.version, "version");
    if (version >= MAX_VERSION) throw refundError("REFUND_INPUT_INVALID", { field: "version" });
    const payload = { version, ...(withReason ? { reason: refundInput(reason, body.reason) } : {}) };
    return this.#run(commandType, id, claims, body.eventId, payload, context, async (tx, command) => {
      const { column } = this.kind.original;
      const [[route]] = await tx.query(`SELECT credit_note_id, ${column} FROM ${this.kind.refund} WHERE id = ?`, [id]);
      if (!route) throw refundError("REFUND_NOT_FOUND");
      const direct = route.credit_note_id == null;
      if (direct !== (route[column] != null)) throw refundError("REFUND_BALANCE_CONFLICT");
      const source = await this.#lockSource(tx, direct, route.credit_note_id ?? route[column]);
      const [[refund]] = await tx.query(
        `SELECT id, refund_number, credit_note_id, ${column}, ${this.kind.party}, currency_code, amount, version, status,
                DATE_FORMAT(refund_date, '%Y-%m-%d') AS refund_date
           FROM ${this.kind.refund} WHERE id = ? FOR UPDATE`, [id]);
      if (!refund) throw refundError("REFUND_NOT_FOUND");
      if (Number(refund.version) !== version) throw refundError("VERSION_CONFLICT", { currentVersion: Number(refund.version) });
      if (refund.status !== from) throw refundError("REFUND_STATE_CONFLICT");
      if (refund.credit_note_id !== route.credit_note_id || refund[column] !== route[column] ||
          String(refund.credit_note_id ?? refund[column]) !== String(source.id) ||
          String(refund[this.kind.party]) !== String(source[this.kind.party]) ||
          refund.currency_code !== source.currency_code) throw refundError("REFUND_BALANCE_CONFLICT");

      await this.#lockCurrency(tx, source);
      const changes = { ...await changesFor(tx, command, source, refund, direct, payload), version: version + 1, updated_at: command.nowMs };
      const [updated] = await tx.query(`UPDATE ${this.kind.refund} SET ? WHERE id = ? AND version = ?`, [changes, id, version]);
      if (updated.affectedRows !== 1) throw refundError("CONCURRENT_OPERATION");
      return result(this.kind, { ...refund, ...changes }, action, payload.reason);
    });
  }

  #run(commandType, targetId, claims, event, payload, context, work) {
    return this.commands.run({ claims, permission: this.kind.permission, targetType: "REFUND", commandType,
      targetId, eventId: refundInput(eventId, event), payload, context }, work);
  }

  async #lockSource(tx, direct, id) {
    if (direct) {
      const source = await this.kind.original.lock(tx, id);
      if (!source) throw refundError("REFUND_SOURCE_NOT_FOUND");
      return source;
    }
    const credit = this.lockCreditNote ? await this.lockCreditNote(tx, id) : (await tx.query(
      `SELECT id, ${this.kind.party}, currency_code, currency_decimal_places, status, version, available_amount, refunded_amount
         FROM ${this.kind.credit} WHERE id = ? FOR UPDATE`, [id]))[0][0];
    if (!credit) throw refundError("REFUND_CREDIT_NOT_FOUND");
    return credit;
  }

  async #lockCurrency(tx, source) {
    await this.businessMaster?.assertCurrencyUsableInTransaction(tx, { code: source.currency_code, purpose: "history" });
  }

  async #changeBalance(tx, source, direct, { availableAmount, refundedAmount }, nowMs) {
    const changes = { available_amount: availableAmount, refunded_amount: refundedAmount };
    if (direct) {
      // The source row serializes all direct refunds in this READ COMMITTED transaction.
      const { original, refund } = this.kind;
      const [[{ total }]] = await tx.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM ${refund} WHERE ${original.column} = ? AND status = 'CONFIRMED'`, [source.id]);
      if (storedUnits(total) !== storedUnits(source.refunded_amount)) throw refundError("REFUND_BALANCE_CONFLICT");
      await original.update(tx, source, changes, nowMs);
      return;
    }
    if (this.updateCreditNote) {
      await this.updateCreditNote(tx, source, changes, nowMs);
      return;
    }
    if (Number(source.version) >= MAX_VERSION) throw refundError("REFUND_BALANCE_CONFLICT");
    const [updated] = await tx.execute(
      `UPDATE ${this.kind.credit} SET available_amount = ?, refunded_amount = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`,
      [availableAmount, refundedAmount, nowMs, Number(source.id), Number(source.version)]);
    if (updated.affectedRows !== 1) throw refundError("CONCURRENT_OPERATION");
  }
}
