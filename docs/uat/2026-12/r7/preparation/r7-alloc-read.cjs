const root=require('node:path').resolve(__dirname, '..');
require('./r7-operator.cjs').operate('uat-warehouse',async({p})=>{
 await p.goto('/fulfillments/1');await p.getByText('揀貨中',{exact:true}).first().waitFor();
 await p.getByRole('tab',{name:'庫位／批號'}).click();await p.getByText('R7-L0',{exact:false}).first().waitFor();await p.screenshot({path:root+'/evidence/step3-allocation.png'});
});
