import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { contentSecurityPolicy, contentSecurityPolicyHeader } from "../../config/csp.js";

test("waybill prints under production CSP without active content or external requests", async ({ page }) => {
  const module = await readFile(new URL("../../src/components/hktvmall/waybill.js", import.meta.url));
  const server = createServer((req, res) => {
    const origin = "http://" + req.headers.host;
    res.setHeader("Content-Security-Policy", contentSecurityPolicyHeader(origin));
    if (req.url === "/waybill.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(module);
    } else {
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<!doctype html><meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(
          origin
        )}"><link rel="icon" href="data:,"><body></body>`
      );
    }
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const issues = [];
    page.on("pageerror", (e) => issues.push(e.message));
    page.on("console", (m) => {
      if (["warning", "error"].includes(m.type())) issues.push(m.text());
    });
    page.on("request", (req) => {
      if (![origin + "/", origin + "/waybill.js"].includes(req.url())) issues.push(req.url());
    });
    await page.goto(origin);
    await page.evaluate(async () => {
      const { showWaybill } = await import("/waybill.js");
      const html = `<meta http-equiv="refresh" content="0;url=/leak">
        <script>parent.document.title='leak'</script><img src="/leak" onerror="parent.document.title='leak'">
        <img src="https://example.invalid/leak"><iframe src="/leak"></iframe>
        <a href="/leak">link</a><form action="/leak"><input autofocus onfocus="this.form.submit()"></form>
        <style>p{color:green;page-break-after:always}</style><p onclick="parent.document.title='leak'">Label</p>
        <img alt="barcode" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="><p>SKU</p>`;
      window.printLabel = await showWaybill(document.body, html);
    });
    const frame = page.frameLocator("iframe");
    await expect(frame.getByText("Label")).toHaveCSS("color", "rgb(0, 128, 0)");
    await frame.getByText("Label").click();
    await expect(frame.getByText("SKU")).toBeVisible();
    await expect(frame.getByAltText("barcode")).toHaveJSProperty("naturalWidth", 1);
    expect(await frame.locator("script,form,iframe,meta[http-equiv=refresh],a[href],[onclick]").count()).toBe(0);
    expect(
      await page.evaluate(() => {
        const win = document.querySelector("iframe").contentWindow;
        let printed = false;
        win.addEventListener("beforeprint", () => {
          printed = true;
        });
        window.printLabel();
        return printed;
      })
    ).toBe(true);
    expect(await page.title()).toBe("");
    expect(issues).toEqual([]);
  } finally {
    server.close();
  }
});
