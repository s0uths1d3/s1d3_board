<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from '~/composables/useI18n';
import type { RingSegment } from '~/src/smart-clip/ringSegments';
import RingBubbleCard from './RingBubbleCard.vue';
import RingHub from './RingHub.vue';

/**
 * Ctrl+B 环形盘的环面（bubble.vue ring 模式的视觉与交互收口）。
 * 整环是一个页面：环绕气泡、轨道虚线、中心光晕与环心控制盘都是页内 DOM，
 * 选中 / 空间导航 / 翻页 / 键盘全在此自治，无跨窗口状态同步。
 * 槽位先占上下左右、再补四角；气泡统一 208×128，半径按视口收缩（小屏不越界）。
 * 窗口背景透明：环外区域点击 = 关环（该矩形本就拦截系统点击，赋予其明确语义）。
 * 事件：paste（粘贴选中项）、pin（钉住）、close（Esc / Ctrl+B / 点击环外 / 失焦联动）。
 */
const props = defineProps<{
  /** 全部片段（管理器 ring:data / ring:ai-result 投递，本组件按页切片渲染） */
  segments: RingSegment[];
  source: string;
  /** 源内容哈希（习惯记录关联键，随 paste 意图回传） */
  contentHash: string;
  aiPending: boolean;
}>();

const emit = defineEmits<{
  paste: [segment: RingSegment];
  pin: [segment: RingSegment];
  /** 落地分发（转待办/存便签）：气泡卡片发起，附片段向上转发 */
  dispatch: [payload: { action: 'todo' | 'note'; segment: RingSegment }];
  close: [];
}>();

const { t } = useI18n();

// ===== 环几何 =====

/** 槽位偏移表（0 上 / 1 下 / 2 左 / 3 右 / 4-7 四角）；对角外推利用斜向富余空间 */
const SLOT_OFFSETS: Array<{ x: number; y: number }> = [
  { x: 0, y: -1 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: -0.72, y: -0.72 },
  { x: 0.72, y: -0.72 },
  { x: -0.72, y: 0.72 },
  { x: 0.72, y: 0.72 },
];
const DIAGONAL_SCALE = 1.18;

const viewport = ref({ w: 920, h: 640 });
function measure(): void {
  viewport.value = { w: window.innerWidth, h: window.innerHeight };
}
onMounted(() => {
  measure();
  window.addEventListener('resize', measure);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', measure);
});

// 半径由对角槽位约束推导（最紧）：对角外推 1.18 倍后，槽位中心 + 半张卡片
// （104×64）+ 边距 8px 仍留在窗口内；295/210 为标准 920×640 窗口下的上限
const geo = computed(() => {
  const halfW = viewport.value.w / 2;
  const halfH = viewport.value.h / 2;
  return {
    halfW,
    halfH,
    rx: Math.max(40, Math.min(295, (halfW - 112) / DIAGONAL_SCALE)),
    ry: Math.max(40, Math.min(210, (halfH - 72) / DIAGONAL_SCALE)),
  };
});

/** 槽位中心（窗口内绝对坐标；wrapper 再 translate 居中） */
function slotStyle(i: number): Record<string, string> {
  const off = SLOT_OFFSETS[i] ?? { x: 0, y: -1 };
  const diag = i >= 4 ? DIAGONAL_SCALE : 1;
  return {
    left: `${geo.value.halfW + off.x * geo.value.rx * diag}px`,
    top: `${geo.value.halfH + off.y * geo.value.ry * diag}px`,
  };
}

/** 槽位中心坐标（牵引虚线终点：SVG line 需要 数值而非样式串） */
function slotPoint(i: number): { x: number; y: number } {
  const off = SLOT_OFFSETS[i] ?? { x: 0, y: -1 };
  const diag = i >= 4 ? DIAGONAL_SCALE : 1;
  return {
    x: geo.value.halfW + off.x * geo.value.rx * diag,
    y: geo.value.halfH + off.y * geo.value.ry * diag,
  };
}

// ===== 分页 / 选中（页内自治，单一事实来源） =====

const PAGE_SIZE = 8;
const page = ref(0);
const pages = computed(() => Math.max(1, Math.ceil(props.segments.length / PAGE_SIZE)));
const pageStart = computed(() => page.value * PAGE_SIZE);
const visible = computed(() => props.segments.slice(pageStart.value, pageStart.value + PAGE_SIZE));
const selected = ref(0);

function selectIndex(i: number): void {
  if (i < 0 || i >= props.segments.length) return;
  selected.value = i;
}

/** 顺序循环切换选中（‹ › 按钮）：跨页时页面跟随选中项切换 */
function navSelected(delta: number): void {
  const total = props.segments.length;
  if (total === 0) return;
  const next = (selected.value + delta + total) % total;
  page.value = Math.floor(next / PAGE_SIZE);
  selected.value = next;
}

