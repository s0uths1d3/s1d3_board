<script lang="ts">
// 模块级：跨组件挂载保留选中的设置分类。设置页随 Tab 切换被卸载/重建，
// 组件内 ref 会重置为第一项，导致每次进入设置都先闪现第一组、再跳到上次分类。
let lastActiveSettingTitle: string | null = null;

// ===== 设置分组顺序（模块级缓存 + 预热）=====
// 设置页随 Tab 切换被卸载/重建：若顺序在挂载后异步加载，列表会先按默认序渲染、
// KV 返回后再重排，用户每次进入都看到分组上下跳动。缓存原始顺序字符串并在模块
// 加载时预热，进入设置页时同步初始化为正确顺序，消除两阶段渲染。
const SETTING_GROUP_ORDER_KEY = 'setting_group_order';
let settingOrderCache: string[] | null = null;
let settingOrderPrefetch: Promise<void> | null = null;
function prefetchSettingOrder(): Promise<void> {
  if (!settingOrderPrefetch) {
    settingOrderPrefetch = (async () => {
      try {
        const raw = await dbService.getKeyValue(SETTING_GROUP_ORDER_KEY);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            settingOrderCache = parsed.filter((x): x is string => typeof x === 'string');
          }
        }
      } catch { /* 解析失败使用默认顺序 */ }
    })();
  }
  return settingOrderPrefetch;
}
void prefetchSettingOrder();
</script>

<script setup lang="ts">
import { ref, computed, onMounted, watch, onBeforeUnmount, nextTick } from 'vue';
import { getOsTypeFromNavigator } from "~/utils/systemOS";
import dbService from '~/src/db/dbService';
import { bus, type GlobalSearchJumpDetail } from '~/src/core/events';
import { settings, type SettingGroup } from '~/src/setting/settingGroups';
import { ensureAboutAutoChecked } from '~/src/setting/aboutUpdate';
import { configureVTip } from '~/utils/vTip';
import { useIslandEnabled, setIslandEnabled, useIslandTiming, ensureIslandTimingLoaded, setIslandDelayMs, setIslandDurationMs, notifyIsland, type IslandKind, ISLAND_DELAY_DEFAULT, ISLAND_DURATION_DEFAULT } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import { useLongPressReorder } from '~/composables/useLongPressReorder';
import {
  isClipboardItemId,
  ensureClipboardSettingsLoaded,
  imageCacheOpsOpen,
  imageCachePercent,
  imageCacheUsageText,
  imageCacheCleaning,
  showCacheCleanConfirm,
  cacheMsg,
  cacheUndoActive,
  cacheUndoRemaining,
  cacheFreedMb,
  openImageCacheFolder,
  undoImageCleanup,
  confirmCleanImageCache,
  toggleImageCacheOps,
  requestCacheCleanConfirm,
  cancelCacheCleanConfirm,
} from '~/src/setting/clipboardState';
import {
  isSmartAiItemId,
  ensureSmartSettingsLoaded,
  flushSmartPendingWrites,
  aiTestState,
  aiTestLatency,
  aiTestLatencyClass,
  aiTestError,
  aiTestParsed,
} from '~/src/setting/smartState';
import {
  isGeneralItemId,
  ensureGeneralSettingsLoaded,
  flushGeneralPendingWrites,
  setExtraLocaleFlush,
  scheme,
  resolvedScheme,
  clearMsg,
  undoActive,
  undoRemainingLabel,
  undoClearDatabase,
  showImportConfirm,
} from '~/src/setting/generalState';
import ShortcutSettings from '~/components/setting/groups/ShortcutSettings.vue';
import IslandSettings from '~/components/setting/groups/IslandSettings.vue';
import NavSettings from '~/components/setting/groups/NavSettings.vue';
import AboutSettings from '~/components/setting/groups/AboutSettings.vue';
import ClipboardSettings from '~/components/setting/groups/ClipboardSettings.vue';
import SmartSettings from '~/components/setting/groups/SmartSettings.vue';
import SmartAiControls from '~/components/setting/groups/SmartAiControls.vue';
import GeneralSettings from '~/components/setting/groups/GeneralSettings.vue';
import ThemeManager from '~/components/theme/ThemeManager.vue';
import ThemeSchemeOverview from '~/components/theme/ThemeSchemeOverview.vue';

const osType = ref('');

