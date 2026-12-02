<script setup lang="ts">
/**
 * 智能剪贴板专属块：模式分段控件 / 三个功能开关 / 自定义提取规则列表 / AI 缓存窗口。
 * 状态全部来自 ~/src/setting/smartState；模板与拆分前保持一致（仅根节点去掉分组 v-if）。
 */
import { ref } from 'vue';
import { useI18n } from '~/composables/useI18n';
import { useLongPressReorder } from '~/composables/useLongPressReorder';
import type { ExtractRule } from '~/src/entities';
import { persistExtractRules, MAX_EXTRACT_RULES } from '~/src/smart-clip/extractors';
import {
  smartMode,
  SMART_MODE_OPTIONS,
  selectSmartMode,
  localSplitEnabled,
  aiKeywordsEnabled,
  aiSummaryEnabled,
  onLocalSplitToggle,
  onAiKeywordsToggle,
  onSummaryToggle,
  aiKeywordsMin,
  aiKeywordsMax,
  advancedRulesOpen,
  rules,
  aiDisabledCount,
  aiCacheWindow,
  RULE_TYPE_OPTIONS,
  refreshSmartClipConfig,
  editingRuleId,
  ruleSummary,
  isRuleBroken,
  saveRule,
  addRule,
  removeRule,
  moveRule,
  showHint,
} from '~/src/setting/smartState';

const { t } = useI18n();

// 长按拖拽排序（与导航配置/设置分类同一套交互）：列表顺序 = 规则执行顺序
const ruleDraggingKey = ref<string | null>(null);
const ruleReorder = useLongPressReorder({
  container: '[data-rule-list]',
  items: '.rule-item',
  axis: 'y',
  onReorder: (from, to) => {
    const a = rules.value.findIndex((x) => x.id === from);
    const b = rules.value.findIndex((x) => x.id === to);
    if (a < 0 || b < 0) return;
    const list = [...rules.value];
    const [moved] = list.splice(a, 1);
    list.splice(b, 0, moved!);
    rules.value = list;
  },
  onDrop: () => {
    void persistExtractRules(rules.value);
    refreshSmartClipConfig();
  },
  onStateChange: (k) => { ruleDraggingKey.value = k; },
});

/** 行 pointerdown：仅从非交互元素启动长按拖拽（输入框/按钮保持原生行为） */
function onRulePointerDown(rule: ExtractRule, e: PointerEvent): void {
  const target = e.target as HTMLElement | null;
  if (target?.closest('input, textarea, select, button')) return;
  ruleReorder.pressStart(rule.id, e);
}

/** 行点击：展开/收起编辑；拖拽结束时的点击被抑制，避免误展开 */
function onRuleRowClick(rule: ExtractRule): void {
  if (ruleReorder.consumeDragged()) return;
  editingRuleId.value = editingRuleId.value === rule.id ? null : rule.id;
}
</script>

