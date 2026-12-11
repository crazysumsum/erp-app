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
vi.mock("@/services/fulfillment.js",()=>({default:{getPickList:vi.fn()}}));
vi.mock("@/services/shipment.js",async original=>{
 const real=await original();
 return {...real,default:{...real.default,confirm:vi.fn(),getOperation:vi.fn()}};
});

it("shows the visible stocktake and next action after Shipment confirmation is rejected", async () => {
 const pinia=createPinia(),store=useSessionStore(pinia);
 store.user={id:1,roles:[],permissions:["fulfillment.view","fulfillment.operation","inventory.view"]};
 const router=createRouter({history:createMemoryHistory(),routes:[
  {path:"/",component:{template:"<div/>"}},
  {path:"/fulfillments/:id",component:{template:"<div/>"}}
 ]});
 await router.push("/");
 await router.isReady();
 fulfillment.getPickList.mockResolvedValue({
  status:"PICKED",id:"8",lines:[{id:"11",pickedBaseQuantity:"1"}],
  rows:[{allocationId:"12",skuCode:"SKU-A",binCode:"BIN-A",pickedBaseQuantity:"1",baseUomCode:"EA"}]
 });
 confirm.mockResolvedValue(true);
 shipment.confirm.mockRejectedValueOnce({status:409,code:"FULFILLMENT_STATE_CONFLICT",details:{
  cause:"STOCKTAKE_LOCK",binCode:"BIN-A",stocktakeLock:{stocktakeNumber:"ST-201",binCode:"BIN-A",count:1}
 }}).mockRejectedValueOnce({status:409,code:"FULFILLMENT_STATE_CONFLICT",details:{
  cause:"STOCKTAKE_LOCK",binCode:"BIN-A"
 }});
 const wrapper=mount(Panel,{props:{
  document:{id:"9",version:1,status:"DRAFT",fulfillmentId:"8",allowedActions:["confirm"],
   lines:[{fulfillmentLineId:"11",shippedBaseQuantity:"1"}]}
 },global:{plugins:[pinia,Quasar,router]},attachTo:document.body});
 const button=label=>wrapper.findAll("button").find(value=>value.text()===label);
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
