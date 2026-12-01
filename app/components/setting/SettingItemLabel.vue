<script setup lang="ts">
/**
 * 设置项标题行：统一「名称 + 搜索高亮 + 来源徽章 + 可选折叠箭头」的渲染。
 * 普通列表与搜索结果共用，避免 HighlightText 条件分支在模板里重复多份。
 */
import HighlightText from '~/components/mainpage/HighlightText.vue';

withDefaults(defineProps<{
  /** 已翻译的显示文案 */
  text: string;
  /** 搜索词：非空时对文案做命中高亮 */
  search?: string;
  /** 搜索态：开启高亮 */
  highlight?: boolean;
  /** 名称行本身可点击展开（如图片缓存操作区） */
  expandable?: boolean;
  /** 展开态：控制箭头旋转 */
  expanded?: boolean;
  /** 可展开时的悬停说明 */
  tip?: string;
  /** 搜索结果来源子分组徽章文案（已翻译） */
  badge?: string;
}>(), {
  search: '',
  highlight: false,
  expandable: false,
  expanded: false,
  tip: '',
  badge: '',
});

defineEmits<{ toggle: [] }>();
</script>

<template>
  <!-- 可展开：整行即点击区，箭头内联在名称前，不引入额外按钮盒撑高行距 -->
  <div
      v-if="expandable"
      class="flex cursor-pointer select-none items-center gap-1.5"
      :aria-expanded="expanded"
      v-tip="tip"
      @click="$emit('toggle')"
  >
    <svg
        class="size-3 shrink-0 text-ink-faint transition-transform duration-300 ease-soft"
        :class="expanded ? 'rotate-90' : ''"
        viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
    <div class="text-ink">
      <HighlightText v-if="highlight" :text="text" :highlight-string="search" :active="true" :advanced="false" />
      <template v-else>{{ text }}</template>
    </div>
  </div>
  <!-- 默认行：搜索态命中文字高亮；搜索结果项附来源子分组徽章 -->
  <div v-else class="flex flex-wrap items-center gap-2">
    <span class="text-ink">
      <HighlightText v-if="highlight" :text="text" :highlight-string="search" :active="true" :advanced="false" />
      <template v-else>{{ text }}</template>
    </span>
    <span
        v-if="badge"
        class="rounded-full border border-line px-1.5 py-0.5 text-[10px] leading-none text-ink-faint"
    >{{ badge }}</span>
  </div>
</template>
