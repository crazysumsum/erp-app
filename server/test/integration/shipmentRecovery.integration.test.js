// Proposed exact75B functional publication: three cases, four/three/three finite scenarios; no NFR.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import { applyLegacyFulfillmentMigrations } from '../fulfillment/applyLegacyFulfillmentMigrations.js';
import {shipmentDraftFixture} from '../../test/fulfillment/p1CancellationFixture.js';
import {ShipmentConfirmationService} from '../../src/modules/fulfillment/ShipmentConfirmationService.js';
import {createApplication} from '../../src/framework/application/createApplication.js';
import {createMySqlDatabasePool} from '../../src/services/mysqldatabase/connection.js';
import {getTransactionOutcome,getActiveTransactionIsolation} from '../../src/services/mysqldatabase/MySqlDatabaseService.js';
import {defaultConfigurationSource} from '../../src/framework/configuration/applicationConfiguration.js';
import {FulfillmentOperationService} from '../../src/modules/fulfillment/FulfillmentOperationService.js';
const nativeTest=process.env.DB_INTEGRATION_TESTS==='1'?test:test.skip;
async function ownedScenario(t,run){
 const cleanup=[],errors=[];
 try{await run({signal:t.signal,after:close=>cleanup.push(close),diagnostic:value=>t.diagnostic(value)});}catch(error){errors.push(error);}
 // Node same-kind hooks run in registration order; stop each owned app before its fixture hook drops the schema.
 for(const close of cleanup)try{await close();}catch(error){errors.push(error);}
 if(errors.length)throw errors.length===1?errors[0]:new AggregateError(errors,'Recovery scenario and owned cleanup failed');
}
async function confirmationRetryAudits(f,shipmentId,correlationId,count){
 const [rows]=await f.db.query("SELECT * FROM fulfillment_audit_logs WHERE action='RETRY' ORDER BY id");
 assert.equal(rows.length,count);
 for(const row of rows){
  assert.equal(row.target_type,'SHIPMENT');assert.equal(String(row.target_id),shipmentId);
  assert.equal(row.event_id,null);assert.equal(row.correlation_id,correlationId);
  assert.equal(row.actor_user_id,null);assert.equal(row.actor_label,'fulfillment.confirmationRecovery');
  assert.deepEqual(row.after_summary,{shipmentId,status:'IN_PROGRESS',code:'SHIP_RECOVERY_RETRY'});
  assert.ok(Number.isSafeInteger(Number(row.occurred_at))&&Number(row.occurred_at)>0);
 }
 return rows;
}
const nativeDeadlock=(()=>{
// Existing75B native deadlock fixture: exact native victim required; no load or timeout changes.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID(),started=await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);


 let releaseGate,reachGate,scanTransaction=null,scanCommitted=false,prepareTransaction=null,gated=false,takeovers=0,rollbackAcks=0,destroys=0,worker=null,blockerWait=null;
 const gate=new Promise(resolve=>{releaseGate=resolve;}),reached=new Promise(resolve=>{reachGate=resolve;}),executors=new WeakMap(),wrapped=new WeakSet(),faultedTransactions=new WeakSet(),nativeFaults=[],outcomes=[];
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{
  const c=await get();if(wrapped.has(c))return c;wrapped.add(c);const query=c.query.bind(c),execute=c.execute.bind(c),rollback=c.rollback.bind(c),destroy=c.destroy.bind(c);
  c.query=async(sql,values)=>{const text=typeof sql==='string'?sql:sql.sql,tx=executors.get(c);try{
   const result=await query(sql,values);
   if(text.startsWith("SELECT event_id FROM fulfillment_operation_requests WHERE operation_type='SHIP'")&&!scanTransaction){assert.equal(getActiveTransactionIsolation(tx),'READ COMMITTED');scanTransaction=tx;}
   if(scanCommitted&&!gated&&tx!==scanTransaction&&text==='SELECT owner,expires_at FROM fr_job_leases WHERE job_name=? FOR SHARE'&&values?.[0]==='fulfillment.confirmationRecovery'){assert.equal(getTransactionOutcome(scanTransaction)?.state,'COMMITTED');assert.equal(getActiveTransactionIsolation(tx),'READ COMMITTED');gated=true;prepareTransaction=tx;reachGate();await gate;}
   return result;
  }catch(error){if(tx===prepareTransaction&&text==='SELECT * FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE'&&values?.[0]===eventId){faultedTransactions.add(tx);nativeFaults.push({code:error.code,errno:error.errno,sqlState:error.sqlState});}throw error;}};
  c.execute=async(sql,values)=>{const result=await execute(sql,values),text=typeof sql==='string'?sql:sql.sql;if(text.startsWith('UPDATE fulfillment_operation_requests SET lease_owner=?,lease_expires_at=?,attempt_count=attempt_count+1,next_attempt_at=NULL')&&String(values?.[3])===started.operationId&&values?.[4]===eventId){assert.equal(result[0].affectedRows,1);takeovers++;}return result;};
  c.rollback=async()=>{const result=await rollback();if(faultedTransactions.has(executors.get(c)))rollbackAcks++;return result;};c.destroy=()=>{destroys++;return destroy();};return c;
 };return pool;};
 const source=defaultConfigurationSource(),app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});


 const database=app.services.require('mysqldatabase'),originalWithTransaction=database.withTransaction,bound=originalWithTransaction.bind(database);assert.equal(database.config.transactionTimeoutMs,20000);
 database.withTransaction=async(work,options)=>{let actual,error;try{return await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);}catch(cause){error=cause;throw cause;}finally{if(actual===scanTransaction&&getTransactionOutcome(actual)?.state==='COMMITTED')scanCommitted=true;if(actual&&faultedTransactions.has(actual))outcomes.push({state:getTransactionOutcome(actual)?.state,code:error?.code,cause:error?.cause?.code});}};
 let drainPromise;
 function drainOwnedAttempt(){return drainPromise??=(async()=>{releaseGate();const errors=[];try{await f.db.rollback();}catch(error){errors.push(error);try{f.db.destroy();}catch(destroyError){errors.push(destroyError);}}if(blockerWait)await blockerWait;if(worker){const [result]=await Promise.allSettled([worker]);if(result.status==='rejected')errors.push(result.reason);}if(errors.length)throw new AggregateError(errors,'Owned deadlock attempt cleanup failed');})();}
 const previous=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{const errors=[];try{await drainOwnedAttempt();}catch(error){errors.push(error);}database.withTransaction=originalWithTransaction;try{await app.shutdown('private_native_deadlock_recovery_complete');}catch(error){errors.push(error);}finally{try{await previous?.();}catch(error){errors.push(error);}}if(errors.length)throw new AggregateError(errors,'Owned native deadlock runtime cleanup failed');};await app.start();const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');assert.ok(job);for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);
 async function facts(){const out={};for(const table of ['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations','fulfillment_status_history','fulfillment_audit_logs','fulfillment_operation_requests','shipments','shipment_lines','shipment_issue_details','shipment_status_history'])out[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return out;}
 const before=await facts(),[[settings]]=await f.db.query('SELECT @@innodb_deadlock_detect AS enabled');assert.equal(Number(settings.enabled),1);await f.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await f.db.beginTransaction();
 try{
  await f.db.query('SELECT id FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE',[eventId]);await f.db.query('SELECT id FROM shipments WHERE id=? FOR UPDATE',[draft.outcome.id]);
  worker=scheduler.execute(job);await Promise.race([reached,worker.then(()=>{throw new Error('Worker settled before real preparation framework-lock barrier');})]);const signal=scheduler.running.get(job.name).controller.signal;assert.equal(signal.aborted,false);
  blockerWait=f.db.query('SELECT job_name FROM fr_job_leases WHERE job_name=? FOR UPDATE',[job.name]).then(result=>({result}),error=>({error}));releaseGate();const blocker=await blockerWait;await f.db.rollback();assert.equal(blocker.error,undefined,'The original worker, not the blocker, must be the native deadlock victim');await worker;
  assert.deepEqual(nativeFaults,[{code:'ER_LOCK_DEADLOCK',errno:1213,sqlState:'40001'}]);assert.deepEqual(outcomes,[{state:'ROLLED_BACK',code:'DATABASE_OPERATION_FAILED',cause:'ER_LOCK_DEADLOCK'}]);assert.equal(rollbackAcks,1);assert.equal(takeovers,0);assert.equal(destroys,0);assert.equal(signal.aborted,false);assert.equal(scheduler.stats.get(job.name).runs,0);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.stats.get(job.name).timeouts,0);assert.equal(scheduler.running.size,0);assert.deepEqual(await facts(),before);
  await scheduler.execute(job);assert.equal(takeovers,1);assert.equal(nativeFaults.length,1);assert.equal(rollbackAcks,1);assert.equal(scheduler.stats.get(job.name).runs,1);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.stats.get(job.name).timeouts,0);assert.equal(scheduler.running.size,0);
  const after=await facts(),operation=after.fulfillment_operation_requests.find(row=>row.event_id===eventId),shipment=after.shipments.find(row=>String(row.id)===draft.outcome.id),reservation=after.inventory_reservations.find(row=>String(row.id)===String(f.reservationId)),line=after.sales_order_lines.find(row=>String(row.id)===String(f.s.lineId));assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),2);assert.equal(String(operation.initiated_by),String(f.userId));assert.equal(operation.correlation_id,started.correlationId);assert.equal(operation.lease_owner,'');assert.equal(shipment.status,'SHIPPED');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,eventId);assert.equal(after.shipment_issue_details.length,1);assert.equal(String(after.shipment_issue_details[0].issued_base_quantity),'3');assert.equal(String(reservation.consumed_quantity),'3');assert.equal(String(reservation.outstanding_quantity),'2');assert.equal(String(line.fulfilled_base_quantity),'3');assert.equal(String(line.reserved_outstanding_base_quantity),'2');
 }finally{await drainOwnedAttempt();}

};
})();

