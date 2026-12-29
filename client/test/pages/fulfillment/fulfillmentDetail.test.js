import {flushPromises,mount} from "@vue/test-utils";
import {createPinia,setActivePinia} from "pinia";
import {Quasar} from "quasar";
import {createMemoryHistory,createRouter} from "vue-router";
import {beforeEach,afterEach,it,expect,vi} from "vitest";
vi.mock("@/services/fulfillment.js",async original=>({...await original(),default:{getFulfillment:vi.fn()}}));
vi.mock("@/services/shipment.js",async original=>({...await original(),default:{
 listShippingAddresses:async()=>({items:[{addressId:"5",version:1,label:"Synthetic address",isDefault:true}]}),
 listShippingContacts:async()=>({items:[]})
}}));
import ShipmentFormPanel from "@/components/fulfillment/ShipmentFormPanel.vue";
import {savePendingShipmentOperation,shipmentOriginalReference} from "@/services/shipment.js";
import fulfillment from "@/services/fulfillment.js";
import Detail,{page as definition} from "@/pages/fulfillment/FulfillmentDetailPage.vue";
import {useSessionStore} from "@/stores/session.js";
const snapshot=()=>({fulfillment:{id:"8",number:"FUL-8",version:2,status:"PICKING",salesOrderId:"9",salesOrderNumber:"SO-9",customer:{code:"C1",name:"<script>literal</script>"},warehouse:{code:"W1",name:"Saved warehouse"},createdAt:1700000000000,updatedAt:1700000000000,notes:"<img src=x onerror=unsafe>",hasShortPick:false,lines:[{id:"11",salesOrderLineId:"12",lineNo:1,skuCode:"SKU-1",skuName:"Saved SKU",baseUom:{code:"EA"},plannedBaseQuantity:"5",allocatedBaseQuantity:"9007199254740991",pickedBaseQuantity:"3",shortBaseQuantity:"2",shippedBaseQuantity:"0",reversedBaseQuantity:"0",shortPickReason:"Saved reason",claims:{activeBaseQuantity:"3",releasedBaseQuantity:"2",consumedBaseQuantity:"0"}}],allocations:{items:[{id:"21",fulfillmentLineId:"11",binCode:"BIN-A",lotNumber:"LOT-A",expiryDate:"2026-12-31",status:"ACTIVE",allocatedBaseQuantity:"5",releasedBaseQuantity:"0",pickedBaseQuantity:"0"}],hasMore:true,nextCursor:"21"},history:{items:[{sequence:2,toStatus:"PICKING",action:"ALLOCATE",reason:"",versionAfter:2,actorLabel:"Operator",occurredAt:1700000000000}],hasMore:false,nextCursor:null},allowedActions:["printPickList"]},salesOrder:{id:"9",status:"CONFIRMED",version:1,lines:[]}});
let wrapper;
async function open(path="/fulfillments/8",permissions=["fulfillment.view"]){const router=createRouter({history:createMemoryHistory(),routes:[{path:definition.path,component:Detail,meta:{title:definition.title}},{path:"/fulfillments",component:{}},{path:"/shipments",component:{}}]});await router.push(path);await router.isReady();useSessionStore().user={id:1,roles:[],permissions};wrapper=mount(Detail,{global:{plugins:[Quasar,router]},attachTo:globalThis.document.body});await flushPromises();return router;}
beforeEach(()=>{setActivePinia(createPinia());vi.clearAllMocks();fulfillment.getFulfillment.mockResolvedValue(snapshot());});
afterEach(()=>{wrapper?.unmount();wrapper=null;globalThis.document.body.innerHTML="";});
it("refuses encoded separators and unsafe document IDs before making a request",async()=>{await open('/fulfillments/8%2F..%2Fusers');expect(fulfillment.getFulfillment).not.toHaveBeenCalled();expect(wrapper.get('[role="alert"][tabindex="-1"]').text()).toContain("識別碼不正確");});
it("retains all100saved Lines instead of silently using the table default page size",async()=>{const value=snapshot();value.fulfillment.lines=Array.from({length:100},(_,index)=>({...value.fulfillment.lines[0],id:String(index+1),lineNo:index+1,skuCode:'SKU-'+(index+1)}));fulfillment.getFulfillment.mockResolvedValueOnce(value);await open();expect(wrapper.text()).toContain('SKU-100');expect(wrapper.findAll('tbody tr')).toHaveLength(100);});
it("passes the independent descending history cursor unchanged without expanding the query contract",async()=>{const value=snapshot();value.fulfillment.history.hasMore=true;value.fulfillment.history.nextCursor=2;fulfillment.getFulfillment.mockResolvedValueOnce(value);await open();await wrapper.findAll('[role="tab"]').find(tab=>tab.text()==="狀態歷史").trigger('click');await flushPromises();await wrapper.findAll('button').find(button=>button.text()==="更早歷史").trigger('click');await flushPromises();const options=fulfillment.getFulfillment.mock.calls[1][1];expect(options.historyBeforeSequence).toBe(2);expect(Object.keys(options).sort()).toEqual(['historyBeforeSequence','signal']);});
it("renders current saved quantities without rounding or inventing current allocation from cumulative counters",async()=>{await open();expect(definition.requires.permissions).toEqual(["fulfillment.view"]);expect(wrapper.findAll('h1')).toHaveLength(1);expect(wrapper.text()).toContain("累計分配");expect(wrapper.text()).toContain("9007199254740991");expect(wrapper.text()).toContain("<script>literal</script>");expect(wrapper.find('script').exists()).toBe(false);expect(wrapper.find('img').exists()).toBe(false);expect(wrapper.find('a[href="/fulfillments/8/pick-list/print"]').exists()).toBe(true);expect(wrapper.text()).not.toContain("現在可用庫存");});
it("uses the exact server cursor and replaces the whole snapshot rather than merging different versions",async()=>{await open();await wrapper.findAll('[role="tab"]').find(tab=>tab.text()==="庫位／批號").trigger('click');await flushPromises();expect(wrapper.text()).toContain("BIN-A");const changed=snapshot();changed.fulfillment.version=3;changed.fulfillment.allocations={items:[{...changed.fulfillment.allocations.items[0],id:"22",binCode:"BIN-B"}],hasMore:false,nextCursor:null};changed.fulfillment.allowedActions=[];fulfillment.getFulfillment.mockResolvedValueOnce(changed);await wrapper.findAll('button').find(button=>button.text()==="下一頁分配").trigger('click');await flushPromises();expect(fulfillment.getFulfillment.mock.calls[1][1]).toMatchObject({allocationAfterId:"21"});expect(wrapper.text()).toContain("BIN-B");expect(wrapper.text()).not.toContain("BIN-A");expect(wrapper.text()).toContain("版本 3");expect(wrapper.find('a[href="/fulfillments/8/pick-list/print"]').exists()).toBe(false);});
it("clears old data and focuses a safe error after a fresh role check rejects a reload",async()=>{await open();fulfillment.getFulfillment.mockRejectedValueOnce({status:403,message:"SELECT private",code:"PERMISSION_STALE"});useSessionStore().user.permissions=[];await flushPromises();expect(wrapper.text()).not.toContain("Saved warehouse");expect(wrapper.text()).not.toContain("SELECT private");const alert=wrapper.get('[role="alert"][tabindex="-1"]');expect(alert.text()).toContain("沒有權限");expect(globalThis.document.activeElement).toBe(alert.element);});
it("aborts and ignores a former document response on route change",async()=>{let resolve;fulfillment.getFulfillment.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const router=await open(),signal=fulfillment.getFulfillment.mock.calls[0][1].signal,next=snapshot();next.fulfillment.id="10";next.fulfillment.number="FUL-10";fulfillment.getFulfillment.mockResolvedValueOnce(next);await router.push('/fulfillments/10');await flushPromises();resolve(snapshot());await flushPromises();expect(signal.aborted).toBe(true);expect(wrapper.text()).toContain("FUL-10");expect(wrapper.text()).not.toContain("FUL-8");});

