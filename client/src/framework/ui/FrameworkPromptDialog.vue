<script setup>
import { computed, ref } from "vue";
import { uid, useDialogPluginComponent } from "quasar";
import { useDialogFocus } from "./useDialogFocus.js";

const props = defineProps({
  title: { type: String, required: true },
  message: String,
  okLabel: { type: String, required: true },
  cancelLabel: { type: String, default: "取消" },
  persistent: Boolean,
  type: String,
  isValid: Function
});
defineEmits([...useDialogPluginComponent.emits]);
const { dialogRef, onDialogHide, onDialogOK, onDialogCancel } = useDialogPluginComponent();
const { beforeShow, beforeHide, wrapTab } = useDialogFocus();
// Each Dialog.create mounts a separate Vue app, whose useId sequence restarts.
const titleId = `prompt-title-${uid()}`;
const value = ref("");
const valid = computed(() => !props.isValid || props.isValid(value.value));

function submit() {
  if (valid.value) onDialogOK(props.type ? value.value : true);
}
function onEnter(event) {
  if (props.type === "password" && !event.isComposing) submit();
}
</script>

<template>
  <q-dialog ref="dialogRef" :persistent="persistent" :aria-labelledby="titleId"
    @before-show="beforeShow" @before-hide="beforeHide" @keydown.tab="wrapTab" @hide="onDialogHide">
    <q-card class="q-dialog-plugin">
      <q-card-section class="q-dialog__title">
        <h2 :id="titleId" class="text-h6 q-ma-none">{{ title }}</h2>
      </q-card-section>
      <q-card-section v-if="message" class="q-dialog__message">{{ message }}</q-card-section>
      <q-card-section v-if="type" class="scroll q-dialog-plugin__form">
        <q-input v-model="value" :type="type" :aria-label="type === 'password' ? '你的密碼' : '原因'"
          autofocus dense @keyup.enter="onEnter" />
      </q-card-section>
      <q-card-actions align="right">
        <q-btn flat color="primary" :label="cancelLabel" @click="onDialogCancel" />
        <q-btn unelevated :color="type === 'textarea' ? 'primary' : 'negative'"
          :data-autofocus="type ? undefined : true" :disable="!valid" :label="okLabel" @click="submit" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>
