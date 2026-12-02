const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),kind=process.argv[2],actor={stocks:'uat-inventory',movements:'uat-inventory',sales:'uat-sales',purchase:'uat-buyer'}[kind];
require('./r7-operator.cjs').operate(actor,async({p,b,l})=>{
 async function dl(label,name){const pending=p.waitForEvent('download');await b(label).click();const file=r+'/evidence/report-'+name+'.csv';await (await pending).saveAs(file);await p.screenshot({path:r+'/evidence/report-'+name+'.png'});const csv=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/);console.log(name,csv[0],csv.length-1);return csv;}
 if(kind==='stocks'){
  await p.goto('/inventory/stocks');await p.getByRole('button',{name:'查看 R7-01 庫存明細'}).waitFor();
  const wait=p.waitForResponse(x=>x.url().includes('/stocks/aggregates')&&decodeURIComponent(x.url()).includes('R7-01'));await l('搜尋 SKU 代碼、名稱或條碼').fill('R7-01');await wait;
  await p.getByRole('button',{name:'查看 R7-01 庫存明細'}).click();await p.getByText('R7-L0',{exact:true}).first().waitFor();
  const rows=await dl('匯出結存數量 CSV','stocks');assert.equal(rows.length,4);assert(rows.slice(1).every(x=>x.includes('R7-01')));assert(rows.some(x=>x.includes('QUARANTINED')));
 }else if(kind==='movements'){
  await p.goto('/inventory/movements?skuId=7');await p.getByRole('row').filter({hasText:'R7-01'}).first().waitFor();
  const rows=await dl('匯出異動明細 CSV','movements');assert.equal(rows.length,7);assert(rows.slice(1).every(x=>x.includes('R7-01')));
 }else if(kind==='sales'){
  await p.goto('/sales/reports/orders');await l('開始日期').fill('2026-12-02');await l('結束日期').fill('2026-12-02');await l('客戶代碼（精確）').fill('R7-CUSTOMER');await l('SKU 代碼（精確）').fill('R7-01');await b('查詢').click();await p.getByRole('row').filter({hasText:'SO-202612-000001'}).first().waitFor();const rows=await dl('下載 CSV','sales');assert.equal(rows.length,2);assert(rows[1].includes('SO-202612-000001')&&rows[1].includes('60.00'));
  await l('客戶代碼（精確）').fill('UAT-CUS-NORTH');await b('查詢').click();await p.getByText('沒有符合條件的銷售明細。').waitFor();assert.equal((await dl('下載 CSV','sales-empty')).length,1);
 }else{
  await p.goto('/purchasing/purchase-orders');await l('編號／供應商／SKU／供應商參考').fill('R7-SUPPLIER');await l('訂單日期由').fill('2026-12-02');await l('訂單日期至').fill('2026-12-02');const wait=p.waitForResponse(x=>x.url().includes('/purchase-orders')&&x.request().method()==='GET'&&decodeURIComponent(x.url()).includes('R7-SUPPLIER'));await b('搜尋').click();await wait;await p.getByRole('link',{name:'查看 PO-202612-000001'}).waitFor();const rows=await dl('匯出 CSV','purchase');assert.equal(rows.length,2);assert(rows[1].includes('PO-202612-000001')&&rows[1].includes('80.00'));
  await l('訂單日期由').fill('2026-11-01');await l('訂單日期至').fill('2026-11-01');const done=p.waitForResponse(x=>x.url().includes('/purchase-orders')&&x.url().includes('2026-11-01'));await b('搜尋').click();await done;await p.getByRole('link',{name:'查看 PO-202612-000001'}).waitFor({state:'hidden'});assert.equal((await dl('匯出 CSV','purchase-empty')).length,1);
 }
});
