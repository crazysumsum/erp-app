import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { startP1Http } from "../fulfillment/p1Fixture.js";
import { up as shipmentIssuesUp } from "../../database/migrations/0097_create_shipment_issues_and_reversals.js";
import {cancellationFixture,cancellationFacts} from "../fulfillment/p1CancellationFixture.js";
import {FulfillmentPrintService} from "../../src/modules/fulfillment/FulfillmentPrintService.js";
import {up as historyUp} from "../../database/migrations/0104_preserve_cancelled_fulfillment_pick_history.js";
const nativeTest=process.env.DB_INTEGRATION_TESTS==="1"?test:test.skip;
async function fixture(t,options={picked:null}){const f=await cancellationFixture(t,options);await historyUp(f.db);f.database.config={...f.database.config,transactionTimeoutMs:20000};const logs=[],print=new FulfillmentPrintService({...f.options,logger:{error(...args){logs.push(args);}}});return {...f,print,logs,read:()=>f.execute(()=>print.pickList(f.created.outcome.id))};}
nativeTest("Pick List uses saved snapshots and current work with PRINT audit only, including view-only authority",async t=>{
 const f=await fixture(t),before=await cancellationFacts(f),first=await f.read();assert.equal(first.status,"PICKING");assert.equal(first.isPickingInstruction,true);assert.equal(first.rows.length,1);assert.equal(first.rows[0].baseQuantity,"5");assert.equal(first.lines[0].plannedBaseQuantity,"5");assert.doesNotMatch(JSON.stringify(first),/price|tax|bank|cost|address|inventoryBalanceId/u);
 const after=await cancellationFacts(f);for(const table of Object.keys(before).filter(name=>name!=="fulfillment_audit_logs"))assert.deepEqual(after[table],before[table]);assert.equal(after.fulfillment_audit_logs.length,before.fulfillment_audit_logs.length+1);const audit=after.fulfillment_audit_logs.at(-1);assert.equal(audit.action,"PRINT");assert.equal(audit.event_id,null);assert.equal(JSON.parse(typeof audit.after_summary==="string"?audit.after_summary:JSON.stringify(audit.after_summary)).version,2);
 await f.db.execute("UPDATE item_skus SET sku_name='Changed master',status='archived',inventory_tracked=0 WHERE id=?",[f.s.skuId]);await f.db.execute("UPDATE customers SET legal_name='Changed customer master' WHERE id=?",[f.s.customerId]);await f.db.execute("UPDATE inventory_warehouses SET warehouse_name='Changed warehouse master' WHERE id=?",[f.s.warehouseId]);const second=await f.read();assert.deepEqual(second,first);
 await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name IN ('fulfillment.operation','fulfillment.reverse')",[f.roleId]);f.claims.permissions=["fulfillment.view"];assert.equal((await f.read()).id,first.id);const count=(await cancellationFacts(f)).fulfillment_audit_logs.length;await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='fulfillment.view'",[f.roleId]);await assert.rejects(()=>f.read(),error=>["PERMISSION_STALE","FULFILLMENT_PERMISSION_DENIED"].includes(error.code));assert.equal((await cancellationFacts(f)).fulfillment_audit_logs.length,count);
});
nativeTest("Short/Cancelled Pick List retains line history and never resurrects released Bin instructions",async t=>{
 const f=await fixture(t,{picked:"3"}),picked=await f.read();assert.equal(picked.status,"PICKED");assert.equal(picked.isPickingInstruction,false);assert.equal(picked.rows[0].baseQuantity,"3");assert.equal(picked.lines[0].shortBaseQuantity,"2");await f.cancel(f.body());const cancelled=await f.read();assert.equal(cancelled.status,"CANCELLED");assert.equal(cancelled.isPickingInstruction,false);assert.deepEqual(cancelled.rows,[]);assert.equal(cancelled.lines[0].pickedBaseQuantity,"3");assert.equal(cancelled.lines[0].shortBaseQuantity,"2");
});
nativeTest("A failed PRINT audit rolls back without changing any document, original source or Inventory state",async t=>{
 const f=await fixture(t);
 await shipmentIssuesUp(f.db);
 await f.s.insert("customer_address_purposes",{address_id:f.s.addressId,customer_id:f.s.customerId,purpose_code:"shipping",is_default:1,created_at:f.s.now,updated_at:f.s.now});
 const request=await startP1Http(t,f),id=f.created.outcome.id,path=`/api/v1/fulfillments/${id}`,before=await cancellationFacts(f);
 await f.db.query("CREATE TRIGGER test_print_audit_failure BEFORE INSERT ON fulfillment_audit_logs FOR EACH ROW BEGIN IF NEW.action='PRINT' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic PRINT audit failure'; END IF; END");
 try{
  const refusedPrint=await request("GET",path+"/pick-list");assert.equal(refusedPrint.status,500);
  assert.ok(refusedPrint.body.error.code);
  assert.doesNotMatch(JSON.stringify(refusedPrint.body), /SQLSTATE|45000|Synthetic PRINT|fulfillment_audit_logs|INSERT INTO|stack|\.js:\d+|\/Users\/|\/home\/|\/server\/|node_modules/iu);
  assert.deepEqual(await cancellationFacts(f),before);
  const queue=await request("GET","/api/v1/fulfillment-queue");assert.equal(queue.status,200);assert.ok(Array.isArray(queue.body.data.items));
  const allocation=f.allocated.fulfillment.allocations.items[0];
  const picked=await request("POST",path+"/pick-confirm",{
   eventId:randomUUID(),version:2,lines:[{fulfillmentLineId:Number(allocation.fulfillmentLineId),shortPickReason:"",
    allocations:[{fulfillmentAllocationId:Number(allocation.id),inventoryAllocationVersion:allocation.inventoryVersion,pickedBaseQuantity:"5"}]}]
  });
  assert.equal(picked.status,200,JSON.stringify(picked.body));assert.equal(picked.body.data.outcome.status,"PICKED");
  const draft=await request("POST",path+"/shipments/create",{eventId:randomUUID(),shippingAddressId:f.s.addressId,shippingAddressVersion:1});
  assert.equal(draft.status,201,JSON.stringify(draft.body));
  const shipmentId=draft.body.data.outcome.id,eventId=randomUUID(),confirmed=await request("POST",`/api/v1/shipments/${shipmentId}/confirm`,{eventId,version:1});
  assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));assert.equal(confirmed.body.data.outcome,"SHIPPED");
  const [issues]=await f.db.query("SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?",[shipmentId]);
  assert.deepEqual(issues.map(row=>String(row.issued_base_quantity)),["5"]);
  const [[sales]]=await f.db.query("SELECT fulfilled_base_quantity FROM sales_order_lines WHERE id=?",[f.s.lineId]);
  assert.equal(String(sales.fulfilled_base_quantity),"5");
  assert.equal((await request("GET",path+"/pick-list")).status,500,"Print remains unavailable after Confirm");
 }finally{await f.db.query("DROP TRIGGER test_print_audit_failure");}
 assert.equal((await f.read()).rows.length,1);
});
nativeTest("Print rejects an impossible positive projection with one bounded critical503 and no audit",async t=>{
 const f=await fixture(t),before=await cancellationFacts(f),original=f.database.withTransaction.bind(f.database);f.database.withTransaction=(work,options)=>original(async tx=>{const query=tx.query.bind(tx);tx.query=async(sql,values)=>{const result=await query(sql,values);if(sql.includes("FROM fulfillment_allocations")&&sql.includes("LIMIT 5001"))return [result[0].map(row=>({...row,status:"RELEASED"})),result[1]];return result;};return work(tx);},options);
 await assert.rejects(()=>f.read(),{code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE",statusCode:503});assert.deepEqual(await cancellationFacts(f),before);assert.equal(f.logs.length,1);assert.equal(f.logs[0][0],"fulfillment.print.invalid_projection");assert.deepEqual(Object.keys(f.logs[0][2]).sort(),["code","correlationId","severity"]);
});
nativeTest("Print rechecks revoked view authority after waiting and rolls back its audit before returning data",async t=>{
 const f=await fixture(t),before=await cancellationFacts(f);let entered,release;const reached=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;}),original=f.database.withTransaction.bind(f.database);f.database.withTransaction=(work,options)=>original(async tx=>{const execute=tx.execute.bind(tx);tx.execute=async(sql,values)=>{if(sql.includes("'PRINT'")){entered();await gate;}return execute(sql,values);};return work(tx);},options);
 const reading=f.read();reading.catch(()=>{});await reached;try{await f.db.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.name='fulfillment.view'",[f.roleId]);}finally{release();}
 await assert.rejects(reading,error=>["PERMISSION_STALE","FULFILLMENT_PERMISSION_DENIED"].includes(error.code));assert.deepEqual(await cancellationFacts(f),before);assert.equal(f.logs.length,0);
});
