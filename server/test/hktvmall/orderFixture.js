import { ADMIN } from "../integration/supplierScratchDatabase.js";

export function orderDetail(number, changes = {}) {
  return {
    orderId: number,
    consignmentCode: "321",
    trackingId: "9876",
    orderDate: "2026-11-12 02:00:00.0",
    deliveryMethod: "merchant-delivery",
    consignmentStatus: "CONFIRMED",
    deliverToWarehouse: "Synthetic",
    consignmentEntries: [
      { skuId: "H8888881_S_SYNTH", skuNameZh: "合成貨品", quantity: "2", unitPrice: "15.00", totalPrice: "22.45" }
    ],
    ...changes
  };
}
export function pageReply(numbers, page = 1, total = 1) {
  return { body: { code: "success", data: { subOrderNumbers: numbers }, pagination: { page, total, pageSize: 100 } } };
}
export function detailReply(successList, failList = []) {
  return { body: { code: failList.length ? "fail" : "success", data: { successList, failList } } };
}

export async function orderWorker(name, db) {
  await db.query(
    "INSERT INTO currencies (code,name,decimal_places,status,version,created_at,updated_at) VALUES ('HKD','Hong Kong dollar',2,'ACTIVE',1,1,1) ON DUPLICATE KEY UPDATE code=code"
  );
  const { createApplication } = await import("../../src/framework/application/createApplication.js");
  const { defaultConfigurationSource } = await import("../../src/framework/configuration/applicationConfiguration.js");
  const source = defaultConfigurationSource();
  const app = await createApplication({
    configurationSource: {
      ...source,
      application: { ...source.application, port: 0 },
      database: { ...source.database, ...ADMIN, database: name, socketPath: undefined }
    },
    serviceOptions: { scheduler: { setTimer: () => ({}), clearTimer: () => {} } }
  });
  const scheduler = app.services.require("scheduler");
  await scheduler.start();
  async function tick(job) {
    await scheduler.execute(scheduler.jobs.get(job));
    if (scheduler.stats.get(job).failures) throw new Error(scheduler.stats.get(job).lastError);
  }
  return {
    purge: () => tick("hktvmall.purge"),
    pull: () => tick("hktvmall.worker"),
    sales: () => tick("sales.importWorker"),
    close: () => app.shutdown("test")
  };
}
