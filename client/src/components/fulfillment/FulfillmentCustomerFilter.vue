<script setup>
import { computed, shallowRef } from "vue";
import ReferencePicker from "@/framework/ui/ReferencePicker.vue";
import { searchCustomerReferences } from "@/services/referenceLookups.js";

const customerId = defineModel({ default: null });
const selected = shallowRef(null);

const selection = computed({
  get() {
    const id = customerId.value;
    if ((typeof id !== "string" && typeof id !== "number") || id === "") return null;
    if (selected.value && String(selected.value.id) === String(id)) return selected.value;
    // Existing URL filters carry only the ID, and a text search cannot resolve it.
    return { id, code: `ID ${id}` };
  },
  set(customer) {
    selected.value = customer;
    customerId.value = customer?.id ?? null;
  }
});
</script>

<template>
  <ReferencePicker v-model="selection" label="客戶" :search="searchCustomerReferences" />
</template>
