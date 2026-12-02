const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict');
require('./r7-operator.cjs').operate('uat-warehouse',async({p,b,l,opt,dlg})=>{
 await p.goto('/purchasing/purchase-orders/2');await p.getByTestId('po-receipts').getByRole('link',{name:'建立收貨單'}).click();
 const waitPost=path=>p.waitForResponse(x=>new URL(x.url()).pathname===path&&x.request().method()==='POST');
 const draftWait=waitPost('/api/v1/goods-receipts/create');await b('建立收貨單').click();const draft=await draftWait;assert.equal(draft.status(),201);
 const {id,number}= (await draft.json()).data;await p.waitForURL('**/goods-receipts/'+id+'/edit');
 await l('加入採購單行').click();await opt(/UAT-B2/).click();const line=p.getByTestId('receipt-line-0');await l('數量 *',line).fill('10');
 await l('倉庫 *',line).click();await opt(/^UAT-SECOND/).click();await l('庫位 *',line).click();await opt('UAT-PICK').click();await l('批號 *',line).fill('R7-APFIX-L1');await l('到期日 *',line).fill('2027-04-01');
 await b('確認收貨並入庫').click();const accepted=waitPost('/api/v1/goods-receipts/'+id+'/confirm');await b('確認入庫',dlg()).click();
 const res=await accepted,body=await res.json();fs.writeFileSync(r+'/evidence/apfix-gr.json',JSON.stringify({id,number,status:res.status(),body},null,2));assert.equal(res.status(),200,body.error?.code);
 await p.waitForURL('**/goods-receipts/'+id);await p.reload();await p.getByText('已確認',{exact:true}).first().waitFor();
 await p.getByText(/^庫存異動 #\d+$/).first().waitFor();await p.screenshot({path:r+'/evidence/apfix-gr.png'});console.log(number,await p.getByText(/^庫存異動 #\d+$/).allTextContents());
});
