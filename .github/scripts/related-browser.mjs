import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL, URL } from "node:url";

const sharedFiles = new Set([
  ".github/workflows/ci.yml", ".github/scripts/related-browser.mjs", ".node-version", ".nvmrc",
  "package.json", "package-lock.json", "client/package.json", "client/package-lock.json",
  "server/package.json", "server/package-lock.json", "client/vite.config.js", "client/index.html",
  "client/src/main.js", "client/src/App.vue", "client/src/composables/purchasing/useCommandEvent.js",
  "server/src/index.js", "server/scripts/migrate.js", "server/test-support/testEnv.js",
  "server/scripts/createUser.js", "server/scripts/approveDevice.js",
]);
const relatedDirectories = [
  "client/src/", "server/src/", "server/database/", "server/test-support/", "server/test/",
  "client/config/", "server/config/",
  "client/e2e/returns/", "client/e2e/refunds/", "client/e2e/ar-credit-memo/", "client/e2e/accounts-payable/",
];

const standardSuites = ["returns", "refunds", "ar", "ap"];
const binMovePaths = new Set([
  "client/src/pages/inventory/BinMovesPage.vue",
  "client/src/services/inventory.js",
  "server/src/handlers/inventory/postingHandlers.js",
  "server/src/modules/inventory/InventoryPostingService.js",
  "server/src/modules/inventory/inventoryBinMovePosting.js",
  "server/src/modules/inventory/inventoryStocktakeBinLock.js",
  "client/e2e/inventory-management/inventory-stocktakes.spec.js",
  "client/e2e/inventory-management/playwright.stocktake-ui.config.js",
  ".github/scripts/bin-move-browser-db.sh",
]);

const customerPaths = new Set([
  "client/src/services/customer.js",
  "client/src/services/customerApproval.js",
  "client/src/services/customerCatalog.js",
  "client/src/services/customerImport.js",
  "client/src/services/customerSettings.js",
  "client/e2e/customer-management/customer-root.spec.js",
  "client/e2e/customer-management/playwright.config.js",
  "client/e2e/customer-management/vite.config.js",
]);
const customerDirectories = ["client/src/pages/customers/", "client/src/components/customers/"];

const salesCsvPaths = new Set([
  "client/src/pages/sales/SalesImportCreatePage.vue",
  "client/src/pages/sales/SalesImportDetailPage.vue",
  "client/src/components/sales/SalesImportSummary.vue",
  "client/src/services/sales.js",
  "server/src/handlers/sales-imports/uploadSalesImportHandler.js",
  "server/src/handlers/sales-imports/salesImportSchemas.js",
  "server/src/handlers/sales-import-templates/getCurrentSalesImportTemplateHandler.js",
  "server/src/modules/sales/salesCsv.js",
  "server/src/modules/sales/SalesImportService.js",
  "server/src/modules/sales/SalesIntakeWorker.js",
  "server/src/modules/sales/SalesImportPrecheckWorker.js",
  "server/src/modules/sales/SalesImportQueryService.js",
  "client/e2e/sales-order-management/sales-phase3.spec.js",
  "client/e2e/sales-order-management/playwright.phase3.config.js",
  ".github/scripts/sales-csv-browser-db.mjs",
]);

const hktvmallPaths = new Set([
  "client/src/services/hktvmall.js",
  "client/e2e/hktvmall/stores.spec.js",
  "client/e2e/hktvmall/playwright.config.js",
  "server/config/hktvmall.js",
  "server/test/hktvmall/fixture.js",
  "server/test/hktvmall/orderFixture.js",
  "server/test/integration/supplierScratchDatabase.js",
  "server/test/integration/supplierHttpHarness.js",
  "server/src/modules/item/ItemAdminService.js",
  "server/src/modules/sales/SalesIntakeService.js",
  "server/src/services/salesJobs/SalesJobRuntimeService.js",
  "server/src/modules/authorization/permissionCatalogue.js",
  ".github/scripts/related-browser.mjs",
]);
const hktvmallDirectories = [
  "client/src/pages/hktvmall/", "client/src/components/hktvmall/",
  "server/src/handlers/hktvmall/", "server/src/modules/hktvmall/", "server/src/services/hktvmall/",
];

