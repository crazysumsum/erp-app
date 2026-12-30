<script>
export const page={name:"sales-order-detail",path:"/sales/orders/:id",title:"銷售訂單詳情",requires:{permissions:["sales.view"]}};
</script>
<script setup>
import SalesSkuCell from "@/components/sales/SalesSkuCell.vue";
import SalesSkuAlert from "@/components/sales/SalesSkuAlert.vue";
import { salesSkuWarnings } from "@/components/sales/salesSkuWarnings.js";
import { formatLineAmount, formatMoney, formatQuantity } from "@/framework/ui/numberFormat.js";
import { computed,onBeforeUnmount,ref,watch } from "vue";
import { useRoute } from "vue-router";
import appConfig from "@config/app.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import { statusLabels,statusColors,sourceLabels,quantityLabels,historyActionLabels } from "@/components/sales/salesOrderPresentation.js";
import { ERROR_CODE_MESSAGES } from "@/framework/http/errorMessages.js";
import sales from "@/services/sales.js";
import fulfillment from "@/services/fulfillment.js";
import shipment from "@/services/shipment.js";
import { statusLabels as fulfillmentStatusLabels } from "@/components/fulfillment/fulfillmentPresentation.js";
import { useSessionStore } from "@/stores/session.js";
import { useSalesCommandEvent } from "@/composables/sales/useSalesCommandEvent.js";
import BackorderAllocationDialog from "@/components/sales/BackorderAllocationDialog.vue";
import SalesOrderReturns from "@/components/sales/SalesOrderReturns.vue";
const route=useRoute(),session=useSessionStore(),document=ref(null),loading=ref(false),error=ref(""),showAudit=ref(false),showReservationAudit=ref(false);let controller,creditController;
const canViewFulfillment = computed(() => session.permissions.includes("fulfillment.view"));
const downstream = ref(null);
const downstreamStatusLabels = { ...fulfillmentStatusLabels, SHIPPING:"出貨處理中", REVERSING:"沖銷處理中" };
async function loadDownstream(salesOrderId, signal) {
 const options = { salesOrderId, page:1, pageSize:100, signal };
 const fulfillmentReferences = Promise.all([
  fulfillment.listFulfillments({...options, view:"active"}),
  fulfillment.listFulfillments({...options, view:"finalized"})
 ]).then(([active, finalized]) => {
  const rows = new Map([...active.items, ...finalized.items].map(row => [row.id, row]));
  return { items:[...rows.values()], hasMore:active.hasMore || finalized.hasMore };
 });
 const [fulfillments, shipments] = await Promise.allSettled([fulfillmentReferences, shipment.listShipments(options)]);
 if (!signal.aborted) {
  downstream.value = [
   { label:"履約單", data:fulfillments.status === "fulfilled" ? fulfillments.value : null },
   { label:"出貨單", data:shipments.status === "fulfilled" ? shipments.value : null }
  ];
 }
}
const dialog=ref(false),credit=ref(null),creditLoading=ref(false),creditError=ref(""),notice=ref(""),failed=ref(false);
const warningLabels={PARTIAL_BACKORDER:"部分商品欠貨。",CREDIT_LIMIT_ADVISORY:"信用額度只供參考。",MASTER_DATA_CHANGED:"資料已有變更，訂單已儲存確認時的最新資料。"};
async function reloadVersionConflict(label){
 notice.value="";
 const reloaded=await load();
 if(reloaded===null)return;
 notice.value=reloaded
  ?`${label}未完成：訂單已被其他人更新。系統已重新載入，請核對最新內容後再${label}。`
  :`${label}未完成：訂單已被其他人更新。重新載入失敗，請重新載入訂單後再${label}。`;
}
const command=useSalesCommandEvent({userId:()=>session.user?.id,onTerminal:async operation=>{
 failed.value=["FAILED","REJECTED"].includes(operation.status);
 if(failed.value&&operation.errorCode==="VERSION_CONFLICT")return reloadVersionConflict("確認");
 const refusal=Object.hasOwn(ERROR_CODE_MESSAGES,operation.errorCode)
  ?ERROR_CODE_MESSAGES[operation.errorCode]:`確認未完成：${operation.errorCode}`;
 notice.value=failed.value?refusal:
  `訂單已確認。 ${(operation.warnings??[]).map(code=>warningLabels[code]??code).join(" ")}`;
 await load();}});