// 各设置项的响应式状态（直接承载值，并通过 watch 实时持久化，无需“应用”按钮）
// 分组静态清单（settings）与类型移至 ~/src/setting/settingGroups 共享（全局搜索也据它建索引）
// ===== 配色 / 语言 / 节日彩蛋 / 蒙版模糊度：已随通用分组迁至 ~/src/setting/generalState =====
// （模板中的配色全宽布局、主题面板 <li> 仍在此处，复用模块导出的配色状态）
const { t } = useI18n();

/** 设置项悬停说明：按 "<label>_tip" 约定取文案；未配置说明的项 t() 原样返回 key，据此回退为空串（不弹气泡） */
function settingTip(label: string): string {
  const key = `${label}_tip`;
  return t(key) === key ? '' : t(key);
}
/** 设置页即时反馈提示 → 灵动岛（屏幕顶部全局胶囊，替代窗口内 toast；默认成功态，失败/中性显式传 kind） */
const showHint = (msg: string, kind: IslandKind = 'success') => {
  notifyIsland({ kind, text: msg });
};

/** 灵动岛提示：复制/粘贴时屏幕顶部胶囊反馈（useCopyIsland 模块级 watch 负责关闭窗口收尾） */
const { islandEnabled } = useIslandEnabled();
async function onIslandToggle(val: boolean) {
  await setIslandEnabled(val);
  showHint(val ? t('setting.general.island_on') : t('setting.general.island_off'));
}

// ===== 灵动岛出现延迟 / 停留时长（自由输入毫秒值；未设置/非法输入回落默认，范围自动钳制） =====
const { islandDelayMs, islandDurationMs } = useIslandTiming();
const islandDelayInput = ref('');
const islandDurationInput = ref('');
// 异步加载落定后回填输入框（未设置过则显示默认值）
void ensureIslandTimingLoaded().then(() => {
  islandDelayInput.value = String(islandDelayMs.value);
  islandDurationInput.value = String(islandDurationMs.value);
});
// 实时保存：逐字符输入加 400ms 防抖，停顿后落库并钳制
watch(islandDelayInput, (val) => {
  debouncePersist('island_delay_ms', () => setIslandDelayMs(val.trim() === '' ? ISLAND_DELAY_DEFAULT : Number(val)));
});
watch(islandDurationInput, (val) => {
  debouncePersist('island_duration_ms', () => setIslandDurationMs(val.trim() === '' ? ISLAND_DURATION_DEFAULT : Number(val)));
});
/** 失焦保存：立即写入（不等防抖）并把输入框收敛为实际生效值（钳制/默认回填） */
async function saveIslandDelay() {
  const val = islandDelayInput.value.trim();
  await setIslandDelayMs(val === '' ? ISLAND_DELAY_DEFAULT : Number(val));
  islandDelayInput.value = String(islandDelayMs.value);
  showHint(t('setting.general.island_delay_saved'));
}
async function saveIslandDuration() {
  const val = islandDurationInput.value.trim();
  await setIslandDurationMs(val === '' ? ISLAND_DURATION_DEFAULT : Number(val));
  islandDurationInput.value = String(islandDurationMs.value);
  showHint(t('setting.general.island_duration_saved'));
}

// 蒙版模糊度 / 待办提醒 / 应用使用时长 / 失焦自动隐藏 / 开机自启：已随通用分组迁至 ~/src/setting/generalState

/** 隐私模式 / 敏感内容防护 / 来源应用忽略名单：已随剪贴板分组迁至 ~/src/setting/clipboardState */

// ===== 保留天数（已随剪贴板分组迁至 ~/src/setting/clipboardState）=====
// 粘贴后恢复原剪贴板 / 截图（snip）/ 预览换行：已随剪贴板分组迁至 ~/src/setting/clipboardState
// 实时保存：文本输入加 400ms 防抖——API key / 最大数量是逐字符输入，
// 每键一次 INSERT...ON CONFLICT 写库纯属浪费；停止输入后统一落库一次。
// Map 存 { timer, write }：卸载/切语言时能取出 write 闭包立即执行（flush），
// 只存计时器的话 flush 时只能丢弃，最后一段输入就丢了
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
/** 立即执行所有未落库的防抖写入（fire-and-forget）：组件卸载 / 切语言 reload 前调用 */
function flushPendingWrites() {
  for (const { timer, write } of pendingWrites.values()) {
    clearTimeout(timer);
    void write().catch(() => {});
  }
  pendingWrites.clear();
  // 已迁至 smartState / generalState 的输入同为逐字符输入，一并立即落库
  flushSmartPendingWrites();
  flushGeneralPendingWrites();
}
onBeforeUnmount(() => {
  // 卸载时把未落库的输入立即写库（此前实现是 clearTimeout 丢弃，与注释不符导致丢输入）
  flushPendingWrites();
});
// 切语言（整页 reload）前由通用分组触发一次外部落库：本页灵动岛输入的防抖写入
setExtraLocaleFlush(flushPendingWrites);
// 剪贴板数量上限 / 图片缓存占用与清理的状态与逻辑：已迁至 ~/src/setting/clipboardState
// （模板中的图片缓存展开区仍在此处，复用模块导出的只读状态与操作函数）

