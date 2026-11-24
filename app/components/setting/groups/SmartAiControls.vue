<script setup lang="ts">
/**
 * AI 子组的单项控件：从 SettingMain 的通用 v-else-if 分支链拆出，
 * 状态全部来自 ~/src/setting/smartState（搜索态下本组件可在任意分组中被挂载）。
 * 仅渲染设置项右侧控件，DOM 结构与分支顺序与拆分前保持一致。
 */
import { onBeforeUnmount, onMounted } from 'vue';
import { useI18n } from '~/composables/useI18n';
import type { SettingItem } from '~/src/setting/settingGroups';
import {
  ensureSmartSettingsLoaded,
  flushSmartPendingWrites,
  showHint,
  apiKey,
  aiKeyPlaintext,
  aiProvider,
  aiBaseUrl,
  aiModel,
  aiCustomConfig,
  aiCustomError,
  AI_PROVIDER_OPTIONS,
  selectAiProvider,
  applyCustomTemplate,
  aiTestState,
  testAiConnection,
  aiAnalysisMax,
} from '~/src/setting/smartState';

defineProps<{ item: SettingItem }>();

const { t } = useI18n();

onMounted(() => { void ensureSmartSettingsLoaded(); });
onBeforeUnmount(() => flushSmartPendingWrites());
</script>

<template>
  <!-- AI 连接测试：invoke Rust ai_test_connection（设计文档 §4.2） -->
  <template v-if="item.type === 'action' && item.id === 'ai_test'">
    <button type="button" class="btn-soft w-full"
            :disabled="aiTestState === 'testing'" @click="testAiConnection">
      {{ aiTestState === 'testing' ? t('setting.general.ai_testing') : t('setting.general.ai_test') }}
    </button>
  </template>
  <!-- template 包裹保持 v-else-if 链完整：API Key 输入 + 凭据库降级明文警示 -->
  <template v-else-if="item.type === 'input' && item.id === 'api_key'">
    <SettingInput
        v-model="apiKey"
        secret
        :placeholder="t('setting.general.api_key_placeholder')"
        @save="showHint(t('setting.general.api_key_saved'))"
    />
    <p v-if="aiKeyPlaintext" class="mt-1 text-[10px] leading-relaxed text-amber-600 dark:text-amber-400">
      {{ t('setting.general.api_key_plaintext_warn') }}
    </p>
  </template>
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'ai_base_url'"
      v-model="aiBaseUrl"
      :placeholder="t('setting.general.ai_base_url')"
      @save="showHint(t('setting.general.ai_base_url_saved'))"
  />
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'ai_model'"
      v-model="aiModel"
      :placeholder="t('setting.general.ai_model')"
      @save="showHint(t('setting.general.ai_model_saved'))"
  />
  <!-- AI 分析长度上限：Ctrl+B 分析的字数门槛，钳制 100–10000（设计见 .docs/smart-clip-ai-analysis.md） -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'ai_analysis_max'"
      v-model="aiAnalysisMax"
      :placeholder="t('setting.general.ai_analysis_max')"
      @save="showHint(t('setting.general.ai_analysis_max_saved'))"
  />
  <!-- AI 提供商：OpenAI 兼容（默认）/ Anthropic 原生 / 自定义 JSON（设计文档 §4.2） -->
  <template v-else-if="item.type === 'select' && item.id === 'ai_provider'">
    <UiSegmented
        :model-value="aiProvider"
        :options="AI_PROVIDER_OPTIONS"
        block
        :label="t('setting.general.ai_provider')"
        @update:model-value="selectAiProvider"
    />
    <!-- 自定义 JSON 模板编辑器：仅 custom 模式显示；结构校验通过才防抖落库 -->
    <div v-if="aiProvider === 'custom'" class="mt-3 rounded-xl border border-line bg-surface-field/40 p-3">
      <div class="mb-2 flex items-center justify-between gap-2">
        <span class="text-sm font-medium text-ink">{{ t('setting.general.ai_custom_config') }}</span>
        <button type="button" v-tip="t('setting.general.ai_custom_template_tip')"
                class="btn-soft shrink-0 whitespace-nowrap px-2 py-1 text-xs" @click="applyCustomTemplate">
          {{ t('setting.general.ai_custom_template') }}
        </button>
      </div>
      <textarea
          v-model="aiCustomConfig"
          rows="14"
          wrap="off"
          spellcheck="false"
          class="w-full resize-y overflow-x-auto rounded-lg border border-line bg-surface-field px-2 py-1 font-mono text-xs leading-relaxed text-ink"
          :placeholder="t('setting.general.ai_custom_placeholder')"
      ></textarea>
      <p v-if="aiCustomError" class="mt-1 text-xs text-danger">{{ aiCustomError }}</p>
      <p v-else class="mt-1 text-xs text-ink-faint">{{ t('setting.general.ai_custom_hint') }}</p>
    </div>
  </template>
</template>
