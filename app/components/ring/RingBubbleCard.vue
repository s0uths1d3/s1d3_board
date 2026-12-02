<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from '~/composables/useI18n';
import type { RingSegment } from '~/src/smart-clip/ringSegments';

/**
 * 环形气泡卡片（RingOverlay 的单体卡片）：玻璃拟态面 + 顶栏（细字重序号 +
 * AI 徽标 + 悬停浮现的钉住按钮）+ 正文（超出裁剪）。统一 208×128 尺寸让环
 * 在任意片段组合下保持对称节奏。事件：select（点击/Ctrl+悬停）、paste（双击）、pin。
 */
const props = defineProps<{
  segment: RingSegment;
  /** 全局片段序号（0 起）：序号徽章显示 index+1 */
  index: number;
  /** 页内槽位序（0-7）：入场错峰用 */
  slotIndex: number;
  selected: boolean;
}>();

const emit = defineEmits<{
  select: [];
  paste: [];
  pin: [];
  /** 落地分发：把片段文本转待办/存便签（跨模块动作，overlay → bubble 转发主窗口执行） */
  dispatch: [action: 'todo' | 'note'];
}>();

const { t } = useI18n();

const isAi = computed(() => props.segment.extractorId === 'ai-analysis');
const aiKind = computed(() => (isAi.value ? props.segment.aiKind : undefined));
const num = String(props.index + 1).padStart(2, '0');

/**
 * 内容类型徽标：原始片段固定标「原文」，AI 产出按关键词/要点/总结分别标注。
 * 两类内容必须能一眼区分，避免把 AI 生成内容误认为原文。
 */
const badgeLabel = computed(() => {
  if (!isAi.value) return t('bubble.badge_original');
  if (aiKind.value === 'keyword') return t('bubble.badge_ai_keyword');
  if (aiKind.value === 'bullet') return t('bubble.badge_ai_bullet');
  return t('bubble.badge_ai_summary');
});

/**
 * 内容类型底色类：原文 / 关键词 / 要点 / 总结各自独立背景色块，帮助用户快速识别模块归属。
 * 颜色全部由主题 token 经 color-mix 动态派生（无硬编码色值），随浅色 / 深色 / 自定义配色自适应。
 */
const kindBgClass = computed(() => {
  if (!isAi.value) return 'ring-bg-original';
  if (aiKind.value === 'keyword') return 'ring-bg-keyword';
  if (aiKind.value === 'bullet') return 'ring-bg-bullet';
  return 'ring-bg-summary';
});

/** 徽标小图标 path（对齐品牌演示视频：每类产出一张图标 + 标签的左上徽标） */
const badgeIcon = computed(() => {
  if (aiKind.value === 'keyword') return 'M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z';
  if (aiKind.value === 'bullet') return 'M13 2 3 14h7l-1 8 10-12h-7l1-8z';
  if (aiKind.value === 'summary') return 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z';
  return 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2';
});

// 入场：挂载即播（卡片只在有片段时挂载，AI 补位/翻页重挂自然重播）；
// 双 rAF 保证首帧即动，且窗口 hidden 期间 WebView2 节流 rAF，动画不会提前跑完
const entered = ref(false);
const enterDelay = (props.slotIndex % 8) * 45;
onMounted(() => {
  requestAnimationFrame(() => requestAnimationFrame(() => { entered.value = true; }));
});

// 选中一次性脉冲（金光闪现渐隐）；old 值比对防重复触发
const pulse = ref(false);
let pulseTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => props.selected, (v, old) => {
  if (v === old) return;
  if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
  if (!v) { pulse.value = false; return; }
  pulse.value = false; // 复位后下一帧再点亮：连续切换时动画从头重播
  requestAnimationFrame(() => { pulse.value = true; });
  pulseTimer = setTimeout(() => { pulse.value = false; }, 700);
});
onBeforeUnmount(() => {
  if (pulseTimer) clearTimeout(pulseTimer);
});

function onPointerMove(e: PointerEvent): void {
  if (e.ctrlKey) emit('select');
}
</script>

