const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2];require('./r7-operator.cjs').operate('uat-finance',async({p,b,l,dlg})=>{
 const val=k=>p.getByText(k,{exact:true}).and(p.locator('dt')).locator('..').locator('dd');
 if(phase==='opening'){
  await p.goto('/ar/opening-invoices/new');await l('客戶代碼').fill('R7-CUSTOMER');await b('查找客戶').click();await p.getByRole('status').filter({hasText:'R7-CUSTOMER'}).waitFor();
  for(const [name,value] of Object.entries({currencyCode:'HKD',openingReference:'R7-UNPAID-100',invoiceDate:'2026-12-02',dueDate:'2026-12-02',amount:'100.00'}))await p.locator('input[name='+name+']').fill(value);
  await b('登記期初發票').click();await p.getByRole('link',{name:/查看發票/}).click();await val('未收額').filter({hasText:/100\.00/}).waitFor();fs.writeFileSync(r+'/evidence/r7-net70-invoice-id.txt',new URL(p.url()).pathname.split('/').at(-1));
 }else{
  const id=fs.readFileSync(r+'/evidence/r7-net70-invoice-id.txt','utf8');await p.goto('/ar/credit-notes/draft?invoiceId='+id);await l('原因（必填）').fill('r7 未收發票直接沖減三十港元');await l('貸項金額（HKD，必填）').fill('30.00');await l('說明').fill('預演期初餘額沖減');await b('儲存草稿').click();await p.waitForURL(/\/ar\/credit-notes\/\d+$/);await b('確認貸項單').click();await b('確認貸項單',dlg()).click();await p.getByText('已確認',{exact:true}).first().waitFor();assert.match(await val('可用額').innerText(),/^HKD 0\.00$/);
  await p.goto('/ar/invoices/'+id);await val('未收額').filter({hasText:/70\.00/}).waitFor();await p.screenshot({path:r+'/evidence/ar-net70-invoice.png'});
  await p.goto('/ar/aging');const row=p.getByRole('row').filter({hasText:'R7-CUSTOMER'});await row.first().waitFor();assert.match(await row.first().innerText(),/70\.00/);const dl=p.waitForEvent('download');await b('匯出 CSV').click();await (await dl).saveAs(r+'/evidence/ar-net70-aging.csv');
 }
 await p.screenshot({path:r+'/evidence/ar-net70-'+phase+'.png'});console.log(phase,new URL(p.url()).pathname);
});
