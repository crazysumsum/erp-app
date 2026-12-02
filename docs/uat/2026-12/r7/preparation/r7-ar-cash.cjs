const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2],num='INV-2026-000001';
require('./r7-operator.cjs').operate('uat-finance',async({p,b,l,opt,dlg})=>{
 const value=k=>p.getByText(k,{exact:true}).and(p.locator('dt')).locator('..').locator('dd');
 if(phase.startsWith('aging')){
  await p.goto('/ar/aging');await l('貨幣代碼').fill('HKD');await b('查詢').click();
  if(phase==='aging-before'){const row=p.getByRole('row').filter({hasText:'R7-CUSTOMER'});await row.first().waitFor();assert.match(await row.first().innerText(),/60\.00/)}else await p.getByText('沒有未收的應收款。').waitFor();
  const download=p.waitForEvent('download');await b('匯出 CSV').click();const file=r+'/evidence/'+phase+'.csv';await (await download).saveAs(file);const csv=fs.readFileSync(file,'utf8');assert.equal(csv.includes('R7-CUSTOMER'),phase==='aging-before');
 }else if(phase==='receive'){
  await p.goto('/ar/receipts/new');await l('客戶及幣別').click();await opt(/R7-CUSTOMER.*HKD/).click();await l('金額').fill('60.00');await l('參考號').fill('R7-CASH-01');
  await b('登記收款草稿').click();await p.waitForURL(/\/ar\/receipts\/\d+$/);await b('確認收款').click();await b('確認收款',dlg()).click();await p.getByText('已確認',{exact:true}).first().waitFor();assert.equal(await value('可核銷額').innerText(),'HKD 60.00');
 }else{
  await p.goto('/ar/receipts/1');await l(num+' 核銷金額').fill('60.00');await b('核銷').click();await value('可核銷額').filter({hasText:/^HKD 0\.00$/}).waitFor();
 }
 await p.screenshot({path:r+'/evidence/step7-'+phase+'.png'});console.log(phase,new URL(p.url()).pathname);
});
