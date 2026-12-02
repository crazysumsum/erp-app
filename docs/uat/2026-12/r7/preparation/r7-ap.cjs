const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2];
require('./r7-operator.cjs').operate('uat-finance',async({p,l,b,dlg})=>{
 if(phase==='draft'){
  await p.goto('/ap/invoices/new');await b('搜尋已確認收貨').click();await p.getByRole('checkbox',{name:'選擇 GR-202612-000001',exact:true}).click();
  await l('供應商發票號碼').fill('R7-SUPINV-01');await l('供應商發票總額').fill('64.00');await l('發票日期').fill('2026-12-02');await b('建立應付發票草稿').click();await p.waitForURL(/\/ap\/invoices\/\d+$/);
 }else{await p.goto('/ap/invoices/1');await b('確認發票').click();await b('確認發票',dlg()).click();await p.getByText('已確認',{exact:true}).first().waitFor();}
 const row=p.getByRole('row').filter({hasText:'GR-202612-000001'});await row.first().waitFor();const t=await row.first().innerText();fs.writeFileSync(r+'/evidence/step5-ap-'+phase+'.json',JSON.stringify({path:new URL(p.url()).pathname,row:t},null,2));
 assert.match(t,/8(?:\.0+)? EA/);assert.match(t,/64\.00/);await p.screenshot({path:r+'/evidence/step5-ap-'+phase+'.png'});console.log(phase,t);
});
