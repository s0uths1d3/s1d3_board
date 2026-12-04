<script setup lang="ts">
/**
 * 灵动岛集成卡片：本地 HTTP API + Webhook 出站推送。
 * 从 SettingMain 拆出；配置加载、持久化与失败展示随卡片挂载（仅灵动岛分组可见时）。
 * 显示效果类设置项仍由 SettingMain 的配置驱动渲染块负责。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import dbService from '~/src/db/dbService';
import { bus } from '~/src/core/events';
import { ISLAND_API_DEFAULT_PORT, applyIslandApi, ensureIslandApiToken, generateIslandApiToken, lastIslandApiFailure } from '~/src/island/islandApi';
import { loadIslandWebhookConfig, saveIslandWebhookConfig, testIslandWebhook, validateWebhookUrl, type WebhookTarget } from '~/src/island/islandWebhook';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import HighlightText from '~/components/mainpage/HighlightText.vue';

const props = defineProps<{
  /** 搜索态：标题命中时高亮 */
  searchMode: boolean;
  /** 当前搜索词 */
  searchQuery: string;
}>();

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

// ===== 灵动岛 API（第三方应用集成）：开关/端口/令牌任一变化即持久化 + 应用（非法端口不应用，避免打字过程误触发） =====
const islandApiEnabled = ref(false);
const islandApiPort = ref(String(ISLAND_API_DEFAULT_PORT));
const islandApiToken = ref('');
// 恢复填充期间跳过 watch（否则加载赋值会以空值覆盖持久化并重复 apply；服务恢复由 app.vue 的 restoreIslandApiSetting 负责）
const islandApiLoading = ref(true);
// API 启动失败展示（端口占用等）：Rust 事件 → 失败监听 → 总线 → 此处内联展示；
// lastIslandApiFailure 进程内记忆用于挂载回填（启动期失败发生在设置页打开前），成功应用后清除
const islandApiError = ref('');
let unsubIslandApiFailure: (() => void) | null = null;
onMounted(() => {
  unsubIslandApiFailure = bus.on('island-api:failed', (reason) => { islandApiError.value = reason; });
});
onBeforeUnmount(() => { unsubIslandApiFailure?.(); });
watch([islandApiEnabled, islandApiPort, islandApiToken], async ([en, p, tk]) => {
  if (islandApiLoading.value) return;
  const portNum = Number(p);
  // 先持久化再应用：重启后 restoreIslandApiSetting 依此恢复服务
  await dbService.setKeyValue('island_api_enabled', en ? '1' : '0');
  if (portNum >= 1 && portNum <= 65535) await dbService.setKeyValue('island_api_port', String(portNum));
  await dbService.setKeyValue('island_api_token', tk);
  if (!en) {
    await applyIslandApi(false, portNum || ISLAND_API_DEFAULT_PORT, tk);
    islandApiError.value = '';
    return;
  }
  if (!portNum || portNum < 1 || portNum > 65535) return;
  await applyIslandApi(true, portNum, tk);
  islandApiError.value = '';
});
// 开关切换提示（端口/令牌输入过程不弹提示，避免干扰）；恢复填充期间跳过——
// 否则每次进入设置页都会把 ref 从初始 false 填到存储值，误触发「已开启」提示
watch(islandApiEnabled, (en) => {
  if (islandApiLoading.value) return;
  showHint(t(en ? 'island_api.on' : 'island_api.off'));
});
// 重新生成令牌：赋值触发上方 watch → 持久化并重启服务（SSE 客户端随之断开，需换新令牌重连）
async function regenerateIslandApiToken() {
  islandApiToken.value = generateIslandApiToken();
  showHint(t('island_api.regenerated'));
}
async function copyIslandApiToken() {
  try {
    await navigator.clipboard.writeText(islandApiToken.value);
    showHint(t('island_api.copied'));
  } catch {
    showHint(t('island_api.copy_fail'), 'error');
  }
}