const nativeLockTimeout=(()=>{
// One small native lock-timeout scenario from approved RECOVERY-LEASE; outside routine CI discovery.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 const started=await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 // A fixture-only clock fence models the crashed worker lease expiring, without waiting or changing the application deadline.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 const tables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations'];
 async function facts(){const result={};for(const table of tables)result[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return result;}
 const before=await facts(),nativeFaults=[];let acknowledgedRootRollbacks=0;
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool),wrapped=new WeakSet();pool.getConnection=async()=>{const c=await get();try{await c.query({sql:'SET SESSION innodb_lock_wait_timeout=1',timeout:5000});}catch(error){c.destroy();throw error;}if(!wrapped.has(c)){wrapped.add(c);let rootFaulted=false;const rollback=c.rollback.bind(c);c.rollback=async()=>{const result=await rollback();if(rootFaulted){acknowledgedRootRollbacks++;rootFaulted=false;}return result;};const execute=c.execute.bind(c);c.execute=async(query,values)=>{try{return await execute(query,values);}catch(error){const sql=typeof query==='string'?query:query.sql;if(sql.includes('INSERT INTO inventory_operation_requests')&&values?.[0]==='FULFILLMENT_BATCH_ISSUE'&&values[1]==='FULFILLMENT'&&values[2]==='SHIPMENT'&&values[3]===draft.outcome.id&&values[4]===''&&values[5]===eventId){rootFaulted=true;nativeFaults.push({code:error.code,errno:error.errno,sqlState:error.sqlState});}throw error;}};}return c;};return pool;};
 const source=defaultConfigurationSource(),app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});
 const previousShutdown=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{try{await app.shutdown('private_native_recovery_complete');}finally{await previousShutdown?.();}};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');
 assert.ok(job,'The approved Fulfillment Confirmation Recovery cluster job must be registered');assert.equal(job.scope,'cluster');
 for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);
 async function takeoverFacts(){
  const tables=['fulfillment_operation_requests','fulfillment_audit_logs','shipments','shipment_status_history','shipment_issue_details'];
  const rows=[];
  for(const table of tables)rows.push((await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0]);
  return rows;
 }
 const beforeAuditFailure=await takeoverFacts();
 await f.db.query("CREATE TRIGGER synthetic_recovery_retry_audit BEFORE INSERT ON fulfillment_audit_logs FOR EACH ROW BEGIN IF NEW.action='RETRY' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='SHIP_RETRY_AUDIT_REJECTED'; END IF; END");
 try{
  await scheduler.execute(job);
  assert.equal(scheduler.stats.get(job.name).lastOutcome,'failed','MySQL rejection must abort the takeover');
  assert.deepEqual(await takeoverFacts(),beforeAuditFailure);
  assert.deepEqual(await facts(),before);
 }finally{await f.db.query('DROP TRIGGER synthetic_recovery_retry_audit');}
 const failuresBeforeLock=scheduler.stats.get(job.name).failures;

 const [[original]]=await f.db.query('SELECT lease_owner,CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);
 await f.db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await f.db.beginTransaction();
 try{
  const [missing]=await f.db.query("SELECT id FROM inventory_operation_requests FORCE INDEX (uq_inventory_source_operation) WHERE source_module='FULFILLMENT' AND source_document_type='SHIPMENT' AND source_document_id=? AND source_line_id='' AND source_event_id=? FOR UPDATE",[draft.outcome.id,eventId]);assert.equal(missing.length,0);
  // Only the blocker and the serial real worker are active; no fixture SQL runs during this await.
  await scheduler.execute(job);
 }finally{await f.db.rollback();}
 assert.deepEqual(nativeFaults,[{code:'ER_LOCK_WAIT_TIMEOUT',errno:1205,sqlState:'HY000'}]);assert.equal(acknowledgedRootRollbacks,1);
 const [[deferred]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at,next_attempt_at FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(deferred.status,'IN_PROGRESS');assert.equal(Number(deferred.attempt_count),2);assert.notEqual(deferred.lease_owner,original.lease_owner);assert.ok(deferred.lease_owner);assert.notEqual(deferred.next_attempt_at,null);
 const [[clock]]=await f.db.query('SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms');assert.ok(Number(deferred.lease_expires_at)>=Number(original.now_ms)+app.configuration.fulfillment.operationLeaseMs);assert.ok(Number(deferred.next_attempt_at)>=Number(original.now_ms)+2000);assert.ok(Number(deferred.next_attempt_at)<=Number(clock.now_ms)+2500);assert.ok(Number(deferred.next_attempt_at)-Number(clock.now_ms)<=300000);
 assert.deepEqual(await facts(),before);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);assert.equal((await f.db.query('SELECT status FROM shipments WHERE id=?',[draft.outcome.id]))[0][0].status,'SHIPPING');assert.equal(scheduler.stats.get(job.name).failures,failuresBeforeLock+1);assert.equal(scheduler.running.has(job.name),false);
 await confirmationRetryAudits(f,draft.outcome.id,started.correlationId,1);
 // A fixture-only expiry/due fence admits one further manual invocation; production lease/backoff budgets are unchanged.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0,next_attempt_at=0 WHERE event_id=?',[eventId]);await scheduler.execute(job);
 assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.stats.get(job.name).runs,1);
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'SHIPPED');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,eventId);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),3);assert.equal(operation.lease_owner,'');assert.equal(operation.lease_expires_at,null);
 const [issues]=await f.db.query('SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]);assert.equal(issues.length,1);assert.equal(String(issues[0].issued_base_quantity),'3');
 const [[inventory]]=await f.db.query('SELECT consumed_quantity,outstanding_quantity FROM inventory_reservations WHERE id=?',[f.reservationId]);assert.equal(String(inventory.consumed_quantity),'3');assert.equal(String(inventory.outstanding_quantity),'2');
 const [[sales]]=await f.db.query('SELECT fulfilled_base_quantity,reserved_outstanding_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);assert.equal(String(sales.fulfilled_base_quantity),'3');assert.equal(String(sales.reserved_outstanding_base_quantity),'2');
 assert.equal(scheduler.running.has(job.name),false);assert.equal(nativeFaults.length,1);
 await confirmationRetryAudits(f,draft.outcome.id,started.correlationId,2);

};
})();

