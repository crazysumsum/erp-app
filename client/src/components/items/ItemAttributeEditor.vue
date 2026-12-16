<script setup>
import { QInput, QSelect } from "quasar";
import { computed, reactive, ref, watch } from "vue";
import { businessDate, dayStartMs } from "@/framework/time/businessDay.js";
import catalog from "@/services/itemCatalog.js";
import AttributeValueList from "./AttributeValueList.vue";

const props = defineProps({
  categoryId: Number,
  values: { type: Array, required: true },
  active: Boolean
});

const fields = ref([]);
const loading = ref(false);
const loadError = ref("");
const edits = reactive({});
const saved = computed(() => new Map(props.values.map(row => [row.attributeId, row])));
const retained = computed(() => props.values.filter(row => !fields.value.some(field => field.id === row.attributeId)));

watch(() => props.categoryId, async (categoryId, _, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  fields.value = [];
  loadError.value = "";
  loading.value = Boolean(categoryId);
  if (!categoryId) return;
  try {
    const { assignments } = await catalog.getCategoryAttributes(categoryId);
    const wanted = new Set(assignments.map(row => row.attributeId));
    const definitions = new Map();
    for (let page = 1; wanted.size; page++) {
      if (cancelled) return;
      const { rows, rowsNumber } = await catalog.attributeList({ page, rowsPerPage: 100, status: "active" });
      for (const row of rows) {
        if (wanted.delete(row.id) && !row.isVariant && row.status === "active") definitions.set(row.id, row);
      }
      if (!rows.length || page * 100 >= rowsNumber) break;
    }
    if (!cancelled) {
      fields.value = assignments.filter(row => definitions.has(row.attributeId)).map(row => ({
        ...definitions.get(row.attributeId), required: row.requiredForActivation
      }));
    }
  } catch {
    if (!cancelled) loadError.value = "未能載入商品屬性，請取消後重新編輯。";
  } finally {
    if (!cancelled) loading.value = false;
  }
}, { immediate: true });

function initial(field) {
  const row = saved.value.get(field.id);
  if (!row) return null;
  if (field.dataType === "single_option") return row.option.id;
  return field.dataType === "date" ? businessDate(row.value) : row.value;
}

function edit(field, value) {
  if (value === initial(field) || (value === "" && !saved.value.has(field.id))) delete edits[field.id];
  else edits[field.id] = value;
}

function options(field) {
  if (field.dataType === "boolean") return [{ label: "是", value: true }, { label: "否", value: false }];
  const original = saved.value.get(field.id)?.option;
  const choices = field.options.filter(row => row.status === "active").map(row => ({ label: row.label, value: row.id }));
  if (original && !choices.some(row => row.value === original.id)) {
    choices.push({ label: `${original.label}（已停用）`, value: original.id, disable: true });
  }
  return choices;
}

function changes() {
  if (loading.value || loadError.value) throw new Error(loadError.value || "請等候商品屬性載入完成");
  return Object.entries(edits).map(([key, input]) => {
    const attributeId = Number(key);
    const field = fields.value.find(row => row.id === attributeId);
    if (!field) throw new Error("尚有其他分類的屬性修改，請切回原分類核對或取消編輯。");
    if (input === null && field.required && props.active) throw new Error(`${field.name}為必填屬性，不可清除`);
    if (typeof input === "string" && !input.trim()) throw new Error(`請填寫${field.name}，如要刪除原值請按「清除」`);
    if (field.dataType === "decimal" && input !== null && !/^-?\d{1,14}(?:\.\d{1,6})?$/u.test(input)) {
      throw new Error(`${field.name}最多 14 位整數及 6 位小數`);
    }
    const value = field.dataType === "date" && input !== null ? dayStartMs(input) : input;
    if (value === undefined || (field.dataType === "date" && value < 0)) throw new Error(`請核對${field.name}日期`);
    return { attributeId, value };
  });
}
defineExpose({ changes });
</script>

<template>
  <div v-if="loading" role="status">正在載入商品屬性…</div>
  <q-banner v-else-if="loadError" role="alert" class="bg-negative text-white">{{ loadError }}</q-banner>
  <template v-else>
    <section v-if="fields.length" class="q-mt-lg">
      <h2 class="text-h6 q-my-sm">商品屬性</h2>
      <div class="row q-col-gutter-md">
        <div v-for="field in fields" :key="field.id" class="col-12 col-md-6">
          <component
            :is="['boolean', 'single_option'].includes(field.dataType) ? QSelect : QInput"
            :model-value="field.id in edits ? edits[field.id] : initial(field)"
            :label="field.name + (field.required ? '（啟用必填）' : '')"
            v-bind="['boolean', 'single_option'].includes(field.dataType)
              ? { options: options(field), emitValue: true, mapOptions: true }
              : { type: field.dataType === 'date' ? 'date' : field.dataType === 'long_text' ? 'textarea' : 'text' }"
            outlined dense
            @update:model-value="edit(field, $event)"
          />
          <q-btn v-if="saved.has(field.id) && !(active && field.required) && edits[field.id] !== null"
            flat dense label="清除" :aria-label="'清除' + field.name" @click="edit(field, null)" />
          <q-btn v-if="field.id in edits" flat dense label="復原" :aria-label="'復原' + field.name" @click="delete edits[field.id]" />
        </div>
      </div>
    </section>
    <AttributeValueList title="保留的商品屬性（唯讀）" :values="retained" />
  </template>
</template>
