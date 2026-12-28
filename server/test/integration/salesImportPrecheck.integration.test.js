import assert from "node:assert/strict";
import test from "node:test";
import {migrationFixture,enterSalesFixtureRequests} from "../sales/phase1/fixtures.js";
import {CustomerLookupService} from "../../src/modules/customer/CustomerLookupService.js";
import {ItemLookupService} from "../../src/modules/item/ItemLookupService.js";
const integrationTest=process.env.DB_INTEGRATION_TESTS==="1"?test:test.skip;
const capacityTest=process.env.SALES_CAPACITY_SEPARATE_STEP==="1"?test.skip:integrationTest;
integrationTest("TC-035 owner precheck batches resolve actual DB collation and preserve missing/inactive without business writes",async t=>{
 const f=await migrationFixture(t,[]),[[sku]]=await f.db.query("SELECT sku_code FROM item_skus WHERE id=?",[f.skuId]),[[uom]]=await f.db.query("SELECT code FROM item_uoms WHERE id=(SELECT uom_id FROM item_sku_uoms WHERE id=?)",[f.skuUomId]);
 let queries=0;const tx={query(...args){queries++;return f.db.query(...args);}},customers=new CustomerLookupService({database:f.db}),items=new ItemLookupService({database:f.db,time:{nowMs:()=>f.now},logger:{error:async()=>{}}});
 const snapshots=await customers.getSalesPrecheckSnapshotsInTransaction(tx,[f.customerId,Number.MAX_SAFE_INTEGER]);assert.equal(queries,1);assert.equal(snapshots.get(f.customerId).status,"active");assert.equal(snapshots.get(Number.MAX_SAFE_INTEGER),null);
 const codes=[{skuCode:sku.sku_code.toUpperCase(),salesUomCode:uom.code.toUpperCase()},{skuCode:sku.sku_code,salesUomCode:"MISSING"},{skuCode:"MISSING",salesUomCode:uom.code}];
 queries=0;const resolved=await items.resolveSaleCodesInTransaction(tx,codes);assert.equal(queries,1);assert.equal(resolved[0].sku.skuId,f.skuId);assert.equal(resolved[0].salesUom.skuUomId,f.skuUomId);assert.equal(resolved[1].salesUom,null);assert.equal(resolved[2].sku,null);
 await f.db.execute("UPDATE item_skus SET status='discontinued' WHERE id=?",[f.skuId]);await f.db.execute("UPDATE customers SET status='blocked' WHERE id=?",[f.customerId]);
 assert.equal((await items.resolveSaleCodesInTransaction(tx,[codes[0]]))[0].sku.usable,false);assert.equal((await customers.getSalesPrecheckSnapshotsInTransaction(tx,[f.customerId])).get(f.customerId).status,"blocked");
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE customer_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations",[f.customerId,f.skuId]);assert.equal(effects.orders,0);assert.equal(effects.reservations,0);
});

integrationTest("TC-035 real owner precheck batches isolate invalid sources and duplicate routing without SO or reservation effects",async t=>{
 const {randomUUID}=await import("node:crypto"),{precheckSalesOrders,salesSourceHash}=await import("../../src/modules/sales/salesImportPrecheck.js"),f=await migrationFixture(t,[]);
 const [[sku]]=await f.db.query("SELECT sku_code FROM item_skus WHERE id=?",[f.skuId]),[[uom]]=await f.db.query("SELECT code FROM item_uoms WHERE id=(SELECT uom_id FROM item_sku_uoms WHERE id=?)",[f.skuUomId]),[[warehouse]]=await f.db.query("SELECT warehouse_code FROM inventory_warehouses WHERE id=?",[f.warehouseId]);
 const group=()=>({sourceOrderKey:randomUUID(),externalOrderId:randomUUID(),channelCode:"SYNTHETIC",firstRowNo:2,lastRowNo:2,rowCount:1,errors:[],processingEventId:randomUUID(),payload:{customerId:f.customerId,channelCode:"SYNTHETIC",currencyCode:f.currency,orderDate:"2026-10-08",requestedDeliveryDate:null,warehouseCode:warehouse.warehouse_code.toUpperCase(),paymentTermCode:"",customerPoReference:"",notes:"",lines:[{skuCode:sku.sku_code.toUpperCase(),salesUomCode:uom.code.toUpperCase(),quantity:"1.000000",unitSellingPrice:"0.0000",lineNote:"",rowNumbers:[2]}]}});
 const valid=group(),missing=group(),duplicate=group(),alias=group();alias.payload.lines.push({...alias.payload.lines[0],skuCode:sku.sku_code.toLowerCase(),unitSellingPrice:"1.0000",rowNumbers:[3]});alias.lastRowNo=3;missing.payload.lines[0].skuCode="MISSING";
 const keyId=await f.insert("sales_external_order_keys",{channel_code:"SYNTHETIC",external_order_id:duplicate.externalOrderId,external_order_id_hash:salesSourceHash(duplicate.externalOrderId),source_type:"CSV",payload_hash:"0".repeat(64),status:"SUCCEEDED",sales_order_id:Number.MAX_SAFE_INTEGER,sales_order_number:"SO26000001",is_order_archived:1,claimed_at:f.now,updated_at:f.now});
 let queries=0;const tx={query(...args){queries++;return f.db.query(...args);}},results=await precheckSalesOrders({tx,groups:[valid,missing,duplicate,alias],customers:new CustomerLookupService({database:f.db}),items:new ItemLookupService({database:f.db,time:{nowMs:()=>f.now},logger:{error:async()=>{}}}),config:{importChannelCodes:["SYNTHETIC"]},nowMs:f.now});
 assert.deepEqual(results.map(r=>r.status),["VALID","INVALID","DUPLICATE","INVALID"]);assert.equal(results[0].payload.document.fulfillmentWarehouseId,f.warehouseId);assert.equal(results[2].duplicate.externalOrderKeyId,keyId);assert.equal(results[2].duplicate.isArchived,true);assert.ok(results[2].warnings.some(w=>w.code==="EXTERNAL_ORDER_PAYLOAD_CONFLICT"));assert.equal(results[3].errors[0].code,"SALES_LINE_MERGE_CONFLICT");assert.equal(queries,6);await f.db.execute("UPDATE customers SET status='blocked' WHERE id=?",[f.customerId]);const [replay]=await precheckSalesOrders({tx,groups:[duplicate],customers:new CustomerLookupService({database:f.db}),items:new ItemLookupService({database:f.db,time:{nowMs:()=>f.now},logger:{error:async()=>{}}}),config:{importChannelCodes:["SYNTHETIC"]},nowMs:f.now});assert.equal(replay.status,"DUPLICATE");assert.equal(replay.duplicate.externalOrderKeyId,keyId);
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE customer_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys",[f.customerId,f.skuId,salesSourceHash(valid.externalOrderId)]);assert.equal(effects.orders,0);assert.equal(effects.reservations,0);assert.equal(effects.source_keys,0);
});

integrationTest("HD-014 Customer batch precheck cannot authorize intake after Customer block or credit hold", async t => {
 for (const change of ["blocked", "on_hold"]) await t.test(change, async t => {
  const {randomUUID}=await import("node:crypto");
  const {salesSourceHash}=await import("../../src/modules/sales/salesImportPrecheck.js");
  const f=await workerFixture(t);
  await f.db.execute("UPDATE currencies SET status='ACTIVE' WHERE code=?",[f.currency]);
  await f.db.execute("UPDATE item_skus SET sellable=1 WHERE id=?",[f.skuId]);
  const job=await f.upload(),worker=await manualWorker(f);
  await worker.run();
  const ready=await f.facts(job.id);
  assert.equal(ready.job.status,"READY");assert.equal(ready.children[0].status,"VALID");
  const lookup=new CustomerLookupService({database:f.database});
  await f.database.withTransaction(async tx=>{
   const map=await lookup.getSalesPrecheckSnapshotsInTransaction(tx,[f.customerId,Number.MAX_SAFE_INTEGER,f.customerId]);
   assert.equal(map.size,2);assert.equal(map.get(Number.MAX_SAFE_INTEGER),null);
   assert.equal(map.get(f.customerId).status,"active");assert.equal(map.get(f.customerId).credit.configured,false);
   assert.ok(Object.isFrozen(map.get(f.customerId))&&Object.isFrozen(map.get(f.customerId).credit));
  });
  if(change==="blocked")await f.db.execute("UPDATE customers SET status='blocked',version=version+1 WHERE id=?",[f.customerId]);
  else await f.insert("customer_credit_profiles",{customer_id:f.customerId,credit_limit:"0.0000",credit_currency_code:f.currency,credit_status:"on_hold",credit_notes:"must not project",last_change_reason:"synthetic race",version:1,created_at:f.now,updated_at:f.now},"customer_id");
  const current=await f.database.withTransaction(tx=>lookup.getSalesPrecheckSnapshotsInTransaction(tx,[f.customerId]));
  assert.equal(change==="blocked"?current.get(f.customerId).status:current.get(f.customerId).credit.status,change);
  assert.equal(Object.hasOwn(current.get(f.customerId).credit,"creditNotes"),false);
  await f.service.confirm({claims:f.claims,id:job.id,input:{eventId:randomUUID(),version:Number(ready.job.version)}});
  await worker.run();
  const failed=await f.facts(job.id),expected=change==="blocked"?"CUSTOMER_NOT_SALEABLE":"CUSTOMER_CREDIT_ON_HOLD";
  assert.equal(failed.children[0].status,"FAILED");assert.equal(failed.children[0].result_code,expected);
  assert.ok(failed.errors.some(row=>row.error_code===expected));
  const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE customer_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys",[f.customerId,f.skuId,salesSourceHash(f.row.externalOrderId)]);
  assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0});
  assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);
 });
});

// Manual runs must not race the background tick while the scheduler starts.
const manualWorker = f => f.registeredWorker({intervalMs:60*60*1000});

