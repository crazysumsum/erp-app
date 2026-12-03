<script setup>
import { computed, shallowRef } from "vue";
import ReferencePicker from "@/framework/ui/ReferencePicker.vue";
import { searchWarehouseReferences } from "@/services/referenceLookups.js";

const warehouseId = defineModel({ default: null });
const selected = shallowRef(null);

const selection = computed({
  get() {
    const id = warehouseId.value;
    if ((typeof id !== "string" && typeof id !== "number") || id === "") return null;
    if (selected.value && String(selected.value.id) === String(id)) return selected.value;
    return { id, code: `ID ${id}` };
  },
  set(warehouse) {
    selected.value = warehouse;
    warehouseId.value = warehouse ? String(warehouse.id) : null;
  }
});

function acceptId(value, done) {
  if (/^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value))) {
    done({ id: value, code: `ID ${value}` }, "add-unique");
  }
}
</script>

<template>
  <ReferencePicker v-model="selection" label="倉庫" aria-label="倉庫代碼、名稱或 ID"
    :search="searchWarehouseReferences" hint="可輸入 ID 後按 Enter 精確篩選"
    maxlength="190" @new-value="acceptId" />
</template>
