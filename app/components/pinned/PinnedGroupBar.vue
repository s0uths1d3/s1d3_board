<script setup lang="ts">
/**
 * 常用剪贴分组栏 + 分组管理面板。
 *
 * - 横向分组胶囊：展示全部分组与各自条目数，点击即切换（当前组高亮）；
 * - 齿轮入口打开管理面板：新建 / 重命名 / 上移下移排序 / 删除；
 * - 删除二次确认，并提供数据迁移选择（移到其他分组 / 全部删除）；
 * - 单键全局快捷键（默认 Ctrl+G）循环切组，应用未聚焦时也生效；文案取自快捷键配置。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PinnedGroup } from '~/src/entities';
import {
  groups, activeGroupId, groupsLoading, groupManagerOpen, initPinnedGroups,
  reloadPinnedGroups, switchPinnedGroup, createPinnedGroup, renamePinnedGroup,
  movePinnedGroup, deletePinnedGroup,
} from '~/src/commands/local/pinnedGroups';
import { shortcuts } from '~/src/commands/shortcuts/InitShortcuts';
import { formatShortcutForDisplay } from '~/utils/shortcutFormat';
import { isEditingField } from '~/utils/focusNavigation';
import { setVTipSuspended } from '~/utils/vTip';
import { useI18n } from '~/composables/useI18n';
import { notifyIsland } from '~/composables/useCopyIsland';

const { t } = useI18n();

const managerOpen = ref(false);

/** 切组快捷键配置（用户可在设置里自定义任意组合键） */
const cycleShortcut = computed(() => shortcuts.value.find((s) => s.id === 'cycle_pinned_group'));

/** 单键切组快捷键的展示文案（未绑定则隐藏提示） */
const cycleKeyLabel = computed(() => {
  const item = cycleShortcut.value;
  return item?.key ? formatShortcutForDisplay(item.key) : '';
});

// ===== 新建 =====
const newName = ref('');
const newNameValid = computed(() => {
  const v = newName.value.trim();
  return v.length > 0 && !groups.value.some((g) => g.name === v);
});

async function handleCreate() {
  if (!newNameValid.value) return;
  const created = await createPinnedGroup(newName.value);
  if (created) newName.value = '';
}

// ===== 重命名 =====
const renamingId = ref<number | null>(null);
const renameDraft = ref('');

function startRename(g: PinnedGroup) {
  renamingId.value = g.id;
  renameDraft.value = g.name;
  nextTick(() => document.querySelector<HTMLInputElement>('[data-pinned-group-rename-input]')?.focus());
}

function cancelRename() {
  renamingId.value = null;
  renameDraft.value = '';
}

const renameValid = computed(() => {
  const v = renameDraft.value.trim();
  if (!v) return false;
  return !groups.value.some((g) => g.id !== renamingId.value && g.name === v);
});

async function commitRename() {
  const id = renamingId.value;
  if (id === null || !renameValid.value) return;
  if (await renamePinnedGroup(id, renameDraft.value)) cancelRename();
}

// ===== 排序 =====
async function handleMove(g: PinnedGroup, direction: -1 | 1) {
  await movePinnedGroup(g.id, direction);
}

// ===== 删除（二次确认 + 迁移选择）=====
const deleteTarget = ref<PinnedGroup | null>(null);
const deleteMode = ref<'move' | 'delete'>('move');
const moveTargetId = ref<number>(0);

const moveOptions = computed(() =>
  groups.value.filter((g) => g.id !== deleteTarget.value?.id),
);

function askDelete(g: PinnedGroup) {
  if (groups.value.length <= 1) {
    notifyIsland({ kind: 'info', text: t('clip.pinned_group_keep_one') });
    return;
  }
  deleteTarget.value = g;
  deleteMode.value = 'move';
  moveTargetId.value = moveOptions.value[0]?.id ?? 0;
}

function cancelDelete() {
  deleteTarget.value = null;
}

const canConfirmDelete = computed(() =>
  !!deleteTarget.value && (deleteMode.value === 'delete' || moveTargetId.value > 0),
);

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target || !canConfirmDelete.value) return;
  const ok = await deletePinnedGroup(target.id, deleteMode.value, moveTargetId.value);
  if (ok) deleteTarget.value = null;
}

// ===== 打开/关闭面板 =====
function openManager() {
  managerOpen.value = true;
  void reloadPinnedGroups();
}
function closeManager() {
  managerOpen.value = false;
  cancelRename();
  cancelDelete();
}

watch(managerOpen, (open) => {
  // 管理面板打开期间停用单键切组（避免输入分组名时误切）
  groupManagerOpen.value = open;
  setVTipSuspended(open);
  if (open) void initPinnedGroups();
});