async function workerFixture(t,{batchSize=2,channels=["SYNTHETIC"],channelRuntime=false}={}){
 const {randomUUID,createHash}=await import("node:crypto"),path=(await import("node:path")).default,{mkdtemp,writeFile,rm}=await import("node:fs/promises"),{stringify}=await import("csv-stringify/sync"),{SALES_CSV_COLUMNS}=await import("../../src/modules/sales/salesCsv.js"),{SalesImportService}=await import("../../src/modules/sales/SalesImportService.js"),{prepareDiskTempDirectory}=await import("../../src/framework/upload/normalizeUploadConfig.js"),{createApplication}=await import("../../src/framework/application/createApplication.js"),{defaultConfigurationSource}=await import("../../src/framework/configuration/applicationConfiguration.js"),{SchedulerService}=await import("../../src/services/scheduler/SchedulerService.js"),{SalesJobRuntimeService}=await import("../../src/services/salesJobs/SalesJobRuntimeService.js"),{SalesImportJob}=await import("../../src/services/salesJobs/jobs/SalesImportJob.js");
 const f=await migrationFixture(t,[]),source=defaultConfigurationSource(),config={...source,application:{...source.application,port:0},sales:{...source.sales,importChannelCodes:channels,importWorkerBatchSize:batchSize},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,"sales.importWorker":{enabled:channelRuntime}}}},app=await createApplication({configurationSource:config,serviceOptions:channelRuntime?{scheduler:{setTimer:()=>({}),clearTimer:()=>{}}}:undefined});t.after(()=>app.shutdown("sales_import_precheck_complete"));
 const base=prepareDiskTempDirectory(`storage/test-sales-precheck-${randomUUID()}`),root=prepareDiskTempDirectory(path.join(base,"jobs")),tempRoot=prepareDiskTempDirectory(path.join(base,"temp"));t.after(()=>rm(base,{recursive:true,force:true}));
 const database=app.services.require("mysqldatabase"),restoreRequests=enterSalesFixtureRequests(database),time=app.services.require("time"),logger=app.services.require("logging").logger,label="precheck-"+randomUUID().slice(0,8),roleId=await f.insert("roles",{name:label,created_at:f.now}),userId=await f.insert("users",{username:label,password_hash:"synthetic",display_name:"Synthetic",created_at:f.now,updated_at:f.now});
 t.after(restoreRequests);
 await f.db.execute("INSERT INTO user_roles (user_id,role_id) VALUES (?,?)",[userId,roleId]);for(const permission of ["sales.view","sales.import"])await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE name=?",[roleId,permission]);
 const claims={actorId:userId,claimedRoles:[label],claimedPermissions:["sales.view","sales.import"]},service=new SalesImportService({database,time,root,tempRoot}),name="sales.importWorker",[[original]]=await f.db.query("SELECT * FROM fr_job_leases WHERE job_name=?",[name]);
 f.beforeParents.push(async()=>{await f.db.execute("DELETE FROM sales_import_jobs WHERE created_by=?",[userId]);await f.db.execute("DELETE FROM sales_operation_requests WHERE actor_user_id=?",[userId]);await f.db.execute("DELETE FROM role_permissions WHERE role_id=?",[roleId]);await f.db.execute("DELETE FROM user_roles WHERE user_id=?",[userId]);if(original)await f.db.execute("UPDATE fr_job_leases SET owner=?,acquired_at=?,expires_at=? WHERE job_name=?",[original.owner,original.acquired_at,original.expires_at,name]);else await f.db.execute("DELETE FROM fr_job_leases WHERE job_name=?",[name]);});
 const [[sku]]=await f.db.query("SELECT sku_code FROM item_skus WHERE id=?",[f.skuId]),[[uom]]=await f.db.query("SELECT code FROM item_uoms WHERE id=(SELECT uom_id FROM item_sku_uoms WHERE id=?)",[f.skuUomId]),[[warehouse]]=await f.db.query("SELECT warehouse_code FROM inventory_warehouses WHERE id=?",[f.warehouseId]);
 const row={templateVersion:"1.0",sourceOrderKey:"A",channelCode:"SYNTHETIC",externalOrderId:"A-"+randomUUID(),customerId:String(f.customerId),warehouseCode:warehouse.warehouse_code,orderDate:"2026-10-08",requestedDeliveryDate:"",currencyCode:f.currency,paymentTermCode:"",customerPoReference:"",orderNotes:"",skuCode:sku.sku_code,salesUomCode:uom.code,quantity:"1",unitSellingPrice:"0",lineNote:""};
 async function upload(rows=[row],bytes,actorClaims=claims,trace={}){const content=bytes??stringify([SALES_CSV_COLUMNS.map(c=>c.name),...rows.map(r=>SALES_CSV_COLUMNS.map(c=>r[c.name]))]),directory=await mkdtemp(path.join(tempRoot,"upload-")),storedName=randomUUID()+".csv";await writeFile(path.join(directory,".upload-owner"),"erp-disk-upload-v1\n",{mode:0o600});await writeFile(path.join(directory,storedName),content,{mode:0o600});return (await service.createFromUpload({claims:actorClaims,trace,eventId:randomUUID(),file:{field:"file",path:path.join(directory,storedName),storedName,originalName:"synthetic.csv",mimeType:"text/csv",size:Buffer.byteLength(content),contentHash:createHash("sha256").update(content).digest("hex")}})).importJob;}
 async function registeredWorker({intervalMs}={}){const sources={mysqldatabase:database,time,logging:{logger}},services={require:key=>sources[key]},runtimeConfig={...app.configuration,scheduler:{...app.configuration.scheduler,enabled:true,startupJitterRatio:0,jobs:intervalMs===undefined?{}:{[name]:{intervalMs}}}},scheduler=new SchedulerService({config:runtimeConfig,services}),runtime=new SalesJobRuntimeService({config:runtimeConfig,services});sources.scheduler=scheduler;sources.salesJobs=runtime;const job=new SalesImportJob({config:runtimeConfig,services});await job.initialize();runtime.importer.root=root;runtime.importer.tempRoot=tempRoot;await scheduler.start();f.beforeParents.push(()=>scheduler.stop());return {scheduler,runtime,job,async run(){await scheduler.execute(scheduler.jobs.get(name));}};}
 const facts=async id=>({job:(await f.db.query("SELECT * FROM sales_import_jobs WHERE id=?",[id]))[0][0],children:(await f.db.query("SELECT * FROM sales_intake_orders WHERE import_job_id=? ORDER BY id",[id]))[0],errors:(await f.db.query("SELECT e.* FROM sales_intake_errors e JOIN sales_intake_orders i ON i.id=e.intake_order_id WHERE i.import_job_id=? ORDER BY e.id",[id]))[0]});
 return {...f,app,database,time,logger,root,tempRoot,userId,roleId,claims,row,service,upload,registeredWorker,facts};
}
integrationTest("TC-035 configured persistence batches above100 classify bounded groups and release the next valid job",async t=>{
 for(const batchSize of [101,102])await t.test(`batch=${batchSize}`,async t=>{
  const f=await workerFixture(t,{batchSize});assert.equal(f.app.configuration.sales.importWorkerBatchSize,batchSize);
  const rows=Array.from({length:110},(_,index)=>({...f.row,sourceOrderKey:`Config${batchSize}-${index}`,externalOrderId:`${f.row.externalOrderId}-Config${batchSize}-${index}`}));
  const job=await f.upload(rows),later=await f.upload([{...f.row,sourceOrderKey:`AfterConfig${batchSize}`,externalOrderId:`${f.row.externalOrderId}-AfterConfig${batchSize}`}]),worker=await manualWorker(f);
  let observed;const run=worker.runtime.importer.runPrecheckBatch.bind(worker.runtime.importer);
  worker.runtime.importer.runPrecheckBatch=async input=>{try{return await run(input);}catch(error){observed=error;throw error;}};
  await worker.run();await worker.scheduler.stop();const first=await f.facts(job.id),waiting=await f.facts(later.id);
  const effects=async()=>{const [[result]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE created_by=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id LIKE ?) AS source_keys",[f.userId,f.skuId,`${f.row.externalOrderId}-%`]);return result;};
  t.diagnostic(JSON.stringify({batchSize,failures:worker.scheduler.stats.get("sales.importWorker").failures,errorCode:observed?.code,status:first.job.status,children:first.children.length,valid:Number(first.job.valid_count),received:first.children.filter(row=>row.status==="RECEIVED").length,nextStatus:waiting.job.status,effects:await effects()}));
  assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(worker.scheduler.stats.get("sales.importWorker").timeouts,0);
  assert.equal(first.job.status,"VALIDATING");assert.equal(Number(first.job.source_order_count),110);assert.equal(first.children.length,110);assert.equal(Number(first.job.valid_count),100);assert.equal(first.children.filter(row=>row.status==="RECEIVED").length,10);assert.equal(first.job.lease_owner,null);assert.equal(waiting.job.status,"UPLOADED");
  const identities=first.children.map(row=>[row.id,row.source_order_key,row.processing_event_id,Buffer.from(row.source_order_key_hash).toString("hex"),row.payload_hash]);assert.equal(new Set(first.children.map(row=>row.processing_event_id)).size,110);
  const resumed=await manualWorker(f);await resumed.run();await resumed.scheduler.stop();const complete=await f.facts(job.id);
  assert.equal(resumed.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(resumed.scheduler.stats.get("sales.importWorker").timeouts,0);assert.equal(complete.job.status,"READY");assert.equal(Number(complete.job.valid_count),110);assert.ok(complete.children.every(row=>row.status==="VALID"));assert.deepEqual(complete.children.map(row=>[row.id,row.source_order_key,row.processing_event_id,Buffer.from(row.source_order_key_hash).toString("hex"),row.payload_hash]),identities);assert.deepEqual(complete.errors,[]);
  const next=await manualWorker(f);await next.run();await next.scheduler.stop();const advanced=await f.facts(later.id);
  assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(next.scheduler.stats.get("sales.importWorker").timeouts,0);assert.equal(advanced.job.status,"READY");assert.equal(Number(advanced.job.valid_count),1);assert.deepEqual(await effects(),{orders:0,reservations:0,source_keys:0});
 });
});

integrationTest("TC-035 real registered worker persists bounded partial precheck, resumes original children and has zero business effects",async t=>{
 const f=await workerFixture(t),job=await f.upload([f.row,{...f.row,sourceOrderKey:"B",externalOrderId:"B",skuCode:"MISSING"},{...f.row,sourceOrderKey:"C",externalOrderId:"C",quantity:"bad"},{...f.row,sourceOrderKey:"D",externalOrderId:"D"}]),worker=await manualWorker(f);
 await worker.run();assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);const first=await f.facts(job.id);assert.equal(first.job.status,"VALIDATING");assert.equal(Number(first.job.total_row_count),4);assert.equal(first.children.length,4);assert.notEqual(first.children[0].processing_event_id,worker.scheduler.owner);assert.equal(first.job.lease_owner,null);
 await worker.scheduler.stop();const second=await manualWorker(f);await second.run();assert.equal(second.scheduler.stats.get("sales.importWorker").failures,0);const result=await f.facts(job.id);assert.equal(result.job.status,"READY");assert.deepEqual([Number(result.job.valid_count),Number(result.job.invalid_count),Number(result.job.warning_count)],[2,2,2]);assert.deepEqual(result.children.map(r=>[r.id,r.processing_event_id]),first.children.map(r=>[r.id,r.processing_event_id]));assert.equal(result.errors.length,2);
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE created_by=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash IN (SELECT external_order_id_hash FROM sales_intake_orders WHERE import_job_id=?)) AS source_keys",[f.userId,f.skuId,job.id]);assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0});
});
async function admittedMalformedFixture(f){
 const job=await f.upload(),bytes=Buffer.from("invalid,header\n");
 const {createHash}=await import("node:crypto"),{writeFile}=await import("node:fs/promises"),path=(await import("node:path")).default;
 await writeFile(path.join(f.root,job.batchNumber,"source.csv"),bytes);
 await f.db.execute("UPDATE sales_import_jobs SET file_size_bytes=?,file_sha256=? WHERE id=?",
  [bytes.length,createHash("sha256").update(bytes).digest(),job.id]);
 return job;
}
integrationTest("TC-035 registered worker refuses revoked actor and malformed whole file admits no child",async t=>{
 const f=await workerFixture(t),job=await f.upload(),worker=await manualWorker(f);await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);await worker.run();assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);assert.equal((await f.facts(job.id)).children.length,0);assert.equal((await f.facts(job.id)).job.status,"UPLOADED");
 await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE name='sales.import'",[f.roleId]);await worker.run();assert.equal((await f.facts(job.id)).job.status,"READY");
 const malformed=await admittedMalformedFixture(f);await worker.run();const failed=await f.facts(malformed.id);assert.equal(failed.job.status,"FAILED");assert.equal(failed.children.length,0);assert.equal(failed.job.lease_owner,null);
 const {SalesImportQueryService}=await import("../../src/modules/sales/SalesImportQueryService.js");
 const summary=await new SalesImportQueryService({database:f.database}).get({claims:f.claims,id:malformed.id});
 assert.equal(summary.hasResultFile,false);
 await assert.rejects(()=>f.service.resolveResultDownload({claims:f.claims,id:malformed.id}),{code:"SALES_IMPORT_RESULT_UNAVAILABLE"});
});
integrationTest("TC-035 a revoked oldest uploader cannot starve the next authorized job",async t=>{
 const f=await workerFixture(t),{randomUUID}=await import("node:crypto"),label="old-"+randomUUID().slice(0,8),oldId=await f.insert("users",{username:label,password_hash:"synthetic",display_name:"Synthetic",created_at:f.now,updated_at:f.now});await f.db.execute("INSERT INTO user_roles (user_id,role_id) VALUES (?,?)",[oldId,f.roleId]);
 f.beforeParents.push(async()=>{await f.db.execute("DELETE FROM sales_import_jobs WHERE created_by=?",[oldId]);await f.db.execute("DELETE FROM sales_operation_requests WHERE actor_user_id=?",[oldId]);await f.db.execute("DELETE FROM user_roles WHERE user_id=?",[oldId]);});
 const oldest=await f.upload(undefined,undefined,{...f.claims,actorId:oldId}),newer=await f.upload([{...f.row,sourceOrderKey:"Newer",externalOrderId:"Newer"}]);await f.db.execute("UPDATE users SET status='disabled' WHERE id=?",[oldId]);const worker=await manualWorker(f);await worker.run();
 assert.equal((await f.facts(oldest.id)).children.length,0);assert.equal((await f.facts(newer.id)).job.status,"READY");assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);
});
integrationTest("TC-035 lost ingestion COMMIT acknowledgement resumes exact persisted source events once",async t=>{
 const f=await workerFixture(t),job=await f.upload([f.row,{...f.row,sourceOrderKey:"B",externalOrderId:"B"},{...f.row,sourceOrderKey:"C",externalOrderId:"C",quantity:"bad"},{...f.row,sourceOrderKey:"D",externalOrderId:"D"}]),worker=await manualWorker(f);let lose=true;
 worker.runtime.importer.database={query:f.database.query.bind(f.database),async withTransaction(work,options){let inserted=false;const result=await f.database.withTransaction(tx=>work({query:tx.query.bind(tx),execute:async(sql,params)=>{const r=await tx.execute(sql,params);if(sql.startsWith("INSERT INTO sales_intake_orders"))inserted=true;return r;}}),options);if(inserted&&lose){lose=false;throw Object.assign(Error("synthetic lost acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});}return result;}};
 await worker.run();assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);const first=await f.facts(job.id);assert.equal(first.children.length,2);assert.deepEqual(first.children.map(child=>Number(child.first_row_no)),[2,3]);assert.equal(first.job.status,"VALIDATING");await worker.scheduler.stop();const next=await manualWorker(f);await next.run();await next.run();const result=await f.facts(job.id);assert.equal(result.job.status,"READY");assert.equal(result.children.length,4);assert.deepEqual(result.children.map(child=>Number(child.first_row_no)),[2,3,4,5]);for(const child of first.children)assert.equal(result.children.find(r=>r.id===child.id).processing_event_id,child.processing_event_id);assert.equal(result.errors.length,1);
});
integrationTest("TC-035 actual Scheduler stop aborts child persistence and expired business claim resumes on a new registered worker",async t=>{
 const f=await workerFixture(t),job=await f.upload([f.row,{...f.row,sourceOrderKey:"B",externalOrderId:"B"}]),worker=await f.registeredWorker({intervalMs:60*60*1000}),entered=Promise.withResolvers();let held=false;
 worker.runtime.importer.database={query:f.database.query.bind(f.database),withTransaction:(work,options)=>f.database.withTransaction(tx=>work({query:tx.query.bind(tx),execute:async(sql,params)=>{const result=await tx.execute(sql,params);if(!held&&sql.startsWith("INSERT INTO sales_intake_orders")){held=true;entered.resolve();await new Promise((resolve,reject)=>{options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true});});}return result;}}),options)};
 const execution=worker.run();await Promise.race([entered.promise,execution.then(()=>assert.fail("worker did not reach persistence"))]);assert.deepEqual(await worker.scheduler.stop({timeoutMs:1000}),{stopped:true,drained:true});await execution;
 const stopped=await f.facts(job.id);assert.equal(stopped.children.length,0);assert.equal(stopped.job.status,"VALIDATING");assert.match(stopped.job.lease_owner,/^[a-f0-9-]{36}$/u);assert.equal(worker.runtime.importPrincipal(),null);
 await f.db.execute("UPDATE sales_import_jobs SET lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[job.id]);const next=await manualWorker(f);await next.run();const result=await f.facts(job.id);assert.equal(result.job.status,"READY");assert.equal(result.children.length,2);assert.equal(result.job.lease_owner,null);
});
integrationTest("TC-035 provider failure and changed runtime signal preserve recoverable original children without invalidating peers",async t=>{
 const f=await workerFixture(t),job=await f.upload([f.row,{...f.row,sourceOrderKey:"B",externalOrderId:"B"}]),worker=await manualWorker(f),{ItemLookupService}=await import("../../src/modules/item/ItemLookupService.js");
 worker.runtime.importer.workerOptions.itemProvider={resolveSaleCodesInTransaction(){throw Error("synthetic provider outage");}};await worker.run();const first=await f.facts(job.id);assert.equal(first.children.length,2);assert.ok(first.children.every(r=>r.status==="RECEIVED"));assert.equal(first.errors.length,0);assert.equal(first.job.status,"VALIDATING");
 const items=new ItemLookupService({database:f.database,time:f.time,logger:f.logger}),authorize=worker.runtime.importer.precheck.authorize;let swapped=false;worker.runtime.importer.precheck.items={async resolveSaleCodesInTransaction(...args){const result=await items.resolveSaleCodesInTransaction(...args);swapped=true;return result;}};
 worker.runtime.importer.precheck.authorize=()=>{const principal=authorize();return swapped&&principal?{...principal,signal:new AbortController().signal}:principal;};await worker.run();const fenced=await f.facts(job.id);assert.ok(fenced.children.every(r=>r.status==="RECEIVED"));assert.equal(fenced.errors.length,0);assert.deepEqual(fenced.children.map(r=>r.processing_event_id),first.children.map(r=>r.processing_event_id));await worker.scheduler.stop();
 await f.db.execute("UPDATE sales_import_jobs SET lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[job.id]);const next=await manualWorker(f);await next.run();const final=await f.facts(job.id);assert.equal(final.job.status,"READY");assert.ok(final.children.every(r=>r.status==="VALID"));assert.deepEqual(final.children.map(r=>r.processing_event_id),first.children.map(r=>r.processing_event_id));
});
integrationTest("TC-035 bounded SQL chunks roll back the entire configured persistence batch and retry without child effects",async t=>{
 const f=await workerFixture(t,{batchSize:100}),rows=Array.from({length:101},(_,index)=>({...f.row,sourceOrderKey:"Bulk"+index,externalOrderId:"Bulk"+index,quantity:"bad"})),job=await f.upload(rows),worker=await manualWorker(f);let inserts=0;
 worker.runtime.importer.database={query:f.database.query.bind(f.database),withTransaction:(work,options)=>f.database.withTransaction(tx=>work({query:tx.query.bind(tx),execute:async(sql,params)=>{const result=await tx.execute(sql,params);if(sql.startsWith("INSERT INTO sales_intake_orders")&&++inserts===2)throw Error("synthetic second SQL chunk failure");return result;}}),options)};
 await worker.run();await worker.scheduler.stop();assert.equal(inserts,2);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);const failed=await f.facts(job.id);assert.equal(failed.children.length,0);assert.equal(failed.errors.length,0);assert.equal(Number(failed.job.source_order_count),101);
 const next=await manualWorker(f);await next.run();await next.scheduler.stop();const complete=await f.facts(job.id);assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(complete.job.status,"READY");assert.equal(complete.children.length,101);assert.equal(complete.errors.length,101);assert.ok(complete.children.every(row=>row.status==="INVALID"));assert.equal(new Set(complete.children.map(row=>row.processing_event_id)).size,101);
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE created_by=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations",[f.userId,f.skuId]);assert.deepEqual(effects,{orders:0,reservations:0});
});
integrationTest("TC-035 bounded errors roll back and committed replay preserves200-error sentinel with mixed existing/new groups",async t=>{
 for(const fault of ["error-rollback","lost-ack"])await t.test(fault,async t=>{
  const f=await workerFixture(t,{batchSize:fault==="lost-ack"?2:100}),rows=Array.from({length:101},(_,index)=>({...f.row,sourceOrderKey:"Resume"+index,externalOrderId:"Resume"+index,quantity:"bad"}));
  rows.push(...Array.from({length:71},()=>({...f.row,sourceOrderKey:"Errors",externalOrderId:"Errors",skuCode:"",quantity:"bad",unitSellingPrice:"bad"})));
  const job=await f.upload(rows),worker=await manualWorker(f);let injected=false,committedChildren=0;
  worker.runtime.importer.database={query:f.database.query.bind(f.database),async withTransaction(work,options){let inserted=0;const result=await f.database.withTransaction(tx=>work({query:tx.query.bind(tx),execute:async(sql,params)=>{const result=await tx.execute(sql,params);if(sql.startsWith("INSERT INTO sales_intake_orders"))inserted+=params.length/15;if(fault==="error-rollback"&&sql.startsWith("INSERT INTO sales_intake_errors")&&params.includes("TOO_MANY_ERRORS")&&!injected){injected=true;throw Error("synthetic error insert failure");}return result;}}),options);committedChildren+=inserted;if(fault==="lost-ack"&&inserted&&!injected){injected=true;throw Object.assign(Error("synthetic lost committed batch acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});}return result;}};
  await worker.run();await worker.scheduler.stop();assert.equal(injected,true);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);const first=await f.facts(job.id);assert.equal(first.children.length,committedChildren);if(fault==="error-rollback")assert.ok(first.children.every(row=>row.source_order_key!=="Errors"));else assert.equal(first.children.length,2);
  if(fault==="lost-ack"){
   const original=first.children[0];await f.db.execute("UPDATE sales_intake_orders SET payload_hash=? WHERE id=?",["0".repeat(64),original.id]);const blocked=await manualWorker(f);blocked.runtime.importer.workerOptions.config={...blocked.runtime.importer.workerOptions.config,importWorkerBatchSize:102};let observed;const run=blocked.runtime.importer.runPrecheckBatch.bind(blocked.runtime.importer);blocked.runtime.importer.runPrecheckBatch=async request=>{try{return await run(request);}catch(error){observed=error;throw error;}};
   await blocked.run();await blocked.scheduler.stop();assert.equal(blocked.scheduler.stats.get("sales.importWorker").failures,1);while(observed&&observed.code!=="SALES_SOURCE_HASH_COLLISION")observed=observed.cause;assert.equal(observed?.code,"SALES_SOURCE_HASH_COLLISION");const rejected=await f.facts(job.id);assert.equal(rejected.children.length,2);assert.equal(rejected.errors.length,first.errors.length);assert.deepEqual(rejected.children.map(row=>[row.id,row.processing_event_id]),first.children.map(row=>[row.id,row.processing_event_id]));assert.equal(rejected.children.find(row=>row.id===original.id).payload_hash,"0".repeat(64));await f.db.execute("UPDATE sales_intake_orders SET payload_hash=? WHERE id=?",[original.payload_hash,original.id]);
  }
  const next=await manualWorker(f);next.runtime.importer.workerOptions.config={...next.runtime.importer.workerOptions.config,importWorkerBatchSize:100};await next.run();await next.scheduler.stop();const complete=await f.facts(job.id);assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(complete.job.status,"READY");assert.equal(complete.children.length,102);assert.equal(complete.errors.length,301);const capped=complete.children.find(row=>row.source_order_key==="Errors"),errors=complete.errors.filter(row=>row.intake_order_id===capped.id);assert.equal(errors.length,200);assert.equal(errors.at(-1).error_code,"TOO_MANY_ERRORS");assert.equal(Number(errors.at(-1).row_no),169);for(const child of first.children){const replay=complete.children.find(row=>row.id===child.id);assert.equal(replay.processing_event_id,child.processing_event_id);assert.equal(replay.payload_hash,child.payload_hash);}
 });
});
capacityTest("TC-035 real registered worker completes bounded50MiB/100000-row ingestion inside its unchanged30-second deadline",async t=>{
 for(const orders of [1000,10000])await t.test(`${orders}-orders`,async t=>{
  const f=await workerFixture(t,{batchSize:50}),{open,mkdtemp,writeFile}=await import("node:fs/promises"),path=(await import("node:path")).default,{randomUUID,createHash}=await import("node:crypto"),{SALES_CSV_COLUMNS}=await import("../../src/modules/sales/salesCsv.js"),{stringify}=await import("csv-stringify/sync"),directory=await mkdtemp(path.join(f.tempRoot,"upload-")),storedName=randomUUID()+".csv",filePath=path.join(directory,storedName),handle=await open(filePath,"w",0o600),digest=createHash("sha256");let bytes=0;
  const write=async text=>{digest.update(text);bytes+=Buffer.byteLength(text);await handle.write(text);};await write(SALES_CSV_COLUMNS.map(c=>c.name).join(",")+"\n");const lines=100000/orders;
  for(let source=0;source<orders;source++){let chunk="";for(let index=0;index<lines;index++){const value={...f.row,sourceOrderKey:"Group"+source,externalOrderId:"External"+source,skuCode:index===0?f.row.skuCode:"MISSING"+index,lineNote:""};let record=stringify([SALES_CSV_COLUMNS.map(c=>value[c.name])]);value.lineNote="x".repeat(524-Buffer.byteLength(record));record=stringify([SALES_CSV_COLUMNS.map(c=>value[c.name])]);assert.equal(Buffer.byteLength(record),524);chunk+=record;}await write(chunk);}
  await write("\n".repeat(52428800-bytes));await handle.close();await writeFile(path.join(directory,".upload-owner"),"erp-disk-upload-v1\n",{mode:0o600});
  const job=(await f.service.createFromUpload({claims:f.claims,eventId:randomUUID(),file:{field:"file",path:filePath,storedName,originalName:"capacity.csv",mimeType:"text/csv",size:bytes,contentHash:digest.digest("hex")}})).importJob,worker=await f.registeredWorker(),started=performance.now();await worker.run();const elapsedMs=Math.round(performance.now()-started),stat=worker.scheduler.stats.get("sales.importWorker");assert.equal(stat.timeouts,0);assert.equal(stat.failures,0);assert.ok(elapsedMs<30000);
  const [[counts]]=await f.db.query("SELECT total_row_count,source_order_count,(SELECT COUNT(*) FROM sales_intake_orders WHERE import_job_id=j.id) AS children FROM sales_import_jobs j WHERE id=?",[job.id]);assert.equal(Number(counts.total_row_count),100000);assert.equal(Number(counts.source_order_count),orders);assert.equal(Number(counts.children),orders);t.diagnostic(JSON.stringify({bytes,rows:100000,orders,elapsedMs,deadlineMs:30000}));await worker.scheduler.stop();
 });
});
integrationTest("TC-036 actual Import read APIs paginate safe summaries and enforce child-parent ownership for view-only users",async t=>{
 const f=await workerFixture(t),first=await f.upload([f.row,{...f.row,sourceOrderKey:"Invalid",externalOrderId:"Invalid",quantity:"bad"}]),worker=await manualWorker(f);await worker.run();const second=await f.upload([{...f.row,sourceOrderKey:"Second",externalOrderId:"Second"}]);await worker.run();await worker.scheduler.stop();
 const firstFacts=await f.facts(first.id),invalid=firstFacts.children.find(row=>row.status==="INVALID");assert.ok(invalid);
 await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);const {url}=await f.app.start(),token=await f.app.services.require("jwt").issue({roles:f.claims.claimedRoles,permissions:["sales.view"]},{subject:String(f.userId),version:await f.app.services.require("tokenRevocation").currentVersion(String(f.userId)),authTime:Math.floor(f.now/1000)});
 f.beforeParents.push(()=>f.db.execute("DELETE FROM fr_token_versions WHERE subject=?",[String(f.userId)]));
 const get=async(path,auth=true)=>{const response=await fetch(new URL(path,url),{headers:auth?{Authorization:`Bearer ${token}`}:{}});return {status:response.status,body:await response.json()};};
 const list=await get(`/api/v1/sales-imports?actorId=${f.userId}&pageSize=1&sortBy=batchNumber&descending=false`);assert.equal(list.status,200);assert.equal(list.body.data.total,2);assert.equal(list.body.data.items.length,1);assert.equal(list.body.data.items[0].id,first.id);assert.deepEqual(list.body.data.items[0].allowedActions,[]);
 const detail=await get(`/api/v1/sales-imports/${first.id}`);assert.equal(detail.status,200);assert.equal(detail.body.data.invalidCount,1);assert.doesNotMatch(JSON.stringify(detail.body),/source_file_path|safe_payload|processing_event_id|file_sha256|lease_owner|source\.csv/);
 const orders=await get(`/api/v1/sales-imports/${first.id}/orders?status=INVALID&pageSize=1`);assert.equal(orders.status,200);assert.equal(orders.body.data.total,1);assert.equal(orders.body.data.items[0].id,Number(invalid.id));assert.doesNotMatch(JSON.stringify(orders.body),/safe_payload|payload_hash|processing_event_id|value_summary/);
 const errors=await get(`/api/v1/sales-imports/${first.id}/orders/${invalid.id}/errors?pageSize=1`);assert.equal(errors.status,200);assert.equal(errors.body.data.total,1);assert.equal(errors.body.data.items[0].code,"SALES_QUANTITY_INVALID");assert.doesNotMatch(JSON.stringify(errors.body),/value_summary|safe_payload|SQL|stack/);
 const mismatch=await get(`/api/v1/sales-imports/${second.id}/orders/${invalid.id}/errors`),absent=await get(`/api/v1/sales-imports/${Number.MAX_SAFE_INTEGER}/orders/${invalid.id}/errors`);assert.equal(mismatch.status,404);assert.equal(absent.status,404);assert.equal(mismatch.body.error.code,absent.body.error.code);assert.equal(mismatch.body.error.message,absent.body.error.message);
 for(const query of ["sortBy=constructor","pageSize=101","unknown=1","page=9007199254740991&pageSize=100","createdFrom=2&createdTo=1"]){const bad=await get(`/api/v1/sales-imports?${query}`);assert.equal(bad.status,400);assert.equal(bad.body.error.code,"SALES_INPUT_INVALID");}
 assert.equal((await get(`/api/v1/sales-imports/${first.id}`,false)).status,401);
 await f.db.execute("UPDATE sales_import_jobs SET source_file_path='' WHERE id=?",[second.id]);assert.equal((await get(`/api/v1/sales-imports/${second.id}`)).status,404);await f.db.execute("UPDATE sales_import_jobs SET files_purged_at=? WHERE id=?",[f.now,second.id]);assert.equal((await get(`/api/v1/sales-imports/${second.id}`)).status,200);
 await f.db.execute("DELETE FROM role_permissions WHERE role_id=?",[f.roleId]);const revoked=await get(`/api/v1/sales-imports/${first.id}`);assert.equal(revoked.status,403);assert.equal(revoked.body.error.code,"PERMISSION_STALE");
});
integrationTest("TC-039 native Import controls enforce CAS, event replay/races, rollback and fresh HTTP cache authorization",async t=>{
 const f=await workerFixture(t),{randomUUID}=await import("node:crypto"),job=await f.upload([f.row,{...f.row,sourceOrderKey:"Bad",externalOrderId:"Bad",quantity:"bad"}]),worker=await manualWorker(f);await worker.run();await worker.scheduler.stop();const ready=await f.facts(job.id),version=Number(ready.job.version),eventId=randomUUID(),input={eventId,version};
 const result=await f.service.confirm({claims:f.claims,id:job.id,input});assert.equal(result.importJob.status,"QUEUED");const queued=await f.facts(job.id);assert.equal(Number(queued.job.confirmed_by),f.userId);assert.deepEqual(queued.children.map(r=>r.status).sort(),["INVALID","QUEUED"]);assert.deepEqual(queued.children.map(r=>r.processing_event_id),ready.children.map(r=>r.processing_event_id));
 assert.deepEqual(await f.service.confirm({claims:f.claims,id:job.id,input}),result);await assert.rejects(()=>f.service.confirm({claims:f.claims,id:job.id,input:{...input,version:version+1}}),{code:"SALES_EVENT_CONFLICT"});
 const [[audits]]=await f.db.query("SELECT COUNT(*) AS n FROM sales_audit_logs WHERE event_id=? AND action='sales_import.confirmed'",[eventId]);assert.equal(Number(audits.n),1);
 const next=await f.upload([{...f.row,sourceOrderKey:"Race",externalOrderId:randomUUID()}]),again=await manualWorker(f);again.runtime.importer.runProcessingBatch=async()=>({processed:0});await again.run();await again.scheduler.stop();const before=await f.facts(next.id),race=await Promise.allSettled([f.service.confirm({claims:f.claims,id:next.id,input:{eventId:randomUUID(),version:Number(before.job.version)}}),f.service.cancel({claims:f.claims,id:next.id,input:{eventId:randomUUID(),version:Number(before.job.version)}})]);assert.equal(race.filter(r=>r.status==="fulfilled").length,1);assert.ok(["VERSION_CONFLICT","CONCURRENT_OPERATION"].includes(race.find(r=>r.status==="rejected").reason.code));
 const {SalesImportService}=await import("../../src/modules/sales/SalesImportService.js"),failure=new SalesImportService({database:f.database,time:f.time,root:f.root,tempRoot:f.tempRoot,audit:{record(){throw Error("required audit unavailable");}}}),failedEvent=randomUUID();await assert.rejects(()=>failure.cancel({claims:f.claims,id:job.id,input:{eventId:failedEvent,version:result.importJob.version}}),error=>error.cause?.message==="required audit unavailable");assert.equal((await f.facts(job.id)).job.status,"QUEUED");assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_operation_requests WHERE event_id=?",[failedEvent]))[0][0].n,0);
 const {url}=await f.app.start(),token=await f.app.services.require("jwt").issue({roles:f.claims.claimedRoles,permissions:f.claims.claimedPermissions},{subject:String(f.userId),version:await f.app.services.require("tokenRevocation").currentVersion(String(f.userId)),authTime:Math.floor(f.now/1000)});f.beforeParents.push(()=>f.db.execute("DELETE FROM fr_token_versions WHERE subject=?",[String(f.userId)]));
 const cancelEvent=randomUUID(),post=()=>fetch(new URL(`/api/v1/sales-imports/${job.id}/cancel`,url),{method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json","Idempotency-Key":cancelEvent},body:JSON.stringify({eventId:cancelEvent,version:result.importJob.version})});
 const cancelled=await post();assert.equal(cancelled.status,200);assert.equal((await cancelled.json()).data.importJob.status,"CANCELLED");const replay=await post();assert.equal(replay.status,200);await replay.arrayBuffer();await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);const revoked=await post();assert.equal(revoked.status,403);assert.equal((await revoked.json()).error.code,"PERMISSION_STALE");
});
integrationTest("TC-037 native result stream neutralizes source/error cells and denies missing, symlink, traversal and purged artifacts",async t=>{
 const f=await workerFixture(t),{createSalesImportResultStream}=await import("../../src/modules/sales/salesImportResult.js"),{pipeline}=await import("node:stream/promises"),{createWriteStream}=await import("node:fs"),{symlink,unlink,chmod}=await import("node:fs/promises"),path=(await import("node:path")).default,{parse}=await import("csv-parse/sync"),job=await f.upload([{...f.row,sourceOrderKey:"  =1,\"quoted\"",externalOrderId:"@cmd",quantity:"bad"}]),worker=await manualWorker(f);await worker.run();await worker.scheduler.stop();const facts=await f.facts(job.id),relative=`${job.batchNumber}/result.csv`,file=path.join(f.root,relative);
 await f.db.execute("UPDATE sales_intake_errors SET safe_message='  +cmd' WHERE intake_order_id=?",[facts.children[0].id]);await pipeline(createSalesImportResultStream({database:f.database,id:job.id}),createWriteStream(file,{flags:"wx",mode:0o600}));await f.db.execute("UPDATE sales_import_jobs SET status='FAILED',completed_at=?,result_file_path=? WHERE id=?",[f.time.nowMs(),relative,job.id]);
 const consume=async()=>{const result=await f.service.resolveResultDownload({claims:f.claims,id:job.id});let text="";for await(const chunk of result.stream)text+=chunk;return text;};const rows=parse(await consume(),{bom:true});assert.equal(rows[1][0],"'  =1,\"quoted\"");assert.equal(rows[1][2],"'@cmd");assert.equal(rows[1][7],"'  +cmd");
 await f.db.execute("UPDATE sales_import_jobs SET result_file_path='../foreign.csv' WHERE id=?",[job.id]);await assert.rejects(()=>consume(),{code:"SALES_IMPORT_RESULT_EXPIRED"});await f.db.execute("UPDATE sales_import_jobs SET result_file_path=? WHERE id=?",[relative,job.id]);await chmod(file,0o644);await assert.rejects(()=>consume(),{code:"SALES_IMPORT_RESULT_EXPIRED"});await chmod(file,0o600);await unlink(file);await symlink(path.join(f.root,job.batchNumber,"source.csv"),file);await assert.rejects(()=>consume(),{code:"SALES_IMPORT_RESULT_EXPIRED"});await unlink(file);await assert.rejects(()=>consume(),{code:"SALES_IMPORT_RESULT_EXPIRED"});
 await f.db.execute("UPDATE sales_import_jobs SET files_purged_at=? WHERE id=?",[f.time.nowMs(),job.id]);await assert.rejects(()=>consume(),{code:"SALES_IMPORT_RESULT_EXPIRED"});await assert.rejects(()=>f.service.resolveResultDownload({claims:f.claims,id:Number.MAX_SAFE_INTEGER}),{code:"SALES_IMPORT_NOT_FOUND"});
});
integrationTest("TC-037 actual HTTP result downloads safe CSV for view-only actor and reports purge410",async t=>{
 const f=await workerFixture(t),job=await f.upload([{...f.row,sourceOrderKey:"=cmd",externalOrderId:"@cmd",quantity:"bad"}]),worker=await manualWorker(f);await worker.run();await worker.scheduler.stop();
 const {DownloadSalesImportResultHandler}=await import("../../src/handlers/sales-imports/downloadSalesImportResultHandler.js"),{createSalesImportResultStream}=await import("../../src/modules/sales/salesImportResult.js"),{createApplication}=await import("../../src/framework/application/createApplication.js"),{defaultConfigurationSource}=await import("../../src/framework/configuration/applicationConfiguration.js"),{pipeline}=await import("node:stream/promises"),{createWriteStream}=await import("node:fs"),path=(await import("node:path")).default,{parse}=await import("csv-parse/sync"),relative=`${job.batchNumber}/result.csv`;
 await pipeline(createSalesImportResultStream({database:f.database,id:job.id}),createWriteStream(path.join(f.root,relative),{flags:"wx",mode:0o600}));await f.db.execute("UPDATE sales_import_jobs SET status='FAILED',completed_at=?,result_file_path=? WHERE id=?",[f.time.nowMs(),relative,job.id]);await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);
 const handler=new DownloadSalesImportResultHandler(f.app.services);handler.imports.root=f.root;const source=defaultConfigurationSource(),app=await createApplication({configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,"sales.importWorker":{enabled:false}}}},handlers:{downloadSalesImportResult:handler}});t.after(()=>app.shutdown("sales_import_result_http_complete"));const {url}=await app.start(),token=await app.services.require("jwt").issue({roles:f.claims.claimedRoles,permissions:["sales.view"]},{subject:String(f.userId),version:await app.services.require("tokenRevocation").currentVersion(String(f.userId)),authTime:Math.floor(f.now/1000)});f.beforeParents.push(()=>f.db.execute("DELETE FROM fr_token_versions WHERE subject=?",[String(f.userId)]));
 const resultUrl=new URL(`/api/v1/sales-imports/${job.id}/result`,url);
 const get=(authenticated=true)=>fetch(resultUrl,{headers:authenticated?{Authorization:`Bearer ${token}`}:{}});
 const response=await get();
 assert.equal(response.status,200);
 assert.equal(response.headers.get("content-type"),"text/csv; charset=utf-8");
 const fileName=`${job.batchNumber}-result.csv`;
 assert.match(fileName,/^SI-\d{6}-\d{6}-result\.csv$/u);
 assert.equal(response.headers.get("content-disposition"),`attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`);
 assert.equal(response.headers.get("cache-control"),"private, no-store");
 assert.equal(response.headers.get("x-content-type-options"),"nosniff");
 const csv=await response.text(),rows=parse(csv,{bom:true});
 assert.equal(rows[1][0],"'=cmd");
 assert.equal(rows[1][2],"'@cmd");
 assert.doesNotMatch(csv,/safe_payload|value_summary|processing_event_id/);

 // Execute the real HTTP error path with an owned, read-only SQL fault.
 const database=handler.imports.database;
 handler.imports.database={
  withTransaction:(work,options)=>database.withTransaction(tx=>work({
   query:(sql,values)=>sql.includes("FROM sales_import_jobs")
    ?tx.query("SELECT 1 FROM sales_sec008_intentionally_absent")
    :tx.query(sql,values)
  }),options)
 };
 try{
  const failed=await get();
  assert.equal(failed.status,500);
  const body=await failed.json();
  assert.equal(body.error.code,"INTERNAL_SERVER_ERROR");
  assert.equal(body.error.message,"Internal server error");
  assert.doesNotMatch(JSON.stringify(body),/sales_sec008_intentionally_absent|SELECT 1|ER_NO_SUCH_TABLE|stack|source_file_path|safe_payload|node_modules/u);
 }finally{handler.imports.database=database;}

 const expiredAt=f.time.nowMs()-90*86400000;
 await f.db.execute("UPDATE sales_import_jobs SET completed_at=? WHERE id=?",[expiredAt,job.id]);
 const aged=await get();
 assert.equal(aged.status,410);
 assert.equal((await aged.json()).error.code,"SALES_IMPORT_RESULT_EXPIRED");
 await f.db.execute("UPDATE sales_import_jobs SET completed_at=?,files_purged_at=? WHERE id=?",[f.time.nowMs(),f.time.nowMs(),job.id]);
 const expired=await get();
 assert.equal(expired.status,410);
 assert.equal((await expired.json()).error.code,"SALES_IMPORT_RESULT_EXPIRED");

 await f.db.execute("UPDATE sales_import_jobs SET files_purged_at=NULL WHERE id=?",[job.id]);
 const anonymous=await get(false);
 assert.equal(anonymous.status,401);
 await anonymous.arrayBuffer();
 await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.view'",[f.roleId]);
 const revoked=await get();
 assert.equal(revoked.status,403);
 assert.equal((await revoked.json()).error.code,"PERMISSION_STALE");
});
integrationTest("TC-037 native lost control COMMIT acknowledgement replays original domain event once and mandatory precheck audit rolls back",async t=>{
 const f=await workerFixture(t),{randomUUID}=await import("node:crypto"),{SalesImportService}=await import("../../src/modules/sales/SalesImportService.js"),job=await f.upload(),worker=await f.registeredWorker({intervalMs:60*60*1000}),eventId=randomUUID();
 // This case injects an audit failure before driving each scheduler tick itself.
 let failAudit=true;worker.runtime.importer.workerOptions.audit={async record(tx,data){if(failAudit&&data.action==="sales_import.prechecked")throw Error("required precheck audit unavailable");return f.service.audit.record(tx,data);}};await worker.run();assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);const partial=await f.facts(job.id);assert.equal(partial.job.status,"VALIDATING");assert.equal(partial.children[0].status,"RECEIVED");failAudit=false;await worker.run();await worker.scheduler.stop();const ready=await f.facts(job.id);assert.equal(ready.job.status,"READY");assert.equal(ready.children[0].processing_event_id,partial.children[0].processing_event_id);
 let lose=true;const originalTransaction=f.database.withTransaction,service=new SalesImportService({database:f.database,time:f.time,root:f.root,tempRoot:f.tempRoot}),input={eventId,version:Number(ready.job.version)};f.database.withTransaction=async function(work,options){const result=await originalTransaction.call(this,work,options);if(lose&&result?.importJob?.status==="QUEUED"){lose=false;throw Object.assign(Error("lost acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});}return result;};try{await assert.rejects(()=>service.confirm({claims:f.claims,id:job.id,input}),{code:"TRANSACTION_OUTCOME_UNKNOWN"});const replay=await service.confirm({claims:f.claims,id:job.id,input});assert.equal(replay.importJob.status,"QUEUED");assert.equal(Number((await f.facts(job.id)).job.version),Number(ready.job.version)+1);}finally{f.database.withTransaction=originalTransaction;}
 const [audits]=await f.db.query("SELECT action,COUNT(*) AS n FROM sales_audit_logs WHERE target_type='IMPORT_JOB' AND target_id=? GROUP BY action",[job.id]);assert.deepEqual(Object.fromEntries(audits.map(r=>[r.action,Number(r.n)])),{"sales_import.uploaded":1,"sales_import.prechecked":1,"sales_import.confirmed":1});
});

async function intakeFixture(t,rows,channels){
 const f=await workerFixture(t,{batchSize:50,channels}),{stock}=await import("../sales/phase2/fixtures.js"),{randomUUID}=await import("node:crypto"),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js");
 await stock(f,4);await f.db.execute("UPDATE currencies SET status='ACTIVE' WHERE code=?",[f.currency]);const job=await f.upload(rows?.(f)??[{...f.row,quantity:"10"}]),worker=await manualWorker(f);await worker.run();const ready=await f.facts(job.id);assert.equal(ready.job.status,"READY");await f.service.confirm({claims:f.claims,id:job.id,input:{eventId:randomUUID(),version:Number(ready.job.version)}});
 const claim=randomUUID();await f.db.execute("UPDATE sales_import_jobs SET status='PROCESSING',lease_owner=?,lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)+60000 WHERE id=?",[claim,job.id]);
 f.beforeParents.push(async()=>{await worker.scheduler.stop();await f.db.execute("DELETE FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)",[job.id]);await f.db.execute("DELETE FROM sales_external_order_keys WHERE id IN (SELECT external_order_key_id FROM sales_intake_orders WHERE import_job_id=?)",[job.id]);});
 const service=options=>new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesImport:()=>worker.runtime.importPrincipal(),...options});
 async function effect(id,options){let outcome,failure;worker.runtime.importer.runProcessingBatch=async()=>({processed:0});worker.runtime.importer.runPrecheckBatch=async({signal})=>{try{const intake=service(options);outcome=Array.isArray(id)?await Promise.all(id.map(intakeOrderId=>f.database.context.storage.run({signal,auth:null,databaseTransaction:null},()=>intake.process({intakeOrderId,jobClaimToken:claim,signal})))):await intake.process({intakeOrderId:id,jobClaimToken:claim,signal});return {processed:Array.isArray(id)?id.length:1};}catch(error){failure=error;throw error;}};await worker.run();if(failure)throw failure;return outcome;}
 return {...f,job,worker,claim,effect,service};
}
integrationTest("TC-038 actual registered Intake converts CSV with import-only actor atomically, replays and resolves lost COMMIT acknowledgement",async t=>{
 const f=await intakeFixture(t),child=(await f.facts(f.job.id)).children[0],result=await f.effect(Number(child.id));assert.equal(result.status,"SUCCEEDED",(await f.facts(f.job.id)).children[0].result_code);assert.ok(result.warnings.includes("PARTIAL_BACKORDER"));
 const [[order]]=await f.db.query("SELECT status,source_type,source_intake_order_id,external_order_key_id,confirmation_event_id,confirmed_by,version FROM sales_orders WHERE id=?",[result.salesOrderId]),[[line]]=await f.db.query("SELECT reserved_outstanding_base_quantity,backordered_base_quantity FROM sales_order_lines WHERE sales_order_id=?",[result.salesOrderId]);assert.equal(order.status,"CONFIRMED");assert.equal(order.source_type,"CSV");assert.equal(Number(order.source_intake_order_id),Number(child.id));assert.equal(order.confirmation_event_id,child.processing_event_id);assert.equal(Number(order.confirmed_by),f.userId);assert.equal(Number(order.version),2);assert.deepEqual([Number(line.reserved_outstanding_base_quantity),Number(line.backordered_base_quantity)],[4,6]);
 const [[key]]=await f.db.query("SELECT status,sales_order_id FROM sales_external_order_keys WHERE id=?",[order.external_order_key_id]),[[operation]]=await f.db.query("SELECT status,result_type FROM sales_operation_requests WHERE event_id=?",[child.processing_event_id]);assert.equal(key.status,"SUCCEEDED");assert.equal(Number(key.sales_order_id),result.salesOrderId);assert.deepEqual(operation,{status:"SUCCEEDED",result_type:"INTAKE_RESULT"});assert.equal((await f.facts(f.job.id)).children[0].status,"SUCCEEDED");assert.deepEqual(await f.effect(Number(child.id)),result);
 const [[counts]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE warehouse_id=?) AS reservations",[child.id,f.warehouseId]);assert.deepEqual(counts,{orders:1,reservations:1});
});
integrationTest("TC-038 lost Intake COMMIT acknowledgement reads original event and cannot create another order",async t=>{
 const other=await intakeFixture(t),next=(await other.facts(other.job.id)).children[0],originalTransaction=other.database.withTransaction;let lose=true;other.database.withTransaction=async function(work,options){const value=await originalTransaction.call(this,work,options);if(lose&&value?.status==="SUCCEEDED"){lose=false;throw Object.assign(Error("synthetic lost acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});}return value;};try{await assert.rejects(()=>other.effect(Number(next.id)),{code:"TRANSACTION_OUTCOME_UNKNOWN"});}finally{other.database.withTransaction=originalTransaction;}const replay=await other.effect(Number(next.id));assert.equal(replay.status,"SUCCEEDED");assert.equal((await other.db.query("SELECT COUNT(*) AS n FROM sales_orders WHERE source_intake_order_id=?",[next.id]))[0][0].n,1);
});
integrationTest("TC-038 business failure leaves no partial Sales/Inventory/key/op and technical failure retries the original event",async t=>{
 const f=await intakeFixture(t),child=(await f.facts(f.job.id)).children[0];await f.db.execute("UPDATE customers SET status='blocked' WHERE id=?",[f.customerId]);const result=await f.effect(Number(child.id));assert.equal(result.status,"FAILED");assert.equal((await f.facts(f.job.id)).children[0].status,"FAILED");
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE warehouse_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys,(SELECT COUNT(*) FROM sales_operation_requests WHERE event_id=?) AS operations",[child.id,f.warehouseId,child.external_order_id_hash,child.processing_event_id]);assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0,operations:0});assert.equal((await f.facts(f.job.id)).errors.length,1);
});
integrationTest("TC-038 required audit failure rolls back Intake and same-event technical retry succeeds",async t=>{
 const other=await intakeFixture(t),next=(await other.facts(other.job.id)).children[0],{SalesOrderService}=await import("../../src/modules/sales/SalesOrderService.js"),orders=new SalesOrderService({database:other.database,time:other.time,logger:other.logger,audit:{record(){throw Error("synthetic required audit unavailable");}}});await assert.rejects(()=>other.effect(Number(next.id),{orderService:orders}),error=>error.cause?.message==="synthetic required audit unavailable");assert.equal((await other.facts(other.job.id)).children[0].status,"QUEUED");assert.equal((await other.db.query("SELECT COUNT(*) AS n FROM sales_orders WHERE source_intake_order_id=?",[next.id]))[0][0].n,0);const successful=await other.effect(Number(next.id));assert.equal(successful.status,"SUCCEEDED");assert.equal((await other.facts(other.job.id)).children[0].processing_event_id,next.processing_event_id);
});
integrationTest("TC-038 real concurrent duplicate storm creates one SO and preserves source/channel separation and conflict warnings",async t=>{
 const f=await intakeFixture(t,f=>Array.from({length:40},(_,index)=>({...f.row,sourceOrderKey:`Source-${index}`,channelCode:index===39?"SYNTHETIC_ALT":"SYNTHETIC",quantity:index===38?"11":"10"})),["SYNTHETIC","SYNTHETIC_ALT"]),children=(await f.facts(f.job.id)).children,results=await f.effect(children.map(row=>Number(row.id)));assert.equal(results.filter(row=>row.status==="SUCCEEDED").length,2);assert.equal(results.filter(row=>row.status==="DUPLICATE").length,38);const main=children.map((child,index)=>({...child,result:results[index]})).filter(child=>child.channel_code==="SYNTHETIC"),owner=main.find(child=>child.result.status==="SUCCEEDED");assert.ok(main.every(child=>child.result.salesOrderId===owner.result.salesOrderId));assert.notEqual(results[children.findIndex(child=>child.channel_code==="SYNTHETIC_ALT")].salesOrderId,owner.result.salesOrderId);for(const child of main.filter(child=>child.result.status==="DUPLICATE"))assert.deepEqual(child.result.warnings,child.payload_hash===owner.payload_hash?[]:["EXTERNAL_ORDER_PAYLOAD_CONFLICT"]);assert.deepEqual(await f.effect(children.map(row=>Number(row.id))),results);
 const [[counts]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)) AS orders,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys",[f.job.id,children[0].external_order_id_hash]);assert.deepEqual(counts,{orders:2,source_keys:2});assert.equal(f.worker.scheduler.stats.get("sales.importWorker").timeouts,0);
});
integrationTest("TC-038 queued and cached Intake require fresh original import authority; source hash collision alerts and leaves no effects",async t=>{
 const f=await intakeFixture(t,f=>[f.row,{...f.row,sourceOrderKey:"Next",externalOrderId:"Next-"+f.row.externalOrderId}]),children=(await f.facts(f.job.id)).children,first=await f.effect(Number(children[0].id));assert.equal(first.status,"SUCCEEDED");await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);for(const child of children)await assert.rejects(()=>f.effect(Number(child.id)),{code:"FORBIDDEN"});assert.equal((await f.facts(f.job.id)).children[1].status,"QUEUED");await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE name='sales.import'",[f.roleId]);
 const hash=children[1].external_order_id_hash;await f.db.execute("UPDATE sales_intake_orders SET external_order_id_hash=? WHERE id=?",[Buffer.alloc(32),children[1].id]);const alerts=[];await assert.rejects(()=>f.effect(Number(children[1].id),{logger:{error:async(...args)=>alerts.push(args)}}),{code:"SALES_SOURCE_HASH_COLLISION"});assert.equal(alerts.length,1);assert.deepEqual(alerts[0][2],{intakeOrderId:Number(children[1].id),severity:"critical"});assert.equal((await f.facts(f.job.id)).children[1].status,"QUEUED");assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_orders WHERE source_intake_order_id=?",[children[1].id]))[0][0].n,0);await f.db.execute("UPDATE sales_intake_orders SET external_order_id_hash=? WHERE id=?",[hash,children[1].id]);const keyId=await f.insert("sales_external_order_keys",{channel_code:children[1].channel_code,external_order_id:"Synthetic collision",external_order_id_hash:hash,source_type:"CSV",payload_hash:children[1].payload_hash,status:"SUCCEEDED",sales_order_number:"SO-202610-000001",is_order_archived:1,claimed_at:f.time.nowMs(),updated_at:f.time.nowMs()});alerts.length=0;await assert.rejects(()=>f.effect(Number(children[1].id),{logger:{error:async(...args)=>alerts.push(args)}}),{code:"SALES_SOURCE_HASH_COLLISION"});assert.equal(alerts.length,1);assert.equal((await f.facts(f.job.id)).children[1].status,"QUEUED");await f.db.execute("DELETE FROM sales_external_order_keys WHERE id=?",[keyId]);assert.equal((await f.effect(Number(children[1].id))).status,"SUCCEEDED");
});
integrationTest("TC-038 changed live running signal after Draft aborts all effects and a fresh run retains the original event",async t=>{
 const f=await intakeFixture(t),child=(await f.facts(f.job.id)).children[0],{SalesOrderService}=await import("../../src/modules/sales/SalesOrderService.js"),orders=new SalesOrderService({database:f.database,time:f.time,logger:f.logger}),create=orders.createIntakeDraftInTransaction.bind(orders);orders.createIntakeDraftInTransaction=async(...args)=>{const result=await create(...args);f.worker.scheduler.running.get("sales.importWorker").controller.abort(Error("synthetic stopped run"));return result;};await assert.rejects(()=>f.effect(Number(child.id),{orderService:orders}));
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE warehouse_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys",[child.id,f.warehouseId,child.external_order_id_hash]);assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0});assert.equal((await f.facts(f.job.id)).children[0].status,"QUEUED");assert.equal((await f.effect(Number(child.id))).status,"SUCCEEDED");assert.equal((await f.facts(f.job.id)).children[0].processing_event_id,child.processing_event_id);
});
integrationTest("TC-038 Inventory contract mismatch after real reservations rolls back the full Intake aggregate",async t=>{
 const f=await intakeFixture(t),child=(await f.facts(f.job.id)).children[0],{InventoryReservationService}=await import("../../src/modules/inventory/InventoryReservationService.js"),{SalesOrderConfirmationService}=await import("../../src/modules/sales/SalesOrderConfirmationService.js"),authorizeSalesIntake=()=>f.worker.runtime.importPrincipal(),inventory=new InventoryReservationService({database:f.database,time:f.time,logger:f.logger,authorizeSalesIntake}),confirmationService=new SalesOrderConfirmationService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesIntake,inventory:{async reserveAvailableForSalesIntakeInTransaction(...args){return {...await inventory.reserveAvailableForSalesIntakeInTransaction(...args),lineCount:99};}}});await assert.rejects(()=>f.effect(Number(child.id),{confirmationService}),{code:"INVENTORY_CONTRACT_MISMATCH"});assert.equal((await f.facts(f.job.id)).children[0].status,"QUEUED");const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE warehouse_id=?) AS reservations,(SELECT COUNT(*) FROM inventory_operation_requests WHERE source_event_id=?) AS operations",[child.id,f.warehouseId,child.processing_event_id]);assert.deepEqual(effects,{orders:0,reservations:0,operations:0});assert.equal((await f.effect(Number(child.id))).status,"SUCCEEDED");
});
integrationTest("TC-038 original Job claim expiring after real confirmation rolls back every effect before commit",async t=>{
 const f=await intakeFixture(t),child=(await f.facts(f.job.id)).children[0],{SalesOrderConfirmationService}=await import("../../src/modules/sales/SalesOrderConfirmationService.js"),confirmationService=new SalesOrderConfirmationService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesIntake:()=>f.worker.runtime.importPrincipal()}),confirm=confirmationService.confirmIntakeDraftInTransaction.bind(confirmationService);confirmationService.confirmIntakeDraftInTransaction=async(tx,request)=>{const result=await confirm(tx,request);await tx.execute("UPDATE sales_import_jobs SET lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[f.job.id]);return result;};await assert.rejects(()=>f.effect(Number(child.id),{confirmationService}),{code:"CONCURRENT_OPERATION"});const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE warehouse_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash=?) AS source_keys",[child.id,f.warehouseId,child.external_order_id_hash]);assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0});assert.equal((await f.facts(f.job.id)).children[0].status,"QUEUED");assert.equal((await f.effect(Number(child.id))).status,"SUCCEEDED");
});
integrationTest("TC-038 server-verified synthetic Channel converts atomically and duplicate identity survives terminal replay",async t=>{
 const f=await intakeFixture(t,f=>[f.row,{...f.row,sourceOrderKey:"Channel duplicate"}]),children=(await f.facts(f.job.id)).children,ids=children.map(child=>Number(child.id)),identity={code:"SYNTHETIC",serviceId:"synthetic-adapter"};
 f.beforeParents.push(async()=>{await f.worker.scheduler.stop();for(const id of ids){await f.db.execute("DELETE FROM sales_orders WHERE source_intake_order_id=?",[id]);await f.db.execute("DELETE FROM sales_external_order_keys WHERE id=(SELECT external_order_key_id FROM sales_intake_orders WHERE id=?)",[id]);await f.db.execute("DELETE FROM sales_intake_orders WHERE id=?",[id]);}});
 for(const child of children){const payload=typeof child.safe_payload==="string"?JSON.parse(child.safe_payload):child.safe_payload;await f.db.execute("UPDATE sales_intake_orders SET source_type='CHANNEL',import_job_id=NULL,transport_idempotency_key_hash=source_order_key_hash,safe_payload=? WHERE id=?",[JSON.stringify({...payload,channelIdentity:identity}),child.id]);}
 const options={channelVerifier:async value=>value?.code===identity.code&&value.serviceId===identity.serviceId?{...identity,active:true}:null},first=await f.effect(ids[0],options),duplicate=await f.effect(ids[1],options);assert.equal(first.status,"SUCCEEDED");assert.equal(duplicate.status,"DUPLICATE");assert.equal(duplicate.salesOrderId,first.salesOrderId);assert.deepEqual(await f.effect(ids[1],options),duplicate);await assert.rejects(()=>f.effect(ids[1],{channelVerifier:async()=>null}),{code:"SALES_DEPENDENCY_UNAVAILABLE"});const [[order]]=await f.db.query("SELECT source_type,created_by,confirmed_by FROM sales_orders WHERE id=?",[first.salesOrderId]);assert.deepEqual(order,{source_type:"CHANNEL",created_by:null,confirmed_by:null});
});

