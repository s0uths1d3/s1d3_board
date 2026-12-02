<script setup lang="ts">
/**
 * 自定义主题面板（设置 → 外观内嵌）
 *
 * 只暴露三个锚点（底色/主色/文字色），其余令牌由 themeModel 自动派生；
 * 文字与主色按 WCAG 自动修正明度，修不动的组合阻止应用。
 * 当前配色可直接应用，也可命名保存为模板；快捷起点只读入锚点，不落库。
 */
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import UiColorPicker from '~/components/ui/UiColorPicker.vue';
import ThemePreview from '~/components/theme/ThemePreview.vue';
import DeleteConfirm from '~/components/common/DeleteConfirm.vue';
import { WORKING_THEME_ID, useTheme } from '~/composables/useTheme';
import { useI18n } from '~/composables/useI18n';
import { notifyIsland, type IslandKind } from '~/composables/useCopyIsland';
import {
  anchorContrasts,
  anchorsFromTheme,
  buildAnchorTokens,
  DEFAULT_THEME_ANCHORS,
  deriveTokens,
  enforceAnchorReadability,
  suggestInkFromAccent,
  type ThemeAnchors,
  type ThemeDefinition,
} from '~/src/theme/themeModel';
import { THEME_ANCHOR_PRESETS } from '~/src/theme/themePresets';
import { MAX_THEMES } from '~/src/theme/themeValidation';
import { darken, isValidHex, lighten, normalizeHex } from '~/src/theme/colorUtils';

const { t } = useI18n();

const {
  themes,
  activeId,
  activeTheme,
  customActive,
  ready,
  applyAnchors,
  saveTemplate,
  activateTheme,
  deleteTheme,
} = useTheme();

const draft = reactive<ThemeAnchors>({ ...DEFAULT_THEME_ANCHORS });
/**
 * 文字色是否已被手动指定：未手动时随底色/主色自动建议（取点缀色中对比度最合适的明度），
 * 手动改过之后以手动值为准，不再被自动建议覆盖。
 */
const inkManual = ref(false);
const templateName = ref('');
const activeField = ref<keyof ThemeAnchors | ''>('');
/** 待删除模板：非空时显示删除确认框 */
const pendingDelete = ref<ThemeDefinition | null>(null);
let loadedId = '';

const anchorFields = computed(() => [
  { key: 'bg' as const, label: t('theme.anchor_bg') },
  { key: 'accent' as const, label: t('theme.anchor_accent') },
  { key: 'ink' as const, label: t('theme.anchor_ink') },
]);

const activeColor = computed({
  get: () => (activeField.value ? draft[activeField.value] : ''),
  set: (v: string) => {
    if (!activeField.value) return;
    draft[activeField.value] = v;
    // 取色器改文字色同样视为手动指定，避免随后被自动建议覆盖
    if (activeField.value === 'ink') inkManual.value = true;
    liveEditing.value = true;
  },
});

const anchorPalette = [
  // 中性 / 底色系
  '#f7f3ec', '#f3ede1', '#e9efe3', '#edf1f8', '#ffffff', '#e3e6ea', '#d4c9b8', '#c9b28c',
  // 暖色系
  '#c4442b', '#b05c5c', '#c9772e', '#8a5a2b', '#a3822f',
  // 绿 / 青 / 蓝
  '#6f8a55', '#2f5d3a', '#2c7a7b', '#33518f', '#4a5fa5',
  // 紫 / 粉 / 墨
  '#6d2196', '#8a4b7c', '#1e1b16',
];

const hexValid = computed(() => isValidHex(draft.bg) && isValidHex(draft.accent) && isValidHex(draft.ink));
/** 自动建议的文字色：以点缀色为底，选与底色/卡片面对比度达标且最接近原色的明度 */
const suggestedInk = computed(() => suggestInkFromAccent({ bg: draft.bg, accent: draft.accent }, 'light'));
const readable = computed(() => enforceAnchorReadability(draft, 'light'));
const previewTokens = computed(() =>
  deriveTokens(buildAnchorTokens(readable.value.anchors, 'light'), 'light'),
);
const ratios = computed(() => anchorContrasts(previewTokens.value));
const chips = computed(() => [
  { key: 'body', label: t('theme.contrast_body'), ratio: ratios.value.body, pass: ratios.value.body >= 4.5, color: previewTokens.value.ink },
  { key: 'secondary', label: t('theme.contrast_secondary'), ratio: ratios.value.secondary, pass: ratios.value.secondary >= 4.5, color: previewTokens.value.inkSoft },
  { key: 'button', label: t('theme.contrast_button'), ratio: ratios.value.button, pass: ratios.value.button >= 4.5, color: previewTokens.value.accent },
]);
const canApply = computed(() => hexValid.value && readable.value.ok);
const corrected = computed(() => readable.value.correctedText || readable.value.correctedAccent);

