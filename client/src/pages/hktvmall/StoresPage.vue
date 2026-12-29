<script>
export const page = {
  name: "hktvmall-stores",
  path: "/system/hktvmall",
  title: "HKTVmall 店舖",
  requires: { permissions: ["hktvmall.view"] },
  menu: { group: "system", icon: "storefront", order: 10 }
};
</script>

<script setup>
import { computed, onMounted, ref } from "vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess, notifyWarning } from "@/framework/ui/notify.js";
import { useSessionStore } from "@/stores/session.js";
import api from "@/services/hktvmall.js";

const session = useSessionStore();
const settings = computed(() => session.permissions.includes("hktvmall.settings"));
const logs = computed(() => session.permissions.includes("hktvmall.log.view"));
const stores = ref([]);
const autoPullEnabled = ref(false);
const busy = ref(false);
const error = ref("");
const form = ref(null);
const options = ref({});
const customers = ref([]);
const warnings = ref([]);
const uuid = ref("");
const privateKey = ref("");
const history = ref("");
const records = ref([]);
const detail = ref(null);
const paper = ["A5", "LABEL_WAYBILL_ONLY", "LABEL_WITH_SKU_LIST"];
const actions = { save:"儲存", enable:"啟用", disable:"停用", test:"測試連線" };
const events = { create:"新增店舖", update:"修改設定", credentials:"更換憑證", pull:"手動取單", retry:"重試建單", "retry-all":"整間店舖重試", waybills:"手動取運單", print:"生成運單", refetch:"重新取回內容", ...actions };
const required = value => !!value || "請選擇";
const interval = value => (Number.isInteger(value) && value >= 1 && value <= 1440) || "請輸入 1 至 1440 的整數";
const date = ms => new Date(ms).toLocaleString("zh-HK", { timeZone:"Asia/Hong_Kong", hour12:false });

