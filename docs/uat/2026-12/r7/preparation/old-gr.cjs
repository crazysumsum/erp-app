const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs');
require('./r7-operator.cjs').operate('uat-warehouse-lead',async({p,b,l,confirmation})=>{
 await p.goto('/purchasing/goods-receipts/1');await b('沖銷收貨').click();const input=p.getByLabel(/^沖銷數量 · .*UAT-A1/);await input.fill('1');await l('沖銷原因').fill('歷史收貨在成本啟用前過帳，核對防護');await l('登入密碼').fill(confirmation);
 const wait=p.waitForResponse(x=>x.request().method()==='POST'&&x.url().endsWith('/goods-receipts/1/reversals/create'));await b('確認沖銷').click();const res=await wait,body=await res.json();fs.writeFileSync(r+'/evidence/historical-gr.json',JSON.stringify({status:res.status(),error:body.error?.code,message:body.error?.message},null,2));if(!res.ok())await p.getByRole('dialog').getByRole('alert').first().waitFor();await p.screenshot({path:r+'/evidence/historical-gr.png',mask:[p.locator('input[type=password]')]});console.log(res.status(),body.error?.code,body.error?.message);
});
