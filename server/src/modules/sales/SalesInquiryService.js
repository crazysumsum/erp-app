import { asciiPredicate } from "../../services/mysqldatabase/asciiPredicate.js";
import { createHash } from "node:crypto";
import { CustomerLookupService } from "../customer/CustomerLookupService.js";
import { InventoryInquiryService } from "../inventory/InventoryInquiryService.js";
import { ItemLookupService } from "../item/ItemLookupService.js";
import { readSalesOrderDetail } from "./SalesOrderService.js";
import { requireSalesActor } from "./salesAuthorization.js";
import { salesDate } from "./salesValidation.js";
import { salesError } from "./salesErrors.js";
const statuses=["DRAFT","CONFIRMING","CONFIRMED","PARTIALLY_FULFILLED","COMPLETED","CANCELLED","CLOSED"],sources=["MANUAL","QUOTATION","CSV","CHANNEL"];
const sort={number:"sales_order_number",customerCode:"customer_code_snapshot",customerName:"customer_name_snapshot",orderDate:"order_date",updatedAt:"updated_at",status:"status",sourceType:"source_type",totalAmount:"total_amount"};
export function validateSalesOrderQuery(input={}){
 const fields=["page","pageSize","q","number","status","sourceType","channelCode","externalOrderId","customerId","warehouseId","hasBackorder","orderDateFrom","orderDateTo","updatedFrom","updatedTo","sortBy","descending","view"];
 if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(key=>!fields.includes(key)))throw salesError("SALES_INPUT_INVALID");
 const query={...input,page:input.page??1,pageSize:input.pageSize??20,sortBy:input.sortBy??"orderDate",descending:input.descending??true};
 if(query.view!==undefined&&!["all","mine","outstanding","backorder","finalized"].includes(query.view))throw salesError("SALES_INPUT_INVALID",{field:"view"});
 if(!Number.isSafeInteger(query.page)||query.page<1||!Number.isSafeInteger(query.pageSize)||query.pageSize<1||query.pageSize>100||!Number.isSafeInteger((query.page-1)*query.pageSize)||!Object.hasOwn(sort,query.sortBy)||typeof query.descending!=="boolean")throw salesError("SALES_INPUT_INVALID");
 for(const field of ["customerId","warehouseId"])if(query[field]!==undefined&&(!Number.isSafeInteger(query[field])||query[field]<1))throw salesError("SALES_INPUT_INVALID",{field});
 for(const field of ["q","number","channelCode","externalOrderId"])if(query[field]!==undefined&&(typeof query[field]!=="string"||query[field].length>(field==="channelCode"?50:190)))throw salesError("SALES_INPUT_INVALID",{field});
 for(const [field,allowed] of [["status",statuses],["sourceType",sources]])if(query[field]!==undefined){query[field]=Array.isArray(query[field])?query[field]:[query[field]];if(!query[field].length||query[field].length>allowed.length||query[field].some(value=>!allowed.includes(value)))throw salesError("SALES_INPUT_INVALID",{field});}
 if(query.hasBackorder!==undefined&&typeof query.hasBackorder!=="boolean")throw salesError("SALES_INPUT_INVALID",{field:"hasBackorder"});
 for(const suffix of ["From","To"]){if(query["orderDate"+suffix]!==undefined)salesDate(query["orderDate"+suffix],"orderDate"+suffix);if(query["updated"+suffix]!==undefined&&(!Number.isSafeInteger(query["updated"+suffix])||query["updated"+suffix]<0))throw salesError("SALES_INPUT_INVALID",{field:"updated"+suffix});}
 for(const prefix of ["orderDate","updated"])if(query[prefix+"From"]!==undefined&&query[prefix+"To"]!==undefined&&query[prefix+"From"]>query[prefix+"To"])throw salesError("SALES_INPUT_INVALID",{field:prefix});
 return query;
}
export function validateSalesAuditQuery(input={}) {
 const fields=["page","pageSize","targetType","targetId","action","actorId","occurredFrom","occurredTo","sortBy","descending"];
 if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(key=>!fields.includes(key)))throw salesError("SALES_INPUT_INVALID");
 const query={...input,page:input.page??1,pageSize:input.pageSize??20,sortBy:input.sortBy??"occurredAt",descending:input.descending??true};
 if(!Number.isSafeInteger(query.page)||query.page<1||!Number.isSafeInteger(query.pageSize)||query.pageSize<1||query.pageSize>100||!Number.isSafeInteger((query.page-1)*query.pageSize)||query.sortBy!=="occurredAt"||typeof query.descending!=="boolean")throw salesError("SALES_INPUT_INVALID");
 for(const key of ["actorId","targetId","occurredFrom","occurredTo"])if(query[key]!==undefined&&(!Number.isSafeInteger(query[key])||query[key]<(key.startsWith("occurred")?0:1)))throw salesError("SALES_INPUT_INVALID",{field:key});
 if(query.targetType!==undefined&&!["ORDER","QUOTATION","IMPORT_JOB","EXPORT_JOB","ARCHIVE_BATCH"].includes(query.targetType)||query.action!==undefined&&(typeof query.action!=="string"||query.action.length>80)||query.occurredFrom!==undefined&&query.occurredTo!==undefined&&query.occurredFrom>query.occurredTo)throw salesError("SALES_INPUT_INVALID");
 return query;
}
export function validateReservationAuditQuery(input={}) {
 const fields=["page","pageSize","sortBy","descending"];
 if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(key=>!fields.includes(key)||input[key]===null)){
  throw salesError("SALES_INPUT_INVALID");
 }
 return validateSalesAuditQuery(input);
}
export function salesOrderWhere(query){
 const clauses=[],values=[];
 if(query.number!==undefined){const number=asciiPredicate("sales_order_number=?",query.number);clauses.push(number.sql);values.push(...number.params);}
 for(const [field,column] of [["customerId","customer_id"],["warehouseId","fulfillment_warehouse_id"],["hasBackorder","has_backorder"]])if(query[field]!==undefined){clauses.push(`${column}=?`);values.push(query[field]);}
 for(const [field,column] of [["status","status"],["sourceType","source_type"]])if(query[field]){clauses.push(`${column} IN (${query[field].map(()=>"?").join(",")})`);values.push(...query[field]);}
 if(query.externalOrderId){
  const channel=query.channelCode ? asciiPredicate("channel_code=?",query.channelCode) : null;
  clauses.push(`external_order_key_id IN (SELECT id FROM sales_external_order_keys WHERE external_order_id_hash=? AND BINARY external_order_id=BINARY ? AND is_order_archived=0${channel?" AND "+channel.sql:""})`);
  values.push(createHash("sha256").update(query.externalOrderId).digest(),query.externalOrderId);
  if(channel) values.push(...channel.params);
 } else if(query.channelCode){
  const channel=asciiPredicate("channel_code_snapshot=?",query.channelCode);
  clauses.push(channel.sql);
  values.push(...channel.params);
 }
 if(query.q){
  const escaped=query.q.replace(/[!%_]/gu,value=>`!${value}`);
  const number=asciiPredicate("sales_order_number=?",query.q);
  clauses.push(`(${number.sql} OR customer_code_snapshot LIKE ? ESCAPE '!' OR customer_name_snapshot LIKE ? ESCAPE '!' OR customer_po_reference=?)`);
  values.push(...number.params,`${escaped}%`,`%${escaped}%`,query.q);
 }
 for(const [prefix,column] of [["orderDate","order_date"],["updated","updated_at"]])for(const [suffix,operator] of [["From",">="],["To","<="]])if(query[prefix+suffix]!==undefined){clauses.push(`${column}${operator}?`);values.push(query[prefix+suffix]);}
 return {where:clauses.length?` WHERE ${clauses.join(" AND ")}`:"",values};
}
const summarySelect=`id,sales_order_number,status,source_type,source_quotation_id,channel_code_snapshot,external_order_id_snapshot,version,customer_id,customer_code_snapshot,customer_name_snapshot,currency_code,
 fulfillment_warehouse_id,warehouse_code_snapshot,warehouse_name_snapshot,DATE_FORMAT(order_date,'%Y-%m-%d') AS order_date,line_count,total_amount,has_backorder,backorder_line_count,created_at,updated_at`;