async function processingFixture(t,{batchSize=2,rows,stockQuantity=4,uploadTrace,confirmTrace}={}){
 const f=await workerFixture(t,{batchSize}),{stock}=await import("../sales/phase2/fixtures.js"),{randomUUID}=await import("node:crypto");await stock(f,stockQuantity);await f.db.execute("UPDATE currencies SET status='ACTIVE' WHERE code=?",[f.currency]);const job=await f.upload(rows?await rows(f):[f.row,{...f.row,sourceOrderKey:"Peer",externalOrderId:"Peer-"+f.row.externalOrderId}],undefined,f.claims,uploadTrace),worker=await manualWorker(f);
 for(let attempt=0;attempt<10&&(await f.facts(job.id)).job.status!=="READY";attempt++)await worker.run();const ready=await f.facts(job.id);assert.equal(ready.job.status,"READY");await worker.scheduler.stop();const confirmInput={eventId:randomUUID(),version:Number(ready.job.version)};await f.service.confirm({claims:f.claims,id:job.id,input:confirmInput,trace:confirmTrace});
 f.beforeParents.push(async()=>{await f.db.execute("DELETE FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)",[job.id]);await f.db.execute("DELETE FROM sales_external_order_keys WHERE id IN (SELECT external_order_key_id FROM sales_intake_orders WHERE import_job_id=?)",[job.id]);});return {...f,job,ready,confirmInput};
}
function orderedCsvRows(f) {
 return [
  {...f.row,sourceOrderKey:"first",quantity:"2"},
  {...f.row,sourceOrderKey:"second",externalOrderId:"B-"+f.row.externalOrderId,quantity:"8"},
  {...f.row,sourceOrderKey:"first",quantity:"2"},
  {...f.row,sourceOrderKey:"third",externalOrderId:"C-"+f.row.externalOrderId,quantity:"5"}
 ];
}
async function allocations(f,jobId=f.job.id) {
 const [lines]=await f.db.query(`SELECT i.source_order_key,i.first_row_no,o.status,
  l.reserved_outstanding_base_quantity,l.backordered_base_quantity
  FROM sales_intake_orders i JOIN sales_orders o ON o.source_intake_order_id=i.id
  JOIN sales_order_lines l ON l.sales_order_id=o.id WHERE i.import_job_id=? ORDER BY i.first_row_no,i.id`,[jobId]);
 return lines.map(line=>[line.source_order_key,Number(line.first_row_no),line.status,
  Number(line.reserved_outstanding_base_quantity),Number(line.backordered_base_quantity)]);
}
const expectedOrdered=[
 ["first",2,"CONFIRMED",4,0],["second",3,"CONFIRMED",6,2],["third",5,"CONFIRMED",0,5]
];
integrationTest("TC-038 CSV allocates scarce stock by first source row within one worker batch",async t=>{
 const f=await processingFixture(t,{batchSize:3,stockQuantity:10,rows:orderedCsvRows}),worker=await manualWorker(f);
 assert.deepEqual(f.ready.children.map(child=>Number(child.first_row_no)),[2,3,5]);
 await worker.run();await worker.scheduler.stop();
 assert.deepEqual(await allocations(f),expectedOrdered);
});
integrationTest("TC-038 CSV preserves file order across separate worker batch claims",async t=>{
 const f=await processingFixture(t,{batchSize:1,stockQuantity:10,rows:orderedCsvRows});
 for(let index=0;index<expectedOrdered.length;index++){
  const worker=await manualWorker(f);
  await worker.run();await worker.scheduler.stop();
  assert.deepEqual(await allocations(f),expectedOrdered.slice(0,index+1));
 }
 assert.equal((await f.facts(f.job.id)).job.status,"COMPLETED");
});
integrationTest("TC-038 CSV with zero inventory confirms with the full quantity on backorder",async t=>{
 const f=await processingFixture(t,{stockQuantity:0,rows:f=>[{...f.row,quantity:"3"}]}),worker=await manualWorker(f);
 await worker.run();await worker.scheduler.stop();
 assert.deepEqual(await allocations(f),[["A",2,"CONFIRMED",0,3]]);
 const [[facts]]=await f.db.query("SELECT COUNT(*) AS n FROM inventory_reservations WHERE sku_id=?",[f.skuId]);
 assert.equal(facts.n,0);
});
integrationTest("TC-038 CSV business failure after confirmation allows a corrected resubmission with the same External ID",async t=>{
 const f=await processingFixture(t,{rows:f=>[{...f.row,quantity:"2"}]}),worker=await manualWorker(f);
 const {randomUUID}=await import("node:crypto");
 await f.db.execute("UPDATE customers SET status='inactive' WHERE id=?",[f.customerId]);
 await worker.run();
 const failed=await f.facts(f.job.id);
 assert.equal(failed.children[0].status,"FAILED");
 assert.equal(failed.children[0].result_code,"CUSTOMER_NOT_SALEABLE");
 assert.deepEqual(await allocations(f),[]);
 assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM inventory_reservations WHERE sku_id=?",[f.skuId]))[0][0].n,0);
 await f.db.execute("UPDATE customers SET status='active' WHERE id=?",[f.customerId]);
 const retried=await f.upload([{...f.row,quantity:"2"}]);
 f.beforeParents.push(async()=>{
  await f.db.execute("DELETE FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)",[retried.id]);
  await f.db.execute("DELETE FROM sales_external_order_keys WHERE id IN (SELECT external_order_key_id FROM sales_intake_orders WHERE import_job_id=?)",[retried.id]);
 });
 await worker.run();
 const ready=await f.facts(retried.id);
 assert.equal(ready.job.status,"READY");
 await f.service.confirm({claims:f.claims,id:retried.id,input:{eventId:randomUUID(),version:Number(ready.job.version)}});
 await worker.run();await worker.scheduler.stop();
 assert.deepEqual(await allocations(f,retried.id),[["A",2,"CONFIRMED",2,0]]);
 assert.equal((await f.facts(retried.id)).children[0].external_order_id,f.row.externalOrderId);
});
integrationTest("TC-038 CSV deferral logs only safe identifiers and escalates on the fifth attempt",async t=>{
 const f=await processingFixture(t,{rows:f=>[f.row]}),worker=await manualWorker(f),child=f.ready.children[0],logs=[];
 worker.runtime.importer.workerOptions.logger={
  async warn(event,_message,details){logs.push(["warn",event,details]);},
  async error(event,_message,details){logs.push(["error",event,details]);}
 };
 worker.runtime.importer.workerOptions.intakeService={async process(){throw Object.assign(Error(f.row.externalOrderId),{code:"untrusted-code"});}};
 await worker.run();
 await f.db.execute("UPDATE sales_intake_orders SET attempt_count=4,next_attempt_at=0 WHERE id=?",[child.id]);
 await worker.run();await worker.scheduler.stop();
 const details={batchId:f.job.id,intakeOrderId:Number(child.id),errorCode:"SALES_DEPENDENCY_UNAVAILABLE"};
 assert.deepEqual(logs,[["warn","sales.import_order_deferred",{...details,attempt:1}],["error","sales.import_order_deferred",{...details,attempt:5}]]);
 assert.equal((await f.facts(f.job.id)).children[0].status,"PROCESSING");
});
integrationTest("TC-038 registered processing worker bounds batches, isolates failed peers and publishes truthful private terminal CSV once",async t=>{
 let blockedId;const f=await processingFixture(t,{rows:async f=>{blockedId=await f.insert("customers",{customer_code:"blocked-"+f.row.externalOrderId,customer_code_key:"blocked-"+f.row.externalOrderId,legal_name:"Synthetic blocked customer",legal_name_key:"blocked-"+f.row.externalOrderId,default_currency_code:f.currency,status:"active",version:1,created_at:f.now,updated_at:f.now});return [{...f.row,quantity:"3"},{...f.row,sourceOrderKey:"Blocked",externalOrderId:"Blocked-"+f.row.externalOrderId,customerId:String(blockedId)},{...f.row,sourceOrderKey:"Peer",externalOrderId:"Peer-"+f.row.externalOrderId,quantity:"3"},{...f.row,sourceOrderKey:"Invalid",externalOrderId:"Invalid-"+f.row.externalOrderId,quantity:"bad"}];}});await f.db.execute("UPDATE customers SET status='blocked' WHERE id=?",[blockedId]);const worker=await manualWorker(f);await worker.run();const partial=await f.facts(f.job.id);assert.equal(partial.job.status,"PROCESSING");assert.equal(partial.children.filter(row=>["SUCCEEDED","FAILED"].includes(row.status)).length,2);assert.equal(partial.job.lease_owner,null);assert.equal(partial.job.result_file_path,"");await worker.run();await worker.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"PARTIAL_SUCCESS");assert.deepEqual([Number(final.job.success_count),Number(final.job.failed_count),Number(final.job.invalid_count),Number(final.job.duplicate_count),Number(final.job.source_order_count)],[2,1,1,0,4]);assert.equal(final.job.lease_owner,null);assert.deepEqual(final.children.map(row=>[row.id,row.processing_event_id]),f.ready.children.map(row=>[row.id,row.processing_event_id]));
 const {parse}=await import("csv-parse/sync"),download=await f.service.resolveResultDownload({claims:f.claims,id:f.job.id});let csv="";for await(const chunk of download.stream)csv+=chunk;const rows=parse(csv,{bom:true});assert.equal(rows.length,5);assert.deepEqual(rows.slice(1).map(row=>row[3]).sort(),["FAILED","INVALID","SUCCEEDED","SUCCEEDED"]);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);

 const [audits]=await f.db.query(
  "SELECT action,actor_user_id,details FROM sales_audit_logs WHERE target_type='IMPORT_JOB' AND target_id=? AND action IN ('sales_import.completed','sales_import.prechecked') ORDER BY action",
  [f.job.id]
 );
 assert.deepEqual(audits.map(row=>[row.action,Number(row.actor_user_id),row.details.systemActor]),[
  ["sales_import.completed",f.userId,"sales.importWorker"],
  ["sales_import.prechecked",f.userId,"sales.importWorker"]
 ]);
 const [created]=await f.db.query(
  `SELECT a.actor_user_id,a.event_id,i.processing_event_id FROM sales_audit_logs a
   JOIN sales_orders o ON a.target_id=o.id JOIN sales_intake_orders i ON i.id=o.source_intake_order_id
   WHERE a.target_type='ORDER' AND a.action='sales_order.created' AND i.import_job_id=?`,
  [f.job.id]
 );
 assert.equal(created.length,2);
 for(const row of created){
  assert.equal(Number(row.actor_user_id),f.userId);
  assert.equal(row.event_id,row.processing_event_id);
 }
});
integrationTest("TC-038 processing publication refuses0755 root and batch without marking a completed Job",async t=>{
 for(const level of ["root","batch"])await t.test(level,async t=>{
  const f=await processingFixture(t),{chmod,lstat,readdir}=await import("node:fs/promises"),path=(await import("node:path")).default,directory=level==="root"?f.root:path.join(f.root,f.job.batchNumber);f.beforeParents.push(()=>chmod(directory,0o700));await chmod(directory,0o755);const worker=await manualWorker(f);await worker.run();await worker.scheduler.stop();const failed=await f.facts(f.job.id);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);assert.equal(failed.job.status,"PROCESSING");assert.equal(failed.job.result_file_path,"");assert.ok(failed.children.every(row=>row.status==="SUCCEEDED"));assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_audit_logs WHERE target_type='IMPORT_JOB' AND target_id=? AND action='sales_import.completed'",[f.job.id]))[0][0].n,0);
  await chmod(directory,0o700);const next=await manualWorker(f);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.equal((await lstat(path.join(f.root,final.job.result_file_path))).mode&0o777,0o600);assert.deepEqual(final.children.map(row=>[row.id,row.processing_event_id,row.sales_order_id]),failed.children.map(row=>[row.id,row.processing_event_id,row.sales_order_id]));assert.ok(!(await readdir(path.join(f.root,f.job.batchNumber))).some(name=>name.endsWith(".tmp")));const download=await f.service.resolveResultDownload({claims:f.claims,id:f.job.id});let bytes=0;for await(const chunk of download.stream)bytes+=Buffer.byteLength(chunk);assert.ok(bytes>0);
 });
});
integrationTest("TC-038 technical processing deferral preserves original event and lets its peer succeed before retry",async t=>{
 const f=await processingFixture(t),worker=await manualWorker(f),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js"),first=f.ready.children[0],service=new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesImport:()=>worker.runtime.importPrincipal()});worker.runtime.importer.workerOptions.intakeService={async process(request){if(request.intakeOrderId===Number(first.id))throw Object.assign(Error("synthetic dependency unavailable"),{code:"SALES_DEPENDENCY_UNAVAILABLE"});return service.process(request);}};
 await worker.run();await worker.scheduler.stop();const deferred=await f.facts(f.job.id);assert.equal(deferred.job.status,"PROCESSING");assert.equal(deferred.job.lease_owner,null);assert.deepEqual(deferred.children.map(row=>row.status),["PROCESSING","SUCCEEDED"]);assert.ok(Number(deferred.children[0].next_attempt_at)>Number(deferred.children[0].last_attempt_at));assert.equal(deferred.children[0].sales_order_id,null);assert.equal(deferred.errors.length,0);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);
 await f.db.execute("UPDATE sales_intake_orders SET next_attempt_at=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[first.id]);const next=await manualWorker(f);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.ok(final.children.every(row=>row.status==="SUCCEEDED"));assert.deepEqual(final.children.map(row=>[row.id,row.processing_event_id]),f.ready.children.map(row=>[row.id,row.processing_event_id]));assert.equal(Number(final.children[0].attempt_count),2);assert.equal(Number(final.children[1].attempt_count),1);
});
integrationTest("TC-038 actual processing worker resolves lost Intake COMMIT acknowledgement from original facts",async t=>{
 const f=await processingFixture(t),worker=await manualWorker(f),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js");let lost=0;const originalTransaction=f.database.withTransaction;f.database.withTransaction=async function(work,options){const result=await originalTransaction.call(this,work,options);if(result?.status==="SUCCEEDED"&&lost++===0)throw Object.assign(Error("synthetic lost acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});return result;};worker.runtime.importer.workerOptions.intakeService=new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesImport:()=>worker.runtime.importPrincipal()});try{await worker.run();}finally{f.database.withTransaction=originalTransaction;}await worker.scheduler.stop();const final=await f.facts(f.job.id);assert.ok(lost>0);assert.equal(final.job.status,"COMPLETED");assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);assert.deepEqual(final.children.map(row=>row.processing_event_id),f.ready.children.map(row=>row.processing_event_id));const [[counts]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)) AS orders,(SELECT COUNT(*) FROM sales_operation_requests WHERE command_type='PROCESS_INTAKE' AND event_id IN (SELECT processing_event_id FROM sales_intake_orders WHERE import_job_id=?)) AS operations",[f.job.id,f.job.id]);assert.deepEqual(counts,{orders:2,operations:2});
});
integrationTest("TC-038 completed audit failure after atomic result rename remains recoverable without repeating source effects",async t=>{
 const f=await processingFixture(t),worker=await manualWorker(f),{readFile,readdir}=await import("node:fs/promises"),path=(await import("node:path")).default;worker.runtime.importer.workerOptions.audit={record(tx,data){if(data.action==="sales_import.completed")throw Error("synthetic required completion audit unavailable");return f.service.audit.record(tx,data);}};await worker.run();await worker.scheduler.stop();const pending=await f.facts(f.job.id),file=path.join(f.root,f.job.batchNumber,"result.csv"),bytes=await readFile(file);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);assert.equal(pending.job.status,"PROCESSING");assert.equal(pending.job.result_file_path,"");assert.equal(pending.job.lease_owner,null);assert.ok(pending.children.every(row=>row.status==="SUCCEEDED"));await assert.rejects(()=>f.service.resolveResultDownload({claims:f.claims,id:f.job.id}),{code:"SALES_STATE_CONFLICT"});
 const next=await manualWorker(f);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.deepEqual(final.children.map(row=>[row.id,row.processing_event_id,row.sales_order_id,row.updated_at]),pending.children.map(row=>[row.id,row.processing_event_id,row.sales_order_id,row.updated_at]));assert.deepEqual(await readFile(file),bytes);assert.ok(!(await readdir(path.dirname(file))).some(name=>name.endsWith(".tmp")));assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_audit_logs WHERE target_type='IMPORT_JOB' AND target_id=? AND action='sales_import.completed'",[f.job.id]))[0][0].n,1);
});
// Private crash-test diagnostics: retain no free-form stderr, payload, credentials or absolute paths in failures.
function ownedCrashDiagnostics(child) {
 const limit=8192,files=new Set(["src/framework/application/createApplication.js","src/framework/configuration/applicationConfiguration.js","src/services/mysqldatabase/MySqlDatabaseService.js","src/services/scheduler/SchedulerService.js","src/services/salesJobs/SalesJobRuntimeService.js","src/services/salesJobs/jobs/SalesImportJob.js","src/modules/sales/SalesIntakeService.js","src/modules/sales/SalesImportService.js","src/modules/sales/SalesOperationService.js","src/modules/fulfillment/shipmentEventAdmission.js","test-support/salesProcessingCrashChild.js"]);
 const types=new Set(["Error","TypeError","ReferenceError","SyntaxError","RangeError","ApplicationError","AggregateError"]),codes=new Set(["SALES_DEPENDENCY_UNAVAILABLE","FULFILLMENT_DEPENDENCY_UNAVAILABLE","DATABASE_TRANSACTION_INDETERMINATE","DATABASE_TRANSACTION_TIMEOUT","ER_LOCK_DEADLOCK","ER_LOCK_WAIT_TIMEOUT","ECONNREFUSED","ECONNRESET","ENOENT","EACCES","ERR_MODULE_NOT_FOUND"]);
 const messages=new Set(["Event admission requires a new transaction","Owned integration IPC required","Unknown crash window","Crash window was not reached"]);
 let stderr=Buffer.alloc(0),lastIpc="none";
 child.stderr.on("data",chunk=>{stderr=Buffer.from(Buffer.concat([stderr,chunk.subarray(-limit)]).subarray(-limit));});
 return {
  message(value){if(value?.event==="source-committed"||value?.event==="result-writing")lastIpc=value.event;},
  snapshot(code=child.exitCode,signal=child.signalCode,spawnCode){
   const safe=[];
   for(const line of stderr.toString("utf8").split(/\r?\n/u)){
    const type=line.match(/^(?:node:internal[^:]*:\d+\s*)?([A-Za-z]+)(?: \[([A-Z_]+)\])?:/u);
    if(type&&types.has(type[1]))safe.push(type[1]+(codes.has(type[2])?` [${type[2]}]`:""));
    for(const token of line.matchAll(/\b[A-Z][A-Z_]+\b/gu))if(codes.has(token[0]))safe.push(token[0]);
    const message=line.match(/^(?:[A-Za-z]+(?: \[[A-Z_]+\])?: )(.+)$/u);if(message&&messages.has(message[1]))safe.push(message[1]);
    const frame=line.match(/^\s+at (?:[^()\n]* \()?file:\/\/[^\s()]*\/server\/([^\s():]+):(\d{1,7}):(\d{1,7})\)?$/u);
    if(frame&&files.has(frame[1]))safe.push(`at server/${frame[1]}:${frame[2]}:${frame[3]}`);
   }
   return JSON.stringify({exitCode:code,signal,lastIpc,spawnCode:codes.has(spawnCode)?spawnCode:null,stderrTail:safe.length?Buffer.from(safe.join("\n")).subarray(-limit).toString("utf8"):"[stderr empty or omitted by allowlist]"});
  }
 };
}
integrationTest("TC-038 actual SIGKILL and explicit owned lease expiry recover original sources and partial result temporary",async t=>{
 for(const mode of ["after-commit","result-write"])await t.test(mode,async t=>{
  const f=await processingFixture(t,{batchSize:3,rows:f=>[f.row,{...f.row,sourceOrderKey:"Second",externalOrderId:"Second-"+f.row.externalOrderId},{...f.row,sourceOrderKey:"Third",externalOrderId:"Third-"+f.row.externalOrderId}]}),{fork}=await import("node:child_process"),{once}=await import("node:events"),{readdir,lstat}=await import("node:fs/promises"),path=(await import("node:path")).default,child=fork(new URL("../../test-support/salesProcessingCrashChild.js",import.meta.url),[mode,f.root,f.tempRoot],{execArgv:[],silent:true});child.stdout.resume();const diagnostic=ownedCrashDiagnostics(child);f.beforeParents.push(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,"exit");child.kill("SIGKILL");await exited;}});
  await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>finish(Error("Owned crash child did not reach the requested window: "+diagnostic.snapshot())),15000),finish=(error)=>{clearTimeout(timeout);child.off("message",message);child.off("exit",exit);child.off("error",spawnError);error?reject(error):resolve();},message=value=>{diagnostic.message(value);if(value?.event===(mode==="after-commit"?"source-committed":"result-writing"))finish();},exit=(code,signal)=>finish(Error("Owned crash child exited before its window: "+diagnostic.snapshot(code,signal))),spawnError=error=>finish(Error("Owned crash child spawn error: "+diagnostic.snapshot(child.exitCode,child.signalCode,error.code)));child.on("message",message);child.once("exit",exit);child.once("error",spawnError);});
  const exited=once(child,"exit");assert.equal(child.kill("SIGKILL"),true);const [code,killed]=await exited;assert.equal(code,null);assert.equal(killed,"SIGKILL");const stopped=await f.facts(f.job.id),directory=path.join(f.root,f.job.batchNumber);assert.equal(stopped.job.status,"PROCESSING");assert.match(stopped.job.lease_owner,/^[a-f0-9-]{36}$/u);assert.equal(stopped.children.filter(row=>row.status==="SUCCEEDED").length,mode==="after-commit"?1:3);if(mode==="result-write"){const temporary=(await readdir(directory)).filter(name=>/^result-[a-f0-9-]{36}\.tmp$/u.test(name));assert.equal(temporary.length,1);assert.equal((await lstat(path.join(directory,temporary[0]))).mode&0o777,0o600);}
  // Advance only this synthetic Job and fixed runtime lease, rather than changing the real60s lease policy.
  await f.db.execute("UPDATE fr_job_leases SET expires_at=UNIX_TIMESTAMP()-1 WHERE job_name='sales.importWorker'");await f.db.execute("UPDATE sales_import_jobs SET lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[f.job.id]);const next=await manualWorker(f);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.equal(final.job.lease_owner,null);assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);assert.deepEqual(final.children.map(row=>[row.id,row.processing_event_id]),f.ready.children.map(row=>[row.id,row.processing_event_id]));for(const original of stopped.children.filter(row=>row.status==="SUCCEEDED")){const recovered=final.children.find(row=>row.id===original.id);assert.equal(recovered.sales_order_id,original.sales_order_id);assert.equal(Number(recovered.updated_at),Number(original.updated_at));}assert.equal(final.children.filter(row=>row.status==="SUCCEEDED").length,3);assert.ok(!(await readdir(directory)).some(name=>name.endsWith(".tmp")));const [[counts]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE source_intake_order_id IN (SELECT id FROM sales_intake_orders WHERE import_job_id=?)) AS orders,(SELECT COUNT(*) FROM sales_operation_requests WHERE command_type='PROCESS_INTAKE' AND event_id IN (SELECT processing_event_id FROM sales_intake_orders WHERE import_job_id=?)) AS operations,(SELECT COUNT(*) FROM sales_audit_logs WHERE target_type='IMPORT_JOB' AND target_id=? AND action='sales_import.completed') AS audits",[f.job.id,f.job.id,f.job.id]);assert.deepEqual(counts,{orders:3,operations:3,audits:1});
 });
});
integrationTest("TC-038 processing summary accounts for duplicates discovered after confirmation from terminal child facts",async t=>{
 const f=await processingFixture(t,{batchSize:3,rows:f=>[{...f.row,unitSellingPrice:"1"},{...f.row,sourceOrderKey:"Duplicate",unitSellingPrice:"1"},{...f.row,sourceOrderKey:"Conflict",quantity:"2",unitSellingPrice:"1"}]}),worker=await manualWorker(f),quantities=new Map([["A","1.000000"],["Duplicate","1.000000"],["Conflict","2.000000"]]),ready=new Map(f.ready.children.map(row=>[row.source_order_key,row]));
 assert.equal(ready.size,3);assert.equal(ready.get("A").payload_hash,ready.get("Duplicate").payload_hash);assert.notEqual(ready.get("A").payload_hash,ready.get("Conflict").payload_hash);
 await worker.run();await worker.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.deepEqual(final.children.map(row=>row.status),["SUCCEEDED","DUPLICATE","DUPLICATE"]);
 const owner=final.children[0],{readSalesOrderDetail}=await import("../../src/modules/sales/SalesOrderService.js"),order=await readSalesOrderDetail(f.db,Number(owner.sales_order_id));assert.equal(order.lines.length,1);assert.equal(order.lines[0].quantity,quantities.get(owner.source_order_key));
 const [operations]=await f.db.query("SELECT i.id,o.result_summary FROM sales_intake_orders i JOIN sales_operation_requests o ON o.event_id=i.processing_event_id AND o.command_type='PROCESS_INTAKE' AND o.target_type='INTAKE_ORDER' AND o.target_id=i.id AND o.status='SUCCEEDED' WHERE i.import_job_id=? ORDER BY i.id",[f.job.id]);assert.equal(operations.length,3);const results=new Map(operations.map(row=>[Number(row.id),typeof row.result_summary==="string"?JSON.parse(row.result_summary):row.result_summary]));let expectedWarnings=0;
 // Spool directory enumeration does not select a business winner; the first successful external key does.
 for(const child of final.children){const different=quantities.get(child.source_order_key)!==quantities.get(owner.source_order_key),expected=child.status==="DUPLICATE"&&different?["EXTERNAL_ORDER_PAYLOAD_CONFLICT"]:[];assert.equal(child.payload_hash!==owner.payload_hash,different);assert.deepEqual(results.get(Number(child.id)).warnings,expected);expectedWarnings+=Number(expected.length>0);}
 assert.deepEqual([Number(final.job.valid_count),Number(final.job.success_count),Number(final.job.duplicate_count),Number(final.job.warning_count)],[1,1,2,expectedWarnings]);assert.equal(new Set(final.children.map(row=>row.sales_order_id)).size,1);assert.deepEqual(final.children.map(row=>row.processing_event_id),f.ready.children.map(row=>row.processing_event_id));assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);t.diagnostic(JSON.stringify({owner:owner.source_order_key,expectedWarnings}));
});
integrationTest("TC-038 processing revocation between source commits halts remaining effects and cached completed facts until fresh authority returns",async t=>{
 const f=await processingFixture(t),worker=await manualWorker(f),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js"),service=new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesImport:()=>worker.runtime.importPrincipal()});let first=true;worker.runtime.importer.workerOptions.intakeService={async process(request){const result=await service.process(request);if(first){first=false;await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='sales.import'",[f.roleId]);}return result;}};await worker.run();await worker.scheduler.stop();const revoked=await f.facts(f.job.id);assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,1);assert.deepEqual(revoked.children.map(row=>row.status),["SUCCEEDED","PROCESSING"]);assert.equal(revoked.job.status,"PROCESSING");assert.equal(revoked.job.lease_owner,null);assert.equal(revoked.children[1].sales_order_id,null);
 const next=await manualWorker(f);await next.run();assert.deepEqual((await f.facts(f.job.id)).children.map(row=>[row.status,row.sales_order_id]),revoked.children.map(row=>[row.status,row.sales_order_id]));await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE name='sales.import'",[f.roleId]);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.deepEqual(final.children.map(row=>row.processing_event_id),f.ready.children.map(row=>row.processing_event_id));assert.equal(final.children[0].sales_order_id,revoked.children[0].sales_order_id);assert.equal(Number(final.children[0].updated_at),Number(revoked.children[0].updated_at));
});
integrationTest("TC-038 actual Scheduler stop preserves the claimed remaining sources and fresh expired-claim recovery",async t=>{
 const f=await processingFixture(t),worker=await manualWorker(f),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js"),service=new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,authorizeSalesImport:()=>worker.runtime.importPrincipal()}),entered=Promise.withResolvers();let first=true;worker.runtime.importer.workerOptions.intakeService={async process(request){const result=await service.process(request);if(first){first=false;entered.resolve();await new Promise((resolve,reject)=>{request.signal.addEventListener("abort",()=>reject(request.signal.reason),{once:true});});}return result;}};const execution=worker.run();await Promise.race([entered.promise,execution.then(()=>assert.fail("worker did not reach the committed source"))]);assert.deepEqual(await worker.scheduler.stop({timeoutMs:1000}),{stopped:true,drained:true});await execution;const stopped=await f.facts(f.job.id);assert.equal(stopped.job.status,"PROCESSING");assert.match(stopped.job.lease_owner,/^[a-f0-9-]{36}$/u);assert.deepEqual(stopped.children.map(row=>row.status),["SUCCEEDED","PROCESSING"]);assert.equal(worker.runtime.importPrincipal(),null);
 await f.db.execute("UPDATE sales_import_jobs SET lease_until=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[f.job.id]);const next=await manualWorker(f);await next.run();await next.scheduler.stop();const final=await f.facts(f.job.id);assert.equal(final.job.status,"COMPLETED");assert.deepEqual(final.children.map(row=>row.processing_event_id),f.ready.children.map(row=>row.processing_event_id));assert.equal(final.children[0].sales_order_id,stopped.children[0].sales_order_id);assert.equal(Number(final.children[0].updated_at),Number(stopped.children[0].updated_at));assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);
});
async function channelFixture(t,channelRuntime=false){
 const f=await workerFixture(t,{batchSize:3,channelRuntime}),{stock}=await import("../sales/phase2/fixtures.js"),{SalesIntakeService}=await import("../../src/modules/sales/SalesIntakeService.js"),{readFile}=await import("node:fs/promises");await stock(f,4);await f.db.execute("UPDATE currencies SET status='ACTIVE' WHERE code=?",[f.currency]);const fixture=JSON.parse(await readFile(new URL("../sales/phase3/channel-v1.fixture.json",import.meta.url),"utf8")),contextA=Object.freeze({transport:"synthetic-A"}),contextB=Object.freeze({transport:"synthetic-B"}),identities=[{code:"SYNTHETIC",serviceId:"synthetic-adapter"},{code:"SYNTHETIC_ALT",serviceId:"synthetic-adapter-B"}],active=new Set(identities.map(value=>value.code)),owned=new Set();
 const channelVerifier=async(value,{purpose}={})=>{const identity=purpose==="SUBMIT"?value===contextA?identities[0]:value===contextB?identities[1]:null:purpose==="PROCESS"?identities.find(identity=>identity.code===value?.code&&identity.serviceId===value?.serviceId):null;return identity&&active.has(identity.code)?{...identity,active:true}:null;},makeService=options=>new SalesIntakeService({database:f.database,time:f.time,logger:f.logger,config:f.app.configuration.sales,channelVerifier,...options}),input=(suffix="A")=>{const body=structuredClone(fixture);body.requestId="request-"+suffix;body.idempotencyKey=f.row.externalOrderId+"-key-"+suffix;body.order={...body.order,externalOrderId:f.row.externalOrderId+"-external-"+suffix,customerId:f.customerId,fulfillmentWarehouseCode:f.row.warehouseCode,currencyCode:f.currency,lines:[{skuCode:f.row.skuCode,salesUomCode:f.row.salesUomCode,quantity:"1",unitSellingPrice:"1",lineNote:""}]};owned.add(body.order.externalOrderId);return body;};
 f.beforeParents.push(async()=>{if(!owned.size)return;const [rows]=await f.db.query(`SELECT id,processing_event_id,external_order_key_id FROM sales_intake_orders WHERE source_type='CHANNEL' AND external_order_id IN (${[...owned].map(()=>"?").join(",")})`,[...owned]);for(const row of rows){await f.db.execute("DELETE FROM sales_orders WHERE source_intake_order_id=?",[row.id]);await f.db.execute("DELETE FROM sales_operation_requests WHERE event_id=?",[row.processing_event_id]);await f.db.execute("DELETE FROM sales_intake_orders WHERE id=?",[row.id]);if(row.external_order_key_id)await f.db.execute("DELETE FROM sales_external_order_keys WHERE id=?",[row.external_order_key_id]);}});
 return {...f,contextA,contextB,identities,active,channelVerifier,makeService,input};
}
integrationTest("TC-040 real canonical Channel admission uses trusted context, same-key immutable original event and actual shared worker",async t=>{
 const f=await channelFixture(t),service=f.makeService(),input=f.input();input.channelIdentity=f.identities[1];const first=await service.submit(input,{context:f.contextA});assert.equal(first.outcome,"ACCEPTED");assert.equal(first.statusUrl,null);const [[before]]=await f.db.query("SELECT * FROM sales_intake_orders WHERE id=?",[first.intakeOrderId]);assert.equal(before.channel_code,"SYNTHETIC");assert.equal(before.status,"QUEUED");assert.equal(before.import_job_id,null);assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_orders WHERE source_intake_order_id=?",[before.id]))[0][0].n,0);assert.deepEqual(await service.submit({...input,requestId:"another-request"},{context:f.contextA}),first);
 const conflict=structuredClone(input);conflict.order.lines[0].quantity="2";assert.deepEqual(await service.submit(conflict,{context:f.contextA}),{outcome:"VALIDATION_FAILED",intakeOrderId:first.intakeOrderId,errors:[{code:"IDEMPOTENCY_CONFLICT",field:"idempotencyKey"}]});const denied=await service.submit(input,{context:{...f.identities[0],authenticated:true}});assert.equal(denied.outcome,"TECHNICAL_RETRY");assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_intake_orders WHERE channel_code=? AND transport_idempotency_key_hash=?",["SYNTHETIC",before.transport_idempotency_key_hash]))[0][0].n,1);
 const worker=await manualWorker(f);worker.runtime.importer.workerOptions.channelVerifier=f.channelVerifier;await worker.run();await worker.scheduler.stop();const duplicate=await service.submit(input,{context:f.contextA});assert.equal(duplicate.outcome,"DUPLICATE");assert.equal(duplicate.isArchived,false);const [[processed]]=await f.db.query("SELECT status,processing_event_id,sales_order_id FROM sales_intake_orders WHERE id=?",[before.id]);assert.equal(processed.status,"SUCCEEDED");assert.equal(processed.processing_event_id,before.processing_event_id);assert.equal(Number(processed.sales_order_id),duplicate.salesOrderId);const other=await service.submit(input,{context:f.contextB});assert.equal(other.outcome,"ACCEPTED");assert.notEqual(other.intakeOrderId,first.intakeOrderId);const next=await manualWorker(f);next.runtime.importer.workerOptions.channelVerifier=f.channelVerifier;await next.run();await next.scheduler.stop();const separated=await service.submit(input,{context:f.contextB});assert.equal(separated.outcome,"DUPLICATE");assert.notEqual(separated.salesOrderId,duplicate.salesOrderId);assert.equal(next.scheduler.stats.get("sales.importWorker").failures,0);
});
integrationTest("TC-040 Channel business validation persists safe exception while dependency failure and lost acknowledgement retry original admission",async t=>{
 const f=await channelFixture(t),service=f.makeService(),invalid=f.input("invalid");invalid.order.customerId=Number.MAX_SAFE_INTEGER;const failed=await service.submit(invalid,{context:f.contextA});assert.equal(failed.outcome,"VALIDATION_FAILED");assert.ok(failed.intakeOrderId>0);assert.ok(failed.errors.some(error=>error.code==="CUSTOMER_NOT_SALEABLE"));assert.deepEqual(await service.submit(invalid,{context:f.contextA}),failed);const retryInput=f.input("retry"),unavailable=f.makeService({customerProvider:{getSalesPrecheckSnapshotsInTransaction(){throw Error("private dependency SQL stack");}}}),retry=await unavailable.submit(retryInput,{context:f.contextA});assert.deepEqual(retry,{outcome:"TECHNICAL_RETRY",requestId:retryInput.requestId,retryAfterSeconds:2});assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_intake_orders WHERE external_order_id=?",[retryInput.order.externalOrderId]))[0][0].n,0);
 let lost=true;const database={query:f.database.query.bind(f.database),async withTransaction(work,options){const result=await f.database.withTransaction(work,options);if(lost&&result?.outcome==="ACCEPTED"){lost=false;throw Object.assign(Error("synthetic lost admission acknowledgement"),{code:"DATABASE_TRANSACTION_INDETERMINATE"});}return result;}},unknown=f.makeService({database});assert.equal((await unknown.submit(retryInput,{context:f.contextA})).outcome,"TECHNICAL_RETRY");const accepted=await service.submit(retryInput,{context:f.contextA});assert.equal(accepted.outcome,"ACCEPTED");assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_intake_orders WHERE external_order_id=?",[retryInput.order.externalOrderId]))[0][0].n,1);assert.doesNotMatch(JSON.stringify([failed,retry,accepted]),/private|SQL|stack|payload_hash|safe_payload/);
 f.active.delete("SYNTHETIC");const worker=await manualWorker(f);worker.runtime.importer.workerOptions.channelVerifier=f.channelVerifier;await worker.run();await worker.scheduler.stop();const [[pending]]=await f.db.query("SELECT status,sales_order_id FROM sales_intake_orders WHERE id=?",[accepted.intakeOrderId]);assert.equal(pending.status,"PROCESSING");assert.equal(pending.sales_order_id,null);assert.equal((await service.submit(retryInput,{context:f.contextA})).outcome,"TECHNICAL_RETRY");f.active.add("SYNTHETIC");await f.db.execute("UPDATE sales_intake_orders SET next_attempt_at=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)-1 WHERE id=?",[accepted.intakeOrderId]);const next=await manualWorker(f);next.runtime.importer.workerOptions.channelVerifier=f.channelVerifier;await next.run();await next.scheduler.stop();assert.equal((await service.submit(retryInput,{context:f.contextA})).outcome,"DUPLICATE");
});
integrationTest("TC-040 raw canonical source above128KiB admits its small merged document with truthful normalized line count",async t=>{
 const f=await channelFixture(t),input=f.input("merged"),service=f.makeService();input.order.lines=Array.from({length:100},()=>({...input.order.lines[0],lineNote:"註".repeat(500)}));assert.ok(Buffer.byteLength(JSON.stringify(input))>131072);const accepted=await service.submit(input,{context:f.contextA});assert.equal(accepted.outcome,"ACCEPTED");const [[intake]]=await f.db.query("SELECT line_count,safe_payload FROM sales_intake_orders WHERE id=?",[accepted.intakeOrderId]);assert.equal(Number(intake.line_count),1);const payload=typeof intake.safe_payload==="string"?JSON.parse(intake.safe_payload):intake.safe_payload;assert.equal(payload.document.lines.length,1);assert.equal(payload.document.lines[0].quantity,"100.000000");const worker=await manualWorker(f);worker.runtime.importer.workerOptions.channelVerifier=f.channelVerifier;await worker.run();await worker.scheduler.stop();const result=await service.submit(input,{context:f.contextA});assert.equal(result.outcome,"DUPLICATE");assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);const [[count]]=await f.db.query("SELECT COUNT(*) AS n FROM sales_order_lines WHERE sales_order_id=?",[result.salesOrderId]);assert.equal(count.n,1);
});
integrationTest("TC-040 concurrent Channel admission converges and archived duplicate routing needs no mutable masters",async t=>{
 const f=await channelFixture(t),service=f.makeService(),input=f.input("concurrent"),results=await Promise.all(Array.from({length:12},()=>service.submit(input,{context:f.contextA}))),accepted=results.find(result=>result.outcome==="ACCEPTED");assert.ok(accepted);for(const result of results)assert.ok(["ACCEPTED","TECHNICAL_RETRY"].includes(result.outcome));for(let index=0;index<results.length;index++)assert.deepEqual(await service.submit(input,{context:f.contextA}),accepted);assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_intake_orders WHERE external_order_id=?",[input.order.externalOrderId]))[0][0].n,1);
 const archived=f.input("archived"),{salesSourceHash}=await import("../../src/modules/sales/salesImportPrecheck.js");await f.insert("sales_external_order_keys",{channel_code:"SYNTHETIC",external_order_id:archived.order.externalOrderId,external_order_id_hash:salesSourceHash(archived.order.externalOrderId),source_type:"CHANNEL",payload_hash:"0".repeat(64),status:"SUCCEEDED",sales_order_id:null,sales_order_number:"SO-202610-000001",is_order_archived:1,claimed_at:f.now,updated_at:f.now});archived.order.customerId=Number.MAX_SAFE_INTEGER;archived.order.lines[0].skuCode="SYNTHETIC_MISSING";const duplicate=await service.submit(archived,{context:f.contextA});assert.deepEqual(duplicate,{outcome:"DUPLICATE",salesOrderId:null,salesOrderNumber:"SO-202610-000001",isArchived:true});assert.deepEqual(await service.submit(archived,{context:f.contextA}),duplicate);
});
integrationTest("TC-040 full stored JSON bytecount over128KiB creates a bounded validation exception rather than endless technical retries",async t=>{
 const f=await channelFixture(t),input=f.input("stored-cap"),database={query:f.database.query.bind(f.database),withTransaction:(work,options)=>f.database.withTransaction(tx=>work({execute:tx.execute.bind(tx),async query(sql,...args){const result=await tx.query(sql,...args);if(sql==="SELECT LENGTH(CAST(CAST(? AS JSON) AS CHAR CHARSET utf8mb4)) AS bytes"){assert.ok(JSON.parse(args[0][0]).channelIdentity);return [[{bytes:131073}]];}return result;}}),options)},service=f.makeService({database}),result=await service.submit(input,{context:f.contextA});assert.equal(result.outcome,"VALIDATION_FAILED");assert.deepEqual(result.errors,[{code:"SALES_IMPORT_ORDER_INVALID",field:"payload"}]);assert.deepEqual(await f.makeService().submit(input,{context:f.contextA}),result);const [[row]]=await f.db.query("SELECT status,LENGTH(CAST(safe_payload AS CHAR CHARSET utf8mb4)) AS bytes,sales_order_id FROM sales_intake_orders WHERE id=?",[result.intakeOrderId]);assert.equal(row.status,"INVALID");assert.ok(Number(row.bytes)<131072);assert.equal(row.sales_order_id,null);
});
integrationTest("TC-041 actual handler registry and HTTP reject public Channel intake and status routes",async t=>{
 const f=await workerFixture(t),{createHandlerRegistry}=await import("../../src/framework/api/handlerRegistry.js"),{resolveApiDefinitions}=await import("../../src/framework/api/apiDefinitionResolver.js"),handlers=await createHandlerRegistry({services:f.app.services}),routes=resolveApiDefinitions(handlers,f.app.configuration.api.defaults);assert.ok(routes.length>0);assert.ok(routes.every(route=>!/^\/api\/v1\/sales-(?:channels|intake-orders)(?:\/|$)/u.test(route.path)));const {url}=await f.app.start(),token=await f.app.services.require("jwt").issue({roles:f.claims.claimedRoles,permissions:f.claims.claimedPermissions},{subject:String(f.userId),version:await f.app.services.require("tokenRevocation").currentVersion(String(f.userId)),authTime:Math.floor(f.now/1000)});f.beforeParents.push(()=>f.db.execute("DELETE FROM fr_token_versions WHERE subject=?",[String(f.userId)]));for(const path of ["/api/v1/sales-channels/intake","/api/v1/sales-intake-orders"]){for(const authenticated of [false,true]){const response=await fetch(new URL(path,url),{method:"POST",headers:{"Content-Type":"application/json",...(authenticated?{Authorization:`Bearer ${token}`}:{})},body:"{}"});assert.equal(response.status,401);assert.equal((await response.json()).error.code,"Unauthorized Access");}}
});

