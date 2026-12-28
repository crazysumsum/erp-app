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
const pending = ref(false);
const before = ref(null);
const working = computed(() => runs.value.some(r => ["RUNNING","QUEUED"].includes(r.status)));
const labels = {
  QUEUED:"排隊中", RUNNING:"取單中", SUCCEEDED:"取單完成", PARTIAL:"部分失敗", FAILED:"失敗", HELD:"擱置",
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
  if (to - from > 7 * 86400000) return "一次最多可取七日訂單";
  if (to > Date.now()) return "結束時間不可晚於現在";
  return "";
});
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

async function queue(order, all = false) {
  if (!order && !all && rangeError.value) return;
  const chosen = store.value;
  const values = all ? { version:chosen.version } : order ? { orderId:order.id, attempt:order.attempt } : { start:parse(start.value), end:parse(end.value) };
  const title = all ? "整間店舖重試" : order ? "重試建單" : "手動取單";
  const subject = all ? "重試這間店舖所有可重試的失敗訂單，包括其他頁面的訂單" : order ? order.number : display(values.start) + " 至 " + display(values.end) + "（香港時間）";
  if (!await confirm({title, message:chosen.storeCode + " · " + subject + "。系統會自動新增缺少的貨品，並建立及確認銷售訂單。"})) return;
  clearTimeout(timer);
  busy.value = true;
  try {
    const {runId} = await api.queue(all ? "retry-all" : order ? "retry" : "pull", {storeId:chosen.id, ...values});
    notifySuccess("已排入工作 #" + runId);
  } catch (e) { notifyError(e.message); }
  finally { await load(null); }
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
    <PageHeader :subtitle="autoPullEnabled ? '全部時間以香港時間顯示。' : '全部時間以香港時間顯示。自動取單未開啟（系統設定）'">
      <template #actions>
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
            <q-btn unelevated color="primary" icon="download" label="手動取單" :disable="busy || working || !!rangeError" @click="queue()" />
          </template>
          <q-badge v-if="!store.enabled" color="grey-7">店舖已停用</q-badge>
        </div>
        <q-banner v-if="canOperate && store.enabled && rangeError" role="alert" class="bg-amber-1">{{ rangeError }}</q-banner>
        <h2 class="text-subtitle1 text-weight-medium">最近取單工作</h2>
        <q-list bordered separator>
          <q-item v-for="run in runs.slice(0,5)" :key="run.id">
            <q-item-section>
              <q-item-label>#{{ run.id }} · {{ labels[run.status] }} · {{ run.source === 'AUTO' ? '自動' : '手動' }} · {{ display(run.createdAt) }}</q-item-label>
              <q-item-label caption>{{ run.start ? display(run.start) + ' 至 ' + display(run.end) : '重試建單' }} · 取回 {{ run.found }} · 新增 {{ run.added }} · 失敗 {{ run.failed }}</q-item-label>
              <q-item-label v-if="run.code" class="text-negative">{{ run.code }} · {{ run.message }}</q-item-label>
            </q-item-section>
          </q-item>
          <q-item v-if="!runs.length && !busy">尚無取單紀錄</q-item>
        </q-list>
        <div class="row items-center justify-between">
          <h2 class="text-subtitle1 text-weight-medium">訂單與建單結果</h2>
          <q-btn v-if="canOperate && store.enabled" flat color="primary" label="整間店舖重試" :disable="busy || working" @click="queue(null,true)" />
          <q-toggle v-model="pending" label="只看待處理" :disable="busy" @update:model-value="load(null)" />
        </div>
        <q-markup-table flat bordered>
          <thead><tr><th>子訂單號／下單時間</th><th>折後金額 (HKD)</th><th>配送方式／運單號</th><th>建單狀態／銷售單號</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="order in orders" :key="order.id">
              <td>{{ order.number }}<div class="text-caption">{{ display(order.orderedAt) }}</div></td>
              <td>{{ order.total ?? "—" }}</td>
              <td>{{ order.deliveryMethod || "—" }}<div class="text-caption">{{ order.trackingId || "—" }}</div></td>
              <td>
                <strong>{{ labels[order.status] }}</strong> {{ order.salesNumber }}
                <div v-if="order.completedAt" class="text-caption">{{ display(order.completedAt) }}</div>
                <div v-if="order.code" class="reason text-negative">{{ order.code }} {{ order.field }} · {{ order.message }}</div>
              </td>
              <td>
                <q-btn v-if="canReadRaw" flat label="原始資料" @click="showRaw(order.id)" />
                <q-btn v-if="canOperate && store.enabled && ['FAILED','HELD'].includes(order.status)" flat color="primary" label="重試建單" :disable="busy || working" @click="queue(order)" />
              </td>
            </tr>
            <tr v-if="!orders.length && !busy"><td colspan="5" class="text-center">{{ pending ? "沒有待處理訂單" : "沒有訂單" }}</td></tr>
          </tbody>
        </q-markup-table>
        <q-btn v-if="before" flat label="最新訂單" :disable="busy" @click="load(null)" />
        <q-btn v-if="orders.length === 50" flat label="較早訂單" :disable="busy" @click="load(orders.at(-1).id)" />
      </template>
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
