// Exact approved75B two browser journeys. Native synthetic schemas; no capacity or mocked API success.
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import process from 'node:process';
import { applyLegacyFulfillmentMigrations } from '../../../server/test/fulfillment/applyLegacyFulfillmentMigrations.js';
import {shipmentDraftFixture,shipmentTwoLineFixture} from '../../../server/test/fulfillment/p1CancellationFixture.js';
import {hashPassword} from '../../../server/src/modules/user/passwordHash.js';
import {createApplication} from '../../../server/src/framework/application/createApplication.js';
import {defaultConfigurationSource} from '../../../server/src/framework/configuration/applicationConfiguration.js';
import {createMySqlDatabasePool} from '../../../server/src/services/mysqldatabase/connection.js';

async function setup(twoLines=false,serviceOptions={},enableRecovery=false){
 const cleanup=[],t={after:fn=>cleanup.push(fn)};let app;
 try{
  const f=twoLines?await shipmentTwoLineFixture(t):await shipmentDraftFixture(t),draft=twoLines?f.draft:await f.create({...f.body(),notes:'Retained synthetic browser input'});
  await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98,...(twoLines?[97]:[])]);
  const password='Synthetic-'+randomUUID()+'-Aa1!';await f.db.execute('UPDATE users SET password_hash=? WHERE id=?',[await hashPassword(password),f.userId]);
  const source=defaultConfigurationSource(),connection=f.f.connectionOptions;
  app=await createApplication({serviceOptions,configurationSource:{...source,application:{...source.application,host:'127.0.0.1',port:Number(process.env.FULFILLMENT_TEST_API_PORT)},security:{...source.security,cors:{...source.security.cors,allowedOrigins:`http://127.0.0.1:${process.env.FULFILLMENT_TEST_CLIENT_PORT}`}},database:{...source.database,host:connection.host,port:connection.port,socketPath:connection.socketPath,user:connection.user,password:connection.password,database:f.f.name},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{enabled:enableRecovery,intervalMs:300000}}}}});
  cleanup.push(()=>app.shutdown('private_p2_browser_complete'));await app.start();
  const [[user]]=await f.db.query('SELECT username FROM users WHERE id=?',[f.userId]);
  async function login(page){const submit=async()=>{await page.goto('/login');await page.getByLabel('帳號').fill(user.username);await page.getByLabel('密碼',{exact:true}).fill(password);await page.getByRole('button',{name:'登入',exact:true}).click();};await submit();await expect(page).toHaveURL(/\/device\/pending/u);await f.db.execute("UPDATE user_devices SET status='approved',reviewed_at=?,review_note='Synthetic owned P2 browser approval' WHERE user_id=?",[Date.now(),f.userId]);await submit();await expect(page).toHaveURL(/\/$/u);}
  return {f,draft,app,login,close:async()=>{const errors=[];for(const close of cleanup.reverse())try{await close();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned browser cleanup failed');}};
 }catch(error){const errors=[error];for(const close of cleanup.reverse())try{await close();}catch(cleanupError){errors.push(cleanupError);}throw errors.length===1?error:new AggregateError(errors,'Browser setup and owned cleanup failed');}
}
function observe(page){const observed={errors:[],console:[],failed:[],responses:[],commands:[]};page.on('pageerror',error=>observed.errors.push(error.message));page.on('console',message=>{if(['error','warning'].includes(message.type()))observed.console.push(message.text());});page.on('requestfailed',request=>observed.failed.push(new URL(request.url()).pathname));page.on('response',response=>{if(response.status()>=400)observed.responses.push({status:response.status(),path:new URL(response.url()).pathname});});page.on('request',request=>{if(request.method()==='POST'&&/\/shipments\/[^/]+\/confirm$/u.test(new URL(request.url()).pathname))observed.commands.push(request.postDataJSON());});return observed;}
function safeBrowser(observed,{failed=[],responses=[]}={}){expect(observed.errors).toEqual([]);expect(observed.failed).toEqual(failed);expect(observed.responses).toEqual([{status:403,path:'/api/v1/user/login'},...responses]);expect(observed.console.filter(value=>!/Failed to load resource:.*(?:403|409|503)|net::ERR_FAILED/u.test(value))).toEqual([]);}

test('BROWSER-SHIPMENT-HAPPY native two-line Draft cancel/recreate, Confirm and two A4 snapshot views at four widths',async({page},info)=>{
 const runtime=await setup(true),{f,draft}=runtime,observed=observe(page);
 try{
  await f.db.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name IN ('customer.view','customer.mgmt')",[f.roleId]);
  await runtime.login(page);await page.goto(`/shipments/${draft.outcome.id}`);await expect(page.getByText('版本 1',{exact:true})).toBeVisible();
  await page.getByLabel('出貨取消原因（選填）').fill('Replace the synthetic shipping draft');await page.getByRole('button',{name:'取消出貨草稿',exact:true}).click();await page.getByRole('button',{name:'確認取消出貨草稿',exact:true}).click();await expect(page.getByText('已取消',{exact:true})).toBeVisible();
  await test.step('FR-039 no shipping address keeps PICKED and links to the correct customer', async()=>{
   const setAddress=status=>f.db.execute("UPDATE customer_addresses SET status=?,version=version+1,updated_at=? WHERE id=?",[status,Date.now(),f.s.addressId]);
   await setAddress('inactive');
   await page.getByRole('link',{name:'查看來源履約單',exact:true}).click();
   await expect(page.getByText(/沒有可用送貨地址/u)).toBeVisible();
   await expect(page.getByRole('button',{name:'建立出貨草稿',exact:true})).toBeDisabled();
   await expect(page.getByRole('button',{name:'提交確認出貨',exact:true})).toHaveCount(0);
   const source=page.url();
   await page.getByRole('link',{name:'客戶資料',exact:true}).click();
   await expect(page).toHaveURL(new RegExp('/customers/'+f.s.customerId+'$'));
   await page.getByRole('tab',{name:/^地址/u}).click();
   await expect(page.getByRole('tab',{name:/^地址/u})).toHaveAttribute('aria-selected','true');
   const [work]=await f.db.query('SELECT status,active_shipment_id FROM fulfillments WHERE id=?',[f.work.outcome.id]);
   expect(work).toEqual([{status:'PICKED',active_shipment_id:null}]);
   expect((await f.db.query('SELECT status FROM shipments'))[0]).toEqual([{status:'CANCELLED'}]);
   expect((await f.db.query('SELECT id FROM shipment_issue_details'))[0]).toEqual([]);
   expect(observed.commands).toHaveLength(0);
   await setAddress('active');
   await page.goto(source);
  });
  await expect(page.getByRole('button',{name:'建立出貨草稿',exact:true})).toBeEnabled();
  await page.getByLabel('物流商（選填）').fill('Synthetic browser carrier');await page.getByLabel('總重量（選填）').fill('1.1234567');await page.getByRole('button',{name:'建立出貨草稿',exact:true}).click();await expect(page.getByText('請輸入有效正數，最多14位整數及6位小數',{exact:true})).toBeVisible();
  await page.getByLabel('總重量（選填）').fill('1.25');await page.getByLabel('重量單位').click();await page.getByRole('option',{name:'KG',exact:true}).click();
  const created=page.waitForResponse(response=>response.request().method()==='POST'&&/\/fulfillments\/[^/]+\/shipments\/create$/u.test(new URL(response.url()).pathname));await page.getByRole('button',{name:'建立出貨草稿',exact:true}).click();const createResponse=await created;expect(createResponse.status()).toBe(201);const id=(await createResponse.json()).data.outcome.id;await expect(page).toHaveURL(new RegExp(`/shipments/${id}$`));
  for(const width of [375,768,1024,1440]){await page.setViewportSize({width,height:900});await expect(page.getByRole('region',{name:'出貨單內容',exact:true})).toBeVisible();await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await page.screenshot({path:info.outputPath(`shipment-${width}.png`)});}
  await page.getByRole('button',{name:'載入完整出貨庫位摘要',exact:true}).click();await expect(page.getByText('完整摘要共 2 筆庫位／批號，2 行。表格可分頁核對。',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'提交確認出貨',exact:true}).focus();await page.keyboard.press('Enter');const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();await dialog.getByRole('button',{name:'確認全部出貨',exact:true}).click();await expect(page.getByText('已出貨',{exact:true})).toBeVisible();expect(observed.commands).toHaveLength(1);
  await expect(page.getByRole('button',{name:'保存出貨草稿',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'提交確認出貨',exact:true})).toHaveCount(0);
  for(const [label,title,packing]of [['送貨單列印','送貨單',false],['裝箱單列印','裝箱單',true]]){
   const response=page.waitForResponse(value=>new URL(value.url()).pathname===`/api/v1/shipments/${id}/delivery-note`);await page.getByRole('link',{name:label,exact:true}).click();expect((await response).headers()['cache-control'].replaceAll(' ','')).toBe('private,no-store');await expect(page.getByRole('region',{name:`${title}預覽`,exact:true})).toContainText('Synthetic browser carrier');await expect(page.locator('.shipment-document-lines tbody tr')).toHaveCount(2);if(packing)await expect(page.locator('.shipment-document-rows tbody tr')).toHaveCount(2);
   const pdf=await page.pdf({path:info.outputPath(packing?'packing.pdf':'delivery.pdf'),format:'A4',printBackground:true,preferCSSPageSize:true});expect(pdf.toString('latin1').startsWith('%PDF-')).toBe(true);expect(pdf.length).toBeGreaterThan(1000);await page.getByRole('link',{name:'返回出貨單',exact:true}).click();
  }
  await page.reload();await expect(page.getByText('已出貨',{exact:true})).toBeVisible();const [issues]=await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[id]);expect(issues).toHaveLength(2);
  await test.step('FR-002 partial shipment Queue summary and source dates', async()=>{
   await f.db.execute("UPDATE sales_order_lines SET ordered_quantity=6,ordered_base_quantity=6,line_amount=6,backordered_base_quantity=1 WHERE id=?",[f.s.lineId]);
   await f.db.execute("UPDATE sales_orders SET total_amount=8,has_backorder=1,backorder_line_count=1,requested_delivery_date='2023-11-17',updated_at=? WHERE id=?",[f.time.nowMs(),f.s.orderId]);
   const response=page.waitForResponse(value=>new URL(value.url()).pathname==='/api/v1/fulfillment-queue');
   await page.goto('/fulfillment/queue');
   const queue=await response;
   expect(queue.status()).toBe(200);
   const [order]=(await queue.json()).data.items;
   expect(order.updatedAt).toBe(f.time.nowMs());
   const row=page.getByRole('row').filter({hasText:order.salesOrderNumber});
   await expect(row).toHaveCount(1);
   for(const value of [order.customerCode+' — '+order.customerName,order.warehouseCode+' — '+order.warehouseName,'2023-11-14','2023-11-17','部分履約']){
    await expect(row).toContainText(value);
   }
   const updated=page.getByRole('columnheader',{name:'更新時間',exact:true});
   await expect(updated).toBeVisible();
   const updatedCell=row.getByRole('cell').nth(await updated.evaluate(header=>header.cellIndex));
   await updatedCell.scrollIntoViewIfNeeded();
   await expect(updatedCell).toBeVisible();
   const expected=await page.evaluate(value=>new Intl.DateTimeFormat('zh-HK',{timeZone:'Asia/Hong_Kong',dateStyle:'short',timeStyle:'short'}).format(value),order.updatedAt);
   await expect(updatedCell).toHaveText(expected);
   await row.getByText(/^查看 \d+ 行數量$/u).click();
   await expect(row).toContainText('訂購 6／已預留 2／欠貨 1／已履約 3／已計劃 0／可履約 2');
   await expect(row.getByText(/訂購 6／已預留 2/u)).toBeVisible();
   await updatedCell.scrollIntoViewIfNeeded();
   await page.screenshot({path:info.outputPath('queue-partial.png'),fullPage:true});
  });
  safeBrowser(observed);
 }finally{await runtime.close();}
});

