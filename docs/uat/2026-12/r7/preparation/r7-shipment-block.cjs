const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs'),assert=require('node:assert/strict'),phase=process.argv[2];
require('./r7-operator.cjs').operate('uat-warehouse-lead',async({p,l,b,confirmation})=>{
 await p.goto('/shipments/1');await b('沖銷出貨').click();await l('沖銷原因').fill('r7 驗證已有應收發票時拒絕沖銷');await l('你的密碼').fill(confirmation);for(const name of ['確認貨物仍由公司控制','確認所有貨物已放回原庫位'])await p.getByRole('checkbox',{name}).check();
 const wait=p.waitForResponse(x=>new URL(x.url()).pathname==='/api/v1/shipments/1/reverse'&&x.request().method()==='POST');await b('確認沖銷整張出貨單').click();const res=await wait,body=await res.json();
 const file=r+'/evidence/step3-reverse-'+phase;fs.writeFileSync(file+'.json',JSON.stringify({status:res.status(),error:body.error?.code,outcome:body.data?.outcome},null,2));
 await p.screenshot({path:file+'.png',mask:[p.locator('input[type=password]')]});assert.equal(res.status(),409);assert.equal(body.error?.code,'DOWNSTREAM_MATTER_BLOCKS_REVERSAL');await p.goto('/shipments/1');await p.getByText('已出貨',{exact:true}).first().waitFor();console.log(phase,res.status(),body.error.code);
});
