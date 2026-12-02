const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2],ok=phase==='valid';
require('./r7-operator.cjs').operate('uat-finance',async({p,b,l,opt,dlg})=>{
 await p.goto('/ar/credit-notes/draft?invoiceId=1');await l('原因（必填）').fill(ok?'R7 客退一件 HKD15':'R7 驗證累計貸項上限');
 await l('發票行（必填）').click();await opt(/R7-01/).click();if(ok){await l('連結已過帳退貨單').click();await opt(/CRT-1/).click();await l('關聯退貨行').click();await opt(/^退貨行 /).click();}
 await l('貸項金額（HKD，必填）').fill(ok?'15.00':'46.00');await b('儲存草稿').click();await p.waitForURL(/\/ar\/credit-notes\/\d+$/);
 await b('確認貸項單').click();const wait=p.waitForResponse(x=>x.request().method()==='POST'&&x.url().includes('credit-note')&&x.url().includes('confirm'));await b('確認貸項單',dlg()).click();const res=await wait,body=await res.json();const file=r+'/evidence/step7-ar-credit-'+phase;
 fs.writeFileSync(file+'.json',JSON.stringify({status:res.status(),body},null,2));
 if(ok){assert(res.ok(),body.error?.code);await p.getByText('已確認',{exact:true}).first().waitFor();const val=p.getByText('可用額',{exact:true}).locator('..').locator('dd');assert.match(await val.innerText(),/15\.00/)}
 else{assert.equal(res.status(),409);assert.equal(body.error?.code,'AR_CREDIT_LIMIT_EXCEEDED');}
 await p.screenshot({path:file+'.png'});console.log(phase,res.status(),new URL(p.url()).pathname);
});
