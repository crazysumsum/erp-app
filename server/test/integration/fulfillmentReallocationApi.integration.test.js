import {releaseSqlDiagnostics} from "../fulfillment/p1ReleaseSqlDiagnostics.js";
import {callerDiagnostics} from "../fulfillment/p1CallerDiagnostics.js";
import {capacityDiagnostics,isInjectedCapacityFailure} from "../fulfillment/p1CapacityDiagnostics.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { p1Fixture } from "../fulfillment/p1Fixture.js";
import { FulfillmentAllocationService } from "../../src/modules/fulfillment/FulfillmentAllocationService.js";
import { lockFulfillmentRowsInTransaction } from "../../src/modules/fulfillment/FulfillmentLockService.js";
const nativeTest=process.env.DB_INTEGRATION_TESTS==="1"?test:test.skip;
async function fixture(t,{members=1,initialBins=null,stockPerBin=5,expiry=false,fefoPermission=false,reservationBase=5}={}){
 const f=await p1Fixture(t,reservationBase),reservationIds=[f.reservationId];
 if(members===2){
  await f.db.execute("UPDATE sales_orders SET total_amount=10 WHERE id=?",[f.s.orderId]);await f.db.execute("UPDATE sales_order_lines SET ordered_quantity=10,ordered_base_quantity=10,reserved_outstanding_base_quantity=10,line_amount=10 WHERE id=?",[f.s.lineId]);await f.db.execute("UPDATE inventory_stock_controls SET reserved_quantity=10,version=version+1 WHERE warehouse_id=? AND sku_id=?",[f.s.warehouseId,f.s.skuId]);
  const event=randomUUID(),operation={source_module:"SALES",source_document_type:"SALES_ORDER",source_document_id:String(f.s.orderId),source_event_id:event,request_hash:"a".repeat(64),actor_label:f.label,created_at:f.s.now},root=await f.s.insert("inventory_operation_requests",{...operation,command_type:"SALES_BACKORDER_BATCH_RESERVE"}),child=await f.s.insert("inventory_operation_requests",{...operation,command_type:"SALES_BACKORDER_LINE_RESERVE",source_line_id:String(f.s.lineId)}),reservation=await f.s.insert("inventory_reservations",{create_operation_id:child,warehouse_id:f.s.warehouseId,sku_id:f.s.skuId,original_quantity:5,outstanding_quantity:5,purpose:"SALE",status:"ACTIVE",created_at:f.s.now,updated_at:f.s.now});
  await f.s.insert("sales_order_line_reservations",{sales_order_line_id:f.s.lineId,inventory_reservation_id:reservation,inventory_operation_id:root,source_event_id:event,original_base_quantity:5,outstanding_base_quantity:5,status:"ACTIVE",inventory_version:1,created_at:f.s.now,updated_at:f.s.now});reservationIds.push(reservation);
 }
 if(expiry)await f.db.execute("UPDATE item_skus SET tracking_policy='batch_expiry' WHERE id=?",[f.s.skuId]);
 if(fefoPermission){await f.db.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE name='inventory.fefo.override'",[f.roleId]);f.claims.permissions.push("inventory.fefo.override");}
 const created=await f.create(f.body(String(5*members))),balances=[],lots=[],bins=[];
 for(const [code,date]of [["A","2023-11-12"],["B","2023-11-13"]]){const bin=await f.s.insert("inventory_bins",{warehouse_id:f.s.warehouseId,bin_code:code,normalized_code:code.toLowerCase(),status:"ACTIVE",created_at:f.s.now,updated_at:f.s.now});bins.push(bin);const lot=expiry?await f.s.insert("inventory_lots",{sku_id:f.s.skuId,lot_number:code,normalized_lot_number:code.toLowerCase(),expiry_date:code==="A"?"2023-11-20":"2023-12-20",first_receipt_date:"2023-11-01",sku_code_snapshot:"SYN",created_at:f.s.now}):null;lots.push(lot);balances.push(await f.s.insert("inventory_stock_balances",{lot_id:lot,warehouse_id:f.s.warehouseId,bin_id:bin,sku_id:f.s.skuId,stock_status:"AVAILABLE",on_hand_quantity:stockPerBin,allocated_quantity:0,fifo_anchor_date:expiry?null:date,created_at:f.s.now,updated_at:f.s.now}));}
 const service=new FulfillmentAllocationService({database:f.database,time:{...f.time,fileDate:()=>"2023-11-14"},logger:{error(){}}}),lineId=Number(created.fulfillment.lines[0].id),allocated=await f.execute(()=>service.allocate(created.outcome.id,{eventId:randomUUID(),version:1,lines:[{fulfillmentLineId:lineId,allocations:reservationIds.map((id,index)=>({inventoryReservationId:Number(id),inventoryBalanceId:Number(balances[(initialBins??["A","B"])[index]==="A"?0:1]),balanceVersion:1,baseQuantity:"5"})),overrideReason:initialBins?.[0]==="B"?"Choose initial alternate bucket":""}]})),[[claim]]=await f.db.query("SELECT * FROM fulfillment_line_reservation_claims WHERE fulfillment_id=?",[created.outcome.id]);
 return {...f,created,allocated,claim,balances,service,lineId,reservationIds,lots,bins};
}
nativeTest("P1 Reallocate physical-only preparation differs from the real writer after its own old bucket is released",async t=>{
 const f=await fixture(t),query={fulfillmentId:f.created.outcome.id,salesOrderId:String(f.s.orderId),warehouseId:String(f.s.warehouseId),lines:[{fulfillmentLineId:String(f.lineId),salesOrderLineId:String(f.s.lineId),skuId:String(f.s.skuId),baseQuantity:"5",overrideReason:"",reservations:[{claimId:String(f.claim.id),inventoryReservationId:String(f.reservationId),baseQuantity:"5",allocations:[{inventoryBalanceId:String(f.balances[1]),expectedBalanceVersion:1,baseQuantity:"5"}]}]}]};
 const physical=await f.execute(()=>f.service.transactions.withTransaction(tx=>f.service.inventoryLookup.prepareFulfillmentAllocationInTransaction(tx,query)));assert.equal(physical.payload.lines[0].reservations[0].overrideReason,"");
 const invoke=reason=>f.run({claims:f.claims},async tx=>{
  const payload=structuredClone(physical.payload);Object.assign(payload.lines[0].reservations[0],{overrideReason:reason,releases:[{inventoryAllocationId:f.allocated.fulfillment.allocations.items[0].inventoryAllocationId,inventoryBalanceId:String(f.balances[0]),expectedVersion:1,expectedBalanceVersion:2,baseQuantity:"5"}]});
  const command={actor:{...f.command().actor,userId:f.userId},source:{documentId:f.created.outcome.id,eventId:randomUUID()},correlationId:"",payload},inventory=f.service.inventory,proof=await inventory.claimFulfillmentBatchInTransaction(tx,{action:"REALLOCATE",command}),intent=f.command();intent.purpose="CLAIM";for(const key of ["eventId","shipmentId","inventoryRequestHash"])delete intent[key];intent.lines[0].baseQuantity="5";Object.assign(intent.lines[0].reservations[0],{claimId:String(f.claim.id),baseQuantity:"5"});await f.service.sales.lockLinesForFulfillmentInTransaction(tx,intent);
  for(const [table,ids]of [["fulfillments",[f.created.outcome.id]],["fulfillment_lines",[String(f.lineId)]],["fulfillment_line_reservation_claims",[String(f.claim.id)]]])await lockFulfillmentRowsInTransaction(tx,table,ids);
  await f.service.locks.itemLookup.getFulfillmentInventoryProfilesInTransaction(tx,[String(f.s.skuId)],{atMs:f.time.nowMs()});const result=await inventory.reallocateFulfillmentBatchInTransaction(tx,command,proof);assert.equal(result.lines[0].reservations[0].allocations[0].isSequenceOverride,true);throw new Error("Synthetic comparison rollback after proving actual writer override");
 });
 await assert.rejects(()=>invoke(""),{code:"PICK_SEQUENCE_REASON_REQUIRED"});await assert.rejects(()=>invoke("Choose alternate bucket"),error=>/Synthetic comparison rollback/u.test(error.cause?.message??""));
 const [balances]=await f.db.query("SELECT allocated_quantity FROM inventory_stock_balances ORDER BY id");assert.deepEqual(balances.map(row=>Number(row.allocated_quantity)),[5,0]);assert.equal((await f.db.query("SELECT status FROM fulfillments WHERE id=?",[f.created.outcome.id]))[0][0].status,"PICKING");
});

nativeTest("P1 owner Reallocate preparation includes a fully allocated own bucket without writing or early domain locks",async t=>{
 const f=await fixture(t),query={fulfillmentId:f.created.outcome.id,salesOrderId:String(f.s.orderId),warehouseId:String(f.s.warehouseId),lines:[{fulfillmentLineId:String(f.lineId),salesOrderLineId:String(f.s.lineId),skuId:String(f.s.skuId),baseQuantity:"5",overrideReason:"",reservations:[{claimId:String(f.claim.id),inventoryReservationId:String(f.reservationId),baseQuantity:"5",allocations:[{inventoryBalanceId:String(f.balances[0]),expectedBalanceVersion:2,baseQuantity:"5"}],releases:[{inventoryAllocationId:f.allocated.fulfillment.allocations.items[0].inventoryAllocationId,expectedVersion:1,baseQuantity:"5"}]}]}]};
 await f.execute(()=>f.service.transactions.withTransaction(async tx=>{
  const statements=[];for(const key of ["query","execute"]){const original=tx[key].bind(tx);tx[key]=(...args)=>{statements.push(args[0]);return original(...args);};}
  const prepared=await f.service.inventoryLookup.prepareFulfillmentReallocationInTransaction(tx,query),member=prepared.payload.lines[0].reservations[0];assert.equal(member.overrideReason,"");assert.equal(member.expectedVersion,2);assert.equal(member.allocations[0].expectedBalanceVersion,2);assert.equal(member.releases[0].expectedBalanceVersion,2);assert.equal(member.releases[0].inventoryBalanceId,String(f.balances[0]));assert.equal(statements.some(sql=>/FOR\s+(?:UPDATE|SHARE)|^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql)),false);
 }));
});
nativeTest("P1 Reallocate atomically retains released history, cumulative quantities and original outcome replay",async t=>{
 const f=await fixture(t),old=f.allocated.fulfillment.allocations.items[0],body={eventId:randomUUID(),version:2,lines:[{fulfillmentLineId:f.lineId,releases:[{fulfillmentAllocationId:Number(old.id),inventoryAllocationVersion:1}],allocations:[{inventoryReservationId:Number(f.reservationId),inventoryBalanceId:Number(f.balances[0]),balanceVersion:2,baseQuantity:"5"}],overrideReason:""}]},invoke=()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),result=await invoke();
 assert.equal(result.outcome.version,3);assert.equal(result.outcome.status,"PICKING");assert.equal(result.fulfillment.lines[0].allocatedBaseQuantity,"10");assert.deepEqual(result.fulfillment.allocations.items.map(row=>[row.status,row.allocatedBaseQuantity,row.releasedBaseQuantity,row.inventoryVersion,row.balanceVersion]),[["RELEASED","5","5",2,3],["ACTIVE","5","0",1,4]]);
 const [[reservation]]=await f.db.query("SELECT outstanding_quantity,consumed_quantity,released_quantity,version FROM inventory_reservations WHERE id=?",[f.reservationId]);assert.deepEqual(Object.values(reservation).map(Number),[5,0,0,3]);assert.deepEqual((await invoke()).outcome,result.outcome);assert.equal(Number((await f.db.query("SELECT COUNT(*) AS n FROM inventory_allocations"))[0][0].n),2);
});