const twoWorkerFence=(()=>{
// Approved RECOVERY-LEASE two-worker fixture; synthetic expiry, no workload/timeout changes.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID(),started=await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);

 const name='fulfillment.confirmationRecovery';let releaseGate,reachGate,released=false,gated=false,oldOwner=null,replacementOwner=null,oldSignal=null,heldTransaction=null,nativePreparationAcks=0,invalidFrameworkReads=0,destroys=0,firstWorker=null;
 const gate=new Promise(resolve=>{releaseGate=()=>{released=true;resolve();};}),reached=new Promise(resolve=>{reachGate=resolve;}),executors=new WeakMap(),preparations=new WeakSet(),wrapped=new WeakSet();
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{
  const c=await get();if(wrapped.has(c))return c;wrapped.add(c);const execute=c.execute.bind(c),query=c.query.bind(c),commit=c.commit.bind(c),destroy=c.destroy.bind(c);
  c.execute=async(sql,values)=>{const result=await execute(sql,values),text=typeof sql==='string'?sql:sql.sql;if(text.startsWith('UPDATE fulfillment_operation_requests SET lease_owner=?,lease_expires_at=?,attempt_count=attempt_count+1,next_attempt_at=NULL')&&String(values?.[3])===started.operationId&&values?.[4]===eventId){assert.equal(result[0].affectedRows,1);const tx=executors.get(c);assert.ok(tx);preparations.add(tx);}return result;};
  c.query=async(sql,values)=>{const result=await query(sql,values),text=typeof sql==='string'?sql:sql.sql;if(released&&text==='SELECT owner,expires_at FROM fr_job_leases WHERE job_name=? FOR SHARE'&&values?.[0]===name&&result[0][0]?.owner===replacementOwner)invalidFrameworkReads++;return result;};
  c.commit=async()=>{const tx=executors.get(c),result=await commit();if(preparations.has(tx)){nativePreparationAcks++;heldTransaction=tx;}return result;};c.destroy=()=>{destroys++;return destroy();};return c;
 };return pool;};
 const source=defaultConfigurationSource(),connection=f.f.connectionOptions,configurationSource={...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},[name]:{intervalMs:300000}}},database:{...source.database,host:connection.host,port:connection.port,socketPath:connection.socketPath,user:connection.user,password:connection.password,database:f.f.name}};
 const first=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource}),database=first.services.require('mysqldatabase'),originalWithTransaction=database.withTransaction,bound=originalWithTransaction.bind(database);let second=null;
 database.withTransaction=async(work,options)=>{let actual;const result=await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);if(preparations.has(actual)&&!gated){assert.equal(getTransactionOutcome(actual)?.state,'COMMITTED');gated=true;heldTransaction=actual;reachGate();await gate;}return result;};
 const previous=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{releaseGate();await Promise.allSettled(firstWorker?[firstWorker]:[]);database.withTransaction=originalWithTransaction;try{await second?.shutdown('private_fence_second_complete');}finally{try{await first.shutdown('private_fence_first_complete');}finally{await previous?.();}}};
 second=await createApplication({configurationSource});await first.start();await second.start();const scheduler1=first.services.require('scheduler'),scheduler2=second.services.require('scheduler'),job1=scheduler1.jobs.get(name),job2=scheduler2.jobs.get(name);assert.ok(job1&&job2);oldOwner=scheduler1.owner;replacementOwner=scheduler2.owner;assert.notEqual(oldOwner,replacementOwner);
 for(const scheduler of [scheduler1,scheduler2]){for(const [key,timer]of scheduler.timers)if(key!==name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);}assert.equal(database.config.transactionTimeoutMs,20000);assert.equal(second.services.require('mysqldatabase').config.transactionTimeoutMs,20000);
 async function facts(){const out={};for(const table of ['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations','fulfillment_status_history','fulfillment_audit_logs','fulfillment_operation_requests','shipments','shipment_lines','shipment_issue_details','shipment_status_history'])out[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return out;}
 try{
  firstWorker=scheduler1.execute(job1);await Promise.race([reached,firstWorker.then(()=>{throw new Error('Old worker finished before its actual preparation commit gate');})]);assert.equal(nativePreparationAcks,1);oldSignal=scheduler1.running.get(name).controller.signal;assert.equal(oldSignal.aborted,false);
  // The original server-side transaction has committed and released its locks; replace only fixture lease clocks in framework-before-operation order.
  await f.db.beginTransaction();try{
   const [[lease]]=await f.db.query('SELECT owner FROM fr_job_leases WHERE job_name=? FOR UPDATE',[name]);assert.equal(lease.owner,oldOwner);
   const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE',[eventId]);assert.equal(operation.status,'IN_PROGRESS');assert.equal(Number(operation.attempt_count),2);assert.ok(operation.lease_owner);
   assert.equal((await f.db.execute('UPDATE fr_job_leases SET expires_at=0 WHERE job_name=? AND owner=?',[name,oldOwner]))[0].affectedRows,1);assert.equal((await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]))[0].affectedRows,1);await f.db.commit();
  }catch(error){await f.db.rollback();throw error;}
  await scheduler2.execute(job2);assert.equal(scheduler2.stats.get(name).runs,1);assert.equal(scheduler2.stats.get(name).failures,0);assert.equal(scheduler2.running.size,0);
  const [[replacementLease]]=await f.db.query('SELECT owner,expires_at FROM fr_job_leases WHERE job_name=?',[name]);assert.equal(replacementLease.owner,replacementOwner);assert.equal(Number(replacementLease.expires_at),0);const beforeOldResume=await facts();assert.equal(beforeOldResume.shipment_issue_details.length,1);assert.equal(beforeOldResume.shipments[0].status,'SHIPPED');assert.equal(Number(beforeOldResume.shipments[0].version),3);assert.equal(beforeOldResume.shipments[0].confirmation_event_id,eventId);const operation=beforeOldResume.fulfillment_operation_requests.find(row=>row.event_id===eventId);assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),3);assert.equal(operation.lease_owner,'');const reservation=beforeOldResume.inventory_reservations.find(row=>String(row.id)===String(f.reservationId)),salesLine=beforeOldResume.sales_order_lines.find(row=>String(row.id)===String(f.s.lineId));assert.equal(String(reservation.consumed_quantity),'3');assert.equal(String(reservation.outstanding_quantity),'2');assert.equal(String(salesLine.fulfilled_base_quantity),'3');assert.equal(String(salesLine.reserved_outstanding_base_quantity),'2');
  releaseGate();await firstWorker;assert.equal(getTransactionOutcome(heldTransaction)?.state,'COMMITTED');assert.ok(invalidFrameworkReads>=1,'The old worker must actually read and reject a different framework owner');assert.equal(scheduler1.stats.get(name).runs,0);assert.equal(scheduler1.stats.get(name).failures,1);assert.equal(scheduler1.stats.get(name).timeouts,0);assert.equal(scheduler1.stats.get(name).lastOutcome,'failed');assert.equal(scheduler1.running.size,0);assert.equal(destroys,0);assert.equal(oldSignal.aborted,false);assert.deepEqual(await facts(),beforeOldResume);assert.equal(nativePreparationAcks,1);assert.equal(scheduler2.stats.get(name).timeouts,0);const [[afterOldRelease]]=await f.db.query('SELECT owner,expires_at FROM fr_job_leases WHERE job_name=?',[name]);assert.equal(afterOldRelease.owner,replacementOwner);assert.equal(Number(afterOldRelease.expires_at),0);
 }finally{releaseGate();if(firstWorker)await Promise.allSettled([firstWorker]);}

};
})();