// AI 通道配置 / API Key / 智能剪贴板的状态与逻辑：已迁至 ~/src/setting/smartState
/** 宽控件设置项：控件需要整行宽度（纵向布局，标签在上）——配色分段器 / AI 提供商 / 忽略名单 */
function isWideSettingItem(item: { id: string }): boolean {
  return item.id === 'color_scheme'
    || item.id === 'ai_provider'
    || item.id === 'ignored_apps';
}

// 设置页信息密度高、提示多为控件口径说明：注入更短的弹出延时；卸载时还原 v-tip 默认值
onMounted(() => configureVTip({ showDelay: 300 }));
onBeforeUnmount(() => configureVTip({ showDelay: 1000 }));

// 提示窗口的切换提示已在模板 @change 中内联处理

// 开机自启 / 清空数据库（含 3 分钟撤回窗口）/ 导出导入 / 自动备份恢复 / 回看引导：
// 已随通用分组迁至 ~/src/setting/generalState（撤回状态保持模块级单例）

// 分组静态清单（settings）移至 ~/src/setting/settingGroups（全局搜索 Ctrl+P 也据它建索引）

// 初始分组：优先取模块级保留值（同会话内再次进入无跳变），否则第一项
const activeSetting = ref(settings.find(s => s.title === lastActiveSettingTitle) ?? settings[0]);
// 持久化当前选中的设置分类，下次进入设置默认停在该分类
watch(activeSetting, async (val) => {
  lastActiveSettingTitle = val?.title ?? null;
  await dbService.setKeyValue('setting_active_tab', val?.title ?? '');
});
/** 分组选中判定（左侧导航的竖条/按钮/grip 三处选中态共用）。
 *  按 title 比较而非对象引用：ref() 会把对象值深度转为 reactive 代理，
 *  而 v-for 遍历的是原始数组项——代理 ≠ 原始对象，引用比较永远为 false */
function isGroupActive(setting: SettingGroup) {
  return activeSetting.value?.title === setting.title;
}

// ===== 设置搜索：跨分组按当前语言文案/键名过滤，结果复用通用渲染循环展示 =====
/** 搜索关键词（左侧导航底部搜索框输入，实时过滤无需防抖——数据全在内存） */
const settingSearch = ref('');
const searchQuery = computed(() => settingSearch.value.trim().toLowerCase());
const searchMode = computed(() => searchQuery.value.length > 0);

/** 标题命中的分组（提供「前往分组」跳转入口；顶层或子组标题命中均可） */
const matchedGroups = computed<SettingGroup[]>(() => {
  if (!searchMode.value) return [];
  const q = searchQuery.value;
  const hitTitle = (title: string) => t(title).toLowerCase().includes(q) || title.toLowerCase().includes(q);
  return settings.filter(g => g.title !== 'setting.categories.nav'
    && (hitTitle(g.title) || (g.children ?? []).some(c => hitTitle(c.title))));
});

/** 搜索结果虚拟分组：把所有分组命中项打平（附来源子分组名），复用 children 分节卡片渲染 */
const searchResultGroup = computed<SettingGroup>(() => {
  const q = searchQuery.value;
  const hit = (label: string) => t(label).toLowerCase().includes(q) || label.toLowerCase().includes(q);
  const items = settings.flatMap(g => [
    ...(g.children ?? []).flatMap(c => c.items.filter(it => hit(it.label)).map(it => ({ ...it, groupTitle: c.title }))),
    ...g.items.filter(it => hit(it.label)).map(it => ({ ...it, groupTitle: g.title })),
  ]);
  return { title: 'setting.search.results', type: 'general', items: [], children: [{ title: 'setting.search.results', items }] };
});

/** 内容区实际渲染的分组：搜索态显示结果虚拟组（与 activeSetting 解耦，清空搜索即恢复） */
const displaySetting = computed<SettingGroup>(() =>
  searchMode.value ? searchResultGroup.value : (activeSetting.value ?? settings[0]!));

