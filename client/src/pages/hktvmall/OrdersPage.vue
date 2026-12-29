<script>
export const page = {
  name: "hktvmall-orders",
  path: "/system/hktvmall/orders",
  title: "HKTVmall 訂單",
  requires: { permissions: ["hktvmall.view"] },
  menu: { group: "system", icon: "receipt_long", order: 11 }
};
</script>

<script setup>
import { computed, onMounted, onUnmounted, ref } from "vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import { confirm } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess, notifyWarning } from "@/framework/ui/notify.js";
import { useSessionStore } from "@/stores/session.js";
import WaybillViewer from "@/components/hktvmall/WaybillViewer.vue";
import api from "@/services/hktvmall.js";

const session = useSessionStore();
const canOperate = computed(() => session.permissions.includes("hktvmall.operation"));
const canReadRaw = computed(() => session.permissions.includes("hktvmall.log.view"));
const stores = ref([]);
const store = ref(null);
const autoPullEnabled = ref(false);
const orders = ref([]);
const runs = ref([]);
const busy = ref(false);
const error = ref("");
const raw = ref(null);
const preview = ref(null);
const history = ref(null);
const onlyUnprinted = ref(true);
const jobNames = { ORDER_PULL:"取單", WAYBILL_PULL:"取運單", WAYBILL_PRINT:"生成列印" };
const billStatus = { NONE:"待取運單", FETCHED:"已取運單", FAILED:"取運單失敗" };
const stale = order => order.waybillId && order.savedTracking !== order.trackingId;
const expired = order => order.missingRaw && ["FAILED","DETAIL_FETCHED"].includes(order.status) && order.code !== "DETAIL_REJECTED";

const pending = ref(false);
const before = ref(null);
const working = computed(() => runs.value.some(r => ["RUNNING","QUEUED"].includes(r.status)));
const labels = {
  QUEUED:"排隊中", RUNNING:"執行中", SUCCEEDED:"已完成", PARTIAL:"部分失敗", FAILED:"失敗", HELD:"擱置",
  DISCOVERED:"待取明細", DETAIL_FETCHED:"待提交", SUBMITTED:"銷售接單中", ORDER_CREATED:"已建單"
};
const hk = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,16);
const display = ms => ms ? hk(ms).replace("T"," ") : "—";
const parse = text => Date.parse(text + "+08:00");
const now = Date.now();
const start = ref(hk(now - 180 * 60000));
const end = ref(hk(now));
const rangeError = computed(() => {
  const from = parse(start.value), to = parse(end.value);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "請填寫開始及結束時間";
  if (from >= to) return "結束時間必須晚於開始時間";

  if (to > Date.now()) return "結束時間不可晚於現在";
  return "";
});
const orderRangeError = computed(() => rangeError.value || (parse(end.value)-parse(start.value)>7*86400000 ? "一次最多可取七日訂單" : ""));
let timer, closed = false;
onUnmounted(() => { closed = true; clearTimeout(timer); });

async function load(cursor = before.value, refreshStore = false) {
  clearTimeout(timer);
  busy.value = true;
  error.value = "";
  try {
    if (refreshStore || !stores.value.length) {
      const result = await api.stores();
      stores.value = result.stores;
      autoPullEnabled.value = result.autoPullEnabled;
      store.value = stores.value.find(s => s.id === store.value?.id) ?? stores.value[0] ?? null;
    }
    if (!store.value) return;
    const params = {storeId:store.value.id, pending:Number(pending.value)};
    if (cursor) params.before = cursor;
    const data = await api.orders(params);
    orders.value = data.orders;
    runs.value = data.runs;
    before.value = cursor;
    if (!closed && (working.value || orders.value.some(o => ["SUBMITTED","DETAIL_FETCHED"].includes(o.status) && !o.code))) {
      timer = setTimeout(() => load(), 5000);
    }
  } catch (e) {
    orders.value = [];
    runs.value = [];
    error.value = e.message;
  } finally { busy.value = false; }
}
onMounted(() => load());

async function queue(action, order) {
  const titles = {pull:"手動取單", retry:"重試建單", "retry-all":"整間店舖重試", refetch:"重新取回內容", waybills:"手動取運單", print:"生成運單"};
  const chosen = store.value;
  const body = {storeId:chosen.id};
  let subject;
  if (order) {
    Object.assign(body, {orderId:order.id, attempt:order.attempt});
    subject = order.number;
  } else if (action === "retry-all") {
    body.version = chosen.version;
    subject = "重試這間店舖所有可重試的失敗訂單，包括其他頁面的訂單";
  } else {
    if (action === "pull" ? orderRangeError.value : rangeError.value) return;
    Object.assign(body,{start:parse(start.value),end:parse(end.value)});
    subject = display(body.start) + " 至 " + display(body.end) + "（香港時間）";
  }
  if (action === "print") body.onlyUnprinted = onlyUnprinted.value;
  const note = action === "waybills" ? "會更新這段時間已建單的單張運單。" :
    action === "print" ? (onlyUnprinted.value ? "只生成尚未列印的運單。" : "包括已列印的運單。") :
    "系統會自動新增缺少的貨品，並建立及確認銷售訂單。";
  if (!await confirm({title:titles[action],message:chosen.storeCode + " · " + subject + "。" + note})) return;
  clearTimeout(timer);
  busy.value = true;
  try {
    const {runId} = await api.queue(action,body);
    notifySuccess("已排入工作 #" + runId);
  } catch (e) { notifyError(e.message); }
  finally { await load(null); }
}