const suites = {
  hktvmall: {
    directory: "hktvmall", spec: "stores.spec.js", report: "hktvmall-browser.xml",
    env: { HKTVMALL_TEST_CLIENT_PORT: "23022" },
    cases: ["store settings require permission and persist without exposing credentials"],
  },
  returns: {
    directory: "returns", spec: "return-posting.spec.js", report: "returns-browser.xml",
    cases: [
      "customer return persists across refresh, cancels a draft, and posts to quarantine",
      "supplier return starts from the receipt and stays posted after refresh",
    ],
  },
  refunds: {
    directory: "refunds", spec: "refund-workspace.spec.js", report: "refunds-browser.xml",
    cases: [
      "customer can create, confirm, refresh, and void a refund",
      "supplier can cancel a draft and confirm another refund",
      "a lost rejection can be resolved by replay, then the amount can be corrected",
    ],
  },
  ar: {
    directory: "ar-credit-memo", spec: "ar-credit-memo.spec.js", report: "ar-credit-memo-browser.xml",
    cases: [
      "creates, edits, confirms, applies, unapplies and voids an opening invoice credit",
      "creates a draft from the list with the invoice picker, then cancels it",
      "a read-only user has no credit-note create actions",
      "selects a regular invoice line, rejects the rounded-up excess and confirms the corrected credit",
      "AP and AR invoice pages and A4 render financial text without interpreting markup",
      "AR invoice confirmation recovers its event after a lost reply and preserves partial-pack pricing",
    ],
  },
  ap: {
    directory: "accounts-payable", spec: "ap-flow.spec.js", report: "ap-browser.xml",
    cases: [
      "AP credit note browser flow applies and reverses invoice credits",
      "AP browser flow confirms a receipt-backed invoice, pays it and clears aging",
      "AP duplicate invoice links open the existing invoice and preserve both forms",
    ],
  },
  "bin-move": {
    directory: "inventory-management",
    config: "playwright.stocktake-ui.config.js",
    spec: "inventory-stocktakes.spec.js",
    report: "inventory-task040-browser.xml",
    databaseRunner: ["bash", ".github/scripts/bin-move-browser-db.sh"],
    env: {
      INVENTORY_STOCKTAKE_UI_BROWSER_TESTS: "1",
      INVENTORY_STOCKTAKE_CLIENT_ORIGIN: "http://127.0.0.1:23019",
      INVENTORY_STOCKTAKE_API_ORIGIN: "http://127.0.0.1:23020",
      CLIENT_URL: "http://127.0.0.1:23019",
      VITE_API_BASE_URL: "http://127.0.0.1:23020",
    },
    cases: ["Bin Move UAT-057/058 posts two rows with matching dimensions and explains a real Stocktake lock"],
  },
  "sales-csv": {
    directory: "sales-order-management",
    config: "playwright.phase3.config.js",
    spec: "sales-phase3.spec.js",
    report: "tests.xml",
    databaseRunner: ["node", ".github/scripts/sales-csv-browser-db.mjs"],
    env: { SALES_CSV_TEST_CLIENT_PORT: "23021" },
    cases: ["TC-034 upload explains whole-file rejection and shows the guide and same-file warning on mobile"],
  },
  customer: {
    directory: "customer-management", spec: "customer-root.spec.js", report: "customer-browser.xml",
    env: { CUSTOMER_TEST_OWN_SERVER: "1" },
    cases: [
      "@technical missing filters intersect, survive refresh and clear without exposing bank options",
      "@technical list keeps the query in the URL and opens a customer detail",
      "@technical core customer actions remain reachable at approved viewport widths",
      "@technical a manager creates a Draft through the visible form",
      "@technical a manager adds an address from the customer detail",
      "@technical bank reveal stays masked by default and clears plaintext after its timeout",
      "@technical bank controls remain usable at approved viewport widths",
      "@technical sensitive attachment preview is reauthenticated and cleared from browser state",
      "@technical unauthorized attachment list exposes only a restricted count",
      "@technical lifecycle actions follow role boundaries and keep conflicts actionable",
      "@technical stale approval shows the diff and cannot be approved",
      "@technical activation collects an eligible approver when policy requires approval",
      "@technical archive shows named reference blockers",
      "@technical approvers can reassign and authorized requesters can withdraw",
      "@technical settings explains prospective scope and saves with re-auth",
      "@technical TC-065 Customer import resumes through precheck, confirm and result download",
      "@technical TC-066 filtered export reauthenticates and downloads formula-safe allowlisted CSV",
      "@technical DEF-034002 typed Customer searches display the newest results and clearing restores rows",
      "@technical DEF-034002 latest empty search survives an older success completing last",
      "@technical DEF-034002 latest empty search survives an older error completing last",
      "@technical DEF-034002 latest search failure retries with current URL state and resets the page once",
      "@technical customer edit cancellation restores keyboard focus",
      "@technical customer approval comparison fits and uses credit labels",
      "@technical customer catalog add control fits and can be cancelled by keyboard",
    ],
  },
};

