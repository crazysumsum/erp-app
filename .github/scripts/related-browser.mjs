import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

const sharedFiles = new Set([
  ".github/workflows/ci.yml", ".github/scripts/related-browser.mjs", ".node-version", ".nvmrc",
  "package.json", "package-lock.json", "client/package.json", "client/package-lock.json",
  "server/package.json", "server/package-lock.json", "client/vite.config.js", "client/index.html",
  "client/src/main.js", "client/src/App.vue", "client/src/composables/purchasing/useCommandEvent.js",
  "server/src/index.js", "server/scripts/migrate.js", "server/test-support/testEnv.js",
]);
const sharedDirectories = [
  "client/config/", "client/src/framework/", "client/src/router/", "client/src/stores/", "client/src/styles/", "client/src/css/",
  "server/database/", "server/config/", "server/src/framework/", "server/src/modules/authorization/",
  "server/src/modules/businessMaster/", "server/src/modules/user/", "server/src/modules/role/",
  "server/src/services/auth/", "server/src/services/authorization/", "server/src/services/context/",
  "server/src/services/deviceBinding/",
  "server/src/services/idempotency/", "server/src/services/mysqldatabase/", "server/src/services/scheduler/",
  "server/src/services/time/", "server/src/services/tokenRevocation/",
];

const suites = {
  returns: {
    directory: "returns", spec: "return-posting.spec.js", report: "returns-browser.xml",
    scope: /^(?:client\/(?:e2e\/returns\/|src\/(?:pages|components)\/(?:returns|fulfillment|purchasing)\/|src\/services\/(?:returns|fulfillment|purchasing)\.js$)|server\/(?:src\/(?:modules|handlers)\/(?:returns|fulfillment|shipments|inventory|purchasing|sales|(?:goods-)?receipts)(?:\/|-[\w-]+\/)|test\/(?:fulfillment|returns|purchasing)\/|test\/sales\/phase4\/salesFulfillmentFixtures\.js$))/u,
    cases: [
      "customer return persists across refresh, cancels a draft, and posts to quarantine",
      "supplier return starts from the receipt and stays posted after refresh",
    ],
  },
  refunds: {
    directory: "refunds", spec: "refund-workspace.spec.js", report: "refunds-browser.xml",
    scope: /^(?:client\/(?:e2e\/refunds\/|src\/(?:pages|components)\/(?:refunds|ar|ap|returns)\/|src\/services\/(?:refunds|ar|ap|accountsPayable|returns)\.js$)|server\/(?:src\/(?:modules|handlers)\/(?:refunds?|returns|ar|accounts-payable|ap)(?:\/|-[\w-]+\/)|test\/(?:refunds?|returns|ar|accounts-payable)\/))/u,
    cases: [
      "customer can create, confirm, refresh, and void a refund",
      "supplier can cancel a draft and confirm another refund",
      "a lost rejection can be resolved by replay, then the amount can be corrected",
    ],
  },
  ar: {
    directory: "ar-credit-memo", spec: "ar-credit-memo.spec.js", report: "ar-credit-memo-browser.xml",
    scope: /^(?:client\/(?:e2e\/ar-credit-memo\/|src\/(?:pages|components)\/ar\/|src\/services\/ar\.js$)|server\/(?:src\/(?:modules|handlers)\/(?:ar|fulfillment|shipments|returns|inventory|sales)(?:\/|-[\w-]+\/)|test\/(?:ar|fulfillment|returns)\/|test\/sales\/phase4\/salesFulfillmentFixtures\.js$))/u,
    cases: [
      "creates, edits, confirms, applies, unapplies and voids an opening invoice credit",
      "creates a draft from the list with the invoice picker, then cancels it",
      "a read-only user has no credit-note create actions",
      "selects a regular invoice line, rejects the rounded-up excess and confirms the corrected credit",
    ],
  },
  ap: {
    directory: "accounts-payable", spec: "ap-flow.spec.js", report: "ap-browser.xml",
    scope: /^(?:client\/(?:e2e\/accounts-payable\/|src\/(?:pages|components)\/(?:ap|purchasing|supplier|returns)\/|src\/components\/ar\/arPresentation\.js$|src\/services\/(?:ap|accountsPayable|purchasing|supplier|returns)\.js$)|server\/(?:scripts\/(?:createUser|approveDevice)\.js$|src\/(?:modules|handlers)\/(?:accounts-payable|ap|purchasing|(?:goods-)?receipts|supplier|returns)(?:\/|-[\w-]+\/)|test\/(?:accounts-payable|purchasing|supplier|returns)\/))/u,
    cases: [
      "AP credit note browser flow applies and reverses invoice credits",
      "AP browser flow confirms a receipt-backed invoice, pays it and clears aging",
    ],
  },
};

export function selectSuites(files) {
  const sharedChanged = files.some(file => sharedFiles.has(file) || sharedDirectories.some(prefix => file.startsWith(prefix)));
  return Object.entries(suites).filter(([, suite]) => sharedChanged || files.some(file => suite.scope.test(file))).map(([id]) => id);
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
    return { source: "main-functional", selected: Object.keys(suites) };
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
    const config = `${directory}/playwright.config.js`;
    const names = suite.cases.map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    const args = ["--no-install", "playwright", "test", "--config", config, "--workers=1", "--retries=0",
      "--repeat-each=1", "--max-failures=1", "--forbid-only", "--no-deps", "--grep", `(?:${names.join("|")})$`];
    const env = { ...process.env, HARNESS_RUN_DIR: output };
    const listing = path.join(output, "selection.json");
    console.log(`::group::Related browser suite ${id}`);
    const started = performance.now();
    try {
      execFileSync("npx", [...args, "--list", "--reporter=json"], { env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: listing }, stdio: "inherit" });
      verifySelection(listing, directory, suite);
      execFileSync("npx", args, { env, stdio: "inherit" });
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