function reallocationBody(f,current=f.allocated,chosen=f.reservationIds.map(()=>"A"),versions=[2,1],reason=""){
 const active=current.fulfillment.allocations.items.filter(row=>["ACTIVE","PARTIALLY_RELEASED"].includes(row.status));
 return {eventId:randomUUID(),version:current.fulfillment.version,lines:[{fulfillmentLineId:f.lineId,releases:active.map(row=>({fulfillmentAllocationId:Number(row.id),inventoryAllocationVersion:row.inventoryVersion})),allocations:f.reservationIds.map((id,index)=>{const bucket=chosen[index]==="A"?0:1;return {inventoryReservationId:Number(id),inventoryBalanceId:Number(f.balances[bucket]),balanceVersion:versions[bucket],baseQuantity:"5"};}),overrideReason:reason}]};
}
nativeTest("P1 Reallocate makes a later member's old-bucket credit available before the first new member",async t=>{
 const f=await fixture(t,{members:2,initialBins:["B","A"]}),body=reallocationBody(f,f.allocated,["A","B"],[2,2]),result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(result.outcome.version,3);
 const [rows]=await f.db.query("SELECT inventory_reservation_id,inventory_balance_id,is_sequence_override,override_reason FROM fulfillment_allocations WHERE status='ACTIVE' ORDER BY inventory_reservation_id");assert.deepEqual(rows.map(row=>[String(row.inventory_reservation_id),String(row.inventory_balance_id),Number(row.is_sequence_override),row.override_reason]),[[String(f.reservationIds[0]),String(f.balances[0]),0,""],[String(f.reservationIds[1]),String(f.balances[1]),0,""]]);
});
nativeTest("HD020 advisory credits every member before recommending and retains actual shared Balance CAS",async t=>{
 for(const shared of [false,true])await t.test(shared?"shared Balance":"later member own bucket",async t=>{
  const f=await fixture(t,{members:2,initialBins:shared?["A","A"]:["B","A"],stockPerBin:shared?10:5}),before=await facts(f),result=await f.execute(()=>f.service.reallocationCandidates(f.created.outcome.id,{version:2,page:1}));assert.deepEqual(await facts(f),before);assert.equal(result.demands.length,2);
  for(const [index,member]of result.demands.entries()){const recommended=member.candidates.filter(row=>row.recommendedQuantity!=="0");assert.equal(recommended.length,1);const row=recommended[0];assert.equal(row.inventoryBalanceId,String(f.balances[shared?0:index]));assert.equal(row.physicalFreeQuantity,"0");assert.equal(row.ownReleaseCredit,shared?"10":"5");assert.equal(row.availableAfterOwnRelease,shared?"10":"5");assert.equal(row.batchAvailableQuantity,shared?(index===0?"10":"5"):"5");assert.equal(row.expectedBalanceVersion,shared?3:2);assert.equal(row.recommendedQuantity,"5");}
  assert.equal((await f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f,f.allocated,shared?["A","A"]:["A","B"],shared?[3,1]:[2,2])))).outcome.version,3);
 });
});
nativeTest("HD020 foreign work sharing a fully allocated Balance grants no foreign release credit",async t=>{
 const f=await fixture(t,{reservationBase:10,stockPerBin:10}),foreign=await f.create(f.body("5"));await f.execute(()=>f.service.allocate(foreign.outcome.id,{eventId:randomUUID(),version:1,lines:[{fulfillmentLineId:Number(foreign.fulfillment.lines[0].id),overrideReason:"",allocations:[{inventoryReservationId:Number(f.reservationId),inventoryBalanceId:Number(f.balances[0]),balanceVersion:2,baseQuantity:"5"}]}]}));const before=await facts(f),result=await f.execute(()=>f.service.reallocationCandidates(f.created.outcome.id,{version:2})),row=result.demands[0].candidates.find(row=>row.inventoryBalanceId===String(f.balances[0]));assert.equal(result.demands[0].expectedReservationVersion,3);assert.equal(row.physicalFreeQuantity,"0");assert.equal(row.ownReleaseCredit,"5");assert.equal(row.availableAfterOwnRelease,"5");assert.equal(row.expectedBalanceVersion,3);assert.deepEqual(await facts(f),before);
});
nativeTest("P1 repeated shared-Balance Reallocate counts every old release before all new increments and retains cumulative history",async t=>{
 const f=await fixture(t,{members:2,initialBins:["A","A"],stockPerBin:10});let current=f.allocated;
 for(const [initial,expected]of [[3,[4,5,6,7]],[7,[8,9,10,11]]]){
  const body=reallocationBody(f,current,["A","A"],[initial,1]),result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),[rows]=await f.db.query("SELECT balance_version FROM fulfillment_allocations WHERE id IN (SELECT id FROM (SELECT id FROM fulfillment_allocations ORDER BY id DESC LIMIT 4) recent) ORDER BY id");assert.deepEqual(rows.map(row=>Number(row.balance_version)),expected);assert.equal(result.fulfillment.lines[0].allocatedBaseQuantity,String(10*result.outcome.version-10));current=result;
 }
 assert.equal(Number((await f.db.query("SELECT COUNT(*) AS n FROM fulfillment_allocations"))[0][0].n),6);assert.equal(Number((await f.db.query("SELECT SUM(released_base_quantity) AS quantity FROM fulfillment_allocations"))[0][0].quantity),20);assert.equal(Number((await f.db.query("SELECT MIN(version) AS version FROM inventory_reservations"))[0][0].version),4);
});

