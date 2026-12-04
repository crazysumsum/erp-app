import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { normalizeDatabaseConfig } from "../src/framework/configuration/normalizeDatabaseConfig.js";
import { PurchasingSupplyProjectionService } from "../src/modules/purchasing/PurchasingSupplyProjectionService.js";

async function main(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
    throw new Error("Usage: node server/scripts/reconcilePurchasingSupplierSupply.js [--apply]");
  }
  const apply = args[0] === "--apply";
  dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
  const { default: databaseConfig } = await import("../config/database.js");
  const { createMySqlDatabasePool } = await import("../src/services/mysqldatabase/connection.js");
  const pool = createMySqlDatabasePool(normalizeDatabaseConfig(databaseConfig));
  try {
    const database = {
      query: (sql, parameters) => pool.query(sql, parameters),
      async withTransaction(work) {
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          const result = await work(connection);
          await connection.commit();
          return result;
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally {
          connection.release();
        }
      }
    };
    const logger = { error: (event, message, details) => console.error(JSON.stringify({ event, message, ...details })) };
    const service = new PurchasingSupplyProjectionService({ database, logger, time: { nowMs: Date.now } });
    const counts = await service.reconcile({ apply,
      onMissing: ({ sourceId, sourceLineId }) => console.log(`${sourceId}:${sourceLineId}`) });
    console.log(JSON.stringify({ mode: apply ? "apply" : "preview", ...counts }));
    if (counts.failed) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(JSON.stringify({ event: "purchasing.supply.reconciliation_failed", code: error.code ?? "unknown",
    ...(error.message.startsWith("Usage:") ? { usage: error.message } : {}) }));
  process.exitCode = 1;
});