/** 未按组合键、只按了组合快捷键的主键时，弹岛提示正确用法（节流防刷屏） */
let lastSingleKeyHintAt = 0;
function maybeShowSingleKeyHint(e: KeyboardEvent): void {
  if (managerOpen.value || e.repeat) return;
  // 必须没有任何修饰键（用户没有使用组合式功能键）
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const item = cycleShortcut.value;
  if (!item?.key || item.enabled === false) return;
  const parts = item.key.split('+').map((s) => s.trim().toLowerCase());
  // 单键配置本身就是直接触发，不提示；仅组合式快捷键在主键裸按时给出提示
  if (parts.length < 2) return;
  const main = parts[parts.length - 1]!;
  const isMain = /^[0-9]$/.test(main)
    ? (e.code ?? '').toLowerCase() === `digit${main}`
    : e.key.toLowerCase() === main;
  if (!isMain || isEditingField(e.target)) return;
  const now = Date.now();
  if (now - lastSingleKeyHintAt < 1500) return;
  lastSingleKeyHintAt = now;
  notifyIsland({ kind: 'info', text: t('clip.pinned_group_single_key_hint', { key: cycleKeyLabel.value }) });
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && managerOpen.value) {
    e.preventDefault();
    e.stopPropagation();
    closeManager();
    return;
  }
  maybeShowSingleKeyHint(e);
}

onMounted(() => {
  void initPinnedGroups();
  window.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  groupManagerOpen.value = false;
  setVTipSuspended(false);
});
</script>

