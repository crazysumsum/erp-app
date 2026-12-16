import {DOMWrapper,flushPromises,mount} from "@vue/test-utils";
import {createPinia,setActivePinia} from "pinia";
import {Quasar} from "quasar";
import {createMemoryHistory,createRouter} from "vue-router";
import {afterEach,beforeEach,describe,it,expect,vi} from "vitest";
vi.mock("@/services/fulfillment.js",async original=>({...await original(),default:{listQueue:vi.fn(),listFulfillments:vi.fn(),createFulfillment:vi.fn()}}));
import service from "@/services/fulfillment.js";
import Queue,{page as queuePage} from "@/pages/fulfillment/FulfillmentQueuePage.vue";
import List,{page as listPage} from "@/pages/fulfillment/FulfillmentsPage.vue";
import Create from "@/components/fulfillment/FulfillmentCreatePanel.vue";
import {useSessionStore} from "@/stores/session.js";
import menu from "@config/menu.js";
const order={id:"1",salesOrderNumber:"SO-1",salesOrderStatus:"CONFIRMED",version:1,customerId:"2",customerCode:"C2",customerName:"<script>unsafe</script>",warehouseId:"3",warehouseCode:"W3",warehouseName:"倉庫",orderDate:"2026-10-01",requestedDeliveryDate:null,updatedAt:Date.UTC(2026,9,1,18,23),hasBackorder:true,hasActiveWork:false,lines:[{id:"11",lineNo:1,skuId:"7",skuCode:"SKU1",skuName:"貨品",orderedBaseQuantity:"9",reservedOutstandingBaseQuantity:"5",activeClaimedBaseQuantity:"2",fulfillableBaseQuantity:"3",backorderedBaseQuantity:"4",fulfilledBaseQuantity:"0"}]};
const result=items=>({items,page:1,pageSize:20,hasMore:false,nextCursor:null});let wrapper;
async function open(component,definition,path=definition.path,permissions=["fulfillment.view"]){const router=createRouter({history:createMemoryHistory(),routes:[{path:queuePage.path,component:Queue,meta:{title:queuePage.title}},{path:listPage.path,component:List,meta:{title:listPage.title}},{path:"/fulfillments/:id",component:{template:"<p>詳情</p>"}}]});await router.push(path);await router.isReady();useSessionStore().user={id:1,roles:[],permissions};wrapper=mount(component,{global:{plugins:[Quasar,router]},attachTo:document.body});await flushPromises();return router;}
beforeEach(()=>{setActivePinia(createPinia());vi.clearAllMocks();sessionStorage.clear();service.listQueue.mockResolvedValue(result([order]));service.listFulfillments.mockResolvedValue(result([{id:"9",number:"FUL-1",status:"PICKED",salesOrderNumber:"SO-1",customer:{code:"C2",name:"客戶"},warehouse:{code:"W3",name:"倉庫"},lineCount:1,hasShortPick:false,updatedAt:1700000000000}]));});
afterEach(()=>{wrapper?.unmount();wrapper=null;document.body.innerHTML="";vi.restoreAllMocks();});
describe("TASK021 Queue/Create/List",()=>{
 it("uses view-only routes/menu, safe server quantities and hides Create from Viewer",async()=>{expect(queuePage.requires.permissions).toEqual(["fulfillment.view"]);expect(listPage.requires.permissions).toEqual(["fulfillment.view"]);expect(menu.groups.some(row=>row.name===queuePage.menu.group)).toBe(true);await open(Queue,queuePage);expect(wrapper.text()).toContain("SO-1");expect(wrapper.text()).toContain(order.customerName);expect(wrapper.find("script").exists()).toBe(false);expect(wrapper.findAll("button").some(button=>button.text()==="建立履約工作")).toBe(false);});
 it("shows the Queue update in Hong Kong time across the UTC date boundary",async()=>{
  await open(Queue,queuePage);
  const index=wrapper.findAll("thead th").findIndex(cell=>cell.text()==="更新時間");
  expect(index).toBeGreaterThanOrEqual(0);
  const expected=new Intl.DateTimeFormat("zh-HK",{timeZone:"Asia/Hong_Kong",dateStyle:"short",timeStyle:"short"}).format(order.updatedAt);
  expect(wrapper.findAll("tbody tr:first-child td")[index].text()).toBe(expected);
 });
 it("uses only returned opaque cursor, retains page in URL and resets cursor on new filters",async()=>{service.listQueue.mockResolvedValueOnce({...result([order]),hasMore:true,nextCursor:"opaque_next"});const router=await open(Queue,queuePage);await wrapper.findAll("button").find(button=>button.attributes("aria-label")==="下一頁").trigger("click");await flushPromises();expect(router.currentRoute.value.query.cursor).toBe("opaque_next");expect(service.listQueue).toHaveBeenLastCalledWith(expect.objectContaining({page:2,cursor:"opaque_next"}));await wrapper.find('input[aria-label="銷售訂單編號／客戶代碼"]').setValue("SO-2");await wrapper.findAll("button").find(button=>button.text()==="搜尋").trigger("click");await flushPromises();expect(router.currentRoute.value.query.q).toBe("SO-2");expect(router.currentRoute.value.query.cursor).toBeUndefined();expect(router.currentRoute.value.query.page).toBe("1");
  await router.push({query:{...router.currentRoute.value.query,page:"2",cursor:"opaque_next"}});
  await flushPromises();
  await wrapper.get('input[aria-label="銷售訂單編號／客戶代碼"]').setValue("unsubmitted");
  await wrapper.findAllComponents({name:"QSelect"}).find(node=>node.find('[aria-label="每頁列數"]').exists()).vm.$emit("update:modelValue",50);
  await flushPromises();
  expect(router.currentRoute.value.query).toMatchObject({q:"SO-2",page:"1",pageSize:"50"});
  expect(router.currentRoute.value.query.cursor).toBeUndefined();
  expect(service.listQueue).toHaveBeenLastCalledWith(expect.objectContaining({q:"SO-2",page:1,pageSize:50}));
 });
 it("distinguishes loading/error/empty and refuses invalid direct URL without fetch",async()=>{await open(Queue,queuePage,"/fulfillment/queue?salesOrderStatus=DRAFT");expect(service.listQueue).not.toHaveBeenCalled();expect(wrapper.find('[role="alert"]').exists()).toBe(true);});
 it("loads direct second-page List with cursor and displays server status/actions safely",async()=>{
  await open(List,listPage,"/fulfillments?view=finalized&page=2&cursor=opaque");
  expect(service.listFulfillments).toHaveBeenCalledWith(expect.objectContaining({view:"finalized",page:2,cursor:"opaque"}));
  expect(wrapper.text()).toContain("已揀貨");
  expect(wrapper.text()).toContain("FUL-1");
  const link=new URL(wrapper.get('a[href^="/fulfillments/9?"]').attributes("href"),"https://erp.test");
  expect(link.pathname).toBe("/fulfillments/9");
  expect(Object.fromEntries(link.searchParams)).toEqual({view:"finalized",page:"2",cursor:"opaque"});
 });
 it("round-trips and clears created and picked Hong Kong day boundaries across an offset change",async()=>{
  const router=await open(List,listPage);
  // Hong Kong advanced its clocks on 1979-05-13. A fixed +08:00 would include an extra hour.
  const dates=[
   ["建立日期由","createdFrom","1979-05-13",Date.parse("1979-05-12T16:00:00Z")],
   ["建立日期至","createdTo","1979-05-13",Date.parse("1979-05-13T14:59:59.999Z")],
   ["揀貨日期由","pickedFrom","1979-05-14",Date.parse("1979-05-13T15:00:00Z")],
   ["揀貨日期至","pickedTo","1979-05-15",Date.parse("1979-05-15T14:59:59.999Z")]
  ];
  const input=label=>wrapper.get(`input[aria-label="${label}（香港時間）"]`);
  const search=async()=>{await wrapper.findAll("button").find(button=>button.text()==="搜尋").trigger("click");await flushPromises();};
  for(const [label,,date] of dates)await input(label).setValue(date);
  await search();
  for(const [label,key,date,ms] of dates){
   expect(router.currentRoute.value.query[key]).toBe(String(ms));
   expect(service.listFulfillments).toHaveBeenLastCalledWith(expect.objectContaining({[key]:ms}));
   expect(input(label).element.value).toBe(date);
   await input(label).setValue("");
  }
  await search();
  for(const [label,key] of dates){
   expect(router.currentRoute.value.query).not.toHaveProperty(key);
   expect(service.listFulfillments.mock.lastCall[0]).not.toHaveProperty(key);
   expect(input(label).element.value).toBe("");
  }
 });
 it("refuses invalid date URL without a render exception or HTTP call",async()=>{await open(List,listPage,"/fulfillments?createdFrom=bogus");expect(service.listFulfillments).not.toHaveBeenCalled();expect(wrapper.find('[role="alert"]').exists()).toBe(true);});
 it("preserves Create quantities on409 and requires explicit reload",async()=>{const router=createRouter({history:createMemoryHistory(),routes:[{path:"/",component:{template:"<div/>"}}]});await router.push("/");await router.isReady();useSessionStore().user={id:1,roles:[],permissions:["fulfillment.view","fulfillment.operation"]};wrapper=mount(Create,{props:{source:order,onSave:service.createFulfillment},global:{plugins:[Quasar,router]},attachTo:document.body});await flushPromises();service.createFulfillment.mockRejectedValueOnce({status:409,code:"FULFILLABLE_QUANTITY_CHANGED"});await wrapper.find("form").trigger("submit");await flushPromises();expect(wrapper.find('input[aria-label="計劃數量：SKU1"]').element.value).toBe("3");expect(wrapper.text()).toContain("重新載入");expect(wrapper.find('[role="alert"]').exists()).toBe(true);});
 it("recovers a persisted unknown Create with the original actor-bound intent without another form",async()=>{const original={eventId:"12345678-1234-1234-1234-123456789012",salesOrderId:1,salesOrderVersion:1,lines:[{salesOrderLineId:11,plannedBaseQuantity:"3"}]};sessionStorage.setItem("fulfillment.create:1",JSON.stringify(original));service.createFulfillment.mockResolvedValue({outcome:{id:"9",number:"FUL-9",status:"DRAFT",version:1},fulfillment:{id:"9",salesOrderId:"1"},salesOrder:{id:"1"}});await open(Queue,queuePage,queuePage.path,["fulfillment.view","fulfillment.operation"]);await wrapper.findAll("button").find(button=>button.text()==="恢復原建立操作").trigger("click");await flushPromises();expect(service.createFulfillment).toHaveBeenCalledExactlyOnceWith(original);expect(sessionStorage.getItem("fulfillment.create:1")).toBeNull();expect(wrapper.text()).toContain("已建立履約工作 FUL-9");});
 it("keeps an unknown original journal byte-identical after403 recovery and refresh",async()=>{const original=JSON.stringify({eventId:"12345678-1234-1234-1234-123456789012",salesOrderId:1,salesOrderVersion:1,lines:[{salesOrderLineId:11,plannedBaseQuantity:"3"}]});sessionStorage.setItem("fulfillment.create:1",original);service.createFulfillment.mockRejectedValue({status:403,code:"PERMISSION_STALE"});await open(Queue,queuePage,queuePage.path,["fulfillment.view","fulfillment.operation"]);await wrapper.findAll("button").find(button=>button.text()==="恢復原建立操作").trigger("click");await flushPromises();expect(sessionStorage.getItem("fulfillment.create:1")).toBe(original);wrapper.unmount();await open(Queue,queuePage,queuePage.path,["fulfillment.view","fulfillment.operation"]);expect(wrapper.text()).toContain("恢復原建立操作");expect(service.createFulfillment).toHaveBeenCalledTimes(1);expect(wrapper.findAll("button").find(button=>button.text()==="建立履約工作").attributes('disabled')).toBeDefined();});
 for(const [component,definition]of [[Queue,queuePage],[List,listPage]])it(`hydrates ${definition.name} direction/pageSize from URL as actual select values`,async()=>{await open(component,definition,definition.path+"?descending=false&pageSize=50");const select=wrapper.findAllComponents({name:"QSelect"});expect(select.find(node=>node.props('label')==='排序方向').props('modelValue')).toBe(false);expect(select.find(node=>node.find('[aria-label="每頁列數"]').exists()).props('modelValue')).toBe(50);});
 it("treats only definitive postclaim409 as rejected and preserves recovered quantities for explicit correction",async()=>{const original={eventId:"12345678-1234-1234-1234-123456789012",salesOrderId:1,salesOrderVersion:1,lines:[{salesOrderLineId:11,plannedBaseQuantity:"3"}]};sessionStorage.setItem("fulfillment.create:1",JSON.stringify(original));service.listQueue.mockResolvedValue(result([{...order,lines:[{...order.lines[0],fulfillableBaseQuantity:"2"}]}]));service.createFulfillment.mockRejectedValueOnce({status:409,code:"RESERVATION_CLAIM_CONFLICT"});await open(Queue,queuePage,queuePage.path,["fulfillment.view","fulfillment.operation"]);await wrapper.findAll("button").find(button=>button.text()==="恢復原建立操作").trigger("click");await flushPromises();expect(sessionStorage.getItem("fulfillment.create:1")).toBeNull();await wrapper.findAll("button").find(button=>button.text()==="建立履約工作").trigger("click");await flushPromises();const body=new DOMWrapper(document.body);expect(body.find('input[aria-label="計劃數量：SKU1"]').element.value).toBe("3");});
 it("does not let an old response replace a newer filter or advertise empty while loading",async()=>{let resolve;service.listQueue.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const router=await open(Queue,queuePage);expect(wrapper.text()).toContain("載入中");expect(wrapper.text()).not.toContain("目前沒有可履約訂單");const signal=service.listQueue.mock.calls[0][0].signal;service.listQueue.mockResolvedValue(result([]));await router.push({query:{q:"new"}});await flushPromises();resolve(result([order]));await flushPromises();expect(signal.aborted).toBe(true);expect(wrapper.text()).not.toContain("SO-1");expect(wrapper.text()).toContain("沒有符合篩選條件的可履約訂單");});
 it("renders a fixed read error and explicit retry without leaking server details",async()=>{service.listQueue.mockRejectedValueOnce({status:503,code:"FULFILLMENT_DEPENDENCY_UNAVAILABLE",message:"SELECT private",requestId:"12345678-1234-1234-1234-123456789012"});await open(Queue,queuePage);expect(wrapper.text()).toContain("相關服務暫時不可用");expect(wrapper.text()).toContain("請求識別碼：12345678-1234-1234-1234-123456789012");expect(wrapper.text()).not.toContain("SELECT");service.listQueue.mockResolvedValue(result([]));await wrapper.findAll("button").find(button=>button.text()==="重新載入").trigger("click");await flushPromises();expect(wrapper.find('[role="alert"]').exists()).toBe(false);expect(wrapper.text()).toContain("目前沒有可履約訂單");});
 it("does not discard unreadable original state or auto-submit another actor's journal",async()=>{sessionStorage.setItem("fulfillment.create:1","not-json");sessionStorage.setItem("fulfillment.create:99",JSON.stringify({eventId:"other"}));await open(Queue,queuePage,queuePage.path,["fulfillment.view","fulfillment.operation"]);expect(wrapper.text()).toContain("無法讀取已保存的原操作");expect(wrapper.findAll("button").find(button=>button.text()==="建立履約工作").attributes('disabled')).toBeDefined();expect(sessionStorage.getItem("fulfillment.create:1")).toBe("not-json");expect(service.createFulfillment).not.toHaveBeenCalled();});
});
