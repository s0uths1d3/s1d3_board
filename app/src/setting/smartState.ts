/**
 * 智能剪贴板分组（智能 + AI 子组）的共享状态（模块级单例）。
 * 设置搜索会把 AI 子组的设置项渲染到「搜索结果虚拟分组」里，单项控件可能在任意分组
 * 激活时被挂载；状态不能放在「按分组只挂载一次」的父组件中。这里统一持有智能分组
 * 与 AI 通道配置的绑定值、持久化 watch、提取规则 CRUD 与异步加载入口。
 */
import { computed, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import dbService from '~/src/db/dbService';
import type { ExtractRule } from '~/src/entities';
import type { SmartClipMode } from '~/src/smart-clip/types';
import { updateSmartClipConfig } from '~/src/smart-clip/smartClip';
import {
  loadExtractRules, persistExtractRules, createExtractRule,
  isExtractRuleValid, MAX_EXTRACT_RULES,
} from '~/src/smart-clip/extractors';
import { clampAnalysisMaxChars } from '~/src/smart-clip/analyzer';
import { clampKeywordsMax, clampKeywordsMin, KEYWORDS_MAX_DEFAULT, KEYWORDS_MIN_DEFAULT } from '~/src/smart-clip/analysis';
import { AI_CUSTOM_TEMPLATE, loadAiApiKey, migrateAiApiKey, storeAiApiKey } from '~/src/smart-clip/aiClient';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import { briefAiError, parseAiError } from '~/utils/aiError';

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

/** 实时保存：文本输入加 400ms 防抖——逐字符输入不打扰，停顿后统一落库 */
const pendingWrites = new Map<string, { timer: ReturnType<typeof setTimeout>; write: () => Promise<void> }>();
function debouncePersist(key: string, write: () => Promise<void>, delay = 400) {
  const pending = pendingWrites.get(key);
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    pendingWrites.delete(key);
    void write();
  }, delay);
  pendingWrites.set(key, { timer, write });
}
/** 立即执行所有未落库的防抖写入（切语言 reload / 组件卸载前调用） */
export function flushSmartPendingWrites(): void {
  for (const { timer, write } of pendingWrites.values()) {
    clearTimeout(timer);
    void write().catch(() => {});
  }
  pendingWrites.clear();
}

/** AI 子组的全部设置项 id：SettingMain 用它把 6 条分支收敛为单一组件 */
export const SMART_AI_ITEM_IDS: ReadonlySet<string> = new Set([
  'ai_provider', 'ai_base_url', 'ai_model', 'ai_test', 'api_key', 'ai_analysis_max',
]);

export function isSmartAiItemId(id: string): boolean {
  return SMART_AI_ITEM_IDS.has(id);
}

// ===== API Key（系统凭据库存放；凭据库不可用时降级 KV 明文并警示） =====
const apiKey = ref('');
/** 系统凭据库不可用警示：API Key 降级为 KV 明文存储时置真（输入框下方常驻警示） */
const aiKeyPlaintext = ref(false);
watch(apiKey, async (val) => {
  debouncePersist('api_key', async () => {
    if ((await storeAiApiKey(val ?? '')) === 'plaintext') {
      aiKeyPlaintext.value = true;
      showHint(t('setting.general.api_key_plaintext_fallback'), 'error');
    } else {
      aiKeyPlaintext.value = false;
    }
  });
});

// ===== AI 通道配置（设计文档 §4.2）：提供商 / 地址 / 模型 + 连接测试 =====
// custom = 自定义 JSON 模板（path/headers/body/responsePath，支持 {{model}}/{{apiKey}}/{{system}}/{{content}} 占位符），
// 模板内容与 SSE 流式解析在 Rust 侧（ai.rs），前端只做编辑、校验与落库
type AiProviderKind = 'openai-compat' | 'anthropic' | 'custom';
const aiProvider = ref<AiProviderKind>('openai-compat');
const aiBaseUrl = ref('');
const aiModel = ref('');
const aiCustomConfig = ref('');
const aiCustomError = ref('');
const aiTestState = ref<'idle' | 'testing' | 'ok' | 'fail'>('idle');
const aiTestLatency = ref(0);
/** 时延分档着色：≤300ms 绿（畅通）/ ≤1000ms 金（一般）/ 更高红（偏慢） */
const aiTestLatencyClass = computed(() => {
  if (aiTestState.value !== 'ok') return '';
  return aiTestLatency.value <= 300 ? 'text-success'
    : aiTestLatency.value <= 1000 ? 'text-gold'
      : 'text-danger';
});
const aiTestError = ref('');
const AI_PROVIDER_OPTIONS = computed(() => [
  { value: 'openai-compat' as const, label: t('setting.general.ai_provider_openai') },
  { value: 'anthropic' as const, label: t('setting.general.ai_provider_anthropic') },
  { value: 'custom' as const, label: t('setting.general.ai_provider_custom') },
]);
function selectAiProvider(v: string) {
  aiProvider.value = v as AiProviderKind;
  const opt = AI_PROVIDER_OPTIONS.value.find(o => o.value === v);
  showHint(t('setting.general.ai_provider_saved', { name: opt?.label ?? v }));
}
watch(aiProvider, (val) => {
  debouncePersist('ai_provider', () => dbService.setKeyValue('ai_provider', val));
});
watch(aiBaseUrl, (val) => {
  debouncePersist('ai_base_url', () => dbService.setKeyValue('ai_base_url', val ?? ''));
});
watch(aiModel, (val) => {
  debouncePersist('ai_model', () => dbService.setKeyValue('ai_model', val ?? ''));
});