// ===== 灵动岛 Webhook 出站推送：URL 列表任一变化即持久化 + 下发 Rust（deep watch 覆盖行内编辑） =====
const webhookEnabled = ref(false);
const webhookTargets = ref<WebhookTarget[]>([]);
const webhookTesting = ref(false);
// 恢复填充门控：进入设置页时把 ref 填到存储值不应触发持久化下发与「已开启」提示
const webhookLoading = ref(true);
// 卡片折叠态（标题行点击切换，开关独立于折叠不受影响）；默认折叠，需要配置时再展开
const islandApiOpen = ref(false);
const webhookOpen = ref(false);
const editingWebhookTargets = computed(() =>
  webhookTargets.value.filter((tg) => tg.url.trim() && validateWebhookUrl(tg.url.trim())),
);
watch([webhookEnabled, webhookTargets], async () => {
  if (webhookLoading.value) return;
  // 空 URL / 非法 URL 行视为编辑中，不参与持久化与下发（Rust 侧 validate_url 兜底）
  await saveIslandWebhookConfig({ enabled: webhookEnabled.value, targets: editingWebhookTargets.value });
}, { deep: true });
watch(webhookEnabled, (en) => {
  if (webhookLoading.value) return;
  showHint(t(en ? 'island_webhook.on' : 'island_webhook.off'));
});
function addWebhookTarget() {
  webhookTargets.value.push({
    id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    url: '', secret: '', events: ['island.show'], enabled: true,
  });
}
function removeWebhookTarget(id: string) {
  webhookTargets.value = webhookTargets.value.filter((tg) => tg.id !== id);
}
async function testWebhook() {
  if (webhookTesting.value) return;
  webhookTesting.value = true;
  try {
    const results = await testIslandWebhook();
    const failed = results.filter((r) => !r.ok);
    if (!failed.length) {
      showHint(t('island_webhook.test_ok'));
    } else {
      showHint(t('island_webhook.test_fail', { n: failed.length, error: failed[0]?.error ?? 'unknown' }), 'error');
    }
  } catch (e) {
    showHint(String(e), 'error');
  } finally {
    webhookTesting.value = false;
  }
}

onMounted(async () => {
  islandApiEnabled.value = (await dbService.getKeyValue('island_api_enabled')) === '1';
  islandApiPort.value = (await dbService.getKeyValue('island_api_port')) || String(ISLAND_API_DEFAULT_PORT);
  // 令牌强制（v1.5.0）：为空时自动生成并持久化（老配置升级 / 首次开启均覆盖）；发生在 islandApiLoading=true 期间，不触发 watch
  islandApiToken.value = await ensureIslandApiToken();
  // 回填进程内记录的最近一次启动失败（如启动时端口被占），仅开启状态下展示
  islandApiError.value = islandApiEnabled.value ? lastIslandApiFailure() : '';
  // Webhook 出站推送配置恢复（JSON 解析失败返回空配置，UI 显示空列表）
  try {
    const wh = await loadIslandWebhookConfig();
    webhookEnabled.value = wh.enabled;
    webhookTargets.value = wh.targets;
  } catch (e) {
    console.error('Webhook 配置恢复失败:', e);
  }
  // 门控必须在 nextTick 之后释放：上面赋值触发的 pre-flush watcher 在微任务里执行，
  // 同步释放时门控已开 → 每次进入设置都误弹「已开启 Webhook 出站推送」提示并回写持久化
  await nextTick();
  webhookLoading.value = false; // 填充完毕（含异常路径），此后用户改动才走持久化与提示
  // 同理：islandApiEnabled/Port/Token 恢复赋值触发的 watcher 也须等 flush 完再放行门控
  await nextTick();
  islandApiLoading.value = false; // 填充完毕（含异常路径），此后用户改动才走持久化 watch
});
</script>