const {pending,busy,submitting,error:commandError,retryable}=command;
const lifecycleDialog=ref(false),lifecycleAction=ref(""),reason=ref("");
const lifecycleLabels={withdraw:"撤回確認",cancel:"取消訂單",closeRemaining:"關閉剩餘數量"};
const lifecycle=useSalesCommandEvent({userId:()=>session.user?.id,commandType:"lifecycle",onTerminal:async operation=>{
 failed.value=["FAILED","REJECTED"].includes(operation.status);
 if(failed.value&&operation.errorCode==="VERSION_CONFLICT")return reloadVersionConflict("操作");
 const refusal=Object.hasOwn(ERROR_CODE_MESSAGES,operation.errorCode)
  ?ERROR_CODE_MESSAGES[operation.errorCode]:(operation.message??`操作未完成：${operation.errorCode}`);
 notice.value=failed.value?refusal:"訂單操作已完成。";await load();}});
const {pending:lifecyclePending,busy:lifecycleBusy,error:lifecycleError,retryable:lifecycleRetryable}=lifecycle;
const allocationDialog=ref(false);
const canWake=computed(()=>session.permissions.includes("sales.mgmt")&&!pending.value&&!lifecyclePending.value&&document.value?.hasBackorder&&["CONFIRMED","PARTIALLY_FULFILLED"].includes(document.value?.status));
async function allocationAccepted(){failed.value=false;notice.value="已安排補配。補配時間視乎庫存，請重新讀取訂單查看結果。";await load();}
const actions=computed(()=>session.permissions.includes("sales.mgmt")&&!pending.value&&!lifecyclePending.value?document.value?.allowedActions??[]:[]);
const validReason=computed(()=>[...reason.value.trim()].length>=5&&[...reason.value.trim()].length<=500&&![...reason.value].some(c=>{const n=c.codePointAt(0);return n===127||n<32&&![9,10,13].includes(n);}));
function openLifecycle(action){if(!actions.value.includes(action))return;lifecycleAction.value=action;reason.value="";lifecycleDialog.value=true;}
async function submitLifecycle(){if(!validReason.value||!actions.value.includes(lifecycleAction.value))return;const action=lifecycleAction.value;lifecycleDialog.value=false;await lifecycle.start(document.value.id,document.value.version,{action,reason:reason.value.trim()});}

const lifecycleActions = computed(() => actions.value.filter(action => lifecycleLabels[action]));
const skuWarnings = computed(() => ["DRAFT", "CONFIRMED", "PARTIALLY_FULFILLED"].includes(document.value?.status)
 ? salesSkuWarnings(document.value, document.value.lines, lifecycleActions.value.map(action => lifecycleLabels[action])) : new Map());
const showConfirm = computed(() => actions.value.includes("confirm"));
const canConfirm = computed(() => showConfirm.value && !skuWarnings.value.size);
const masterChanged=computed(()=>{const value=document.value;if(!value)return false;const current=value.currentMaster?.customer;
 return !current||current.customerCode!==value.customerCode||current.customerName!==value.customerName||
  value.lines.some(line=>{const sku=value.currentMaster.skus?.find(row=>row?.skuId===line.skuId);return !sku||sku.skuName!==line.skuName||sku.skuCode!==line.skuCode;});});
