<script setup>
import {computed,nextTick,onBeforeUnmount,ref,watch} from "vue";
import {timestamp} from "@/components/fulfillment/fulfillmentPresentation.js";
import {loadPickedShipmentSource} from "@/components/fulfillment/fulfillmentPickModel.js";
import DataTable from "@/framework/ui/DataTable.vue";
import {confirm} from "@/framework/ui/confirm.js";
import fulfillment from "@/services/fulfillment.js";
import shipment,{shipmentFailure,shipmentReadFailure,shipmentOriginalReference,shipmentOperationReference,readPendingShipmentOperation,savePendingShipmentOperation} from "@/services/shipment.js";
import {useShipmentOperationPolling} from "@/components/fulfillment/useShipmentOperationPolling.js";
import {useSessionStore} from "@/stores/session.js";
const props=defineProps({document:{type:Object,required:true},disabled:Boolean}),emit=defineEmits(["settled","pending","permissionLost"]),session=useSessionStore();
const intent=ref(null),reference=ref(null),source=ref(null),loading=ref(false),busy=ref(false),error=ref(""),unreadable=ref(false),dialogOpen=ref(false),summary=ref(null),lastLookupAt=ref(null);let controller,generation=0;
const allowed=computed(()=>["fulfillment.view","fulfillment.operation"].every(value=>session.permissions.includes(value))&&props.document.allowedActions.includes("confirm"));
const {operation,error:pollError,loading:checking,polling,resolvedReference,missingOriginal,refresh,stop}=useShipmentOperationPolling({reference,shipmentId:()=>props.document.id,actorId:()=>session.user?.id});
watch(checking,value=>{if(value)lastLookupAt.value=Date.now();},{immediate:true});
const storageKey=()=>`shipment.confirm:${session.user?.id}:${props.document.id}`;
const columns=[{name:"sku",label:"SKU",field:"skuCode",align:"left"},{name:"bin",label:"庫位",field:"binCode",align:"left"},{name:"lot",label:"批號",field:row=>row.lotNumber||'—',align:"left"},{name:"expiry",label:"到期日",field:row=>row.expiryDate||'無到期日',align:"left"},{name:"quantity",label:"實揀／本次出貨",field:row=>`${row.pickedBaseQuantity} ${row.baseUomCode}`,align:"right"}];
function restore(){controller?.abort();generation++;lastLookupAt.value=null;source.value=null;error.value="";intent.value=null;reference.value=null;unreadable.value=false;busy.value=false;loading.value=false;
 try{const saved=readPendingShipmentOperation(storageKey(),"confirm");if(saved){intent.value=saved.intent;reference.value=saved.reference;}
  else if(props.document.status==="SHIPPING"&&props.document.confirmationEventId)reference.value=shipmentOriginalReference(props.document.confirmationEventId);
 }catch{unreadable.value=true;error.value="無法保存或讀取原確認識別碼，請保留此頁並聯絡管理員。";}
}
watch([()=>props.document.id,()=>session.user?.id,()=>session.permissions.join('|')],restore,{immediate:true});
watch(()=>props.document.version,()=>{controller?.abort();loading.value=false;source.value=null;if(!reference.value&&props.document.status==="SHIPPING")restore();});
watch(resolvedReference,value=>{if(value)try{savePendingShipmentOperation(storageKey(),value,intent.value);}catch{unreadable.value=true;error.value="無法保存原確認識別碼，請保留此頁並聯絡管理員。";}});
watch(()=>operation.value?.status,status=>{if(status)error.value="";if(["SUCCEEDED","FAILED"].includes(status)){try{sessionStorage.removeItem(storageKey());}catch{unreadable.value=true;}emit("pending",false);emit("settled");}});
watch([reference,busy,unreadable,dialogOpen],()=>emit("pending",busy.value||unreadable.value||dialogOpen.value||!!reference.value&&!['SUCCEEDED','FAILED'].includes(operation.value?.status)),{immediate:true});
watch([error,pollError],()=>{if(error.value||pollError.value)nextTick(()=>summary.value?.$el?.focus());});
onBeforeUnmount(()=>{generation++;controller?.abort();emit("pending",false);});
async function loadSource(){
 controller?.abort();controller=new AbortController();const signal=controller.signal,current=++generation;loading.value=true;source.value=null;error.value="";
 try{const value=await loadPickedShipmentSource(fulfillment.getFulfillment,props.document,signal);
  if(!signal.aborted&&current===generation)source.value=value;
 }catch(cause){if(!signal.aborted&&current===generation)error.value=shipmentReadFailure(cause).message;}finally{if(!signal.aborted&&current===generation)loading.value=false;}
}
async function submit(){
 if(!allowed.value||props.disabled||busy.value||dialogOpen.value||!source.value||reference.value||unreadable.value)return;
 const actor=session.user?.id,id=props.document.id,version=props.document.version,current=generation;
 dialogOpen.value=true;let accepted;try{accepted=await confirm({title:"確認出貨",message:"確認以上全部實揀數量及送貨資料？確認後會扣減庫存並更新訂單的出貨數量。同一張出貨單只能確認一次。",okLabel:"確認全部出貨"});}finally{dialogOpen.value=false;}if(!accepted)return;
 if(actor!==session.user?.id||id!==props.document.id||version!==props.document.version||current!==generation||!allowed.value||props.disabled||busy.value||reference.value||unreadable.value)return;
 await send({eventId:crypto.randomUUID(),version});
}
async function resend(){
 if(!missingOriginal.value||!intent.value||!reference.value||!allowed.value||props.disabled||busy.value||unreadable.value)return;
 await send(intent.value);
}
async function send(body){
 const actor=session.user?.id,id=props.document.id,current=generation,recovering=!!reference.value;
 const original=shipmentOriginalReference(body.eventId),key=storageKey();busy.value=true;error.value="";stop();
 intent.value=Object.freeze({...body});
 try{try{savePendingShipmentOperation(key,original,body);}catch{unreadable.value=true;error.value="無法保存原確認識別碼，請允許分頁儲存後再試。";return;}
  // Keep the original intent before POST; start GET polling only after its response.
  const result=await shipment.confirm(id,body);if(actor!==session.user?.id||id!==props.document.id||current!==generation)return;
  if(result.outcome==="SHIPPING"){reference.value=shipmentOperationReference(result);if(recovering)void refresh();}
  else{reference.value=null;intent.value=null;sessionStorage.removeItem(key);emit("settled");}
 }catch(cause){if(actor!==session.user?.id||id!==props.document.id||current!==generation)return;const failure=shipmentFailure(cause);error.value=failure.message;if([401,403].includes(cause?.status))emit("permissionLost");
  if(failure.action==="recover"){reference.value=original;if(recovering)void refresh();}
  else{
   reference.value=null;intent.value=null;sessionStorage.removeItem(key);
   if(!recovering&&cause?.status===409){
    if(failure.action==="allocation"||cause.code==="FULFILLMENT_STATE_CONFLICT"&&!cause.details?.cause){
     error.value="出貨未確認。若原分配已失效，請取消出貨草稿，把貨物放回原庫位及批號後再取消履約，釋放佔用後從工作佇列重新建立履約。";
    }
    // Phase A and a definitive failure can both advance the Draft version.
    emit("settled");
   }
  }
 }finally{if(actor===session.user?.id&&id===props.document.id&&current===generation)busy.value=false;}
}
function clearFailed(){if(operation.value?.status==="FAILED"&&props.document.status==="DRAFT"){reference.value=null;source.value=null;error.value="";}}
</script>
<template><section v-if="allowed||reference||unreadable||document.status==='SHIPPING'" aria-label="確認出貨與原事件恢復" class="q-mt-lg"><h2 class="text-h6">確認出貨</h2>
 <q-banner v-if="error||pollError" ref="summary" tabindex="-1" role="alert" class="bg-warning text-dark q-mb-md">{{ error||(missingOriginal&&intent?"查不到原確認操作。你可以用同一識別碼重新提交原內容。":pollError.message) }}<template #action><q-btn v-if="(error||pollError)&&document.status==='DRAFT'" flat label="返回履約單核對" :to="`/fulfillments/${document.fulfillmentId}`" /></template></q-banner>
 <q-banner v-if="reference" role="status" class="bg-warning text-dark q-mb-md"><p>原操作：{{ reference.eventId }}</p><p>最後查詢嘗試（香港時間）：{{ lastLookupAt===null?'尚未查詢':timestamp(lastLookupAt) }}</p><p v-if="resolvedReference?.correlationId">關聯識別碼：{{ resolvedReference.correlationId }}</p><p>{{ operation?.status==='SUCCEEDED'?'原確認已成功':operation?.status==='FAILED'?'原確認已失敗，輸入及歷史保留':polling?'正查詢同一確認結果；不會重新提交':'結果尚待確認，請繼續查詢原事件' }}</p><template #action><q-btn v-if="!operation||operation.status==='IN_PROGRESS'" flat label="查詢原確認結果" :loading="checking" :disable="polling||busy" @click="refresh" /><q-btn v-if="missingOriginal&&intent" flat label="以原操作重新提交" :disable="disabled||busy||!allowed||unreadable" @click="resend" /><q-btn v-if="operation?.status==='FAILED'&&document.status==='DRAFT'" flat label="已核對失敗結果，重新準備確認" @click="clearFailed" /></template></q-banner>
 <template v-if="allowed&&!reference&&!unreadable"><p>只會出貨已保存的實揀數量；不能在此更改 SKU、庫位、批號或數量。提交前請核對上方地址、聯絡人及物流資料。</p><q-btn flat label="載入完整出貨庫位摘要" :loading="loading" :disable="busy" @click="loadSource" />
  <DataTable v-if="source" :rows="source.rows" :columns="columns" row-key="allocationId" :initial-pagination="{page:1,rowsPerPage:100}"><template #no-data><p role="status">沒有可出貨明細。</p></template></DataTable>
  <p v-if="source">完整摘要共 {{ source.rows.length }} 筆庫位／批號，{{ document.lines.length }} 行。表格可分頁核對。</p><q-btn class="q-mt-md" color="primary" label="提交確認出貨" :loading="busy" :disable="disabled||!source||loading" @click="submit" />
 </template>
</section></template>