const renewalShutdown=(()=>{
// Existing75B renewal/AbortSignal/shutdown fixture; deliberate stop, no performance test.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID(),started=await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);


 const noEffectTables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations','fulfillment_status_history','fulfillment_audit_logs','shipments','shipment_lines','shipment_issue_details','shipment_status_history'];
 async function noEffectFacts(){const out={};for(const table of noEffectTables)out[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return out;}
 const before=await noEffectFacts(),[[beforeShipment]]=await f.db.query('SELECT * FROM shipments WHERE id=?',[draft.outcome.id]);
 const apps=[],workers=[],executors=new WeakMap(),abortedTransactions=new WeakSet(),badConnections=new WeakSet(),preparations=new WeakSet(),renewals=new WeakSet(),abortOutcomes=[],renewalRecords=[];let abortReached,releaseAbort,renewReached,releaseRenew,abortGated=false,renewGated=false,destroys=0,releases=0,expectedRenewal=null;
 const abortGate=new Promise(resolve=>{releaseAbort=resolve;}),abortBarrier=new Promise(resolve=>{abortReached=resolve;}),renewGate=new Promise(resolve=>{releaseRenew=resolve;}),renewBarrier=new Promise(resolve=>{renewReached=resolve;});
 let cleanupPromise;
 const previous=f.f.cleanup.shutdown;f.f.cleanup.shutdown=()=>cleanupPromise??=(async()=>{releaseAbort();releaseRenew();const errors=[];for(const record of apps){try{const report=await record.app.services.require('scheduler').stop();if(!report.drained)errors.push(new Error('Owned scheduler did not drain'));}catch(error){errors.push(error);}}for(const result of await Promise.allSettled(workers))if(result.status==='rejected')errors.push(result.reason);for(const record of [...apps].reverse()){record.database.withTransaction=record.original;try{await record.app.shutdown('private_abort_renewal_complete');}catch(error){errors.push(error);}}try{await previous?.();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned abort/renewal cleanup failed');})();
 async function makeApp(mode){
  const wrapped=new WeakSet(),poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{
   const c=await get();if(wrapped.has(c))return c;wrapped.add(c);const query=c.query.bind(c),execute=c.execute.bind(c),commit=c.commit.bind(c),destroy=c.destroy.bind(c),release=c.release.bind(c);
   c.query=async(sql,values)=>{const result=await query(sql,values),text=typeof sql==='string'?sql:sql.sql;if(text==='SELECT id FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE'&&values?.[0]===eventId){const tx=executors.get(c);assert.ok(tx);if(mode==='abort'&&!abortGated){abortGated=true;abortedTransactions.add(tx);badConnections.add(c);abortReached();await abortGate;}if(mode==='renew'){assert.equal(renewalRecords.length,1);assert.equal(renewalRecords[0].state,'COMMITTED','Renewal must be genuinely committed before real B entry');}}return result;};
   c.execute=async(sql,values)=>{const result=await execute(sql,values),text=typeof sql==='string'?sql:sql.sql,tx=executors.get(c);if(mode==='renew'&&text.startsWith('UPDATE fulfillment_operation_requests SET lease_owner=?,lease_expires_at=?,attempt_count=attempt_count+1,next_attempt_at=NULL')&&String(values?.[3])===started.operationId&&values?.[4]===eventId){assert.equal(result[0].affectedRows,1);preparations.add(tx);}if(mode==='renew'&&text.startsWith('UPDATE fulfillment_operation_requests SET lease_expires_at=?,updated_at=? WHERE id=? AND event_id=?')&&String(values?.[2])===started.operationId&&values?.[3]===eventId){assert.ok(expectedRenewal);assert.equal(result[0].affectedRows,1);assert.equal(values[0]-values[1],31000);assert.equal(values[8],expectedRenewal.lease_owner);assert.equal(values[6],expectedRenewal.payload_hash);assert.equal(values[7],started.correlationId);renewals.add(tx);renewalRecords.push({expires:values[0],at:values[1],state:null});}return result;};
   c.commit=async()=>{const tx=executors.get(c),result=await commit();if(mode==='renew'&&preparations.has(tx)&&!renewGated){renewGated=true;renewReached();await renewGate;}return result;};c.destroy=()=>{if(badConnections.has(c))destroys++;return destroy();};c.release=()=>{if(badConnections.has(c))releases++;return release();};return c;
  };return pool;};
  const source=defaultConfigurationSource(),connection=f.f.connectionOptions,app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},fulfillment:{...source.fulfillment,operationLeaseMs:31000},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:connection.host,port:connection.port,socketPath:connection.socketPath,user:connection.user,password:connection.password,database:f.f.name}}});
  const database=app.services.require('mysqldatabase'),original=database.withTransaction,bound=original.bind(database);apps.push({app,database,original});assert.equal(database.config.transactionTimeoutMs,20000);assert.equal(database.config.acquireTimeoutMs,5000);assert.equal(database.config.queryTimeoutMs,10000);assert.equal(app.services.config.fulfillment.operationLeaseMs,31000);assert.equal(app.services.config.application.requestTimeoutMs,30000);
  database.withTransaction=async(work,options)=>{let actual,error;try{return await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);}catch(cause){error=cause;throw cause;}finally{if(actual&&abortedTransactions.has(actual))abortOutcomes.push({state:getTransactionOutcome(actual)?.state,code:error?.code,reason:error?.cause?.message});if(actual&&renewals.has(actual))renewalRecords.at(-1).state=getTransactionOutcome(actual)?.state;}};
  await app.start();const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');assert.ok(job);for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);return {app,scheduler,job};
 }
 try{
  const first=await makeApp('abort'),worker1=first.scheduler.execute(first.job);workers.push(worker1);await Promise.race([abortBarrier,worker1.then(()=>{throw new Error('First worker finished before actual B X-lock gate');})]);const signal=first.scheduler.running.get(first.job.name).controller.signal,stopping=first.scheduler.stop();assert.equal(signal.aborted,true);assert.equal(signal.reason.message,'Scheduler is shutting down');releaseAbort();assert.deepEqual(await stopping,{stopped:true,drained:true});await worker1;
  assert.deepEqual(abortOutcomes,[{state:'INDETERMINATE',code:'DATABASE_OPERATION_ABORTED',reason:'Scheduler is shutting down'}]);assert.equal(destroys,1);assert.equal(releases,0);const retries=await confirmationRetryAudits(f,draft.outcome.id,started.correlationId,1);
  assert.deepEqual(await noEffectFacts(),{...before,fulfillment_audit_logs:[...before.fulfillment_audit_logs,...retries]});assert.deepEqual((await f.db.query('SELECT * FROM shipments WHERE id=?',[draft.outcome.id]))[0][0],beforeShipment);const [[pending]]=await f.db.query('SELECT status,attempt_count,event_id,initiated_by,payload_hash,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(pending.status,'IN_PROGRESS');assert.equal(Number(pending.attempt_count),2);assert.equal(pending.event_id,eventId);assert.equal(String(pending.initiated_by),String(f.userId));assert.equal(pending.correlation_id,started.correlationId);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);assert.equal(first.scheduler.running.size,0);assert.equal(first.scheduler.stats.get(first.job.name).runs,0);assert.equal(first.scheduler.stats.get(first.job.name).failures,1);assert.equal(first.scheduler.stats.get(first.job.name).timeouts,1);await first.app.shutdown('private_intentional_shutdown_complete');
  // This fixture clock reset models retry after the stopped worker; no new event or source is made.
  await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0,next_attempt_at=0 WHERE event_id=?',[eventId]);const second=await makeApp('renew'),worker2=second.scheduler.execute(second.job);workers.push(worker2);await Promise.race([renewBarrier,worker2.then(()=>{throw new Error('Second worker finished before its native preparation COMMIT ACK');})]);
  await f.db.beginTransaction();try{[[expectedRenewal]]=await f.db.query('SELECT lease_owner,payload_hash,initiated_by,correlation_id,status,attempt_count FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE',[eventId]);assert.equal(expectedRenewal.status,'IN_PROGRESS');assert.equal(Number(expectedRenewal.attempt_count),3);assert.equal(expectedRenewal.payload_hash,pending.payload_hash);assert.equal(expectedRenewal.correlation_id,pending.correlation_id);assert.equal(String(expectedRenewal.initiated_by),String(f.userId));assert.ok(expectedRenewal.lease_owner);assert.equal((await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)+25000 WHERE event_id=? AND lease_owner=?',[eventId,expectedRenewal.lease_owner]))[0].affectedRows,1);await f.db.commit();}catch(error){await f.db.rollback();throw error;}
  releaseRenew();await worker2;assert.equal(renewalRecords.length,1);assert.equal(renewalRecords[0].state,'COMMITTED');assert.equal(second.scheduler.stats.get(second.job.name).runs,1);assert.equal(second.scheduler.stats.get(second.job.name).failures,0);assert.equal(second.scheduler.stats.get(second.job.name).timeouts,0);assert.equal(second.scheduler.running.size,0);
  const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]),[[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,payload_hash,initiated_by,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]),[issues]=await f.db.query('SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]);assert.equal(shipment.status,'SHIPPED');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,eventId);assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),3);assert.equal(operation.lease_owner,'');assert.equal(operation.payload_hash,pending.payload_hash);assert.equal(String(operation.initiated_by),String(f.userId));assert.equal(operation.correlation_id,started.correlationId);assert.equal(issues.length,1);assert.equal(String(issues[0].issued_base_quantity),'3');const [[reservation]]=await f.db.query('SELECT consumed_quantity,outstanding_quantity FROM inventory_reservations WHERE id=?',[f.reservationId]),[[line]]=await f.db.query('SELECT fulfilled_base_quantity,reserved_outstanding_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);assert.equal(String(reservation.consumed_quantity),'3');assert.equal(String(reservation.outstanding_quantity),'2');assert.equal(String(line.fulfilled_base_quantity),'3');assert.equal(String(line.reserved_outstanding_base_quantity),'2');
 }finally{releaseAbort();releaseRenew();}

};
})();