async function facts(f){
 const result={};for(const table of ["fulfillments","fulfillment_lines","fulfillment_line_reservation_claims","fulfillment_allocations","fulfillment_status_history","fulfillment_audit_logs","fulfillment_operation_requests","inventory_reservations","inventory_stock_controls","inventory_stock_balances","inventory_allocations","inventory_operation_requests","inventory_audit_logs","sales_orders","sales_order_lines","sales_order_line_reservations"])result[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return result;
}
nativeTest("P1 Reallocate every late old/new projection, Header and audit failure retains complete original work",async t=>{
 for(const [table,verb]of [["fulfillment_allocations","UPDATE"],["fulfillment_allocations","INSERT"],["fulfillments","UPDATE"],["fulfillment_audit_logs","INSERT"]])await t.test(table+verb,async t=>{
  const f=await fixture(t),body=reallocationBody(f),before=await facts(f);await f.db.query(`CREATE TRIGGER test_late_reallocate_failure BEFORE ${verb} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic late Reallocate failure'`);await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)));assert.deepEqual(await facts(f),before);await f.db.query("DROP TRIGGER test_late_reallocate_failure");assert.equal((await f.execute(()=>f.service.reallocate(f.created.outcome.id,body))).outcome.version,3);
 });
});
nativeTest("P1 Reallocate rejects omitted/stale old membership and stale selected Balance CAS before effects",async t=>{
 const f=await fixture(t,{members:2}),base=reallocationBody(f,f.allocated,["A","B"],[2,2]),before=await facts(f);
 for(const mutate of [b=>{b.version=1;},b=>{b.lines[0].releases.pop();},b=>{b.lines[0].releases[0].inventoryAllocationVersion++;},b=>{b.lines[0].releases[0].fulfillmentAllocationId=999999;},b=>{b.lines[0].allocations[0].balanceVersion=1;}]){const body=structuredClone(base);mutate(body);await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)));assert.deepEqual(await facts(f),before);}
});
nativeTest("P1 Reallocate second-connection old CAS, Reservation CAS and normal/override changes roll back all private effects",async t=>{
 for(const change of ["oldVersion","reservationVersion","normalToOverride","overrideToNormal"])await t.test(`${t.name}: ${change}`,async t=>{
  const f=await fixture(t),body=reallocationBody(f,f.allocated,change==="overrideToNormal"?["B"]:["A"],[2,1],change==="overrideToNormal"?"Use alternate stock":""),original=f.service.inventoryLookup.prepareFulfillmentReallocationInTransaction.bind(f.service.inventoryLookup);let baseline;
  f.service.inventoryLookup.prepareFulfillmentReallocationInTransaction=async(tx,query)=>{const result=await original(tx,query);if(change==="oldVersion")await f.db.execute("UPDATE inventory_allocations SET version=version+1 WHERE id=?",[f.allocated.fulfillment.allocations.items[0].inventoryAllocationId]);else if(change==="reservationVersion")await f.db.execute("UPDATE inventory_reservations SET version=version+1 WHERE id=?",[f.reservationId]);else await f.db.execute("UPDATE inventory_stock_balances SET fifo_anchor_date='2023-11-11' WHERE id=?",[f.balances[1]]);baseline=await facts(f);return result;};
  await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"ALLOCATION_CANDIDATE_CHANGED"});assert.deepEqual(await facts(f),baseline);
 });
});
nativeTest("P1 Reallocate discovered HTTP route enforces exact old versions, dual replay and fresh permission before cache",async t=>{
 const f=await fixture(t),{startP1Http}=await import("../fulfillment/p1Fixture.js"),http=await startP1Http(t,f),path=`/api/v1/fulfillments/${f.created.outcome.id}/reallocate`,body=reallocationBody(f),post=(input,options)=>http("POST",path,input,options);
 assert.equal((await post(body,{auth:false})).status,401);assert.equal((await post(body,{auth:"denied"})).status,403);
 for(const mutate of [b=>{b.status="PICKING";},b=>{b.lines[0].releases=[];},b=>{b.lines[0].releases[0].inventoryAllocationId=1;},b=>{b.lines[0].releases[0].baseQuantity="5";}]){const input=structuredClone(body);mutate(input);assert.equal((await post(input)).status,400);}
 const key=randomUUID(),first=await post(body,{key});assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(first.body.data.outcome.version,3);assert.deepEqual((await post(body,{key})).body.data,first.body.data);assert.deepEqual((await post(body)).body.data,first.body.data);assert.equal((await post({...body,version:3})).status,409);
 await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='fulfillment.operation'",[f.roleId]);const denied=await post(body,{key});assert.equal(denied.status,403);assert.equal(denied.body.error.code,"PERMISSION_STALE");
});

