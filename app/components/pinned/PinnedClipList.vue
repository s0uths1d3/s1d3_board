<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue';
import clipboardService from '~/src/db/dbService';
import type { PinnedClip } from '~/src/entities';
import { useFormatDate } from '~/composables/useFormatDate';
import { findNearestInDirection } from '~/utils/focusNavigation';
import { useInfiniteList } from '~/composables/useInfiniteList';
import { useI18n } from '~/composables/useI18n';
import { notifyIsland, type IslandKind } from '~/composables/useCopyIsland';
import { useLongPressReorder } from '~/composables/useLongPressReorder';
import DeleteConfirm from '~/components/common/DeleteConfirm.vue';
import PinnedGroupBar from '~/components/pinned/PinnedGroupBar.vue';
import { initPinnedGroups, registerPinnedGroupRefresh, draggingPinnedClip } from '~/src/commands/local/pinnedGroups';

const { t } = useI18n();
const formatDateLocalized = useFormatDate();

/** 常用剪贴管理页：不限量存储、可单条删除（确认框防误删），瀑布流卡片，右滑置顶，时间倒序（置顶优先）。
 *  仅前 10 条支持 Ctrl+1~0 快捷粘贴（对应卡片角标序号）。
 *  流式加载：首屏只加载第一页，滚动到底部自动加载下一页（pinned 无轮询，仅在操作后刷新已加载范围）。 */
const { items: clips, loading, hasMore, sentinel, refreshLoaded, reload } = useInfiniteList<PinnedClip>({
  fetchPage: (offset, limit) => clipboardService.fetchPinnedClips({ offset, limit }),
  pageSize: 40,
  onError: () => { errorMsg.value = t('clip.pinned_load_failed'); },
});

const errorMsg = ref('');

// 编辑态
const editingId = ref<number | null>(null);
const editingName = ref('');
const editingContent = ref('');
const editingTags = ref('');

/** tags JSON 列解析（容错：非法 JSON / 非数组返回空数组） */
function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((s) => String(s).trim()).filter(Boolean) : [];
  } catch { return []; }
}

/** 编辑态输入的标签串（空格分隔，兼容逗号/中文逗号）→ 去重后的标签数组 */
function tagsFromInput(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean))];
}

// 键盘选择态（双列网格行优先，逻辑网格：上下 ±列数，左右 ±1）
const selectedIndex = ref(0);
/** 列数（与模板 grid-cols-2 保持一致） */
const COLUMNS = 2;

/** 数字键标签：第 N 项对应 Ctrl+数字（第 10 项为 0） */
function slotKey(idx: number) {
  return idx + 1 === 10 ? 0 : idx + 1;
}

/** 行优先槽位 → 左右双列分配：偶数索引进左列、奇数进右列（Ctrl+1 左上、Ctrl+2 右上、
 *  Ctrl+3 在 Ctrl+1 正下方）。列容器独立纵向堆叠，避免 grid 行轨道按最高卡撑行
 *  导致矮卡下方出现大块空白 */
const pinnedColumns = computed(() => {
  const cols: { item: (typeof clips.value)[number]; idx: number }[][] = [[], []];
  clips.value.forEach((item, idx) => { cols[idx % 2]!.push({ item, idx }); });
  return cols;
});

/** 类型判定：链接（文本且 http(s) 开头） */
function isLink(item: PinnedClip) {
  return item.type === 'text' && /^https?:\/\//i.test(item.content.trim());
}

// ===== 长按拖拽排序（与导航/设置分组同一套交互；'xy' 自由 2D 适配双列瀑布流）=====
const draggingId = ref<number | null>(null);

// ===== 重排 FLIP 动画：双列分属两个容器，TransitionGroup 无法跨容器 FLIP——
// 跨列移动会节点重建瞬移落位，与同列滑行混在一起即拖动观感鬼畜。改为手动 FLIP：
// 变更前记录各卡视口矩形，DOM 更新后按新旧矩形差反向偏移，WAAPI 从旧视觉位置
// 平滑滑向新槽位；动画被更快的新重排打断时取消旧帧、从当前视觉位置重定向，不跳变
const flipAnims = new Map<HTMLElement, Animation>();