const restart=(()=>{
// One small post-PhaseA crash scenario from approved RECOVERY-OUTCOME; outside routine CI discovery.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 // A fixture-only clock fence models the crashed worker lease expiring, without waiting or changing the application deadline.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 const source=defaultConfigurationSource(),app=await createApplication({configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});
 const priorShutdown=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{const errors=[];try{await app.shutdown('shipment_recovery_case_complete');}catch(error){errors.push(error);}try{await priorShutdown?.();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned app and fixture shutdown failed');};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');
 assert.ok(job,'The approved Fulfillment Confirmation Recovery cluster job must be registered');assert.equal(job.scope,'cluster');
 await scheduler.execute(job);
 assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.stats.get(job.name).runs,1);
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'SHIPPED');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,eventId);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),2);assert.equal(operation.lease_owner,'');assert.equal(operation.lease_expires_at,null);
 const [issues]=await f.db.query('SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]);assert.equal(issues.length,1);assert.equal(String(issues[0].issued_base_quantity),'3');
 const [[inventory]]=await f.db.query('SELECT consumed_quantity,outstanding_quantity FROM inventory_reservations WHERE id=?',[f.reservationId]);assert.equal(String(inventory.consumed_quantity),'3');assert.equal(String(inventory.outstanding_quantity),'2');
 const [[sales]]=await f.db.query('SELECT fulfilled_base_quantity,reserved_outstanding_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);assert.equal(String(sales.fulfilled_base_quantity),'3');assert.equal(String(sales.reserved_outstanding_base_quantity),'2');
 assert.equal(scheduler.running.has(job.name),false);

};
})();

const lostCommitAck=(()=>{
// One small committed-result/lost-ACK scenario from approved RECOVERY-OUTCOME; outside routine CI discovery.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 const started=await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 // A fixture-only clock fence models the crashed worker lease expiring, without waiting or changing the application deadline.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 const lostConnections=new WeakSet(),executors=new WeakMap(),outcomes=[],terminalReads=[];let rootInserts=0,successWrites=0,ackLosses=0,destroys=0,releases=0;
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{const c=await get(),execute=c.execute.bind(c),query=c.query.bind(c),commit=c.commit.bind(c),destroy=c.destroy.bind(c),release=c.release.bind(c);let succeeded=false;
 c.execute=async(sql,values)=>{const text=typeof sql==='string'?sql:sql.sql,isSuccess=text.includes('UPDATE fulfillment_operation_requests SET status=?')&&values?.[0]==='SUCCEEDED'&&String(values[1])===draft.outcome.id&&String(values[7])===started.operationId;if(text.includes('INSERT INTO inventory_operation_requests')&&values?.[0]==='FULFILLMENT_BATCH_ISSUE'&&values[1]==='FULFILLMENT'&&values[2]==='SHIPMENT'&&values[3]===draft.outcome.id&&values[4]===''&&values[5]===eventId)rootInserts++;if(isSuccess)successWrites++;const result=await execute(sql,values);if(isSuccess&&result[0].affectedRows===1)succeeded=true;return result;};
 c.query=async(sql,values)=>{const result=await query(sql,values),text=typeof sql==='string'?sql:sql.sql;if(ackLosses===1&&!lostConnections.has(c)&&text==='SELECT * FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE'&&values?.[0]===eventId&&result[0][0]?.status==='SUCCEEDED'&&result[0][0].lease_owner===''){const tx=executors.get(c);terminalReads.push({tx,isolation:getActiveTransactionIsolation(tx)});}return result;};
 c.commit=async()=>{const result=await commit();if(succeeded&&ackLosses===0){ackLosses++;lostConnections.add(c);throw Object.assign(new Error('Synthetic lost PhaseB commit ACK after actual native commit'),{code:'PROTOCOL_CONNECTION_LOST'});}return result;};c.destroy=()=>{if(lostConnections.has(c))destroys++;return destroy();};c.release=()=>{if(lostConnections.has(c))releases++;return release();};return c;};return pool;};
 const source=defaultConfigurationSource(),app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});
 const database=app.services.require('mysqldatabase'),originalWithTransaction=database.withTransaction,bound=originalWithTransaction.bind(database);
 database.withTransaction=async(work,options)=>{let actual,error;try{return await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);}catch(cause){error=cause;throw cause;}finally{if(actual&&lostConnections.has(actual.target))outcomes.push({tx:actual,state:getTransactionOutcome(actual)?.state,code:error?.code,cause:error?.cause?.code});}};
 const previousShutdown=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{database.withTransaction=originalWithTransaction;try{await app.shutdown('private_ack_recovery_complete');}finally{await previousShutdown?.();}};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');
 assert.ok(job,'The approved Fulfillment Confirmation Recovery cluster job must be registered');assert.equal(job.scope,'cluster');for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);
 await scheduler.execute(job);
 assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.stats.get(job.name).runs,1);
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'SHIPPED');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,eventId);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'SUCCEEDED');assert.equal(Number(operation.attempt_count),2);assert.equal(operation.lease_owner,'');assert.equal(operation.lease_expires_at,null);
 const [issues]=await f.db.query('SELECT issued_base_quantity FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]);assert.equal(issues.length,1);assert.equal(String(issues[0].issued_base_quantity),'3');
 const [[inventory]]=await f.db.query('SELECT consumed_quantity,outstanding_quantity FROM inventory_reservations WHERE id=?',[f.reservationId]);assert.equal(String(inventory.consumed_quantity),'3');assert.equal(String(inventory.outstanding_quantity),'2');
 const [[sales]]=await f.db.query('SELECT fulfilled_base_quantity,reserved_outstanding_base_quantity FROM sales_order_lines WHERE id=?',[f.s.lineId]);assert.equal(String(sales.fulfilled_base_quantity),'3');assert.equal(String(sales.reserved_outstanding_base_quantity),'2');
 assert.equal(scheduler.running.has(job.name),false);assert.equal(scheduler.stats.get(job.name).failures,0);assert.equal(scheduler.stats.get(job.name).timeouts,0);
 assert.equal(rootInserts,1);assert.equal(successWrites,1);assert.equal(ackLosses,1);assert.equal(destroys,1);assert.equal(releases,0);assert.deepEqual(outcomes.map(({state,code,cause})=>({state,code,cause})),[{state:'INDETERMINATE',code:'DATABASE_TRANSACTION_INDETERMINATE',cause:'PROTOCOL_CONNECTION_LOST'}]);assert.ok(terminalReads.length>=1);for(const read of terminalReads){assert.ok(read.tx!==outcomes[0].tx);assert.equal(read.isolation,'READ COMMITTED');assert.equal(getTransactionOutcome(read.tx)?.state,'COMMITTED');}
 const operations=new FulfillmentOperationService(f.options),first=await f.run({claims:f.claims},tx=>operations.getForActorInTransaction(tx,eventId)),second=await f.run({claims:f.claims},tx=>operations.getForActorInTransaction(tx,eventId));assert.equal(first.status,'SUCCEEDED');assert.equal(first.eventId,eventId);assert.equal(first.result.id,draft.outcome.id);assert.equal(first.result.version,3);assert.deepEqual(second,first);assert.equal(rootInserts,1);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,1);

};
})();