/**
 * 编辑时实时应用到全窗口（防抖）：自定义主题生效期间改锚点，
 * 全局文字/控件立即跟随，不必先点「应用」才能看到效果。
 * 只作用于已启用的自定义主题，避免在其它配色下误切到 custom。
 */
const liveEditing = ref(false);
let liveTimer: ReturnType<typeof setTimeout> | null = null;
watch(readable, () => {
  if (!liveEditing.value || !customActive.value || !canApply.value) return;
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    liveTimer = null;
    // 先标记为当前工作主题，避免 activeTheme 更新后回读草稿造成抖动
    loadedId = WORKING_THEME_ID;
    void applyAnchors({ ...readable.value.anchors });
  }, 300);
}, { deep: true });
onBeforeUnmount(() => {
  if (liveTimer) clearTimeout(liveTimer);
});

const quickStarts = computed(() =>
  THEME_ANCHOR_PRESETS.map((preset) => ({
    ...preset,
    swatches: [
      darken(preset.anchors.bg, 0.62),
      preset.anchors.accent,
      lighten(preset.anchors.bg, 0.55),
    ],
  })),
);

/**
 * 载入锚点时判定文字色来源：与自动建议一致 → 继续自动跟随；
 * 仍是历史默认墨色（从未手动调过文字色）→ 也按自动处理，改用当前配色的点缀色；
 * 其余值 → 视为手动指定，原样保留。
 */
function syncInkManual(anchors: ThemeAnchors): void {
  const ink = normalizeHex(anchors.ink);
  const suggestion = normalizeHex(suggestInkFromAccent(anchors, 'light'));
  const legacyDefault = normalizeHex(DEFAULT_THEME_ANCHORS.ink);
  inkManual.value = !!ink && ink !== suggestion && ink !== legacyDefault;
}

// 启用中的主题变化时读回锚点；同一 ID 内的草稿编辑不被覆盖
watch([ready, activeTheme], () => {
  if (!ready.value) return;
  const theme = activeTheme.value;
  const id = theme?.id ?? '';
  if (id === loadedId) return;
  loadedId = id;
  const anchors = theme ? anchorsFromTheme(theme, 'light') : { ...DEFAULT_THEME_ANCHORS };
  draft.bg = anchors.bg;
  draft.accent = anchors.accent;
  if (theme) {
    syncInkManual(anchors);
    draft.ink = inkManual.value ? anchors.ink : suggestInkFromAccent(anchors, 'light');
  } else {
    // 新草稿：文字色默认取当前配色下最合适的点缀色明度
    inkManual.value = false;
    draft.ink = suggestInkFromAccent(anchors, 'light');
  }
  // 外部切换主题（应用模板 / 跨窗口同步）不算编辑，避免自动写回工作主题
  liveEditing.value = false;
}, { immediate: true });

// 底色/主色变化：未手动指定文字色时自动跟随建议值（输入到一半的非法色值不参与）
watch([() => draft.bg, () => draft.accent], () => {
  if (inkManual.value) return;
  if (!isValidHex(draft.bg) || !isValidHex(draft.accent)) return;
  draft.ink = suggestedInk.value;
});

/** 手动编辑锚点输入框：文字色一旦手改即锁定为手动值 */
function onAnchorInput(key: keyof ThemeAnchors): void {
  liveEditing.value = true;
  if (key === 'ink') inkManual.value = true;
}

/** 操作反馈 → 灵动岛（屏幕顶部全局胶囊），与应用其余反馈通道一致 */
function notify(text: string, kind: IslandKind = 'success'): void {
  notifyIsland({ kind, text });
}

/** 模板行的三色小样：底色 / 主色 / 文字色 */
function themeSwatches(theme: ThemeDefinition): string[] {
  const anchors = anchorsFromTheme(theme, 'light');
  return [anchors.bg, anchors.accent, anchors.ink];
}

function togglePicker(key: keyof ThemeAnchors): void {
  activeField.value = activeField.value === key ? '' : key;
}

/** 输入到一半的非法 hex 不污染色块 */
function anchorSwatch(key: keyof ThemeAnchors): string {
  return normalizeHex(draft[key]) ?? 'transparent';
}

function onQuickStart(anchors: ThemeAnchors): void {
  draft.bg = anchors.bg;
  draft.accent = anchors.accent;
  draft.ink = anchors.ink;
  // 快捷起点自带文字色：视为已手动指定，后续改主色不再自动覆盖
  syncInkManual(anchors);
  liveEditing.value = true;
  activeField.value = '';
  notify(t('theme.quick_start_loaded'));
}

