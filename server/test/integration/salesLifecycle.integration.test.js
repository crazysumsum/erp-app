import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createOrder,newOrderInsideInventory,setup,stock } from "../sales/phase2/fixtures.js";
import { SalesOrderLifecycleService } from "../../src/modules/sales/SalesOrderLifecycleService.js";
import { InventoryReservationService } from "../../src/modules/inventory/InventoryReservationService.js";
import { shipmentDraftFixture } from "../fulfillment/p1CancellationFixture.js";
import { ShipmentConfirmationService } from "../../src/modules/fulfillment/ShipmentConfirmationService.js";
import { FulfillmentOpenMatterService } from "../../src/modules/fulfillment/FulfillmentOpenMatterService.js";
import { up as shipmentFactsUp } from "../../database/migrations/0097_create_shipment_issues_and_reversals.js";
import { up as fulfillmentArchivesUp } from "../../database/migrations/0099_create_fulfillment_archives.js";
import { SalesOrderService,readSalesOrderDetail } from "../../src/modules/sales/SalesOrderService.js";
const it=process.env.DB_INTEGRATION_TESTS==="1"?test:test.skip;
const reason="客戶要求調整訂單";
const command=f=>({claims:f.claims,id:f.request.id,input:{eventId:randomUUID(),version:3,reason}});
const lifecycle=(f,options)=>{
 const service=new SalesOrderLifecycleService({...f,services:f.app.services,...options});
 return new Proxy(service,{get(target,key){if(["cancel","withdrawConfirmation","closeRemaining"].includes(key))return request=>f.runAsFixtureRequest(request.claims,()=>target[key](request));return Reflect.get(target,key);}});
};
async function confirm(f,atp=4){await stock(f,atp);const s=f.service(),intent=await s.startConfirmation(f.request);return s.completeConfirmation({eventId:intent.eventId,claims:f.claims,leaseOwner:intent.leaseOwner});}
async function confirmOrder(f,id){return f.runAsFixtureRequest(f.claims,async()=>{const s=f.service(),intent=await s.startConfirmation({claims:f.claims,id,input:{eventId:randomUUID(),version:1}});return s.completeConfirmation({eventId:intent.eventId,claims:f.claims,leaseOwner:intent.leaseOwner});});}
async function anotherOrder(f){const r=await new SalesOrderService(f).create({claims:f.claims,input:{eventId:randomUUID(),customerId:f.customerId,currencyCode:f.currency,fulfillmentWarehouseId:f.warehouseId,orderDate:f.time.fileDate(),lines:[{skuId:f.skuId,skuUomId:f.skuUomId,quantity:"10.000000",unitSellingPrice:"1.0000"}]}});return r.salesOrder.id;}
async function facts(f){const [[order]]=await f.db.query("SELECT status,version,confirmation_event_id,has_backorder FROM sales_orders WHERE id=?",[f.request.id]);const [lines]=await f.db.query("SELECT reserved_outstanding_base_quantity,backordered_base_quantity,fulfilled_base_quantity,cancelled_base_quantity FROM sales_order_lines WHERE sales_order_id=?",[f.request.id]);const [mappings]=await f.db.query("SELECT r.* FROM sales_order_line_reservations r JOIN sales_order_lines l ON l.id=r.sales_order_line_id WHERE l.sales_order_id=?",[f.request.id]);const [reservations]=await f.db.query("SELECT id,version,status,original_quantity,outstanding_quantity,released_quantity FROM inventory_reservations WHERE warehouse_id=?",[f.warehouseId]);const [queue]=await f.db.query("SELECT status,outstanding_base_quantity FROM sales_backorder_entries WHERE sales_order_id=?",[f.request.id]);return {order,lines,mappings,reservations,queue};}
it("TC-028 withdraw releases partial/full/zero commitments, re-fetches current Draft masters and replays once",async t=>{
 for(const atp of [4,10,0])await t.test(`TC-028 withdrawal ATP ${atp}`,async child=>{const f=await setup(child);await confirm(f,atp);await f.db.execute("UPDATE customers SET legal_name='Current customer' WHERE id=?",[f.customerId]);await f.db.execute("UPDATE item_skus SET sku_name='Current SKU' WHERE id=?",[f.skuId]);const req=command(f),s=lifecycle(f),r=await s.withdrawConfirmation(req);assert.equal(r.salesOrder.status,"DRAFT");assert.equal(r.salesOrder.version,4);assert.equal(r.salesOrder.customerName,"Current customer");assert.equal(r.salesOrder.lines[0].skuName,"Current SKU");assert.deepEqual(r.salesOrder.lines.map(l=>[l.reservedBaseQuantity,l.backorderedBaseQuantity,l.fulfilledBaseQuantity,l.cancelledBaseQuantity]),[["0","0","0","0"]]);assert.deepEqual((await s.withdrawConfirmation(req)).operation,r.operation);const state=await facts(f);assert.equal(state.order.confirmation_event_id,null);assert.equal(state.mappings.length,0);assert.equal(state.queue.length,0);assert.equal(state.reservations.length,atp?1:0);assert.ok(state.reservations.every(r=>r.status==="RELEASED"&&r.outstanding_quantity===0));const [[history]]=await f.db.query("SELECT COUNT(*) AS n,MAX(reason) AS reason FROM sales_order_status_history WHERE sales_order_id=? AND action='withdrawn'",[f.request.id]);assert.equal(history.n,1);assert.equal(history.reason,reason);const [[audit]]=await f.db.query("SELECT action,actor_user_id,occurred_at,reason,details FROM sales_audit_logs WHERE event_id=?",[req.input.eventId]);assert.equal(audit.action,"sales_order.withdrawn");assert.equal(audit.actor_user_id,f.userId);assert.ok(audit.occurred_at>0);assert.equal(audit.reason,reason);assert.match(audit.details.commitmentHash,/^[a-f0-9]{64}$/u);});
});
it("TC-030 Draft cancel never calls Inventory/Fulfillment; Confirmed cancel moves reserve+backorder to cancelled",async t=>{
 const f=await setup(t),s=lifecycle(f,{inventory:{releaseSalesBatchInTransaction(){throw Error("Draft must not release");}},fulfillmentGuard:{assertAllowed(){throw Error("Draft must not guard");}}});const req=command(f);req.input.version=1;const result=await s.cancel(req);assert.equal(result.salesOrder.status,"CANCELLED");assert.equal(result.salesOrder.lines[0].cancelledBaseQuantity,"10");
});
it("TC-030 Confirmed cancel moves reserve+backorder to cancelled atomically",async t=>{
 const g=await setup(t);await confirm(g);const r=await lifecycle(g).cancel(command(g));assert.equal(r.salesOrder.status,"CANCELLED");assert.equal(r.salesOrder.lines[0].cancelledBaseQuantity,"10");assert.equal(r.salesOrder.hasBackorder,false);const state=await facts(g);assert.equal(state.queue[0].status,"CANCELLED");assert.equal(state.queue[0].outstanding_base_quantity,0);assert.equal(state.mappings[0].released_base_quantity,4);assert.equal(state.mappings[0].outstanding_base_quantity,0);assert.equal((await g.db.query("SELECT cancel_reason FROM sales_orders WHERE id=?",[g.request.id]))[0][0].cancel_reason,reason);
});
for(const [action,caseId] of [["cancel","TC-029"],["withdrawConfirmation","TC-028"]])it(`${caseId} ${action} missing/tampered Inventory release or required Audit fails with actual complete native rollback`,async t=>{
 const f=await setup(t);await confirm(f);const before=await facts(f),inventory=new InventoryReservationService(f);
 for(const fault of ["missing","tampered","audit"]){const opts=fault==="audit"?{audit:{record:async()=>{throw Error("Audit fault");}}}:{inventory:{releaseSalesBatchInTransaction:async(...args)=>{const r=await inventory.releaseSalesBatchInTransaction(...args);if(fault==="missing")r.results=(async function*(){yield [];})();else{const original=r.results;r.results=(async function*(){for await(const page of original)yield page.map(m=>({...m,version:m.version+1}));})();}return r;}}};const req=command(f);await assert.rejects(()=>lifecycle(f,opts)[action](req));assert.deepEqual(await facts(f),before);assert.equal((await f.db.query("SELECT COUNT(*) AS n FROM sales_operation_requests WHERE event_id=?",[req.input.eventId]))[0][0].n,0);}
});
it("TC-029 real provider OPEN/UNKNOWN and registered unavailable block release before any Inventory call",async t=>{
 const f=await setup(t);await confirm(f);const before=await facts(f);for(const provider of [null,{assertSalesLifecycleAllowedInTransaction:async()=>({status:"OPEN"})},{assertSalesLifecycleAllowedInTransaction:async()=>({status:"UNKNOWN"})}]){const s=lifecycle(f,{services:{names:()=>["fulfillmentOpenMatter"],resolve:async()=>provider},inventory:{releaseSalesBatchInTransaction(){throw Error("release called");}}});await assert.rejects(()=>s.cancel(command(f)),{code:provider?.assertSalesLifecycleAllowedInTransaction&&((await provider.assertSalesLifecycleAllowedInTransaction()).status)==="OPEN"?"OPEN_FULFILLMENT_EXISTS":"SALES_DEPENDENCY_UNAVAILABLE"});assert.deepEqual(await facts(f),before);}
});
it("TC-030 stale version, second event, invalid states and revoked replay leave committed facts intact",async t=>{
 const f=await setup(t);await confirm(f);const before=await facts(f),s=lifecycle(f);await assert.rejects(()=>s.cancel({...command(f),input:{...command(f).input,version:2}}),{code:"VERSION_CONFLICT"});await assert.rejects(()=>s.closeRemaining(command(f)),{code:"SALES_STATE_CONFLICT"});assert.deepEqual(await facts(f),before);const req=command(f);await s.cancel(req);await assert.rejects(()=>s.withdrawConfirmation({...command(f),input:{...command(f).input,version:4}}),{code:"SALES_STATE_CONFLICT"});await f.db.execute("DELETE FROM role_permissions WHERE role_id=?",[f.roleId]);await assert.rejects(()=>s.cancel(req),{code:"PERMISSION_STALE"});
});
it("TC-030 close remaining preserves synthetic existing fulfilled history and cancels only unfulfilled demand",async t=>{
 // Synthetic historical Sales projection; the actual full-P0 provider verifies no owned Fulfillment history.
 const f=await setup(t);await confirm(f,0);await f.db.execute("UPDATE sales_order_lines SET fulfilled_base_quantity=2,backordered_base_quantity=8 WHERE sales_order_id=?",[f.request.id]);await f.db.execute("UPDATE sales_backorder_entries SET outstanding_base_quantity=8 WHERE sales_order_id=?",[f.request.id]);await f.db.execute("UPDATE sales_orders SET status='PARTIALLY_FULFILLED' WHERE id=?",[f.request.id]);const s=lifecycle(f);await assert.rejects(()=>s.cancel(command(f)),{code:"SALES_STATE_CONFLICT"});await assert.rejects(()=>s.withdrawConfirmation(command(f)),{code:"SALES_STATE_CONFLICT"});const r=await s.closeRemaining(command(f));assert.equal(r.salesOrder.status,"CLOSED");assert.equal(r.salesOrder.lines[0].fulfilledBaseQuantity,"2");assert.equal(r.salesOrder.lines[0].cancelledBaseQuantity,"8");assert.equal(r.salesOrder.lines[0].backorderedBaseQuantity,"0");assert.equal(r.salesOrder.lines[0].orderedBaseQuantity,"10");
});
it("TC-029 installed migration history blocks absence exception; original applied history is preserved",async t=>{
 const f=await setup(t);await confirm(f);const name=`migrations/9999_create_fulfillments_${randomUUID()}.js`;let exists=true;t.after(async()=>{if(exists)await f.db.execute("DELETE FROM fr_schema_migrations WHERE name=?",[name]);});await f.db.execute("INSERT INTO fr_schema_migrations (name,applied_at) VALUES (?,CURRENT_TIMESTAMP)",[name]);try{await assert.rejects(()=>lifecycle(f,{services:{names:()=>[],resolve:async()=>null}}).cancel(command(f)),{code:"SALES_DEPENDENCY_UNAVAILABLE"});assert.equal((await facts(f)).order.status,"CONFIRMED");}finally{await f.db.execute("DELETE FROM fr_schema_migrations WHERE name=?",[name]);exists=false;}
});
it("TC-030 close remaining releases outstanding partially consumed native reservation and preserves fulfilled quantity",async t=>{
 const f=await setup(t);await confirm(f);await f.db.execute("UPDATE inventory_reservations SET consumed_quantity=2,outstanding_quantity=2,status='PARTIALLY_CONSUMED',version=2 WHERE warehouse_id=?",[f.warehouseId]);await f.db.execute("UPDATE inventory_stock_controls SET reserved_quantity=2 WHERE warehouse_id=?",[f.warehouseId]);await f.db.execute("UPDATE sales_order_line_reservations SET consumed_base_quantity=2,outstanding_base_quantity=2,status='PARTIALLY_CONSUMED',inventory_version=2 WHERE sales_order_line_id IN (SELECT id FROM sales_order_lines WHERE sales_order_id=?)",[f.request.id]);await f.db.execute("UPDATE sales_order_lines SET reserved_outstanding_base_quantity=2,fulfilled_base_quantity=2 WHERE sales_order_id=?",[f.request.id]);await f.db.execute("UPDATE sales_orders SET status='PARTIALLY_FULFILLED' WHERE id=?",[f.request.id]);const r=await lifecycle(f).closeRemaining(command(f));assert.equal(r.salesOrder.status,"CLOSED");assert.equal(r.salesOrder.lines[0].fulfilledBaseQuantity,"2");assert.equal(r.salesOrder.lines[0].cancelledBaseQuantity,"8");const [[mapping]]=await f.db.query("SELECT consumed_base_quantity,released_base_quantity,outstanding_base_quantity FROM sales_order_line_reservations WHERE sales_order_line_id=?",[r.salesOrder.lines[0].id]);assert.deepEqual(mapping,{consumed_base_quantity:2,released_base_quantity:2,outstanding_base_quantity:0});
});
it("TC-029 real HTTP lifecycle validates strict input, terminal schema, same event replay and freshly revoked access",async t=>{
 const f=await setup(t);await confirm(f);const {url}=await f.app.start(),token=await f.app.services.require("jwt").issue({roles:f.claims.claimedRoles,permissions:f.claims.claimedPermissions},{subject:String(f.userId),version:await f.app.services.require("tokenRevocation").currentVersion(String(f.userId)),authTime:Math.floor(f.now/1000)}),req=command(f);
 const post=body=>fetch(new URL(`/api/v1/sales-orders/${f.request.id}/confirmation/withdraw`,url),{method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json","Idempotency-Key":req.input.eventId},body:JSON.stringify(body)});
 for(const change of [{version:"3"},{reason:"abcd"},{actorId:f.userId}])assert.equal((await post({...req.input,...change})).status,400);
 const response=await post(req.input);const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));assert.equal(result.data.salesOrder.status,"DRAFT");assert.deepEqual((await (await post(req.input)).json()).data,result.data);
 await f.db.execute("DELETE FROM role_permissions WHERE role_id=?",[f.roleId]);assert.equal((await post(req.input)).status,403);
});