export function selectSuites(files) {
  const related = files.some(file => sharedFiles.has(file) || relatedDirectories.some(prefix => file.startsWith(prefix)));
  const selected = related ? [...standardSuites] : [];
  if (files.some(file => binMovePaths.has(file))) selected.push("bin-move");
  if (files.some(file => customerPaths.has(file) || customerDirectories.some(prefix => file.startsWith(prefix)))) {
    selected.push("customer");
  }
  if (files.some(file => salesCsvPaths.has(file))) selected.push("sales-csv");
  if (files.some(file => hktvmallPaths.has(file) || hktvmallDirectories.some(prefix => file.startsWith(prefix)) ||
      /^server\/database\/migrations\/[^/]*hktvmall[^/]*\.js$/iu.test(file))) {
    selected.push("hktvmall");
  }
  return selected;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const fullSha = /^[0-9a-f]{40}$/u;

export function selectForDispatch(eventName, event, { head, ref }) {
  assert.equal(eventName, "workflow_dispatch", "Related browser suites require an existing CI dispatch");
  const pr = event.inputs?.admitted_pr;
  assert.match(head ?? "", fullSha);
  assert.equal(git("rev-parse", "HEAD").trim(), head, "Browser selection requires the exact checked-out commit");
  if (!pr) {
    assert.equal(ref, "refs/heads/main", "A direct browser dispatch requires main");
    if (event.inputs?.capacity_base) return { source: "post-uat-capacity", selected: [] };
    return { source: "main-functional", selected: [...standardSuites] };
  }
  assert.ok(!event.inputs?.capacity_base, "Admitted PRs cannot request capacity");
  assert.match(pr, /^[1-9][0-9]*$/u);
  assert.equal(ref, `refs/tags/ci-admitted/pr-${pr}/${head}`);
  const parents = git("show", "-s", "--format=%P", head).trim().split(" ");
  assert.equal(parents.length, 2, "Admitted browser selection requires the two-parent merge commit");
  const [base] = parents;
  assert.match(base ?? "", fullSha, "Browser selection requires a full baseline SHA");
  git("merge-base", "--is-ancestor", base, head);
  const changedPaths = git("diff", "--name-only", "--no-renames", "-z", base, head, "--").split("\0").filter(Boolean);
  return { source: "admitted-pr", selected: selectSuites(changedPaths), changedPaths };
}

function plan() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const selection = selectForDispatch(process.env.GITHUB_EVENT_NAME, event, { head: process.env.GITHUB_SHA, ref: process.env.GITHUB_REF });
  const { selected } = selection;
  appendFileSync(process.env.GITHUB_OUTPUT, `required=${selected.length > 0}\nsuites=${JSON.stringify(selected)}\n`);
  console.log(`Real browser selection ${JSON.stringify(selection)}`);
}

const verifyReport = `
from collections import Counter
import json, sys, xml.etree.ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
assert Counter(case.get('name') for case in root.iter('testcase')) == Counter(json.loads(sys.argv[2])), 'Unexpected browser case names or counts'
assert not any(list(root.iter(tag)) for tag in ('failure', 'error', 'skipped')), 'Browser report includes failures, errors or skipped cases'
`;

