<script>
export const page={name:"sales-import-create",path:"/sales/imports/new",title:"上傳銷售 CSV",requires:{permissions:["sales.view","sales.import"]}};
</script>
<script setup>
import {ref,watch} from "vue";
import {useRouter} from "vue-router";
import PageHeader from "@/framework/layout/PageHeader.vue";
import FormPanel from "@/framework/ui/FormPanel.vue";
import {useRequestAbort} from "@/framework/http/useRequestAbort.js";
import {notifyError,notifyWarning} from "@/framework/ui/notify.js";
import sales from "@/services/sales.js";
const router=useRouter(),signal=useRequestAbort(),file=ref(null),eventId=ref(crypto.randomUUID()),templateBusy=ref(false),guide=ref(null),guideLoading=ref(false),guideError=ref(false);
watch(file,()=>{eventId.value=crypto.randomUUID();});
async function upload() {
 if(!file.value||!file.value.name.toLowerCase().endsWith(".csv")||file.value.size<1)throw Error("請選擇非空 CSV，並包含表頭及至少一行資料。");
 const sizeLimit=guide.value?.maxBytes??50*1024*1024;
 if(file.value.size>sizeLimit)throw Error(`CSV 檔案大小超過 ${sizeLimit.toLocaleString("zh-HK")} 位元組，請拆分檔案後重試。`);
 try {return await sales.uploadImport({file:file.value,eventId:eventId.value,signal});}
 catch(error) {
  if(["UPLOAD_FILE_TOO_LARGE","UPLOAD_TOTAL_TOO_LARGE","UPLOAD_REQUEST_TOO_LARGE"].includes(error.code))throw Error("CSV 檔案超過大小上限，請拆分檔案後重試。");
  if(error.code==="UPLOAD_TYPE_MISMATCH")throw Error("CSV 編碼或內容格式錯誤，請另存為 UTF-8 的 CSV。");
  if(["SALES_IMPORT_FILE_INVALID","SALES_IMPORT_VERSION_UNSUPPORTED"].includes(error.code))throw Error(error.message);
  throw error;
 }
}
async function showGuide() {
 if(guide.value||guideLoading.value)return;
 guideLoading.value=true;guideError.value=false;
 try {guide.value=await sales.getImportTemplateGuide({signal});}
 catch {if(!signal.aborted)guideError.value=true;}
 finally {guideLoading.value=false;}
}
async function template(){templateBusy.value=true;try{const {blob,fileName}=await sales.downloadImportTemplate({signal});if(signal.aborted)return;const url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download=fileName??"sales-import-template.csv";link.click();URL.revokeObjectURL(url);}catch{if(!signal.aborted)notifyError("範本下載失敗，請重試。");}finally{templateBusy.value=false;}}
function uploaded(result) {
 if(signal.aborted)return;
 if(result.warnings?.some(warning=>warning.code==="SAME_FILE_PREVIOUSLY_UPLOADED"))notifyWarning("這個 CSV 檔案曾上傳，本次仍會繼續預檢。");
 router.push(`/sales/imports/${result.importJob.id}`);
}
</script>
<template><div><PageHeader subtitle="CSV 1.0 · UTF-8"><template #actions><q-btn flat label="返回批次" to="/sales/imports" /></template></PageHeader><div class="q-px-md q-pb-md"><q-card><q-card-section><h2 class="text-h6 q-ma-none">選擇檔案</h2><p>先下載範本；同一來源訂單須使用相同來源 key 及一致訂單表頭，行可以不連續。上傳只會建立預檢工作，確認前不會建立銷售訂單。</p><q-btn label="下載 CSV 範本" outline color="primary" :loading="templateBusy" @click="template" />
   <p class="q-mt-md">庫存不足時按檔案次序分配；個別訂單如因系統暫時故障需要重試，其後的訂單可能先取得庫存。</p>
   <details @toggle="$event.target.open && showGuide()">
    <summary class="cursor-pointer text-weight-medium">查看 17 欄欄位說明</summary>
    <p v-if="guideLoading" role="status">正在讀取欄位說明…</p>
    <p v-if="guideError" role="alert">欄位說明暫時無法讀取。<q-btn flat label="重新讀取欄位說明" @click="showGuide" /></p>
    <template v-if="guide">
     <p>上限：{{ guide.maxBytes.toLocaleString('zh-HK') }} 位元組、{{ guide.maxRows.toLocaleString('zh-HK') }} 行、{{ guide.maxOrders.toLocaleString('zh-HK') }} 張來源訂單。</p>
     <dl>
      <div v-for="column in guide.columns" :key="column.name" class="q-mb-sm">
       <dt class="text-weight-medium break-word">{{ column.name }}</dt><dd class="q-ml-none">{{ column.description }}</dd>
      </div>
     </dl>
    </template>
   </details>
   <FormPanel class="q-mt-md" :on-submit="upload" @success="uploaded" v-slot="{submitting}"><q-file v-model="file" label="銷售 CSV 檔案" aria-label="銷售 CSV 檔案" accept=".csv,text/csv" outlined :disable="submitting" :rules="[v=>!!v||'請選擇 CSV 檔案']" /><p class="text-body2">連線中斷時，可重試目前檔案；同一事件 ID 會保留，避免重複建立工作。</p><div class="row q-gutter-sm"><q-btn label="上傳並預檢" type="submit" color="primary" :loading="submitting" /></div></FormPanel></q-card-section></q-card></div></div></template>
