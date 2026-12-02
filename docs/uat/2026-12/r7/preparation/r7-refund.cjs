const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2];
require('./r7-operator.cjs').operate('uat-finance',async({p,b,l,opt,dlg})=>{
 const value=k=>p.getByText(k,{exact:true}).and(p.locator('dt')).locator('..').locator('dd');
 if(phase==='refund'){
  await p.goto('/ar/refunds/new');await l('來源貸項單 *').click();await opt(/CRN-2026-000001/).click();await l('退款日期 *').fill('2026-12-02');await l('退款金額 *').fill('15.00');await l('退款方式 *').click();await opt(/銀行轉帳/).click();await l('參考號').fill('R7-AR-REFUND-15');await b('建立草稿').click();await p.waitForURL(/\/ar\/refunds\/\d+$/);
  await b('確認退款記錄').click();await b('確認退款記錄',dlg()).click();await p.getByText('已確認',{exact:true}).first().waitFor();await p.screenshot({path:r+'/evidence/step8-refund.png'});const main=await p.getByRole('main').first().innerText();assert.match(main,/R7-AR-REFUND-15/);fs.writeFileSync(r+'/evidence/step8-refund.txt',main);
  await p.goto('/ar/credit-notes/1');await value('可用額').filter({hasText:/0\.00/}).waitFor();assert.match(await value('已退款').innerText(),/15\.00/);
 }else if(phase==='unapply'){
  await p.goto('/ar/receipts/1');await b('解除 INV-2026-000001 的核銷').click();await b('解除',dlg()).click();await value('可核銷額').filter({hasText:/60\.00/}).waitFor();assert.equal(await p.getByRole('button',{name:/退款/}).count(),0);
 }else{
  await p.goto('/ar/invoices/1');await p.getByRole('heading',{name:'INV-2026-000001'}).waitFor();await value('未收額').filter({hasText:/60\.00/}).waitFor();
  const action=b('作廢發票');if(await action.count()){await action.click();await dlg().getByRole('textbox').fill('r7 原現金核銷已解除，已確認貸項仍應阻擋作廢');const wait=p.waitForResponse(x=>x.request().method()==='POST'&&x.url().includes('/void'));await b('作廢',dlg()).click();const res=await wait,body=await res.json();fs.writeFileSync(r+'/evidence/step8-void-result.json',JSON.stringify({status:res.status(),body},null,2));assert.equal(res.status(),409);console.log('blocked',body.error?.code);}else console.log('void action unavailable after confirmed credit note');
 }
 await p.screenshot({path:r+'/evidence/step8-'+phase+'-readback.png'});console.log(phase,new URL(p.url()).pathname);
});