integrationTest("TC-035 actual CSV archived duplicate retains null Active order ID and archived result routing",async t=>{
 const f=await workerFixture(t),{randomUUID}=await import("node:crypto"),{salesSourceHash}=await import("../../src/modules/sales/salesImportPrecheck.js"),external=randomUUID(),key=await f.insert("sales_external_order_keys",{channel_code:"SYNTHETIC",external_order_id:external,external_order_id_hash:salesSourceHash(external),source_type:"CSV",payload_hash:"0".repeat(64),status:"SUCCEEDED",sales_order_id:null,sales_order_number:"SO26000001",is_order_archived:1,claimed_at:f.now,updated_at:f.now}),job=await f.upload([{...f.row,externalOrderId:external}]),worker=await manualWorker(f);await worker.run();const facts=await f.facts(job.id);assert.equal(facts.job.status,"READY");assert.equal(facts.children[0].status,"DUPLICATE");assert.equal(facts.children[0].sales_order_id,null);assert.equal(Number(facts.children[0].external_order_key_id),key);assert.equal(facts.children[0].sales_order_number,"SO26000001");const {SalesImportQueryService}=await import("../../src/modules/sales/SalesImportQueryService.js"),result=await new SalesImportQueryService({database:f.database}).orders({claims:f.claims,id:job.id});assert.equal(result.items[0].salesOrderId,null);assert.equal(result.items[0].isArchived,true);await worker.scheduler.stop();
});
integrationTest("TC-041 actual malformed precheck reaches terminal completion and becomes eligible for file retention",async t=>{
 const f=await workerFixture(t),job=await admittedMalformedFixture(f),worker=await manualWorker(f);await worker.run();const failed=await f.facts(job.id);assert.equal(failed.job.status,"FAILED");assert.ok(Number(failed.job.completed_at)>=f.now);assert.equal(failed.children.length,0);
 const {SalesFileRetentionJob}=await import("../../src/services/salesJobs/jobs/SalesFileRetentionJob.js"),[[previous]]=await f.db.query("SELECT * FROM fr_job_leases WHERE job_name='sales.fileRetention'");f.beforeParents.push(async()=>{if(previous)await f.db.execute("UPDATE fr_job_leases SET owner=?,acquired_at=?,expires_at=? WHERE job_name='sales.fileRetention'",[previous.owner,previous.acquired_at,previous.expires_at]);else await f.db.execute("DELETE FROM fr_job_leases WHERE job_name='sales.fileRetention'");});f.beforeParents.push(()=>worker.scheduler.stop());const retention=new SalesFileRetentionJob({config:f.app.configuration,services:{require:key=>({scheduler:worker.scheduler,salesJobs:worker.runtime,mysqldatabase:f.database,time:f.time,logging:{logger:f.logger}})[key]},options:{root:f.root}});await retention.initialize();await f.db.execute("UPDATE sales_import_jobs SET completed_at=? WHERE id=?",[Date.now()-91*86400000,job.id]);await worker.scheduler.execute(worker.scheduler.jobs.get("sales.fileRetention"));assert.equal(worker.scheduler.stats.get("sales.fileRetention").lastOutcome,"succeeded");assert.ok((await f.facts(job.id)).job.files_purged_at);const {lstat}=await import("node:fs/promises"),path=(await import("node:path")).default;await assert.rejects(()=>lstat(path.join(f.root,failed.job.source_file_path)),{code:"ENOENT"});await worker.scheduler.stop();
});