/** 翻页（PgUp/PgDn / 页码点）：翻页后选中该页首项 */
function switchPage(delta: number): void {
  if (props.segments.length === 0) return;
  page.value = (page.value + delta + pages.value) % pages.value;
  selected.value = Math.min(pageStart.value, props.segments.length - 1);
}

function pasteSelected(): void {
  const seg = props.segments[selected.value];
  if (seg) emit('paste', seg);
}

// ===== 键盘导航（overlay 持有系统焦点，是环形系统的唯一键盘入口） =====

// Ctrl+B（局部快捷键的环内延伸）：环打开时主窗口收不到 keydown，在此转发保持 toggle 一致
function onKeydown(e: KeyboardEvent): void {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    emit('close');
    return;
  }
  switch (e.key) {
    case 'ArrowLeft':
      e.preventDefault();
      navSpatial('left');
      break;
    case 'ArrowUp':
      e.preventDefault();
      navSpatial('up');
      break;
    case 'ArrowRight':
      e.preventDefault();
      navSpatial('right');
      break;
    case 'ArrowDown':
      e.preventDefault();
      navSpatial('down');
      break;
    case 'Enter':
      e.preventDefault();
      pasteSelected();
      break;
    case 'PageUp':
      e.preventDefault();
      switchPage(-1);
      break;
    case 'PageDown':
      e.preventDefault();
      switchPage(1);
      break;
    case 'Escape':
      e.preventDefault();
      emit('close');
      break;
  }
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

type NavDir = 'up' | 'down' | 'left' | 'right';

interface NavCell { index: number; x: number; y: number }

/**
 * 方向键空间导航（←↑/→↓）：当前页槽位偏移按符号划分为 3×3 行/列带。
 * ↑↓ 同列带内取最近；←→ 同行带内取相邻，行首/行尾越界折转到**不同行带**中
 * 距离最近的上/下方气泡（同行带不算上/下方，顶/底行越界原地不动）。
 * 全程仅在当前页槽位间移动（翻页交给 PgUp/PgDn）。
 */
function navSpatial(dir: NavDir): void {
  const count = visible.value.length;
  if (count === 0) return;
  const cells: NavCell[] = visible.value.map((_, i) => ({
    index: pageStart.value + i,
    x: SLOT_OFFSETS[i]?.x ?? 0,
    y: SLOT_OFFSETS[i]?.y ?? 0,
  }));
  const cur = cells.find((c) => c.index === selected.value) ?? cells[0]!;
  const dist = (c: NavCell): number => Math.hypot(c.x - cur.x, c.y - cur.y);
  let target: NavCell | undefined;
  if (dir === 'up' || dir === 'down') {
    target = cells
      .filter((c) => c !== cur && Math.sign(c.x) === Math.sign(cur.x) && (dir === 'up' ? c.y < cur.y : c.y > cur.y))
      .sort((a, b) => Math.abs(a.y - cur.y) - Math.abs(b.y - cur.y))[0];
  } else {
    const row = cells
      .filter((c) => c !== cur && Math.sign(c.y) === Math.sign(cur.y) && (dir === 'left' ? c.x < cur.x : c.x > cur.x))
      .sort((a, b) => Math.abs(a.x - cur.x) - Math.abs(b.x - cur.x));
    if (row.length > 0) {
      target = row[0];
    } else {
      // 距离并列时按方向偏好 x（← 取更左、→ 取更右）
      target = cells
        .filter((c) => Math.sign(c.y) !== Math.sign(cur.y) && (dir === 'left' ? c.y < cur.y : c.y > cur.y))
        .sort((a, b) => dist(a) - dist(b) || (dir === 'left' ? a.x - b.x : b.x - a.x))[0];
    }
  }
  if (target) selectIndex(target.index);
}
</script>