function assertContractDiagnostic(logs){assert.equal(logs.length,1);assert.equal(logs[0][0],"fulfillment.inventory_contract_mismatch");assert.deepEqual(Object.keys(logs[0][2]).sort(),["code","correlationId","severity"]);assert.equal(logs[0][2].severity,"critical");assert.equal(logs[0][2].code,"INVENTORY_CONTRACT_MISMATCH");}
nativeTest("P1 Reallocate malformed preparation, posted receipts and complete current owner states cause critical503 and whole rollback",async t=>{
 for(const boundary of ["preparation","receipt","current"])await t.test(`${t.name}: ${boundary}`,async t=>{
  const f=await fixture(t),body=reallocationBody(f),before=await facts(f),logs=[];f.service.logger={error:(...entry)=>logs.push(entry)};
  const object=boundary==="receipt"?f.service.inventory:f.service.inventoryLookup,name=boundary==="preparation"?"prepareFulfillmentReallocationInTransaction":boundary==="receipt"?"reallocateFulfillmentBatchInTransaction":"readFulfillmentReallocationStatesInTransaction",original=object[name].bind(object);
  const mutations=boundary==="preparation"?[r=>{r.releaseFacts=[];},r=>{r.releaseFacts[0].skuId="99999";},r=>{r.releaseFacts[0].ownReleaseCredit="6";},r=>{r.payload.lines[0].reservations[0].releases[0].expectedBalanceVersion++;}]:boundary==="receipt"?[r=>{r.lines[0].reservations[0].releases=null;},r=>{r.lines[0].reservations[0].releases[0].releasedQuantity="4";},r=>{r.lines[0].reservations[0].releases[0].balanceVersion++;},r=>{r.lines[0].reservations[0].allocations[0].inventoryAllocationId=r.lines[0].reservations[0].releases[0].inventoryAllocationId;}]:[r=>{r.allocations.pop();},r=>{r.allocations[1]=r.allocations[0];},r=>{r.allocations[0].warehouseId="99999";},r=>{r.allocations[0].outstandingQuantity="1";},r=>{r.allocations[0].version++;},r=>{r.allocations[0].balanceVersion--;}];
  for(const mutate of mutations){logs.length=0;object[name]=async(...args)=>{const result=structuredClone(await original(...args));mutate(result);return result;};await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE"});assert.deepEqual(await facts(f),before);assertContractDiagnostic(logs);}
 });
});
nativeTest("P1 Reallocate actual post-write owner proof rejection is critical503 and restores every table",async t=>{
 const f=await fixture(t),body=reallocationBody(f),before=await facts(f),logs=[];f.service.logger={error:(...entry)=>logs.push(entry)};
 const lookup=f.service.inventoryLookup,original=lookup.readFulfillmentReallocationStatesInTransaction.bind(lookup);let actualReaderRejected=false;
 lookup.readFulfillmentReallocationStatesInTransaction=async(tx,query)=>{
  // Corrupt the completed member's persisted proof after real posting, rather than mutating its returned DTO.
  const [changed]=await tx.execute("UPDATE inventory_operation_requests SET result_summary=JSON_OBJECT() WHERE source_module='FULFILLMENT' AND source_document_type='PICK' AND source_document_id=? AND source_event_id=? AND result_type='FULFILLMENT_REALLOCATE_MEMBER'",[f.created.outcome.id,body.eventId]);assert.equal(changed.affectedRows,1);
  try{return await original(tx,query);}catch(error){assert.equal(error.code,"ALLOCATION_STATE_CONFLICT");actualReaderRejected=true;throw error;}
 };
 await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE"});assert.equal(actualReaderRejected,true);assert.deepEqual(await facts(f),before);assertContractDiagnostic(logs);
});
nativeTest("P1 Reallocate post-write permission rejection keeps its original error and rolls back without a contract diagnostic",async t=>{
 const f=await fixture(t),body=reallocationBody(f),before=await facts(f),logs=[];f.service.logger={error:(...entry)=>logs.push(entry)};
 const lookup=f.service.inventoryLookup,original=lookup.readFulfillmentReallocationStatesInTransaction.bind(lookup);
 lookup.readFulfillmentReallocationStatesInTransaction=async(tx,query)=>{
  await tx.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='fulfillment.operation'",[f.roleId]);return original(tx,query);
 };
 await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"PERMISSION_STALE"});assert.deepEqual(await facts(f),before);assert.equal(logs.length,0);
 assert.equal(Number((await f.db.query("SELECT COUNT(*) AS n FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='fulfillment.operation'",[f.roleId]))[0][0].n),1);
});
nativeTest("P1 Reallocate concurrent different events produce one complete result and no losing effects",async t=>{
 const f=await fixture(t),first=reallocationBody(f),second={...structuredClone(first),eventId:randomUUID()},original=f.service.inventoryLookup.prepareFulfillmentReallocationInTransaction.bind(f.service.inventoryLookup);let ready=0,release;const barrier=new Promise(resolve=>{release=resolve;});
 f.service.inventoryLookup.prepareFulfillmentReallocationInTransaction=async(...args)=>{const result=await original(...args);if(++ready===2)release();await barrier;return result;};
 const results=await Promise.allSettled([first,second].map(body=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body))));
 assert.equal(results.filter(result=>result.status==="fulfilled").length,1,JSON.stringify(results.map(result=>({status:result.status,code:result.reason?.code,causeCode:result.reason?.cause?.code}))));const rejected=results.find(result=>result.status==="rejected");assert.ok(["VERSION_CONFLICT","ALLOCATION_CANDIDATE_CHANGED","CONCURRENT_OPERATION"].includes(rejected.reason.code),JSON.stringify({code:rejected.reason.code,causeCode:rejected.reason.cause?.code}));
 const [rows]=await f.db.query("SELECT status,released_base_quantity FROM fulfillment_allocations ORDER BY id");assert.deepEqual(rows.map(row=>[row.status,String(row.released_base_quantity)]),[["RELEASED","5"],["ACTIVE","0"]]);assert.equal(Number((await f.db.query("SELECT COUNT(*) AS n FROM fulfillment_operation_requests WHERE operation_type='REALLOCATE'"))[0][0].n),1);
});
nativeTest("P1 Reallocate postcommit inquiry failure preserves success and old-event replay after a later reallocation",async t=>{
 const f=await fixture(t),body=reallocationBody(f),original=f.service.inquiry.detail.bind(f.service.inquiry),logs=[];f.service.logger={error:(...entry)=>logs.push(entry)};f.service.inquiry.detail=async()=>{throw new Error("Synthetic postcommit inquiry failure");};
 await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE"});assert.equal(logs.length,1);assert.equal(logs[0][0],"fulfillment.reallocate.projection_unavailable");f.service.inquiry.detail=original;
 const recovered=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(recovered.outcome.version,3);const later=await f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f,recovered,["A"],[4,1])));assert.equal(later.outcome.version,4);
 const before=await facts(f),replayed=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(replayed.outcome.version,3);assert.equal(replayed.fulfillment.version,4);assert.deepEqual(await facts(f),before);
});
nativeTest("P1 Reallocate fresh FEFO specialist permission is mandatory and cannot be replaced by a reason",async t=>{
 for(const allowed of [false,true])await t.test(`${t.name}: ${allowed}`,async t=>{
  const f=await fixture(t,{expiry:true,fefoPermission:allowed}),body=reallocationBody(f,f.allocated,["B"],[2,1],"Choose alternate expiry lot"),before=await facts(f);
  if(allowed){const result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(result.outcome.version,3);const [rows]=await f.db.query("SELECT selection_strategy,is_sequence_override,override_reason FROM fulfillment_allocations WHERE status='ACTIVE'");assert.deepEqual(rows.map(row=>[row.selection_strategy,Number(row.is_sequence_override),row.override_reason]),[["FEFO",1,body.lines[0].overrideReason]]);}else{await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"FEFO_OVERRIDE_DENIED"});assert.deepEqual(await facts(f),before);}
 });
});
nativeTest("P1 Reallocate can release an expired or inactive old bucket without making it newly eligible",async t=>{
 for(const stale of ["expired","inactive"])await t.test(stale,async t=>{
  const f=await fixture(t,{expiry:true});if(stale==="expired")await f.db.execute("UPDATE inventory_lots SET expiry_date='2023-11-13' WHERE id=?",[f.lots[0]]);else await f.db.execute("UPDATE inventory_bins SET status='INACTIVE',version=version+1 WHERE id=?",[f.bins[0]]);
  const advisoryBefore=await facts(f),advisory=await f.execute(()=>f.service.reallocationCandidates(f.created.outcome.id,{version:2}));assert.equal(advisory.demands[0].candidates.some(row=>row.inventoryBalanceId===String(f.balances[0])),false);assert.equal(advisory.demands[0].candidates[0].inventoryBalanceId,String(f.balances[1]));assert.equal(advisory.demands[0].candidates[0].ownReleaseCredit,"0");assert.equal(advisory.demands[0].candidates[0].recommendedQuantity,"5");assert.deepEqual(await facts(f),advisoryBefore);
  const before=await facts(f);await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f))));assert.deepEqual(await facts(f),before);
  const result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f,f.allocated,["B"],[2,1])));assert.equal(result.outcome.version,3);assert.equal(result.fulfillment.allocations.items.find(row=>row.status==="ACTIVE").inventoryBalanceId,String(f.balances[1]));
 });
});
nativeTest("P1 Reallocate uses current Reservation minimum life, preserves quantity-neutral CAS and never silently substitutes an ineligible selection",async t=>{
 const f=await fixture(t,{expiry:true,fefoPermission:true});await f.db.execute("UPDATE inventory_reservations SET minimum_remaining_days=30,version=version+1 WHERE id=?",[f.reservationId]);const before=await facts(f);await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f))));assert.deepEqual(await facts(f),before);
 const result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f,f.allocated,["B"],[2,1])));assert.equal(result.outcome.version,3);assert.equal(Number((await f.db.query("SELECT version FROM inventory_reservations WHERE id=?",[f.reservationId]))[0][0].version),4);
});