integrationTest("TC-038 same-currency Draft creation and update cannot invert the master and line-gap locks",async t=>{
 const {setup}=await import("../sales/phase2/fixtures.js"),{SalesOrderService}=await import("../../src/modules/sales/SalesOrderService.js"),{BusinessMasterProvider}=await import("../../src/modules/businessMaster/BusinessMasterProvider.js"),{BusinessMasterRepository}=await import("../../src/modules/businessMaster/BusinessMasterRepository.js"),{randomUUID}=await import("node:crypto"),f=await setup(t),label="currency-race-"+randomUUID(),customerId=await f.insert("customers",{customer_code:label,customer_code_key:label,legal_name:label,legal_name_key:label,default_currency_code:f.currency,status:"active",version:1,created_at:f.now,updated_at:f.now});
 f.beforeParents.push(()=>f.db.execute("DELETE FROM sales_orders WHERE customer_id=?",[customerId]));
 const provider=new BusinessMasterProvider({database:f.database,repository:new BusinessMasterRepository()}),held=Promise.withResolvers(),attempted=Promise.withResolvers(),release=Promise.withResolvers(),base={database:f.database,time:f.time,logger:f.logger},creator=new SalesOrderService({...base,businessMaster:{async assertCurrencyUsableInTransaction(...args){const value=await provider.assertCurrencyUsableInTransaction(...args);held.resolve();await release.promise;return value;}}}),updater=new SalesOrderService({...base,businessMaster:{async assertCurrencyUsableInTransaction(...args){attempted.resolve();return provider.assertCurrencyUsableInTransaction(...args);}}}),input={currencyCode:f.currency,fulfillmentWarehouseId:f.warehouseId,orderDate:f.time.fileDate(),lines:[{skuId:f.skuId,skuUomId:f.skuUomId,quantity:"2.000000",unitSellingPrice:"1.0000"}]};
 t.after(()=>release.resolve());let creating,updating;
 try{creating=creator.create({claims:f.claims,input:{...input,customerId,eventId:randomUUID()}});await Promise.race([held.promise,creating.then(()=>assert.fail("Creation did not enter currency owner"))]);const [[existing]]=await f.db.query("SELECT id FROM sales_order_lines WHERE sales_order_id=?",[f.request.id]);updating=updater.update({claims:f.claims,id:f.request.id,input:{...input,lines:input.lines.map(line=>({...line,id:Number(existing.id)})),customerId:f.customerId,eventId:randomUUID(),version:1}});await Promise.race([attempted.promise,updating.then(()=>assert.fail("Update did not enter currency owner"))]);release.resolve();const [created,updated]=await Promise.all([creating,updating]);assert.equal(created.salesOrder.status,"DRAFT");assert.equal(updated.salesOrder.status,"DRAFT");assert.equal(updated.salesOrder.version,2);assert.equal(updated.salesOrder.lines[0].quantity,"2.000000");}
 finally{release.resolve();await Promise.allSettled([creating,updating].filter(Boolean));}
});