/** 包裹一次顺序变更：mutate 前后各采一次卡片矩形，对位移过的卡片播放 FLIP 滑行 */
async function flipMove(mutate: () => void): Promise<void> {
  const before = new Map<string, DOMRect>(
      queryPinnedCards().map((el) => [el.dataset.reorderKey ?? '', el.getBoundingClientRect()]),
  );
  mutate();
  await nextTick();
  for (const el of queryPinnedCards()) {
    const prev = before.get(el.dataset.reorderKey ?? '');
    flipAnims.get(el)?.cancel();
    flipAnims.delete(el);
    if (!prev) continue; // 新挂载（非移动）的卡片不参与 FLIP
    const now = el.getBoundingClientRect();
    const dx = prev.left - now.left;
    const dy = prev.top - now.top;
    if (!dx && !dy) continue;
    flipAnims.set(el, el.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    ));
  }
}

const pinnedReorder = useLongPressReorder({
  container: '#pinned-clip-root .pinned-grid',
  items: '.pinned-card',
  axis: 'xy',
  // 列优先 DOM 序 ≠ 行优先数组序：回放还原与 onReorder 都以数组序为基准
  orderOf: () => clips.value.map(c => String(c.id)),
  onReorder: (fromKey, toKey) => {
    const from = clips.value.findIndex(c => String(c.id) === fromKey);
    const to = clips.value.findIndex(c => String(c.id) === toKey);
    if (from < 0 || to < 0 || from === to) return;
    void flipMove(() => {
      const next = [...clips.value];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      clips.value = next;
    });
  },
  onDrop: () => { void persistOrder(); },
  onStateChange: (k) => {
    draggingId.value = k == null ? null : Number(k);
    // 共享拖拽项给分组栏：拖拽期间分组胶囊高亮为可放置目标，松手命中即跨组移动
    draggingPinnedClip.value = k == null ? null : (clips.value.find(c => String(c.id) === k) ?? null);
  },
});

/** 拖拽落位：整列回填手动顺序（sort_order 从 1 起，0 保留为「未排序」标记，
 *  未加载的存量续接在已加载序列之后） */
async function persistOrder() {
  try {
    await clipboardService.updatePinnedClipSortOrder(
        clips.value.map((c, i) => ({ id: c.id, sortOrder: i + 1 })),
    );
  } catch (e) {
    console.error('保存常用剪贴排序失败:', e);
    showHint(t('clip.pinned_save_failed'), 'error');
  }
}

/** 卡片按下：编辑态与输入/按钮区不启动长按拖拽（输入框文字选择不受干扰） */
function onCardPointerDown(item: PinnedClip, e: PointerEvent) {
  if (editingId.value != null) return;
  if ((e.target as HTMLElement).closest('input, textarea, button, a, select')) return;
  pressPoint = { x: e.clientX, y: e.clientY };
  pinnedReorder.pressStart(String(item.id), e);
}

// ===== 拖拽跟随 + 距离缩放 =====
/** 拖拽中的卡片跟随指针移动（保持按下时的抓取偏移），并按指针到最近分组胶囊的
 *  距离连续缩放：远离分组 = 原始 100%（最大值），越靠近可放置胶囊越小（最低 50%），
 *  smoothstep 过渡——"可放入分组"的连续视觉反馈。胶囊矩形在拖拽开始时缓存一次
 *  （拖拽中不变），指针移动只做纯几何计算（rAF 节流）。transform 加在内层卡片体上，
 *  与重排 FLIP（动画作用在外层 .pinned-card）互不覆盖。 */
const dragFollow = ref<{ dx: number; dy: number; scale: number } | null>(null);
let pressPoint = { x: 0, y: 0 };
let pillRects: DOMRect[] = [];
const DRAG_SCALE_MIN = 0.5;
/** 距最近胶囊 ≤ 该距离开始渐进缩小（px） */
const DRAG_SCALE_RANGE = 240;

