import assert from "node:assert/strict";
import test from "node:test";
import { selectSuites } from "./related-browser.mjs";

test("related application and fixture changes select all four browser suites", () => {
  const paths = [
    "server/src/modules/aging/AgingQueryService.js",
    "server/src/handlers/aging/agingHandlers.js",
    "client/src/components/aging/Example.vue",
    "client/src/services/customer.js",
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
});

test("documentation and unrelated browser paths select no related suites", () => {
  assert.deepEqual(selectSuites([]), []);
  assert.deepEqual(selectSuites([
    "README.md",
    "docs/returns/03_design_spec.md",
    "client/e2e/supplier-management/supplier.spec.js",
    "client/e2e/returns-experimental/return.spec.js",
    "server/src-notes/README.md",
  ]), []);
});
