const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

async function operate(actor, action) {
  const u = path.resolve(__dirname, '..');
  assert.equal(process.env.UAT_ROLE, actor, 'Select the synthetic role required by this step');
  const endpoint = new URL(process.env.UAT_WEB_URL);
  assert(['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname), 'Use the local rehearsal application');
  const profile = process.env.UAT_BROWSER_PROFILE;
  assert(profile && path.isAbsolute(profile) && fs.existsSync(profile), 'Select a signed-in rehearsal profile');
  fs.mkdirSync(path.join(u, 'evidence'), { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(profile, {
    baseURL: endpoint.origin, channel: 'chrome', viewport: { width: 1500, height: 1000 }
  });
  try {
    const p = context.pages()[0] || await context.newPage();
    p.setDefaultTimeout(7000);
    const b = (label, root = p) => root.getByRole('button', { name: label, exact: true });
    const l = (label, root = p) => root.getByLabel(label, { exact: true });
    const opt = label => p.getByRole('option', { name: label, exact: typeof label === 'string' });
    const dlg = () => p.getByRole('dialog').last();
    await action({ p, b, l, opt, dlg, name: actor, u, confirmation: process.env.UAT_CONFIRMATION });
  } finally {
    await context.close();
  }
}

module.exports = { operate };
