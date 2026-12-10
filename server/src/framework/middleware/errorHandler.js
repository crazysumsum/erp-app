import { errorLogFields } from "../diagnostics/errorLogFields.js";
import { ApplicationError } from "../errors/ApplicationError.js";
import { sendError } from "../http/apiResponse.js";
import { redactUrl } from "../../services/logging/redactUrl.js";

function normalizeError(error) {
  if (error instanceof ApplicationError) {
    return error;
  }

  if (error?.type === "entity.too.large") {
    return new ApplicationError("JSON request body is too large", {
      code: "REQUEST_BODY_TOO_LARGE",
      statusCode: 413,
      publicMessage: "Request body is too large",
      cause: error
    });
  }

  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    return new ApplicationError("Malformed JSON request body", {
      code: "INVALID_JSON",
      statusCode: 400,
      publicMessage: "Invalid JSON request body",
      cause: error
    });
  }

  return new ApplicationError("Unhandled application error", {
    code: "INTERNAL_SERVER_ERROR",
    statusCode: 500,
    publicCode: "INTERNAL_SERVER_ERROR",
    publicMessage: "Internal server error",
    cause: error
  });
}

export function createErrorHandler({ logger, time, includeStack = false } = {}) {
  if (!logger || typeof logger.error !== "function") {
    throw new TypeError("Error handler requires a system logger");
  }

  if (!time || typeof time.timestamp !== "function") {
    throw new TypeError("Error handler requires a time service");
  }

  return function errorHandler(error, req, res, next) {
    const applicationError = normalizeError(error);

    const fields = errorLogFields(error, { includeStack, requestId: req.requestId });
    fields.code ??= applicationError.code;
    fields.statusCode ??= applicationError.statusCode;

    const subject = req.auth?.claims?.sub;
    const actorId = typeof subject === "string" && /^\d+$/u.test(subject) ? Number(subject) : subject;
    void logger.error("http.request_failed", "HTTP request failed", {
      actorUserId: Number.isSafeInteger(actorId) && actorId > 0 ? actorId : null,
      requestId: req.requestId || null,
      method: req.method,
      url: redactUrl(req.originalUrl || req.url, (field) => logger.isSensitiveField(field)),
      api: req.apiRoute || null,
      error: {
        ...fields,
        details: applicationError.details
      }
    });

    if (res.headersSent) {
      next(error);
      return;
    }

    sendError(res, {
      statusCode: applicationError.statusCode,
      code: applicationError.publicCode,
      message: applicationError.publicMessage,
      details: applicationError.publicDetails,
      time
    });
  };
}