function scaleAtDistance(x: number, y: number): number {
  let best = Infinity;
  for (const r of pillRects) {
    const dx = Math.max(r.left - x, 0, x - r.right);
    const dy = Math.max(r.top - y, 0, y - r.bottom);
    const d = Math.hypot(dx, dy);
    if (d < best) best = d;
  }
  if (!Number.isFinite(best)) return 1;
  const t = Math.max(0, Math.min(1, 1 - best / DRAG_SCALE_RANGE));
  const s = t * t * (3 - 2 * t); // smoothstep
  return 1 - (1 - DRAG_SCALE_MIN) * s;
}

let followRaf = 0;
let followPoint: { x: number; y: number } | null = null;
function onDocPointerMove(e: PointerEvent) {
  followPoint = { x: e.clientX, y: e.clientY };
  if (followRaf) return;
  followRaf = requestAnimationFrame(() => {
    followRaf = 0;
    if (!followPoint) return;
    dragFollow.value = {
      dx: followPoint.x - pressPoint.x,
      dy: followPoint.y - pressPoint.y,
      scale: scaleAtDistance(followPoint.x, followPoint.y),
    };
  });
}

watch(draggingId, (k) => {
  if (k != null) {
    pillRects = Array.from(document.querySelectorAll<HTMLElement>('[data-pinned-group-drop]'))
      .map(el => el.getBoundingClientRect());
    dragFollow.value = { dx: 0, dy: 0, scale: 1 };
    document.addEventListener('pointermove', onDocPointerMove);
  } else {
    document.removeEventListener('pointermove', onDocPointerMove);
    if (followRaf) { cancelAnimationFrame(followRaf); followRaf = 0; }
    followPoint = null;
    dragFollow.value = null;
  }
});

/** 卡片点击：长按拖拽结束后的 click 抑制选中切换（拖动 ≠ 点击） */
function onCardClick(idx: number) {
  if (pinnedReorder.consumeDragged()) return;
  selectedIndex.value = idx;
}
function typeLabelKey(item: PinnedClip) {
  if (item.type === 'image') return 'common.image';
  return isLink(item) ? 'common.link' : 'common.text';
}

/** 操作反馈 → 灵动岛（屏幕顶部全局胶囊，替代窗口内 toast） */
function showHint(msg: string, kind: IslandKind = 'success') {
  notifyIsland({ kind, text: msg });
}

/** 刷新已加载范围（初次进入/编辑/置顶等操作后调用；不会预取未加载数据） */
async function load() {
  // 先清空错误：此前失败文案从不重置，首次失败后错误提示会与正常列表同时显示
  errorMsg.value = '';
  await refreshLoaded();
  // 修正选中索引，避免列表刷新后越界
  if (selectedIndex.value >= clips.value.length) {
    selectedIndex.value = Math.max(0, clips.value.length - 1);
  }
}

/** 进入编辑态 */
function startEdit(item: PinnedClip) {
  editingId.value = item.id;
  editingName.value = item.name ?? '';
  editingContent.value = item.content;
  editingTags.value = parseTags(item.tags).join(' ');
}

/** 保存编辑：文本可改内容，图片内容保持不变（仅可改名称/标签/替换） */
async function saveEdit() {
  if (editingId.value == null) return;
  const target = clips.value.find((c) => c.id === editingId.value);
  if (!target) return;
  const content = target.type === 'text' ? editingContent.value : target.content;
  try {
    await clipboardService.updatePinnedClip(
        target.id, content, editingName.value.trim(), target.type,
        tagsFromInput(editingTags.value),
    );
    editingId.value = null;
    await load();
    showHint(t('clip.pinned_saved'));
  } catch (e) {
    console.error('保存常用剪贴失败:', e);
    showHint(t('clip.pinned_save_failed'), 'error');
  }
}