const indeterminateRollback=(()=>{
// Approved RECOVERY-OUTCOME third finite scenario: synthetic rollback rejection on a real B connection; no NFR.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);

 await f.db.execute('UPDATE customer_addresses SET version=version+1,updated_at=? WHERE id=?',[f.s.now+1,f.s.addressId]);
 const tables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations'];
 async function ownerFacts(){const facts={};for(const table of tables)facts[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return facts;}
 const before=await ownerFacts(),[[originalShipment]]=await f.db.query('SELECT * FROM shipments WHERE id=?',[draft.outcome.id]),[[originalOperation]]=await f.db.query('SELECT payload_hash,initiated_by,target_id,event_id,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);
 const executors=new WeakMap(),operationLockedTransactions=new WeakSet(),phaseBTransactions=new WeakSet(),faultedConnections=new WeakSet(),wrapped=new WeakSet(),outcomes=[];let faults=0,destroys=0,releases=0,nativeRollbackAcks=0,rootPreclaims=0;
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{
  const c=await get();if(wrapped.has(c))return c;wrapped.add(c);const query=c.query.bind(c),execute=c.execute.bind(c),rollback=c.rollback.bind(c),destroy=c.destroy.bind(c),release=c.release.bind(c);
  c.query=async(sql,values)=>{const result=await query(sql,values),text=typeof sql==='string'?sql:sql.sql;if(text==='SELECT id FROM fulfillment_operation_requests WHERE event_id=? FOR UPDATE'&&values?.[0]===eventId){const tx=executors.get(c);assert.ok(tx,'Real active B executor must exist');operationLockedTransactions.add(tx);}return result;};
  c.execute=async(sql,values)=>{const result=await execute(sql,values),text=typeof sql==='string'?sql:sql.sql;if(text.includes('INSERT INTO inventory_operation_requests')&&values?.[0]==='FULFILLMENT_BATCH_ISSUE'&&values[1]==='FULFILLMENT'&&values[2]==='SHIPMENT'&&values[3]===draft.outcome.id&&values[4]===''&&values[5]===eventId){const tx=executors.get(c);assert.ok(operationLockedTransactions.has(tx),'Native original root preclaim must follow same-transaction operation X ACK');assert.equal(result[0].affectedRows,1);phaseBTransactions.add(tx);rootPreclaims++;}return result;};
  c.rollback=async()=>{const actualB=phaseBTransactions.has(executors.get(c));if(actualB&&faults===0){faults++;faultedConnections.add(c);throw Object.assign(new Error('Synthetic rollback rejection before native acknowledgement'),{code:'PROTOCOL_CONNECTION_LOST'});}const result=await rollback();if(actualB)nativeRollbackAcks++;return result;};
  c.destroy=()=>{if(faultedConnections.has(c))destroys++;return destroy();};c.release=()=>{if(faultedConnections.has(c))releases++;return release();};return c;
 };return pool;};
 const source=defaultConfigurationSource(),app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});

 const database=app.services.require('mysqldatabase'),originalWithTransaction=database.withTransaction,bound=originalWithTransaction.bind(database);
 assert.equal(database.config.transactionTimeoutMs,20000);assert.equal(database.config.connectionLimit,10);
 database.withTransaction=async(work,options)=>{let actual,error;try{return await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);}catch(cause){error=cause;throw cause;}finally{if(actual&&phaseBTransactions.has(actual))outcomes.push({state:getTransactionOutcome(actual)?.state,code:error?.code,cause:error?.cause?.code,isolation:options?.isolationLevel});}};
 const previous=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{database.withTransaction=originalWithTransaction;try{await app.shutdown('private_indeterminate_rollback_recovery_complete');}finally{await previous?.();}};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');assert.ok(job);assert.equal(job.scope,'cluster');for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);
 await scheduler.execute(job);
 assert.deepEqual(outcomes,[{state:'INDETERMINATE',code:'DATABASE_TRANSACTION_INDETERMINATE',cause:'SHIPPING_ADDRESS_CHANGED',isolation:'READ COMMITTED'}]);assert.equal(faults,1);assert.equal(destroys,1);assert.equal(releases,0);assert.equal(nativeRollbackAcks,0);assert.equal(rootPreclaims,1);
 assert.deepEqual(await ownerFacts(),before);assert.deepEqual((await f.db.query('SELECT * FROM shipments WHERE id=?',[draft.outcome.id]))[0][0],originalShipment);
 const [[pending]]=await f.db.query('SELECT status,attempt_count,next_attempt_at,payload_hash,initiated_by,target_id,event_id,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(pending.status,'IN_PROGRESS');assert.equal(Number(pending.attempt_count),2);assert.notEqual(pending.next_attempt_at,null);for(const key of Object.keys(originalOperation))assert.equal(pending[key],originalOperation[key]);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);assert.equal((await f.db.query("SELECT id FROM shipment_status_history WHERE shipment_id=? AND action='CONFIRM_FAIL'",[draft.outcome.id]))[0].length,0);assert.equal((await f.db.query("SELECT id FROM fulfillment_audit_logs WHERE target_type='SHIPMENT' AND target_id=? AND action='FAILED'",[draft.outcome.id]))[0].length,0);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.running.size,0);
 // Only fixture expiry/due fences change; original event, actor, hash and stale address are retained.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0,next_attempt_at=0 WHERE event_id=?',[eventId]);await scheduler.execute(job);
 assert.deepEqual(outcomes,[{state:'INDETERMINATE',code:'DATABASE_TRANSACTION_INDETERMINATE',cause:'SHIPPING_ADDRESS_CHANGED',isolation:'READ COMMITTED'},{state:'ROLLED_BACK',code:'SHIPPING_ADDRESS_CHANGED',cause:undefined,isolation:'READ COMMITTED'}]);assert.equal(faults,1);assert.equal(destroys,1);assert.equal(releases,0);assert.equal(nativeRollbackAcks,1);assert.equal(rootPreclaims,2);
 assert.deepEqual(await ownerFacts(),before);const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'DRAFT');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,null);
 const [[failed]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at,next_attempt_at,public_error_code,payload_hash,initiated_by,target_id,event_id,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(failed.status,'FAILED');assert.equal(Number(failed.attempt_count),3);assert.equal(failed.lease_owner,'');assert.equal(failed.lease_expires_at,null);assert.equal(failed.next_attempt_at,null);assert.equal(failed.public_error_code,'SHIPPING_ADDRESS_CHANGED');for(const key of Object.keys(originalOperation))assert.equal(failed[key],originalOperation[key]);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);
 const [history]=await f.db.query("SELECT actor_user_id,version_after,to_status FROM shipment_status_history WHERE shipment_id=? AND event_id=? AND action='CONFIRM_FAIL'",[draft.outcome.id,eventId]);assert.equal(history.length,1);assert.equal(String(history[0].actor_user_id),String(f.userId));assert.equal(Number(history[0].version_after),3);assert.equal(history[0].to_status,'DRAFT');const [audit]=await f.db.query("SELECT actor_user_id,correlation_id,after_summary FROM fulfillment_audit_logs WHERE target_type='SHIPMENT' AND target_id=? AND event_id=? AND action='FAILED'",[draft.outcome.id,eventId]);assert.equal(audit.length,1);assert.equal(String(audit[0].actor_user_id),String(f.userId));assert.equal(audit[0].correlation_id,originalOperation.correlation_id);assert.deepEqual(typeof audit[0].after_summary==='string'?JSON.parse(audit[0].after_summary):audit[0].after_summary,{status:'DRAFT',version:3,code:'SHIPPING_ADDRESS_CHANGED',outcome:'FAILED'});
 assert.equal(scheduler.stats.get(job.name).runs,1);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.stats.get(job.name).timeouts,0);assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.running.size,0);

};
})();

