import {flushPromises,mount} from "@vue/test-utils";
import {createPinia,setActivePinia} from "pinia";
import {Quasar} from "quasar";
import {beforeEach,afterEach,it,expect,vi} from "vitest";
vi.mock("@/services/fulfillment.js",async original=>({...await original(),default:{getCandidates:vi.fn(),getReallocationCandidates:vi.fn(),getFulfillment:vi.fn(),previewAllocation:vi.fn(),allocate:vi.fn(),reallocate:vi.fn()}}));
vi.mock("@/framework/ui/confirm.js",()=>({confirm:vi.fn()}));
import fulfillment from "@/services/fulfillment.js";
import {confirm} from "@/framework/ui/confirm.js";
import Panel from "@/components/fulfillment/FulfillmentAllocationPanel.vue";
import {useSessionStore} from "@/stores/session.js";
const header=()=>({id:"8",version:1,status:"DRAFT",allowedActions:["allocate"],lines:[{id:"11",skuCode:"SKU-A",plannedBaseQuantity:"5"}]}),candidates=()=>({fulfillmentId:"8",version:1,demands:[{fulfillmentLineId:"11",claimId:"21",inventoryReservationId:"31",requestedQuantity:"5",candidates:[{inventoryBalanceId:"41",expectedBalanceVersion:3,recommendedQuantity:"5"}]}]}),projection=()=>({fulfillmentId:"8",version:1,purpose:"ALLOCATE",canSubmit:true,selectedClaim:{claimId:"21",page:1,prefixStatus:"READY",hasMore:false,options:[{inventoryBalanceId:"41",binCode:"BIN-A",lotNumber:null,expiryDate:null,physicalFreeQuantity:"5",ownReleaseCredit:"0",priorSelectedQuantity:"0",availableQuantity:"5",expectedBalanceVersion:3,rank:1}]},assessments:[{fulfillmentLineId:"11",selectionStatus:"READY",overrideType:"NONE",reasonStatus:"NOT_REQUIRED",fefoPermission:"NOT_REQUIRED",canSubmit:true}]}),key="fulfillment.allocation:1:8";let wrapper;
const button=label=>wrapper.findAll('button').find(value=>value.text()===label);
async function open(document=header()){wrapper=mount(Panel,{props:{document},global:{plugins:[Quasar]},attachTo:globalThis.document.body});await flushPromises();}
async function load(){await button("載入完整分配推薦").trigger('click');await flushPromises();}
async function assess(){await button("更新候選並檢查全部選擇").trigger('click');await flushPromises();}
async function submit(){await button("提交分配庫存").trigger('click');await flushPromises();}
beforeEach(()=>{setActivePinia(createPinia());sessionStorage.clear();vi.clearAllMocks();confirm.mockResolvedValue(true);useSessionStore().user={id:1,roles:[],permissions:["fulfillment.view","fulfillment.operation"]};fulfillment.getCandidates.mockResolvedValue(candidates());fulfillment.previewAllocation.mockResolvedValue(projection());fulfillment.allocate.mockResolvedValue({outcome:{id:"8",version:2,status:"PICKING"},fulfillment:{id:"8",version:2,status:"PICKING"}});});
afterEach(()=>{wrapper?.unmount();wrapper=null;globalThis.document.body.innerHTML="";vi.restoreAllMocks();});
it("requires current owner preview then journals the exact original command before posting",async()=>{await open();await load();expect(button("提交分配庫存").attributes()).toHaveProperty('disabled');await assess();expect(wrapper.text()).toContain('BIN-A');await submit();expect(fulfillment.previewAllocation.mock.calls[0][1]).not.toHaveProperty('eventId');expect(fulfillment.allocate.mock.calls[0][1]).toMatchObject({version:1,lines:[{fulfillmentLineId:11,overrideReason:"",allocations:[{inventoryReservationId:31,inventoryBalanceId:41,balanceVersion:3,baseQuantity:"5"}]}]});expect(sessionStorage.getItem(key)).toBeNull();expect(wrapper.emitted('saved')).toHaveLength(1);});
it("invalidates readiness on each edit while keeping candidate input usable and no write before recheck",async()=>{await open();await load();await assess();await wrapper.get('input[aria-label="分配數量：BIN-A · 無批號"]').setValue('4');expect(button("提交分配庫存").attributes()).toHaveProperty('disabled');expect(wrapper.find('input[aria-label="分配數量：BIN-A · 無批號"]').exists()).toBe(true);await wrapper.get('input[aria-label="分配數量：BIN-A · 無批號"]').setValue('3');expect(fulfillment.allocate).not.toHaveBeenCalled();});
it("ignores a late preview response after edited choices",async()=>{await open();await load();let resolve;fulfillment.previewAllocation.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));await button("更新候選並檢查全部選擇").trigger('click');await wrapper.get('input[aria-label="已選數量：庫位未能取得"]').setValue('4');resolve(projection());await flushPromises();expect(button("提交分配庫存").attributes()).toHaveProperty('disabled');expect(wrapper.text()).not.toContain('全部選擇已通過檢查');});
it("preserves an uncertain original Allocate across later PICKING projection,403 and exact recovery",async()=>{await open();await load();await assess();fulfillment.allocate.mockRejectedValueOnce({status:503,code:"TIMEOUT"});await submit();const saved=JSON.parse(sessionStorage.getItem(key));wrapper.unmount();wrapper=null;await open({...header(),status:"PICKING",version:2,allowedActions:["reallocate"]});fulfillment.allocate.mockRejectedValueOnce({status:403,code:"PERMISSION_STALE"});await button("確認原分配操作結果").trigger('click');await flushPromises();expect(JSON.parse(sessionStorage.getItem(key))).toEqual(saved);await button("確認原分配操作結果").trigger('click');await flushPromises();expect(fulfillment.allocate.mock.calls.map(call=>call[1])).toEqual([saved.body,saved.body,saved.body]);expect(fulfillment.reallocate).not.toHaveBeenCalled();expect(sessionStorage.getItem(key)).toBeNull();});
it("stores rejected inputs for reference without applying them to fresh Claims",async()=>{await open();await load();await assess();fulfillment.allocate.mockRejectedValueOnce({status:409,code:"ALLOCATION_CANDIDATE_CHANGED"});await submit();wrapper.unmount();wrapper=null;await open();expect(wrapper.get('[aria-label="先前被拒絕的分配輸入"]').text()).toContain('41');expect(sessionStorage.getItem(key)).toBeNull();expect(fulfillment.allocate).toHaveBeenCalledTimes(1);});
it("makes no write when storage fails or the shared confirmation is cancelled",async()=>{await open();await load();await assess();confirm.mockResolvedValueOnce(false);await submit();expect(fulfillment.allocate).not.toHaveBeenCalled();vi.spyOn(Object.getPrototypeOf(sessionStorage),'setItem').mockImplementation(()=>{throw Error('quota');});await submit();expect(fulfillment.allocate).not.toHaveBeenCalled();expect(wrapper.text()).toContain('無法保存');});
it("hides operation controls for Viewer and fails closed for corrupt journals",async()=>{useSessionStore().user.permissions=["fulfillment.view"];await open();expect(button('載入完整分配推薦')).toBeUndefined();wrapper.unmount();wrapper=null;useSessionStore().user.permissions.push('fulfillment.operation');sessionStorage.setItem(key,'bad');await open();expect(wrapper.text()).toContain('無法讀取');expect(button('載入完整分配推薦')).toBeUndefined();});
it("does not accept an assessment from the wrong selected Claim",async()=>{await open();await load();const wrong=projection();wrong.selectedClaim.claimId='22';fulfillment.previewAllocation.mockResolvedValueOnce(wrong);await assess();expect(button('提交分配庫存').attributes()).toHaveProperty('disabled');expect(fulfillment.allocate).not.toHaveBeenCalled();});
it("shows first receipt and retains original batch defaults separately from actual manual choices",async()=>{await open();await load();const manual=projection();Object.assign(manual.selectedClaim.options[0],{inventoryBalanceId:'42',firstReceiptDate:'2026-10-01'});fulfillment.previewAllocation.mockResolvedValueOnce(manual);await assess();expect(wrapper.text()).toContain('首次入庫日');expect(wrapper.text()).toContain('2026-10-01');expect(wrapper.text()).toContain('原推薦（參考）：庫位未能取得：5');expect(wrapper.text()).toContain('未載入原推薦');await wrapper.get('input[aria-label="已選數量：庫位未能取得"]').setValue('4');expect(wrapper.text()).toContain('原推薦（參考）：庫位未能取得：5');});
it("identifies the exact saved Claim and Balance for owner-reported errors without exposing technical details",async()=>{await open();await load();const invalid=projection();invalid.canSubmit=false;Object.assign(invalid.assessments[0],{canSubmit:false,selectionStatus:'INVALID',overrideType:'UNKNOWN',issues:[{code:'VERSION_CONFLICT',claimId:'21',inventoryBalanceId:'41'}]});fulfillment.previewAllocation.mockResolvedValueOnce(invalid);await assess();expect(wrapper.text()).toContain('SKU-A · 第 1 筆預留 · 5／BIN-A · 無批號／資料已被修改');expect(button('提交分配庫存').attributes()).toHaveProperty('disabled');});