/** 搜索结果跳转：清空关键词退出搜索态并切换到目标分组 */
function clearSearchAndGo(group: SettingGroup) {
  settingSearch.value = '';
  onSettingClick(group);
}

/** 搜索态下灵动岛专属卡片（API / Webhook）的可见性：
 *  非搜索态跟随当前分组；搜索态仅当搜索词与灵动岛相关（分组/子组标题或卡片标题命中）时显示，
 *  避免搜索无关关键词时残留显示 */
const islandCardsVisible = computed(() => {
  if (activeSetting.value?.title !== 'setting.categories.island') return false;
  if (!searchMode.value) return true;
  const q = searchQuery.value;
  const hit = (s: string) => t(s).toLowerCase().includes(q) || s.toLowerCase().includes(q);
  return hit('island_api.section') || hit('island_webhook.section')
    || hit('setting.categories.island') || hit('setting.subgroups.island_display');
});

// ===== Ctrl+F 聚焦设置搜索框：走快捷键命令总线（与剪贴板/待办/便签一致） =====
// find_in_tab 命令（默认 CommandOrControl+F）由 ShortcutManager 捕获阶段处理并 emit
// 'focus-search'——本页不能自行监听 keydown（命中后被 stopImmediatePropagation 收不到），
// 与其他标签页一样监听总线事件即可。
const searchInputRef = ref<HTMLInputElement | null>(null);
const onFocusSearch = () => {
  // 立即聚焦一次；页面切入动画（page-curtain）结束后再补一次，避免动画期间焦点被重置
  nextTick(() => searchInputRef.value?.focus());
  setTimeout(() => searchInputRef.value?.focus(), 400);
};
onMounted(() => bus.on('focus-search', onFocusSearch));
onBeforeUnmount(() => bus.off('focus-search', onFocusSearch));

/** 全局搜索跳转：写入设置搜索词进入跨分组搜索态，右侧结果列表即命中项（与面板结果同源一致） */
const onGlobalSearchJump = (p: GlobalSearchJumpDetail) => {
  if (p.module !== 'setting') return
  settingSearch.value = p.query
};
onMounted(() => bus.on('global-search:jump', onGlobalSearchJump));
onBeforeUnmount(() => bus.off('global-search:jump', onGlobalSearchJump));

// ===== 关于（版本 / 描述 / 作者 / 主页 / 检查更新）已拆至 groups/AboutSettings.vue =====

// ===== 设置左侧分类 长按拖拽排序 =====
/** 设置左侧分类的拖动状态（用 title 标识，因 settings 是普通数组按 title 持久化顺序） */
const settingGroupDragging = ref<string | null>(null);
/** 左侧分类顺序：优先用模块级缓存同步初始化（预热早已完成，列表零跳动），否则用默认定义顺序 */
const settingOrder = ref<string[]>(
  settingOrderCache
    ? [...settingOrderCache, ...settings.map(s => s.title).filter(t => !settingOrderCache!.includes(t))]
    : settings.map(s => s.title),
);
/** 应用预热的分组顺序（过滤失效 title、追加新增分组；与初始值一致时无副作用） */
function applySettingOrderCache(): void {
  if (!settingOrderCache) return;
  const valid = new Set(settings.map(s => s.title));
  const cached = settingOrderCache.filter(t => valid.has(t));
  settingOrder.value = [...cached, ...settings.map(s => s.title).filter(t => !cached.includes(t))];
  settingOrderCache = [...settingOrder.value];
}
void prefetchSettingOrder().then(applySettingOrderCache);
/** 按用户顺序展示左侧分类 */
const orderedSettings = computed(() =>
  [...settings].sort((a, b) => settingOrder.value.indexOf(a.title) - settingOrder.value.indexOf(b.title)),
);
const settingReorder = useLongPressReorder({
  container: '[data-setting-nav]',
  items: '.setting-nav-item',
  axis: 'y',
  onReorder: (from, to) => {
    const a = settingOrder.value.indexOf(from);
    const b = settingOrder.value.indexOf(to);
    if (a < 0 || b < 0) return;
    const order = [...settingOrder.value];
    order.splice(a, 1);
    order.splice(b, 0, from);
    settingOrder.value = order;
  },
  onDrop: () => {
    settingOrderCache = [...settingOrder.value];
    void dbService.setKeyValue(SETTING_GROUP_ORDER_KEY, JSON.stringify(settingOrder.value));
  },
  onStateChange: (k) => { settingGroupDragging.value = k; },
});

