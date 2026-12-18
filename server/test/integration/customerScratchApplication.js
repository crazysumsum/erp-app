import { after } from "node:test";
import { createApplication } from "../../src/framework/application/createApplication.js";
import { defaultConfigurationSource } from "../../src/framework/configuration/applicationConfiguration.js";
import { ADMIN, runRunner, scratchDatabase } from "./supplierScratchDatabase.js";

// HTTP requests commit on independent connections. Keep protected master rows
// in one database per test file and drop it after all applications shut down.
let database;
let cleanup;
after(async () => { await cleanup?.(); });

async function prepareDatabase() {
  const { name } = await scratchDatabase({ after: callback => { cleanup = callback; } });
  await runRunner(name);
  return name;
}

export async function createCustomerScratchApplication(t) {
  database ??= prepareDatabase();
  const source = defaultConfigurationSource();
  const app = await createApplication({ configurationSource: {
    ...source, application: { ...source.application, port: 0 },
    database: { ...source.database, ...ADMIN, socketPath: undefined, database: await database }
  } });
  t.after(() => app.shutdown("customer_scratch_complete"));
  return app;
}