it("explains stocktake exclusions for the selected claim without making locked stock selectable", async () => {
 const batch=candidates();
 batch.demands[0].candidates=[];
 fulfillment.getCandidates.mockResolvedValue(batch);
 const result=projection();
 result.canSubmit=false;
 Object.assign(result.selectedClaim,{baseUom:{uomCode:"EA"},options:[]});
 Object.assign(result.assessments[0],{canSubmit:false,selectionStatus:"INCOMPLETE",overrideType:"UNKNOWN",issues:[{code:"FULFILLMENT_INPUT_INVALID",claimId:"21",inventoryBalanceId:null}]});
 result.stocktakeExclusion={excludedBaseQuantity:"5",binCount:2,stocktakeNumber:"ST-201"};
 fulfillment.previewAllocation.mockResolvedValueOnce(result).mockResolvedValueOnce({
  ...result,stocktakeExclusion:{...result.stocktakeExclusion,stocktakeNumber:null}
 }).mockResolvedValueOnce({
  ...result,stocktakeExclusion:{excludedBaseQuantity:"0",binCount:0,stocktakeNumber:null}
 });
 await open();
 await load();
 await assess();
 expect(wrapper.text()).toContain("5 EA");
 expect(wrapper.text()).toContain("其中一張盤點單為 ST-201");
 expect(wrapper.text()).not.toContain("履約輸入資料不正確");
 expect(button("提交分配庫存").attributes()).toHaveProperty("disabled");
 expect(wrapper.find('input[aria-label^="分配數量："]').exists()).toBe(false);
 await assess();
 expect(wrapper.text()).toContain("請聯絡庫存人員");
 expect(wrapper.text()).not.toContain("ST-201");
 await assess();
 expect(wrapper.text()).not.toContain("盤點中的庫存暫不可分配");
 expect(wrapper.text()).toContain("履約輸入資料不正確");
 expect(fulfillment.allocate).not.toHaveBeenCalled();
});

