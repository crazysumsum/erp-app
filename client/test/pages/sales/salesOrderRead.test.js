import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { Quasar } from "quasar";
import { h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/services/sales.js",()=>({default:{listOrders:vi.fn(),getOrder:vi.fn(),listReservationAudit:vi.fn()}}));
vi.mock("@/services/referenceLookups.js",()=>({searchCustomerReferences:vi.fn().mockResolvedValue([]),searchWarehouseReferences:vi.fn().mockResolvedValue([])}));
import sales from "@/services/sales.js";
import { httpClient } from "@/framework/http/HttpClient.js";
import List, {page as listPage} from "@/pages/sales/SalesOrdersPage.vue";
import Detail, {page as detailPage} from "@/pages/sales/SalesOrderDetailPage.vue";
import {useSessionStore} from "@/stores/session.js";
import menu from "@config/menu.js";
const order={id:8,number:"SO-202610-000008",status:"DRAFT",sourceType:"QUOTATION",sourceQuotationId:19,channelCode:"",externalOrderId:"",version:2,customerId:2,customerCode:"C2",customerName:"歷史客戶",fulfillmentWarehouseId:6,warehouseCode:"W6",warehouseName:"倉庫",currencyCode:"HKD",orderDate:"2026-10-06",requestedDeliveryDate:null,paymentTermName:"30 天",customerPoReference:"PO",notes:"<script>unsafe()</script>",totalAmount:"6.6666",createdAt:Date.now(),updatedAt:Date.now(),lineCount:1,hasBackorder:false,backorderLineCount:0,isArchived:false,lines:[{id:11,lineNo:1,skuId:3,skuUomId:5,skuCode:"SKU3",skuName:"歷史貨品",itemName:"品項",uomCode:"EA",quantity:"2.000000",orderedBaseQuantity:"2",reservedBaseQuantity:"0",backorderedBaseQuantity:"0",fulfilledBaseQuantity:"0",cancelledBaseQuantity:"0",unitSellingPrice:"3.3333",lineAmount:"6.6666",lineNote:""}],allowedActions:["edit"],history:[{id:4,sequence:1,fromStatus:null,toStatus:"DRAFT",action:"created",reason:"",actorLabel:"合成用戶",occurredAt:Date.now(),version:1}],historyTruncated:false,currentMaster:{customer:{customerCode:"C2",customerName:"目前客戶",status:"blocked"},skus:[{skuId:3,skuCode:"SKU3",skuName:"目前貨品",itemName:"品項",skuStatus:"inactive",itemStatus:"active"}]}};
let wrapper;
async function open(path,permissions=["sales.view"]){const router=createRouter({history:createMemoryHistory(),routes:[{...listPage,component:List},{...detailPage,component:Detail},{path:"/customer-returns/:id",component:{render:()=>h("div")}},{path:"/sales/imports/:id",component:{render:()=>h("div")}}]});await router.push(path);await router.isReady();useSessionStore().user={id:1,permissions,roles:[]};wrapper=mount({render:()=>h(RouterView)},{global:{plugins:[Quasar,router]},attachTo:document.body});await flushPromises();return router;}
beforeEach(()=>{setActivePinia(createPinia());vi.clearAllMocks();sales.listOrders.mockResolvedValue({rows:[order],rowsNumber:1});sales.getOrder.mockResolvedValue(order);});
afterEach(()=>{wrapper?.unmount();wrapper=null;vi.restoreAllMocks();document.body.innerHTML="";});
describe("TC-019 Active SO inquiry",()=>{
 it("keeps menus and direct read routes view-only, hides management actions from Viewer",async()=>{expect(listPage.requires.permissions).toEqual(["sales.view"]);expect(detailPage.requires.permissions).toEqual(["sales.view"]);expect(menu.groups.some(group=>group.name===listPage.menu.group)).toBe(true);await open("/sales/orders");expect(wrapper.text()).toContain(order.number);expect(wrapper.text()).toContain("HKD 6.67");expect(wrapper.text()).not.toContain("新增銷售訂單");expect(sales.listOrders).toHaveBeenCalledWith(expect.objectContaining({page:1,rowsPerPage:20,sortBy:"orderDate",descending:true}));});
 it("persists exact number, external source and status filters in the URL",async()=>{const router=await open("/sales/orders?number=SO-202610-000008&channelCode=WEB&externalOrderId=case%25&status=DRAFT&hasBackorder=false");expect(sales.listOrders).toHaveBeenCalledWith(expect.objectContaining({number:order.number,channelCode:"WEB",externalOrderId:"case%",status:"DRAFT",hasBackorder:"false"}));await wrapper.find('input[aria-label="訂單編號（精確）"]').setValue("SO-202610-000009");await wrapper.findAll("button").find(b=>b.text()==="搜尋").trigger("click");await flushPromises();expect(router.currentRoute.value.query.number).toBe("SO-202610-000009");});
 it("retains unsent filter input when loading synchronizes only pagination",async()=>{let resolve;sales.listOrders.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const router=await open("/sales/orders");const input=wrapper.find('input[aria-label="訂單編號（精確）"]');await input.setValue("SO-190001-999999");resolve({rows:[order],rowsNumber:1});await flushPromises();expect(router.currentRoute.value.query.page).toBe("1");expect(input.element.value).toBe("SO-190001-999999");await wrapper.findAll("button").find(b=>b.text()==="搜尋").trigger("click");await flushPromises();expect(router.currentRoute.value.query.number).toBe("SO-190001-999999");});
 it("accepts off-page positive IDs and refuses unsafe ID input",async()=>{const router=await open("/sales/orders");const customer=wrapper.find('input[aria-label="客戶代碼、名稱或 ID"]'),warehouse=wrapper.find('input[aria-label="倉庫代碼、名稱或 ID"]');for(const value of ["0","-1","1.5","9007199254740992"]){await customer.setValue(value);await customer.trigger("keydown",{key:"Enter",keyCode:13});await flushPromises();await wrapper.findAll("button").find(b=>b.text()==="搜尋").trigger("click");await flushPromises();expect(router.currentRoute.value.query.customerId).toBeUndefined();}await customer.setValue("123");await customer.trigger("keydown",{key:"Enter",keyCode:13});await warehouse.setValue("456");await warehouse.trigger("keydown",{key:"Enter",keyCode:13});await flushPromises();await wrapper.findAll("button").find(b=>b.text()==="搜尋").trigger("click");await flushPromises();expect(router.currentRoute.value.query.customerId).toBe("123");expect(router.currentRoute.value.query.warehouseId).toBe("456");expect(sales.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({customerId:"123",warehouseId:"456"}));});
 it("ignores an old filter response when a new search has already completed",async()=>{let resolve;sales.listOrders.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const router=await open("/sales/orders?page=2");sales.listOrders.mockResolvedValue({rows:[],rowsNumber:0});await router.push({query:{number:"SO-190001-999999"}});await flushPromises();expect(router.currentRoute.value.query.page).toBe("1");resolve({rows:[order],rowsNumber:1});await flushPromises();expect(router.currentRoute.value.query.page).toBe("1");expect(router.currentRoute.value.query.number).toBe("SO-190001-999999");expect(wrapper.text()).toContain("沒有符合條件的未封存銷售訂單");});
 it("uses server actions and shows snapshots, current references and the source link safely", async () => {
  const get = vi.spyOn(httpClient, "get")
   .mockResolvedValueOnce({ items:[], hasMore:false })
   .mockResolvedValueOnce({ items:[{id:"31",number:"FUL-31",status:"SHIPPED"}], hasMore:false })
   .mockResolvedValueOnce({ items:[{id:"32",number:"SHP-32",status:"SHIPPED"}], total:1, page:1, pageSize:100, hasMore:false });
  sales.getOrder.mockResolvedValue({...order,allowedActions:[]});
  await open("/sales/orders/8", ["sales.view","sales.mgmt","fulfillment.view"]);
  expect(wrapper.get("tbody").text()).toContain("6.6666");
  expect(wrapper.text()).not.toContain("編輯草稿");
  for (const text of ["未封存","歷史客戶","目前客戶","歷史貨品","目前貨品",order.notes,"合成用戶"])
   expect(wrapper.text()).toContain(text);
  expect(wrapper.find('a[href="/sales/quotations/19"]').exists()).toBe(true);
  expect(wrapper.find("script").exists()).toBe(false);
  const references = wrapper.get('section[aria-labelledby="sales-downstream-title"]');
  expect(references.text()).toContain("FUL-31");
  expect(references.text()).toContain("SHP-32");
  expect(references.text()).toContain("已出貨");
  expect(references.find("a").exists()).toBe(false);
  expect(get.mock.calls.map(([path, {params}]) => [path, params.salesOrderId, params.view]))
   .toEqual([["/api/v1/fulfillments",8,"active"],["/api/v1/fulfillments",8,"finalized"],["/api/v1/shipments",8,undefined]]);
  get.mockClear();
  wrapper.unmount();

  sales.getOrder.mockResolvedValue({...order,sourceType:"CSV",sourceQuotationId:null,sourceImportJobId:27,allowedActions:[]});
  await open("/sales/orders/8");
  expect(wrapper.text()).toContain("下游履約資料需具備履約檢視權限");
  expect(wrapper.text()).not.toContain("FUL-31");
  expect(wrapper.text()).not.toContain("SHP-32");
  expect(get).not.toHaveBeenCalled();
  expect(wrapper.get('a[href="/sales/imports/27"]').text()).toBe("查看來源匯入結果");
 });
 it("shows backorder and all exact base quantities without claiming Inventory effects",async()=>{sales.getOrder.mockResolvedValue({...order,hasBackorder:true,backorderLineCount:1,lines:[{...order.lines[0],orderedBaseQuantity:"9007199254740992",backorderedBaseQuantity:"9007199254740992"}]});await open("/sales/orders/8");expect(wrapper.text()).toContain("有欠貨");expect(wrapper.text()).toContain("9007199254740992");expect(wrapper.text()).not.toContain("確認訂單");});
 it("pages all detail lines and explicitly warns on truncated history",async()=>{sales.getOrder.mockResolvedValue({...order,historyTruncated:true,lineCount:25,lines:Array.from({length:25},(_,i)=>({...order.lines[0],id:i+1,lineNo:i+1}))});await open("/sales/orders/8");expect(wrapper.text()).toContain("1–20 of 25");await wrapper.find('button[aria-label="Next page"]').trigger("click");await flushPromises();expect(wrapper.text()).toContain("21–25 of 25");expect(wrapper.text()).toContain("最近 100 項");});
 it("retries detail errors and shows an empty Active list without automatic Archive search",async()=>{sales.getOrder.mockRejectedValueOnce(new Error("載入失敗")).mockResolvedValue(order);await open("/sales/orders/8");expect(wrapper.text()).toContain("載入失敗");await wrapper.findAll("button").find(b=>b.text()==="重試").trigger("click");await flushPromises();expect(wrapper.text()).toContain(order.number);wrapper.unmount();sales.listOrders.mockResolvedValue({rows:[],rowsNumber:0});await open("/sales/orders?q=missing");expect(wrapper.text()).toContain("沒有符合條件的未封存銷售訂單");expect(sales.getOrder).toHaveBeenCalledTimes(2);});
});

describe("Customer returns on the sales order detail", () => {
 const endpoint = "/api/v1/customer-returns";
 const row = { id:"42", returnNumber:"CRT-42", shipmentNumber:"SH-012", status:"POSTED" };

 async function expandReturns() {
  const disclosure = wrapper.get("#sales-returns-title + details");
  disclosure.element.open = true;
  await disclosure.trigger("toggle");
  await flushPromises();
  return disclosure;
 }

 it("shows and loads only the current order's returns on expansion for returns viewers", async () => {
  const get = vi.spyOn(httpClient, "get").mockResolvedValue({ items:[row], total:1, page:1, pageSize:20 });
  await open("/sales/orders/8");
  expect(wrapper.find("#sales-returns-title").exists()).toBe(false);
  expect(get).not.toHaveBeenCalled();
  wrapper.unmount();

  await open("/sales/orders/8", ["sales.view", "returns.view"]);
  expect(wrapper.get("summary").text()).toBe("查看客戶退貨");
  expect(get).not.toHaveBeenCalled();
  const disclosure = await expandReturns();
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(endpoint, {
   params:{ salesOrderId:8, page:1, pageSize:20 }, signal:expect.any(AbortSignal)
  });
  expect(disclosure.get('a[href="/customer-returns/42"]').text()).toBe("CRT-42");
  expect(disclosure.text()).toContain("已過帳");
  expect(disclosure.text()).toContain("出貨單編號 SH-012");
 });

 it("retries the requested return page after failure without displaying stale return links", async () => {
  const firstPage = Array.from({length:20}, (_, index) => ({
   ...row, id:String(42+index), returnNumber:`CRT-${42+index}`
  }));
  const get = vi.spyOn(httpClient, "get")
   .mockResolvedValueOnce({ items:firstPage, total:21, page:1, pageSize:20 })
   .mockRejectedValueOnce(new Error("synthetic connection error"))
   .mockResolvedValueOnce({ items:[{...row,id:"1",returnNumber:"CRT-1"}], total:21, page:2, pageSize:20 });
  await open("/sales/orders/8", ["sales.view", "returns.view"]);
  const disclosure = await expandReturns();
  await disclosure.get('nav button:last-child').trigger("click");
  await flushPromises();
  expect(disclosure.get('[role="alert"]').text()).toBe("暫時無法載入客戶退貨。");
  expect(disclosure.find('a[href="/customer-returns/42"]').exists()).toBe(false);
  await disclosure.get("button").trigger("click");
  await flushPromises();
  expect(get.mock.calls.map(([, options]) => options.params.page)).toEqual([1,2,2]);
  expect(disclosure.get('a[href="/customer-returns/1"]').text()).toBe("CRT-1");
  expect(disclosure.get('nav button:last-child').attributes("disabled")).toBeDefined();
 });

 it("distinguishes an empty return list from a denied or invalid response", async () => {
  vi.spyOn(httpClient, "get")
   .mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status:403 }))
   .mockResolvedValueOnce({ items:[{...row,id:"../8"}], total:1, page:1, pageSize:20 })
   .mockResolvedValueOnce({ items:[], total:0, page:1, pageSize:20 });
  await open("/sales/orders/8", ["sales.view", "returns.view"]);
  const disclosure = await expandReturns();
  expect(disclosure.get('[role="alert"]').text()).toBe("沒有權限查看客戶退貨。");
  await disclosure.get("button").trigger("click");
  await flushPromises();
  expect(disclosure.get('[role="alert"]').text()).toBe("暫時無法載入客戶退貨。");
  expect(disclosure.find("a").exists()).toBe(false);
  await disclosure.get("button").trigger("click");
  await flushPromises();
  expect(disclosure.get('[role="status"]').text()).toBe("此訂單沒有客戶退貨。");
 });
});