integrationTest("TC-035 identifier controls cannot starve valid peers or the next registered worker job",async t=>{
 const f=await workerFixture(t,{batchSize:100}),invalid=[];
 for(const field of ["skuCode","salesUomCode"])for(const control of ["\t","\r","\n"]){const key="Invalid-"+invalid.length;invalid.push({...f.row,sourceOrderKey:key,externalOrderId:key,[field]:"bad"+control+"code"});}
 const {stringify}=await import("csv-stringify/sync"),{SALES_CSV_COLUMNS}=await import("../../src/modules/sales/salesCsv.js"),names=SALES_CSV_COLUMNS.map(column=>column.name),bytes=stringify([names,...[...invalid,f.row].map(row=>names.map(name=>row[name]))],{quoted:true,record_delimiter:"\r\n"});
 const first=await f.upload(undefined,bytes),next=await f.upload([{...f.row,sourceOrderKey:"Next",externalOrderId:"Next-"+f.row.externalOrderId}]),worker=await manualWorker(f);
 await worker.run();await worker.scheduler.stop();const result=await f.facts(first.id);assert.equal(result.job.status,"READY");assert.deepEqual([Number(result.job.valid_count),Number(result.job.invalid_count)],[1,6]);assert.equal(result.job.lease_owner,null);
 assert.equal(result.errors.length,6);for(const error of result.errors){const child=result.children.find(row=>row.id===error.intake_order_id),index=Number(child.source_order_key.slice("Invalid-".length));assert.equal(child.status,"INVALID");assert.equal(Number(error.row_no),index+2);assert.equal(error.field_path,index<3?"skuCode":"salesUomCode");assert.equal(error.error_code,"SALES_IMPORT_ORDER_INVALID");}
 assert.equal((await f.facts(next.id)).job.status,"UPLOADED");const second=await manualWorker(f);await second.run();await second.scheduler.stop();assert.equal((await f.facts(next.id)).job.status,"READY");assert.equal(worker.scheduler.stats.get("sales.importWorker").failures,0);assert.equal(second.scheduler.stats.get("sales.importWorker").failures,0);
 const [[effects]]=await f.db.query("SELECT (SELECT COUNT(*) FROM sales_orders WHERE created_by=?) AS orders,(SELECT COUNT(*) FROM inventory_reservations WHERE sku_id=?) AS reservations,(SELECT COUNT(*) FROM sales_external_order_keys WHERE external_order_id_hash IN (SELECT external_order_id_hash FROM sales_intake_orders WHERE import_job_id IN (?,?))) AS source_keys",[f.userId,f.skuId,first.id,next.id]);assert.deepEqual(effects,{orders:0,reservations:0,source_keys:0});
});

