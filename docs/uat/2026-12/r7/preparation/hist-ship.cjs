const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2];
require('./r7-operator.cjs').operate('uat-warehouse-lead',async({p,l,b,confirmation})=>{
 await p.goto('/shipments/3');await b('沖銷出貨').click();await l('沖銷原因').fill('歷史例外：舊出貨在成本啟用前過帳');await l('你的密碼').fill(confirmation);for(const name of ['確認貨物仍由公司控制','確認所有貨物已放回原庫位'])await p.getByRole('checkbox',{name}).check();
 const wait=p.waitForResponse(x=>new URL(x.url()).pathname==='/api/v1/shipments/3/reverse'&&x.request().method()==='POST');await b('確認沖銷整張出貨單').click();const res=await wait,body=await res.json();
 const file=r+'/evidence/historical-shipment';fs.writeFileSync(file+'.json',JSON.stringify({status:res.status(),error:body.error?.code,message:body.error?.message,outcome:body.data?.outcome},null,2));
 await p.getByRole('alert').filter({hasText:/成本/}).first().waitFor();fs.writeFileSync(file+'-visible.txt',await p.getByRole('alert').filter({hasText:/成本/}).first().innerText());await p.screenshot({path:file+'.png',mask:[p.locator('input[type=password]')]});assert.equal(res.status(),409);assert.equal(body.error?.code,'SHIPMENT_ISSUE_COST_UNAVAILABLE');await p.goto('/shipments/3');await p.getByText('已出貨',{exact:true}).first().waitFor();console.log(phase,res.status(),body.error.code);
});
