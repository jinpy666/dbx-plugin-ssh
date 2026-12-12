<script setup lang="ts">
import type { CheckboxRootEmits, CheckboxRootProps } from "reka-ui";
import type { HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { CheckboxIndicator, CheckboxRoot, useForwardPropsEmits } from "reka-ui";
import { Check, Minus } from "@lucide/vue";
import { cn } from "../../../lib/utils";

const props = withDefaults(
  defineProps<
    CheckboxRootProps & {
      class?: HTMLAttributes["class"];
    }
  >(),
  {},
);

const emits = defineEmits<CheckboxRootEmits>();

const delegatedProps = reactiveOmit(props, "class");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
</script>

<template>
  <CheckboxRoot
    data-slot="checkbox"
    v-bind="forwarded"
    :class="
      cn(
        'dbx-checkbox peer shrink-0 outline-none disabled:cursor-not-allowed',
        props.class,
      )
    "
  >
    <CheckboxIndicator data-slot="checkbox-indicator" class="dbx-checkbox-indicator">
      <Check class="dbx-checkbox-check" aria-hidden="true" />
      <Minus class="dbx-checkbox-minus" aria-hidden="true" />
    </CheckboxIndicator>
  </CheckboxRoot>
</template>

<style>
/* 对齐 .dbx-switch 的写法：工程无 Tailwind preflight，button 会带 UA padding
   与默认边框，受控样式全部显式归零后重画。选中/半选态由 reka 的 data-state
   驱动（checked=对勾、indeterminate=减号，供表头三态使用）。 */
.dbx-checkbox {
  box-sizing: border-box;
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  width: 16px !important;
  height: 16px !important;
  padding: 0 !important;
  border: 1px solid color-mix(in srgb, var(--foreground) 38%, transparent) !important;
  border-radius: 4px;
  background-color: transparent !important;
  vertical-align: middle;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.dbx-checkbox:hover {
  border-color: var(--primary) !important;
}

.dbx-checkbox:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 1px;
}

.dbx-checkbox[data-state="checked"],
.dbx-checkbox[data-state="indeterminate"] {
  border-color: var(--primary) !important;
  background-color: var(--primary) !important;
}

.dbx-checkbox[data-disabled] {
  opacity: 0.45;
}

.dbx-checkbox-indicator {
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  color: var(--primary-foreground);
}

.dbx-checkbox-indicator svg {
  width: 12px;
  height: 12px;
}

.dbx-checkbox .dbx-checkbox-minus {
  display: none;
}

.dbx-checkbox[data-state="indeterminate"] .dbx-checkbox-check {
  display: none;
}

.dbx-checkbox[data-state="indeterminate"] .dbx-checkbox-minus {
  display: block;
}
</style>