describe("FR-INQ-009 reservation creation and release history",()=>{
 const section=()=>wrapper.get('[aria-labelledby="reservation-audit-title"]');
 const event={id:71,reservationId:128,action:"reservation.create",outcome:"SUCCEEDED",quantity:3,
  occurredAt:1798400000000,actorLabel:"sales.backorderAllocate",eventId:"12345678-1234-4234-8234-123456789abc"};
 it("loads on demand for a Sales viewer and pages independently by time",async()=>{
  sales.listReservationAudit.mockResolvedValueOnce({rows:[event],rowsNumber:21})
   .mockResolvedValueOnce({rows:[{...event,id:72,action:"reservation.release",outcome:"REJECTED",quantity:null,eventId:null}],rowsNumber:21});
  await open("/sales/orders/8");
  expect(sales.listReservationAudit).not.toHaveBeenCalled();
  expect(section().get("button").text()).toBe("查看預留紀錄");
  await section().get("button").trigger("click");
  await flushPromises();
  expect(sales.listReservationAudit).toHaveBeenCalledWith(8,expect.objectContaining({page:1,rowsPerPage:20,sortBy:"occurredAt",descending:true}));
  for(const value of ["建立預留","成功",event.actorLabel,event.eventId,"128"])expect(section().get("tbody").text()).toContain(value);
  section().getComponent({name:"QTable"}).vm.$emit("request",{pagination:{page:2,rowsPerPage:20,sortBy:"occurredAt",descending:true}});
  await flushPromises();
  expect(sales.listReservationAudit).toHaveBeenLastCalledWith(8,expect.objectContaining({page:2}));
  for(const value of ["釋放預留","已拒絕","—"])expect(section().get("tbody").text()).toContain(value);
  expect(section().text()).not.toContain(event.eventId);
 });
 it("keeps retries local and discards a pending response after changing orders",async()=>{
  let finish;
  sales.listReservationAudit.mockRejectedValueOnce(Object.assign(new Error("private diagnostic"),{status:403,code:"PERMISSION_STALE"}))
   .mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}))
   .mockResolvedValueOnce({rows:[],rowsNumber:0});
  const router=await open("/sales/orders/8");
  await section().get("button").trigger("click");
  await flushPromises();
  expect(section().text()).not.toContain("private diagnostic");
  expect(section().text()).toContain("權限已變更，請重新整理");
  await section().get('button[aria-label="重試"]').trigger("click");
  const signal=sales.listReservationAudit.mock.calls[1][1].signal;
  sales.getOrder.mockResolvedValueOnce({...order,id:9,number:"SO-202610-000009"});
  await router.push("/sales/orders/9");
  await flushPromises();
  expect(signal.aborted).toBe(true);
  await section().get("button").trigger("click");
  await flushPromises();
  finish({rows:[event],rowsNumber:1});
  await flushPromises();
  expect(sales.listReservationAudit).toHaveBeenLastCalledWith(9,expect.any(Object));
  expect(section().text()).toContain("沒有預留建立或釋放紀錄");
  expect(section().text()).not.toContain(event.actorLabel);
 });
});