export function toSalesOrderSummary(row){return {id:Number(row.id),number:row.sales_order_number,status:row.status,sourceType:row.source_type,sourceQuotationId:row.source_quotation_id===null?null:Number(row.source_quotation_id),channelCode:row.channel_code_snapshot,externalOrderId:row.external_order_id_snapshot,
 version:Number(row.version),customerId:Number(row.customer_id),customerCode:row.customer_code_snapshot,customerName:row.customer_name_snapshot,currencyCode:row.currency_code,fulfillmentWarehouseId:Number(row.fulfillment_warehouse_id),warehouseCode:row.warehouse_code_snapshot,warehouseName:row.warehouse_name_snapshot,
 orderDate:row.order_date,lineCount:Number(row.line_count),totalAmount:String(row.total_amount),hasBackorder:Boolean(row.has_backorder),backorderLineCount:Number(row.backorder_line_count),createdAt:Number(row.created_at),updatedAt:Number(row.updated_at)};}
export function salesListSelection(query,actorId,outstanding=false){
   const {where:filterWhere,values}=salesOrderWhere(query),constraints=[];
   let where=filterWhere;
   outstanding=outstanding||query.view==="outstanding";
   if(query.view==="mine"){constraints.push("created_by=?");values.push(actorId);}
   if(query.view==="backorder")constraints.push("has_backorder=1");
   if(query.view==="finalized")constraints.push("status IN ('COMPLETED','CLOSED','CANCELLED')");
   if(outstanding)constraints.push("status IN ('CONFIRMED','PARTIALLY_FULFILLED') AND (SELECT 1 FROM sales_order_lines l WHERE l.sales_order_id=sales_orders.id AND l.ordered_base_quantity>l.fulfilled_base_quantity+l.cancelled_base_quantity LIMIT 1)=1");
   if(constraints.length)where+=(where?" AND ":" WHERE ")+constraints.join(" AND ");
   return {where,values,column:sort[query.sortBy],direction:query.descending?"DESC":"ASC"};
}
export async function salesListRows(tx,page){
   const [rows]=page.length?await tx.query(`SELECT ${summarySelect} FROM sales_orders WHERE id IN (${page.map(()=>"?").join(",")})`,page.map(row=>row.id)):[[]];
   const byId=new Map(rows.map(row=>[String(row.id),row]));
   // An order-wide total is meaningful only when all lines share a verified base unit.
   const [totals]=page.length?await tx.query(`SELECT l.sales_order_id,MIN(u.code) AS base_uom_code,
    SUM(l.ordered_base_quantity) AS ordered,SUM(l.reserved_outstanding_base_quantity) AS reserved,
    SUM(l.backordered_base_quantity) AS backordered,SUM(l.fulfilled_base_quantity) AS fulfilled,
    SUM(l.cancelled_base_quantity) AS cancelled,SUM(l.ordered_base_quantity-l.fulfilled_base_quantity-l.cancelled_base_quantity) AS outstanding
    FROM sales_order_lines l
    LEFT JOIN item_sku_uoms b ON b.sku_id=l.sku_id AND b.base_slot=1
    LEFT JOIN item_uoms u ON u.id=b.uom_id
    WHERE l.sales_order_id IN (${page.map(()=>"?").join(",")}) GROUP BY l.sales_order_id
    HAVING COUNT(u.id)=COUNT(*) AND COUNT(DISTINCT u.id)=1`,page.map(row=>row.id)):[[]];
   const quantities=new Map(totals.map(row=>[String(row.sales_order_id),{baseUomCode:row.base_uom_code,...Object.fromEntries(
    ["ordered","reserved","backordered","fulfilled","cancelled","outstanding"].map(key=>[key+"BaseQuantity",String(row[key])]))}]));
   return page.map(row=>({...toSalesOrderSummary(byId.get(String(row.id))),quantities:quantities.get(String(row.id))??null}));
}
export class SalesInquiryService{
 constructor({database,time,logger}={}){this.database=database;this.time=time;this.logger=logger;}
 async list({claims,input={},outstanding=false}){
  const query=validateSalesOrderQuery(input);
  return this.database.withTransaction(async tx=>{
   const actor=await requireSalesActor(tx,claims,"sales.view");
   const {where,values,column,direction}=salesListSelection(query,actor.id,outstanding);
   const [[count]]=await tx.query(`SELECT COUNT(*) AS total FROM sales_orders${where}`,values);
   const [page]=await tx.query(`SELECT id FROM sales_orders${where} ORDER BY ${column} ${direction},id ${direction} LIMIT ? OFFSET ?`,[...values,query.pageSize,(query.page-1)*query.pageSize]);
   return {items:await salesListRows(tx,page),total:Number(count.total),page:query.page,pageSize:query.pageSize};});
 }
 listOutstanding(request){return this.list({...request,outstanding:true});}
 async listReservationAudit({claims,id,input={}}) {
  if(!Number.isSafeInteger(id)||id<1)throw salesError("SALES_INPUT_INVALID",{field:"id"});
  const {page,pageSize,descending}=validateReservationAuditQuery(input);
  return this.database.withTransaction(async tx=>{
   await requireSalesActor(tx,{actorId:Number(claims.sub),claimedRoles:claims.roles,claimedPermissions:claims.permissions},"sales.view");
   const [[order]]=await tx.query("SELECT id FROM sales_orders WHERE id=?",[id]);
   if(!order)throw salesError("SALES_ORDER_NOT_FOUND");
   const inventory=new InventoryInquiryService({database:this.database,time:this.time});
   const {items,total}=await inventory.listSalesReservationAuditInTransaction(tx,{claims,salesOrderId:id,page,pageSize,descending});
   return {items,total,page,pageSize};
  });
 }
 async listAudit({claims,input={}}) {
  const query=validateSalesAuditQuery(input),clauses=[],values=[];
  if(query.action!==undefined){const action=asciiPredicate("action=?",query.action);clauses.push(action.sql);values.push(...action.params);}
  for(const [key,column] of [["targetType","target_type"],["targetId","target_id"],["actorId","actor_user_id"]])if(query[key]!==undefined){clauses.push(`${column}=?`);values.push(query[key]);}
  for(const [key,op] of [["occurredFrom",">="],["occurredTo","<="]])if(query[key]!==undefined){clauses.push(`occurred_at${op}?`);values.push(query[key]);}
  const where=clauses.length?" WHERE "+clauses.join(" AND "):"",direction=query.descending?"DESC":"ASC";
  return this.database.withTransaction(async tx=>{
   await requireSalesActor(tx,claims,"sales.view");const [[count]]=await tx.query(`SELECT COUNT(*) AS total FROM sales_audit_logs${where}`,values);
   const [rows]=await tx.query(`SELECT id,occurred_at,actor_user_id,actor_label,action,target_type,target_id,target_number,outcome,reason,event_id FROM sales_audit_logs${where} ORDER BY occurred_at ${direction},id ${direction} LIMIT ? OFFSET ?`,[...values,query.pageSize,(query.page-1)*query.pageSize]);
   return {items:rows.map(row=>({id:Number(row.id),occurredAt:Number(row.occurred_at),actorId:row.actor_user_id===null?null:Number(row.actor_user_id),actorLabel:row.actor_label,action:row.action,targetType:row.target_type,targetId:row.target_id===null?null:Number(row.target_id),targetNumber:row.target_number,outcome:row.outcome,reason:row.reason,eventId:row.event_id})),total:Number(count.total),page:query.page,pageSize:query.pageSize};
  });
 }
 async get({claims,id}){if(!Number.isSafeInteger(id)||id<1)throw salesError("SALES_INPUT_INVALID",{field:"id"});
  return this.database.withTransaction(async tx=>{const actor=await requireSalesActor(tx,claims,"sales.view"),detail=await readSalesOrderDetail(tx,id);
   const [rows]=await tx.query("SELECT id,sequence_no,from_status,to_status,action,reason,order_version_after,actor_label,occurred_at FROM sales_order_status_history WHERE sales_order_id=? ORDER BY sequence_no DESC LIMIT 101",[id]);
   const customer=await new CustomerLookupService({database:tx}).findById(detail.customerId,{purpose:"history"});
   const skus=await new ItemLookupService({database:tx,time:this.time,logger:this.logger}).findManyByIds(detail.lines.map(line=>line.skuId),{includeInactive:true});
   const [[sourceImport]] = detail.sourceType === "CSV" ? await tx.query(
    `SELECT i.import_job_id FROM sales_orders o
     JOIN sales_intake_orders i ON i.id = o.source_intake_order_id AND i.source_type = 'CSV'
     WHERE o.id = ?`, [id]) : [[]];
   return {...detail,sourceImportJobId:sourceImport ? Number(sourceImport.import_job_id) : null,isArchived:false,allowedActions:actor.permissions.includes("sales.mgmt")?(detail.status==="DRAFT"?["edit","confirm","cancel"]:detail.status==="CONFIRMED"&&detail.lines.every(line=>line.fulfilledBaseQuantity==="0")?["withdraw","cancel"]:detail.status==="PARTIALLY_FULFILLED"?["closeRemaining"]:[]):[],historyTruncated:rows.length>100,
    history:rows.slice(0,100).reverse().map(row=>({id:Number(row.id),sequence:Number(row.sequence_no),fromStatus:row.from_status,toStatus:row.to_status,action:row.action,reason:row.reason,version:Number(row.order_version_after),actorLabel:row.actor_label,occurredAt:Number(row.occurred_at)})),
    currentMaster:{customer:customer?{customerCode:customer.customerCode,customerName:customer.legalName,status:customer.status}:null,
     skus:[...skus.values()].map(sku=>({skuId:sku.skuId,skuCode:sku.skuCode,skuName:sku.skuName,itemName:sku.itemName,skuStatus:sku.skuStatus,itemStatus:sku.itemStatus}))}};
  });
 }
}