<template>
  <div class="mb-3 flex items-center gap-2">
    <!-- 分组胶囊：当前组实底高亮，点击即切换（切组后列表重置重查） -->
    <div class="scrollbar-none flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
      <button
          v-for="g in groups"
          :key="g.id"
          type="button"
          class="flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors focus:outline-hidden"
          :class="g.id === activeGroupId
            ? 'border-gold bg-gold text-on-gold shadow-sm'
            : 'border-transparent bg-secondary text-ink-soft hover:border-line hover:text-ink'"
          :title="g.name"
          @click="switchPinnedGroup(g.id)"
      >
        <span class="max-w-[9rem] truncate">{{ g.name }}</span>
        <span class="shrink-0 text-[10px] leading-4 opacity-60">{{ g.count ?? 0 }}</span>
      </button>
      <span v-if="groupsLoading && groups.length === 0" class="px-2 text-xs text-ink-faint">
        {{ t('common.loading') }}
      </span>
    </div>

    <button
        type="button"
        class="icon-ghost shrink-0 rounded-full focus:outline-hidden"
        :class="managerOpen ? 'text-gold' : 'text-ink-soft hover:bg-secondary hover:text-ink'"
        v-tip="t('clip.pinned_group_manage')"
        @click="openManager"
    >
      <svg class="ico ico-rot h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
    </button>

    <!-- 分组管理面板 -->
    <Teleport to="body">
      <div
          v-if="managerOpen"
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4"
          @click.self="closeManager"
      >
        <div class="glass-card flex max-h-[80vh] w-[540px] max-w-[92vw] flex-col rounded-2xl p-5 shadow-float">
          <div class="mb-3 flex items-center justify-between">
            <div class="text-sm font-semibold text-ink">{{ t('clip.pinned_group_manage') }}</div>
            <button type="button" class="icon-ghost text-ink-soft hover:bg-secondary hover:text-ink" @click="closeManager">
              <svg class="ico ico-x h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>

          <!-- 新建分组 -->
          <div class="mb-3 flex items-center gap-2">
            <input
                v-model="newName"
                type="text"
                maxlength="30"
                class="min-w-0 flex-1 rounded-xl bg-secondary px-3 py-1.5 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                :placeholder="t('clip.pinned_group_name_placeholder')"
                @keydown.enter.prevent="handleCreate"
            />
            <button
                type="button"
                class="btn-gold shrink-0 px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                :disabled="!newNameValid"
                @click="handleCreate"
            >
              {{ t('clip.pinned_group_add') }}
            </button>
          </div>

          <!-- 分组列表 -->
          <div class="-mx-1 overflow-y-auto">
            <div
                v-for="(g, index) in groups"
                :key="g.id"
                class="mx-1 flex items-center gap-2 rounded-xl px-2 py-2 transition-colors hover:bg-secondary/50"
            >
              <div class="flex shrink-0 items-center gap-0.5">
                <button
                    type="button"
                    class="icon-ghost text-ink-faint hover:bg-secondary hover:text-ink disabled:opacity-30"
                    :disabled="index === 0"
                    :title="t('clip.pinned_group_move_up')"
                    @click="handleMove(g, -1)"
                >
                  <svg class="ico ico-sort h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m18 15-6-6-6 6" />
                  </svg>
                </button>
                <button
                    type="button"
                    class="icon-ghost text-ink-faint hover:bg-secondary hover:text-ink disabled:opacity-30"
                    :disabled="index === groups.length - 1"
                    :title="t('clip.pinned_group_move_down')"
                    @click="handleMove(g, 1)"
                >
                  <svg class="ico ico-chev h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              </div>

              <!-- 名称 / 重命名输入 -->
              <template v-if="renamingId === g.id">
                <input
                    data-pinned-group-rename-input
                    v-model="renameDraft"
                    type="text"
                    maxlength="30"
                    class="min-w-0 flex-1 rounded-lg bg-secondary px-2 py-1 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                    @keydown.enter.prevent="commitRename"
                    @keydown.esc.prevent="cancelRename"
                />
                <button
                    type="button"
                    class="btn-gold shrink-0 px-2 py-1 text-xs disabled:opacity-50"
                    :disabled="!renameValid"
                    @click="commitRename"
                >
                  {{ t('common.confirm') }}
                </button>
                <button type="button" class="btn-soft shrink-0 px-2 py-1 text-xs" @click="cancelRename">
                  {{ t('common.cancel') }}
                </button>
              </template>
              <template v-else>
                <button
                    type="button"
                    class="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    @click="switchPinnedGroup(g.id)"
                >
                  <span class="min-w-0 truncate text-sm" :class="g.id === activeGroupId ? 'text-gold' : 'text-ink'">{{ g.name }}</span>
                  <span
                      v-if="g.is_default === 1"
                      class="shrink-0 rounded-full bg-gold/15 px-1.5 text-[10px] leading-4 text-gold"
                  >{{ t('clip.pinned_group_default') }}</span>
                  <span class="shrink-0 text-[10px] text-ink-faint">{{ g.count ?? 0 }}</span>
                </button>
                <button
                    type="button"
                    class="icon-ghost shrink-0 text-ink-soft hover:bg-secondary hover:text-gold"
                    :title="t('clip.pinned_group_rename')"
                    @click="startRename(g)"
                >
                  <svg class="ico ico-tag h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                </button>
                <button
                    type="button"
                    class="icon-ghost shrink-0 text-ink-soft hover:bg-secondary hover:text-danger disabled:opacity-30"
                    :disabled="groups.length <= 1"
                    :title="t('clip.pinned_group_delete')"
                    @click="askDelete(g)"
                >
                  <svg class="ico ico-trash h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 6h18" />
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                  </svg>
                </button>
              </template>
            </div>
          </div>

          <!-- 删除确认 + 数据迁移 -->
          <div v-if="deleteTarget" class="mt-3 rounded-xl border border-danger/40 bg-danger/5 p-3">
            <div class="mb-2 text-sm font-semibold text-ink">
              {{ t('clip.pinned_group_delete_title', { name: deleteTarget.name }) }}
            </div>
            <label class="mb-1.5 flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
              <input v-model="deleteMode" type="radio" value="move" class="accent-gold" />
              <span>{{ t('clip.pinned_group_delete_move') }}</span>
            </label>
            <select
                v-if="deleteMode === 'move'"
                v-model.number="moveTargetId"
                class="mb-2 w-full rounded-lg bg-secondary px-2 py-1.5 text-xs text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
            >
              <option v-for="o in moveOptions" :key="o.id" :value="o.id">{{ o.name }}</option>
            </select>
            <label class="mb-2 flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
              <input v-model="deleteMode" type="radio" value="delete" class="accent-gold" />
              <span>{{ t('clip.pinned_group_delete_all') }}</span>
            </label>
            <div class="flex justify-end gap-2">
              <button type="button" class="btn-soft px-3 py-1 text-xs" @click="cancelDelete">{{ t('common.cancel') }}</button>
              <button
                  type="button"
                  class="btn-soft px-3 py-1 text-xs text-danger disabled:opacity-50"
                  :disabled="!canConfirmDelete"
                  @click="confirmDelete"
              >
                {{ t('clip.pinned_group_delete_confirm') }}
              </button>
            </div>
          </div>

          <div class="mt-3 flex items-center justify-between text-[11px] text-ink-faint">
            <span v-if="cycleKeyLabel">{{ t('clip.pinned_group_shortcut_hint', { key: cycleKeyLabel }) }}</span>
            <span v-else></span>
            <span>{{ t('clip.pinned_group_count', { n: groups.length }) }}</span>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
