<script>
export const page={name:"sales-orders",path:"/sales/orders",title:"銷售訂單",requires:{permissions:["sales.view"]},menu:{group:"salesOrderManagement",icon:"receipt_long",order:20}};
</script>
<script setup>
import { formatMoney, formatQuantity } from "@/framework/ui/numberFormat.js";
import { computed,onBeforeUnmount,reactive,ref,watch } from "vue";
import { useRoute,useRouter } from "vue-router";
import appConfig from "@config/app.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import ReferencePicker from "@/framework/ui/ReferencePicker.vue";
import { statusLabels,statusColors,sourceLabels,quantityLabels } from "@/components/sales/salesOrderPresentation.js";
import { can } from "@/framework/authorization/can.js";
import { useSessionStore } from "@/stores/session.js";
import SalesExportButton from "@/components/sales/SalesExportButton.vue";
import sales from "@/services/sales.js";
import { searchCustomerReferences, searchWarehouseReferences } from "@/services/referenceLookups.js";
const props=defineProps({outstanding:{type:Boolean,default:false}});
const route=useRoute(),router=useRouter(),session=useSessionStore(),manage=computed(()=>can(session,{permissions:["sales.mgmt"]}));
const filters=reactive({view:"",q:"",number:"",status:null,sourceType:null,channelCode:"",externalOrderId:"",customerId:null,warehouseId:null,hasBackorder:null,orderDateFrom:"",orderDateTo:""}),rows=ref([]);
const viewOptions=[{value:"all",label:"全部"},{value:"mine",label:"我的訂單"},{value:"outstanding",label:"未完成"},{value:"backorder",label:"有欠貨"},{value:"finalized",label:"已結束"}];
const statusOptions=Object.entries(statusLabels).map(([value,label])=>({value,label})),sourceOptions=Object.entries(sourceLabels).map(([value,label])=>({value,label}));
function referenceFilter(key, referenceFromRow){
 const selected=ref(null);
 return computed({
  get(){
   const id=filters[key];
   if(id===null)return null;
   if(selected.value&&String(selected.value.id)===id)return selected.value;
   const row=rows.value.find(item=>String(referenceFromRow(item).id)===id);
   return row?referenceFromRow(row):{id,code:`ID ${id}`};
  },
  set(reference){
   selected.value=reference;
   filters[key]=reference?String(reference.id):null;
  }
 });
}
const customer=referenceFilter("customerId",row=>({id:row.customerId,code:row.customerCode,name:row.customerName}));
const warehouse=referenceFilter("warehouseId",row=>({id:row.fulfillmentWarehouseId,code:row.warehouseCode,name:row.warehouseName}));
const filterQuery=computed(()=>Object.fromEntries(Object.entries(route.query).filter(([key,value])=>key in filters&&value!==""))),tableKey=computed(()=>JSON.stringify(filterQuery.value));
watch(tableKey,()=>{for(const key of Object.keys(filters))filters[key]=route.query[key]??(["status","sourceType","customerId","warehouseId","hasBackorder"].includes(key)?null:"");},{immediate:true});
const quantityColumns=props.outstanding?[
 {name:"baseUomCode",label:"基本單位",field:row=>row.quantities?.baseUomCode??"—"},
 ...Object.entries(quantityLabels).map(([key,label])=>({
  name:`${key}BaseQuantity`,field:row=>row.quantities?.[`${key}BaseQuantity`],format:formatQuantity,label:`${label}（基本單位）`,align:"right"
 }))
]:[{
 name:"reservationSummary",label:"已預留／欠貨",align:"right",field:({quantities})=>quantities
  ? `${formatQuantity(quantities.reservedBaseQuantity)}／${formatQuantity(quantities.backorderedBaseQuantity)} ${quantities.baseUomCode}`
  : "多種單位，見明細"
}];
const columns=[{name:"number",label:"訂單編號",field:"number",align:"left",sortable:true},{name:"customerName",label:"客戶",field:"customerName",align:"left",sortable:true},
 {name:"sourceType",label:"來源",field:"sourceType",sortable:true},{name:"orderDate",label:"訂單日期",field:"orderDate",sortable:true},{name:"warehouseName",label:"倉庫",field:"warehouseName",align:"left"},{name:"status",label:"狀態",field:"status",sortable:true},
 {name:"totalAmount",label:"總額",field:"totalAmount",align:"right",sortable:true},{name:"hasBackorder",label:"欠貨",field:"hasBackorder"},{name:"updatedAt",label:"更新時間",field:"updatedAt",sortable:true},...quantityColumns,{name:"actions",label:"操作",align:"right"}];
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const pagination=()=>({page:Number.isSafeInteger(Number(route.query.page))&&Number(route.query.page)>0?Number(route.query.page):1,rowsPerPage:appConfig.pageSizeOptions.includes(Number(route.query.pageSize))?Number(route.query.pageSize):appConfig.defaultPageSize,rowsNumber:0,sortBy:columns.some(c=>c.name===route.query.sortBy&&c.sortable)?route.query.sortBy:"orderDate",descending:route.query.descending!=="false"});
const applied=ref(null);
watch(tableKey,()=>{applied.value=null;});
async function fetchRows(params){const key=tableKey.value,query={...filterQuery.value},result=await (props.outstanding?sales.listOutstanding:sales.listOrders)({...params,...query,filter:query.q??"",signal:controller.signal});
 if(key===tableKey.value&&!controller.signal.aborted){rows.value=result.rows;
  applied.value={...query,sortBy:params.sortBy??"orderDate",descending:params.descending??true,...(props.outstanding?{outstanding:true}:{})};
  await router.replace({query:{...query,page:String(params.page),pageSize:String(params.rowsPerPage),sortBy:params.sortBy??"orderDate",descending:String(params.descending)}});}return result;}