/** 左侧分类点击：长按拖拽结束后的 click 抑制切换（拖动 ≠ 点击） */
function onSettingClick(setting: (typeof settings)[number]) {
  if (settingReorder.consumeDragged()) return;
  activeSetting.value = setting;
}

onMounted(async () => {
  // 关于页的静默更新检查随设置页挂载触发（会话内一次），与拆分前时机一致
  ensureAboutAutoChecked();
  osType.value = getOsTypeFromNavigator();
  // 剪贴板 / 通用分组：随设置页挂载预加载，保持拆分前的读取时机（幂等，控件挂载时再调不会重复）
  void ensureClipboardSettingsLoaded();
  void ensureGeneralSettingsLoaded();
  // 智能剪贴板 / AI 子组：一次性加载（含 API Key 迁移与配置快照推送），时机与拆分前一致
  await ensureSmartSettingsLoaded();
  // 配色的读取/应用/持久化由 useColorScheme 统一负责，这里无需处理
  // 恢复上次选中的设置分类（快捷键 / Api设置 / 通用）。
  // 仅本会话首次挂载执行：后续挂载已由模块级 lastActiveSettingTitle 同步落位，无需再跳。
  if (!lastActiveSettingTitle) {
    try {
      const savedTab = await dbService.getKeyValue('setting_active_tab');
      if (savedTab) {
        const found = settings.find(s => s.title === savedTab);
        if (found) activeSetting.value = found;
      }
    } catch (e) {
      // 忽略，使用默认第一项
    }
  }
  // 开机自启状态由 GeneralSettings 挂载时调用 ensureGeneralSettingsLoaded 读取
});
</script>