async function openShipment(suggestion){
 const value=snapshot();
 value.fulfillment.status="PICKED";
 value.fulfillment.customer.id="4";
 value.fulfillment.allowedActions=["createShipment"];
 value.salesOrder.suggestedTrackingNumber=suggestion;
 fulfillment.getFulfillment.mockResolvedValueOnce(value);
 return open("/fulfillments/8",["fulfillment.view","fulfillment.operation"]);
}
const trackingInput='input[aria-label="追蹤號碼（選填）"]';

it("prefills only the tracking number for a new shipment and preserves an existing draft",async()=>{
 const router=await openShipment("000123-SYN");
 expect(wrapper.get(trackingInput).element.value).toBe("000123-SYN");
 expect(wrapper.get('input[aria-label="物流商（選填）"]').element.value).toBe("");

 const draft={id:"10",version:1,shippingAddressId:"5",shippingAddressVersion:1,trackingNumber:"USER-SAVED",packageCount:null};
 const edit=mount(ShipmentFormPanel,{props:{fulfillmentId:"8",customerId:"4",draft,suggestedTrackingNumber:"000123-SYN"},global:{plugins:[Quasar,router]}});
 try{
  await flushPromises();
  expect(edit.get(trackingInput).element.value).toBe("USER-SAVED");
 }finally{edit.unmount();}
});

it("leaves a pending shipment creation intact instead of applying a new tracking suggestion",async()=>{
 const key="shipment.create:1:8",reference=shipmentOriginalReference(crypto.randomUUID());
 const intent={eventId:reference.eventId,shippingAddressId:5,shippingAddressVersion:1,trackingNumber:"USER-PENDING"};
 savePendingShipmentOperation(key,reference,intent);
 try{
  const original=sessionStorage.getItem(key);
  await openShipment("NEW-SYN");
  expect(wrapper.text()).toContain(reference.eventId);
  expect(wrapper.get(trackingInput).element.value).toBe("");
  expect(wrapper.get(trackingInput).element.matches(":disabled")).toBe(true);
  expect(sessionStorage.getItem(key)).toBe(original);
 }finally{sessionStorage.removeItem(key);}
});

it("leaves tracking empty when the fulfillment has no suggestion",async()=>{
 await openShipment(null);
 expect(wrapper.get(trackingInput).element.value).toBe("");
});