<template>
  <div
      class="ring-bubble group relative h-32 w-52 cursor-pointer"
      :class="entered ? 'ring-bubble-in' : 'ring-bubble-pre'"
      :style="{ '--ring-delay': `${enterDelay}ms` }"
      role="button"
      @pointermove="onPointerMove"
      @click="emit('select')"
      @dblclick="emit('paste')">
    <div
        class="relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border transition-all duration-200 ease-soft"
        :class="[
          kindBgClass,
          selected
            ? 'border-gold ring-2 ring-gold/60 shadow-[0_0_4px_rgb(var(--c-gold)/0.5),0_0_20px_rgb(var(--c-gold)/0.4)]'
            : 'border-line backdrop-blur-md hover:-translate-y-0.5 hover:border-accent hover:shadow-float',
          pulse ? 'ring-sel-pulse' : '',
        ]">
      <div class="flex shrink-0 items-center justify-between px-2.5 pt-1.5">
        <!-- 左上类型徽标：图标 + 标签（对齐品牌演示视频的卡片语言） -->
        <span
            class="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] leading-3"
            :class="isAi
              ? 'bg-gold/15 font-semibold text-gold'
              : 'border border-line/80 bg-surface-field/60 font-medium text-ink-faint'">
          <svg class="h-2.5 w-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path :d="badgeIcon" />
          </svg>
          {{ badgeLabel }}
        </span>
        <div class="flex items-center gap-1">
          <button
              type="button"
              class="rounded p-0.5 text-ink-faint opacity-0 transition-all duration-200 ease-soft hover:bg-gold/10 hover:text-gold group-hover:opacity-100 active:scale-90"
              :title="t('island.to_todo')"
              @click.stop="emit('dispatch', 'todo')">
            <svg class="ico ico-list h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="8" y="2" width="8" height="4" rx="1" />
              <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
              <path d="m9 14 2 2 4-4" />
            </svg>
          </button>
          <button
              type="button"
              class="rounded p-0.5 text-ink-faint opacity-0 transition-all duration-200 ease-soft hover:bg-gold/10 hover:text-gold group-hover:opacity-100 active:scale-90"
              :title="t('island.to_note')"
              @click.stop="emit('dispatch', 'note')">
            <svg class="ico ico-list h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h10.5L20 15.5V5z" />
              <path d="M15.5 20v-4.5H20" />
            </svg>
          </button>
          <button
              type="button"
              class="rounded p-0.5 text-ink-faint opacity-0 transition-all duration-200 ease-soft hover:bg-gold/10 hover:text-gold group-hover:opacity-100 active:scale-90"
              :title="t('bubble.pin')"
              @click.stop="emit('pin')">
            <svg class="ico ico-pin h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 17v5" />
              <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
            </svg>
          </button>
        </div>
      </div>
      <p class="min-h-0 flex-1 overflow-hidden px-2.5 pb-2 pt-1 text-[11px] leading-relaxed break-words whitespace-pre-wrap text-ink">{{ segment.text }}</p>
      <!-- 右下角全局序号：与环心"N / 总数"呼应，空间导航时的位置参照（弱化展示） -->
      <span
          class="absolute bottom-1.5 right-2 text-[9px] font-thin leading-none tabular-nums"
          :class="selected ? 'text-gold/90' : 'text-ink-faint/50'">{{ num }}</span>
      <!-- AI 总结必须附带总结标准：依据 / 维度 / 规范三要素，与正文同卡常驻可查 -->
      <p
          v-if="aiKind === 'summary'"
          class="shrink-0 border-t border-line/60 px-2.5 py-1 text-[9px] leading-[1.35] text-ink-faint"
          :title="t('bubble.summary_standard')">{{ t('bubble.summary_standard') }}</p>
    </div>
  </div>
</template>

<style scoped>
/* 内容类型底色：全部由主题 token 经 color-mix 动态派生，无硬编码色值。
   blend 进 --c-surface 保证在浅色 / 深色 / 自定义主题下都与卡片面协调，
   仅以「微弱的色相偏移」区分原文 / 关键词 / 要点 / 总结四类模块。 */
.ring-bg-original {
  background: rgb(var(--c-surface) / 0.95);
}
.ring-bg-keyword {
  background: color-mix(in srgb, rgb(var(--c-accent)) 32%, rgb(var(--c-surface)) 68%);
}
.ring-bg-bullet {
  background: color-mix(in srgb, rgb(var(--c-success)) 20%, rgb(var(--c-surface)) 80%);
}
.ring-bg-summary {
  background: color-mix(in srgb, rgb(var(--c-gold)) 16%, rgb(var(--c-surface)) 84%);
}

.ring-bubble-pre { opacity: 0; }
.ring-bubble-in {
  animation: ring-bubble-in 0.38s cubic-bezier(0.34, 1.4, 0.4, 1) both;
  animation-delay: var(--ring-delay, 0ms);
}
@keyframes ring-bubble-in {
  from { opacity: 0; transform: translateY(10px) scale(0.9); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

/* 选中脉冲：金光闪现渐隐，与静态双层辉光叠加（切换瞬间"亮一下"） */
.ring-sel-pulse::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 1rem;
  background: rgb(var(--c-gold) / 0.16);
  border: 2px solid rgb(var(--c-gold) / 0.85);
  pointer-events: none;
  animation: ring-sel-flash 0.6s ease-out forwards;
}
@keyframes ring-sel-flash {
  0% { opacity: 0; }
  22% { opacity: 1; }
  100% { opacity: 0; }
}
</style>