<template>
  <div class="flex flex-col gap-3">
    <!-- 灵动岛 API：第三方应用集成入口（本地 HTTP/SSE，接入文档 .docs/island-api.md）。
         标题行点击折叠/展开（chevron 指示），开关独立于折叠 -->
    <div class="glass-card rounded-2xl p-4 shadow-soft">
      <div class="flex items-center justify-between">
        <button type="button" class="flex select-none items-center gap-1.5 text-ink-faint transition-colors hover:text-ink"
                :aria-expanded="islandApiOpen" @click="islandApiOpen = !islandApiOpen">
          <svg class="h-3 w-3 transition-transform duration-300 ease-soft" :class="islandApiOpen ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span class="text-xs uppercase tracking-wide">
            <!-- 搜索态标题命中高亮（与设置项 label 一致） -->
            <HighlightText v-if="props.searchMode" :text="t('island_api.section')" :highlight-string="props.searchQuery.trim()" :active="true" :advanced="false" />
            <template v-else>{{ t('island_api.section') }}</template>
          </span>
        </button>
        <UiToggleSwitch v-model="islandApiEnabled" :label="''" />
      </div>
      <!-- 间距放内容区而非标题行：折叠时标题行零余量，与 Webhook 卡片同高同居中 -->
      <div class="collapse-wrap" :class="{ 'is-open': islandApiOpen }">
        <div>
          <div class="mt-3">
            <div class="flex items-center gap-2">
              <input v-model="islandApiPort" class="w-28 rounded-lg border border-line bg-surface-field px-2 py-1 text-xs text-ink"
                     :placeholder="t('island_api.port')" @change="islandApiPort = String(Number(islandApiPort) || ISLAND_API_DEFAULT_PORT)" />
              <input v-model="islandApiToken" type="password" autocomplete="off" spellcheck="false"
                     class="min-w-0 flex-1 rounded-lg border border-line bg-surface-field px-2 py-1 font-mono text-xs text-ink"
                     :placeholder="t('island_api.token')" />
              <button class="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink transition-colors hover:bg-surface-field"
                      @click="copyIslandApiToken">
                {{ t('island_api.copy') }}
              </button>
              <button class="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink transition-colors hover:bg-surface-field"
                      @click="regenerateIslandApiToken">
                {{ t('island_api.regenerate') }}
              </button>
            </div>
            <p class="mt-2 text-[10px] leading-relaxed text-ink-faint">
              {{ t('island_api.hint', { port: islandApiPort }) }}
            </p>
            <p v-if="islandApiError" class="mt-1 text-[10px] leading-relaxed text-red-600 dark:text-red-400">
              {{ t('island_api.failed', { reason: islandApiError }) }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <!-- Webhook 出站推送：岛显示事件实时转发外部 URL（文档 §8）。
         与灵动岛 API 平级的独立折叠卡片：折叠互不影响 -->
    <div class="glass-card rounded-2xl p-4 shadow-soft">
      <div class="flex items-center justify-between">
        <button type="button" class="flex select-none items-center gap-1.5 text-ink-faint transition-colors hover:text-ink"
                :aria-expanded="webhookOpen" @click="webhookOpen = !webhookOpen">
          <svg class="h-3 w-3 transition-transform duration-300 ease-soft" :class="webhookOpen ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 6 6 6-6 6" />
          </svg>
          <span class="text-xs uppercase tracking-wide">
            <HighlightText v-if="props.searchMode" :text="t('island_webhook.section')" :highlight-string="props.searchQuery.trim()" :active="true" :advanced="false" />
            <template v-else>{{ t('island_webhook.section') }}</template>
          </span>
        </button>
        <UiToggleSwitch v-model="webhookEnabled" :label="''" />
      </div>
      <!-- 间距放内容区（与灵动岛 API 卡片同款）：折叠时标题行零余量 -->
      <div class="collapse-wrap" :class="{ 'is-open': webhookOpen }">
        <div>
          <div class="mt-3">
            <ul v-if="webhookTargets.length" class="flex flex-col gap-2">
              <li v-for="tg in webhookTargets" :key="tg.id" class="flex items-center gap-2">
                <input v-model="tg.url" :placeholder="t('island_webhook.url')"
                       class="min-w-0 flex-1 rounded-lg border bg-surface-field px-2 py-1 text-xs text-ink"
                       :class="tg.url.trim() && !validateWebhookUrl(tg.url.trim()) ? 'border-danger' : 'border-line'" />
                <input v-model="tg.secret" :placeholder="t('island_webhook.secret')"
                       class="w-24 shrink-0 rounded-lg border border-line bg-surface-field px-2 py-1 text-xs text-ink" />
                <button class="shrink-0 rounded-lg p-1 text-ink-faint transition-all duration-200 ease-soft hover:bg-danger/10 hover:text-danger active:scale-90"
                        :title="t('island_webhook.remove')" @click="removeWebhookTarget(tg.id)">
                  <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                    <path d="M18 6L6 18M6 6l12 12" />
                  </svg>
                </button>
              </li>
            </ul>
            <div class="mt-2 flex items-center gap-2">
              <button class="rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink transition-colors hover:bg-surface-field"
                      @click="addWebhookTarget">
                {{ t('island_webhook.add') }}
              </button>
              <button :disabled="webhookTesting || !editingWebhookTargets.length"
                      class="rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink transition-colors hover:bg-surface-field disabled:cursor-not-allowed disabled:opacity-50"
                      @click="testWebhook">
                {{ t('island_webhook.test') }}
              </button>
            </div>
            <p class="mt-2 text-[10px] leading-relaxed text-ink-faint">
              {{ t('island_webhook.hint') }}
            </p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
