<script>
export const page = { name: "customer-detail", path: "/customers/:id", title: "客戶詳情", requires: { permissions: ["customer.view"] } };
</script>

<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import PageHeader from "@/framework/layout/PageHeader.vue";
import CustomerAddressPanel from "@/components/customers/CustomerAddressPanel.vue";
import CustomerAttachmentPanel from "@/components/customers/CustomerAttachmentPanel.vue";
import CustomerBankPanel from "@/components/customers/CustomerBankPanel.vue";
import CustomerBusinessFields from "@/components/customers/CustomerBusinessFields.vue";
import CustomerCompletenessBanner from "@/components/customers/CustomerCompletenessBanner.vue";
import CustomerContactPanel from "@/components/customers/CustomerContactPanel.vue";
import CustomerCreditPanel from "@/components/customers/CustomerCreditPanel.vue";
import CustomerHistoryPanel from "@/components/customers/CustomerHistoryPanel.vue";
import CustomerIdentifierPanel from "@/components/customers/CustomerIdentifierPanel.vue";
import CustomerStatusActions from "@/components/customers/CustomerStatusActions.vue";
import { can } from "@/framework/authorization/can.js";
import { promptReason } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import customerService from "@/services/customer.js";
import { useSessionStore } from "@/stores/session.js";

