// Inspect the valuation entry on the inventory detail page.
const fs = require('node:fs');
const {operate} = require('./r7-operator.cjs');

operate('uat-inventory', async ({p, u}) => {
  await p.goto('/inventory/stocks');
  const detail = p.getByRole('button', {name: '查看 UAT-A1 庫存明細'});
  await detail.click();await p.getByRole('heading',{name:/UAT-A1.*庫存明細/}).waitFor();
  await p.getByRole('cell',{name:/^UAT-PICK(?:\s+—\s+|$)/}).first().waitFor();
  const controls=await p.getByRole('button').allTextContents(),links=await p.getByRole('link').allTextContents(),columns=await p.getByRole('columnheader').allTextContents();
  const text=await p.locator('body').innerText(), found=/庫存估值|庫存資產|存貨估值|單位成本|估值金額|庫存價值|倉庫估值/.test(text);
  const result = {path: new URL(p.url()).pathname, sku: 'UAT-A1', found, controls, links, columns};
  fs.writeFileSync(u + '/evidence/valuation-entry.json', JSON.stringify(result, null, 2));
  await p.screenshot({path: u + '/evidence/valuation-entry.png', fullPage: true});
});
