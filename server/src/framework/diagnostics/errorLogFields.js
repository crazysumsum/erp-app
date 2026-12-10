import { ConfigurationError } from "../configuration/ConfigurationError.js";
import { ApplicationError } from "../errors/ApplicationError.js";

/** Authored text only: names the setting and the reason, never the configured value. */
function hasAuthoredMessage(error) {
  return error instanceof ApplicationError || error?.code === "CONFIGURATION_INVALID";
}

export function includeStackForEnvironment(environment) {
  return environment === "development" || environment === "test";
}

export function errorLogFields(error, { includeStack = false, includeMessage = false, requestId = null } = {}) {
  const fields = {
    name: error?.name ?? "Error",
    code: error?.code ?? null,
    statusCode: error?.statusCode ?? null,
    requestId
  };
  if (error?.cause?.code != null || error?.cause?.errno != null) {
    fields.cause = { code: error.cause.code, errno: error.cause.errno };
  }
  if (error instanceof ConfigurationError) {
    fields.sections = [...new Set(error.details.map(detail => detail.section))];
  }
  const showMessage = includeMessage || hasAuthoredMessage(error);
  if (showMessage) fields.message = error?.message;
  if (includeStack && typeof error?.stack === "string") {
    // V8 includes the complete (possibly multiline) message before the first frame.
    const heading = error.message ? `${error.name}: ${error.message}` : error.name;
    if (showMessage) fields.stack = error.stack;
    else if (error.stack.startsWith(heading + "\n")) {
      const frames = error.stack.slice(heading.length).split("\n").filter(line => /^\s+at /.test(line));
      fields.stack = [fields.name, ...frames].join("\n");
    }
  }
  return fields;
}