// ===== AI 分析长度上限（.docs/smart-clip-ai-analysis.md）：钳制 100–10000，非法回落 1000 =====
const aiAnalysisMax = ref('');
watch(aiAnalysisMax, (val) => {
  debouncePersist('ai_analysis_max_chars', () =>
    dbService.setKeyValue('ai_analysis_max_chars', String(clampAnalysisMaxChars(val))));
});

// ===== 三个独立功能开关（设计文档 §23）：本地切分 / AI 关键字 / AI 总结 =====
// 本地切分与 AI 关键字互斥：关键字关闭时本地切分被强制关闭（开关置灰，需先开关键字）
const aiKeywordsEnabled = ref(true);
const aiSummaryEnabled = ref(true);
const localSplitEnabled = ref(true);

/** 开关即时落库：planAnalysis / smartClip 每次 Ctrl+B 读取，无需等防抖 */
async function onAiKeywordsToggle(val: boolean) {
  aiKeywordsEnabled.value = val;
  await dbService.setKeyValue('ai_keywords_enabled', val ? '1' : '0');
  if (!val && localSplitEnabled.value) {
    // 互斥约束：AI 关键字关闭 → 本地切分同步关闭并落库（避免下次启动恢复成非法组合）
    localSplitEnabled.value = false;
    await dbService.setKeyValue('local_split_enabled', '0');
    refreshSmartClipConfig();
    showHint(t('smart.keywords_off_split_off'));
    return;
  }
  refreshSmartClipConfig();
  showHint(val ? t('smart.keywords_on') : t('smart.keywords_off'));
}

async function onSummaryToggle(val: boolean) {
  aiSummaryEnabled.value = val;
  await dbService.setKeyValue('ai_summary_enabled', val ? '1' : '0');
  showHint(val ? t('smart.summary_on') : t('smart.summary_off'));
}

async function onLocalSplitToggle(val: boolean) {
  if (!aiKeywordsEnabled.value) {
    // 双保险：AI 关键字关闭时禁止启用本地切分
    showHint(t('smart.split_blocked'));
    return;
  }
  localSplitEnabled.value = val;
  await dbService.setKeyValue('local_split_enabled', val ? '1' : '0');
  refreshSmartClipConfig();
  showHint(val ? t('smart.split_on') : t('smart.split_off'));
}

// ===== 关键词数量范围（默认 3–16，上限 18；非法回落默认值） =====
const aiKeywordsMin = ref('');
const aiKeywordsMax = ref('');
watch(aiKeywordsMin, (val) => {
  debouncePersist('ai_keywords_min', () =>
    dbService.setKeyValue('ai_keywords_min', String(clampKeywordsMin(val))));
});
watch(aiKeywordsMax, (val) => {
  debouncePersist('ai_keywords_max', () =>
    dbService.setKeyValue('ai_keywords_max', String(clampKeywordsMax(val))));
});