function apply(){router.replace({query:Object.fromEntries(Object.entries(filters).filter(([,value])=>value!==null&&value!==""))});}
function reset(){router.replace({query:{}});}
function acceptId(value,done){if(/^[1-9]\d*$/u.test(value)&&Number.isSafeInteger(Number(value)))done({id:value,code:`ID ${value}`},"add-unique");}
function timestamp(value){return new Intl.DateTimeFormat("zh-HK",{timeZone:"Asia/Hong_Kong",dateStyle:"short",timeStyle:"short"}).format(new Date(value));}
</script>
<template><div><PageHeader :title="outstanding?'未完成銷售訂單':'銷售訂單'" :subtitle="outstanding?'已確認且尚有未履約數量；數量以基本單位顯示。':'查詢尚未封存的銷售訂單。'"><template #actions><SalesExportButton :filters="applied??{}" :disabled="!applied" /><q-btn flat label="匯出工作" to="/sales/exports" /><q-btn flat :label="outstanding?'全部訂單':'未完成訂單'" :to="outstanding?'/sales/orders':'/sales/orders/outstanding'" /><q-btn v-if="manage" color="primary" label="新增銷售訂單" to="/sales/orders/new" /></template></PageHeader>
 <div class="q-px-md q-pb-md"><div class="row q-col-gutter-md">
  <div class="col-12 col-md-3"><q-select v-model="filters.view" label="常用檢視" :options="outstanding?viewOptions.slice(0,2):viewOptions" emit-value map-options outlined dense /></div>
  <div class="col-12 col-md-4"><q-input v-model="filters.q" label="客戶代碼／名稱／PO" aria-label="客戶代碼／名稱／PO" maxlength="190" outlined dense @keyup.enter="apply" /></div>
  <div class="col-12 col-md-4"><q-input v-model="filters.number" label="訂單編號（精確）" aria-label="訂單編號（精確）" maxlength="20" outlined dense @keyup.enter="apply" /></div>
  <div class="col-12 col-md-2"><q-select v-model="filters.status" label="狀態" :options="statusOptions" clearable emit-value map-options outlined dense /></div>
  <div class="col-12 col-md-2"><q-select v-model="filters.sourceType" label="來源" :options="sourceOptions" clearable emit-value map-options outlined dense /></div>
  <div class="col-12 col-md-3"><q-input v-model="filters.channelCode" label="渠道代碼" maxlength="50" outlined dense /></div>
  <div class="col-12 col-md-3"><q-input v-model="filters.externalOrderId" label="外部訂單編號（精確）" maxlength="190" outlined dense /></div>
  <div class="col-12 col-md-3"><ReferencePicker v-model="customer" label="客戶" aria-label="客戶代碼、名稱或 ID" :search="searchCustomerReferences" hint="可輸入 ID 後按 Enter 精確篩選" maxlength="190" @new-value="acceptId" /></div>
  <div class="col-12 col-md-3"><ReferencePicker v-model="warehouse" label="倉庫" aria-label="倉庫代碼、名稱或 ID" :search="searchWarehouseReferences" hint="可輸入 ID 後按 Enter 精確篩選" maxlength="190" @new-value="acceptId" /></div>
  <div class="col-12 col-md-3"><q-select v-model="filters.hasBackorder" label="欠貨" :options="[{value:'true',label:'有欠貨'},{value:'false',label:'沒有欠貨'}]" clearable emit-value map-options outlined dense /></div>
  <div class="col-12 col-md-3"><q-input v-model="filters.orderDateFrom" label="訂單日期由" type="date" outlined dense /></div><div class="col-12 col-md-3"><q-input v-model="filters.orderDateTo" label="訂單日期至" type="date" outlined dense /></div>
 </div><div class="row q-gutter-sm q-mt-md"><q-btn label="搜尋" color="primary" @click="apply" /><q-btn flat label="清除篩選" @click="reset" /></div></div>
 <div class="q-px-md q-pb-md" aria-live="polite"><div role="region" :aria-label="outstanding?'未完成訂單結果':'訂單查詢結果'" tabindex="0" class="scroll"><DataTable :key="tableKey" :fetch="fetchRows" :columns="columns" sticky-actions :initial-pagination="pagination()">
  <template #body-cell-customerName="{row}"><EllipsisCell :text="`${row.customerCode} — ${row.customerName}`" /></template>
  <template #body-cell-warehouseName="{row}"><EllipsisCell :text="`${row.warehouseCode} — ${row.warehouseName}`" /></template>
  <template #body-cell-sourceType="{row}"><q-td>{{ sourceLabels[row.sourceType] }}</q-td></template>
  <template #body-cell-status="{row}"><q-td><q-badge :color="statusColors[row.status]" :label="statusLabels[row.status]" /></q-td></template>
  <template #body-cell-totalAmount="{row}"><q-td class="text-right">{{ row.currencyCode }} {{ formatMoney(row.totalAmount, row.currencyCode) }}</q-td></template>
  <template #body-cell-hasBackorder="{row}"><q-td><q-badge v-if="row.hasBackorder" color="warning" text-color="dark" :label="`有欠貨（${row.backorderLineCount} 行）`" /><span v-else>沒有</span></q-td></template>
  <template #body-cell-updatedAt="{row}"><q-td>{{ timestamp(row.updatedAt) }}</q-td></template>
  <template #body-cell-actions="{row}"><q-td class="text-right"><q-btn flat :label="`查看 ${row.number}`" :to="`/sales/orders/${row.id}`" /><div v-if="outstanding&&!row.quantities" class="text-caption">數量請見明細</div></q-td></template>
  <template #no-data><p role="status">{{ outstanding?'沒有符合條件的未完成銷售訂單；請調整搜尋條件。':'沒有符合條件的未封存銷售訂單；請調整搜尋條件。' }}</p></template>
 </DataTable></div></div></div></template>