/** 取消编辑：有未保存改动（名称/内容/标签相对原文变化；图片只看名称/标签）时灵动岛提示丢弃 */
function cancelEdit() {
  const target = clips.value.find((c) => c.id === editingId.value);
  if (target) {
    const nameDirty = (target.name ?? '') !== editingName.value;
    const contentDirty = target.type === 'text' && target.content !== editingContent.value;
    const tagsDirty = parseTags(target.tags).join(' ') !== tagsFromInput(editingTags.value).join(' ');
    if (nameDirty || contentDirty || tagsDirty) showHint(t('clip.pinned_edit_discarded'), 'info');
  }
  editingId.value = null;
}

/** 置顶/取消置顶（item.pinned_at 为操作前的状态）：成功灵动岛反馈，失败 error 提示。
 *  手动顺序为唯一排序（pinned_at 仅作图钉标识）：置顶 = 移到列表最前并回填手动顺序 */
async function togglePin(item: PinnedClip) {
  try {
    const pinning = !item.pinned_at;
    await clipboardService.pinPinnedClip(item.id, pinning);
    if (pinning) {
      void flipMove(() => {
        clips.value = [item, ...clips.value.filter(c => c.id !== item.id)];
      });
      await persistOrder();
    }
    await load();
    showHint(item.pinned_at ? t('clip.unpinned_now') : t('clip.pinned_now'));
  } catch (e) {
    console.error('置顶操作失败:', e);
    showHint(t('clip.pin_operation_failed'), 'error');
  }
}

// ===== 删除（单条移除，仅删常用剪贴记录，不动剪贴板主列表原条目）=====
const deleteConfirmVisible = ref(false);
const deleteConfirmMessage = ref('');
const deleteConfirmTarget = ref<PinnedClip | null>(null);

/** 请求删除：弹出内联确认框（视口居中） */
function requestDelete(item: PinnedClip) {
  deleteConfirmTarget.value = item;
  deleteConfirmMessage.value = t('clip.pinned_delete_confirm');
  deleteConfirmVisible.value = true;
}

/** 确认删除：移除并刷新，灵动岛反馈结果 */
async function confirmDelete() {
  const target = deleteConfirmTarget.value;
  deleteConfirmVisible.value = false;
  deleteConfirmTarget.value = null;
  if (!target) return;
  try {
    await clipboardService.deletePinnedClip(target.id);
    await load();
    showHint(t('clip.pinned_deleted'));
  } catch (e) {
    console.error('删除常用剪贴失败:', e);
    showHint(t('clip.pinned_delete_failed'), 'error');
  }
}

/** 取消删除：仅关闭确认框 */
function cancelDelete() {
  deleteConfirmVisible.value = false;
  deleteConfirmTarget.value = null;
}

/** 查询全部卡片（DOM 顺序 = 左右列容器拼接，即列优先）与行优先 selectedIndex 的换算桥：
 *  卡片带 data-idx（原始行优先索引），几何导航/滚动定位经它换算，避免索引体系错位 */
function queryPinnedCards(): HTMLElement[] {
  return Array.from(document.querySelectorAll('#pinned-clip-root .pinned-card')) as HTMLElement[];
}
function cardIdxOf(el: HTMLElement): number {
  return Number(el.dataset.idx ?? -1);
}

