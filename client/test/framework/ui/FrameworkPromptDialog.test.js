import { createApp, h } from "vue";
import { DOMWrapper, flushPromises } from "@vue/test-utils";
import { Dialog, Quasar } from "quasar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirm, promptPassword, promptReason } from "@/framework/ui/confirm.js";

let app;
let root;
beforeEach(() => {
  root = document.createElement("div");
  root.id = "app";
  document.body.append(root);
  app = createApp({ render: () => h("button", "開啟") });
  app.use(Quasar, { plugins: { Dialog } }).mount(root);
  vi.spyOn(Dialog, "create");
  root.querySelector("button").focus();
});

afterEach(async () => {
  // Also close the independent plugin app when an assertion fails mid-dialog.
  if (document.querySelector('[role="dialog"]')) {
    Dialog.create.mock.results.at(-1)?.value.hide();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  }
  app.unmount();
  root.remove();
  vi.restoreAllMocks();
});

async function open(call, title) {
  const result = call({ title, message: "變更前請確認" });
  await flushPromises();
  const dialog = new DOMWrapper(document.body).get('[role="dialog"]');
  const heading = dialog.get("h2");
  expect(heading.text()).toBe(title);
  expect(document.getElementById(dialog.attributes("aria-labelledby"))).toBe(heading.element);
  expect(root.hasAttribute("inert")).toBe(true);
  // jsdom has no layout. Give just the rendered controls a visible rectangle.
  for (const control of dialog.findAll("button, input, textarea")) {
    vi.spyOn(control.element, "getClientRects").mockReturnValue([new DOMRect(0, 0, 80, 24)]);
  }
  const [cancel, ok] = dialog.findAll("button");
  return { dialog, result, cancel, ok };
}

async function checkWrap(first, last) {
  first.element.focus();
  await first.trigger("keydown", { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(last.element);
  await last.trigger("keydown", { key: "Tab" });
  expect(document.activeElement).toBe(first.element);
}

async function checkClose(result, expected) {
  await expect(result).resolves.toBe(expected);
  // Assert before the hide animation unmounts the component.
  expect(root.hasAttribute("inert")).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
}

describe("共用確認對話框", () => {
  it("confirm 以標題命名、限制 Tab 並回傳確認", async () => {
    const { result, cancel, ok } = await open(confirm, "刪除附件");
    await checkWrap(cancel, ok);
    await ok.trigger("click");
    await checkClose(result, true);
  });

  it("promptReason 以原因命名、限制 Tab 並只送出有效原因", async () => {
    const { dialog, result, cancel, ok } = await open(promptReason, "停用客戶");
    const field = dialog.get("textarea");
    expect(field.attributes("aria-label")).toBe("原因");
    await field.setValue("太短");
    expect(ok.element.disabled).toBe(true);
    await checkWrap(field, cancel);
    await field.setValue("停用測試客戶");
    expect(ok.element.disabled).toBe(false);
    await checkWrap(field, ok);
    await field.trigger("keyup", { key: "Enter" });
    expect(root.hasAttribute("inert")).toBe(true);
    await ok.trigger("click");
    await checkClose(result, "停用測試客戶");
  });

  it("promptPassword 以密碼命名、限制 Tab 並只送出有效密碼", async () => {
    const { dialog, result, cancel, ok } = await open(promptPassword, "確認身分");
    const field = dialog.get('input[type="password"]');
    expect(field.attributes("aria-label")).toBe("你的密碼");
    expect(ok.element.disabled).toBe(true);
    await field.trigger("keyup", { key: "Enter" });
    expect(root.hasAttribute("inert")).toBe(true);
    await checkWrap(field, cancel);
    await field.setValue("test-value");
    expect(ok.element.disabled).toBe(false);
    await checkWrap(field, ok);
    await field.trigger("keyup", { key: "Enter" });
    await checkClose(result, "test-value");
  });
});
