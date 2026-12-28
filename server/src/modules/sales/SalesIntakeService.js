import {readSalesImportTrace} from "./SalesAuditService.js";
import {SalesOrderService} from "./SalesOrderService.js";
import {SalesOrderConfirmationService} from "./SalesOrderConfirmationService.js";
import {SalesOperationService} from "./SalesOperationService.js";
import {requireSalesImportActorById,requireSalesImportWorker} from "./salesAuthorization.js";
import {salesError} from "./salesErrors.js";
import {assertShipmentEventAdmissionInTransaction} from "../fulfillment/shipmentEventAdmission.js";
import {salesEventId} from "./salesValidation.js";
import {randomUUID} from "node:crypto";
import {salesSourceHash,sourceOrderPayloadHash,precheckSalesOrders} from "./salesImportPrecheck.js";
import {normalizeSalesChannelV1} from "./salesSchemas.js";
import {CustomerLookupService} from "../customer/CustomerLookupService.js";
import {ItemLookupService} from "../item/ItemLookupService.js";
import defaults from "../../../config/sales.js";
const json=value=>typeof value==="string"?JSON.parse(value):value;
const terminal=["SUCCEEDED","DUPLICATE","FAILED"];
const businessErrors=["CUSTOMER_NOT_SALEABLE","CUSTOMER_CREDIT_ON_HOLD","SKU_NOT_SALEABLE","SKU_UOM_INVALID","SALES_UOM_CONVERSION_INVALID","SALES_QUANTITY_INVALID","SALES_PRICE_INVALID","SALES_INPUT_INVALID","WAREHOUSE_INVALID","SALES_IMPORT_ORDER_INVALID","SALES_LINE_MERGE_CONFLICT"];
export class SalesIntakeService {
 constructor({database,time,logger,config=defaults,authorizeSalesImport,channelVerifier,orderService,confirmationService,customerProvider,itemProvider}={}){
  this.database=database;this.time=time;this.logger=logger;this.config=config;this.authorize=authorizeSalesImport;this.channelVerifier=channelVerifier;this.operations=new SalesOperationService({database});
  this.orders=orderService??new SalesOrderService({database,time,logger});this.confirmation=confirmationService??new SalesOrderConfirmationService({database,time,logger,config,authorizeSalesIntake:authorizeSalesImport});
  this.customers=customerProvider;this.items=itemProvider;
 }
 async #channel(context,purpose,signal){
  const value=await this.channelVerifier?.(context,{purpose,signal});
  if(!value||value.active!==true||typeof value.code!=="string"||!/^[A-Z][A-Z0-9_]{0,49}$/u.test(value.code)||typeof value.serviceId!=="string"||!value.serviceId||[...value.serviceId].length>180||/[\p{Cc}\p{Cf}]/u.test(value.serviceId))throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
  return {code:value.code,serviceId:value.serviceId};
 }
 async #ownsIntake(tx,intake,identity){
  if(intake?.source_type!=="CHANNEL"||intake.channel_code!==identity.code)return false;
  const stored=json(intake.safe_payload)?.channelIdentity;
  if(stored)return stored.code===identity.code&&stored.serviceId===identity.serviceId;
  // Payload retention can remove the service ID. Only an exact completed operation can replace it.
  if(!intake.payload_purged_at)return false;
  const [[operation]]=await tx.query(`SELECT actor_label FROM sales_operation_requests WHERE event_id=? AND target_id=?
   AND command_type='PROCESS_INTAKE' AND target_type='INTAKE_ORDER' AND status='SUCCEEDED' AND actor_user_id IS NULL`,[intake.processing_event_id,intake.id]);
  return operation?.actor_label==="service:"+identity.serviceId;
 }
 async #requireOriginalStore(tx,keyId,identity){
  const [[owner]]=await tx.query(`SELECT i.id FROM sales_external_order_keys k
   JOIN sales_intake_orders i ON i.channel_code=k.channel_code AND i.external_order_id_hash=k.external_order_id_hash
   JOIN sales_operation_requests o ON o.event_id=i.processing_event_id AND o.target_id=i.id
   WHERE k.id=? AND k.channel_code=? AND i.external_order_key_id=k.id AND i.source_type='CHANNEL' AND i.status='SUCCEEDED'
   AND o.command_type='PROCESS_INTAKE' AND o.target_type='INTAKE_ORDER' AND o.status='SUCCEEDED'
   AND o.actor_user_id IS NULL AND CAST(o.actor_label AS BINARY)=? LIMIT 1`,[keyId,identity.code,"service:"+identity.serviceId]);
  if(!owner)throw salesError("SALES_IMPORT_ORDER_INVALID");
 }
 async getResult(intakeOrderId,{context,signal}={}){
  if(!Number.isSafeInteger(intakeOrderId)||intakeOrderId<1)return null;
  try{
   const identity=await this.#channel(context,"RESULT",signal);
   return await this.database.withTransaction(async tx=>{
    const [[intake]]=await tx.query("SELECT * FROM sales_intake_orders WHERE id=? AND source_type='CHANNEL' AND channel_code=?",[intakeOrderId,identity.code]);
    if(!await this.#ownsIntake(tx,intake,identity))return null;
    return this.#channelResult(tx,intake,identity,true);
   },{signal,timeoutMs:this.config.transactionTimeoutMs});
  }catch{return {outcome:"TECHNICAL_RETRY",intakeOrderId,retryAfterSeconds:2};}
 }
 async #channelResult(tx,intake,identity,lookup=false){
  const id=Number(intake.id);
  if(["SUCCEEDED","DUPLICATE"].includes(intake.status)){
   if(identity.code==="HKTVMALL"&&intake.status==="DUPLICATE")await this.#requireOriginalStore(tx,intake.external_order_key_id,identity);
   const [[key]]=await tx.query("SELECT sales_order_id,sales_order_number,is_order_archived FROM sales_external_order_keys WHERE id=? AND channel_code=? AND status='SUCCEEDED'",[intake.external_order_key_id,identity.code]);
   if(!key)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
   return {outcome:lookup?intake.status:"DUPLICATE",salesOrderId:key.sales_order_id===null?null:Number(key.sales_order_id),
    salesOrderNumber:key.sales_order_number,isArchived:Boolean(key.is_order_archived),
    ...(lookup||identity.code==="HKTVMALL"?{intakeOrderId:id,completedAt:Number(intake.completed_at)}:{})};
  }
  if(["INVALID","FAILED"].includes(intake.status)){const [errors]=await tx.query("SELECT error_code,field_path FROM sales_intake_errors WHERE intake_order_id=? ORDER BY id LIMIT 200",[id]);return {outcome:"VALIDATION_FAILED",intakeOrderId:id,errors:errors.map(row=>({code:row.error_code,field:row.field_path}))};}
  return {outcome:"ACCEPTED",intakeOrderId:id,statusUrl:null};
 }
 async submit(input,{context,signal}={}){
  const invalid=normalizeSalesChannelV1(input,{code:"UNVERIFIED"});if(invalid.errors.length)return {outcome:"VALIDATION_FAILED",intakeOrderId:null,errors:invalid.errors};
  try{
   signal?.throwIfAborted();const identity=await this.#channel(context,"SUBMIT",signal),{group}=normalizeSalesChannelV1(input,identity),hash=sourceOrderPayloadHash(group),keyHash=salesSourceHash(input.idempotencyKey);
   return await this.operations.run(this.database,async tx=>{
    const current=await this.#channel(context,"SUBMIT",signal);if(current.code!==identity.code||current.serviceId!==identity.serviceId)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
    const [[existing]]=await tx.query("SELECT * FROM sales_intake_orders WHERE channel_code=? AND transport_idempotency_key_hash=? FOR UPDATE",[identity.code,keyHash]);let result;
    if(existing){
     if(!await this.#ownsIntake(tx,existing,identity)){
      result={outcome:"TECHNICAL_RETRY",requestId:input.requestId,retryAfterSeconds:2};
     }else{
      if(existing.source_order_key!==input.idempotencyKey)throw salesError("SALES_SOURCE_HASH_COLLISION");
      result=existing.payload_hash!==hash
       ?{outcome:"VALIDATION_FAILED",intakeOrderId:Number(existing.id),errors:[{code:"IDEMPOTENCY_CONFLICT",field:"idempotencyKey"}]}
       :await this.#channelResult(tx,existing,identity);
     }
    }
    else{
     const [[clock]]=await tx.query("SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms"),nowMs=Number(clock.now_ms);group.processingEventId=randomUUID();this.customers??=new CustomerLookupService({database:this.database});this.items??=new ItemLookupService({database:this.database,time:this.time,logger:this.logger});const [checked]=await precheckSalesOrders({tx,groups:[group],customers:this.customers,items:this.items,config:{importChannelCodes:[identity.code]},nowMs});
     let status={VALID:"QUEUED",INVALID:"INVALID",DUPLICATE:"DUPLICATE"}[checked.status],payload={...checked.payload,channelIdentity:identity};if(!status)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");const [[size]]=await tx.query("SELECT LENGTH(CAST(CAST(? AS JSON) AS CHAR CHARSET utf8mb4)) AS bytes",[JSON.stringify(payload)]);if(!Number.isSafeInteger(Number(size.bytes))||Number(size.bytes)<1)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");if(Number(size.bytes)>131072){status="INVALID";payload={channelIdentity:identity};checked.errors.push({rowNo:1,field:"payload",code:"SALES_IMPORT_ORDER_INVALID"});}const terminal=status!=="QUEUED",duplicate=checked.duplicate;
     const [inserted]=await tx.execute(`INSERT INTO sales_intake_orders (source_type,source_order_key,source_order_key_hash,channel_code,external_order_id,external_order_id_hash,schema_version,transport_request_id,transport_idempotency_key_hash,payload_hash,safe_payload,first_row_no,last_row_no,line_count,status,processing_event_id,external_order_key_id,sales_order_id,sales_order_number,result_code,created_at,updated_at,completed_at)
      VALUES ('CHANNEL',?,?,?,?,?,'1.0',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[input.idempotencyKey,keyHash,identity.code,group.externalOrderId,salesSourceHash(group.externalOrderId),input.requestId,keyHash,hash,JSON.stringify(payload),1,group.lastRowNo,checked.payload?.document?.lines.length??group.payload.lines.length,status,group.processingEventId,duplicate?.externalOrderKeyId??null,duplicate?.salesOrderId||null,duplicate?.salesOrderNumber??"",checked.errors[0]?.code??"",nowMs,nowMs,terminal?nowMs:null]);
     const id=Number(inserted.insertId);for(const error of checked.errors)await tx.execute("INSERT INTO sales_intake_errors (intake_order_id,row_no,field_path,error_code,safe_message,created_at) VALUES (?,?,?,?,?,?)",[id,error.rowNo,error.field,error.code,"來源訂單未通過驗證，請檢查指定欄位",nowMs]);result=await this.#channelResult(tx,{id,status,completed_at:terminal?nowMs:null,external_order_key_id:duplicate?.externalOrderKeyId},identity);
    }
    const last=await this.#channel(context,"SUBMIT",signal);if(last.code!==identity.code||last.serviceId!==identity.serviceId)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");signal?.throwIfAborted();return result;
   },{signal,timeoutMs:this.config.transactionTimeoutMs});
  }catch(error){if(error.code==="SALES_SOURCE_HASH_COLLISION"){await this.logger?.error("sales.channel_source_hash_collision","Channel source identity collision",{severity:"critical"});return {outcome:"VALIDATION_FAILED",intakeOrderId:null,errors:[{code:"SALES_SOURCE_HASH_COLLISION",field:"idempotencyKey"}]};}return {outcome:"TECHNICAL_RETRY",requestId:input.requestId,retryAfterSeconds:2};}
 }
 #fence(tx,signal,previous){return requireSalesImportWorker(tx,this.authorize,signal,previous);}
 async #actor(tx,intake,signal){
  if(intake.source_type==="CSV"){
   const [[job]]=await tx.query("SELECT confirmed_by FROM sales_import_jobs WHERE id=?",[intake.import_job_id]);if(!job)throw salesError("SALES_IMPORT_NOT_FOUND");return requireSalesImportActorById(tx,Number(job.confirmed_by));
  }
  const identity=json(intake.safe_payload)?.channelIdentity,verified=await this.#channel(identity,"PROCESS",signal);
  if(verified.code!==intake.channel_code||verified.serviceId!==identity?.serviceId)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
  return {id:null,username:`service:${verified.serviceId}`,roles:[],permissions:[]};
 }
 async #job(tx,intake,token,actor){
  if(intake.source_type!=="CSV")return;
  salesEventId(token);const [[job]]=await tx.query("SELECT status,lease_owner,lease_until,confirmed_by FROM sales_import_jobs WHERE id=? FOR UPDATE",[intake.import_job_id]);
  const [[clock]]=await tx.query("SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED) AS now_ms");
  if(!job||job.status!=="PROCESSING"||job.lease_owner!==token||![Number(job.lease_until),Number(clock.now_ms)].every(Number.isSafeInteger)||Number(job.lease_until)<=Number(clock.now_ms)||Number(job.confirmed_by)!==actor.id)throw salesError("CONCURRENT_OPERATION");
  return Number(job.lease_until);
 }
 async #endEffect(tx,intake,token,actor,signal,fence){
  if(intake.source_type==="CHANNEL"&&(await this.#actor(tx,intake,signal)).username!==actor.username)throw salesError("SALES_EVENT_CONFLICT");
  const expiresAt=await this.#job(tx,intake,token,actor),fresh=await this.#fence(tx,signal,fence);
  if(expiresAt!==undefined&&expiresAt<=fresh.nowMs)throw salesError("CONCURRENT_OPERATION");
 }
 async #operation(tx,intake,actor,nowMs){
  await assertShipmentEventAdmissionInTransaction(this.database,tx,{eventId:intake.processing_event_id});
  try{const [row]=await tx.execute(`INSERT INTO sales_operation_requests (event_id,command_type,target_type,target_id,request_hash,status,actor_user_id,actor_label,created_at,updated_at)
   VALUES (?,'PROCESS_INTAKE','INTAKE_ORDER',?,?,'IN_PROGRESS',?,?,?,?)`,[intake.processing_event_id,intake.id,intake.payload_hash,actor.id,actor.username,nowMs,nowMs]);return {id:Number(row.insertId)};}
  catch(error){if((error.cause?.code??error.code)!=="ER_DUP_ENTRY")throw error;const [[row]]=await tx.query("SELECT * FROM sales_operation_requests WHERE event_id=? FOR UPDATE",[intake.processing_event_id]);
   return {id:Number(row?.id),replay:this.#replay(row,intake,actor)};
  }
 }
 #replay(row,intake,actor){
  if(!row||row.command_type!=="PROCESS_INTAKE"||row.target_type!=="INTAKE_ORDER"||Number(row.target_id)!==Number(intake.id)||row.request_hash!==intake.payload_hash||(row.actor_user_id===null?null:Number(row.actor_user_id))!==actor.id||actor.id===null&&row.actor_label!==actor.username)throw salesError("SALES_EVENT_CONFLICT");
  if(row.status!=="SUCCEEDED")throw salesError("CONCURRENT_OPERATION");
  const result=json(row.result_summary);
  if(row.result_type!=="INTAKE_RESULT"||!result||!["SUCCEEDED","DUPLICATE"].includes(result.status)||!(result.salesOrderId===null||Number.isSafeInteger(result.salesOrderId)&&result.salesOrderId>0)||typeof result.salesOrderNumber!=="string"||!/^SO-\d{6}-\d{6}$/u.test(result.salesOrderNumber)||typeof result.isArchived!=="boolean"||!Array.isArray(result.warnings)||result.warnings.length>20||result.warnings.some(code=>typeof code!=="string"||!/^[A-Z_]{1,80}$/u.test(code)))throw salesError("SALES_EVENT_CONFLICT");
  return {status:result.status,salesOrderId:result.salesOrderId,salesOrderNumber:result.salesOrderNumber,isArchived:result.isArchived,warnings:result.warnings};
 }
 #result(intake,warnings=[]){return {status:intake.status,salesOrderId:intake.sales_order_id===null?null:Number(intake.sales_order_id),salesOrderNumber:intake.sales_order_number,isArchived:false,warnings};}
 async #complete(tx,intake,operation,result,nowMs){
  const [op]=await tx.execute("UPDATE sales_operation_requests SET status='SUCCEEDED',result_type='INTAKE_RESULT',result_id=?,result_summary=?,completed_at=?,updated_at=? WHERE id=? AND status='IN_PROGRESS'",[result.salesOrderId,JSON.stringify(result),nowMs,nowMs,operation.id]);
  const [child]=await tx.execute("UPDATE sales_intake_orders SET status=?,sales_order_id=?,sales_order_number=?,completed_at=?,updated_at=? WHERE id=? AND status IN ('QUEUED','PROCESSING')",[result.status,result.salesOrderId,result.salesOrderNumber,nowMs,nowMs,intake.id]);
  if(op.affectedRows!==1||child.affectedRows!==1)throw salesError("CONCURRENT_OPERATION");
 }
 async process(request){
  if(!request||Object.keys(request).some(key=>!["intakeOrderId","jobClaimToken","signal"].includes(key))||!Number.isSafeInteger(request.intakeOrderId)||request.intakeOrderId<1)throw salesError("SALES_INPUT_INVALID");
  const {intakeOrderId,jobClaimToken,signal}=request;if(jobClaimToken!==undefined)salesEventId(jobClaimToken);let original;
  // Reject an untrusted runtime before the advisory read; the transaction still revalidates its fresh fence.
  const principal=await this.authorize?.();
  if(!principal||principal.signal!==signal||signal?.aborted!==false||typeof principal.leaseOwner!=="string"||!principal.leaseOwner)throw salesError("SALES_DEPENDENCY_UNAVAILABLE");
  const [[candidate]]=await this.database.query("SELECT id,processing_event_id,payload_hash FROM sales_intake_orders WHERE id=?",[intakeOrderId]);
  if(!candidate)throw salesError("SALES_IMPORT_NOT_FOUND");
  const eventAdmissionId=salesEventId(candidate.processing_event_id);
  try{return await this.operations.run(this.database,async tx=>{
   const fence=await this.#fence(tx,signal),[[initial]]=await tx.query("SELECT * FROM sales_intake_orders WHERE id=?",[intakeOrderId]);if(!initial)throw salesError("SALES_IMPORT_NOT_FOUND");
   if(Number(initial.id)!==Number(candidate.id)||initial.processing_event_id!==eventAdmissionId||initial.payload_hash!==candidate.payload_hash)throw salesError("CONCURRENT_OPERATION");
   const actor=await this.#actor(tx,initial,signal);original={intake:initial,actor};
   if(terminal.includes(initial.status)){let result=this.#result(initial);if(initial.status!=="FAILED"){const [[operation]]=await tx.query("SELECT * FROM sales_operation_requests WHERE event_id=?",[initial.processing_event_id]);result=this.#replay(operation,initial,actor);if(result.status!==initial.status||result.salesOrderId!==(initial.sales_order_id===null?null:Number(initial.sales_order_id))||result.salesOrderNumber!==initial.sales_order_number)throw salesError("SALES_EVENT_CONFLICT");}await this.#fence(tx,signal,fence);return result;}
   const operation=await this.#operation(tx,initial,actor,fence.nowMs);await this.#job(tx,initial,jobClaimToken,actor);const [[intake]]=await tx.query("SELECT * FROM sales_intake_orders WHERE id=? FOR UPDATE",[intakeOrderId]);
   if(!intake||intake.processing_event_id!==initial.processing_event_id||intake.payload_hash!==initial.payload_hash||!["QUEUED","PROCESSING"].includes(intake.status))throw salesError("SALES_EVENT_CONFLICT");if(operation.replay){await this.#fence(tx,signal,fence);return operation.replay;}
   if(intake.source_type==="CSV"&&!this.config.importChannelCodes.includes(intake.channel_code))throw salesError("SALES_IMPORT_ORDER_INVALID");
   const hash=salesSourceHash(intake.external_order_id);if(!hash.equals(Buffer.from(intake.external_order_id_hash))){await this.logger?.error("sales.source_hash_collision","Source identity collision",{intakeOrderId,severity:"critical"});throw salesError("SALES_SOURCE_HASH_COLLISION");}
   const [[existing]]=await tx.query("SELECT * FROM sales_external_order_keys WHERE channel_code=? AND external_order_id_hash=?",[intake.channel_code,hash]);
   if(existing){if(existing.external_order_id!==intake.external_order_id){await this.logger?.error("sales.source_hash_collision","Source identity collision",{intakeOrderId,severity:"critical"});throw salesError("SALES_SOURCE_HASH_COLLISION");}if(existing.status!=="SUCCEEDED")throw salesError("CONCURRENT_OPERATION");
    if(intake.source_type==="CHANNEL"&&intake.channel_code==="HKTVMALL")await this.#requireOriginalStore(tx,existing.id,json(intake.safe_payload).channelIdentity);
    const result={status:"DUPLICATE",salesOrderId:existing.sales_order_id===null?null:Number(existing.sales_order_id),salesOrderNumber:existing.sales_order_number,isArchived:Boolean(existing.is_order_archived),warnings:existing.payload_hash===intake.payload_hash?[]:["EXTERNAL_ORDER_PAYLOAD_CONFLICT"]};await tx.execute("UPDATE sales_intake_orders SET external_order_key_id=?,safe_payload=?,result_code=? WHERE id=?",[existing.id,JSON.stringify({warnings:result.warnings,...(intake.source_type==="CHANNEL"?{channelIdentity:json(intake.safe_payload).channelIdentity}:{})}),result.warnings[0]??"",intakeOrderId]);await this.#complete(tx,intake,operation,result,fence.nowMs);await this.#endEffect(tx,intake,jobClaimToken,actor,signal,fence);return result;
   }
   const stored=json(intake.safe_payload);if(!stored||stored.channelCode!==intake.channel_code||stored.externalOrderId!==intake.external_order_id||stored.document?.eventId!==intake.processing_event_id)throw salesError("SALES_IMPORT_ORDER_INVALID");
   const number=await this.orders.sequence.nextNumberInTransaction(tx,{documentType:"SALES_ORDER",nowMs:fence.nowMs});
   const [key]=await tx.execute("INSERT INTO sales_external_order_keys (channel_code,external_order_id,external_order_id_hash,source_type,payload_hash,status,claimed_at,updated_at) VALUES (?,?,?,?,?,'PROCESSING',?,?)",[intake.channel_code,intake.external_order_id,hash,intake.source_type,intake.payload_hash,fence.nowMs,fence.nowMs]);
   await tx.execute("UPDATE sales_intake_orders SET status='PROCESSING',external_order_key_id=? WHERE id=?",[key.insertId,intakeOrderId]);
   const trace=intake.source_type==="CSV"
    ?await readSalesImportTrace(tx,Number(intake.import_job_id),actor.id,"sales_import.confirmed"):{};
   const draft=await this.orders.createIntakeDraftInTransaction(tx,{trace,document:stored.document,actor,eventId:intake.processing_event_id,nowMs:fence.nowMs,number,source:{type:intake.source_type,intakeOrderId,externalOrderKeyId:Number(key.insertId),channelCode:intake.channel_code,externalOrderId:intake.external_order_id}});
   await tx.execute("UPDATE sales_intake_orders SET sales_order_id=?,sales_order_number=? WHERE id=?",[draft.salesOrder.id,number,intakeOrderId]);
   const confirmed=await this.confirmation.confirmIntakeDraftInTransaction(tx,{trace,order:draft.salesOrder,actor,eventId:intake.processing_event_id,nowMs:fence.nowMs}),result={status:"SUCCEEDED",salesOrderId:confirmed.salesOrder.id,salesOrderNumber:number,isArchived:false,warnings:[...new Set([...draft.warnings,...confirmed.warnings].map(w=>w.code))]};
   await tx.execute("UPDATE sales_external_order_keys SET status='SUCCEEDED',sales_order_id=?,sales_order_number=?,updated_at=? WHERE id=? AND status='PROCESSING'",[result.salesOrderId,number,fence.nowMs,key.insertId]);await this.#complete(tx,intake,operation,result,fence.nowMs);await this.#endEffect(tx,intake,jobClaimToken,actor,signal,fence);return result;
  },{signal,timeoutMs:this.config.transactionTimeoutMs,eventAdmissionId});}
  catch(error){if(!original||!businessErrors.includes(error.code))throw error;
   return this.operations.run(this.database,async tx=>{
    const fence=await this.#fence(tx,signal);
    await assertShipmentEventAdmissionInTransaction(this.database,tx,{eventId:eventAdmissionId});
    const actor=await this.#actor(tx,original.intake,signal);if(actor.id!==original.actor.id||actor.id===null&&actor.username!==original.actor.username)throw salesError("SALES_EVENT_CONFLICT");await this.#job(tx,original.intake,jobClaimToken,actor);const [[intake]]=await tx.query("SELECT * FROM sales_intake_orders WHERE id=? FOR UPDATE",[intakeOrderId]);
    if(!intake||intake.processing_event_id!==original.intake.processing_event_id||intake.payload_hash!==original.intake.payload_hash||!["QUEUED","PROCESSING"].includes(intake.status))throw salesError("CONCURRENT_OPERATION");
    await tx.execute("UPDATE sales_intake_orders SET status='FAILED',result_code=?,completed_at=?,updated_at=? WHERE id=?",[error.code,fence.nowMs,fence.nowMs,intakeOrderId]);await tx.execute("INSERT INTO sales_intake_errors (intake_order_id,row_no,field_path,error_code,safe_message,created_at) VALUES (?,?,?,?,?,?)",[intakeOrderId,intake.first_row_no,error.publicDetails?.field??"order",error.code,"來源訂單未能建立，請檢查指定欄位",fence.nowMs]);
    await this.#endEffect(tx,intake,jobClaimToken,actor,signal,fence);return this.#result({...intake,status:"FAILED"});
   },{signal,timeoutMs:this.config.transactionTimeoutMs,eventAdmissionId});
  }
 }
}