async function verifyLateShipmentCommit(browser){
 let activeGate;
 const installed=new WeakSet();
 const poolFactory=config=>{
  const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);
  pool.getConnection=async()=>{
   const connection=await get();
   if(installed.has(connection))return connection;
   installed.add(connection);
   const execute=connection.execute.bind(connection);
   connection.execute=async(sql,values)=>{
    const text=typeof sql==="string"?sql:sql.sql;
    const current=activeGate;
    if(current?.eventId&&values?.[0]===current.eventId&&text.startsWith("INSERT INTO fulfillment_operation_requests(")){
     current.reachInsert();
     await current.gate;
    }
    return execute(sql,values);
   };
   return connection;
  };
  return pool;
 };
 const runtime=await setup(false,{mysqldatabase:{poolFactory}});
 async function verify({confirming,shipmentId}){
  let eventId,original,reachInsert,releaseInsert;
  const reached=new Promise(resolve=>{reachInsert=resolve;}),gate=new Promise(resolve=>{releaseInsert=resolve;});
  activeGate={eventId:null,reachInsert,gate};
  const context=await browser.newContext({baseURL:`http://127.0.0.1:${process.env.FULFILLMENT_TEST_CLIENT_PORT}`});
  try{
   const page=await context.newPage(),{f,draft}=runtime;
   const failures=[],pageErrors=[],consoleErrors=[],posts=[];
   page.on("pageerror",error=>pageErrors.push(error.message));
   page.on("requestfailed",request=>failures.push(new URL(request.url()).pathname));
   page.on("console",message=>{
    if(["error","warning"].includes(message.type())&&!/Failed to load resource:.*(?:403|404|409)|net::ERR_FAILED/u.test(message.text()))consoleErrors.push(message.text());
   });
   await runtime.login(page);
   await page.goto(`/shipments/${shipmentId}`);
   let path,checkLabel;
   if(confirming){
    path=`/api/v1/shipments/${shipmentId}/confirm`;
    checkLabel="查詢原確認結果";
    await page.getByRole("button",{name:"載入完整出貨庫位摘要",exact:true}).click();
    await expect(page.getByRole("button",{name:"提交確認出貨",exact:true})).toBeEnabled();
   }else{
    await page.getByRole("button",{name:"取消出貨草稿",exact:true}).click();
    await page.getByRole("button",{name:"確認取消出貨草稿",exact:true}).click();
    await expect(page.getByText("已取消",{exact:true})).toBeVisible();
    await page.getByRole("link",{name:"查看來源履約單",exact:true}).click();
    path=`/api/v1/fulfillments/${draft.shipment.fulfillmentId}/shipments/create`;
    checkLabel="查詢原草稿操作";
    await expect(page.getByRole("button",{name:"建立出貨草稿",exact:true})).toBeEnabled();
    await page.getByLabel("出貨備註（選填）").fill("Immutable original browser intent");
   }
   const [[salesBefore]]=await f.db.query("SELECT fulfilled_base_quantity FROM sales_order_lines WHERE id=?",[f.s.lineId]);
   await page.route("**"+path,async route=>{
    const request=route.request(),body=request.postDataJSON();posts.push(body);
    if(posts.length>1){await route.continue();return;}
    eventId=body.eventId;activeGate.eventId=eventId;
    // The actual API receives the original headers and payload, while the browser loses its response.
    const headers=await request.allHeaders();
    delete headers["content-length"];
    original=fetch(request.url(),{method:"POST",headers,body:request.postData()});
    await Promise.race([reached,original.then(reply=>{throw new Error(`Original response before SQL gate: ${reply.status}`);})]);
    await route.abort("failed");
   });
   const inquiry=page.waitForResponse(reply=>reply.status()===404&&new URL(reply.url()).pathname.endsWith("/by-event/"+eventId));
   if(confirming){
    await page.getByRole("button",{name:"提交確認出貨",exact:true}).click();
    await page.getByRole("button",{name:"確認全部出貨",exact:true}).click();
   }else{
    await page.getByRole("button",{name:"建立出貨草稿",exact:true}).click();
    await page.getByRole("button",{name:checkLabel,exact:true}).click();
   }
   const checked=await inquiry;
   expect((await checked.json()).error.code).toBe("FULFILLMENT_NOT_FOUND");
   const resend=page.getByRole("button",{name:"以原操作重新提交",exact:true});
   await expect(resend).toBeEnabled();
   expect(posts).toHaveLength(1);
   expect((await f.db.query("SELECT id FROM fulfillment_operation_requests WHERE event_id=?",[eventId]))[0]).toHaveLength(0);
   expect((await f.db.query("SELECT id FROM shipment_issue_details WHERE shipment_id=?",[shipmentId]))[0]).toHaveLength(0);
   releaseInsert();
   const committed=await original;
   expect(committed.status).toBe(confirming?200:201);
   const result=(await committed.json()).data;
   const id=confirming?shipmentId:result.outcome.id;
   const returned=page.waitForResponse(reply=>reply.request().method()==="POST"&&new URL(reply.url()).pathname===path);
   await resend.click();
   expect((await returned).status()).toBe(confirming?200:201);
   expect(posts).toEqual([posts[0],posts[0]]);
   await expect(page).toHaveURL(new RegExp(`/shipments/${id}$`));
   await expect(page.getByText(confirming?"已出貨":"草稿",{exact:true}).first()).toBeVisible();
   await expect(resend).toHaveCount(0);
   if(!confirming)await expect(page.getByLabel("出貨備註（選填）")).toHaveValue(posts[0].notes);
   const changed=confirming?{...posts[0],version:posts[0].version+1}:{...posts[0],notes:"Conflicting same-event intent"};
   const refused=page.waitForResponse(reply=>reply.request().method()==="POST"&&new URL(reply.url()).pathname===path);
   await page.evaluate(async ({path,body})=>{
    const {httpClient}=await import("/src/framework/http/HttpClient.js");
    await httpClient.post(path,{idempotent:true,idempotencyKey:body.eventId,body}).catch(()=>null);
   },{path,body:changed});
   expect((await refused).status()).toBe(409);
   const [operation]=await f.db.query("SELECT target_id,status FROM fulfillment_operation_requests WHERE event_id=?",[eventId]);
   expect(operation.map(row=>({id:String(row.target_id),status:row.status}))).toEqual([{id,status:"SUCCEEDED"}]);
   const [issues]=await f.db.query("SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?",[id]);
   const [[sales]]=await f.db.query("SELECT fulfilled_base_quantity FROM sales_order_lines WHERE id=?",[f.s.lineId]);
   const [audits]=await f.db.query("SELECT target_type, target_id FROM fulfillment_audit_logs WHERE event_id=? AND JSON_UNQUOTE(JSON_EXTRACT(after_summary, '$.status'))=? ORDER BY target_type",[eventId,confirming?"SHIPPED":"DRAFT"]);
   expect(audits.map(row=>[row.target_type,String(row.target_id)])).toEqual([
    ...(confirming?[["FULFILLMENT",draft.shipment.fulfillmentId]]:[]),["SHIPMENT",id]
   ]);
   if(confirming){
    expect(issues).toHaveLength(1);
    expect(BigInt(sales.fulfilled_base_quantity)).toBe(BigInt(salesBefore.fulfilled_base_quantity)+BigInt(issues[0].issued_base_quantity));
    const [terminal]=await f.db.query("SELECT id FROM shipment_status_history WHERE shipment_id=? AND event_id=? AND action='CONFIRM'",[id,eventId]);
    expect(terminal).toHaveLength(1);
   }else{
    expect(issues).toHaveLength(0);
    expect(sales).toEqual(salesBefore);
    const [drafts]=await f.db.query("SELECT id FROM shipments WHERE fulfillment_id=? AND status='DRAFT'",[draft.shipment.fulfillmentId]);
    expect(drafts.map(row=>String(row.id))).toEqual([id]);
   }
   expect({pageErrors,consoleErrors,failures}).toEqual({pageErrors:[],consoleErrors:[],failures:[path]});
   return id;
  }finally{
   releaseInsert();
   try{await original?.catch(()=>null);}finally{await context.close();}
  }
 }
 try{
  const id=await verify({confirming:false,shipmentId:runtime.draft.outcome.id});
  await verify({confirming:true,shipmentId:id});
 }finally{await runtime.close();}
}

