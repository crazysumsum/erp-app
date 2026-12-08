<script>
export const page = { name: "customer-settings", path: "/customer-settings", title: "客戶設定", requires: { permissions: ["customer.view", "customer.settings"] }, menu: { group: "customers", icon: "settings", order: 90 } };
</script>
<script setup>
import { onMounted, ref } from "vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import CustomerCatalogPanel from "@/components/customers/CustomerCatalogPanel.vue";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import customerSettingsService from "@/services/customerSettings.js";

const settings = ref(null); const loading = ref(true); const saving = ref(false); const error = ref("");
async function loadSettings() { settings.value = await customerSettingsService.get(); error.value = ""; }
async function load() { loading.value = true; try { await loadSettings(); } catch (e) { error.value = e.message || "載入客戶設定失敗"; } finally { loading.value = false; } }
const history = ref(null);
const historyPage = ref(1);
const historyLoading = ref(true);
const historyError = ref("");
let historyRequest = 0;

async function loadHistory(page = 1) {
  const request = ++historyRequest;
  historyPage.value = page;
  historyLoading.value = true;
  historyError.value = "";
  try {
    const result = await customerSettingsService.history(page);
    if (request === historyRequest) history.value = result;
  } catch (loadError) {
    if (request === historyRequest) historyError.value = loadError.message || "載入設定變更歷程失敗";
  } finally {
    if (request === historyRequest) historyLoading.value = false;
  }
}

function settingLabel(value) {
  if (value === true) return "開啟";
  if (value === false) return "關閉";
  return "未提供";
}

function historyTime(epoch) {
  return new Date(epoch).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" });
}

onMounted(() => {
  void load();
  void loadHistory();
});
async function toggle(next) {
  const target = Boolean(next);
  const confirmation = await promptPassword({ title: target ? "開啟啟用審批" : "關閉啟用審批", message: "這項設定只影響之後提交的啟用操作；現有待審批申請不會被追溯更改。", okLabel: "確認儲存", requireReason: true });
  if (!confirmation) return; saving.value = true;
  try {
    settings.value = await customerSettingsService.update({ requireActivationApproval: target, version: settings.value.version, ...confirmation });
    notifySuccess(target ? "已開啟客戶啟用審批" : "已關閉客戶啟用審批");
    void loadHistory();
  }
  catch (e) {
    if (e.code === "VERSION_CONFLICT") {
      try { await loadSettings(); notifyError("設定已被其他人修改，已載入目前值，請重新確認"); }
      catch (reloadError) { notifyError(reloadError.message || "設定已被修改，但重新載入失敗，請重新整理頁面"); }
    } else notifyError(e.message || "儲存設定失敗");
  }
  finally { saving.value = false; }
}
</script>
<template><div><PageHeader subtitle="管理客戶啟用審批與分類目錄。" /><main class="q-pa-md customer-settings"><q-spinner-dots v-if="loading" size="2em" aria-label="載入客戶設定" /><q-banner v-else-if="error || !settings" class="bg-negative text-white" role="alert">{{ error || '載入客戶設定失敗' }}<template #action><q-btn flat label="重新載入" @click="load" /></template></q-banner><q-card v-else flat bordered><q-card-section><h2 class="text-subtitle1 q-ma-none">啟用審批</h2></q-card-section><q-card-section class="q-pt-none"><q-toggle :model-value="settings.requireActivationApproval" :disable="saving" label="啟用客戶前需要另一名使用者審批" @update:model-value="toggle" /><p>目前為 <strong>{{ settings.requireActivationApproval ? '開啟' : '關閉' }}</strong>。</p><p class="text-caption text-grey-8">只影響之後提交的啟用操作；現有待審批申請維持原狀。</p></q-card-section></q-card>
    <q-card flat bordered>
      <q-card-section><h2 class="text-subtitle1 q-ma-none">設定變更歷程</h2></q-card-section>
      <q-card-section v-if="historyLoading" class="q-pt-none" role="status">載入設定變更歷程…</q-card-section>
      <q-card-section v-else-if="historyError" class="q-pt-none">
        <q-banner class="bg-negative text-white" role="alert">
          {{ historyError }}
          <template #action><q-btn flat label="重試" @click="loadHistory(historyPage)" /></template>
        </q-banner>
      </q-card-section>
      <q-card-section v-else-if="!history?.items.length" class="q-pt-none">尚無設定變更紀錄</q-card-section>
      <q-card-section v-else class="q-pt-none">
        <q-list bordered separator>
          <q-item v-for="entry in history.items" :key="entry.id" class="settings-history-row">
            <q-item-section>
              <q-item-label>{{ settingLabel(entry.before.requireActivationApproval) }} → {{ settingLabel(entry.after.requireActivationApproval) }}</q-item-label>
              <q-item-label>{{ entry.reason || "未提供" }}</q-item-label>
              <q-item-label caption>{{ entry.actorUsername || "未提供" }} · {{ historyTime(entry.occurredAt) }}</q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
        <q-pagination v-if="history.total > history.pageSize" class="q-mt-md"
          :model-value="historyPage" :max="Math.min(10000, Math.ceil(history.total / history.pageSize))" :max-pages="5"
          aria-label="設定變更歷程分頁" @update:model-value="loadHistory" />
      </q-card-section>
    </q-card>
    <CustomerCatalogPanel catalog="categories" title="客戶分類" /><CustomerCatalogPanel catalog="industries" title="行業" /><CustomerCatalogPanel catalog="territories" title="地區" /></main></div></template>

<style scoped>
.customer-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  max-width: 1000px;
  gap: 16px;
}
.settings-history-row { overflow-wrap: anywhere; }
</style>
