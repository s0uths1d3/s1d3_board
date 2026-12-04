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
  movePinnedGroup, deletePinnedGroup, draggingPinnedClip, movePinnedClipToGroup,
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
const newDesc = ref('');
const newNameValid = computed(() => {
  const v = newName.value.trim();
  return v.length > 0 && !groups.value.some((g) => g.name === v);
});

async function handleCreate() {
  if (!newNameValid.value) return;
  const created = await createPinnedGroup(newName.value, newDesc.value);
  if (created) {
    newName.value = '';
    newDesc.value = '';
  }
}

// ===== 重命名（可同时编辑可选描述）=====
const renamingId = ref<number | null>(null);
const renameDraft = ref('');
const renameDescDraft = ref('');

function startRename(g: PinnedGroup) {
  renamingId.value = g.id;
  renameDraft.value = g.name;
  renameDescDraft.value = g.description ?? '';
  nextTick(() => document.querySelector<HTMLInputElement>('[data-pinned-group-rename-input]')?.focus());
}

function cancelRename() {
  renamingId.value = null;
  renameDraft.value = '';
  renameDescDraft.value = '';
}

const renameValid = computed(() => {
  const v = renameDraft.value.trim();
  if (!v) return false;
  return !groups.value.some((g) => g.id !== renamingId.value && g.name === v);
});