const STATUS = Object.freeze({ draft: "草稿", pending_approval: "待審批", active: "啟用", suspended: "已暫停", blocked: "已封鎖", archived: "已封存" });
const route = useRoute(); const router = useRouter(); const session = useSessionStore(); const canManage = computed(() => can(session, { permissions: ["customer.mgmt"] })); const canApprove = computed(() => can(session, { permissions: ["customer.approval"] }));
const canRevealBank = computed(() => can(session, { permissions: ["customer.bank.view"] }));
const canManageBank = computed(() => can(session, { permissions: ["customer.view", "customer.bank.view", "customer.bank.mgmt"] }));
const customer = ref(null); const loading = ref(true); const error = ref(null); const editing = ref(false); const submitting = ref(false); const editError = ref(""); const stale = ref(false);
const completeness = ref({ issues: [], warnings: [] });
const tab = ref("overview");
const editButton = ref(null);
const withdrawing = ref(false);
const codeChange = ref(null);
const canChangeCode = computed(() => can(session, { permissions: ["customer.view", "customer.mgmt"] }));
const codeChangeValid = computed(() => {
  const draft = codeChange.value;
  if (!draft || draft.conflict) return false;
  const code = draft.customerCode.trim();
  return Boolean(code && code !== draft.currentCode && draft.reason.trim().length >= 5 && draft.password);
});
const withdrawalRequest = computed(() => canManage.value && customer.value?.status === "pending_approval" ? customer.value.withdrawalRequest : undefined);
const form = reactive({ legalName: "", tradingName: "", defaultCurrencyCode: null, defaultPaymentTermId: null, accountManagerUserId: null, categoryId: null, industryId: null, territoryId: null, generalPhone: "", generalEmail: "", website: "", notes: "", reason: "" });
const dirty = computed(() => editing.value && Object.entries(form).some(([key, value]) => key !== "reason" && value !== customer.value?.[key]));
onBeforeRouteLeave(() => !dirty.value || window.confirm("有未儲存的變更，確定要離開這一頁嗎？"));
function loadForm(value) { Object.assign(form, { legalName: value.legalName, tradingName: value.tradingName, defaultCurrencyCode: value.defaultCurrencyCode, defaultPaymentTermId: value.defaultPaymentTermId, accountManagerUserId: value.accountManagerUserId, categoryId: value.categoryId, industryId: value.industryId, territoryId: value.territoryId, generalPhone: value.generalPhone, generalEmail: value.generalEmail, website: value.website, notes: value.notes, reason: "" }); }
async function load() { const id = Number(route.params.id); loading.value = true; error.value = null; try { const [nextCustomer, nextCompleteness] = await Promise.all([customerService.getById(id), customerService.completeness(id)]); if (id !== Number(route.params.id)) return; customer.value = nextCustomer; completeness.value = nextCompleteness; loadForm(nextCustomer); } catch (loadError) { if (id === Number(route.params.id)) error.value = loadError; } finally { if (id === Number(route.params.id)) loading.value = false; } }
function startEdit() { loadForm(customer.value); editError.value = ""; stale.value = false; editing.value = true; }
async function cancelEdit() {
  editing.value = false;
  await nextTick();
  editButton.value?.$el.focus();
}
async function reloadLatest() { try { customer.value = await customerService.getById(Number(route.params.id)); loadForm(customer.value); stale.value = false; editError.value = ""; } catch (reloadError) { editError.value = reloadError.message || "載入最新資料失敗"; notifyError(editError.value); } }
const overviewReferences = [
  ["defaultPaymentTermId", "defaultPaymentTermName", "付款條件"],
  ["accountManagerUserId", "accountManagerName", "客戶負責人"],
  ["categoryId", "categoryName", "客戶分類"],
  ["industryId", "industryName", "行業"],
  ["territoryId", "territoryName", "地區"]
];
async function save() {
  if (submitting.value || stale.value || form.reason.trim().length < 5) return;
  submitting.value = true;
  editError.value = "";
  const previous = customer.value;
  try {
    const updated = (await customerService.update(previous.id, { ...form, reason: form.reason.trim(), version: previous.version })).customer;
    const unchangedNames = Object.fromEntries(overviewReferences
      .filter(([id, name]) => updated[id] === previous[id] && updated[name] === undefined)
      .map(([, name]) => [name, previous[name]]));
    customer.value = { ...updated, ...unchangedNames };
    loadForm(customer.value);
    editing.value = false;
    notifySuccess(`客戶 ${customer.value.code} 的一般資料已更新`);
    if (overviewReferences.some(([id, name]) => updated[id] !== previous[id] && updated[name] === undefined)) {
      await load();
    }
  } catch (saveError) {
    if (saveError.code === "VERSION_CONFLICT") {
      stale.value = true;
      editError.value = "此客戶已被其他人修改；你的輸入仍保留，請載入最新資料後再提交。";
    } else editError.value = saveError.message || "更新失敗";
    notifyError(editError.value);
  } finally {
    submitting.value = false;
  }
}
async function withdrawApproval() {
  const request = withdrawalRequest.value;
  if (!request || withdrawing.value) return;
  const id = customer.value.id;
  withdrawing.value = true;
  try {
    const reason = await promptReason({ title: "撤回啟用審批", message: "撤回後客戶回到草稿。請輸入 5–190 字元的撤回原因。", okLabel: "確認撤回" });
    if (!reason || id !== Number(route.params.id)) return;
    await customerService.withdrawApproval(id, { approvalRequestId: request.id, version: request.version, reason });
    notifySuccess("已撤回啟用審批");
    if (id === Number(route.params.id)) await load();
  } catch (error) {
    notifyError(error.message || "無法撤回啟用審批");
    if (id === Number(route.params.id) && ["VERSION_CONFLICT", "APPROVAL_REQUEST_NOT_OPEN"].includes(error.code)) await load();
  } finally {
    withdrawing.value = false;
  }
}
function openCodeChange() {
  if (!canChangeCode.value || editing.value || !customer.value) return;
  const { id, code, version } = customer.value;
  codeChange.value = { id, currentCode: code, version, customerCode: "", reason: "", password: "", error: "", conflict: false, submitting: false };
}
async function submitCodeChange() {
  const draft = codeChange.value;
  if (!canChangeCode.value || !codeChangeValid.value || draft.submitting) return;
  const { id, version, password } = draft;
  const payload = { customerCode: draft.customerCode.trim(), reason: draft.reason.trim(), version, password };
  draft.password = "";
  draft.error = "";
  draft.submitting = true;
  try {
    const updated = await customerService.changeCode(id, payload);
    if (codeChange.value !== draft) return;
    codeChange.value = null;
    notifySuccess(`客戶代碼已更正為 ${updated.code}`);
    await load();
  } catch (changeError) {
    if (codeChange.value !== draft) return;
    draft.conflict = changeError.code === "VERSION_CONFLICT";
    draft.error = draft.conflict ? "客戶資料已更新，請載入最新資料後再確認更正。" : changeError.message || "更正客戶代碼失敗";
  } finally {
    draft.submitting = false;
  }
}
onMounted(load);
watch(canChangeCode, (allowed) => { if (!allowed) codeChange.value = null; });
watch(() => route.params.id, () => { editing.value = false; submitting.value = false; editError.value = ""; stale.value = false; tab.value = "overview"; codeChange.value = null; customer.value = null; void load(); });
</script>

