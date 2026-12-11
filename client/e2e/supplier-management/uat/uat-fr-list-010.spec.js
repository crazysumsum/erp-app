import { expect } from "@playwright/test";
import { createDraft, db, test, unique, watchProblems } from "./uatSupport.js";

const supplierList = (url) => url.pathname === "/api/v1/suppliers";

test("@uat FR-LIST-010 shows distinct loading, empty, failed and forbidden Supplier list states", async ({ as }) => {
  const { page: clerk } = await as("CLERK");
  const { supplierCode } = await createDraft(clerk);
  const { page } = await as("VIEWER");
  const problems = watchProblems(page, { allow: [{ status: 500, path: "/api/v1/suppliers" }] });
  const emptySearch = unique("FR010-ABSENT");

  // Delay delivery of the real request so the loading state is observable.
  const { promise, resolve } = Promise.withResolvers();
  const holdRequest = async (route) => {
    await promise;
    await route.continue();
  };
  await page.route(supplierList, holdRequest, { times: 1 });
  const emptyResponse = page.waitForResponse((response) => supplierList(new URL(response.url())));
  try {
    await page.goto(`/suppliers?q=${emptySearch}`);
    await expect(page.getByText("載入中…", { exact: true })).toBeVisible();
    await expect(page.getByText("沒有資料", { exact: true })).toHaveCount(0);
  } finally {
    resolve();
  }
  expect((await emptyResponse).status()).toBe(200);
  await expect(page.getByText("沒有資料", { exact: true })).toBeVisible();
  await expect(page.getByText("載入中…", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重試" })).toHaveCount(0);

  // Only the harness-owned scratch schema is affected. The real query fails.
  const connection = await db();
  await connection.query("RENAME TABLE suppliers TO suppliers_fr010_unavailable");
  try {
    const failed = page.waitForResponse((response) => supplierList(new URL(response.url())));
    await page.goto(`/suppliers?q=${supplierCode}`);
    expect((await failed).status()).toBe(500);
    await expect(page.getByRole("button", { name: "重試" })).toBeVisible();
    await expect(page.getByText("沒有資料", { exact: true })).toHaveCount(0);
    await expect(page.getByText("載入中…", { exact: true })).toHaveCount(0);
  } finally {
    await connection.query("RENAME TABLE suppliers_fr010_unavailable TO suppliers");
  }
  await page.getByRole("button", { name: "重試" }).click();
  await expect(page.getByText(supplierCode, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重試" })).toHaveCount(0);
  expect(problems).toEqual([]);

  const { page: forbidden } = await as("NOACCESS");
  const listRequests = [];
  forbidden.on("request", (request) => {
    if (supplierList(new URL(request.url()))) listRequests.push(request);
  });
  await forbidden.goto("/suppliers");
  await expect(forbidden.getByRole("heading", { name: "沒有權限" })).toBeVisible();
  await expect(forbidden.getByText("沒有資料", { exact: true })).toHaveCount(0);
  expect(listRequests).toHaveLength(0);
});