// ===== 自定义 JSON 模板编辑（仅 provider = custom 时显示） =====
/** 结构校验：JSON 可解析 + body 为对象 + headers 键值均为字符串（path/提取路径可省略有默认） */
function validateCustomConfig(text: string): string | null {
  let cfg: unknown;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    return t('setting.general.ai_custom_invalid', { error: String(e) });
  }
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
    return t('setting.general.ai_custom_need_object');
  }
  const body = (cfg as { body?: unknown }).body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return t('setting.general.ai_custom_need_body');
  }
  const headers = (cfg as { headers?: unknown }).headers;
  if (headers !== undefined && (typeof headers !== 'object' || headers === null || Array.isArray(headers))) {
    return t('setting.general.ai_custom_need_headers');
  }
  return null;
}
watch(aiCustomConfig, (val) => {
  // 空值视为尚未配置（不报错）；非法 JSON 不落库，避免把坏模板存进 KV
  const text = val.trim();
  if (!text) {
    aiCustomError.value = '';
    debouncePersist('ai_custom_config', () => dbService.setKeyValue('ai_custom_config', ''));
    return;
  }
  const err = validateCustomConfig(text);
  aiCustomError.value = err ?? '';
  if (err) return;
  debouncePersist('ai_custom_config', () => dbService.setKeyValue('ai_custom_config', text));
});
/** 套用默认模板（OpenAI 形状最小可用配置，占位符说明见模板字段） */
function applyCustomTemplate() {
  aiCustomConfig.value = AI_CUSTOM_TEMPLATE;
  showHint(t('setting.general.ai_custom_template_applied'));
}

const aiTestParsed = computed(() => parseAiError(aiTestError.value));

/** 连接测试：invoke Rust ai_test_connection（请求细节在 Rust 侧，Key 不进 fetch） */
async function testAiConnection(): Promise<void> {
  if (aiTestState.value === 'testing') return;
  const { key } = await loadAiApiKey();
  if (!key) {
    showHint(t('setting.general.api_key_missing'), 'error');
    return;
  }
  // 空 URL / 模型直接拦截并报错，不打无效请求：空 base_url 会在 Rust 侧静默回退到
  // OpenAI 官方地址（normalize_base_url 默认值），国内直连会挂 15s 超时——表现为
  // 「什么都没填，点测试却卡在测试中」。必须先显式校验，让用户感知到缺配置。
  if (!aiBaseUrl.value.trim()) {
    showHint(t('setting.general.ai_base_url_missing'), 'error');
    return;
  }
  if (!aiModel.value.trim()) {
    showHint(t('setting.general.ai_model_missing'), 'error');
    return;
  }
  // custom 模式下模板非法或为空时直接拦截，不打无效请求
  const customText = aiCustomConfig.value.trim();
  if (aiProvider.value === 'custom') {
    if (!customText) {
      showHint(t('setting.general.ai_custom_missing'), 'error');
      return;
    }
    const err = validateCustomConfig(customText);
    if (err) {
      showHint(err, 'error');
      return;
    }
  }
  aiTestState.value = 'testing';
  try {
    const res = await invoke<{ ok: boolean; latency_ms: number; error?: string }>(
      'ai_test_connection',
      {
        provider: aiProvider.value,
        baseUrl: aiBaseUrl.value,
        apiKey: key,
        model: aiModel.value,
        customConfig: aiProvider.value === 'custom' ? customText : undefined,
      },
    );
    aiTestLatency.value = res.latency_ms;
    aiTestState.value = res.ok ? 'ok' : 'fail';
    aiTestError.value = res.error ?? '';
    showHint(res.ok
      ? t('setting.general.ai_test_ok', { ms: res.latency_ms })
      : t('setting.general.ai_test_fail', { error: briefAiError(res.error ?? '') }), res.ok ? 'success' : 'error');
  } catch (e) {
    aiTestState.value = 'fail';
    aiTestError.value = String(e);
    showHint(t('setting.general.ai_test_fail', { error: briefAiError(String(e)) }), 'error');
  }
}

// ===== 智能剪贴板（设计文档 §14）：模式 / 自定义提取规则 / 开放 API =====
// 单层模型：内置切分器（链接/邮箱/分词）编译在代码里、用户不可见也不可配置；
// 普通用户零配置即可使用，只有确实需要按自己的规则切分时才展开「高级」。
const smartMode = ref<SmartClipMode>('on');
/** 自定义提取规则：列表顺序 = 执行顺序，首个产出 ≥2 段的规则生效 */
const rules = ref<ExtractRule[]>([]);
/** 高级区默认折叠：不把「规则/提取器」概念推给普通用户 */
const advancedRulesOpen = ref(false);
/** 迁移时停用的自定义 AI 提取器数量（>0 时折叠区内给出说明） */
const aiDisabledCount = ref(0);
/** AI 结果冷却窗口（秒）：同内容在此时间内不重复触发 AI 生成（0 = 每次重新生成） */
const aiCacheWindow = ref('300');
watch(aiCacheWindow, (val) => {
  const n = Math.max(0, Math.floor(Number(val) || 0));
  // 防抖落库 + 提示：逐字符输入不打扰，停顿后统一保存并弹岛
  debouncePersist('ai_result_window', async () => {
    await dbService.setKeyValue('ai_result_window', String(n));
    showHint(t('smart.ai_cache_window_saved'));
  });
});