<template>
  <div class="mb-4 flex flex-col gap-4">
    <div class="glass-card rounded-2xl p-4 shadow-soft">
      <div class="mb-3 text-xs uppercase tracking-wide text-ink-faint">{{ t('smart.mode') }}</div>
      <UiSegmented
          :model-value="smartMode"
          :options="SMART_MODE_OPTIONS"
          block
          :label="t('smart.mode')"
          @update:model-value="selectSmartMode"
      />
    </div>

    <!-- 三个独立功能开关（设计文档 §23）：本地切分 / AI 分析关键字 / AI 总结。
         互斥约束：AI 关键字关闭时本地切分被置灰并强制关闭。 -->
    <div class="glass-card mt-4 rounded-2xl p-4 shadow-soft">
      <div class="mb-3 text-xs uppercase tracking-wide text-ink-faint">{{ t('smart.switches_section') }}</div>
      <div class="flex flex-col gap-3">
        <div class="flex items-center justify-between gap-4">
          <div class="min-w-0">
            <div class="text-ink">{{ t('smart.split_enabled') }}</div>
            <p v-if="!aiKeywordsEnabled" class="mt-0.5 text-[10px] leading-relaxed text-ink-faint">
              {{ t('smart.split_blocked') }}
            </p>
          </div>
          <UiToggleSwitch
              :model-value="localSplitEnabled"
              :disabled="!aiKeywordsEnabled"
              :disabled-tip="t('smart.split_blocked')"
              :tip-on="t('smart.split_tip_on')"
              :tip-off="t('smart.split_tip_off')"
              :label="t('smart.split_enabled')"
              @change="onLocalSplitToggle"
          />
        </div>
        <div class="flex items-center justify-between gap-4">
          <span class="text-ink">{{ t('smart.keywords_enabled') }}</span>
          <UiToggleSwitch
              :model-value="aiKeywordsEnabled"
              :tip-on="t('smart.keywords_tip_on')"
              :tip-off="t('smart.keywords_tip_off')"
              :label="t('smart.keywords_enabled')"
              @change="onAiKeywordsToggle"
          />
        </div>
        <div class="flex items-center justify-between gap-4">
          <span class="text-ink">{{ t('smart.summary_enabled') }}</span>
          <UiToggleSwitch
              :model-value="aiSummaryEnabled"
              :tip-on="t('smart.summary_tip_on')"
              :tip-off="t('smart.summary_tip_off')"
              :label="t('smart.summary_enabled')"
              @change="onSummaryToggle"
          />
        </div>
      </div>
      <div class="mt-3 flex items-center justify-between gap-3 border-t border-line pt-3">
        <span class="text-xs text-ink-soft">{{ t('smart.keywords_count') }}</span>
        <span class="flex items-center gap-2">
          <span class="w-16"><SettingInput v-model="aiKeywordsMin" :placeholder="t('smart.keywords_min')"
                                          @save="showHint(t('smart.keywords_saved'))" /></span>
          <span class="text-xs text-ink-faint">–</span>
          <span class="w-16"><SettingInput v-model="aiKeywordsMax" :placeholder="t('smart.keywords_max')"
                                          @save="showHint(t('smart.keywords_saved'))" /></span>
        </span>
      </div>
    </div>

    <!-- 自定义提取规则（高级）：默认折叠，不配置即用内置切分器。
         原「方案 / 提取器」两级编辑区已下线（见设计文档 §14.3）：普通用户无需触碰。 -->
    <div class="glass-card mt-4 rounded-2xl p-4 shadow-soft">
      <button type="button" class="flex w-full items-center justify-between gap-2 text-left"
              :aria-expanded="advancedRulesOpen"
              @click="advancedRulesOpen = !advancedRulesOpen">
        <span class="text-xs uppercase tracking-wide text-ink-faint">{{ t('smart.rules_section') }}</span>
        <span class="flex items-center gap-2">
          <span v-if="rules.length > 0"
                class="rounded-full border border-line px-1.5 py-0.5 text-[10px] leading-none text-ink-faint">{{ rules.length }}</span>
          <svg class="size-3 shrink-0 text-ink-faint transition-transform duration-300 ease-soft"
               :class="advancedRulesOpen ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 18 6-6-6-6" />
          </svg>
        </span>
      </button>

      <!-- 迁移提示放在折叠区外：自定义 AI 提取器失效的用户进设置页即可看到 -->
      <p v-if="aiDisabledCount > 0" class="mt-2 text-[10px] leading-relaxed text-gold">
        {{ t('smart.ai_extractors_disabled', { n: String(aiDisabledCount) }) }}
      </p>

      <div class="collapse-wrap" :class="{ 'is-open': advancedRulesOpen }">
        <div>
          <div class="pt-3">
            <p class="mb-1.5 text-[10px] leading-relaxed text-ink-faint">{{ t('smart.rules_hint') }}</p>

            <p v-if="rules.length === 0" class="mb-2 text-xs text-ink-faint">{{ t('smart.rules_empty') }}</p>
            <!-- 长按拖动排序（与导航配置同一套交互）：列表顺序 = 规则执行顺序 -->
            <TransitionGroup name="reorder-list" tag="div" data-rule-list>
              <div v-for="(rule, index) in rules" :key="rule.id"
                   class="rule-item mb-2 cursor-pointer rounded-xl border bg-surface-field/40 p-2 transition-all duration-200 ease-soft"
                   :class="[
                     isRuleBroken(rule) ? 'border-danger/60' : 'border-line',
                     ruleDraggingKey === rule.id ? 'cursor-grabbing opacity-50 scale-[0.98] shadow-float' : '',
                   ]"
                   :data-reorder-key="rule.id"
                   @pointerdown="onRulePointerDown(rule, $event)">
                <div class="flex items-center gap-2">
                  <svg class="h-4 w-4 shrink-0 cursor-grab text-ink-faint/70" viewBox="0 0 24 24" fill="none"
                       stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M8 9h.01M8 15h.01M16 9h.01M16 15h.01M12 9h.01M12 15h.01" />
                    <circle cx="8" cy="9" r="0.1" /><circle cx="8" cy="15" r="0.1" />
                    <circle cx="12" cy="9" r="0.1" /><circle cx="12" cy="15" r="0.1" />
                    <circle cx="16" cy="9" r="0.1" /><circle cx="16" cy="15" r="0.1" />
                  </svg>
                  <div class="min-w-0 flex-1 cursor-pointer" @click="onRuleRowClick(rule)">
                    <div class="truncate text-xs text-ink">{{ rule.name }}</div>
                    <div class="truncate text-[10px] text-ink-faint">{{ ruleSummary(rule) }}</div>
                  </div>
                  <div class="flex shrink-0 flex-col leading-none">
                    <button type="button" class="text-ink-faint transition-all duration-200 ease-soft hover:text-gold disabled:opacity-30 active:scale-90"
                            :disabled="index === 0" :title="t('common.move_up')"
                            @click="moveRule(index, -1)">
                      <svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                           stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6" /></svg>
                    </button>
                    <button type="button" class="text-ink-faint transition-all duration-200 ease-soft hover:text-gold disabled:opacity-30 active:scale-90"
                            :disabled="index === rules.length - 1" :title="t('common.move_down')"
                            @click="moveRule(index, 1)">
                      <svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                           stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6" /></svg>
                    </button>
                  </div>
                  <UiToggleSwitch :model-value="rule.enabled === 1" :label="''"
                                  @update:model-value="(v: boolean) => { rule.enabled = v ? 1 : 0; saveRule(rule); }" />
                  <button type="button" class="btn-soft shrink-0 px-2 py-0.5 text-xs"
                          @click="editingRuleId = editingRuleId === rule.id ? null : rule.id">
                    {{ editingRuleId === rule.id ? t('smart.collapse') : t('common.edit') }}
                  </button>
                  <button type="button" class="text-ink-faint transition-all duration-200 ease-soft hover:text-danger active:scale-90"
                          @click="removeRule(rule)">✕</button>
                </div>
                <div class="collapse-wrap" :class="{ 'is-open': editingRuleId === rule.id }">
                  <div>
                    <div class="pt-2">
                      <input v-model="rule.name" class="mb-1.5 w-full rounded-lg border border-line bg-surface-field px-2 py-1 text-xs text-ink"
                             :placeholder="t('smart.extractor_name_ph')" @change="saveRule(rule)" />
                      <div class="mb-1.5">
                        <UiSegmented :model-value="rule.type" :options="RULE_TYPE_OPTIONS"
                                     :label="t('smart.extractor_method')"
                                     @update:model-value="(v: string) => { rule.type = v as ExtractRule['type']; saveRule(rule); }" />
                      </div>
                      <textarea v-model="rule.expression" rows="5"
                                class="w-full rounded-lg border border-line bg-surface-field px-2 py-1 font-mono text-xs leading-relaxed text-ink"
                                :placeholder="rule.type === 'separator' ? t('smart.extractor_separator_ph') : t('smart.extractor_regex_ph')"
                                @change="saveRule(rule)"></textarea>
                      <p v-if="isRuleBroken(rule)" class="mt-1 text-[10px] text-danger">{{ t('smart.rule_broken') }}</p>
                    </div>
                  </div>
                </div>
              </div>
            </TransitionGroup>

            <div class="mt-2 flex items-center justify-between gap-2">
              <button type="button" class="btn-soft px-2 py-0.5 text-xs"
                      :disabled="rules.length >= MAX_EXTRACT_RULES" @click="addRule">
                {{ t('smart.add_extractor') }}
              </button>
              <span class="text-[10px] text-ink-faint">{{ t('smart.rules_limit', { n: String(MAX_EXTRACT_RULES) }) }}</span>
            </div>
            <div class="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2">
              <span class="text-[10px] text-ink-faint">{{ t('smart.ai_cache_window') }}</span>
              <input v-model="aiCacheWindow"
                     class="w-24 rounded-lg border border-line bg-surface-field px-2 py-1 text-right text-xs tabular-nums text-ink" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