async function load(){command.stop();lifecycle.stop();controller?.abort();creditController?.abort();controller=new AbortController();const signal=controller.signal;loading.value=true;error.value="";showAudit.value=false;showReservationAudit.value=false;document.value=null;downstream.value=null;dialog.value=false;lifecycleDialog.value=false;allocationDialog.value=false;
 try{const value=await sales.getOrder(Number(route.params.id),{signal});if(!signal.aborted){document.value=value;if(canViewFulfillment.value)void loadDownstream(value.id,signal);if(session.permissions.includes("sales.mgmt")){await command.resume(value.id);if(!signal.aborted)await lifecycle.resume(value.id);}}}
 catch(e){if(!signal.aborted)error.value=e.message||"載入銷售訂單失敗";}finally{if(!signal.aborted)loading.value=false;}
 return signal.aborted?null:document.value!==null&&!error.value;
}
watch([()=>route.params.id,()=>session.user?.id,()=>session.permissions.join("|")],()=>{notice.value="";load();},{immediate:true});
onBeforeUnmount(()=>{controller?.abort();creditController?.abort();});
async function openConfirm(){
 if(!canConfirm.value)return;dialog.value=true;credit.value=null;creditError.value="";creditLoading.value=true;creditController?.abort();creditController=new AbortController();const signal=creditController.signal;
 try{const result=await sales.lookupCustomers({q:document.value.customerCode,page:1,pageSize:20,signal});if(!signal.aborted)credit.value=result.items.find(row=>row.customerId===document.value.customerId)?.credit??null;}
 catch(e){if(!signal.aborted)creditError.value=e.message||"未能讀取信用狀態，提交時會重新驗證。";}
 finally{if(!signal.aborted)creditLoading.value=false;}
}
watch(dialog,value=>{if(!value)creditController?.abort();});
async function confirm(){if(!canConfirm.value||creditLoading.value||credit.value?.status==="on_hold")return;dialog.value=false;await command.start(document.value.id,document.value.version);}
const masterStatusLabels={draft:"草稿",pending_approval:"待審批",active:"啟用中",inactive:"已停用",suspended:"已暫停",blocked:"已封鎖",discontinued:"已停產",archived:"已封存"};
const columns=[{name:"lineNo",label:"行",field:"lineNo"},{name:"sku",label:"SKU",field:"skuName",align:"left"},{name:"quantity",label:"訂購數量／單位",field:"quantity",align:"right"},
 {name:"base",label:"數量（基本單位）",field:"orderedBaseQuantity",align:"left"},{name:"unitSellingPrice",label:"售價",field:"unitSellingPrice",format:value=>formatMoney(value, document.value?.currencyCode, 4),align:"right"},{name:"lineAmount",label:"明細總額",field:"lineAmount",format:value=>formatLineAmount(value, document.value?.currencyCode),align:"right"},{name:"lineNote",label:"備註",field:"lineNote",align:"left"}];