test('BROWSER-SHIPMENT-RECOVERY native stale source, revoked access and original-event unknown result never resubmit',async({browser})=>{
 for(const scenario of ['inventory-read','version','stale','revoked','unknown']){
  let eventId=null,releaseGate=()=>{},phaseBCount=0;const gate=new Promise(resolve=>{releaseGate=resolve;}),installed=new WeakSet();
  const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{const connection=await get();if(installed.has(connection))return connection;installed.add(connection);const query=connection.query.bind(connection);connection.query=async(sql,values)=>{const result=await query(sql,values),text=typeof sql==='string'?sql:sql.sql;if(eventId&&text==='SELECT id FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE'&&values?.[0]===eventId){phaseBCount++;if(phaseBCount===1)await gate;}return result;};return connection;};return pool;};
  let runtime,context;
  try{
   runtime=await setup(false,scenario==='unknown'?{mysqldatabase:{poolFactory}}:{},scenario==='inventory-read');context=await browser.newContext({baseURL:`http://127.0.0.1:${process.env.FULFILLMENT_TEST_CLIENT_PORT}`});const page=await context.newPage(),{f,draft}=runtime,observed=observe(page),path=`/api/v1/shipments/${draft.outcome.id}/confirm`;
   await runtime.login(page);await page.goto(`/shipments/${draft.outcome.id}`);await page.getByRole('button',{name:'載入完整出貨庫位摘要',exact:true}).click();await page.getByLabel('出貨備註（選填）').fill('Unsaved synthetic browser input');await expect(page.getByRole('button',{name:'提交確認出貨',exact:true})).toBeDisabled();await page.getByLabel('出貨備註（選填）').fill('Retained synthetic browser input');await expect(page.getByRole('button',{name:'提交確認出貨',exact:true})).toBeEnabled();
   if(scenario==='inventory-read'){
    let addressPath;
    const refresh=page.getByRole('button',{name:'重新載入有效地址及聯絡人',exact:true});
    await f.db.query('RENAME TABLE customer_addresses TO test_unavailable_customer_addresses');
    try{
     const observedFailure=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/shipping-addresses'));
     await refresh.click();const response=await observedFailure,body=await response.json();
     expect(response.status()).toBe(503);expect(body.error.code).toBe('FULFILLMENT_DEPENDENCY_UNAVAILABLE');
     const alert=page.getByRole('region',{name:'出貨草稿資料'}).getByRole('alert');
     await expect(alert).toContainText('相關服務暫時不可用');
     expect(body.meta.requestId).toMatch(/^[a-f0-9-]{36}$/u);
     await expect(alert).toContainText('請求識別碼：'+body.meta.requestId);
     await expect(page.getByRole('button',{name:'保存出貨草稿',exact:true})).toBeDisabled();
     await expect(page.getByLabel('出貨備註（選填）')).toHaveValue('Retained synthetic browser input');
     expect(observed.commands).toHaveLength(0);
     addressPath=new URL(response.url()).pathname;
     safeBrowser(observed,{responses:[{status:503,path:addressPath}]});
    }finally{await f.db.query('RENAME TABLE test_unavailable_customer_addresses TO customer_addresses');}
    expect((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0]).toHaveLength(0);
    const [[order]]=await f.db.query("SELECT version FROM sales_orders WHERE id=?",[f.s.orderId]);
    const additional=await f.execute(()=>f.fulfillments.create({
     eventId:randomUUID(),salesOrderId:f.s.orderId,salesOrderVersion:Number(order.version),
     lines:[{salesOrderLineId:f.s.lineId,plannedBaseQuantity:"1"}]
    }));
    await page.goto(`/fulfillments/${additional.outcome.id}`);
    const recommend=page.getByRole("button",{name:"載入完整分配推薦",exact:true});
    await expect(recommend).toBeEnabled();
    const candidatePath=`/api/v1/fulfillments/${additional.outcome.id}/allocation-candidates`;
    await f.db.query("RENAME TABLE inventory_bins TO test_unavailable_inventory_bins");
    try{
     const failed=page.waitForResponse(reply=>new URL(reply.url()).pathname===candidatePath);
     await recommend.click();
     const reply=await failed,body=await reply.json();
     expect(reply.status()).toBe(503);
     expect(body.error.code).toBe("FULFILLMENT_DEPENDENCY_UNAVAILABLE");
     const alert=page.getByRole("region",{name:"庫存分配",exact:true}).locator('[role="alert"][tabindex="-1"]');
     await expect(alert).toContainText("相關服務暫時不可用");
     expect(body.meta.requestId).toMatch(/^[a-f0-9-]{36}$/u);
     await expect(alert).toContainText("請求識別碼："+body.meta.requestId);
     await expect(page.getByRole("button",{name:"提交分配",exact:true})).toHaveCount(0);
    }finally{await f.db.query("RENAME TABLE test_unavailable_inventory_bins TO inventory_bins");}
    await page.goto(`/shipments/${draft.outcome.id}`);
    await page.getByRole("button",{name:"載入完整出貨庫位摘要",exact:true}).click();
    // Finish the normal pick-list read before injecting the Confirm dependency fault.
    await expect(page.getByText(/^完整摘要共 .+。表格可分頁核對。$/u)).toBeVisible();
    const submitConfirmation=page.getByRole("button",{name:"提交確認出貨",exact:true});
    await expect(submitConfirmation).toBeEnabled();
    let accepted;
    const [[salesBefore]]=await f.db.query('SELECT fulfilled_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);
    await f.db.query('RENAME TABLE inventory_bins TO test_unavailable_inventory_bins');
    try{
     await submitConfirmation.click();
     const response=page.waitForResponse(reply=>new URL(reply.url()).pathname===path);
     await page.getByRole('button',{name:'確認全部出貨',exact:true}).click();
     const pending=await response;expect(pending.status()).toBe(202);accepted=(await pending.json()).data;
     expect(accepted.eventId).toBe(observed.commands[0].eventId);
     await expect(page.getByText('關聯識別碼：'+accepted.correlationId,{exact:true})).toBeVisible();
     await expect(page.getByText('正查詢同一確認結果；不會重新提交',{exact:true})).toBeVisible();
     const [[operation]]=await f.db.query('SELECT status FROM fulfillment_operation_requests WHERE event_id=?',[accepted.eventId]);
     expect(operation.status).toBe('IN_PROGRESS');
     expect((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0]).toHaveLength(0);
     const [[sales]]=await f.db.query('SELECT fulfilled_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);
     expect(sales).toEqual(salesBefore);
    }finally{await f.db.query('RENAME TABLE test_unavailable_inventory_bins TO inventory_bins');}
    await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0,next_attempt_at=NULL WHERE event_id=?',[accepted.eventId]);
    const scheduler=runtime.app.services.require('scheduler');await scheduler.execute(scheduler.jobs.get('fulfillment.confirmationRecovery'));
    await expect(page.getByText('已出貨',{exact:true})).toBeVisible();
    expect(observed.commands).toHaveLength(1);
    const [[operation]]=await f.db.query('SELECT status,attempt_count FROM fulfillment_operation_requests WHERE event_id=?',[accepted.eventId]);
    expect(operation).toMatchObject({status:'SUCCEEDED',attempt_count:2});
    expect((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0]).toHaveLength(1);
    safeBrowser(observed,{responses:[{status:503,path:addressPath},{status:503,path:candidatePath}]});
    continue;
   }
   if(scenario==='version')await f.db.execute('UPDATE shipments SET version=version+1 WHERE id=?',[draft.outcome.id]);
   if(scenario==='stale')await f.db.execute('UPDATE customer_addresses SET version=version+1,updated_at=? WHERE id=?',[Date.now(),f.s.addressId]);
   if(scenario==='revoked')await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE p.name='fulfillment.operation' AND rp.role_id IN (SELECT role_id FROM user_roles WHERE user_id=?)",[f.userId]);
   if(scenario==='unknown')await page.route('**'+path,async route=>{eventId=route.request().postDataJSON().eventId;const response=await route.fetch();expect(response.status()).toBe(202);await route.abort('failed');});
   await page.getByRole('button',{name:'提交確認出貨',exact:true}).click();const result=scenario==='unknown'?null:page.waitForResponse(response=>new URL(response.url()).pathname===path);await page.getByRole('button',{name:'確認全部出貨',exact:true}).click();
   if(scenario==='unknown'){
    await expect.poll(()=>phaseBCount).toBe(1);await expect(page.getByText('正查詢同一確認結果；不會重新提交',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'保存出貨草稿',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'取消出貨草稿',exact:true})).toBeDisabled();await page.reload();await expect(page.getByText('正查詢同一確認結果；不會重新提交',{exact:true})).toBeVisible();releaseGate();await expect(page.getByText('已出貨',{exact:true})).toBeVisible();expect(phaseBCount).toBe(1);expect(observed.commands).toHaveLength(1);expect(observed.commands[0].eventId).toBe(eventId);await page.goto('/shipments');await expect(page.getByRole('region',{name:'出貨單列表內容',exact:true})).toBeVisible();safeBrowser(observed,{failed:[path]});
   }else{
    const response=await result;expect(response?.status()).toBe(scenario==='revoked'?403:409);await expect(page.getByLabel('出貨備註（選填）')).toHaveValue('Retained synthetic browser input');await expect(page.getByRole('alert').first()).toBeVisible();if(scenario==='version'){expect((await response.json()).error.code).toBe('VERSION_CONFLICT');await expect(page.getByRole('alert').first()).toContainText('重新載入');}expect(observed.commands).toHaveLength(1);const [[row]]=await f.db.query('SELECT status FROM shipments WHERE id=?',[draft.outcome.id]);expect(row.status).toBe('DRAFT');expect((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0]).toHaveLength(0);safeBrowser(observed,{responses:[{status:scenario==='revoked'?403:409,path}]});
   }
  }finally{releaseGate();try{await context?.close();}finally{await runtime?.close();}}
 }
 await verifyLateShipmentCommit(browser);
});