const revokedFailureOnly=(()=>{
// One small post-PhaseA crash scenario from approved RECOVERY-OUTCOME; outside routine CI discovery.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 // A fixture-only clock fence models the crashed worker lease expiring, without waiting or changing the application deadline.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 await f.db.execute("UPDATE users SET status='disabled' WHERE id=?",[f.userId]);
 const ownerTables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations'];
 async function ownerFacts(){const result={};for(const table of ownerTables)result[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return result;}
 const before=await ownerFacts();
 const source=defaultConfigurationSource(),app=await createApplication({configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});
 const priorShutdown=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{const errors=[];try{await app.shutdown('shipment_recovery_case_complete');}catch(error){errors.push(error);}try{await priorShutdown?.();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned app and fixture shutdown failed');};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');
 assert.ok(job,'The approved Fulfillment Confirmation Recovery cluster job must be registered');assert.equal(job.scope,'cluster');
 await scheduler.execute(job);
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'DRAFT');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,null);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at,public_error_code FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'FAILED');assert.equal(Number(operation.attempt_count),2);assert.equal(operation.lease_owner,'');assert.equal(operation.lease_expires_at,null);assert.equal(operation.public_error_code,'FULFILLMENT_PERMISSION_DENIED');
 assert.deepEqual(await ownerFacts(),before);
 const [issues]=await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]);assert.equal(issues.length,0);
 const [history]=await f.db.query("SELECT actor_user_id FROM shipment_status_history WHERE shipment_id=? AND event_id=? AND action='CONFIRM_FAIL'",[draft.outcome.id,eventId]);assert.equal(history.length,1);assert.equal(String(history[0].actor_user_id),String(f.userId));
 const [audit]=await f.db.query("SELECT actor_user_id FROM fulfillment_audit_logs WHERE target_type='SHIPMENT' AND target_id=? AND event_id=? AND action='FAILED'",[draft.outcome.id,eventId]);assert.equal(audit.length,1);assert.equal(String(audit[0].actor_user_id),String(f.userId));
 assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.stats.get(job.name).runs,1);assert.equal(scheduler.running.has(job.name),false);

};
})();

const interruptedFailureRecord=(()=>{
// Approved RECOVERY-REVOKED-FAILURE interrupted recording fixture; one fault, two workers.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);


 await f.db.execute("UPDATE users SET status='disabled' WHERE id=?",[f.userId]);
 const ownerTables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations'],localTables=['fulfillment_status_history','fulfillment_audit_logs','fulfillment_operation_requests','shipments','shipment_lines','shipment_issue_details','shipment_status_history'];
 async function facts(tables){const result={};for(const table of tables)result[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return result;}
 const before=await facts([...ownerTables,...localTables]),original=before.fulfillment_operation_requests.find(row=>row.event_id===eventId),faults=[],executors=new WeakMap(),faultedTransactions=new WeakSet(),wrapped=new WeakSet(),outcomes=[];let rollbackAcks=0;
 await f.db.query(`CREATE TRIGGER synthetic_failure_record_audit BEFORE INSERT ON fulfillment_audit_logs FOR EACH ROW BEGIN IF NEW.action='FAILED' AND NEW.target_type='SHIPMENT' AND NEW.target_id=${draft.outcome.id} AND NEW.event_id='${eventId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='P2_SYNTHETIC_FAILURE_RECORD'; END IF; END`);
 const poolFactory=config=>{const pool=createMySqlDatabasePool(config),get=pool.getConnection.bind(pool);pool.getConnection=async()=>{
  const c=await get();if(wrapped.has(c))return c;wrapped.add(c);const execute=c.execute.bind(c),rollback=c.rollback.bind(c);
  c.execute=async(sql,values)=>{try{return await execute(sql,values);}catch(error){const text=typeof sql==='string'?sql:sql.sql;if(text.startsWith('INSERT INTO fulfillment_audit_logs')&&text.includes("'FAILED'")&&values?.[0]===draft.outcome.id&&values?.[1]===eventId){const tx=executors.get(c);assert.ok(tx);faultedTransactions.add(tx);faults.push({code:error.code,errno:error.errno,sqlState:error.sqlState,exactTag:error.message.includes('P2_SYNTHETIC_FAILURE_RECORD')});}throw error;}};
  c.rollback=async()=>{const result=await rollback();if(faultedTransactions.has(executors.get(c)))rollbackAcks++;return result;};return c;
 };return pool;};
 const source=defaultConfigurationSource(),app=await createApplication({serviceOptions:{mysqldatabase:{poolFactory}},configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});


 const database=app.services.require('mysqldatabase'),originalWithTransaction=database.withTransaction,bound=originalWithTransaction.bind(database);assert.equal(database.config.transactionTimeoutMs,20000);
 database.withTransaction=async(work,options)=>{let actual,error;try{return await bound((tx,details)=>{actual=tx;executors.set(tx.target,tx);return work(tx,details);},options);}catch(cause){error=cause;throw cause;}finally{if(actual&&faultedTransactions.has(actual))outcomes.push({state:getTransactionOutcome(actual)?.state,code:error?.code,cause:error?.cause?.code});}};
 const previous=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{database.withTransaction=originalWithTransaction;try{await app.shutdown('private_interrupted_failure_record_complete');}finally{await previous?.();}};await app.start();const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');assert.ok(job);for(const [key,timer]of scheduler.timers)if(key!==job.name){scheduler.clearTimer(timer);scheduler.timers.delete(key);}assert.equal(scheduler.running.size,0);
 await scheduler.execute(job);
 assert.deepEqual(faults,[{code:'ER_SIGNAL_EXCEPTION',errno:1644,sqlState:'45000',exactTag:true}]);assert.equal(rollbackAcks,1);assert.deepEqual(outcomes,[{state:'ROLLED_BACK',code:'DATABASE_OPERATION_FAILED',cause:'ER_SIGNAL_EXCEPTION'}]);assert.deepEqual(await facts([...ownerTables,...localTables]),before);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.running.size,0);
 await f.db.query('DROP TRIGGER synthetic_failure_record_audit');await scheduler.execute(job);
 assert.equal(faults.length,1);assert.equal(rollbackAcks,1);assert.equal(outcomes.length,1);assert.deepEqual(await facts(ownerTables),Object.fromEntries(ownerTables.map(table=>[table,before[table]])));
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'DRAFT');assert.equal(Number(shipment.version),3);assert.equal(shipment.confirmation_event_id,null);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at,next_attempt_at,public_error_code,payload_hash,initiated_by,correlation_id,event_id,target_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'FAILED');assert.equal(Number(operation.attempt_count),2);assert.equal(operation.lease_owner,'');assert.equal(operation.lease_expires_at,null);assert.equal(operation.next_attempt_at,null);assert.equal(operation.public_error_code,'FULFILLMENT_PERMISSION_DENIED');for(const key of ['payload_hash','initiated_by','correlation_id','event_id','target_id'])assert.equal(operation[key],original[key]);
 assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);const [history]=await f.db.query("SELECT actor_user_id,to_status,version_after FROM shipment_status_history WHERE shipment_id=? AND event_id=? AND action='CONFIRM_FAIL'",[draft.outcome.id,eventId]);assert.equal(history.length,1);assert.equal(String(history[0].actor_user_id),String(f.userId));assert.equal(history[0].to_status,'DRAFT');assert.equal(Number(history[0].version_after),3);
 const [audit]=await f.db.query("SELECT actor_user_id,correlation_id,after_summary FROM fulfillment_audit_logs WHERE target_type='SHIPMENT' AND target_id=? AND event_id=? AND action='FAILED'",[draft.outcome.id,eventId]);assert.equal(audit.length,1);assert.equal(String(audit[0].actor_user_id),String(f.userId));assert.equal(audit[0].correlation_id,original.correlation_id);assert.deepEqual(typeof audit[0].after_summary==='string'?JSON.parse(audit[0].after_summary):audit[0].after_summary,{status:'DRAFT',version:3,code:'FULFILLMENT_PERMISSION_DENIED',outcome:'FAILED'});
 assert.equal(scheduler.stats.get(job.name).runs,1);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.stats.get(job.name).timeouts,0);assert.equal(scheduler.stats.get(job.name).lastOutcome,'succeeded');assert.equal(scheduler.running.size,0);

};
})();