async function onApply(): Promise<void> {
  if (!canApply.value) {
    notify(t('theme.apply_blocked'), 'error');
    return;
  }
  const anchors = { ...readable.value.anchors };
  draft.bg = anchors.bg;
  draft.accent = anchors.accent;
  draft.ink = anchors.ink;
  // 手动点「应用」时取消待执行的实时应用，避免重复写入
  if (liveTimer) {
    clearTimeout(liveTimer);
    liveTimer = null;
  }
  liveEditing.value = false;
  await applyAnchors(anchors);
  loadedId = WORKING_THEME_ID;
  notify(t('theme.apply_done'));
}

async function onSaveTemplate(): Promise<void> {
  if (!canApply.value) {
    notify(t('theme.apply_blocked'), 'error');
    return;
  }
  if (!templateName.value.trim()) {
    notify(t('theme.name_required'), 'error');
    return;
  }
  const result = await saveTemplate(templateName.value, readable.value.anchors);
  if (result === 'limit') {
    notify(t('theme.limit_reached'), 'error');
    return;
  }
  templateName.value = '';
  notify(result === 'updated' ? t('theme.template_overwritten') : t('theme.template_saved'));
}

async function onApplyTemplate(id: string): Promise<void> {
  const ok = await activateTheme(id);
  notify(ok ? t('theme.activated') : t('theme.activate_failed'), ok ? 'success' : 'error');
}

/** 点击右上角删除图标：先弹确认框，用户确认后才真正删除 */
function onDeleteTemplate(theme: ThemeDefinition): void {
  pendingDelete.value = theme;
}

async function confirmDelete(): Promise<void> {
  const theme = pendingDelete.value;
  pendingDelete.value = null;
  if (!theme) return;
  const ok = await deleteTheme(theme.id);
  notify(ok ? t('theme.deleted') : t('theme.delete_failed'), ok ? 'success' : 'error');
}
</script>

