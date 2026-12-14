import { flushPromises, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { Quasar } from "quasar";
import { createMemoryHistory, createRouter } from "vue-router";
import { expect, it, vi } from "vitest";
import Panel from "@/components/fulfillment/ShipmentConfirmationPanel.vue";
import { confirm } from "@/framework/ui/confirm.js";
import fulfillment from "@/services/fulfillment.js";
import shipment from "@/services/shipment.js";
import { useSessionStore } from "@/stores/session.js";

vi.mock("@/framework/ui/confirm.js",()=>({confirm:vi.fn()}));
vi.mock("@/services/fulfillment.js",()=>({default:{getFulfillment:vi.fn(),getPickList:vi.fn()}}));
vi.mock("@/services/shipment.js",async original=>{
 const real=await original();
 return {...real,default:{...real.default,confirm:vi.fn(),getOperation:vi.fn()}};
});

const fulfillmentNumber="FUL-202611-000008";
const pickedLine=(id,quantity,skuCode="SKU-A")=>({
 id,pickedBaseQuantity:quantity,plannedBaseQuantity:quantity,allocatedBaseQuantity:quantity,shortBaseQuantity:"0",
 shippedBaseQuantity:"0",reversedBaseQuantity:"0",skuCode,baseUom:{code:"EA"}
});
const pickedAllocation=(id,lineId,binCode="BIN-A")=>({
 id,fulfillmentLineId:lineId,status:"ACTIVE",binCode,lotNumber:"",expiryDate:null,
 allocatedBaseQuantity:"1",releasedBaseQuantity:"0",pickedBaseQuantity:"1"
});
const pickedPage=(lines,items,nextCursor=null)=>({
 fulfillment:{id:"8",number:fulfillmentNumber,status:"PICKED",version:3,lines,
  allocations:{items,hasMore:nextCursor!==null,nextCursor}}
});

async function mountPanel(lines){

 const pinia=createPinia(),store=useSessionStore(pinia);
 store.user={id:1,roles:[],permissions:["fulfillment.view","fulfillment.operation","inventory.view"]};
 const router=createRouter({history:createMemoryHistory(),routes:[
  {path:"/",component:{template:"<div/>"}},
  {path:"/fulfillments/:id",component:{template:"<div/>"}}
 ]});
 await router.push("/");
 await router.isReady();
 const wrapper=mount(Panel,{props:{
  document:{id:"9",version:1,status:"DRAFT",fulfillmentId:"8",fulfillment:{id:"8",number:fulfillmentNumber},
   allowedActions:["confirm"],lines:lines.map(line=>({fulfillmentLineId:line.id,shippedBaseQuantity:line.pickedBaseQuantity}))}
 },global:{plugins:[pinia,Quasar,router]},attachTo:document.body});
 const button=label=>wrapper.findAll("button").find(value=>value.text()===label);
 return {wrapper,button};
}

it("shows the visible stocktake and next action after Shipment confirmation is rejected", async () => {
 const lines=[pickedLine("11","1")];
 fulfillment.getFulfillment.mockResolvedValue(pickedPage(lines,[pickedAllocation("12","11")]));
 confirm.mockResolvedValue(true);
 shipment.confirm.mockRejectedValueOnce({status:409,code:"FULFILLMENT_STATE_CONFLICT",details:{
  cause:"STOCKTAKE_LOCK",binCode:"BIN-A",stocktakeLock:{stocktakeNumber:"ST-201",binCode:"BIN-A",count:1}
 }}).mockRejectedValueOnce({status:409,code:"FULFILLMENT_STATE_CONFLICT",details:{
  cause:"STOCKTAKE_LOCK",binCode:"BIN-A"
 }});
 const {wrapper,button}=await mountPanel(lines);
 try {
  await button("載入完整出貨庫位摘要").trigger("click");
  await flushPromises();
  await button("提交確認出貨").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("盤點 ST-201");
  expect(wrapper.get('[role="alert"]').text()).toContain("待盤點過帳或取消後再試");
  expect(shipment.confirm).toHaveBeenCalledTimes(1);
  await button("提交確認出貨").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("請聯絡庫存人員");
  expect(wrapper.get('[role="alert"]').text()).not.toContain("ST-201");
  expect(shipment.getOperation).not.toHaveBeenCalled();
  shipment.confirm.mockRejectedValueOnce({code:"NETWORK_ERROR"});
  shipment.getOperation.mockRejectedValue({status:404,code:"FULFILLMENT_NOT_FOUND"});
  await button("提交確認出貨").trigger("click");
  await flushPromises();
  const original=shipment.confirm.mock.lastCall[1];
  const key="shipment.confirm:1:9",saved=sessionStorage.getItem(key);
  expect(JSON.parse(saved).intent).toEqual(original);
  for(const code of ["IDEMPOTENCY_IN_PROGRESS","IDEMPOTENCY_RESULT_UNAVAILABLE"]){
   shipment.confirm.mockRejectedValueOnce({status:409,code});
   await button("以原操作重新提交").trigger("click");
   await flushPromises();
   expect(shipment.confirm.mock.lastCall[1]).toEqual(original);
   expect(sessionStorage.getItem(key)).toBe(saved);
   expect(button("查詢原確認結果")).toBeDefined();
   expect(button("提交確認出貨")).toBeUndefined();
  }
 } finally {
  wrapper.unmount();
  sessionStorage.clear();
 }
});


it("loads all allocation pages for a picked shipment without requesting a Pick List", async () => {
 vi.clearAllMocks();
 const lines=[pickedLine("11","50"),pickedLine("12","50"),pickedLine("13","1","SKU-END")];
 const firstPage=Array.from({length:100},(_,index)=>pickedAllocation(String(index+1),index<50?"11":"12","BIN-Z"));
 const last=pickedAllocation("101","13","BIN-A");
 fulfillment.getFulfillment.mockResolvedValueOnce(pickedPage(lines,firstPage,"100"))
  .mockResolvedValueOnce(pickedPage(lines,[last]));
 const {wrapper,button}=await mountPanel(lines);
 try {
  await button("載入完整出貨庫位摘要").trigger("click");
  await flushPromises();
  expect(fulfillment.getPickList).not.toHaveBeenCalled();
  expect(fulfillment.getFulfillment).toHaveBeenCalledTimes(2);
  expect(fulfillment.getFulfillment).toHaveBeenNthCalledWith(1,"8",{signal:expect.any(AbortSignal)});
  expect(fulfillment.getFulfillment).toHaveBeenNthCalledWith(2,"8",{allocationAfterId:"100",signal:expect.any(AbortSignal)});
  expect(wrapper.text()).toContain("完整摘要共 101 筆庫位／批號，3 行。");
  expect(wrapper.get("tbody tr").text()).toContain("SKU-END");
  expect(wrapper.get("tbody tr").text()).toContain("BIN-A");
  expect(wrapper.get("tbody tr").text()).toContain("1 EA");
  expect(button("提交確認出貨").element.disabled).toBe(false);
 } finally {
  wrapper.unmount();
 }
});
