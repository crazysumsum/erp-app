import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyLegacyFulfillmentMigrations} from '../fulfillment/applyLegacyFulfillmentMigrations.js';
import {shipmentDraftFixture} from '../fulfillment/p1CancellationFixture.js';
import {ShipmentConfirmationService} from '../../src/modules/fulfillment/ShipmentConfirmationService.js';
import {createApplication} from '../../src/framework/application/createApplication.js';
import {defaultConfigurationSource} from '../../src/framework/configuration/applicationConfiguration.js';
import {InventoryFulfillmentService} from '../../src/modules/inventory/InventoryFulfillmentService.js';
import {inventoryError} from '../../src/modules/inventory/inventoryErrors.js';

const nativeTest=process.env.DB_INTEGRATION_TESTS==='1'?test:test.skip;

nativeTest('RECOVERY-COST-SOURCE: missing Inventory cost ends the original event after rollback', async t => {
 const f = await shipmentDraftFixture(t);
 const draft = await f.create(f.body());
 const eventId = randomUUID();
 const confirmation = new ShipmentConfirmationService(f.options);
 const started = await f.execute(() => confirmation.startConfirmation(draft.outcome.id, {eventId,version:1}));
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?', [eventId]);

 // Inject the producer's typed rejection at the owner boundary. Keep the real Recovery, rollback and both owner outcome readers.
 const issue = t.mock.method(InventoryFulfillmentService.prototype, 'postFulfillmentIssueBatchInTransaction', async () => {
  throw inventoryError('INVENTORY_COST_SOURCE_MISSING', {sourceLineId:'fixture-private-context'});
 });
 const messages = [];
 const logger = {debug(){},info(){},warn(){},error(event,message,context){messages.push({event,message,context});}};
 const source = defaultConfigurationSource();
 const app = await createApplication({logger,configurationSource:{
  ...source,application:{...source.application,port:0},
  database:{...source.database,...f.f.connectionOptions,database:f.f.name},
  scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,
   'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},
   'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},
   'fulfillment.confirmationRecovery':{intervalMs:300000}}}
 }});
 const previousShutdown = f.f.cleanup.shutdown;
 f.f.cleanup.shutdown = async () => {
  try { await app.shutdown('private_missing_cost_recovery_complete'); }
  finally { await previousShutdown?.(); }
 };
 await app.start();
 const scheduler = app.services.require('scheduler');
 await scheduler.execute(scheduler.jobs.get('fulfillment.confirmationRecovery'));

 assert.equal(issue.mock.callCount(),1);
 const operation = await f.execute(() => confirmation.transactions.withTransaction(
  tx => confirmation.operations.getForActorInTransaction(tx,eventId)
 ));
 assert.equal(operation.status,'FAILED');
 assert.equal(operation.publicErrorCode,'INVENTORY_COST_SOURCE_MISSING');
 assert.equal(operation.correlationId,started.correlationId);
 await assert.rejects(f.execute(() => confirmation.startConfirmation(draft.outcome.id,{eventId,version:1})),
  {code:'INVENTORY_COST_SOURCE_MISSING',statusCode:409});

 const [[shipment]] = await f.db.query('SELECT status,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);
 assert.deepEqual({...shipment},{status:'DRAFT',confirmation_event_id:null});
 const [[effects]] = await f.db.query(`SELECT
  (SELECT COUNT(*) FROM shipment_issue_details WHERE shipment_id=?) AS issues,
  (SELECT COUNT(*) FROM inventory_operation_requests WHERE source_event_id=?) AS inventory_operations,
  (SELECT COUNT(*) FROM sales_operation_requests WHERE event_id=?) AS sales_operations`,[draft.outcome.id,eventId,eventId]);
 assert.deepEqual(Object.values(effects).map(Number),[0,0,0]);
 assert.deepEqual(messages.filter(row => row.event === 'fulfillment.confirmation_recovery_phase_b_failed'),[{
  event:'fulfillment.confirmation_recovery_phase_b_failed',message:'Shipment confirmation recovery attempt failed',
  context:{code:'INVENTORY_COST_SOURCE_MISSING',correlationId:started.correlationId}
 }]);
});
