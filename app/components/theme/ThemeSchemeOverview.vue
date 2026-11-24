<script setup lang="ts">
/**
 * 内置配色只读概览（跟随系统/米色/浅色/深色档）
 *
 * 分段控件选到内置档时展示当前档位的真实预览与色板；
 * 配色来自 <html data-scheme> 的 CSS 变量（RGB 通道组），转 hex 后
 * 喂给 ThemePreview 渲染——与实际界面严格同源，不重复维护一份令牌表。
 * 「自定义」档由 ThemeManager 接管，本组件不渲染。
 */
import { computed, ref, watch, nextTick, onMounted } from 'vue';
import type { ResolvedThemeTokens } from '~/src/theme/themeModel';
import type { ColorScheme, ColorSchemeMode } from '~/composables/useColorScheme';
import { useI18n } from '~/composables/useI18n';
import ThemePreview from '~/components/theme/ThemePreview.vue';

const props = defineProps<{
  /** 分段控件档位（含 system） */
  mode: ColorSchemeMode;
  /** 实际渲染配色（system 已按系统深浅解析） */
  scheme: ColorScheme;
}>();

const { t } = useI18n();

/** CSS 变量的 RGB 通道组（"r g b"）转 #rrggbb；解析失败兜底黑色 */
function cssChannelsToHex(name: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const parts = raw.split(/\s+/).map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return '#000000';
  }
  return `#${parts.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
}

/** 从文档变量读出 ThemePreview 需要的令牌子集 */
function readTokens(): ResolvedThemeTokens {
  const pick = (name: string) => cssChannelsToHex(name);
  return {
    primary: pick('--c-primary'),
    surface: pick('--c-surface'),
    surfaceField: pick('--c-surface-field'),
    line: pick('--c-line'),
    accent: pick('--c-gold'),
    accentSoft: pick('--c-gold-soft'),
    onAccent: pick('--c-on-gold'),
    ink: pick('--c-ink'),
    inkSoft: pick('--c-ink-soft'),
    inkFaint: pick('--c-ink-faint'),
    secondary: pick('--c-secondary'),
    danger: pick('--c-danger'),
    success: pick('--c-success'),
  } as ResolvedThemeTokens;
}

// 档位变化（含 system 下系统深浅切换 → resolvedScheme 变化）→
// 等下个 tick（data-scheme 已更新）再读变量，预览即时跟随
const tokens = ref<ResolvedThemeTokens | null>(null);
watch(
    () => [props.scheme, props.mode],
    () => nextTick(() => { tokens.value = readTokens(); }),
    { immediate: true, flush: 'post' },
);
onMounted(() => { tokens.value = readTokens(); });

const title = computed(() => t(`color_scheme.${props.mode}`));
const desc = computed(() =>
  props.mode === 'system'
    ? t('theme.scheme_desc_system')
    : t(`theme.scheme_desc_${props.scheme}`),
);

const swatches = computed(() =>
  tokens.value
    ? [
        { label: t('theme.anchor_bg'), color: tokens.value.primary },
        { label: t('theme.swatch_surface'), color: tokens.value.surface },
        { label: t('theme.anchor_accent'), color: tokens.value.accent },
        { label: t('theme.anchor_ink'), color: tokens.value.ink },
      ]
    : [],
);
</script>

<template>
  <div class="space-y-5">
    <!-- 档位说明 -->
    <section>
      <h3 class="text-sm text-ink">{{ title }}</h3>
      <p class="mt-1 text-xs leading-relaxed text-ink-soft">{{ desc }}</p>
    </section>

    <!-- 当前配色真实预览 + 核心色板 -->
    <section v-if="tokens">
      <div class="mb-1.5 text-xs text-ink-soft">{{ t('theme.preview_label') }}</div>
      <ThemePreview :tokens="tokens" />

      <div class="mt-2 flex flex-wrap gap-2">
        <span
            v-for="swatch in swatches"
            :key="swatch.label"
            class="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface-field px-2.5 py-1 text-[11px] text-ink-soft"
        >
          <span
              class="h-3 w-3 rounded-full border border-black/10"
              :style="{ backgroundColor: swatch.color }"
          ></span>
          {{ swatch.label }}
          <span class="font-mono uppercase tabular-nums text-ink-faint">{{ swatch.color }}</span>
        </span>
      </div>
    </section>

    <p class="text-xs text-ink-faint">{{ t('theme.builtin_hint') }}</p>
  </div>
</template>