<template>
  <div>
    <PageHeader :title="customer ? `${customer.code} — ${customer.legalName}` : '客戶詳情'" />
    <main class="q-pa-md" style="max-width: 1000px">
      <q-skeleton v-if="loading" type="rect" height="180px" aria-label="載入客戶詳情" />
      <q-banner v-else-if="error" class="bg-negative text-white" role="alert">{{ error.message || '載入客戶失敗' }}<template #action><q-btn v-if="error.code === 'CUSTOMER_NOT_FOUND'" flat label="返回客戶列表" to="/customers" /><q-btn v-else flat label="重試" @click="load" /></template></q-banner>
      <template v-else-if="customer">
        <div class="row items-center q-gutter-sm q-mb-md"><q-badge :color="customer.status === 'active' ? 'positive' : 'warning'" :label="STATUS[customer.status] ?? customer.status" /><span class="text-caption text-grey-7">版本 {{ customer.version }}</span><q-btn v-if="canManage && !editing && customer.status !== 'archived'" ref="editButton" color="primary" label="編輯一般資料" aria-label="編輯一般資料" @click="startEdit" /><CustomerStatusActions v-if="!editing" :customer="customer" :can-manage="canManage" :can-approve="canApprove" :user-id="session.user?.id" :username="session.user?.username" @refresh="load" @deleted="router.push('/customers')" />
          <q-btn v-if="canChangeCode && !editing" outline dense color="primary" label="特批更正客戶代碼" aria-label="特批更正客戶代碼" @click="openCodeChange" />
          <q-btn v-if="withdrawalRequest && !editing" outline dense color="primary" label="撤回啟用審批" aria-label="撤回啟用審批" :loading="withdrawing" @click="withdrawApproval" />
        </div>
        <q-banner v-if="editError" class="bg-negative text-white q-mb-md" role="alert">{{ editError }}<template v-if="stale" #action><q-btn flat label="載入最新資料" @click="reloadLatest" /></template></q-banner>
        <q-banner v-if="customer.status !== 'active'" dense class="bg-amber-1 q-mb-md" role="status">不可建立新交易</q-banner>
        <CustomerCompletenessBanner v-if="!editing" :completeness="completeness" />
        <q-tabs v-if="!editing" v-model="tab" align="left" dense active-color="primary"><q-tab name="overview" label="概覽" /><q-tab name="addresses" :label="`地址 (${customer.addresses.length})`" /><q-tab name="contacts" :label="`聯絡人 (${customer.contacts.length})`" /><q-tab name="identifiers" :label="`識別資料 (${customer.identifiers.length})`" /><q-tab name="credit" label="信用政策" /><q-tab name="banks" label="銀行帳戶" /><q-tab name="attachments" label="附件" /><q-tab name="history" label="變更歷程" /></q-tabs>
        <q-tab-panels v-if="!editing" v-model="tab" animated><q-tab-panel name="overview"><q-list bordered separator>
          <q-item><q-item-section><q-item-label caption>交易名稱</q-item-label><q-item-label>{{ customer.tradingName || '—' }}</q-item-label></q-item-section></q-item>
          <q-item><q-item-section><q-item-label caption>預設貨幣</q-item-label><q-item-label>{{ customer.defaultCurrencyCode || '未設定' }}</q-item-label></q-item-section></q-item>
          <q-item v-for="[, name, label] in overviewReferences" :key="name">
            <q-item-section><q-item-label caption>{{ label }}</q-item-label><q-item-label>{{ customer[name] || "未設定" }}</q-item-label></q-item-section>
          </q-item>
          <q-item><q-item-section><q-item-label caption>電話／電郵</q-item-label><q-item-label>{{ customer.generalPhone || '—' }}／{{ customer.generalEmail || '—' }}</q-item-label></q-item-section></q-item>
          <q-item><q-item-section><q-item-label caption>備註</q-item-label><q-item-label class="pre-line">{{ customer.notes || '—' }}</q-item-label></q-item-section></q-item>
        </q-list></q-tab-panel><q-tab-panel name="addresses"><CustomerAddressPanel :customer-id="customer.id" :addresses="customer.addresses" :can-manage="canManage && customer.status !== 'archived'" @refresh="load" /></q-tab-panel><q-tab-panel name="contacts"><CustomerContactPanel :customer-id="customer.id" :contacts="customer.contacts" :can-manage="canManage && customer.status !== 'archived'" @refresh="load" /></q-tab-panel><q-tab-panel name="identifiers"><CustomerIdentifierPanel :customer-id="customer.id" :identifiers="customer.identifiers" :can-manage="canManage && customer.status !== 'archived'" @refresh="load" /></q-tab-panel><q-tab-panel name="credit"><CustomerCreditPanel :customer-id="customer.id" :policy="customer.credit" :can-manage="canManage && customer.status !== 'archived'" @refresh="load" /></q-tab-panel><q-tab-panel name="banks"><CustomerBankPanel :customer-id="customer.id" :can-manage="canManageBank && customer.status !== 'archived'" :can-reveal="canRevealBank" /></q-tab-panel><q-tab-panel name="attachments"><CustomerAttachmentPanel :customer-id="customer.id" :customer-status="customer.status" :can-manage-general="canManage && customer.status !== 'archived'" :can-view-sensitive="canRevealBank" :can-manage-sensitive="canManageBank && customer.status !== 'archived'" /></q-tab-panel><q-tab-panel name="history"><CustomerHistoryPanel :key="customer.id" :customer-id="customer.id" /></q-tab-panel></q-tab-panels>
        <q-card v-else flat bordered>
          <q-card-section>
            <div class="row q-col-gutter-md">
              <div class="col-12 col-md-6"><q-input v-model="form.legalName" label="法定名稱 *" outlined dense maxlength="190" /></div>
              <div class="col-12 col-md-6"><q-input v-model="form.tradingName" label="交易名稱" outlined dense maxlength="190" /></div>
              <CustomerBusinessFields :form="form" :current="customer" @change="(field, value) => form[field] = value" />
              <div class="col-12 col-md-6"><q-input v-model="form.generalPhone" label="一般電話" outlined dense maxlength="50" /></div>
              <div class="col-12 col-md-6"><q-input v-model="form.generalEmail" label="一般電郵" outlined dense maxlength="254" /></div>
              <div class="col-12"><q-input v-model="form.website" label="網站" outlined dense maxlength="500" /></div>
              <div class="col-12"><q-input v-model="form.notes" label="備註" type="textarea" outlined dense maxlength="2000" autogrow /></div>
              <div class="col-12"><q-input v-model="form.reason" label="修改原因 *" type="textarea" outlined dense maxlength="500" hint="最少 5 個字元；會寫入稽核記錄。" /></div>
            </div>
          </q-card-section>
          <q-card-actions align="right">
            <q-btn flat label="取消" @click="cancelEdit" />
            <q-btn color="primary" label="儲存一般資料" aria-label="儲存一般資料" :loading="submitting" :disable="stale || form.reason.trim().length < 5" @click="save" />
          </q-card-actions>
        </q-card>
      </template>
    </main>
    <q-dialog :model-value="codeChange !== null" persistent aria-labelledby="customer-code-change-title">
      <q-card v-if="codeChange" style="width: min(560px, 94vw)">
        <q-form @submit.prevent="submitCodeChange">
          <q-card-section>
            <h2 id="customer-code-change-title" class="text-h6 q-ma-none">特批更正客戶代碼</h2>
            <div>目前代碼：{{ codeChange.currentCode }}</div>
            <div>請使用已核准裝置。更正原因會寫入稽核記錄。</div>
          </q-card-section>
          <q-card-section class="q-gutter-md q-pt-none">
            <q-banner v-if="codeChange.error" class="bg-negative text-white" role="alert">
              {{ codeChange.error }}
              <template v-if="codeChange.conflict" #action>
                <q-btn flat label="載入最新資料" @click="codeChange = null; load()" />
              </template>
            </q-banner>
            <q-input v-model="codeChange.customerCode" :disable="codeChange.submitting" outlined dense label="新客戶代碼 *" maxlength="64" autofocus />
            <q-input v-model="codeChange.reason" :disable="codeChange.submitting" outlined dense type="textarea" label="更正原因 *" maxlength="500" hint="最少 5 個字元" />
            <q-input v-model="codeChange.password" :disable="codeChange.submitting" outlined dense type="password" label="目前密碼 *" maxlength="1024" autocomplete="current-password" />
          </q-card-section>
          <q-card-actions align="right">
            <q-btn flat label="取消" :disable="codeChange.submitting" @click="codeChange = null" />
            <q-btn color="primary" label="確認更正代碼" type="submit" :disable="!codeChangeValid" :loading="codeChange.submitting" />
          </q-card-actions>
        </q-form>
      </q-card>
    </q-dialog>
  </div>
</template>

<style scoped>.pre-line { white-space: pre-line; }</style>