nativeTest("P1 Reallocate release credit survives candidate pagination beyond100 and preserves actual rank",async t=>{
 const f=await fixture(t);
 for(let index=0;index<105;index++){const code="EARLIER-"+String(index).padStart(3,"0"),bin=await f.s.insert("inventory_bins",{warehouse_id:f.s.warehouseId,bin_code:code,normalized_code:code.toLowerCase(),status:"ACTIVE",created_at:f.s.now,updated_at:f.s.now});await f.s.insert("inventory_stock_balances",{warehouse_id:f.s.warehouseId,bin_id:bin,sku_id:f.s.skuId,stock_status:"AVAILABLE",on_hand_quantity:1,allocated_quantity:0,fifo_anchor_date:"2023-11-01",created_at:f.s.now,updated_at:f.s.now});}
 const body=reallocationBody(f,f.allocated,["A"],[2,1],"Keep the original physical bucket"),result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(result.outcome.version,3);const active=result.fulfillment.allocations.items.find(row=>row.status==="ACTIVE");assert.equal(active.inventoryBalanceId,String(f.balances[0]));assert.equal(Number((await f.db.query("SELECT recommended_rank_snapshot FROM fulfillment_allocations WHERE status='ACTIVE'"))[0][0].recommended_rank_snapshot),106);assert.equal(Number((await f.db.query("SELECT is_sequence_override FROM fulfillment_allocations WHERE status='ACTIVE'"))[0][0].is_sequence_override),1);
});
nativeTest("P1 Reallocate required candidate table and column absence fail503 and recover without caching",async t=>{
 const f=await fixture(t),body=reallocationBody(f),before=await facts(f);
 for(const [remove,restore]of [["RENAME TABLE inventory_bins TO test_missing_inventory_bins","RENAME TABLE test_missing_inventory_bins TO inventory_bins"],["ALTER TABLE inventory_bins RENAME COLUMN bin_code TO test_missing_bin_code","ALTER TABLE inventory_bins RENAME COLUMN test_missing_bin_code TO bin_code"]]){
  await f.db.query(remove);try{await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,body)),{code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE",statusCode:503});}finally{await f.db.query(restore);}assert.deepEqual(await facts(f),before);
 }
 assert.equal((await f.execute(()=>f.service.reallocate(f.created.outcome.id,body))).outcome.version,3);
});
nativeTest("P1 Reallocate independently rejects unknown/incomplete positive own source effects rather than hiding them",async t=>{
 for(const kind of ["incomplete","generic","missingRootProof"])await t.test(kind,async t=>{
  const f=await fixture(t),operation=await f.s.insert("inventory_operation_requests",{command_type:"ALLOCATION_CREATE",source_module:"FULFILLMENT",source_document_type:"PICK",source_document_id:f.created.outcome.id,source_line_id:String(f.claim.id),source_event_id:randomUUID(),request_hash:"b".repeat(64),actor_label:f.label,created_at:f.s.now,...(kind==="incomplete"?{}:{completed_at:f.s.now,result_type:kind==="generic"?"ALLOCATION":"FULFILLMENT_ALLOCATE_MEMBER",result_id:String(f.claim.id),result_summary:JSON.stringify({})})});
  await f.s.insert("inventory_allocations",{create_operation_id:operation,reservation_id:f.reservationId,stock_balance_id:f.balances[1],allocated_quantity:1,outstanding_quantity:1,selection_strategy:"FIFO",is_sequence_override:0,recommended_rank_snapshot:1,override_reason:"",status:"ACTIVE",created_at:f.s.now,updated_at:f.s.now});const before=await facts(f);await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f))),{code:"ALLOCATION_STATE_CONFLICT"});assert.deepEqual(await facts(f),before);
 });
});
nativeTest("P1 Reallocate never credits another Fulfillment's real Allocation on a shared Reservation",async t=>{
 const f=await fixture(t,{reservationBase:10}),other=await f.create(f.body("1")),otherLine=Number(other.fulfillment.lines[0].id),otherAllocated=await f.execute(()=>f.service.allocate(other.outcome.id,{eventId:randomUUID(),version:1,lines:[{fulfillmentLineId:otherLine,allocations:[{inventoryReservationId:Number(f.reservationId),inventoryBalanceId:Number(f.balances[1]),balanceVersion:1,baseQuantity:"1"}],overrideReason:""}]})),foreign=(await f.db.query("SELECT * FROM inventory_allocations WHERE id=?",[otherAllocated.fulfillment.allocations.items[0].inventoryAllocationId]))[0][0],before=await facts(f);
 await assert.rejects(()=>f.execute(()=>f.service.reallocate(f.created.outcome.id,reallocationBody(f,f.allocated,["B"],[2,2],"Move to alternate stock"))),{code:"ALLOCATION_INSUFFICIENT"});assert.deepEqual(await facts(f),before);
 const body=reallocationBody(f,f.allocated,["A"],[2,2],"Use remaining mixed stock");body.lines[0].allocations[0].baseQuantity="1";body.lines[0].allocations.push({inventoryReservationId:Number(f.reservationId),inventoryBalanceId:Number(f.balances[1]),balanceVersion:2,baseQuantity:"4"});const result=await f.execute(()=>f.service.reallocate(f.created.outcome.id,body));assert.equal(result.outcome.version,3);assert.deepEqual((await f.db.query("SELECT * FROM inventory_allocations WHERE id=?",[foreign.id]))[0][0],foreign);assert.equal((await f.db.query("SELECT version FROM fulfillments WHERE id=?",[other.outcome.id]))[0][0].version,2);
});
nativeTest("P1 full5000-member Reallocate retains20s and restores the final projection batch before same-event recovery",{timeout:120000},async t=>{
 const f=await p1Fixture(t),profile=capacityDiagnostics(t,f.database),{seedMaxClaimOrder}=await import("../fulfillment/p1CapacityFixture.js"),sources=await seedMaxClaimOrder(f);f.database.config={...f.database.config,transactionTimeoutMs:20000};
 const created=await profile.phase("CREATE",()=>f.create({...f.body(),lines:sources.map(line=>({salesOrderLineId:line.id,plannedBaseQuantity:"50"}))})),bin=await f.s.insert("inventory_bins",{warehouse_id:f.s.warehouseId,bin_code:"REALLOCATE-CAPACITY",normalized_code:"reallocate-capacity",status:"ACTIVE",created_at:f.s.now,updated_at:f.s.now}),balances=new Map();
 for(const source of sources)balances.set(String(source.sku),await f.s.insert("inventory_stock_balances",{warehouse_id:f.s.warehouseId,bin_id:bin,sku_id:source.sku,stock_status:"AVAILABLE",on_hand_quantity:50,allocated_quantity:0,fifo_anchor_date:"2023-11-13",created_at:f.s.now,updated_at:f.s.now}));
 const [members]=await f.db.query("SELECT c.inventory_reservation_id,c.fulfillment_line_id,l.sku_id FROM fulfillment_line_reservation_claims c JOIN fulfillment_lines l ON l.id=c.fulfillment_line_id WHERE c.fulfillment_id=? ORDER BY c.fulfillment_line_id,c.inventory_reservation_id",[created.outcome.id]),grouped=new Map();
 for(const member of members){const id=Number(member.fulfillment_line_id);if(!grouped.has(id))grouped.set(id,{fulfillmentLineId:id,overrideReason:"",allocations:[]});grouped.get(id).allocations.push({inventoryReservationId:Number(member.inventory_reservation_id),inventoryBalanceId:Number(balances.get(String(member.sku_id))),balanceVersion:1,baseQuantity:"1"});}
 const service=new FulfillmentAllocationService({database:f.database,time:{...f.time,fileDate:()=>"2023-11-14"},logger:{error(){}}});for(const [object,method,label]of [[service.inventoryLookup,"prepareFulfillmentAllocationInTransaction","allocatePrepare"],[service.inventory,"claimFulfillmentBatchInTransaction","preclaim"],[service.inventory,"allocateForFulfillmentBatchInTransaction","allocatePost"]])profile.provider(object,method,label);await f.execute(()=>profile.phase("ALLOCATE_SETUP",()=>service.allocate(created.outcome.id,{eventId:randomUUID(),version:1,lines:[...grouped.values()]})));
 const [old]=await f.db.query("SELECT * FROM fulfillment_allocations WHERE fulfillment_id=? ORDER BY id",[created.outcome.id]),body={eventId:randomUUID(),version:2,lines:[...grouped.values()].map(line=>({...line,allocations:line.allocations.map(leg=>({...leg,balanceVersion:51})),releases:old.filter(row=>Number(row.fulfillment_line_id)===line.fulfillmentLineId).map(row=>({fulfillmentAllocationId:Number(row.id),inventoryAllocationVersion:Number(row.inventory_version)}))}))},metrics={queries:0,executes:0,projectionBatches:0},stages={};
 for(const [object,name,label]of [[service.inventoryLookup,"prepareFulfillmentReallocationInTransaction","prepare"],[service.inventory,"reallocateFulfillmentBatchInTransaction","inventoryPost"],[service.inventoryLookup,"readFulfillmentReallocationStatesInTransaction","ownerCurrentProof"]]){profile.provider(object,name,label);const original=object[name].bind(object);object[name]=async(...args)=>{const start=performance.now();try{return await original(...args);}finally{stages[label]=(stages[label]??0)+performance.now()-start;}};}
 if(process.env.FULFILLMENT_CALLER_DIAGNOSTICS==="1")callerDiagnostics(t,f.database,tx=>profile.transactionInfo(tx)).inventory(service.inventory,"reallocateFulfillmentBatchInTransaction");
 if(process.env.FULFILLMENT_SQL_DIAGNOSTICS==="1")await releaseSqlDiagnostics(t,f.database,tx=>profile.transactionInfo(tx),f.f.name);
 const original=f.database.withTransaction.bind(f.database);f.database.withTransaction=(work,options)=>original(async(tx,...context)=>{for(const key of ["query","execute"]){const method=tx[key].bind(tx);tx[key]=(...args)=>{metrics[key==="query"?"queries":"executes"]++;if(args[0].startsWith("INSERT INTO fulfillment_allocations ("))metrics.projectionBatches++;return method(...args);};}return work(tx,...context);},options);
 const before=await facts(f),last=Math.max(...members.map(row=>Number(row.inventory_reservation_id)));assert.ok(Number.isSafeInteger(last));await f.db.query(`CREATE TRIGGER test_final_reallocate_projection_batch BEFORE INSERT ON fulfillment_allocations FOR EACH ROW BEGIN IF NEW.inventory_reservation_id=${last} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic final Reallocate projection failure'; END IF; END`);await assert.rejects(()=>f.execute(()=>profile.phase("REALLOCATE_ROLLBACK",()=>service.reallocate(created.outcome.id,body))),error=>isInjectedCapacityFailure(error,"Synthetic final Reallocate projection failure"));assert.equal(metrics.projectionBatches,50);assert.deepEqual(await facts(f),before);await f.db.query("DROP TRIGGER test_final_reallocate_projection_batch");for(const key of Object.keys(metrics))metrics[key]=0;for(const key of Object.keys(stages))delete stages[key];
 const start=performance.now(),result=await f.execute(()=>profile.phase("REALLOCATE",()=>service.reallocate(created.outcome.id,body))),elapsedMs=performance.now()-start;assert.equal(result.outcome.version,3);assert.ok(result.fulfillment.lines.every(line=>line.allocatedBaseQuantity==="100"));assert.ok(elapsedMs<20000,JSON.stringify({elapsedMs,stages,metrics}));
 const [[totals]]=await f.db.query("SELECT COUNT(*) AS n,SUM(released_base_quantity) AS released,SUM(allocated_base_quantity-released_base_quantity) AS live FROM fulfillment_allocations WHERE fulfillment_id=?",[created.outcome.id]);assert.deepEqual(Object.values(totals).map(Number),[10000,5000,5000]);const [[reservations]]=await f.db.query("SELECT SUM(outstanding_quantity) AS outstanding,SUM(consumed_quantity) AS consumed,SUM(released_quantity) AS released,MIN(version) AS minVersion,MAX(version) AS maxVersion FROM inventory_reservations");assert.deepEqual(Object.values(reservations).map(Number),[5000,0,0,3,3]);assert.equal(f.database.config.transactionTimeoutMs,20000);
 t.diagnostic(JSON.stringify({scenario:"full-P1-Reallocate100SKU-lines/50Reservations-per-line/5000old+5000new",elapsedMs,stages,metrics,transactionTimeoutMs:20000,singleLocalSample:true}));
});

