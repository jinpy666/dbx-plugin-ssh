<script setup lang="ts">
// Docker 浮窗的容器创建/重命名弹窗壳：父层持有状态与 RPC，本组件只把
// 两个弹窗的 open/busy/error 转发给各自的表单组件，守住 DockerWindow
// 的单文件行数预算。
import DockerCreateContainerDialog from "./DockerCreateContainerDialog.vue";
import DockerRenameDialog from "./DockerRenameDialog.vue";
import DockerCommitDialog from "./DockerCommitDialog.vue";
import DockerCloneDialog from "./DockerCloneDialog.vue";
import type { DockerCommitRequest } from "../composables/useDockerContainers";
import type { DockerCreateContainerRequest } from "../lib/dockerCreate";
import type { DockerContainerRow } from "./DockerContainerList.vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  createOpen: boolean;
  creating: boolean;
  createError: string;
  params: () => Record<string, unknown>;
  renameTarget: DockerContainerRow | null;
  renamingId: string;
  renameError: string;
  commitTarget: DockerContainerRow | null;
  commitBusy: boolean;
  commitError: string;
  cloneTarget: DockerContainerRow | null;
  cloneBusy: boolean;
  cloneError: string;
}>();

const emit = defineEmits<{
  closeCreate: [];
  submitCreate: [request: DockerCreateContainerRequest];
  closeRename: [];
  submitRename: [name: string];
  closeCommit: [];
  submitCommit: [payload: DockerCommitRequest];
  closeClone: [];
  submitClone: [name: string];
}>();
</script>

<template>
  <DockerCreateContainerDialog
    :t="props.t"
    :open="props.createOpen"
    :busy="props.creating"
    :error="props.createError"
    :params="props.params"
    @close="emit('closeCreate')"
    @submit="emit('submitCreate', $event)"
  />
  <DockerRenameDialog
    :t="props.t"
    :open="!!props.renameTarget"
    :current-name="props.renameTarget?.name || ''"
    :busy="!!props.renamingId"
    :error="props.renameError"
    @close="emit('closeRename')"
    @submit="emit('submitRename', $event)"
  />
  <DockerCommitDialog
    :t="props.t"
    :open="!!props.commitTarget"
    :container-name="props.commitTarget?.name || ''"
    :busy="props.commitBusy"
    :error="props.commitError"
    @close="emit('closeCommit')"
    @submit="emit('submitCommit', $event)"
  />
  <DockerCloneDialog
    :t="props.t"
    :open="!!props.cloneTarget"
    :source-name="props.cloneTarget?.name || ''"
    :busy="props.cloneBusy"
    :error="props.cloneError"
    @close="emit('closeClone')"
    @submit="emit('submitClone', $event)"
  />
</template>
