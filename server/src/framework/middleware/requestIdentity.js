import { randomUUID } from "node:crypto";

export function requestIdentity(req, res, next) {
  req.requestId = randomUUID();
  req.correlationId = req.requestId;
  res.setHeader("X-Request-Id", req.requestId);
  next();
}