const SMART_MODE_OPTIONS = computed(() => [
  { value: 'off' as const, label: t('smart.mode_off') },
  { value: 'on' as const, label: t('smart.mode_on') },
]);
function selectSmartMode(v: string) {
  smartMode.value = v as SmartClipMode;
  refreshSmartClipConfig();
  showHint(t('smart.mode_switched', { name: t(`smart.mode_${v}`) }));
}

/** 规则类型：正则 / 分隔符（AI 提取器已下线，AI 只用于散文分析） */
const RULE_TYPE_OPTIONS = computed(() => [
  { value: 'regex' as const, label: t('smart.method_regex') },
  { value: 'separator' as const, label: t('smart.method_separator') },
]);

/** 把当前配置快照推送给处理层（smartClip 的 mode/rules/splitEnabled 缓存） */
function refreshSmartClipConfig(): void {
  // 互斥约束在这里统一兜底：AI 关键字关闭时本地切分恒为关闭
  updateSmartClipConfig({
    mode: smartMode.value,
    rules: rules.value,
    splitEnabled: localSplitEnabled.value && aiKeywordsEnabled.value,
  });
}

// ===== 自定义提取规则：默认折叠的高级能力（不配置即用内置切分器） =====
const editingRuleId = ref<string | null>(null);

function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
}
/** 折叠态摘要：类型 + 表达式首行 */
function ruleSummary(rule: ExtractRule): string {
  const type = t(rule.type === 'separator' ? 'smart.method_separator' : 'smart.method_regex');
  return `${type} · ${firstLine(rule.expression) || '-'}`;
}
/** 规则不可执行（空表达式/非法正则）：折叠态标红，执行时会被跳过 */
function isRuleBroken(rule: ExtractRule): boolean {
  return rule.enabled === 1 && !isExtractRuleValid(rule);
}

async function saveRule(rule: ExtractRule): Promise<void> {
  if (!rule.name.trim()) rule.name = t('smart.new_extractor');
  await persistExtractRules(rules.value);
  refreshSmartClipConfig();
  showHint(t('smart.extractor_saved'));
}

async function addRule(): Promise<void> {
  if (rules.value.length >= MAX_EXTRACT_RULES) {
    showHint(t('smart.rules_limit', { n: String(MAX_EXTRACT_RULES) }), 'info');
    return;
  }
  const rule = createExtractRule(t('smart.new_extractor'));
  rules.value.push(rule);
  editingRuleId.value = rule.id;
  await persistExtractRules(rules.value);
  refreshSmartClipConfig();
}

async function removeRule(rule: ExtractRule): Promise<void> {
  rules.value = rules.value.filter((x) => x.id !== rule.id);
  if (editingRuleId.value === rule.id) editingRuleId.value = null;
  await persistExtractRules(rules.value);
  refreshSmartClipConfig();
  showHint(t('smart.extractor_removed', { name: rule.name }));
}

/** 规则列表顺序 = 执行顺序：上移/下移并即时落库 */
async function moveRule(index: number, delta: number): Promise<void> {
  const list = [...rules.value];
  const j = index + delta;
  if (j < 0 || j >= list.length) return;
  const a = list[index]!;
  list[index] = list[j]!;
  list[j] = a;
  rules.value = list;
  await persistExtractRules(list);
  refreshSmartClipConfig();
  showHint(t('smart.extractors_reordered'));
}

// 处理开关变化：持久化 + 推送配置快照给处理层
watch(smartMode, (val) => {
  void dbService.setKeyValue('smart_clip_mode', val);
  refreshSmartClipConfig();
});

// ===== 一次性加载入口（幂等）：由 SettingMain.onMounted 调用，含配置快照推送 =====
let smartLoadPromise: Promise<void> | null = null;