async function csvWorkerAudits(f) {
 const [rows]=await f.db.query(`SELECT action,event_id,request_id,correlation_id,ip_address FROM sales_audit_logs
  WHERE actor_user_id=? AND ((target_type='IMPORT_JOB' AND target_id=? AND action IN ('sales_import.prechecked','sales_import.completed'))
    OR (target_type='ORDER' AND event_id=? AND action IN ('sales_order.created','sales_order.confirmed'))) ORDER BY id`,
 [f.userId,f.job.id,f.ready.children[0].processing_event_id]);
 assert.deepEqual(rows.map(row=>row.action),["sales_import.prechecked","sales_order.created","sales_order.confirmed","sales_import.completed"]);
 return rows;
}

integrationTest("Sales CSV trace links precheck to upload and committed orders to the original confirmation after replay",async t=>{
 const uploadTrace={requestId:"upload-request",correlationId:"upload-correlation"};
 const confirmTrace={requestId:"confirm-request",correlationId:"confirm-correlation",ipAddress:"192.0.2.1"};
 const f=await processingFixture(t,{rows:f=>[f.row],uploadTrace,confirmTrace});
 await f.service.confirm({claims:f.claims,id:f.job.id,input:f.confirmInput,trace:{requestId:"second-request",correlationId:"second-correlation"}});
 const worker=await manualWorker(f);
 await worker.run();await worker.scheduler.stop();
 const rows=await csvWorkerAudits(f);
 for(const [index,row] of rows.entries()){
  const expected=index===0?uploadTrace:confirmTrace;
  assert.equal(row.request_id,expected.requestId);
  assert.equal(row.correlation_id,expected.correlationId);
  assert.equal(row.ip_address,"");
 }
 assert.equal(rows[1].event_id,f.ready.children[0].processing_event_id);
 assert.equal(rows[2].event_id,rows[1].event_id);
 assert.equal(new Set(rows.map(row=>row.event_id)).size,3);
});