it("TC-029 inactive current Customer/SKU do not invent a new withdrawal restriction; Draft names refresh before release",async t=>{
 const f=await setup(t);await confirm(f);await f.db.execute("UPDATE customers SET status='inactive',legal_name='Inactive current customer' WHERE id=?",[f.customerId]);await f.db.execute("UPDATE item_skus SET status='inactive',sku_name='Inactive current SKU' WHERE id=?",[f.skuId]);const r=await lifecycle(f).withdrawConfirmation(command(f));assert.equal(r.salesOrder.status,"DRAFT");assert.equal(r.salesOrder.customerName,"Inactive current customer");assert.equal(r.salesOrder.lines[0].skuName,"Inactive current SKU");assert.equal(r.salesOrder.lines[0].quantity,"10.000000");assert.equal(r.salesOrder.lines[0].orderedBaseQuantity,"10");
});
// §2.8: a release holds its Order's Lines (rank 1) and then enters Inventory (Warehouse X, rank 5); a new Order's header FK check already holds
// the Warehouse share lock, so its first line insert must not wait on the release's Lines. Lifecycle takes no Customer lock: same Customer.
it("TC-021 cancel and withdrawal never deadlock with a new Order in the same Warehouse",async t=>{
 for(const [action,status] of [["cancel","CANCELLED"],["withdrawConfirmation","DRAFT"]])await t.test(`TC-021 ${action}`,async child=>{
  const f=await setup(child);await confirm(f,20);const service=lifecycle(f),probe=newOrderInsideInventory(f,service.inventory,"releaseSalesBatchInTransaction",database=>createOrder(f,database));service.inventory=probe.inventory;
  let result;try{result=await service[action](command(f));}finally{await probe.settle();}
  assert.equal(probe.state.inserted,true,"the new Order's line insert waited on the release's Sales line locks");
  assert.equal(result.salesOrder.status,status);assert.equal((await probe.state.draft).salesOrder.status,"DRAFT");
 });
});
for(const [topup,label] of [[10,"mapping"],[0,"Backorder entry"]])it(`TC-030 cancel holding its Order's Sales locks never blocks another Order's ${label} insert behind the Warehouse lock`,async t=>{
 const f=await setup(t);await confirm(f);const second=await anotherOrder(f),inventory=new InventoryReservationService(f);let other,blocked=false;
 if(topup)await f.db.execute("UPDATE inventory_stock_balances SET on_hand_quantity=on_hand_quantity+?,version=version+1 WHERE warehouse_id=? AND sku_id=?",[topup,f.warehouseId,f.skuId]);
 // Inventory is the cancel's next lock rank: the other Order's confirmation takes the Warehouse lock, then inserts its own mapping or Backorder entry.
 // A Sales lock beyond this Order's own rows makes that insert wait; the cancel's Warehouse request then closes a deadlock cycle.
 const s=lifecycle(f,{inventory:{async releaseSalesBatchInTransaction(...args){other=confirmOrder(f,second);const bound=Promise.withResolvers(),timer=setTimeout(()=>{blocked=true;bound.resolve();},5000);await Promise.race([other.catch(()=>{}),bound.promise]);clearTimeout(timer);return inventory.releaseSalesBatchInTransaction(...args);}}});
 let result;try{result=await s.cancel(command(f));}finally{await other?.catch(()=>{});}
 assert.ok(other,"the cancel never reached Inventory");assert.equal(blocked,false,"the other Order's confirmation waited on the cancel's Sales locks");
 assert.equal((await other).operation.status,"CONFIRMED");assert.equal(result.salesOrder.status,"CANCELLED");
 const order=await readSalesOrderDetail(f.db,second);assert.deepEqual([order.lines[0].reservedBaseQuantity,order.lines[0].backorderedBaseQuantity],topup?["10","0"]:["0","10"]);
});
it("TC-030 HD013 lifecycle RC cancels the current saved Draft rather than the earlier actor-read snapshot",async t=>{
 const f=await setup(t);const s=lifecycle(f),operations=s.order.operations,claim=operations.claim.bind(operations);
 // HD013 explicitly uses RC for lifecycle: a save committed before the Order lock must be visible as current data.
 operations.claim=async(...args)=>{const r=await claim(...args);await f.runAsFixtureRequest(f.claims,()=>new SalesOrderService(f).update({claims:f.claims,id:f.request.id,input:{eventId:randomUUID(),version:1,customerId:f.customerId,currencyCode:f.currency,fulfillmentWarehouseId:f.warehouseId,orderDate:f.time.fileDate(),lines:[{skuId:f.skuId,skuUomId:f.skuUomId,quantity:"7.000000",unitSellingPrice:"1.0000"}]}}));return r;};
 const req=command(f);req.input.version=2;const result=await s.cancel(req);assert.equal(result.salesOrder.status,"CANCELLED");
 const order=await readSalesOrderDetail(f.db,f.request.id);assert.deepEqual([order.status,order.version,order.lines.map(l=>[l.orderedBaseQuantity,l.cancelledBaseQuantity])],["CANCELLED",3,[["7","7"]]]);
});

