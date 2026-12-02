const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2],ok=phase==='partial';
require('./r7-operator.cjs').operate('uat-warehouse-lead',async({p,b,l,confirmation})=>{
 await p.goto('/purchasing/goods-receipts/1');await b('沖銷收貨').click();await p.getByLabel(/^沖銷數量 ·/).fill(ok?'2':'1');await l('沖銷原因').fill('r7 部分沖銷與開票後保護驗證');await l('登入密碼').fill(confirmation);
 const wait=p.waitForResponse(x=>x.request().method()==='POST'&&x.url().endsWith('/goods-receipts/1/reversals/create'));await b('確認沖銷').click();const res=await wait,body=await res.json();fs.writeFileSync(r+'/evidence/step5-reversal-'+phase+'.json',JSON.stringify({status:res.status(),body},null,2));if(ok){assert(res.ok(),body.error?.code);await p.getByText(/沖銷紀錄/).first().waitFor()}else{assert.equal(res.status(),409);assert.equal(body.error?.code,'GR_REVERSAL_INVOICED')}
 await p.screenshot({path:r+'/evidence/step5-reversal-'+phase+'.png',mask:[p.locator('input[type=password]')]});console.log(phase,res.status(),body.data?.number||body.error?.code);
});