const exhaustedRetry=(()=>{
// One small exhaustion scenario from approved RECOVERY-REVOKED-FAILURE; outside routine CI discovery.

return async function(t){
 const f=await shipmentDraftFixture(t),draft=await f.create(f.body()),eventId=randomUUID();
 await f.execute(()=>new ShipmentConfirmationService(f.options).startConfirmation(draft.outcome.id,{eventId,version:1}));
 // A fixture-only clock fence models the crashed worker lease expiring, without waiting or changing the application deadline.
 await f.db.execute('UPDATE fulfillment_operation_requests SET lease_expires_at=0,attempt_count=10 WHERE event_id=?',[eventId]);
 await applyLegacyFulfillmentMigrations(f.db, [92,93,95,96,98]);
 const tables=['sales_orders','sales_order_lines','sales_order_line_reservations','sales_operation_requests','sales_order_status_history','sales_audit_logs','inventory_reservations','inventory_stock_controls','inventory_stock_balances','inventory_allocations','inventory_movements','inventory_operation_requests','inventory_audit_logs','fulfillments','fulfillment_lines','fulfillment_line_reservation_claims','fulfillment_allocations'];
 async function facts(){const result={};for(const table of tables)result[table]=(await f.db.query(`SELECT * FROM ${table} ORDER BY id`))[0];return result;}
 const before=await facts(),messages=[],logger=Object.fromEntries(['debug','info','warn','error'].map(level=>[level,async(event,message,context)=>{messages.push({level,event,context});}]));
 const source=defaultConfigurationSource(),app=await createApplication({logger,configurationSource:{...source,application:{...source.application,port:0},scheduler:{...source.scheduler,jobs:{...source.scheduler.jobs,'sales.backorderAllocate':{enabled:false},'sales.importWorker':{enabled:false},'sales.quotationExpire':{enabled:false},'sales.confirmationRecovery':{enabled:false},'fulfillment.confirmationRecovery':{intervalMs:300000}}},database:{...source.database,host:f.f.connectionOptions.host,port:f.f.connectionOptions.port,socketPath:f.f.connectionOptions.socketPath,user:f.f.connectionOptions.user,password:f.f.connectionOptions.password,database:f.f.name}}});
 const priorShutdown=f.f.cleanup.shutdown;f.f.cleanup.shutdown=async()=>{const errors=[];try{await app.shutdown('shipment_recovery_case_complete');}catch(error){errors.push(error);}try{await priorShutdown?.();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned app and fixture shutdown failed');};await app.start();
 const scheduler=app.services.require('scheduler'),job=scheduler.jobs.get('fulfillment.confirmationRecovery');
 assert.ok(job,'The approved Fulfillment Confirmation Recovery cluster job must be registered');assert.equal(job.scope,'cluster');
 await scheduler.execute(job);
 const [[operation]]=await f.db.query('SELECT status,attempt_count,lease_owner,lease_expires_at,next_attempt_at,public_error_code,correlation_id FROM fulfillment_operation_requests WHERE event_id=?',[eventId]);assert.equal(operation.status,'IN_PROGRESS');assert.equal(Number(operation.attempt_count),10);assert.notEqual(operation.next_attempt_at,null,'Exhaustion must defer technical inspection without retrying or declaring business failure');
 const [[clock]]=await f.db.query('SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms');assert.ok(Number(operation.next_attempt_at)>Number(clock.now_ms));assert.ok(Number(operation.next_attempt_at)-Number(clock.now_ms)<=300000);assert.equal(Number(operation.lease_expires_at),0);assert.ok(operation.lease_owner);assert.equal(operation.public_error_code,'');
 const [[shipment]]=await f.db.query('SELECT status,version,confirmation_event_id FROM shipments WHERE id=?',[draft.outcome.id]);assert.equal(shipment.status,'SHIPPING');assert.equal(Number(shipment.version),2);assert.equal(shipment.confirmation_event_id,eventId);
 assert.deepEqual(await facts(),before);assert.equal((await f.db.query('SELECT id FROM shipment_issue_details WHERE shipment_id=?',[draft.outcome.id]))[0].length,0);
 assert.equal(messages.filter(row=>row.event==='fulfillment.confirmation_recovery_exhausted'&&row.level==='error'&&row.context.correlationId===operation.correlation_id&&row.context.code==='FULFILLMENT_RECOVERY_EXHAUSTED'&&row.context.attemptCount===10).length,1);
 assert.equal(scheduler.stats.get(job.name).runs,0);assert.equal(scheduler.stats.get(job.name).failures,1);assert.equal(scheduler.running.has(job.name),false);
 const {shipmentRecoveryDelay}=await import('../../src/modules/fulfillment/shipmentRecoveryBackoff.js'),originalRandom=Math.random;
 try{Math.random=()=>0;assert.equal(shipmentRecoveryDelay(1),1000);assert.equal(shipmentRecoveryDelay(2),2000);assert.equal(shipmentRecoveryDelay(10),300000);Math.random=()=>0.5;assert.equal(shipmentRecoveryDelay(2),2250);assert.equal(shipmentRecoveryDelay(10),300000);assert.throws(()=>shipmentRecoveryDelay(0),TypeError);}finally{Math.random=originalRandom;}

};
})();

nativeTest('RECOVERY-LEASE: native deadlock, lock timeout, two-worker fence and renewal shutdown',async t=>{for(const run of [nativeDeadlock,nativeLockTimeout,twoWorkerFence,renewalShutdown])await ownedScenario(t,run);});
nativeTest('RECOVERY-OUTCOME: restart, lost commit acknowledgement and indeterminate rollback',async t=>{for(const run of [restart,lostCommitAck,indeterminateRollback])await ownedScenario(t,run);});
nativeTest('RECOVERY-REVOKED-FAILURE: trusted cleanup, interrupted failure recording and exhaustion',async t=>{for(const run of [revokedFailureOnly,interruptedFailureRecord,exhaustedRetry])await ownedScenario(t,run);});