export function ensureSmartSettingsLoaded(): Promise<void> {
  if (!smartLoadPromise) {
    smartLoadPromise = (async () => {
      // API Key 加密存储：先把旧明文 KV 迁移进系统凭据库（失败保留明文），再从凭据库读取
      await migrateAiApiKey();
      const keyRes = await loadAiApiKey();
      apiKey.value = keyRes.key;
      aiKeyPlaintext.value = keyRes.source === 'plaintext';
      // AI 通道配置恢复（设计文档 §4.2）：提供商缺省 openai-compat
      aiProvider.value = ((await dbService.getKeyValue('ai_provider')) || 'openai-compat') as AiProviderKind;
      aiBaseUrl.value = await dbService.getKeyValue('ai_base_url');
      aiModel.value = await dbService.getKeyValue('ai_model');
      aiAnalysisMax.value = (await dbService.getKeyValue('ai_analysis_max_chars')) || '1000';
      // 三个功能开关（设计文档 §23）：缺省均开启；旧单开关 ai_analysis_enabled 显式关闭时迁移为双关闭
      const [kwKV, smKV, legacyKV, splitKV, kwMinKV, kwMaxKV] = await Promise.all([
        dbService.getKeyValue('ai_keywords_enabled'),
        dbService.getKeyValue('ai_summary_enabled'),
        dbService.getKeyValue('ai_analysis_enabled'),
        dbService.getKeyValue('local_split_enabled'),
        dbService.getKeyValue('ai_keywords_min'),
        dbService.getKeyValue('ai_keywords_max'),
      ]);
      const legacyOff = legacyKV === '0';
      aiKeywordsEnabled.value = kwKV === null ? !legacyOff : kwKV !== '0';
      aiSummaryEnabled.value = smKV === null ? !legacyOff : smKV !== '0';
      // 互斥约束：AI 关键字关闭时本地切分不得为开启态（读入即归一，必要时回写）
      localSplitEnabled.value = (splitKV === null ? true : splitKV !== '0') && aiKeywordsEnabled.value;
      aiKeywordsMin.value = kwMinKV || String(KEYWORDS_MIN_DEFAULT);
      aiKeywordsMax.value = kwMaxKV || String(KEYWORDS_MAX_DEFAULT);
      // 迁移/归一结果落库，保证下次启动与本次一致
      if (kwKV === null) await dbService.setKeyValue('ai_keywords_enabled', aiKeywordsEnabled.value ? '1' : '0');
      if (smKV === null) await dbService.setKeyValue('ai_summary_enabled', aiSummaryEnabled.value ? '1' : '0');
      if (!localSplitEnabled.value && splitKV !== '0') await dbService.setKeyValue('local_split_enabled', '0');
      // 自定义 JSON 模板恢复（custom 模式编辑器内容）；为空时编辑器显示占位提示
      aiCustomConfig.value = (await dbService.getKeyValue('ai_custom_config')) || '';
      // 智能剪贴板配置恢复（设计文档 §4.3/§4.5）+ 推送处理层快照
      try {
        // 'off' 尊重用户选择；'auto'/'scheme'/'ai'（旧值）及空值/未知值统一归一为 'on'（单一管线）
        const rawMode = await dbService.getKeyValue('smart_clip_mode');
        smartMode.value = rawMode === 'off' ? 'off' : 'on';
        // 自定义提取规则：首次读取自动迁移旧的提取器配置
        // （内置项丢弃由代码内置，自定义 regex/separator 保留，自定义 AI 提取器只计数停用）
        const ruleState = await loadExtractRules();
        rules.value = ruleState.rules;
        aiDisabledCount.value = ruleState.disabledAiCount;
        // 推送一次配置快照：保证处理层拿到迁移后的规则（而非首次解析时的空列表）
        refreshSmartClipConfig();
        aiCacheWindow.value = (await dbService.getKeyValue('ai_result_window')) || '300';
        refreshSmartClipConfig();
      } catch (e) {
        console.error('智能剪贴板配置恢复失败:', e);
      }
    })().catch(() => { /* 加载失败保持默认值 */ });
  }
  return smartLoadPromise;
}

export {
  apiKey, aiKeyPlaintext,
  aiProvider, aiBaseUrl, aiModel, aiCustomConfig, aiCustomError,
  aiTestState, aiTestLatency, aiTestLatencyClass, aiTestError, aiTestParsed,
  AI_PROVIDER_OPTIONS, selectAiProvider, applyCustomTemplate, testAiConnection,
  aiAnalysisMax,
  aiKeywordsEnabled, aiSummaryEnabled, localSplitEnabled,
  onAiKeywordsToggle, onSummaryToggle, onLocalSplitToggle,
  aiKeywordsMin, aiKeywordsMax,
  smartMode, SMART_MODE_OPTIONS, selectSmartMode,
  rules, advancedRulesOpen, aiDisabledCount, aiCacheWindow,
  RULE_TYPE_OPTIONS, refreshSmartClipConfig,
  editingRuleId, ruleSummary, isRuleBroken,
  saveRule, addRule, removeRule, moveRule,
  showHint,
};
