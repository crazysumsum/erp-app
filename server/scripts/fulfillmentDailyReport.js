import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isIP } from "node:net";
import mysql from "mysql2/promise";
import databaseConfig from "../config/database.js";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { mySqlPoolOptions } from "../src/services/mysqldatabase/connection.js";
import { businessDate, dayStartMs, BUSINESS_TIME_ZONE } from "../../client/src/framework/time/businessDay.js";
import { dayBounds, reconcile } from "./reconcileFulfillment.js";
import { readRecoveryMismatches } from "./fulfillmentRecoveryAlerts.js";

const previousDay = at => businessDate(dayStartMs(businessDate(at)) - 1);
const recoveryCodes = new Set([
  "MISSING_EVENT", "EVENT_STATE_MISMATCH", "EVENT_LINK_MISMATCH",
  "OPERATION_DOCUMENT_MISMATCH", "REVERSAL_LINK_MISMATCH", "REVERSAL_DOCUMENT_MISMATCH"
]);

// Reconciliation covers the previous complete business day. Operation links
// describe the current state after that snapshot, not the historical day.
export async function dailyReport(db, config, startedAt = Date.now()) {
  const day = previousDay(startedAt);
  const bounds = dayBounds(day, BUSINESS_TIME_ZONE);
  const { shipments, movements, differences } = await reconcile(db, bounds, config);
  const timeout = Math.min(config.queryTimeoutMs, config.transactionTimeoutMs, 20000);
  const recovery = await readRecoveryMismatches(db, timeout);
  if (![shipments, movements, differences].every(n => Number.isSafeInteger(n) && n >= 0) ||
      Object.entries(recovery).some(([code, n]) => !recoveryCodes.has(code) || !Number.isSafeInteger(n) || n < 1)) {
    throw new Error("Invalid reconciliation summary");
  }
  const status = differences || Object.keys(recovery).length ? "DIFFERENCES" : "CLEAR";
  return { version: 1, day, startedAt, status, shipments, movements, differences, recovery };
}

function readCredential(directory) {
  if (!isAbsolute(directory)) throw new Error("Invalid credential directory");
  const fd = openSync(join(directory, "reconciliation-password"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (file.mode & 0o077) || file.size < 1 || file.size > 1024) {
      throw new Error("Invalid credential file");
    }
    const bytes = readFileSync(fd);
    if (bytes.length !== file.size || bytes.includes(0) || bytes.includes(10) || bytes.includes(13)) {
      throw new Error("Invalid credential");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

// Only the isolated job supplies the read-only identity. Never fall back to
// the application's environment, local socket or default database.
export async function runDailyReport(env, args, connect = mysql.createConnection) {
  const startedAt = Date.now();
  let db;
  try {
    if (args.length || env.APP_TIME_ZONE !== BUSINESS_TIME_ZONE || !isIP(env.DB_HOST) ||
        !env.RECON_DB_USER || !env.DB_NAME || env.DB_USER !== undefined || env.DB_PASSWORD !== undefined ||
        env.DB_SOCKET_PATH !== undefined || env.DB_SSL_ENABLED !== "true" || !env.DB_SSL_CA?.trim() ||
        env.DB_SSL_REJECT_UNAUTHORIZED !== "true" || env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
      throw new Error("Invalid report configuration");
    }
    const config = normalizeDatabaseConfig({
      ...databaseConfig, host: env.DB_HOST, database: env.DB_NAME, user: env.RECON_DB_USER,
      socketPath: undefined, password: readCredential(env.CREDENTIALS_DIRECTORY),
      ssl: { enabled: true, ca: env.DB_SSL_CA.replace(/\\n/g, "\n"), rejectUnauthorized: true }
    });
    const { host, port, user, password, database, ssl } = mySqlPoolOptions(config);
    db = await connect({ host, port, user, password, database, ssl, connectTimeout: config.acquireTimeoutMs,
      supportBigNumbers: true, bigNumberStrings: true });
    const report = await dailyReport(db, config, startedAt);
    await db.end();
    return report;
  } catch {
    db?.destroy();
    return { version: 1, day: previousDay(startedAt), startedAt, status: "INCOMPLETE" };
  }
}

export function exitCodeFor(status) {
  return { CLEAR: 0, INCOMPLETE: 1, DIFFERENCES: 2 }[status];
}

if (import.meta.main) {
  const report = await runDailyReport(process.env, process.argv.slice(2));
  console.log(JSON.stringify(report));
  process.exitCode = exitCodeFor(report.status);
}