integrationTest("Sales CSV trace keeps legacy empty identifiers without blocking fulfillment of the import",async t=>{
 const f=await processingFixture(t,{rows:f=>[f.row]}),worker=await manualWorker(f);
 await worker.run();await worker.scheduler.stop();
 const rows=await csvWorkerAudits(f);
 assert.ok(rows.every(row=>row.request_id===""&&row.correlation_id===""));
});

integrationTest("GATE-03 real worker rejects unregistered channels and late registration", async t => {
 const f = await channelFixture(t, true), runtime = f.app.services.require("salesJobs");
 const scheduler = f.app.services.require("scheduler");
 const adapter = { code: "HKTVMALL", isServiceActive: async () => true };
 assert.throws(() => runtime.registerChannelAdapter({...adapter, code:"OTHER"}), /Sales channel registration/);
 const admitted = await f.makeService().submit(f.input(), {context:f.contextA});
 assert.equal(admitted.outcome, "ACCEPTED");
 await scheduler.start();
 assert.throws(() => runtime.registerChannelAdapter(adapter), /Sales channel registration/);
 await scheduler.execute(scheduler.jobs.get("sales.importWorker"));
 const [[row]] = await f.db.query("SELECT status,next_attempt_at,sales_order_id FROM sales_intake_orders WHERE id=?", [admitted.intakeOrderId]);
 assert.equal(row.status, "PROCESSING");
 assert.ok(row.next_attempt_at);
 assert.equal(row.sales_order_id, null);
});

integrationTest("GATE-03 HKTVmall isolates stores and rechecks activation in the registered worker", async t => {
 const f = await channelFixture(t, true), runtime = f.app.services.require("salesJobs");
 const scheduler = f.app.services.require("scheduler"), job = scheduler.jobs.get("sales.importWorker");
 let active = true, remainingChecks = Infinity;
 const adapter = { code:"HKTVMALL", isServiceActive:async (id,{signal}) => {
  signal?.throwIfAborted();
  return active && remainingChecks-- > 0 && ["hktvmall:1","hktvmall:2"].includes(id);
 }};
 const api = runtime.registerChannelAdapter(adapter);
 assert.throws(() => runtime.registerChannelAdapter(adapter), /Sales channel registration/);
 for (const id of ["hktvmall:0","hktvmall:01","hktvmall:-1","fake:1",1]) assert.throws(() => api.contextFor(id));
 const context = api.contextFor("hktvmall:1"), other = api.contextFor("hktvmall:2"), input = f.input();
 assert.ok(Object.isFrozen(context));
 const fake = JSON.parse(JSON.stringify(context));
 assert.equal((await api.submit(input,{context:fake})).outcome, "TECHNICAL_RETRY");
 const {outcome,intakeOrderId:id} = await api.submit(input,{context});
 assert.equal(outcome,"ACCEPTED");
 assert.equal((await api.getResult(id,{context})).outcome,"ACCEPTED");
 assert.equal((await api.getResult(id,{context:fake})).outcome,"TECHNICAL_RETRY");
 assert.equal(await api.getResult(id,{context:other}),null);
 assert.equal(await api.getResult(Number.MAX_SAFE_INTEGER,{context}),null);
 assert.equal((await api.submit(input,{context:other})).outcome,"TECHNICAL_RETRY");
 const [[stored]] = await f.db.query("SELECT channel_code,processing_event_id FROM sales_intake_orders WHERE id=?", [id]);
 assert.equal(stored.channel_code,"HKTVMALL");
 await scheduler.start();
 active = false;
 await scheduler.execute(job);
 const [[pending]] = await f.db.query("SELECT next_attempt_at,sales_order_id FROM sales_intake_orders WHERE id=?", [id]);
 assert.ok(pending.next_attempt_at);
 assert.equal(pending.sales_order_id,null);
 assert.equal((await api.submit(f.input("off"),{context})).outcome,"TECHNICAL_RETRY");
 active = true;
 // Stop between the initial PROCESS check and the final transaction fence.
 remainingChecks = 1;
 await f.db.execute("UPDATE sales_intake_orders SET next_attempt_at=NULL WHERE id=?", [id]);
 await scheduler.execute(job);
 assert.equal(remainingChecks,-1);
 const [[effects]] = await f.db.query("SELECT COUNT(*) AS n FROM sales_orders WHERE source_intake_order_id=?",[id]);
 assert.equal(Number(effects.n),0);
 remainingChecks = Infinity;
 await f.db.execute("UPDATE sales_intake_orders SET next_attempt_at=NULL WHERE id=?", [id]);
 await scheduler.execute(job);
 assert.equal(scheduler.stats.get(job.name).failures,0);
 const result = await api.getResult(id,{context});
 assert.equal(result.outcome,"SUCCEEDED");
 assert.equal(result.intakeOrderId,id);
 assert.ok(result.salesOrderId && result.salesOrderNumber && result.completedAt);
 assert.equal(result.isArchived,false);
 const [[actor]] = await f.db.query("SELECT actor_user_id,actor_label FROM sales_operation_requests WHERE event_id=?",[stored.processing_event_id]);
 assert.equal(actor.actor_user_id,null);
 assert.equal(actor.actor_label,"service:hktvmall:1");
 assert.equal(await api.getResult(id,{context:other}),null);
 await f.db.execute("UPDATE sales_intake_orders SET safe_payload=NULL,payload_purged_at=? WHERE id=?", [f.now,id]);
 assert.deepEqual(await api.getResult(id,{context}),result);
 assert.equal(await api.getResult(id,{context:other}),null);
 const replay = await api.submit(input,{context});
 assert.equal(replay.outcome,"DUPLICATE");
 assert.equal(replay.salesOrderId,result.salesOrderId);
 const next = {...input,idempotencyKey:input.idempotencyKey+"-2"};
 assert.equal((await api.submit(next,{context:other})).outcome,"TECHNICAL_RETRY");
 const duplicate = await api.submit(next,{context});
 assert.equal(duplicate.outcome,"DUPLICATE");
 assert.equal((await api.getResult(duplicate.intakeOrderId,{context})).outcome,"DUPLICATE");
 const invalid = f.input("invalid");
 invalid.order.customerId = Number.MAX_SAFE_INTEGER;
 const failure = await api.submit(invalid,{context});
 assert.equal(failure.outcome,"VALIDATION_FAILED");
 assert.deepEqual(await api.getResult(failure.intakeOrderId,{context}),failure);
 assert.deepEqual(Object.keys(failure.errors[0]).sort(),["code","field"]);
});