it("Sales Must cancellation rejects a missing reason and releases reservations once on replay", async t => {
  const f = await setup(t);
  await confirm(f);
  const service = lifecycle(f);
  const request = command(f);
  const { reason: _reason, ...withoutReason } = request.input;
  const before = await facts(f);
  await assert.rejects(() => service.cancel({ ...request, input: withoutReason }), { code: "SALES_INPUT_INVALID" });
  assert.deepEqual(await facts(f), before);

  const cancelled = await service.cancel(request);
  assert.equal(cancelled.salesOrder.status, "CANCELLED");
  assert.equal(cancelled.salesOrder.lines[0].cancelledBaseQuantity, "10");
  const final = await facts(f);
  assert.equal(final.reservations[0].released_quantity, 4);
  assert.equal(final.queue[0].status, "CANCELLED");
  assert.deepEqual(await service.cancel(request), cancelled);
  assert.deepEqual(await facts(f), final);
  const [[audit]] = await f.db.query(
    "SELECT COUNT(*) AS n FROM inventory_audit_logs WHERE correlation_id=? AND action='reservation.release'",
    [request.input.eventId]
  );
  assert.equal(audit.n, 1);
});

it("Sales Must closing a truly partially shipped order preserves snapshots and links one traced release", async t => {
  const f = await shipmentDraftFixture(t);
  const id = f.s.orderId;
  await f.db.execute("UPDATE sales_orders SET sales_order_number='SO-202610-000001' WHERE id=?", [id]);
  await shipmentFactsUp(f.db);
  await fulfillmentArchivesUp(f.db);
  // The fixture starts with five reserved units. Seed one additional unallocated unit before shipping.
  await f.db.execute("UPDATE sales_order_lines SET ordered_quantity=6,ordered_base_quantity=6,backordered_base_quantity=1,line_amount=6 WHERE id=?", [f.s.lineId]);
  await f.db.execute("UPDATE sales_orders SET has_backorder=1,backorder_line_count=1,total_amount=6 WHERE id=?", [f.s.orderId]);
  await f.s.insert("sales_backorder_entries", {
    sales_order_id: id, sales_order_line_id: f.s.lineId, line_no: 1, warehouse_id: f.s.warehouseId,
    sku_id: f.s.skuId, outstanding_base_quantity: 1, status: "OPEN",
    priority_at: f.s.now, next_attempt_at: f.s.now, created_at: f.s.now, updated_at: f.s.now
  });
  const shipment = await f.create(f.body());
  const shipmentService = new ShipmentConfirmationService(f.options);
  const shipEventId = randomUUID();
  const started = await f.execute(() => shipmentService.startConfirmation(shipment.outcome.id, {
    eventId: shipEventId, version: 1
  }));
  await f.execute(() => shipmentService.completeConfirmation(started));

  for (const permission of ["sales.view", "sales.mgmt"]) {
    await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE name=?", [f.roleId, permission]);
  }
  const permissions = [...f.permissions, "sales.view", "sales.mgmt"];
  const claims = { actorId: f.userId, claimedRoles: [f.label], claimedPermissions: permissions };
  const run = work => f.context.storage.run({
    databaseTransaction: null, signal: null, auth: { claims: { ...f.claims, permissions } }
  }, work);
  const provider = new FulfillmentOpenMatterService({ database: f.database });
  const service = new SalesOrderLifecycleService({
    ...f.options, services: { names: () => ["fulfillmentOpenMatter"], resolve: async () => provider }
  });
  const before = await readSalesOrderDetail(f.db, id);
  assert.equal(before.status, "PARTIALLY_FULFILLED");
  assert.equal(before.lines[0].fulfilledBaseQuantity, "3");
  assert.equal(before.lines[0].reservedBaseQuantity, "2");
  assert.equal(before.lines[0].backorderedBaseQuantity, "1");

  const downstream = async () => (await f.db.query(
    "SELECT id,status,confirmation_event_id,sales_order_id FROM shipments WHERE id=?", [shipment.outcome.id]
  ))[0];
  const orders = new SalesOrderService(f.options);
  const line = before.lines[0];
  await assert.rejects(() => run(() => orders.update({ claims, id, input: {
    eventId: randomUUID(), version: before.version, customerId: before.customerId,
    currencyCode: before.currencyCode, fulfillmentWarehouseId: before.fulfillmentWarehouseId,
    orderDate: before.orderDate, lines: [{
      id: line.id, skuId: line.skuId, skuUomId: line.skuUomId, quantity: "8", unitSellingPrice: "3"
    }]
  } })), { code: "SALES_STATE_CONFLICT" });
  assert.deepEqual(await readSalesOrderDetail(f.db, id), before);

  const references = await downstream();
  assert.equal(references.length, 1);
  assert.equal(references[0].confirmation_event_id, shipEventId);
  const eventId = randomUUID();
  const input = { eventId, version: before.version, reason: "Customer accepts partial shipment" };
  const request = { claims, id, input };
  await assert.rejects(() => run(() => service.cancel(request)), { code: "SALES_STATE_CONFLICT" });
  await assert.rejects(() => run(() => service.closeRemaining({ ...request, input: { ...input, reason: "" } })),
    { code: "SALES_INPUT_INVALID" });
  const closed = await run(() => service.closeRemaining(request));
  assert.deepEqual(await run(() => service.closeRemaining(request)), closed);
  assert.equal(closed.salesOrder.status, "CLOSED");
  assert.deepEqual(
    [closed.salesOrder.lines[0].fulfilledBaseQuantity, closed.salesOrder.lines[0].cancelledBaseQuantity,
      closed.salesOrder.lines[0].reservedBaseQuantity, closed.salesOrder.lines[0].backorderedBaseQuantity],
    ["3", "3", "0", "0"]
  );
  assert.deepEqual(await downstream(), references);
  const [[backorder]] = await f.db.query("SELECT status,outstanding_base_quantity FROM sales_backorder_entries WHERE sales_order_id=?", [id]);
  assert.deepEqual(backorder, { status: "CANCELLED", outstanding_base_quantity: 0 });
  for (const key of ["customerId", "customerName", "currencyCode", "fulfillmentWarehouseId", "warehouseName"]) {
    assert.equal(closed.salesOrder[key], before[key], key);
  }
  for (const key of ["skuId", "skuUomId", "skuName", "unitSellingPrice"]) {
    assert.equal(closed.salesOrder.lines[0][key], before.lines[0][key], key);
  }

  const [events] = await f.db.query(
    `SELECT h.actor_user_id,h.occurred_at,h.reason,a.actor_user_id AS audit_actor,a.occurred_at AS audit_at,
       a.reason AS audit_reason,o.closed_at,o.closed_by,i.target_id,i.correlation_id,p.source_document_id,p.source_line_id,
       JSON_UNQUOTE(JSON_EXTRACT(p.result_summary, '$.sourceLineId')) AS sales_line_id
     FROM sales_order_status_history h
     JOIN sales_audit_logs a ON a.event_id=h.event_id AND a.action='sales_order.remaining_closed'
     JOIN sales_orders o ON o.id=h.sales_order_id
     JOIN inventory_audit_logs i ON i.correlation_id=h.event_id AND i.action='reservation.release'
     JOIN inventory_operation_requests p ON p.id=i.operation_request_id AND p.source_event_id=h.event_id
     WHERE h.event_id=? AND h.action='remaining_closed'`, [eventId]
  );
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual([Number(event.actor_user_id), Number(event.audit_actor), Number(event.closed_by)], [f.userId, f.userId, f.userId]);
  assert.ok(Number(event.occurred_at) > 0);
  assert.deepEqual([event.audit_at, event.closed_at], [event.occurred_at, event.occurred_at]);
  assert.deepEqual([event.reason, event.audit_reason], [input.reason, input.reason]);
  assert.equal(event.correlation_id, eventId);
  assert.equal(Number(event.target_id), f.reservationId);
  assert.equal(event.source_document_id, String(id));
  assert.equal(event.source_line_id, `reservation:${f.reservationId}`);
  assert.equal(Number(event.sales_line_id), f.s.lineId);
});