async function load() {
  busy.value = true;
  error.value = "";
  try {
    const result = await api.stores();
    stores.value = result.stores;
    autoPullEnabled.value = result.autoPullEnabled;
  }
  catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
onMounted(load);

function closeForm() {
  uuid.value = privateKey.value = "";
  form.value = null;
  customers.value = [];
  warnings.value = [];
}

async function edit(store) {
  busy.value = true;
  try {
    options.value = await api.options();
    if (store) {
      const { enabled:_enabled, credentialsUpdatedAt:_updated, lastSuccess:_last, failures:_failures, ...fields } = store;
      form.value = fields;
      await checkCustomer(fields.customerId);
    } else {
      form.value = { storeCode:"", storeName:"", customerId:null, warehouseId:null, autoSkuCategoryId:null,
        autoSkuUomId:null, orderPullIntervalMinutes:5, waybillPullIntervalMinutes:10,
        waybillPaperSize:"A5" };
    }
  } catch (e) { notifyError(e.message); }
  finally { busy.value = false; }
}

async function searchCustomers(q, update, abort) {
  try {
    const { items } = await api.customers({ q });
    update(() => { customers.value = items; });
  } catch (e) { abort(); notifyError(e.message); }
}

async function checkCustomer(id) {
  warnings.value = [];
  try {
    const result = await api.customers({ id });
    if (form.value?.customerId !== id) return;
    customers.value = result.items;
    warnings.value = result.warnings;
  } catch (e) { notifyError(e.message); }
}

async function command(action, store) {
  const save = action === "save";
  const password = await promptPassword({ title:actions[action] + " · " + store.storeCode, message:"請輸入登入密碼以確認操作。" });
  if (!password) return;
  busy.value = true;
  try {
    const payload = save ? { ...store } : { id:store.id, version:store.version };
    if (save && uuid.value) payload.secret = { uuid:uuid.value.trim(), privateKey:privateKey.value };
    const result = await api.command(action, { ...payload, password });
    closeForm();
    notifySuccess(action === "test" ? "店舖連線成功" : actions[action] + "成功");
    if (result.warnings?.length) notifyWarning(result.warnings.join("。"));
    await load();
  } catch (e) {
    notifyError(e.message);
    if (e.code === "VERSION_CONFLICT") { closeForm(); await load(); }
  } finally { busy.value = false; }
}

async function showHistory(kind, before) {
  busy.value = true;
  try {
    const { items } = kind === "audit" ? await api.audit() : await api.logs(before ? { before } : {});
    records.value = items;
    history.value = kind;
  } catch (e) { notifyError(e.message); }
  finally { busy.value = false; }
}

async function showLog(id) {
  try {
    detail.value = (await api.logs({ id })).items[0];
    if (!detail.value) notifyWarning("這筆日誌已到期");
  } catch (e) { notifyError(e.message); }
}
</script>

<template>
  <div>
    <PageHeader :subtitle="autoPullEnabled ? '管理店舖連線、自動取單和運單設定。' : '自動取單及自動取運單未開啟（系統設定）'">
      <template #actions>
        <div v-if="!form && !history" class="row q-gutter-sm">
          <q-btn flat to="/system/hktvmall/orders" label="查看訂單" />
          <q-btn v-if="logs" flat label="介面日誌" :disable="busy" @click="showHistory('logs')" />
          <q-btn v-if="settings" flat label="操作紀錄" :disable="busy" @click="showHistory('audit')" />
          <q-btn v-if="settings" unelevated color="primary" icon="add" label="新增店舖" :disable="busy" @click="edit()" />
        </div>
        <q-btn v-else flat label="返回店舖" :disable="busy" @click="closeForm(); history = ''; detail = null; records = []" />
      </template>
    </PageHeader>
    <q-linear-progress v-if="busy" indeterminate />
    <div class="q-px-md q-pb-md">
      <q-banner v-if="error" class="bg-red-1" role="alert">{{ error }}<q-btn flat label="重試" @click="load" /></q-banner>
      <q-form v-else-if="settings && form" class="shop-form" @submit="command('save', form)">
        <h2 class="text-h6 q-mt-none">{{ form.id ? "編輯店舖" : "新增店舖" }}</h2>
        <div class="fields">
          <q-input v-model.trim="form.storeCode" outlined aria-label="店舖代碼" label="店舖代碼" maxlength="20" :readonly="!!form.id"
            hint="Storefront Store Code（SKU 前綴），儲存後不能更改。" :rules="[v => !!v || '請輸入店舖代碼', v => /^[A-Za-z0-9]+$/.test(v) || '只可使用英文字母和數字']" />
          <q-input v-model.trim="form.storeName" outlined aria-label="店舖名稱" label="店舖名稱" maxlength="190" :rules="[v => !!v || '請輸入店舖名稱']" />
          <q-select v-model="form.customerId" outlined label="ERP 客戶" aria-label="ERP 客戶" use-input input-debounce="250" emit-value map-options option-value="id"
            :options="customers" hint="輸入客戶編號或名稱搜尋" :rules="[required]" @filter="searchCustomers" @update:model-value="checkCustomer">
            <template #no-option><q-item>找不到啟用中的客戶</q-item></template>
          </q-select>
          <q-select v-model="form.warehouseId" outlined label="出貨倉" aria-label="出貨倉" emit-value map-options option-value="id" :options="options.warehouses" :rules="[required]" />
        </div>
        <q-banner v-if="warnings.length" class="bg-amber-1 q-mt-sm" role="status">{{ warnings.join("。") }}</q-banner>
        <h3 class="text-subtitle1 text-weight-medium">自動新增貨品</h3>
        <div class="fields">
          <q-select v-model="form.autoSkuCategoryId" outlined label="末級分類" aria-label="末級分類" emit-value map-options option-value="id" :options="options.categories" :rules="[required]" />
          <q-select v-model="form.autoSkuUomId" outlined label="基本單位" aria-label="基本單位" emit-value map-options option-value="id" :options="options.units" :rules="[required]" />
        </div>
        <h3 class="text-subtitle1 text-weight-medium">取單和運單</h3>
        <div class="fields">
          <q-input v-model.number="form.orderPullIntervalMinutes" outlined label="取單間隔（分鐘）" type="number" :rules="[interval]" />
          <q-input v-model.number="form.waybillPullIntervalMinutes" outlined label="取運單間隔（分鐘）" type="number" :rules="[interval]" />
          <q-select v-model="form.waybillPaperSize" outlined label="運單紙張" :options="paper" />
        </div>
        <h3 class="text-subtitle1 text-weight-medium">連線憑證</h3>
        <p>兩欄可同時留空。已儲存的憑證不會顯示，更換後需重新啟用。</p>
        <div class="fields">
          <q-input v-model="uuid" outlined label="UUID" aria-label="UUID" type="password" autocomplete="new-password" maxlength="36"
            :rules="[v => (!v && !privateKey) || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) || '請輸入有效的 UUID']" />
          <q-input v-model="privateKey" outlined label="RSA 私鑰" aria-label="RSA 私鑰" type="textarea" rows="3" maxlength="8192" autocomplete="off" spellcheck="false"
            :rules="[v => !!v || !uuid || '請輸入 RSA 私鑰']" />
        </div>
        <div class="row justify-end q-gutter-sm q-mt-md">
          <q-btn flat label="取消" :disable="busy" @click="closeForm" />
          <q-btn type="submit" unelevated color="primary" label="儲存" :loading="busy" />
        </div>
      </q-form>
      <template v-else-if="history">
        <h2 class="text-h6">{{ history === "audit" ? "最近 50 筆操作紀錄" : "介面日誌" }}</h2>
        <q-list bordered separator>
          <q-item v-for="(row,index) in records" :key="index">
            <q-item-section v-if="history === 'audit'">
              <q-item-label>{{ row.storeCode }} · {{ events[row.action.split('.')[1]] }} {{ row.action === "store.test" ? (row.detail.success ? "成功" : "失敗") : "" }}</q-item-label>
              <q-item-label caption>{{ row.username }} · {{ date(row.occurredAt) }}</q-item-label>
            </q-item-section>
            <template v-else>
              <q-item-section>{{ stores.find(s => s.id === row.storeId)?.storeCode }} · {{ row.apiName }} · {{ row.outcome }}
                <q-item-label caption>{{ date(row.calledAt) }} · HTTP {{ row.status ?? "—" }} · {{ row.durationMs ?? "—" }} ms</q-item-label>
              </q-item-section>
              <q-item-section side><q-btn flat label="查看" @click="showLog(row.id)" /></q-item-section>
            </template>
          </q-item>
          <q-item v-if="!records.length">尚無紀錄</q-item>
        </q-list>
        <q-btn v-if="history === 'logs' && records.length === 20" flat label="較早紀錄" @click="showHistory('logs', records.at(-1).id)" />
        <q-dialog :model-value="!!detail" @hide="detail = null">
          <q-card v-if="detail" class="q-pa-md">
            <h3 class="text-h6">介面請求及回應</h3>
            <pre>{{ detail.method }} {{ detail.path }}
{{ detail.headers }}
{{ detail.requestBody }}
{{ detail.responseBody }}</pre>
            <q-btn v-close-popup flat label="關閉" />
          </q-card>
        </q-dialog>
      </template>
      <q-markup-table v-else flat bordered>
        <thead><tr><th>店舖</th><th>狀態</th><th>取單／取運單</th><th>運單紙張</th><th>憑證</th><th v-if="settings">操作</th></tr></thead>
        <tbody>
          <tr v-for="store in stores" :key="store.id">
            <td><strong>{{ store.storeName }}</strong><div class="text-caption">{{ store.storeCode }}</div></td>
            <td><q-badge :color="store.enabled ? 'positive' : 'grey-7'">{{ store.enabled ? "已啟用" : "已停用" }}</q-badge></td>
            <td>{{ store.orderPullIntervalMinutes }} ／ {{ store.waybillPullIntervalMinutes }} 分鐘
              <div class="text-caption">最近取單成功 {{ store.lastSuccess ? date(store.lastSuccess) : '—' }}</div>
              <div v-if="store.failures" class="text-negative">連續 {{ store.failures }} 次未完全成功</div>
            </td>
            <td>{{ store.waybillPaperSize }}</td>
            <td>{{ store.credentialsUpdatedAt ? "已設定" : "未設定" }}<div v-if="store.credentialsUpdatedAt" class="text-caption">{{ date(store.credentialsUpdatedAt) }}</div></td>
            <td v-if="settings">
              <q-btn flat color="primary" label="編輯" :disable="busy" @click="edit(store)" />
              <q-btn flat label="測試連線" :disable="busy || !store.credentialsUpdatedAt" @click="command('test',store)" />
              <q-btn flat :label="store.enabled ? '停用' : '啟用'" :disable="busy || !store.credentialsUpdatedAt" @click="command(store.enabled ? 'disable' : 'enable',store)" />
            </td>
          </tr>
          <tr v-if="!busy && !stores.length"><td :colspan="settings ? 6 : 5" class="text-center q-pa-lg">尚未新增店舖</td></tr>
        </tbody>
      </q-markup-table>
    </div>
  </div>
</template>

<style scoped>
.shop-form { max-width: 960px; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 16px; }
th { text-align: left; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
