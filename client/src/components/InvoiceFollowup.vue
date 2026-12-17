<script setup>
import { computed, ref, watch } from "vue";

const props = defineProps({
  followup: { type: Object, required: true },
  updatedAt: String,
  editable: Boolean,
  locked: Boolean
});
const emit = defineEmits(["save"]);
const draft = ref(null);
const tooLong = computed(() => draft.value !== null && [...draft.value].length > 2000);
const disabled = computed(() => props.locked || !props.editable || tooLong.value || draft.value === null || draft.value === props.followup.notes);
watch(() => [props.followup, props.editable], () => { draft.value = null; });
function save() {
  if (!disabled.value) emit("save", { version: props.followup.version, notes: draft.value });
}
</script>

<template>
  <q-card flat bordered class="q-mb-md">
    <q-card-section>
      <div class="row items-center justify-between">
        <h2 class="text-subtitle1 text-weight-medium q-ma-none">內部跟進備註</h2>
        <q-btn v-if="editable && draft === null" flat color="primary" label="編輯跟進備註" :disable="locked" @click="draft = followup.notes" />
      </div>
      <div v-if="followup.version" class="text-caption text-grey-8">最後更新 · {{ followup.updatedByLabel }} · {{ updatedAt }}</div>
      <p v-if="draft === null" class="q-mb-none q-mt-sm followup">{{ followup.notes || "暫無跟進備註" }}</p>
      <form v-else class="q-mt-sm" @submit.prevent="save">
        <q-input v-model="draft" type="textarea" outlined dense label="跟進內容" :disable="locked" :error="tooLong"
          error-message="跟進備註最多 2000 字" hint="只保留最新內容，清空後無法還原。不會列印或匯出。" />
        <q-btn type="submit" color="primary" class="q-mt-sm" label="儲存跟進備註" :disable="disabled" />
        <q-btn flat class="q-mt-sm" label="取消編輯" :disable="locked" @click="draft = null" />
      </form>
    </q-card-section>
  </q-card>
</template>

<style scoped>
.followup { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