const eventColumn={name:"eventId",field:"eventId",label:"事件編號",align:"left",format:value=>value||"—"};
const auditColumns=[{name:"occurredAt",field:"occurredAt",label:"時間",sortable:true},{name:"actorLabel",field:"actorLabel",label:"操作人",align:"left"},{name:"action",field:"action",label:"操作"},{name:"outcome",field:"outcome",label:"結果"},{name:"reason",field:"reason",label:"原因",align:"left"},eventColumn];
const reservationActions={"reservation.create":"建立預留","reservation.release":"釋放預留"};
const reservationOutcomes={SUCCEEDED:"成功",REJECTED:"已拒絕",FAILED:"失敗"};
const reservationAuditColumns=[
 {name:"occurredAt",field:"occurredAt",label:"時間",sortable:true,sortOrder:"da",format:timestamp},
 {name:"action",field:"action",label:"操作",format:value=>reservationActions[value]},
 {name:"outcome",field:"outcome",label:"結果",format:value=>reservationOutcomes[value]},
 {name:"quantity",field:"quantity",label:"數量（基本單位）",format:formatQuantity},
 {name:"actorLabel",field:"actorLabel",label:"操作人",align:"left"},
 {name:"reservationId",field:"reservationId",label:"預留編號"},
 eventColumn
];
async function fetchReservationAudit(params){
 const signal=controller.signal;
 try{return await sales.listReservationAudit(document.value.id,{...params,descending:params.sortBy?params.descending:true,signal});}
 catch(error){
  if(signal.aborted)throw error;
  // HttpClient 會將此錯誤改為重新登入提示，這裡沿用訂單 API 的重新整理提示。
  const message=error?.status===403&&error.code==="PERMISSION_STALE"?"權限已變更，請重新整理":"無法載入預留紀錄，請稍後重試。";
  throw new Error(message,{cause:error});
 }
}
async function fetchAudit(params){return sales.listAudit({...params,targetType:"ORDER",targetId:document.value.id,signal:controller.signal});}
function timestamp(value){return new Intl.DateTimeFormat("zh-HK",{timeZone:"Asia/Hong_Kong",dateStyle:"short",timeStyle:"short"}).format(new Date(value));}
</script>
<template><div><PageHeader :title="document?.number??'銷售訂單詳情'" /><main class="q-px-md q-pb-md">
 <q-banner v-if="notice" :role="failed?'alert':'status'" :class="failed?'bg-negative text-white q-mb-md':'bg-positive text-white q-mb-md'">{{ notice }}</q-banner>
 <q-banner v-if="pending" role="status" aria-live="polite" class="bg-info text-white q-mb-md">{{ submitting ? "正在提交確認…" : "確認結果仍在處理或未確定；保留原操作並查詢結果。" }}</q-banner>
 <q-banner v-if="lifecyclePending" role="status" class="bg-info text-white q-mb-md">訂單操作結果仍未確定；保留原操作並核對結果。</q-banner>
 <q-banner v-if="lifecycleError" role="alert" class="bg-warning text-dark q-mb-md">{{ lifecycleError }}<template #action><q-btn v-if="lifecycleRetryable" flat label="重查並重試原訂單操作" :loading="lifecycleBusy" @click="lifecycle.retry" /></template></q-banner>
 <q-banner v-if="commandError" role="alert" class="bg-warning text-dark q-mb-md">{{ commandError }}<template #action><q-btn v-if="retryable" flat label="重查原操作並重試" :loading="busy" @click="command.retry" /></template></q-banner>
 <q-skeleton v-if="loading" type="rect" aria-label="載入銷售訂單" />
 <q-banner v-else-if="error" role="alert" class="bg-negative text-white">{{ error }}<template #action><q-btn flat label="重試" @click="load" /></template></q-banner>
 <template v-else-if="document">
  <SalesSkuAlert :count="skuWarnings.size" />
  <div class="row items-center q-gutter-sm q-mb-md"><q-badge color="primary" label="未封存" /><q-badge :color="statusColors[document.status]" :label="statusLabels[document.status]" /><span>版本 {{ document.version }}</span><q-btn v-if="actions.includes('edit')" label="編輯草稿" :to="`/sales/orders/${document.id}/edit`" /><q-btn v-if="showConfirm" color="primary" label="確認訂單" :disable="busy || !canConfirm" @click="openConfirm" />
   <span v-if="showConfirm && skuWarnings.size">有不可用的 SKU，請先編輯草稿移除相關明細再確認。</span>
   <q-btn v-for="action in lifecycleActions" :key="action" :label="lifecycleLabels[action]" :disable="busy||lifecycleBusy" @click="openLifecycle(action)" /><q-btn flat label="返回訂單列表" to="/sales/orders" /></div>
  <q-banner v-if="document.hasBackorder" role="status" class="bg-warning text-dark q-mb-md">有欠貨：{{ document.backorderLineCount }} 行。同一倉庫內的同一商品規格，會按訂單確認順序補配。庫存不足時會等待下一輪。<template #action><q-btn v-if="canWake" flat label="安排欠貨補配" @click="allocationDialog=true" /><q-btn flat label="重新讀取訂單" @click="load" /></template></q-banner>
  <q-card flat bordered class="q-mb-md"><q-card-section><h2 class="text-h6 q-ma-none q-mb-md">訂單資料</h2><dl class="row q-col-gutter-md break-word">
   <div class="col-12 col-md-6"><dt>客戶</dt><dd class="q-ml-none">{{ document.customerCode }} — {{ document.customerName }}</dd></div><div class="col-12 col-md-6"><dt>履約倉庫</dt><dd class="q-ml-none">{{ document.warehouseCode }} — {{ document.warehouseName }}</dd></div>
   <div class="col-12 col-md-6"><dt>總額</dt><dd class="q-ml-none">{{ document.currencyCode }} {{ formatMoney(document.totalAmount, document.currencyCode) }}</dd></div><div class="col-12 col-md-6"><dt>訂單日期／要求送貨日期</dt><dd class="q-ml-none">{{ document.orderDate }}／{{ document.requestedDeliveryDate||'未設定' }}</dd></div>
   <div class="col-12 col-md-6"><dt>付款條款</dt><dd class="q-ml-none">{{ document.paymentTermName||'未設定' }}</dd></div><div class="col-12 col-md-6"><dt>客戶採購單號</dt><dd class="q-ml-none break-word">{{ document.customerPoReference||'—' }}</dd></div><div class="col-12"><dt>備註</dt><dd class="q-ml-none pre-line break-word">{{ document.notes||'—' }}</dd></div>
  </dl></q-card-section></q-card>
  <h2 class="text-h6 q-ma-none q-mb-md">訂單明細</h2><p v-if="document.status==='DRAFT'" class="text-caption">草稿尚未承諾或預留庫存。數量以訂單儲存時的基本單位顯示。</p>
  <DataTable :rows="document.lines" :columns="columns" :initial-pagination="{page:1,rowsPerPage:appConfig.defaultPageSize,sortBy:null,descending:false}">
   <template #body-cell-sku="{row}"><SalesSkuCell :line="row" :warning="skuWarnings.get(row.id)" /></template><template #body-cell-quantity="{row}"><q-td class="text-right">{{ formatQuantity(row.quantity) }} {{ row.uomCode }}</q-td></template>
   <template #body-cell-base="{row}"><q-td><div>{{ quantityLabels.ordered }} {{ formatQuantity(row.orderedBaseQuantity) }}</div><div>{{ quantityLabels.reserved }} {{ formatQuantity(row.reservedBaseQuantity) }}</div><div>{{ quantityLabels.backordered }} {{ formatQuantity(row.backorderedBaseQuantity) }}</div><div>{{ quantityLabels.fulfilled }} {{ formatQuantity(row.fulfilledBaseQuantity) }}</div><div>{{ quantityLabels.cancelled }} {{ formatQuantity(row.cancelledBaseQuantity) }}</div></q-td></template>
   <template #body-cell-lineNote="{row}"><EllipsisCell :text="row.lineNote" /></template>
  </DataTable>
  <q-card flat bordered class="q-my-md"><q-card-section><h2 class="text-h6 q-ma-none q-mb-md">來源</h2><p>{{ sourceLabels[document.sourceType] }}</p><q-btn v-if="document.sourceQuotationId" flat label="返回來源報價" :to="`/sales/quotations/${document.sourceQuotationId}`" /><q-btn v-if="document.sourceType==='CSV' && document.sourceImportJobId" flat label="查看來源匯入結果" :to="`/sales/imports/${document.sourceImportJobId}`" /><p v-if="document.externalOrderId" class="break-word">{{ document.channelCode }}／{{ document.externalOrderId }}</p></q-card-section></q-card>
  <section class="q-my-md" aria-labelledby="sales-downstream-title">
   <h2 id="sales-downstream-title" class="text-h6 q-ma-none q-mb-md">下游履約參考</h2>
   <p v-if="!canViewFulfillment">下游履約資料需具備履約檢視權限</p>
   <p v-else-if="!downstream" role="status">正在讀取下游履約參考…</p>
   <div v-else v-for="{ label, data } in downstream" :key="label">
    <h3 class="text-subtitle2 q-ma-none">{{ label }}</h3>
    <p v-if="!data" role="status">未能讀取{{ label }}，請重新載入訂單。</p>
    <p v-else-if="!data.items.length">沒有相關{{ label }}。</p>
    <template v-else>
     <ul>
      <li v-for="row in data.items" :key="row.id">{{ row.number }} · {{ downstreamStatusLabels[row.status] ?? row.status }}</li>
     </ul>
     <p v-if="data.hasMore">只顯示部分{{ label }}。</p>
    </template>
   </div>
  </section>
  <h2 class="text-h6 q-ma-none q-mb-md">狀態歷史</h2><p v-if="document.historyTruncated" role="status">只顯示最近 100 項狀態歷史。</p><ol><li v-for="event in document.history" :key="event.id" class="q-mb-sm break-word">{{ timestamp(event.occurredAt) }} — {{ event.actorLabel }}：{{ event.fromStatus?`${statusLabels[event.fromStatus]} → `:'' }}{{ statusLabels[event.toStatus] }}；{{ historyActionLabels[event.action] ?? event.action }}；版本 {{ event.version }}<span v-if="event.reason">；{{ event.reason }}</span></li></ol>
  <SalesOrderReturns v-if="session.permissions.includes('returns.view')" :key="document.id" :order-id="document.id" />
  <section class="q-my-md" aria-labelledby="sales-audit-title"><h2 id="sales-audit-title" class="text-h6 q-ma-none q-mb-md">審計紀錄</h2><q-btn v-if="!showAudit" flat label="查看審計紀錄" @click="showAudit=true" />
   <DataTable v-if="showAudit" :key="document.id" :fetch="fetchAudit" :columns="auditColumns" :initial-pagination="{page:1,rowsPerPage:appConfig.defaultPageSize,sortBy:'occurredAt',descending:true}">
    <template #body-cell-occurredAt="{row}"><q-td>{{ timestamp(row.occurredAt) }}</q-td></template>
    <template #body-cell-actorLabel="{row}"><EllipsisCell :text="row.actorLabel" /></template>
    <template #body-cell-reason="{row}"><EllipsisCell :text="row.reason" /></template>
    <template #no-data><p role="status">沒有此訂單的審計紀錄。</p></template>
   </DataTable>
  </section>
  <section class="q-my-md" aria-labelledby="reservation-audit-title">
   <h2 id="reservation-audit-title" class="text-h6 q-ma-none">預留建立與釋放紀錄</h2>
   <p class="q-mb-sm">只列出預留的建立與釋放，不包括出貨耗用。可用事件編號對照上方的審計紀錄。</p>
   <q-btn v-if="!showReservationAudit" flat label="查看預留紀錄" @click="showReservationAudit=true" />
   <DataTable v-else :key="document.id" :fetch="fetchReservationAudit" :columns="reservationAuditColumns"
    :initial-pagination="{page:1,rowsPerPage:appConfig.defaultPageSize,sortBy:'occurredAt',descending:true}">
    <template #body-cell-actorLabel="{row}"><EllipsisCell :text="row.actorLabel" /></template>
    <template #no-data><p role="status">沒有預留建立或釋放紀錄。</p></template>
   </DataTable>
  </section>
  <q-card flat bordered class="q-my-md"><q-card-section><h2 class="text-h6 q-ma-none q-mb-md">最新客戶及商品資料</h2><p>上方訂單資料以儲存時為準。以下為目前的客戶及商品資料。</p><p v-if="document.currentMaster?.customer" class="break-word">客戶：{{ document.currentMaster.customer.customerCode }} — {{ document.currentMaster.customer.customerName }}（{{ masterStatusLabels[document.currentMaster.customer.status] ?? document.currentMaster.customer.status }}）</p><p v-else>無法取得最新客戶資料。</p><ul><li v-for="sku in document.currentMaster?.skus" :key="sku.skuId" class="break-word">{{ sku.skuCode }} — {{ sku.skuName }}／{{ sku.itemName }}（商品規格：{{ masterStatusLabels[sku.skuStatus] ?? sku.skuStatus }}；商品：{{ masterStatusLabels[sku.itemStatus] ?? sku.itemStatus }}）</li></ul></q-card-section></q-card>
 </template>
 <q-dialog v-model="dialog" aria-labelledby="sales-confirm-title"><q-card class="confirmation-dialog"><q-card-section>
  <h2 id="sales-confirm-title" class="text-h6 q-ma-none q-mb-md">確認銷售訂單</h2>
  <p>{{ document?.customerCode }} — {{ document?.customerName }}</p><p>{{ document?.warehouseCode }} — {{ document?.warehouseName }}</p>
  <p>明細：{{ document?.lineCount }} 行；{{ document?.currencyCode }} {{ formatMoney(document?.totalAmount, document?.currencyCode) }}</p>
  <p>確認時會重新核對客戶、商品資料及庫存，庫存不足的數量會列為欠貨。</p>
  <q-banner v-if="document?.lines.some(line=>/^0(?:\.0+)?$/u.test(line.unitSellingPrice))" class="bg-warning text-dark q-mb-sm">注意：有明細的單價為 0 元，請確認是否正確。</q-banner>
  <q-banner v-if="masterChanged" class="bg-warning text-dark q-mb-sm">草稿儲存後資料已有變更，確認時會使用最新有效資料。</q-banner>
  <q-skeleton v-if="creditLoading" type="text" aria-label="讀取信用狀態" />
  <q-banner v-else-if="credit?.status==='on_hold'" role="alert" class="bg-negative text-white">客戶信用已暫停，無法確認訂單。</q-banner>
  <p v-else-if="credit?.configured">信用額度：{{ credit.currencyCode }} {{ credit.creditLimit == null ? '未設定' : formatMoney(credit.creditLimit, credit.currencyCode) }}；只供參考，不自動阻擋。</p>
  <p v-else>信用狀態{{ credit?'未設定':'參考不可用' }}；提交時會重新驗證。</p><p v-if="creditError" role="alert">{{ creditError }}</p>
 </q-card-section><q-card-actions align="right"><q-btn flat label="返回" @click="dialog=false" /><q-btn color="primary" label="提交確認" :disable="creditLoading||credit?.status==='on_hold'||!canConfirm" @click="confirm" /></q-card-actions></q-card></q-dialog>
 <q-dialog v-model="lifecycleDialog" aria-labelledby="sales-lifecycle-title"><q-card class="confirmation-dialog"><q-card-section>
  <h2 id="sales-lifecycle-title" class="text-h6 q-ma-none q-mb-md">{{ lifecycleLabels[lifecycleAction] }}</h2>
  <p>{{ lifecycleAction==='withdraw'?'釋放剩餘預留庫存並清除欠貨，訂單回到草稿。':lifecycleAction==='cancel'?'取消全部尚未履約數量，釋放剩餘保留。':'保留已履約數量，取消其餘數量並釋放剩餘保留。' }}</p>
  <q-input v-model="reason" label="操作原因（5–500 字元）" type="textarea" outlined :rules="[()=>validReason||'請輸入 5–500 個有效字元']" />
 </q-card-section><q-card-actions align="right"><q-btn flat label="返回" @click="lifecycleDialog=false" /><q-btn color="negative" label="提交訂單操作" :disable="!validReason||lifecycleBusy" @click="submitLifecycle" /></q-card-actions></q-card></q-dialog>
 <BackorderAllocationDialog v-model="allocationDialog" :order-id="document?.id" :user-id="session.user?.id" :enabled="Boolean(canWake)" @accepted="allocationAccepted" />
 </main></div></template>
<style scoped>.confirmation-dialog { width:100%; max-width:36rem; overflow-wrap:anywhere; }.pre-line { white-space:pre-line; }.break-word { overflow-wrap:anywhere; }</style>
