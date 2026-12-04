<script setup>
import { onMounted, ref } from "vue";
import customerCatalog from "@/services/customerCatalog.js";
import customerService from "@/services/customer.js";

const props = defineProps({
  form: { type: Object, required: true },
  current: { type: Object, default: null },
  optionalLabels: Boolean
});
const emit = defineEmits(["change"]);
const fields = [
  ["defaultCurrencyCode", "預設貨幣", "defaultCurrencyCode"],
  ["defaultPaymentTermId", "付款條件", "defaultPaymentTermName"],
  ["accountManagerUserId", "客戶負責人", "accountManagerName"],
  ["categoryId", "客戶分類", "categoryName"],
  ["industryId", "行業", "industryName"],
  ["territoryId", "地區", "territoryName"]
];
const choices = ref({});
const loading = ref(false);
const loadFailed = ref(false);

function options(field, name) {
  const available = choices.value[field] ?? [];
  const currentValue = props.current?.[field];
  if (currentValue == null || available.some(({ value }) => value === currentValue)) return available;
  // Keep the saved reference visible even if it is excluded from the active option list.
  return [{ label: `${props.current[name] || currentValue}（現有值）`, value: currentValue, disable: true }, ...available];
}

async function loadOptions() {
  loading.value = true;
  loadFailed.value = false;
  const results = await Promise.allSettled([
    customerService.currencyOptions(),
    customerService.editOptions(),
    customerCatalog.list("categories"),
    customerCatalog.list("industries"),
    customerCatalog.list("territories")
  ]);
  const [currencies, edit, ...catalogs] = results;
  if (currencies.status === "fulfilled") {
    choices.value.defaultCurrencyCode = currencies.value.items.map(({ code, name }) => ({ label: `${code} — ${name}`, value: code }));
  }
  if (edit.status === "fulfilled") {
    choices.value.defaultPaymentTermId = edit.value.paymentTerms.map(({ id, code, name }) => ({ label: `${code} — ${name}`, value: id }));
    choices.value.accountManagerUserId = edit.value.accountManagers.map(({ id, name }) => ({ label: name || `#${id}`, value: id }));
  }
  for (const [index, field] of ["categoryId", "industryId", "territoryId"].entries()) {
    if (catalogs[index].status === "fulfilled") {
      choices.value[field] = catalogs[index].value.items.filter(({ status }) => status === "active")
        .map(({ id, name }) => ({ label: name, value: id }));
    }
  }
  loadFailed.value = results.some(({ status }) => status === "rejected");
  loading.value = false;
}
onMounted(loadOptions);
</script>

<template>
  <div v-for="[field, label, name] in fields" :key="field" class="col-12 col-md-6">
    <q-select
      :model-value="form[field]"
      :options="options(field, name)"
      :label="optionalLabels ? `${label}（選填）` : label"
      :loading="loading"
      emit-value map-options clearable outlined dense
      @update:model-value="emit('change', field, $event)"
    />
  </div>
  <div v-if="loadFailed" class="col-12">
    <q-banner dense class="bg-amber-1" role="alert">
      部分業務欄位選項載入失敗。
      <template #action><q-btn flat label="重試載入選項" @click="loadOptions" /></template>
    </q-banner>
  </div>
</template>
