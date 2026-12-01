import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { SalesOrderService } from "../../../src/modules/sales/SalesOrderService.js";
import { validateSalesOrderInput, SALES_ORDER_CREATE_INPUT, SALES_ORDER_UPDATE_INPUT } from "../../../src/handlers/sales/salesSchemas.js";
import { CreateSalesOrderHandler } from "../../../src/handlers/sales-orders/createSalesOrderHandler.js";
import { UpdateSalesOrderHandler } from "../../../src/handlers/sales-orders/updateSalesOrderHandler.js";
import { prepareSalesDocument } from "../../../src/modules/sales/prepareSalesDocument.js";
import { validateQuotationInput, quotationLifecycleRequest } from "../../../src/handlers/sales-quotations/salesQuotationSchemas.js";
import { validateSalesDocument } from "../../../src/modules/sales/salesValidation.js";
const input=()=>({eventId:randomUUID(),customerId:1,currencyCode:"HKD",fulfillmentWarehouseId:1,orderDate:"2026-10-06",lines:[{skuId:1,skuUomId:1,quantity:"1.5",unitSellingPrice:"0.3333"}]});
test("TC-016 Manual Draft SO normalizes editable decimal input and merges compatible lines",()=>{const body=input();body.lines.push({...body.lines[0]});const result=validateSalesDocument(validateSalesOrderInput(body));assert.equal(result.document.lines[0].quantity,"3.000000");assert.equal(result.document.lines[0].unitSellingPrice,"0.3333");assert.equal(typeof SalesOrderService.prototype.create,"function");});
test("TC-016 Manual create rejects source/status/shipping/discount/tax and authoritative totals",()=>{for(const field of ['sourceType','status','shippingAddress','discount','tax','totalAmount','customerName','hasBackorder'])assert.throws(()=>validateSalesOrderInput({...input(),[field]:"spoof"}),{code:"SALES_INPUT_INVALID"});});
test("TC-016 SO bodies retain financial input types without framework coercion",()=>{for(const field of ['quantity','unitSellingPrice']){const body=input();body.lines[0][field]=1;assert.throws(()=>validateSalesOrderInput(body),{code:"SALES_INPUT_INVALID"});}for(const field of ['reservedBaseQuantity','backorderedBaseQuantity','fulfilledBaseQuantity','orderedBaseQuantity','trackingPolicy']){const body=input();body.lines[0][field]=1;assert.throws(()=>validateSalesOrderInput(body),{code:"SALES_INPUT_INVALID"});}});
test("TC-017 SO update requires version and accepts only editable line identifiers",()=>{assert.throws(()=>validateSalesOrderInput(input(),true),{code:"SALES_INPUT_INVALID"});const body={...input(),version:1};body.lines[0].id=9;assert.equal(validateSalesOrderInput(body,true).lines[0].id,9);assert.equal(SALES_ORDER_UPDATE_INPUT.additionalProperties,false);assert.equal(SALES_ORDER_CREATE_INPUT.additionalProperties,false);});
test("TC-016 SO date bounds and valid Warehouse identity remain domain requirements",()=>{for(const change of [{orderDate:"2026-02-30"},{requestedDeliveryDate:"2026-10-05"},{fulfillmentWarehouseId:0},{lines:[]}])assert.throws(()=>validateSalesDocument({...input(),...change}));});
test("TC-016 SO merge limit applies after merging but different business prices conflict",()=>{const body=input();body.lines=Array.from({length:101},()=>({...body.lines[0]}));assert.equal(validateSalesDocument(body).document.lines.length,1);body.lines[1].unitSellingPrice="1";assert.throws(()=>validateSalesDocument(body),{code:"SALES_LINE_MERGE_CONFLICT"});});
test("TC-018 Manual Draft handlers retain fresh Sales write preflight and domain idempotency",()=>{for(const Handler of [CreateSalesOrderHandler,UpdateSalesOrderHandler]){assert.deepEqual(Handler.api.authorizationPolicies[0].options.permissions,["sales.view","sales.mgmt"]);assert.equal(Handler.api.idempotency.enabled,true);assert.equal(typeof Handler.prototype.authorizeRequest,"function");assert.ok(Handler.api.path.startsWith('/api/v1/sales-orders'));}});

test("BT-M1 UOM conversion identifies the original quantity row after compatible lines merge", async () => {
  const body = input();
  body.lines = [
    { ...body.lines[0], quantity: "1" },
    { ...body.lines[0], quantity: "1" },
    { ...body.lines[0], skuId: 2, skuUomId: 2 }
  ];
  const { document } = validateSalesDocument(body);
  const providers = {
    customers: { async getSalesSnapshotInTransaction() { return { status: "active" }; } },
    businessMaster: { async assertCurrencyUsableInTransaction() {} },
    items: { async getSalesSnapshotsInTransaction() {
      return [1, 2].map(id => ({ skuId: id, salesUom: { skuUomId: id, toBaseFactor: 1 } }));
    } }
  };
  await assert.rejects(
    prepareSalesDocument({}, document, 0, providers, body.lines),
    { code: "SALES_UOM_CONVERSION_INVALID", statusCode: 400, publicDetails: { field: "lines[2].quantity", lineNo: 3 } }
  );
});

test("BT-M2 invalid document formats identify the field and one-based line", () => {
  const body = input();
  body.lines.push({ ...body.lines[0], unitSellingPrice: "0.12345" });
  const { eventId, fulfillmentWarehouseId, orderDate, ...common } = body;
  const quotation = { ...common, eventId, quotationDate: orderDate, validUntil: orderDate };
  const nested = { eventId, version: 1, order: { ...common, fulfillmentWarehouseId, orderDate } };
  const lineError = { code: "SALES_INPUT_INVALID", statusCode: 400, publicDetails: { field: "lines[1].unitSellingPrice", lineNo: 2 } };
  assert.throws(() => validateSalesOrderInput(body), lineError);
  assert.throws(() => validateQuotationInput(quotation), lineError);
  assert.throws(() => quotationLifecycleRequest({ input: { body: nested } }, "CONVERT"), {
    ...lineError, publicDetails: { field: "order.lines[1].unitSellingPrice", lineNo: 2 }
  });
  assert.throws(() => validateSalesOrderInput({ ...input(), currencyCode: "hkd" }), {
    code: "SALES_INPUT_INVALID", statusCode: 400, publicDetails: { field: "currencyCode" }
  });
});