function partialStocktakePreview(excludedBaseQuantity) {
 const batch=candidates();
 batch.demands[0].candidates[0].recommendedQuantity="1";
 fulfillment.getCandidates.mockResolvedValue(batch);
 const result=projection();
 result.canSubmit=false;
 result.selectedClaim.baseUom={uomCode:"EA"};
 Object.assign(result.selectedClaim.options[0],{physicalFreeQuantity:"1",availableQuantity:"1"});
 Object.assign(result.assessments[0],{canSubmit:false,selectionStatus:"INCOMPLETE",overrideType:"UNKNOWN",issues:[{code:"FULFILLMENT_INPUT_INVALID",claimId:"21",inventoryBalanceId:null}]});
 result.stocktakeExclusion={excludedBaseQuantity,binCount:1,stocktakeNumber:"ST-265"};
 return result;
}

it("explains an allocation shortage when stocktake-excluded stock covers the missing quantity", async () => {
 const result=partialStocktakePreview("4");
 const enoughStock={...result.selectedClaim.options[0],physicalFreeQuantity:"5",availableQuantity:"5"};
 const nextPageOption={...result.selectedClaim.options[0],inventoryBalanceId:"42",rank:101};
 fulfillment.previewAllocation
  .mockResolvedValueOnce(result)
  .mockResolvedValueOnce({...result,selectedClaim:{...result.selectedClaim,options:[enoughStock]}})
  .mockResolvedValueOnce({...result,selectedClaim:{...result.selectedClaim,hasMore:true}})
  .mockResolvedValueOnce({...result,selectedClaim:{...result.selectedClaim,page:2,options:[nextPageOption]}});
 await open();
 await load();
 const assessment=()=>wrapper.get('[aria-label="全部行分配檢查"]').text();
 const expectGenericIssue=()=>{
  expect(assessment()).toContain("履約輸入資料不正確");
  expect(assessment()).not.toContain("盤點中的庫存暫不可分配");
  expect(wrapper.text()).toContain("其中一張盤點單為 ST-265");
  expect(button("提交分配庫存").attributes()).toHaveProperty("disabled");
 };

 await assess();
 expect(assessment()).toContain("盤點中的庫存暫不可分配");
 expect(assessment()).not.toContain("履約輸入資料不正確");
 expect(wrapper.text()).toContain("其中一張盤點單為 ST-265");
 expect(button("提交分配庫存").attributes()).toHaveProperty("disabled");

 await assess();
 expectGenericIssue();
 await assess();
 expectGenericIssue();
 await button("後頁候選").trigger("click");
 await flushPromises();
 expect(wrapper.text()).toContain("第 2 頁");
 expectGenericIssue();
 expect(fulfillment.previewAllocation).toHaveBeenCalledTimes(4);
 expect(fulfillment.previewAllocation.mock.calls[3][1]).toHaveProperty("page",2);
 expect(fulfillment.allocate).not.toHaveBeenCalled();
});

it("keeps the generic allocation issue when excluded stock cannot cover the shortage", async () => {
 fulfillment.previewAllocation.mockResolvedValueOnce(partialStocktakePreview("3"));
 await open();
 await load();
 await assess();
 const assessment=wrapper.get('[aria-label="全部行分配檢查"]').text();
 expect(assessment).toContain("履約輸入資料不正確");
 expect(assessment).not.toContain("盤點中的庫存暫不可分配");
 expect(wrapper.text()).toContain("其中一張盤點單為 ST-265");
 expect(button("提交分配庫存").attributes()).toHaveProperty("disabled");
 expect(fulfillment.allocate).not.toHaveBeenCalled();
});
