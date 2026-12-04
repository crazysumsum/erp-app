<script>
export const page = { name: "customer-create", path: "/customers/new", title: "新增客戶", requires: { permissions: ["customer.mgmt"] } };
</script>

<script setup>
import { computed, reactive, ref, watch } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import CustomerBusinessFields from "@/components/customers/CustomerBusinessFields.vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import customerApprovalService from "@/services/customerApproval.js";
import customerService from "@/services/customer.js";
import { useSessionStore } from "@/stores/session.js";

const session = useSessionStore();
const form = reactive({ customerCode: "", legalName: "", tradingName: "", generalPhone: "", generalEmail: "", website: "", notes: "" });
const references = reactive({ defaultCurrencyCode: null, defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null });
const dirty = ref(false); const submitting = ref(false); const error = ref(""); const created = ref(null); const approverRequired = ref(false); const approverUserId = ref(null); const approvers = ref([]);
const tradingNameWarning = ref(null);
const resultByStatus = {
  draft: { status: "草稿", next: "補齊資料後啟用或提交審批。" },
  active: { status: "啟用", next: "客戶已可用於新交易，可在客戶詳情維護資料。" },
  pending_approval: { status: "待審批", next: "等待審批人處理，可在客戶詳情查看審批進度。" }
};
const result = computed(() => resultByStatus[created.value?.status] ?? resultByStatus.draft);
let formRevision = 0;
const valid = computed(() => form.customerCode.trim() && form.legalName.trim() && (!approverRequired.value || approverUserId.value));
watch([form, references], () => {
  dirty.value = true;
  tradingNameWarning.value = null;
  formRevision += 1;
}, { flush: "sync" });
onBeforeRouteLeave(() => !dirty.value || window.confirm("有未儲存的變更，確定要離開這一頁嗎？"));
function payload(activate) { return { customerCode: form.customerCode.trim(), legalName: form.legalName.trim(), tradingName: form.tradingName.trim(), ...references, generalPhone: form.generalPhone.trim(), generalEmail: form.generalEmail.trim(), website: form.website.trim(), notes: form.notes.trim(), activate, ...(approverRequired.value ? { approverUserId: approverUserId.value } : {}) }; }
async function submit(activate, warningConfirmed = false) {
  if (submitting.value || created.value || !valid.value) return;
  tradingNameWarning.value = null;
  const revision = formRevision;
  submitting.value = true; error.value = "";
  try {
    if (!warningConfirmed) {
      const duplicates = await customerService.checkDuplicates(payload(false));
      if (revision !== formRevision) return;

      if (duplicates.code?.length || duplicates.legalName?.length) {
        error.value = "找到可能重複的客戶，請先確認資料。";
        return;
      }
      if (duplicates.tradingName?.length) {
        tradingNameWarning.value = { activate, matches: duplicates.tradingName };
        return;
      }
    }
    created.value = (await customerService.create(payload(activate))).customer; dirty.value = false; notifySuccess(`客戶 ${created.value.code} 已儲存`);
  } catch (submitError) {
    if (activate && submitError.code === "APPROVER_REQUIRED") {
      approverRequired.value = true;
      error.value = "目前設定要求啟用前選擇審批人。";
      try { approvers.value = (await customerApprovalService.eligibleApprovers({ excludeUserId: session.user?.id })).items; } catch (lookupError) { error.value = lookupError.message || "載入審批人失敗"; }
    } else error.value = submitError.message || "建立客戶失敗";
    notifyError(error.value || submitError.message || "建立客戶失敗");
  } finally { submitting.value = false; }
}
</script>

<template>
  <div>
    <PageHeader :subtitle="created ? undefined : '可先建立 Draft；啟用規則由伺服器以目前設定決定。'" />
    <main class="q-pa-md" style="max-width: 900px">
      <q-banner v-if="created" class="bg-positive text-white q-mb-md" rounded role="status">
        <div>客戶 {{ created.code }} 已建立；狀態：{{ result.status }}</div>
        <div>{{ result.next }}</div>
        <template #action><q-btn flat color="white" label="查看客戶詳情" :to="`/customers/${created.id}`" /></template>
      </q-banner>
      <template v-else>
        <q-banner v-if="error" class="bg-negative text-white q-mb-md" role="alert">{{ error }}</q-banner>
        <div class="row q-col-gutter-md">
          <div class="col-12 col-md-6"><q-input v-model="form.customerCode" label="客戶代碼 *" outlined dense maxlength="64" /></div>
          <div class="col-12 col-md-6"><q-input v-model="form.legalName" label="法定名稱 *" outlined dense maxlength="190" /></div>
          <div class="col-12 col-md-6"><q-input v-model="form.tradingName" label="交易名稱（選填）" outlined dense maxlength="190" @update:model-value="dirty = true" /></div>
          <CustomerBusinessFields :form="references" optional-labels @change="(field, value) => references[field] = value" />
          <div class="col-12 col-md-6"><q-input v-model="form.generalPhone" label="一般電話（選填）" outlined dense maxlength="50" /></div>
          <div class="col-12 col-md-6"><q-input v-model="form.generalEmail" label="一般電郵（選填）" type="email" outlined dense maxlength="254" /></div>
          <div class="col-12"><q-input v-model="form.website" label="網站（選填）" type="url" outlined dense maxlength="500" /></div>
          <div class="col-12"><q-input v-model="form.notes" label="備註（選填）" type="textarea" outlined dense maxlength="2000" autogrow /></div>
          <div v-if="approverRequired" class="col-12 col-md-6"><q-select v-model="approverUserId" :options="approvers.map((user) => ({ label: `${user.displayName} (${user.username})`, value: user.id }))" emit-value map-options label="審批人 *" outlined dense /></div>
        </div>
        <q-banner v-if="tradingNameWarning" class="bg-amber-1 q-mt-md" rounded>
          <div role="status">以下客戶使用相同交易名稱。請核對法定名稱及代碼。</div>
          <ul class="q-my-sm">
            <li v-for="match in tradingNameWarning.matches" :key="match.id">{{ match.code }} — {{ match.legalName }}</li>
          </ul>
          <q-btn outline color="primary" type="button" label="確認不是重複，仍要建立" :disable="!valid || submitting" @click="tradingNameWarning && submit(tradingNameWarning.activate, true)" />
        </q-banner>
        <div class="row q-gutter-sm q-mt-lg">
          <q-btn color="secondary" label="儲存 Draft" aria-label="儲存 Draft" :loading="submitting" :disable="!form.customerCode.trim() || !form.legalName.trim()" @click="submit(false)" />
          <q-btn v-if="!approverRequired" color="primary" label="啟用或提交審批" aria-label="啟用或提交審批" :loading="submitting" :disable="!valid" @click="submit(true)" />
          <q-btn v-else color="primary" label="確認提交審批" aria-label="確認提交審批" :loading="submitting" :disable="!valid" @click="submit(true)" />
        </div>
      </template>
    </main>
  </div>
</template>
