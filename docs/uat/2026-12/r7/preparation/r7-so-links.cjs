const r=require('node:path').resolve(__dirname, '..'),fs=require('node:fs');
require('./r7-operator.cjs').operate('uat-warehouse-lead',async({p})=>{
 const events=[];p.on('response',res=>{if(new URL(res.url()).pathname.startsWith('/api/'))events.push([res.status(),new URL(res.url()).pathname]);});
 await p.goto('/sales/orders/1');await p.getByText(/^R7-01 —/).first().waitFor();const main=p.getByRole('main').first();
 const links=await main.getByRole('link').evaluateAll(els=>els.map(e=>[e.textContent.trim(),e.getAttribute('href')]));
 const buttons=await main.getByRole('button').allTextContents(),body=await main.innerText();const sh=links.some(([t,href])=>t.includes('SHP-202612-000001')||/^\/shipments\/1(?:\?|$)/.test(href));const ret=links.some(([t,href])=>t.includes('CRT-1')||/^\/customer-returns\/1(?:\?|$)/.test(href));
 fs.writeFileSync(r+'/evidence/step4-so-links.json',JSON.stringify({actor:'uat-warehouse-lead',order:'SO-202612-000001',expectedShipment:'SHP-202612-000001',expectedReturn:'CRT-1',links,buttons,body,events,shipmentLink:sh,returnLink:ret},null,2));
 await p.screenshot({path:r+'/evidence/step4-so-links.png',fullPage:true});console.log(JSON.stringify({sh,ret,links,buttons}));
});