async function showHistory(runId, cursor) {
  const storeId = store.value.id;
  const params = {storeId};
  if (runId) params.runId = runId;
  if (cursor) params.before = cursor;
  try {
    const {items} = await api.documents(params);
    if(store.value.id === storeId) history.value = {items,runId,cursor};
  } catch(e) { notifyError(e.message); }
}

async function showRaw(orderId) {
  try {
    const result = await api.orderRaw({storeId:store.value.id,orderId});
    if (!result.items.length) return notifyWarning("沒有可用的原始資料，資料只保留十四日。");
    raw.value = result.items[0].payload;
  } catch (e) { notifyError(e.message); }
}
</script>

<template>
  <div>
    <PageHeader :subtitle="autoPullEnabled ? '全部時間以香港時間顯示。' : '全部時間以香港時間顯示。自動取單及自動取運單未開啟（系統設定）'">
      <template #actions>
        <q-btn v-if="canOperate && store" flat label="列印紀錄" @click="showHistory()" />
        <q-btn flat to="/system/hktvmall" label="店舖設定" />
        <q-btn flat icon="refresh" label="重新載入" :disable="busy" @click="load(before,true)" />
      </template>
    </PageHeader>
    <q-linear-progress v-if="busy" indeterminate />
    <div class="q-px-md q-pb-lg">
      <q-banner v-if="error" class="bg-red-1" role="alert">{{ error }}</q-banner>
      <q-banner v-else-if="!busy && !stores.length">尚未新增店舖</q-banner>
      <template v-if="store">
        <div class="row items-center q-gutter-md q-mb-md">
          <q-select v-model="store" label="店舖" aria-label="店舖" outlined :options="stores" :disable="busy"
            :option-label="s => s.storeCode + ' · ' + s.storeName" option-value="id" @update:model-value="load(null)" />
          <template v-if="canOperate && store.enabled">
            <q-input v-model="start" outlined label="開始時間" aria-label="開始時間" type="datetime-local" stack-label />
            <q-input v-model="end" outlined label="結束時間" aria-label="結束時間" type="datetime-local" stack-label />
            <q-btn unelevated color="primary" icon="download" label="手動取單" :disable="busy || working || !!orderRangeError" @click="queue('pull')" />
          </template>
          <q-badge v-if="!store.enabled" color="grey-7">店舖已停用</q-badge>
        </div>
        <q-banner v-if="canOperate && store.enabled && orderRangeError" role="alert" class="bg-amber-1">{{ orderRangeError }}</q-banner>
        <div v-if="canOperate && store.enabled" class="row items-center q-gutter-md">
          <q-btn outline color="primary" label="手動取運單" :disable="busy || working || !!rangeError" @click="queue('waybills')" />
          <q-checkbox v-model="onlyUnprinted" label="只印未列印的" />
          <q-btn unelevated color="primary" label="生成運單" icon="print" :disable="busy || working || !!rangeError" @click="queue('print')" />
          <span class="text-caption">依上方下單時段生成，紙張 {{ store.waybillPaperSize }}。生成後即標記為已列印。</span>
        </div>
        <h2 class="text-subtitle1 text-weight-medium">最近工作</h2>
        <q-list bordered separator>
          <q-item v-for="run in runs.slice(0,5)" :key="run.id">
            <q-item-section>
              <q-item-label>#{{ run.id }} · {{ jobNames[run.kind] }} · {{ labels[run.status] }} · {{ run.source === 'AUTO' ? '自動' : '手動' }} · {{ display(run.createdAt) }}</q-item-label>
              <q-item-label caption>{{ run.start ? display(run.start) + ' 至 ' + display(run.end) : (run.kind === 'ORDER_PULL' ? '重試或重取內容' : '待取運單') }} · 共 {{ run.found }} · {{ run.kind === 'ORDER_PULL' ? '新增 ' + run.added : '成功 ' + run.succeeded }} · 失敗 {{ run.failed }}</q-item-label>
              <q-item-label v-if="run.code" class="text-negative">{{ run.code }} · {{ run.message }}</q-item-label>
            </q-item-section>
            <q-item-section v-if="canOperate && run.kind === 'WAYBILL_PRINT' && run.succeeded" side>
              <q-btn flat color="primary" label="查看文件" @click="showHistory(run.id)" />
            </q-item-section>
          </q-item>
          <q-item v-if="!runs.length && !busy">尚無取單紀錄</q-item>
        </q-list>
        <div class="row items-center justify-between">
          <h2 class="text-subtitle1 text-weight-medium">訂單與建單結果</h2>
          <q-btn v-if="canOperate && store.enabled" flat color="primary" label="整間店舖重試" :disable="busy || working" @click="queue('retry-all')" />
          <q-toggle v-model="pending" label="只看待處理" :disable="busy" @update:model-value="load(null)" />
        </div>
        <q-markup-table flat bordered>
          <thead><tr><th>子訂單號／下單時間</th><th>折後金額 (HKD)</th><th>配送方式／運單號</th><th>建單狀態／銷售單號</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="order in orders" :key="order.id">
              <td>{{ order.number }}<div class="text-caption">{{ display(order.orderedAt) }}</div></td>
              <td>{{ order.total ?? "—" }}</td>
              <td>{{ order.deliveryMethod || "—" }}<div class="text-caption">{{ order.trackingId || "—" }}</div>
                <div v-if="order.status === 'ORDER_CREATED'" class="text-caption">
                  {{ order.waybillStatus === "FETCHED" && !order.waybillId ? "運單已到期" : billStatus[order.waybillStatus] }}
                  <strong v-if="stale(order)" class="text-negative">運單已過時</strong>
                  <div v-if="order.printedAt">已生成列印 {{ display(order.printedAt) }}</div>
                </div>
              </td>
              <td>
                <strong>{{ labels[order.status] }}</strong> {{ order.salesNumber }}
                <div v-if="order.completedAt" class="text-caption">{{ display(order.completedAt) }}</div>
                <div v-if="order.code" class="reason text-negative">{{ order.code }} {{ order.field }} · {{ order.message }}</div>
              </td>
              <td>
                <q-btn v-if="canOperate && order.waybillId" flat label="查看運單" @click="preview={id:order.waybillId,stale:stale(order)}" />
                <q-btn v-if="canOperate && store.enabled && expired(order)" flat label="重新取回內容" :disable="busy || working" @click="queue('refetch',order)" />
                <q-btn v-if="canReadRaw" flat label="原始資料" @click="showRaw(order.id)" />
                <q-btn v-if="canOperate && store.enabled && !expired(order) && ['FAILED','HELD'].includes(order.status)" flat color="primary" label="重試建單" :disable="busy || working" @click="queue('retry',order)" />
              </td>
            </tr>
            <tr v-if="!orders.length && !busy"><td colspan="5" class="text-center">{{ pending ? "沒有待處理訂單" : "沒有訂單" }}</td></tr>
          </tbody>
        </q-markup-table>
        <q-btn v-if="before" flat label="最新訂單" :disable="busy" @click="load(null)" />
        <q-btn v-if="orders.length === 50" flat label="較早訂單" :disable="busy" @click="load(orders.at(-1).id)" />
      </template>
      <q-dialog :model-value="!!history" @hide="history=null">
        <q-card v-if="history" class="q-pa-md">
          <h3 class="text-h6">列印紀錄 · 保留十四日</h3>
          <q-list separator>
            <q-item v-for="file in history.items" :key="file.id">
              <q-item-section>
                <q-item-label>工作 #{{ file.runId }} · {{ display(file.fetchedAt) }} · {{ file.paperSize }} · {{ file.orderCount }} 張</q-item-label>
                <q-item-label caption class="reason">{{ file.numbers }}</q-item-label>
              </q-item-section>
              <q-item-section side><q-btn flat color="primary" label="開啟" @click="preview=file" /></q-item-section>
            </q-item>
            <q-item v-if="!history.items.length">沒有可用的列印文件</q-item>
          </q-list>
          <q-btn v-if="history.cursor" flat label="最新紀錄" @click="showHistory(history.runId)" />
          <q-btn v-if="history.items.length===20" flat label="較早紀錄" @click="showHistory(history.runId,history.items.at(-1).id)" />
          <q-btn v-close-popup flat label="關閉" />
        </q-card>
      </q-dialog>
      <WaybillViewer v-if="preview" :store-id="store.id" :document="preview" @close="preview=null" />
      <q-dialog :model-value="!!raw" @hide="raw = null">
        <q-card class="q-pa-md">
          <h3 class="text-h6">訂單原始資料</h3>
          <pre>{{ JSON.stringify(raw, null, 2) }}</pre>
          <q-btn v-close-popup flat label="關閉" />
        </q-card>
      </q-dialog>
    </div>
  </div>
</template>

<style scoped>
th { text-align:left; }
.reason, pre { white-space:pre-wrap; overflow-wrap:anywhere; }
.reason { max-width:320px; }
</style>
