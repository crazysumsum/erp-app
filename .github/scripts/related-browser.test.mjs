import assert from "node:assert/strict";
import test from "node:test";
import { selectSuites } from "./related-browser.mjs";

test("related application and fixture changes select all four browser suites", () => {
  const paths = [
    "server/src/modules/aging/AgingQueryService.js",
    "server/src/handlers/aging/agingHandlers.js",
    "client/src/components/aging/Example.vue",
    "server/src/modules/customer/CustomerLookupService.js",
    "server/src/services/customer/CustomerService.js",
    "client/src/services/shipment.js",
    "server/src/modules/inventory/InventoryInquiryService.js",
    "server/database/migrations/0140_example.js",
    "server/test-support/testEnv.js",
    "server/test/ar/arShipmentFixture.js",
    "client/e2e/returns/return-posting.spec.js",
    "client/e2e/refunds/refund-workspace.spec.js",
    "client/e2e/ar-credit-memo/ar-credit-memo.spec.js",
    "client/e2e/accounts-payable/ap-flow.spec.js",
    "client/config/application.js",
    "server/config/application.js",
    "server/scripts/createUser.js",
    "server/scripts/approveDevice.js",
    "package-lock.json",
    ".github/workflows/ci.yml",
  ];
  for (const file of paths) assert.deepEqual(selectSuites(["docs/changes.md", file]), ["returns", "refunds", "ar", "ap"], file);
  for (const file of [
    "client/src/pages/inventory/BinMovesPage.vue",
    "client/src/services/inventory.js",
    "server/src/handlers/inventory/postingHandlers.js",
    "server/src/modules/inventory/InventoryPostingService.js",
    "server/src/modules/inventory/inventoryBinMovePosting.js",
    "server/src/modules/inventory/inventoryStocktakeBinLock.js",
  ]) {
    assert.deepEqual(selectSuites([file]), ["returns", "refunds", "ar", "ap", "bin-move"], file);
  }
  for (const file of [
    "client/e2e/inventory-management/inventory-stocktakes.spec.js",
    "client/e2e/inventory-management/playwright.stocktake-ui.config.js",
    ".github/scripts/bin-move-browser-db.sh",
  ]) {
    assert.deepEqual(selectSuites([file]), ["bin-move"], file);
  }
  assert.deepEqual(selectSuites(["client/src/pages/inventory/BinMovesExtraPage.vue"]), ["returns", "refunds", "ar", "ap"]);
  for (const file of [
    "client/src/pages/customers/CustomerDetailPage.vue",
    "client/src/components/customers/CustomerCatalogPanel.vue",
    "client/src/services/customer.js",
    "client/src/services/customerApproval.js",
    "client/src/services/customerCatalog.js",
    "client/src/services/customerImport.js",
    "client/src/services/customerSettings.js",
  ]) {
    assert.deepEqual(selectSuites([file]), ["returns", "refunds", "ar", "ap", "customer"], file);
  }
  for (const file of [
    "client/e2e/customer-management/customer-root.spec.js",
    "client/e2e/customer-management/playwright.config.js",
    "client/e2e/customer-management/vite.config.js",
  ]) {
    assert.deepEqual(selectSuites([file]), ["customer"], file);
  }
  assert.deepEqual(selectSuites([
    "client/src/pages/customers-archive/Example.vue",
    "client/src/services/customer-extra.js",
  ]), ["returns", "refunds", "ar", "ap"]);
  assert.deepEqual(selectSuites([
    "client/e2e/customer-management/customer-root.spec.js",
    "client/e2e/inventory-management/inventory-stocktakes.spec.js",
  ]), ["bin-move", "customer"]);
  for (const file of [
    "client/src/pages/sales/SalesImportCreatePage.vue",
    "server/src/modules/sales/SalesImportService.js",
  ]) {
    assert.deepEqual(selectSuites([file]), ["returns", "refunds", "ar", "ap", "sales-csv"], file);
  }
  for (const file of [
    "client/e2e/sales-order-management/sales-phase3.spec.js",
    "client/e2e/sales-order-management/playwright.phase3.config.js",
    ".github/scripts/sales-csv-browser-db.mjs",
  ]) {
    assert.deepEqual(selectSuites([file]), ["sales-csv"], file);
  }
  assert.deepEqual(selectSuites(["server/src/modules/sales/SalesImportArchiveService.js"]), ["returns", "refunds", "ar", "ap"]);
  assert.deepEqual(selectSuites([
    "client/e2e/customer-management/customer-root.spec.js",
    "client/e2e/inventory-management/inventory-stocktakes.spec.js",
    "client/e2e/sales-order-management/sales-phase3.spec.js",
  ]), ["bin-move", "customer", "sales-csv"]);
  for (const file of [
    "client/src/pages/hktvmall/OrdersPage.vue",
    "client/src/components/hktvmall/waybill.js",
    "client/src/services/hktvmall.js",
    "server/src/handlers/hktvmall/storeHandlers.js",
    "server/src/modules/hktvmall/tracking.js",
    "server/src/services/hktvmall/HktvmallJob.js",
    "server/config/hktvmall.js",
    "server/database/migrations/0147_create_hktvmall.js",
    "server/database/migrations/0148_seed_hktvmall_permissions.js",
    "server/test/hktvmall/fixture.js",
    "server/test/hktvmall/orderFixture.js",
    "server/test/integration/supplierScratchDatabase.js",
    "server/test/integration/supplierHttpHarness.js",
    "server/src/modules/item/ItemAdminService.js",
    "server/src/modules/sales/SalesIntakeService.js",
    "server/src/services/salesJobs/SalesJobRuntimeService.js",
    "server/src/modules/authorization/permissionCatalogue.js",
    ".github/scripts/related-browser.mjs",
  ]) {
    assert.deepEqual(selectSuites([file]), ["returns", "refunds", "ar", "ap", "hktvmall"], file);
  }
  for (const file of ["stores.spec.js", "playwright.config.js"]) {
    assert.deepEqual(selectSuites(["client/e2e/hktvmall/" + file]), ["hktvmall"]);
  }
  assert.deepEqual(selectSuites([
    "server/src/modules/hktvmall-extra/tracking.js",
    "client/src/services/hktvmallExtra.js",
    "server/test/hktvmall/retention.test.js",
    "server/database/migrations/0147_create_other.js",
  ]), ["returns", "refunds", "ar", "ap"]);
  assert.deepEqual(selectSuites([
    "client/e2e/hktvmall/stores.spec.js",
    "client/src/services/hktvmall.js",
    "client/src/services/customer.js",
  ]), ["returns", "refunds", "ar", "ap", "customer", "hktvmall"]);
});

test("documentation and unrelated browser paths select no related suites", () => {
  assert.deepEqual(selectSuites([]), []);
  assert.deepEqual(selectSuites([
    "README.md",
    "docs/returns/03_design_spec.md",
    "client/e2e/supplier-management/supplier.spec.js",
    "client/e2e/returns-experimental/return.spec.js",
    "client/e2e/hktvmall/waybill.spec.js",
    "server/src-notes/README.md",
  ]), []);
});