<template>
  <!-- 边距与宽度由外壳统一提供（main px-4 + max-w-6xl），各模块保持一致 -->
  <div>
    <div class="flex">
      <!-- 左侧分类列表：长按 1s 可拖动调整顺序，松开自动持久化；TransitionGroup 提供平滑让位。
           容器空白处 data-tauri-drag-region 可拖动主窗口（按钮点击不受影响） -->
      <div class="w-1/5 pr-4 sticky top-4 self-start" data-setting-nav data-tauri-drag-region>
        <!-- 设置搜索：位于分组列表上方，跨分组匹配设置项文案/键名与分组标题，输入即过滤；Ctrl+F 聚焦 -->
        <input
            ref="searchInputRef"
            v-model="settingSearch"
            type="text"
            class="mb-3 w-full rounded-lg border border-line bg-surface-field px-2.5 py-1.5 text-xs text-ink outline-none transition-colors placeholder:text-ink-faint focus:border-gold"
            :placeholder="t('setting.search.placeholder')"
        />
        <TransitionGroup name="reorder-list" tag="div">
          <div
              v-for="setting in orderedSettings"
              :key="setting.title"
              class="setting-nav-item relative mb-2"
              :class="settingGroupDragging === setting.title ? 'opacity-50 scale-95' : ''"
              :data-reorder-key="setting.title"
              @pointerdown="settingReorder.pressStart(setting.title, $event)"
          >
            <!-- 选中指示竖条：叠于按钮左缘内侧；选中态用主色实底 + on-gold 文字，
                 让主题主色在导航区形成清晰、可读的色块（10% 点缀层） -->
            <span
                v-if="isGroupActive(setting)"
                class="absolute left-0 top-1/2 h-6 w-1 -translate-y-1/2 rounded-full bg-gold"
            />
            <button
                class="w-full rounded-xl px-4 py-2 text-sm transition-all duration-300 ease-soft"
                :class="isGroupActive(setting)
                  ? 'border border-gold bg-gold/10 font-semibold text-gold hover:bg-gold/20'
                  : 'btn-soft'"
                @click="onSettingClick(setting)"
            >
              <!-- 文字左侧 grip：提示分组按钮可长按拖动排序；grip 固定列对齐，文字在其右侧左对齐 -->
              <span class="flex items-center gap-1.5">
                <svg
                    class="h-3 w-3 shrink-0"
                    :class="isGroupActive(setting) ? 'text-gold opacity-70' : 'opacity-45'"
                    viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"
                >
                  <circle cx="9" cy="5" r="1.8" /><circle cx="15" cy="5" r="1.8" />
                  <circle cx="9" cy="12" r="1.8" /><circle cx="15" cy="12" r="1.8" />
                  <circle cx="9" cy="19" r="1.8" /><circle cx="15" cy="19" r="1.8" />
                </svg>
                <span class="text-left">{{ t(setting.title) }}</span>
              </span>
            </button>
          </div>
        </TransitionGroup>
      </div>
      <div class="w-4/5">
        <!-- 分类切换过渡：复用全局 page-curtain（淡入 + 上浮），key 驱动 -->
        <Transition name="page-curtain" mode="out-in">
        <div v-if="displaySetting" :key="displaySetting.title" class="min-h-[280px]">
          <!-- 快捷键分组（已拆为独立组件） -->
          <ShortcutSettings v-if="displaySetting.type === 'shortcut'" />

          <!-- 关于：应用信息 / 主页 / 检查更新（已拆为独立组件） -->
          <AboutSettings v-else-if="displaySetting.type === 'about'" />

          <!-- 智能剪贴板专属块（已拆为独立组件）：与下方通用渲染块并存，
               同屏展示「智能剪贴板处理块 + AI 分析子组卡片」 -->
          <SmartSettings v-if="displaySetting.type === 'smart'" />

          <!-- 通用渲染块（剪贴板/灵动岛/通用/智能与AI 的子组卡片 + 搜索结果）：
               子分组循环渲染分节卡片，卡片内复用同一套设置项控件分支。
               shortcut/about 有独立分支（上方），nav 有独立分支（下方），此处排除 -->
          <div v-if="displaySetting.type !== 'nav' && displaySetting.type !== 'shortcut' && displaySetting.type !== 'about'"
               class="flex flex-col gap-3">
            <!-- 子分组分节卡片：每子组一张（标题行 + 该节设置项）；
                 无命中项的子组（如搜索空结果）不渲染空卡片 -->
            <template v-for="(child, ci) in displaySetting.children ?? []" :key="ci">
              <ul
                  v-if="child.items.length"
                  class="glass-card relative z-10 rounded-2xl shadow-soft"
                  :class="child.title === 'setting.subgroups.appearance'
                    ? 'before:absolute before:inset-x-6 before:top-0 before:h-px before:bg-gradient-to-r before:from-transparent before:via-gold/50 before:to-transparent before:content-[\'\']'
                    : ''"
              >
              <li class="border-b border-accent p-4 pb-2 text-xs uppercase tracking-wide text-ink-faint">
                {{ t(child.title) }}
                <div
                    v-if="child.title === 'setting.subgroups.appearance'"
                    class="mt-1 text-xs font-normal normal-case leading-relaxed tracking-normal text-ink-soft"
                >{{ t('setting.subgroups.appearance_desc') }}</div>
              </li>
              <!-- 宽控件项（配色分段器 / AI 提供商：分段器 + JSON 编辑器）纵向布局占满整行，其余保持左标签右控件两栏 -->
              <template v-for="(item, itemIndex) in child.items" :key="itemIndex">
              <li
                  class="p-4"
                  :class="isWideSettingItem(item) ? 'flex flex-col items-stretch gap-2' : 'flex flex-wrap items-center justify-between gap-4'">
                <div v-if="item.id !== 'color_scheme' || searchMode">
                  <SettingItemLabel
                      :text="t(item.label)"
                      :search="settingSearch.trim()"
                      :highlight="searchMode"
                      :expandable="item.type === 'input' && item.id === 'image_limit'"
                      :expanded="imageCacheOpsOpen"
                      :tip="t('setting.general.image_cache_ops')"
                      :badge="item.groupTitle ? t(item.groupTitle) : ''"
                      @toggle="toggleImageCacheOps"
                  />
                  <div v-if="item.type === 'action' && item.id === 'clear_database' && (clearMsg || undoActive)"
                       class="mt-1 flex flex-wrap items-center gap-2 text-xs">
                    <span class="text-ink-faint">
                      {{ undoActive ? t('setting.general.clear_undo_hint', { time: undoRemainingLabel }) : clearMsg }}
                    </span>
                    <!-- 撤回：窗口期内整表恢复清空前的数据 -->
                    <button
                        v-if="undoActive"
                        type="button"
                        class="btn-soft px-2 py-0.5 text-xs text-gold"
                        @click="undoClearDatabase"
                    >
                      {{ t('setting.general.clear_undo_btn') }}
                    </button>
                  </div>
                  <!-- 导入确认态：名称下方红字强调替换式覆盖语义（覆盖不可逆，选错文件有代价） -->
                  <div v-if="item.type === 'action' && item.id === 'import_data' && showImportConfirm"
                       class="mt-1 text-xs text-danger">
                    {{ t('setting.general.import_confirm_text') }}
                  </div>
                </div>
                <!-- 控件侧容器挂悬停说明（<label>_tip，未配置不弹）：气泡贴着胶囊按钮/输入框出现，
                     与标题栏切换配色等 v-tip 行为一致；控件自带的更具体 tip 在其上优先生效 -->
                <div class="shrink-0" :class="isWideSettingItem(item) ? 'w-full' : 'w-56'" v-tip="settingTip(item.label)">
                  <!-- AI 子组的全部设置项控件（已拆为独立组件；搜索态下也可在此渲染） -->
                  <SmartAiControls v-if="isSmartAiItemId(item.id)" :item="item" />
                  <!-- 剪贴板分组的全部设置项控件（已拆为独立组件；搜索态下也可在此渲染） -->
                  <ClipboardSettings v-if="isClipboardItemId(item.id)" :item="item" />
                  <!-- 通用分组的全部设置项控件（已拆为独立组件；搜索态下也可在此渲染） -->
                  <GeneralSettings v-if="isGeneralItemId(item.id)" :item="item" />
                  <!-- 灵动岛提示：复制/粘贴时屏幕顶部胶囊反馈 -->
                  <UiToggleSwitch
                      v-else-if="item.type === 'checkbox' && item.id === 'island_hint'"
                      :model-value="islandEnabled"
                      :tip-on="t('setting.general.island_tip_on')" :tip-off="t('setting.general.island_tip_off')"
                      :label="t('setting.general.island_hint')"
                      @change="onIslandToggle"
                  />
                  <!-- 灵动岛出现延迟 / 停留时长：自由输入毫秒值（默认值见占位提示，失焦钳制生效） -->
                  <SettingInput
                      v-else-if="item.type === 'input' && item.id === 'island_delay'"
                      v-model="islandDelayInput"
                      :placeholder="t('setting.general.island_delay_placeholder')"
                      @save="saveIslandDelay"
                  />
                  <SettingInput
                      v-else-if="item.type === 'input' && item.id === 'island_duration'"
                      v-model="islandDurationInput"
                      :placeholder="t('setting.general.island_duration_placeholder')"
                      @save="saveIslandDuration"
                  />
                </div>
                <!-- 图片缓存展开区：名称前箭头切换（默认折叠）；跨全行布局，进度条不再被右列宽度挤压 -->
                <div
                    v-if="item.type === 'input' && item.id === 'image_limit'"
                    class="collapse-wrap w-full min-w-0 basis-full"
                    :class="{ 'is-open': imageCacheOpsOpen }"
                >
                  <div>
                    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
                  <div class="h-1.5 min-w-40 flex-1 overflow-hidden rounded-full bg-secondary">
                    <div
                        class="h-full rounded-full bg-gold transition-[width] duration-500"
                        :style="{ width: imageCachePercent + '%' }"
                    />
                  </div>
                  <span class="whitespace-nowrap text-xs text-ink-soft">{{ imageCacheUsageText }}</span>
                  <!-- 立即清理：两步确认（与清空数据库同款），确认后进入 5 秒撤回窗口 -->
                  <button
                      v-if="!showCacheCleanConfirm"
                      type="button"
                      class="btn-soft whitespace-nowrap rounded-full px-3 py-1 text-xs text-danger"
                      @click="requestCacheCleanConfirm"
                  >
                    {{ t('setting.general.image_cache_clean_now') }}
                  </button>
                  <div v-else class="flex gap-2">
                    <button
                        type="button"
                        class="btn-soft whitespace-nowrap rounded-full px-3 py-1 text-xs text-danger disabled:opacity-50"
                        :disabled="imageCacheCleaning"
                        @click="confirmCleanImageCache"
                    >
                      {{ imageCacheCleaning ? t('setting.general.image_cache_cleaning') : t('setting.general.image_cache_clean_confirm') }}
                    </button>
                    <button
                        type="button"
                        class="btn-soft whitespace-nowrap rounded-full px-3 py-1 text-xs disabled:opacity-50"
                        :disabled="imageCacheCleaning"
                        @click="cancelCacheCleanConfirm"
                    >
                      {{ t('common.cancel') }}
                    </button>
                  </div>
                  <!-- 打开缓存：资源管理器查看图片缓存目录 -->
                  <button
                      type="button"
                      class="btn-soft whitespace-nowrap rounded-full px-3 py-1 text-xs"
                      @click="openImageCacheFolder"
                  >
                    {{ t('setting.general.image_cache_open') }}
                  </button>
                  <!-- 清理结果 / 5 秒撤回窗口提示（与清空数据库同款：倒计时 + 撤回按钮） -->
                  <div
                      v-if="cacheUndoActive || cacheMsg"
                      class="flex w-full min-w-0 basis-full flex-wrap items-center gap-2 text-xs"
                  >
                    <span class="text-ink-faint">
                      {{ cacheUndoActive ? t('setting.general.image_cache_undo_hint', { mb: cacheFreedMb, n: cacheUndoRemaining }) : cacheMsg }}
                    </span>
                    <button
                        v-if="cacheUndoActive"
                        type="button"
                        class="btn-soft px-2 py-0.5 text-xs text-gold"
                        @click="undoImageCleanup"
                    >
                      {{ t('setting.general.clear_undo_btn') }}
                    </button>
                  </div>
                    </div>
                  </div>
                </div>
                <!-- AI 连接测试结果：显示在测试按钮下方（跨全行），错误格式化为状态行 + 可读原因 -->
                <div v-if="item.type === 'action' && item.id === 'ai_test' && aiTestState !== 'idle'"
                     class="w-full min-w-0 basis-full text-xs">
                  <span :class="aiTestState === 'testing' ? 'text-ink-faint' : aiTestState === 'ok' ? aiTestLatencyClass : 'text-danger'">
                    {{ aiTestState === 'testing' ? t('setting.general.ai_testing')
                      : aiTestState === 'ok' ? t('setting.general.ai_test_ok', { ms: aiTestLatency })
                      : t('setting.general.ai_test_fail_brief') }}
                  </span>
                  <!-- 主窗口显示完整错误：状态行 + 可读原因 + 完整原文（灵动岛只提示关键内容） -->
                  <div v-if="aiTestState === 'fail' && aiTestError"
                       class="mt-1 rounded-lg border border-danger/30 bg-danger/5 px-2.5 py-2">
                    <div v-if="aiTestParsed.status" class="text-[11px] font-medium tracking-wide text-danger/80">{{ aiTestParsed.status }}</div>
                    <div v-if="aiTestParsed.message !== aiTestParsed.full" class="mt-0.5 leading-relaxed text-danger">{{ aiTestParsed.message }}</div>
                    <div class="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-danger/70">{{ aiTestParsed.full }}</div>
                  </div>
                </div>
              </li>
              <!-- 外观分组：配色分段器正下方按档位联动——
                   自定义档渲染三锚点编辑面板；内置档（跟随系统/米色/浅色/深色）渲染只读概览 -->
              <li
                  v-if="child.title === 'setting.subgroups.appearance' && item.id === 'color_scheme' && !searchMode"
                  class="border-t border-accent p-4"
              >
                <ThemeManager v-if="scheme === 'custom'" />
                <ThemeSchemeOverview v-else :mode="scheme" :scheme="resolvedScheme" />
              </li>
              </template>
              </ul>
            </template>

            <!-- 搜索态辅助区：标题命中的分组跳转入口 + 无任何匹配时的空态提示 -->
            <template v-if="searchMode">
              <div v-if="matchedGroups.length" class="glass-card rounded-2xl p-4 shadow-soft">
                <div class="mb-2 text-xs uppercase tracking-wide text-ink-faint">{{ t('setting.search.jump') }}</div>
                <div class="flex flex-wrap gap-2">
                  <button
                      v-for="g in matchedGroups"
                      :key="g.title"
                      type="button"
                      class="btn-soft px-3 py-1.5 text-xs"
                      @click="clearSearchAndGo(g)"
                  >
                    {{ t(g.title) }}
                  </button>
                </div>
              </div>
              <p
                  v-if="!searchResultGroup.items.length && !matchedGroups.length"
                  class="mt-6 text-center text-xs text-ink-faint"
              >
                {{ t('setting.search.empty') }}
              </p>
            </template>

            <!-- 灵动岛 API / Webhook 出站推送：第三方集成入口（已拆为独立组件）。
                 用 activeSetting（非 displaySetting）守卫，搜索态不重复出现 -->
            <IslandSettings
                v-if="islandCardsVisible"
                :search-mode="searchMode"
                :search-query="settingSearch"
            />

          </div>

          <!-- 导航栏设置（已拆为独立组件）：tab 顺序与显示开关 -->
          <NavSettings v-else-if="displaySetting.type === 'nav'" />
        </div>
        </Transition>
      </div>
    </div>
  </div>
</template>

