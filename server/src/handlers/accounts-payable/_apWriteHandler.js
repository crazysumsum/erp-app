import { BaseRequestHandler } from "../../framework/api/BaseRequestHandler.js";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";

const REJECTED_STATUSES = new Set([403, 404, 409]);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const POSITIVE_ID = /^[1-9][0-9]*$/u;

export class ApWriteHandler extends BaseRequestHandler {
  // The dispatcher runs this after the business transaction ends, including route authorization failures.
  async auditFailure(req, error) {
    if (!(error instanceof ApplicationError) || !REJECTED_STATUSES.has(error.statusCode) ||
        !ERROR_CODE.test(error.code) || error.code.startsWith("IDEMPOTENCY_")) return;

    const actorId = Number(req.auth?.claims?.sub);
    if (!Number.isSafeInteger(actorId) || actorId <= 0) return;
    const { rejectedAction, auditTargetType } = this.constructor;
    const rawId = req.params?.id, id = Number(rawId);
    const targetId = POSITIVE_ID.test(rawId) && Number.isSafeInteger(id) ? id : null;
    const key = req.get("Idempotency-Key");
    const eventId = key === req.body?.eventId && EVENT_ID.test(key) ? key : null;
    const detail = JSON.stringify({ code: error.code, eventId });

    await this.mysqlDatabase.withTransaction(async (tx) => {
      const [row] = await tx.execute(`
        INSERT INTO ap_audit_logs (occurred_at, actor_user_id, actor_label, action, outcome, target_type, target_id,
          detail, request_id, correlation_id, ip)
        SELECT ?, id, username, ?, 'REJECTED', ?, ?, ?, ?, ?, ? FROM users WHERE id = ?`,
      [this.time.nowMs(), rejectedAction, auditTargetType, targetId, detail, String(req.requestId ?? "").slice(0, 64),
        String(req.correlationId ?? "").slice(0, 64), String(req.ip ?? "").slice(0, 45), actorId]);
      if (row.affectedRows !== 1) throw new Error("AP rejected audit actor not found");
    });
  }
}