for (const mode of ["normal", "FIFO", "FEFO"]) {
  nativeTest("B6 FR-024 SEC-012 Reallocate traces recommendation, choice and owner result for " + mode, async t => {
    const expiry = mode === "FEFO", override = mode !== "normal";
    const f = await fixture(t, { expiry, fefoPermission: expiry });
    const reason = override ? "Choose alternate stock for dispatch" : "";
    const body = reallocationBody(f, f.allocated, [override ? "B" : "A"], [2, 1], reason);
    const result = await f.execute(() => f.service.reallocate(f.created.outcome.id, body));
    assert.equal(result.outcome.status, "PICKING");
    const [rows] = await f.db.query(
      "SELECT a.*, i.create_operation_id, o.source_event_id, o.source_document_id, o.command_type, o.completed_at " +
      "FROM fulfillment_allocations a JOIN inventory_allocations i ON i.id=a.inventory_allocation_id " +
      "JOIN inventory_operation_requests o ON o.id=i.create_operation_id WHERE a.status='ACTIVE' AND i.stock_balance_id=a.inventory_balance_id"
    );
    assert.equal(rows.length, 1);
    const [leg] = rows;
    assert.equal(leg.source_event_id, body.eventId);
    assert.equal(leg.source_document_id, f.created.outcome.id);
    assert.equal(leg.command_type, "ALLOCATION_REALLOCATE");
    assert.ok(Number(leg.create_operation_id) > 0 && Number(leg.completed_at) > 0);
    assert.equal(String(leg.inventory_balance_id), String(f.balances[Number(override)]));
    assert.equal(leg.override_reason, reason);
    assert.equal(Boolean(leg.is_sequence_override), override);
    const decode = value => typeof value === "string" ? JSON.parse(value) : value;
    if (override) {
      assert.equal(decode(leg.recommended_summary).recommendedBalanceId, String(f.balances[0]));
    } else {
      assert.equal(Number(leg.recommended_rank_snapshot), 1);
      assert.equal(leg.recommended_summary, null);
    }
    const [audits] = await f.db.query(
      "SELECT a.*, o.status FROM fulfillment_audit_logs a JOIN fulfillment_operation_requests o " +
      "ON o.event_id=a.event_id AND o.correlation_id=a.correlation_id AND o.target_id=a.target_id WHERE a.event_id=? ORDER BY a.action", [body.eventId]
    );
    assert.deepEqual(audits.map(row => row.action), override ? ["REALLOCATE", "SEQUENCE_OVERRIDE"] : ["REALLOCATE"]);
    for (const row of audits) {
      assert.equal(String(row.target_id), f.created.outcome.id);
      assert.equal(Number(row.actor_user_id), f.userId);
      assert.equal(Number(row.occurred_at), f.time.nowMs());
      assert.ok(row.correlation_id);
      assert.equal(row.status, "SUCCEEDED");
    }
    if (override) {
      const before = decode(audits[1].before_summary), after = decode(audits[1].after_summary);
      assert.equal(before.inventoryBalanceId, String(f.balances[0]));
      assert.equal(before.selectionStrategy, mode);
      assert.equal(after.inventoryBalanceId, String(f.balances[1]));
      assert.equal(after.inventoryAllocationId, String(leg.inventory_allocation_id));
      assert.equal(after.allocatedQuantity, "5");
      assert.equal(after.selectionStrategy, mode);
    }
  });
}