async function commitRename() {
  const id = renamingId.value;
  if (id === null || !renameValid.value) return;
  if (await renamePinnedGroup(id, renameDraft.value, renameDescDraft.value)) cancelRename();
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

// ===== 分组行横向滚动箭头 =====
/** 分组胶囊一行放不下时两侧出现左右箭头（点击横向滚动露出其余分组）；
 *  完全放得下时箭头不渲染。溢出判定：scrollLeft 两侧余量 + ResizeObserver/滚动/
 *  分组数变化时重测（transform 缩放不影响布局，无需参与） */
const scroller = ref<HTMLElement | null>(null);
const canScrollLeft = ref(false);
const canScrollRight = ref(false);
let scrollResizeObserver: ResizeObserver | null = null;

function updateArrows(): void {
  const el = scroller.value;
  if (!el) return;
  canScrollLeft.value = el.scrollLeft > 1;
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
}

function scrollGroups(direction: -1 | 1): void {
  scroller.value?.scrollBy({ left: direction * 240, behavior: 'smooth' });
}

/** 分组胶囊提示（v-tip 组件气泡）：有描述时两行展示
 *  （名称 + 描述，\n 经 .s1d3-tip 的 pre-line 换行） */
function groupTip(g: PinnedGroup): string {
  return g.description ? `${g.name}\n${g.description}` : g.name;
}

/** 边缘渐隐 mask：直接对滚动容器做遮罩（胶囊自身在边缘淡出），不依赖背景色匹配
 *  ——页面背景是渐变+光晕，叠纯色/渐变纱都会露馅。两侧按需组合：只在对应方向
 *  有溢出时才淡出该侧 */
const scrollerMask = computed(() => {
  const FADE = '48px';
  if (canScrollLeft.value && canScrollRight.value) {
    return `linear-gradient(to right, transparent 0, #000 ${FADE}, #000 calc(100% - ${FADE}), transparent 100%)`;
  }
  if (canScrollLeft.value) return `linear-gradient(to right, transparent 0, #000 ${FADE})`;
  if (canScrollRight.value) return `linear-gradient(to right, #000 calc(100% - ${FADE}), transparent 100%)`;
  return '';
});

/** 当前组胶囊滚入可见区（快捷键循环切组时目标组可能在屏外） */
function scrollActiveIntoView(): void {
  void nextTick(() => {
    scroller.value
      ?.querySelector('[data-pinned-group-drop][data-active="1"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  });
}

watch(groups, () => void nextTick(updateArrows));
watch(activeGroupId, scrollActiveIntoView);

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

// ===== 跨组拖拽移动（长按拖动卡片 → 松手落在分组胶囊上）=====
/** 松手落点命中分组胶囊：把拖拽项移动到该分组。capture 阶段先于排序 composable 的
 *  bubble 收尾执行——此刻 draggingPinnedClip 仍在，拖拽项可定位；随后 composable
 *  的 onStateChange(null) 会清空拖拽态。按下起点在卡片上，原生 click 落在二者
 *  公共祖先而非胶囊，不会误触切组。 */
function onDocPointerUp(e: PointerEvent) {
  const item = draggingPinnedClip.value;
  if (!item) return;
  const pill = (e.target as Element | null)?.closest?.('[data-pinned-group-drop]');
  if (!pill) return;
  const gid = Number((pill as HTMLElement).dataset.pinnedGroupDrop);
  // 落到当前分组：与 movePinnedClipToGroup 的守卫一致，不移动
  if (!Number.isFinite(gid) || gid <= 0 || gid === activeGroupId.value) return;
  const card = document.querySelector<HTMLElement>(
    `#pinned-clip-root .pinned-card[data-reorder-key="${item.id}"]`,
  );
  // 卡片已跟随指针缩放飞抵胶囊：先隐藏原卡再落库刷新，避免松手后闪回原槽位
  if (card) card.style.opacity = '0';
  void movePinnedClipToGroup(item.id, gid).then((ok) => {
    if (ok) {
      pill.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(0.88)' }, { transform: 'scale(1)' }],
        { duration: 220, easing: 'ease-out' },
      );
    } else if (card) {
      card.style.opacity = ''; // 移动失败恢复显示
    }
  });
}

// ===== 拖拽悬停反馈 =====
/** 拖拽悬停中的目标分组：胶囊放大 + 金色高亮（醒目），移出/拖拽结束即还原 */
const dropTargetGroupId = ref<number | null>(null);

function onDocPointerMove(e: PointerEvent) {
  if (!draggingPinnedClip.value) return;
  // 拖拽卡 pointer-events 已关闭：命中目标即指针下元素，向上找胶囊标记
  const pill = (e.target as Element | null)?.closest?.('[data-pinned-group-drop]');
  dropTargetGroupId.value = pill ? (Number((pill as HTMLElement).dataset.pinnedGroupDrop) || null) : null;
}

/** 分组胶囊分态样式：常态 / 拖拽中当前组（缩小置灰，不可放置）/ 可放置目标
 *  （金色淡底微放大）/ 悬停目标（实底金放大，与选中态同一视觉语言）。
 *  全程不用描边/ring/透明度——框线在浅色底上会晕出毛边，缩放+底色即可清晰表达。
 *  每态整组类名一次性返回，避免同类工具类叠加时样式表顺序歧义 */
function pillClass(g: PinnedGroup): string[] {
  if (!draggingPinnedClip.value) {
    return g.id === activeGroupId.value
      ? ['border-gold', 'bg-gold', 'text-on-gold', 'shadow-sm']
      : ['border-transparent', 'bg-secondary', 'text-ink-soft', 'hover:border-line', 'hover:text-ink'];
  }
  if (g.id === activeGroupId.value) {
    // 当前组不可放置：置灰缩小，读作"禁用"而非半透明的金胶囊（避免毛边）
    return ['border-transparent', 'bg-secondary/60', 'text-ink-faint', 'scale-95'];
  }
  if (dropTargetGroupId.value === g.id) {
    return ['border-gold', 'bg-gold', 'text-on-gold', 'shadow-soft', 'scale-110', 'z-10'];
  }
  return ['border-transparent', 'bg-gold/10', 'text-gold/80', 'scale-105'];
}

watch(() => draggingPinnedClip.value, (v) => {
  if (!v) dropTargetGroupId.value = null;
});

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
  document.addEventListener('pointerup', onDocPointerUp, true);
  document.addEventListener('pointermove', onDocPointerMove);
  // 溢出箭头：容器尺寸变化（窗口/侧栏）实时重测；分组数变化由 watch(groups) 兜底
  updateArrows();
  scrollResizeObserver = new ResizeObserver(updateArrows);
  if (scroller.value) scrollResizeObserver.observe(scroller.value);
  window.addEventListener('resize', updateArrows);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  document.removeEventListener('pointerup', onDocPointerUp, true);
  document.removeEventListener('pointermove', onDocPointerMove);
  scrollResizeObserver?.disconnect();
  scrollResizeObserver = null;
  window.removeEventListener('resize', updateArrows);
  groupManagerOpen.value = false;
  setVTipSuspended(false);
});
</script>

<template>
  <div class="mb-3 flex items-center gap-2">
    <!-- 分组胶囊行：溢出一行放不下时两侧出现悬浮箭头，容器按溢出方向做边缘渐隐
         mask（胶囊自身淡出，不截断）；分组完全可见时不渲染箭头 -->
    <div class="relative min-w-0 flex-1">
      <!-- 分组胶囊：当前组实底高亮，点击即切换（切组后列表重置重查） -->
      <div
          ref="scroller"
          class="scrollbar-none flex min-w-0 items-center gap-1.5 overflow-x-auto"
          :style="scrollerMask ? { maskImage: scrollerMask, WebkitMaskImage: scrollerMask } : undefined"
          @scroll="updateArrows"
      >
        <button
            v-for="g in groups"
            :key="g.id"
            type="button"
            class="flex shrink-0 origin-center items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-all duration-200 ease-soft focus:outline-hidden"
            :class="pillClass(g)"
            :data-pinned-group-drop="g.id"
            :data-active="g.id === activeGroupId"
            v-tip="groupTip(g)"
            @click="switchPinnedGroup(g.id)"
        >
          <span class="max-w-[9rem] truncate">{{ g.name }}</span>
          <span class="shrink-0 text-[10px] leading-4 opacity-60">{{ g.count ?? 0 }}</span>
        </button>
        <span v-if="groupsLoading && groups.length === 0" class="px-2 text-xs text-ink-faint">
          {{ t('common.loading') }}
        </span>
      </div>
      <!-- 左右悬浮箭头：悬在渐隐区上，不占行内空间 -->
      <button
          v-if="canScrollLeft"
          type="button"
          class="icon-ghost absolute inset-y-0 left-0 z-10 my-auto h-6 w-6 shrink-0 rounded-full p-0.5"
          v-tip="t('clip.pinned_group_scroll_left')"
          @click="scrollGroups(-1)"
      >
        <svg class="ico h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
      </button>
      <button
          v-if="canScrollRight"
          type="button"
          class="icon-ghost absolute inset-y-0 right-0 z-10 my-auto h-6 w-6 shrink-0 rounded-full p-0.5"
          v-tip="t('clip.pinned_group_scroll_right')"
          @click="scrollGroups(1)"
      >
        <svg class="ico h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6" /></svg>
      </button>
    </div>

    <button
        type="button"
        class="icon-ghost shrink-0 rounded-full focus:outline-hidden"
        :class="managerOpen ? 'text-gold' : 'text-ink-soft hover:bg-secondary hover:text-ink'"
        v-tip="t('clip.pinned_group_manage')"
        @click="openManager"
    >
      <!-- 层叠图标：与设置的齿轮区分，表达"分组/整理"语义 -->
      <svg class="ico ico-rot h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 2 2 7l10 5 10-5-10-5z" />
        <path d="m2 17 10 5 10-5" />
        <path d="m2 12 10 5 10-5" />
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

          <!-- 新建分组（描述可选：胶囊 hover 提示第二行展示） -->
          <div class="mb-3 flex items-center gap-2">
            <input
                v-model="newName"
                type="text"
                maxlength="30"
                class="min-w-0 flex-1 rounded-xl bg-secondary px-3 py-1.5 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                :placeholder="t('clip.pinned_group_name_placeholder')"
                @keydown.enter.prevent="handleCreate"
            />
            <input
                v-model="newDesc"
                type="text"
                maxlength="60"
                class="min-w-0 flex-1 rounded-xl bg-secondary px-3 py-1.5 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                :placeholder="t('clip.pinned_group_desc_placeholder')"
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

              <!-- 名称 / 重命名输入（重命名态可同时编辑可选描述） -->
              <template v-if="renamingId === g.id">
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <input
                      data-pinned-group-rename-input
                      v-model="renameDraft"
                      type="text"
                      maxlength="30"
                      class="min-w-0 rounded-lg bg-secondary px-2 py-1 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                      @keydown.enter.prevent="commitRename"
                      @keydown.esc.prevent="cancelRename"
                  />
                  <input
                      v-model="renameDescDraft"
                      type="text"
                      maxlength="60"
                      class="min-w-0 rounded-lg bg-secondary px-2 py-1 text-sm text-ink outline-hidden focus:ring-2 focus:ring-gold/40"
                      :placeholder="t('clip.pinned_group_desc_placeholder')"
                      @keydown.enter.prevent="commitRename"
                      @keydown.esc.prevent="cancelRename"
                  />
                </div>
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
                    class="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left"
                    @click="switchPinnedGroup(g.id)"
                >
                  <span class="flex min-w-0 items-center gap-1.5">
                    <span class="min-w-0 truncate text-sm" :class="g.id === activeGroupId ? 'text-gold' : 'text-ink'">{{ g.name }}</span>
                    <span
                        v-if="g.is_default === 1"
                        class="shrink-0 rounded-full bg-gold/15 px-1.5 text-[10px] leading-4 text-gold"
                    >{{ t('clip.pinned_group_default') }}</span>
                    <span class="shrink-0 text-[10px] text-ink-faint">{{ g.count ?? 0 }}</span>
                  </span>
                  <span v-if="g.description" class="min-w-0 max-w-full truncate text-[11px] text-ink-faint">{{ g.description }}</span>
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
