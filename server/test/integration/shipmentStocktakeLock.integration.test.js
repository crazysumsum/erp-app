import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { up as createStocktakes } from "../../database/migrations/0065_create_inventory_stocktakes.js";
import { up as createIssues } from "../../database/migrations/0097_create_shipment_issues_and_reversals.js";
import { shipmentDraftFixture } from "../fulfillment/p1CancellationFixture.js";
import { ownerQuantities, startP1Http } from "../fulfillment/p1Fixture.js";

const nativeTest=process.env.DB_INTEGRATION_TESTS==="1"?test:test.skip;

async function lockPickedBin(f) {
 await createStocktakes(f.db);
 const operation=await f.s.insert("inventory_operation_requests",{
  source_module:"INVENTORY", source_document_type:"STOCKTAKE", source_document_id:"ST-201",
  source_event_id:randomUUID(), request_hash:"b".repeat(64), command_type:"STOCKTAKE_CREATE",
  actor_label:f.label, created_at:f.s.now
 });
 const stocktake=await f.s.insert("inventory_stocktakes",{
  stocktake_number:"ST-201", warehouse_id:f.s.warehouseId, status:"COUNTING",
  create_operation_id:operation, version:2, created_at:f.s.now, updated_at:f.s.now
 });
 const scope=await f.s.insert("inventory_stocktake_bins",{
  stocktake_id:stocktake, bin_id:f.bin, bin_code_snapshot:"CANCEL-HISTORY", created_at:f.s.now
 });
 await f.s.insert("inventory_bin_locks",{
  stocktake_id:stocktake, stocktake_bin_id:scope, bin_id:f.bin, lock_type:"STOCKTAKE", locked_at:f.s.now
 });
}

nativeTest("Shipment stocktake rejection discloses only to current Inventory viewers and never replays a stocktake number",async t=>{
 for(const visible of [true,false]) {
  await t.test(visible?"Inventory viewer":"Fulfillment only",async scenario=>{
   const f=await shipmentDraftFixture(scenario,{picked:"5"});
   await createIssues(f.db);
   const draft=await f.create(f.body());
   await lockPickedBin(f);
   if(visible){
    const [[existing]]=await f.db.query("SELECT id FROM permissions WHERE name='inventory.view'");
    const permission=existing?.id??await f.s.insert("permissions",{name:"inventory.view",created_at:f.s.now});
    await f.db.execute("INSERT INTO role_permissions (role_id,permission_id) VALUES (?,?)",[f.roleId,permission]);
    f.claims.permissions.push("inventory.view");
   }
   const request=await startP1Http(scenario,f);
   const inventoryBefore=await ownerQuantities(f);
   const shipmentId=draft.outcome.id, eventId=randomUUID(),path=`/api/v1/shipments/${shipmentId}/confirm`;
   const body={eventId,version:1}, options={key:eventId};
   const first=await request("POST",path,body,options);
   assert.equal(first.status,409,JSON.stringify(first.body));
   assert.equal(first.body.error.code,"FULFILLMENT_STATE_CONFLICT");
   const details=first.body.error.details;
   assert.deepEqual(details.stocktakeLock,visible?{binCode:"CANCEL-HISTORY",count:1,stocktakeNumber:"ST-201"}:undefined);
   assert.equal(details.cause,"STOCKTAKE_LOCK");
   assert.equal(details.binCode,"CANCEL-HISTORY");

   const durable={cause:"STOCKTAKE_LOCK",binCode:"CANCEL-HISTORY",correlationId:details.correlationId,statusUrl:details.statusUrl};
   const [[stored]]=await f.db.query("SELECT public_error_details FROM fulfillment_operation_requests WHERE event_id=?",[eventId]);
   assert.deepEqual(typeof stored.public_error_details==="string"?JSON.parse(stored.public_error_details):stored.public_error_details,durable);
   const replay=await request("POST",path,body,options);
   assert.equal(replay.status,409);
   assert.deepEqual(replay.body.error.details,durable);
   const status=await request("GET",details.statusUrl);
   assert.equal(status.status,200);
   assert.equal(status.body.data.status,"FAILED");
   assert.deepEqual(status.body.data.publicErrorDetails,durable);
   const [[shipment]]=await f.db.query("SELECT status,version FROM shipments WHERE id=?",[shipmentId]);
   assert.deepEqual(shipment,{status:"DRAFT",version:3});
   const [[issues]]=await f.db.query("SELECT COUNT(*) AS total FROM shipment_issue_details WHERE shipment_id=?",[shipmentId]);
   assert.equal(Number(issues.total),0);
   assert.deepEqual(await ownerQuantities(f),inventoryBefore);
  });
 }
});