function verifySelection(file, directory, suite) {
  const report = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(report.errors, [], `Browser listing failed for ${suite.spec}`);
  assert.equal(report.suites.length, 1, "Browser listing must contain only the approved spec file");
  const [listed] = report.suites;
  const expectedFile = path.resolve(directory, suite.spec);
  assert.equal(path.resolve(report.config.rootDir, listed.file), expectedFile, "Browser listing selected another spec file");
  assert.equal(listed.suites?.length ?? 0, 0, "Unexpected nested browser cases");
  const cases = listed.specs.map(spec => {
    assert.equal(path.resolve(report.config.rootDir, spec.file), expectedFile, "Browser case belongs to another spec file");
    assert.equal(spec.tests.length, 1, `Browser case must be selected exactly once: ${spec.title}`);
    assert.equal(spec.tests[0].expectedStatus, "passed", `Browser case must be expected to pass: ${spec.title}`);
    return spec.title;
  });
  assert.deepEqual(cases.sort(), [...suite.cases].sort(), "Browser listing differs from the approved cases");
}

function logBrowserSockets(id, env) {
  if (process.env.GITHUB_ACTIONS !== "true" || id === "customer") return;
  const prefix = id.toUpperCase();
  const values = id === "bin-move"
    ? [new URL(env.INVENTORY_STOCKTAKE_CLIENT_ORIGIN).port, new URL(env.INVENTORY_STOCKTAKE_API_ORIGIN).port]
    : [env[prefix + "_TEST_CLIENT_PORT"], env[prefix + "_TEST_API_PORT"]];
  const ports = (id === "hktvmall" ? [env.HKTVMALL_TEST_CLIENT_PORT] : values).map(Number);
  if (!ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535)) return;

  try {
    const range = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim();
    console.log("Runner IPv4 ephemeral port range: " + range);
    console.log("TCP sockets for the " + id + " browser ports " + ports.join(", "));
    const filters = ports.flatMap(port => ["sport = :" + port, "dport = :" + port]);
    execFileSync("ss", ["-H", "-tanp", "( " + filters.join(" or ") + " )"], {
      stdio: "inherit",
      timeout: 5000,
    });
  } catch {
    console.warn("Socket diagnostics unavailable for " + id);
  }
}

function run() {
  const selected = JSON.parse(process.env.RELATED_BROWSER_SUITES);
  assert.ok(Array.isArray(selected) && selected.length > 0 && new Set(selected).size === selected.length);
  assert.ok(selected.every(id => Object.hasOwn(suites, id)), "Unrecognized browser suite");
  const work = path.join(process.env.RUNNER_TEMP, "related-browser");
  for (const id of selected) {
    const suite = suites[id];
    const output = path.join(work, id);
    mkdirSync(output, { recursive: true });
    const directory = `client/e2e/${suite.directory}`;
    const config = `${directory}/${suite.config ?? "playwright.config.js"}`;
    const names = suite.cases.map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    const args = ["--no-install", "playwright", "test", "--config", config, "--workers=1", "--retries=0",
      "--repeat-each=1", "--max-failures=1", "--forbid-only", "--no-deps", "--grep", `(?:${names.join("|")})$`];
    const env = { ...process.env, ...suite.env, HARNESS_RUN_DIR: output };
    const listing = path.join(output, "selection.json");
    console.log(`::group::Related browser suite ${id}`);
    const started = performance.now();
    try {
      execFileSync("npx", [...args, "--list", "--reporter=json"], { env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: listing }, stdio: "inherit" });
      verifySelection(listing, directory, suite);
      const command = ["npx", ...args];
      if (suite.databaseRunner) command.unshift(...suite.databaseRunner);
      const [program, ...programArgs] = command;
      logBrowserSockets(id, env);
      try {
        execFileSync(program, programArgs, { env, stdio: "inherit" });
      } catch (error) {
        logBrowserSockets(id, env);
        throw error;
      }
      execFileSync("python3", ["-c", verifyReport, path.join(output, suite.report), JSON.stringify(suite.cases)], { stdio: "inherit" });
    } finally {
      console.log(`Related browser ${id} elapsed seconds ${((performance.now() - started) / 1000).toFixed(1)}`);
      console.log("::endgroup::");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  assert.ok(command === "plan" || command === "run", "Use plan or run");
  if (command === "plan") plan();
  else run();
}
