import assert from "node:assert/strict";
import test from "node:test";
import { validateSalesOrderQuery, validateReservationAuditQuery } from "../../../src/modules/sales/SalesInquiryService.js";
test("TC-044 common order views have an explicit allowlist",()=>{
 for(const view of ["all","mine","outstanding","backorder","finalized"])assert.equal(validateSalesOrderQuery({view}).view,view);
 assert.throws(()=>validateSalesOrderQuery({view:"created_by=7"}),{code:"SALES_INPUT_INVALID"});
});

test("FR-INQ-009 reservation audit accepts only bounded time pagination",()=>{
 assert.deepEqual(validateReservationAuditQuery(),{page:1,pageSize:20,sortBy:"occurredAt",descending:true});
 const valid={page:2,pageSize:100,sortBy:"occurredAt",descending:false};
 assert.deepEqual(validateReservationAuditQuery(valid),valid);
 for(const input of [null,[],{action:"reservation.release"},{reservationId:2},{targetId:1},{page:0},{pageSize:101},
  {pageSize:0},{page:Number.MAX_SAFE_INTEGER,pageSize:2},{sortBy:"id"},{descending:"false"}]){
  assert.throws(()=>validateReservationAuditQuery(input),{code:"SALES_INPUT_INVALID"});
 }
});