<template>
  <div class="space-y-5">
    <!-- 自定义主题：三个锚点 -->
    <section>
      <h3 class="text-sm text-ink">{{ t('theme.custom_title') }}</h3>
      <p class="mt-1 text-xs leading-relaxed text-ink-soft">{{ t('theme.custom_desc') }}</p>

      <div class="mt-3 grid grid-cols-3 gap-3">
        <div v-for="field in anchorFields" :key="field.key" class="min-w-0">
          <div class="mb-1.5 text-[11px] text-ink-soft">{{ field.label }}</div>
          <div class="flex items-center gap-2 rounded-xl border border-line bg-surface-field px-2.5 py-2 shadow-xs transition-colors focus-within:border-gold/60">
            <button
                type="button"
                class="h-5 w-5 shrink-0 rounded-md border border-black/10 shadow-xs"
                :style="{ backgroundColor: anchorSwatch(field.key) }"
                :aria-label="field.label"
                @click="togglePicker(field.key)"
            />
            <input
                v-model="draft[field.key]"
                maxlength="7"
                spellcheck="false"
                class="min-w-0 flex-1 bg-transparent font-mono text-[11px] uppercase tracking-wide text-ink focus:outline-hidden"
                @input="onAnchorInput(field.key)"
            />
            <button
                type="button"
                class="shrink-0 text-ink-faint transition-all duration-200 ease-soft hover:text-gold active:scale-90"
                :title="t('theme.pick_color')"
                @click="togglePicker(field.key)"
            >
              <svg class="ico ico-tag h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="m2 22 1-1h3l9-9" />
                <path d="M3 21v-3l9-9" />
                <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <div v-if="activeField" class="mt-2 rounded-xl border border-gold/30 bg-surface-field/70 p-2 shadow-xs">
        <UiColorPicker v-model="activeColor" :presets="anchorPalette" />
      </div>
    </section>

    <!-- 预览 + 对比度 + 应用 -->
    <section>
      <div class="mb-1.5 text-xs text-ink-soft">{{ t('theme.preview_label') }}</div>
      <ThemePreview :tokens="previewTokens" />

      <p v-if="corrected" class="mt-1.5 text-[11px] text-ink-faint">{{ t('theme.auto_corrected') }}</p>
      <p v-if="!readable.ok" class="mt-1.5 text-[11px] text-danger">{{ t('theme.apply_blocked') }}</p>

      <!-- 对比度徽章与应用按钮同行：徽章居左，应用按钮居右 -->
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <span
              v-for="chip in chips"
              :key="chip.key"
              class="inline-flex items-center gap-1 rounded-full border border-dashed px-2 py-0.5 text-[11px] tabular-nums"
              :class="chip.pass ? 'border-line text-ink-soft' : 'border-danger/60 text-danger'"
          >
            <span class="h-1.5 w-1.5 rounded-full" :style="{ backgroundColor: chip.color }" />
            {{ chip.label }} {{ chip.ratio.toFixed(2) }}:1
          </span>
        </div>
        <button
            type="button"
            class="rounded-xl px-4 py-2 text-xs font-medium shadow-soft transition-all duration-300 ease-soft hover:-translate-y-0.5 hover:shadow-float disabled:translate-y-0 disabled:opacity-40 disabled:shadow-none"
            :style="{ backgroundColor: previewTokens.accent, color: previewTokens.onAccent }"
            :disabled="!canApply"
            @click="onApply"
        >
          {{ t('theme.apply') }}
        </button>
      </div>
    </section>

    <!-- 快捷起点：预览区下方，读入锚点后可回看上方预览微调 -->
    <section class="border-t border-accent pt-4">
      <h3 class="text-sm text-ink">{{ t('theme.quick_start') }}</h3>
      <p class="mt-1 text-xs text-ink-faint">{{ t('theme.quick_start_hint') }}</p>
      <div class="mt-2 flex flex-wrap gap-2">
        <button
            v-for="preset in quickStarts"
            :key="preset.id"
            type="button"
            class="flex items-center gap-2 rounded-xl border border-line bg-surface-field px-2.5 py-2 text-xs text-ink shadow-xs transition-all duration-300 ease-soft hover:-translate-y-0.5 hover:border-gold/50 hover:shadow-float"
            @click="onQuickStart(preset.anchors)"
        >
          <span class="flex overflow-hidden rounded border border-black/10">
            <span
                v-for="(color, ci) in preset.swatches"
                :key="ci"
                class="h-3.5 w-2.5"
                :style="{ backgroundColor: color }"
            />
          </span>
          {{ t(`theme.anchor_presets.${preset.id}`) }}
        </button>
      </div>
    </section>

    <!-- 我的模板 -->
    <section class="border-t border-accent pt-4">
      <div class="flex items-center justify-between gap-3">
        <h3 class="text-sm text-ink">{{ t('theme.my_templates') }}</h3>
        <span class="text-[11px] tabular-nums text-ink-faint">{{ themes.length }} / {{ MAX_THEMES }}</span>
      </div>
      <p v-if="!themes.length" class="mt-1 text-xs leading-relaxed text-ink-faint">
        {{ t('theme.templates_hint_empty') }}
      </p>
      <ul v-else class="mt-2 space-y-1">
        <li
            v-for="theme in themes"
            :key="theme.id"
            class="group relative flex items-center gap-2 rounded-xl border px-2.5 py-2 transition-colors"
            :class="customActive && activeId === theme.id ? 'border-gold/60 bg-gold/10' : 'border-line hover:border-gold/30'"
        >
          <span class="flex shrink-0 overflow-hidden rounded border border-black/10">
            <span
                v-for="(color, ci) in themeSwatches(theme)"
                :key="ci"
                class="h-3.5 w-2.5"
                :style="{ backgroundColor: color }"
            />
          </span>
          <span class="min-w-0 flex-1 truncate text-xs font-medium text-ink">{{ theme.name }}</span>
          <button
              type="button"
              class="mr-5 shrink-0 text-[11px] font-medium text-gold disabled:opacity-40"
              :disabled="customActive && activeId === theme.id"
              @click="onApplyTemplate(theme.id)"
          >{{ t('theme.apply') }}</button>
          <!-- 删除：hover 行时右上角浮现垃圾桶图标，点击弹确认框 -->
          <button
              type="button"
              class="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-md text-ink-faint opacity-0 transition-all duration-200 ease-soft hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 active:scale-90"
              v-tip="t('theme.delete')"
              @click="onDeleteTemplate(theme)"
          >
            <svg class="ico ico-trash h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 6h18" />
              <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
            </svg>
          </button>
        </li>
      </ul>

      <div class="mt-2 flex flex-wrap items-center gap-2">
        <input
            v-model="templateName"
            maxlength="24"
            spellcheck="false"
            :placeholder="t('theme.template_name_placeholder')"
            class="min-w-40 flex-1 rounded-xl border border-line bg-surface-field px-2.5 py-2 text-xs text-ink shadow-xs transition-colors focus:border-gold/60 focus:outline-hidden"
            @keyup.enter="onSaveTemplate"
        />
        <button type="button" class="btn-soft px-3 py-2 text-xs" @click="onSaveTemplate">
          {{ t('theme.save_template') }}
        </button>
        <span class="text-[11px] text-ink-faint">{{ t('theme.same_name_overwrite') }}</span>
      </div>
    </section>

    <!-- 删除模板确认框：视口居中浮动模态，Enter 确认 / Esc 取消 -->
    <DeleteConfirm
        :visible="!!pendingDelete"
        :message="t('theme.delete_confirm_msg', { name: pendingDelete?.name ?? '' })"
        @confirm="confirmDelete"
        @cancel="pendingDelete = null"
    />
  </div>
</template>
