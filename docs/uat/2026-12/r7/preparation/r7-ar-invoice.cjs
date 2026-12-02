const r=require('node:path').resolve(__dirname, '..'),assert=require('node:assert/strict'),fs=require('node:fs'),phase=process.argv[2];
require('./r7-operator.cjs').operate('uat-finance',async({p,l,b,dlg})=>{
 const value=k=>p.getByText(k,{exact:true}).and(p.locator('dt')).locator('..').locator('dd');
 if(phase==='draft'){
  await p.goto('/ar/invoices/new');await l('出貨單號或銷售單號').fill('SHP-202612-000001');await b('搜尋已出貨').click();
  await p.getByRole('checkbox',{name:'選擇 SHP-202612-000001',exact:true}).click();await b('建立發票草稿').click();await p.waitForURL(/\/ar\/invoices\/\d+$/);
 }else{
  await p.goto('/ar/invoices/1');await b('確認發票').click();await b('確認發票',dlg()).click();await p.getByText('已確認',{exact:true}).first().waitFor();
 }
 await value('總額').waitFor();assert.equal(await value('總額').innerText(),'HKD 60.00');assert.match(await value('客戶').innerText(),/R7-CUSTOMER/);
 await p.screenshot({path:r+'/evidence/step3-invoice-'+phase+'.png'});console.log(phase,await p.locator('h1').innerText(),new URL(p.url()).pathname,await value('發票日期').innerText());
});