<template>
  <div class="relative h-screen w-screen cursor-default select-none overflow-hidden" @click="emit('close')">
    <!-- 背景：轻压暗 + 点阵纹理（对齐品牌演示视频的画布感；颜色随主题 token 派生） -->
    <div class="ring-backdrop pointer-events-none absolute inset-0" />

    <!-- 轨道虚线椭圆（内外双环，纯装饰） -->
    <svg class="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
      <ellipse
          :cx="geo.halfW"
          :cy="geo.halfH"
          :rx="geo.rx"
          :ry="geo.ry"
          fill="none"
          stroke="rgb(var(--c-gold) / 0.15)"
          stroke-width="1"
          stroke-dasharray="3 7" />
      <ellipse
          :cx="geo.halfW"
          :cy="geo.halfH"
          :rx="geo.rx * 0.55"
          :ry="geo.ry * 0.55"
          fill="none"
          stroke="rgb(var(--c-gold) / 0.10)"
          stroke-width="1"
          stroke-dasharray="3 7" />
      <!-- 牵引虚线：环心 → 各卫星卡（选中项高亮为金色实线，呼应"当前项"指向） -->
      <line
          v-for="(seg, i) in visible"
          :key="`lead-${pageStart + i}`"
          :x1="geo.halfW"
          :y1="geo.halfH"
          :x2="slotPoint(i).x"
          :y2="slotPoint(i).y"
          :stroke="pageStart + i === selected ? 'rgb(var(--c-gold) / 0.85)' : 'rgb(var(--c-ink-faint) / 0.30)'"
          :stroke-width="pageStart + i === selected ? 1.5 : 1"
          :stroke-dasharray="pageStart + i === selected ? 'none' : '3 6'" />
    </svg>

    <!-- 中心光晕（纯装饰） -->
    <div
        class="pointer-events-none absolute h-44 w-44 rounded-full bg-gold/10 blur-2xl"
        :style="{ left: `${geo.halfW}px`, top: `${geo.halfH}px`, transform: 'translate(-50%, -50%)' }" />

    <!-- 环绕气泡：wrapper 拦截点击（不触发环外关闭） -->
    <div
        v-for="(seg, i) in visible"
        :key="pageStart + i"
        class="ring-slot absolute"
        :style="slotStyle(i)"
        @click.stop>
      <RingBubbleCard
          :segment="seg"
          :index="pageStart + i"
          :slot-index="i"
          :selected="pageStart + i === selected"
          @select="selectIndex(pageStart + i)"
          @paste="pasteSelected"
          @pin="emit('pin', seg)"
          @dispatch="(action) => emit('dispatch', { action, segment: seg })" />
    </div>

    <!-- 环心控制盘 -->
    <div
        class="ring-slot absolute"
        :style="{ left: `${geo.halfW}px`, top: `${geo.halfH}px` }"
        @click.stop>
      <RingHub
          :source="source"
          :selected="selected"
          :total="segments.length"
          :page="page"
          :pages="pages"
          :ai-pending="aiPending"
          @nav="navSelected"
          @page-nav="switchPage"
          @close="emit('close')" />
    </div>

    <!-- 左下能力徽标：两条产出链路的品牌说明（对齐演示视频） -->
    <div class="pointer-events-none absolute bottom-4 left-4 flex flex-col items-start gap-2">
      <span class="legend-chip">
        <span class="legend-num">1</span>{{ t('bubble.legend_split') }}
      </span>
      <span class="legend-chip">
        <span class="legend-num">2</span>{{ t('bubble.legend_ai') }}
      </span>
    </div>

    <!-- 右下键位提示：Enter 粘贴 / 方向键导航（键帽样式，纯提示不可点） -->
    <div class="pointer-events-none absolute bottom-4 right-4 flex items-end gap-3">
      <div
          class="flex h-10 min-w-[4.25rem] items-center justify-center gap-1 rounded-lg border border-line bg-surface/90 px-2 shadow-soft backdrop-blur-md"
          :title="t('bubble.key_paste_tip')">
        <span class="text-xs font-semibold text-ink">Enter</span>
        <svg class="h-3 w-3 text-ink-faint" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 6v7a2 2 0 0 1-2 2H6" />
          <path d="m9 12-4 3 4 3" />
        </svg>
      </div>
      <div class="flex flex-col items-center gap-1" :title="t('bubble.key_nav_tip')">
        <span class="keycap"><svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6" /></svg></span>
        <span class="flex gap-1">
          <span class="keycap"><svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6" /></svg></span>
          <span class="keycap"><svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6" /></svg></span>
          <span class="keycap"><svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6" /></svg></span>
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* left/top 指向槽位中心点，wrapper 反向偏移自身尺寸的一半 */
.ring-slot {
  transform: translate(-50%, -50%);
}

/* 背景：轻压暗（保环外点击关闭语义）+ 主题色点阵，营造品牌演示的"画布"质感 */
.ring-backdrop {
  background-color: rgb(var(--c-shadow) / 0.30);
  background-image: radial-gradient(rgb(var(--c-gold) / 0.12) 1px, transparent 1.5px);
  background-size: 22px 22px;
}

/* 左下能力徽标（品牌说明，非交互） */
.legend-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  border: 1px solid rgb(var(--c-line));
  background: rgb(var(--c-surface) / 0.82);
  backdrop-filter: blur(12px);
  border-radius: 9999px;
  padding: 0.25rem 0.75rem 0.25rem 0.3rem;
  font-size: 11px;
  line-height: 1.2;
  color: rgb(var(--c-ink-soft));
  box-shadow: 0 4px 16px rgb(var(--c-shadow) / 0.14);
}
.legend-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
  border-radius: 9999px;
  background: rgb(var(--c-gold) / 0.18);
  color: rgb(var(--c-gold));
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

/* 右下键帽：微立体（下沿厚阴影），与卡片面同源 */
.keycap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 0.5rem;
  border: 1px solid rgb(var(--c-line));
  background: rgb(var(--c-surface) / 0.90);
  color: rgb(var(--c-ink-soft));
  box-shadow: 0 2px 0 rgb(var(--c-shadow) / 0.18), 0 4px 12px rgb(var(--c-shadow) / 0.12);
}
</style>