/** 把选中卡片滚动到可见区域 */
async function scrollSelectedIntoView() {
  await nextTick();
  const el = queryPinnedCards().find((c) => cardIdxOf(c) === selectedIndex.value);
  el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** 键盘交互：方向键移动选择；Delete/Backspace 删除选中项（弹确认框）；Ctrl 组合键（切换标签）交还给全局快捷键 */
async function onKeydown(e: KeyboardEvent) {
  // 处于编辑态时，方向键/删除交给输入框处理，不拦截
  if (editingId.value != null) return;
  // 删除确认框打开时：键盘操作由 DeleteConfirm 组件统一处理，这里不响应（避免误删/重复弹框）
  if (deleteConfirmVisible.value) return;

  // Ctrl/Meta 组合（如 Ctrl+←/→ 切换标签）不在此处理
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const total = clips.value.length;
  if (total === 0) return;

  let handled = true;
  switch (e.key) {
    // 方向键：几何最近邻导航（基于卡片真实位置计算，布局无关，双列网格下按下即正下方槽位）。
    // findNearestInDirection 返回/接收的是 DOM 序索引，而 DOM 序为列优先（左右列容器拼接），
    // 须经 data-idx 换算成行优先 selectedIndex 再回写——直接赋值会导致方向切换错位/失效
    case 'ArrowUp':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'ArrowRight': {
      const cards = queryPinnedCards();
      if (cards.length > 0) {
        const dirMap = {
          ArrowUp: 'up', ArrowDown: 'down',
          ArrowLeft: 'left', ArrowRight: 'right',
        } as const;
        const curDom = cards.findIndex((el) => cardIdxOf(el) === selectedIndex.value);
        if (curDom >= 0) {
          const nextDom = findNearestInDirection(
            cards,
            curDom,
            dirMap[e.key as keyof typeof dirMap],
          );
          if (nextDom >= 0) {
            const nextEl = cards[nextDom];
            if (nextEl) selectedIndex.value = cardIdxOf(nextEl);
          }
        }
      }
      break;
    }
    case 'Delete':
    case 'Backspace': {
      const target = clips.value[selectedIndex.value];
      if (target) requestDelete(target);
      break;
    }
    default:
      handled = false;
  }

  if (handled) {
    e.preventDefault();
    e.stopPropagation();
    await scrollSelectedIntoView();
  }
}

/** 分组切换：选中态回到首项，列表清空重查第一页（分组数据互不干扰） */
let unregisterGroupRefresh: (() => void) | null = null;

onMounted(async () => {
  // 先恢复当前分组（决定列表查询范围），再加载首屏
  await initPinnedGroups();
  unregisterGroupRefresh = registerPinnedGroupRefresh(async () => {
    selectedIndex.value = 0;
    // reload 在加载互斥时返回 false：短暂等待后重试，确保切组后列表一定按新分组重查
    for (let i = 0; i < 10; i++) {
      if (await reload()) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  await load();
  window.addEventListener('keydown', onKeydown, true);
});
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown, true);
  unregisterGroupRefresh?.();
  unregisterGroupRefresh = null;
  flipAnims.forEach(a => a.cancel());
  flipAnims.clear();
  draggingPinnedClip.value = null;
  // 拖拽跟随监听可能在拖拽中卸载（watch 已随组件停止）：手动解除文档级监听与节流帧
  document.removeEventListener('pointermove', onDocPointerMove);
  if (followRaf) { cancelAnimationFrame(followRaf); followRaf = 0; }
  dragFollow.value = null;
});
</script>

<template>
  <!-- 边距与宽度由外壳统一提供（main px-4 + max-w-6xl），各模块保持一致 -->
  <div id="pinned-clip-root">
    <div class="rounded-2xl p-4">
      <!-- 分组栏：与卡片同宽对齐，展示全部分组与当前组，点击切组（列表重置重查），齿轮进入分组管理 -->
      <PinnedGroupBar />

      <p v-if="errorMsg" class="mb-2 text-sm text-danger">{{ errorMsg }}</p>
      <p v-if="loading && clips.length === 0" class="mb-2 text-sm text-ink-faint">{{ t('common.loading') }}</p>
      <!-- 空状态：与待办/便签页同款「大图标 + 主文案 + 次级引导」居中样式（图钉图标与常用剪贴语义一致） -->
      <div v-if="!loading && clips.length === 0" class="py-20 text-center">
        <svg class="ico ico-float mx-auto mb-4 h-24 w-24 text-ink-faint/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 17v5" /><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
        <p class="text-lg text-ink-faint">{{ t('clip.pinned_empty') }}</p>
        <p class="mt-2 text-xs text-ink-faint/70">{{ t('clip.pinned_empty_hint') }}</p>
      </div>

      <!-- 双列独立堆叠（行优先槽位）：偶数槽位入左列、奇数入右列——Ctrl+1 左上、Ctrl+2 右上、
           Ctrl+3 紧贴 Ctrl+1 正下方。用列容器 flex 纵向堆叠而非 grid 行轨道：
           grid 每行高度由该行最高卡决定，同行矮卡下方会被撑出大块空白（视觉间隔失真），
           列内独立堆叠则上下间距恒等于 gap-3，与左右一致 -->
      <div v-if="clips.length" class="pinned-grid grid grid-cols-2 items-start gap-3">
        <!-- 列容器为普通 div：重排/置顶的滑行动画由 flipMove 手动 FLIP 呈现
             （TransitionGroup 无法跨容器做 FLIP，跨列移动只能瞬移） -->
        <div v-for="(col, ci) in pinnedColumns" :key="ci" class="flex flex-col gap-3">
          <div
              v-for="entry in col"
              :key="entry.item.id"
              class="pinned-card"
              :data-idx="entry.idx"
              :data-reorder-key="String(entry.item.id)"
              :class="[
                selectedIndex === entry.idx ? 'is-selected' : '',
                // 拖拽中关闭命中：卡片跟随指针悬在胶囊上时，指针事件穿透到下层，
                // 分组栏的 pointermove 才能以 e.target 命中胶囊（悬停放大反馈）
                draggingId === entry.item.id ? 'pointer-events-none' : '',
              ]"
              @pointerdown="onCardPointerDown(entry.item, $event)"
              @click="onCardClick(entry.idx)"
          >
          <div
              class="relative overflow-hidden rounded-2xl border bg-surface-field/70 shadow-soft transition-all"
              :class="[
                draggingId == null && selectedIndex === entry.idx ? 'border-gold ring-2 ring-gold/60' : 'border-accent',
                draggingId === entry.item.id ? 'cursor-grabbing opacity-50 scale-[0.98]' : '',
              ]"
              :style="draggingId === entry.item.id && dragFollow
                ? {
                    // 跟随指针 + 距分组距离缩放；关掉 transition-all 避免 transform 逐帧更新被过渡拖慢
                    transform: `translate(${dragFollow.dx}px, ${dragFollow.dy}px) scale(${dragFollow.scale})`,
                    transitionProperty: 'none',
                  }
                : undefined"
          >
            <!-- 卡片主体（长按 0.5s 可拖动排序；输入/按钮区按下不触发） -->
            <div class="relative select-none" v-tip="t('clip.pinned_drag_hint')">
              <!-- 序号角标 + 置顶标识（仅前 10 条支持 Ctrl+1~0 快捷粘贴，故只显示前 10 条角标） -->
              <div class="pointer-events-none absolute left-2 top-2 z-10 flex items-center gap-1">
                <span v-if="entry.idx < 10" class="rounded-full bg-gold/15 px-2 py-0.5 text-[10px] font-bold text-gold">Ctrl+{{ slotKey(entry.idx) }}</span>
                <svg v-if="entry.item.pinned_at" class="size-3 text-gold" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                </svg>
              </div>

              <!-- 编辑态 -->
              <template v-if="editingId === entry.item.id">
                <div class="p-3 pt-10">
                  <input
                      v-model="editingName"
                      :placeholder="t('clip.name_optional')"
                      class="w-full rounded-xl border border-accent bg-surface-field px-3 py-1.5 text-sm text-ink focus:border-gold focus:outline-hidden"
                  />
                  <textarea
                      v-if="entry.item.type === 'text'"
                      v-model="editingContent"
                      rows="3"
                      class="mt-2 w-full rounded-xl border border-accent bg-surface-field px-3 py-1.5 text-sm text-ink focus:border-gold focus:outline-hidden"
                  ></textarea>
                  <p v-else class="mt-2 text-xs text-ink-faint">{{ t('common.image_not_editable') }}</p>
                  <!-- 标签：逗号分隔输入，保存时去空去重 -->
                  <input
                      v-model="editingTags"
                      :placeholder="t('clip.tags_hint')"
                      class="mt-2 w-full rounded-xl border border-accent bg-surface-field px-3 py-1.5 text-sm text-ink focus:border-gold focus:outline-hidden"
                  />
                  <div class="mt-2 flex flex-wrap gap-2">
                    <button type="button" class="btn-soft border-gold text-gold" @click="saveEdit" @pointerdown.stop.prevent>{{ t('common.save') }}</button>
                    <button type="button" class="btn-soft" @click="cancelEdit" @pointerdown.stop.prevent>{{ t('common.cancel') }}</button>
                  </div>
                </div>
              </template>

              <!-- 查看态 -->
              <template v-else>
                <div class="p-3 pt-10">
                  <div v-if="entry.item.name" class="mb-1 text-xs font-bold text-ink">{{ entry.item.name }}</div>
                  <!-- 图片预览 -->
                  <img
                      v-if="entry.item.type === 'image'"
                      :src="entry.item.content"
                      :alt="t('clip.pinned_image')"
                      class="w-full rounded-lg object-contain"
                  />
                  <!-- 文本/链接预览 -->
                  <p
                      v-else
                      class="whitespace-pre-wrap break-words text-sm text-ink"
                      style="display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:5; overflow:hidden"
                  >{{ entry.item.content }}</p>
                  <!-- 标签徽章（可空）：金色弱化描边 -->
                  <div v-if="parseTags(entry.item.tags).length" class="mt-1.5 flex flex-wrap gap-1">
                    <span
                        v-for="tag in parseTags(entry.item.tags)"
                        :key="tag"
                        class="rounded-full border border-gold/40 bg-gold/10 px-2 py-0.5 text-[10px] leading-none text-gold"
                    >{{ tag }}</span>
                  </div>
                </div>

                <!-- 元信息：类型 / 复制时间 / 来源应用 -->
                <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-accent/50 px-3 py-2 text-[10px] uppercase tracking-wide text-ink-faint">
                  <span class="flex items-center gap-1">
                    <!-- 类型图标 -->
                    <svg v-if="entry.item.type === 'image'" class="size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                    </svg>
                    <svg v-else-if="isLink(entry.item)" class="size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                    </svg>
                    <svg v-else class="size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" />
                    </svg>
                    {{ t(typeLabelKey(entry.item)) }}
                  </span>
                  <span>{{ formatDateLocalized(parseInt(entry.item.created_at)) }}</span>
                  <span v-if="entry.item.source" class="max-w-[8em] truncate">{{ entry.item.source }}</span>
                </div>

                <!-- 操作按钮（编辑/置顶/删除） -->
                <div class="flex items-center gap-1 border-t border-accent/50 px-3 py-2">
                  <button type="button" class="btn-soft btn-circle p-1" v-tip="t('common.edit')" @click="startEdit(entry.item)" @pointerdown.stop.prevent>
                    <svg class="ico ico-tag size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></svg>
                  </button>
                  <button type="button" class="btn-soft btn-circle p-1" v-tip="entry.item.pinned_at ? t('clip.unpinned') : t('clip.pinned')" @click="togglePin(entry.item)" @pointerdown.stop.prevent>
                    <svg class="ico ico-pin size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    </svg>
                  </button>
                  <button type="button" class="btn-soft btn-circle p-1 text-danger" v-tip="t('common.delete')" @click="requestDelete(entry.item)" @pointerdown.stop.prevent>
                    <svg class="ico ico-trash size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M10 11v6" /><path d="M14 11v6" /></svg>
                  </button>
                </div>
              </template>
            </div>
          </div>
          </div>
        </div>
      </div>

      <!-- 流式加载：sentinel 进入视口时自动加载下一页 -->
      <div
          v-if="hasMore && clips.length"
          ref="sentinel"
          class="flex items-center justify-center gap-2 py-4 text-xs text-ink-faint"
      >
        <span v-if="loading">{{ t('clip.loading_more') }}</span>
        <span v-else>{{ t('clip.scroll_more') }}</span>
      </div>
    </div>

    <!-- 删除确认框（内联组件，与剪贴板/便签一致，视口居中） -->
    <DeleteConfirm
        :visible="deleteConfirmVisible"
        :message="deleteConfirmMessage"
        @confirm="confirmDelete"
        @cancel="cancelDelete"
    />
  </div>
</template>
