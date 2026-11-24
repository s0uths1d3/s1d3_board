/**
 * 剪贴板分组的共享状态（模块级单例）。
 * 设置搜索会把剪贴板设置项渲染到「搜索结果虚拟分组」里，单项控件可能在任意分组激活时
 * 被挂载；状态不能放在「按分组只挂载一次」的父组件中。这里统一持有各控件绑定值、
 * 持久化 watch 与异步加载入口，SettingMain 仅保留标题区/图片缓存展开区所需的符号。
 */
import { computed, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import dbService from '~/src/db/dbService';
import statsService from '~/src/statistics/statsService';
import {
  DEFAULT_IMAGE_CACHE_MB,
  DEFAULT_MAX_SAVE_COUNT,
  type ImageFileInfo,
} from '~/src/core/db/repositories/clipboardRepository';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useTooltipEnabled } from '~/composables/useTooltipEnabled';
import { useTooltipWrap, setTooltipWrapEnabled } from '~/composables/useTooltipWrap';
import { usePopupPosition, setPopupPositionMode, type PopupPositionMode } from '~/composables/usePopupPosition';
import {
  usePrivacyPause, setPrivacyPaused,
  useSensitiveFilter, setSensitiveFilterEnabled,
} from '~/composables/usePrivacySettings';
import {
  useIgnoredApps, ensureIgnoredAppsLoaded,
  addIgnoredApp, removeIgnoredApp,
} from '~/composables/useIgnoredApps';
import { useI18n } from '~/composables/useI18n';
import {
  SNIP_MASK_OPACITY_DEFAULT,
  ensureSnipSettingsLoaded,
  setSnipAutoCopy,
  setSnipAutoHistory,
  setSnipCaptureCursor,
  setSnipCaptureScope,
  setSnipDelaySec,
  setSnipEnabled,
  setSnipFormat,
  setSnipMaskOpacity,
  setSnipOcrLang,
  setSnipSaveDir,
  setSnipUploadUrl,
  useSnipAutoCopy,
  useSnipAutoHistory,
  useSnipCaptureCursor,
  useSnipCaptureScope,
  useSnipDelaySec,
  useSnipEnabled,
  useSnipFormat,
  useSnipMaskOpacity,
  useSnipOcrLang,
  useSnipSaveDir,
  useSnipUploadUrl,
} from '~/src/snip/snipSettings';

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

/** 剪贴板分组的全部设置项 id：SettingMain 用它把整组分支收敛为单一组件 */
export const CLIPBOARD_ITEM_IDS: ReadonlySet<string> = new Set([
  'clipboard_limit', 'image_limit', 'clip_retention', 'popup_position',
  'tooltip_window', 'tooltip_wrap', 'paste_restore_clipboard',
  'privacy_pause', 'sensitive_filter', 'ignored_apps',
  'snip_enabled', 'snip_auto_copy', 'snip_auto_history', 'snip_delay',
  'snip_capture_cursor', 'snip_capture_scope', 'snip_ocr_lang', 'snip_upload_url',
  'snip_format', 'snip_mask_opacity', 'snip_save_dir',
]);

export function isClipboardItemId(id: string): boolean {
  return CLIPBOARD_ITEM_IDS.has(id);
}

// ===== 数量上限：剪贴板最大条数 / 图片缓存磁盘上限（MB）=====
const maxLimit = ref('');
/** 图片缓存磁盘上限（MB）：留空/无效时清理策略回落默认 256MB（DEFAULT_IMAGE_CACHE_MB） */
const imageLimit = ref('');

// 实时保存：逐字符输入加 400ms 防抖，停顿后统一落库（避免每键一次写库）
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
/** 立即执行所有未落库的防抖写入（组件卸载前调用） */
export function flushClipboardPendingWrites(): void {
  for (const { timer, write } of pendingWrites.values()) {
    clearTimeout(timer);
    void write().catch(() => {});
  }
  pendingWrites.clear();
}

/** 数量/上限类输入写库前钳制：空 / 非数字 / ≤0 一律落默认值并回写输入框 */
async function persistClampedCount(key: string, model: { value: string }, fallback: number): Promise<void> {
  const parsed = parseInt(model.value ?? '', 10);
  const valid = Number.isFinite(parsed) && parsed > 0 ? String(parsed) : String(fallback);
  await dbService.setKeyValue(key, valid);
  if (model.value !== valid) model.value = valid;
}

watch(maxLimit, () => {
  debouncePersist('max_save_count', () => persistClampedCount('max_save_count', maxLimit, DEFAULT_MAX_SAVE_COUNT));
});
watch(imageLimit, () => {
  debouncePersist('image_cache_max_mb', () => persistClampedCount('image_cache_max_mb', imageLimit, DEFAULT_IMAGE_CACHE_MB));
});

export { maxLimit, imageLimit };

// ===== 保留天数（过期清理）：永久/7/30/90/365（clip_retention_days KV，''=永久）=====
const retentionOptions = computed(() => [
  { value: '', label: t('setting.general.retention_forever') },
  ...['7', '30', '90', '365'].map((d) => ({ value: d, label: t('setting.general.retention_days', { days: d }) })),
]);
const clipRetentionDays = ref('');
const retentionLabel = computed(() =>
  retentionOptions.value.find((o) => o.value === clipRetentionDays.value)?.label ?? '',
);
async function selectRetention(value: string) {
  if (value === clipRetentionDays.value) return;
  clipRetentionDays.value = value;
  await dbService.setKeyValue('clip_retention_days', value);
  const purged = await dbService.purgeExpiredClips().catch(() => 0);
  showHint(purged > 0
    ? t('setting.general.retention_purged', { count: purged })
    : t('setting.general.retention_saved'));
}
export { retentionOptions, clipRetentionDays, retentionLabel, selectRetention };

// 粘贴后恢复原剪贴板：粘贴完成约 1 秒后把粘贴前内容写回（默认关闭；pasteUtil 消费此开关）
const pasteRestoreEnabled = ref(false);
async function onPasteRestoreToggle(val: boolean) {
  await dbService.setKeyValue('paste_restore_clipboard', val ? '1' : '0');
  showHint(val ? t('setting.general.paste_restore_on') : t('setting.general.paste_restore_off'));
}
export { pasteRestoreEnabled, onPasteRestoreToggle };

// ===== 窗口弹出位置（快捷键唤出主窗口时的落点） =====
const { popupPositionMode } = usePopupPosition();
/** 三个候选模式：光标处 / 上次打开位置 / 光标所在屏幕居中 */
const POPUP_POSITION_OPTIONS = computed<{ value: PopupPositionMode; label: string; tip: string }[]>(() => [
  { value: 'cursor', label: t('setting.general.popup_positions.cursor'), tip: t('setting.general.popup_positions.cursor_tip') },
  { value: 'last', label: t('setting.general.popup_positions.last'), tip: t('setting.general.popup_positions.last_tip') },
  { value: 'center', label: t('setting.general.popup_positions.center'), tip: t('setting.general.popup_positions.center_tip') },
]);
/** 切换弹出位置模式并持久化（UiSegmented 回传字符串值，此处收敛为模式类型） */
function selectPopupPosition(v: string) {
  const mode = v as PopupPositionMode;
  void setPopupPositionMode(mode);
  showHint(t('setting.general.popup_position_saved'));
}
export { popupPositionMode, POPUP_POSITION_OPTIONS, selectPopupPosition };

// ===== 预览（tooltip）与隐私开关 =====
/** 是否开启悬停提示窗口（tooltip），与主窗口共享同一状态 */
const { tooltipEnabled } = useTooltipEnabled();
watch(tooltipEnabled, async (val) => {
  await dbService.setKeyValue('tooltip_enabled', val ? '1' : '0');
});
export { tooltipEnabled };

/** 剪贴板预览（tooltip）换行开关：默认关闭（不折行，超宽横向滚动），共享 composable 单例状态 */
const { tooltipWrapEnabled } = useTooltipWrap();
async function onTooltipWrapToggle(val: boolean) {
  await setTooltipWrapEnabled(val);
  showHint(val ? t('setting.general.tooltip_wrap_on') : t('setting.general.tooltip_wrap_off'));
}
export { tooltipWrapEnabled, onTooltipWrapToggle };

/** 隐私模式（暂停记录）开关：开启后监听管道不处理任何剪贴板更新（托盘菜单同款开关，共用状态源） */
const { privacyPaused } = usePrivacyPause();
async function onPrivacyPauseToggle(val: boolean) {
  await setPrivacyPaused(val);
  showHint(val ? t('setting.general.privacy_pause_on') : t('setting.general.privacy_pause_off'));
}

/** 敏感内容防护开关：命中卡号/验证码/密码形态的文本不落库（检测规则见 src/privacy/sensitive.ts） */
const { sensitiveFilterEnabled } = useSensitiveFilter();
async function onSensitiveFilterToggle(val: boolean) {
  await setSensitiveFilterEnabled(val);
  showHint(val ? t('setting.general.sensitive_on') : t('setting.general.sensitive_off'));
}
export { privacyPaused, onPrivacyPauseToggle, sensitiveFilterEnabled, onSensitiveFilterToggle };

// ===== 来源应用忽略名单：名单内应用复制的内容不落库不弹岛（useIgnoredApps 共享状态源）=====
const { ignoredApps } = useIgnoredApps();
const ignoredAppsPanelOpen = ref(false);
const ignoredAppInput = ref('');
/** 已粘贴过的应用清单（去重 + 条数）：面板首次展开时从 DB 拉取（默认列表，点选切换忽略） */
const distinctApps = ref<{ app: string; cnt: number }[]>([]);
const distinctAppsLoading = ref(false);
async function toggleIgnoredAppsPanel() {
  ignoredAppsPanelOpen.value = !ignoredAppsPanelOpen.value;
  // 每次展开都刷新运行中进程清单（进程会变；快照枚举毫秒级，失败静默回退）
  if (ignoredAppsPanelOpen.value) void loadRunningApps();
  if (!ignoredAppsPanelOpen.value || distinctApps.value.length > 0) return;
  distinctAppsLoading.value = true;
  try {
    await Promise.all([ensureIgnoredAppsLoaded(), dbService.ensureDbInitialized()]);
    distinctApps.value = await dbService.fetchDistinctSourceApps();
  } catch { /* 拉取失败留空列表，名单管理不受影响 */ }
  finally { distinctAppsLoading.value = false; }
  // 展开即拉应用图标（缓存命中 + Rust 实时提取回填）：写入即生效，失败静默回退首字母占位
  ensureIgnoredAppIcons([...distinctApps.value.map((r) => r.app), ...ignoredApps.value]);
}
/** 点选已粘贴应用：已忽略则移除，未忽略则加入 */
async function toggleIgnoreApp(app: string) {
  if (ignoredApps.value.includes(app)) {
    await removeIgnoredApp(app);
    showHint(t('setting.general.ignored_apps_removed', { name: app }));
  } else {
    await addIgnoredApp(app);
    showHint(t('setting.general.ignored_apps_added', { name: app }));
  }
  ensureIgnoredAppIcons([app]);
}
/** 手动输入添加（进程名，自动小写归一） */
async function addManualIgnoredApp() {
  const name = ignoredAppInput.value.trim();
  if (!name) return;
  await addIgnoredApp(name);
  ignoredAppInput.value = '';
  showHint(t('setting.general.ignored_apps_added', { name: name.toLowerCase() }));
  ensureIgnoredAppIcons([name.toLowerCase()]);
}
/** 合并展示行：手动添加（无历史记录）的应用补入列表，已忽略置顶、其余按复制条数降序 */
const mergedIgnoredRows = computed(() => {
  const recorded = new Set(distinctApps.value.map((r) => r.app));
  const rows = [
    ...distinctApps.value,
    ...ignoredApps.value.filter((a) => !recorded.has(a)).map((app) => ({ app, cnt: 0 })),
  ];
  return rows.sort((a, b) => {
    const ai = ignoredApps.value.includes(a.app) ? 0 : 1;
    const bi = ignoredApps.value.includes(b.app) ? 0 : 1;
    if (ai !== bi) return ai - bi;
    return b.cnt - a.cnt;
  });
});
/** 应用图标（app_icons 表缓存 + 未命中时 Rust 按名实时提取回填；PNG data URL） */
const appIcons = ref(new Map<string, string>());
/** 批量拉取应用图标：命中即写入 Map（缓存语义只增不改，无过期竞态）；失败静默回退首字母 */
function ensureIgnoredAppIcons(names: string[]) {
  const missing = [...new Set(names)].filter((n) => n && !appIcons.value.has(n));
  if (missing.length === 0) return;
  void statsService.fetchAppIcons(missing).then((got) => {
    for (const [name, icon] of got) appIcons.value.set(name, icon);
  }).catch(() => { /* 图标获取失败：条目回退显示首字母占位 */ });
}
/** 无图标时的字母占位（进程名首字符大写，与统计页应用榜同款） */
function appInitial(app: string): string {
  return app.charAt(0).toUpperCase();
}
/** 手动输入建议下拉开关（focus 展开 / blur 收起；建议项 mousedown.prevent 防 blur 吞点击） */
const appSuggestOpen = ref(false);
/** 当前运行中的进程名（Rust Toolhelp 枚举，小写去重；面板展开时刷新） */
const runningApps = ref<string[]>([]);
/** 系统进程噪音：永远不值得忽略、只会污染建议列表的常见内核/系统进程（小写） */
const SYSTEM_PROCESS_NOISE = new Set([
  'system', 'idle', 'registry', 'memcompression', 'svchost', 'dwm', 'wininit', 'winlogon',
  'csrss', 'smss', 'lsass', 'services', 'spoolsv', 'explorer', 'conhost', 'dllhost',
  'runtimebroker', 'searchhost', 'shellexperiencehost', 'startmenuexperiencehost', 'textinputhost',
  'sihost', 'ctfmon', 'fontdrvhost', 'wudfhost', 'audiodg', 'securityhealthservice',
  'securityhealthsystray', 'widgetservice', 'widgets', 'msedgewebview2',
]);
async function loadRunningApps() {
  try {
    runningApps.value = await invoke<string[]>('list_process_names');
  } catch { /* 平台不支持/枚举失败：建议回退为已记录应用 */ }
}
/** 输入匹配建议：运行中进程 + 已记录应用合并（去重、过滤系统噪音与已在名单项），
 *  前缀命中优先 → 运行中优先 → 复制条数降序，最多 5 条 */
const appInputSuggestions = computed(() => {
  const q = ignoredAppInput.value.trim().toLowerCase();
  if (!q) return [];
  const known = new Map(mergedIgnoredRows.value.map((r) => [r.app, r.cnt]));
  const candidates = new Map<string, { app: string; cnt: number; running: boolean }>();
  for (const app of runningApps.value) {
    if (!SYSTEM_PROCESS_NOISE.has(app)) candidates.set(app, { app, cnt: known.get(app) ?? 0, running: true });
  }
  for (const r of mergedIgnoredRows.value) {
    const prev = candidates.get(r.app);
    candidates.set(r.app, { app: r.app, cnt: r.cnt, running: prev?.running ?? false });
  }
  return [...candidates.values()]
      .filter((c) => c.app.includes(q) && !ignoredApps.value.includes(c.app))
      .sort((a, b) => {
        const ap = a.app.startsWith(q) ? 0 : 1;
        const bp = b.app.startsWith(q) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        if (a.running !== b.running) return a.running ? -1 : 1;
        return b.cnt - a.cnt;
      })
      .slice(0, 5);
});
/** 点选输入建议：加入忽略名单并清空输入（与手动添加同链路） */
async function pickAppSuggestion(app: string) {
  await addIgnoredApp(app);
  ignoredAppInput.value = '';
  appSuggestOpen.value = false;
  showHint(t('setting.general.ignored_apps_added', { name: app }));
  ensureIgnoredAppIcons([app]);
}
export {
  ignoredApps, ignoredAppsPanelOpen, ignoredAppInput, distinctApps, distinctAppsLoading,
  toggleIgnoredAppsPanel, toggleIgnoreApp, addManualIgnoredApp, mergedIgnoredRows,
  appIcons, appInitial, appSuggestOpen, appInputSuggestions, pickAppSuggestion,
};

// ===== 截图（snip）：开关 / 自动复制 / 自动入历史 / 保存格式 / 遮罩暗度 / 默认目录 =====
const snipEnabled = useSnipEnabled();
const snipAutoCopy = useSnipAutoCopy();
const snipAutoHistory = useSnipAutoHistory();
const snipFormat = useSnipFormat();
const snipSaveDir = useSnipSaveDir();
const snipCaptureCursor = useSnipCaptureCursor();
const snipCaptureScope = useSnipCaptureScope();
const snipCaptureScopeLabel = computed(() => t(
  snipCaptureScope.value === 'cursor'
    ? 'setting.general.snip_capture_scope_cursor'
    : 'setting.general.snip_capture_scope_all',
));
const snipCaptureScopeOptions = computed(() => [
  { value: 'all', label: t('setting.general.snip_capture_scope_all') },
  { value: 'cursor', label: t('setting.general.snip_capture_scope_cursor') },
]);
const snipOcrLangInput = ref('');
const snipUploadUrlInput = ref('');
const snipDelayInput = ref('');
const snipMaskOpacityInput = ref('');
const snipSaveDirInput = ref('');
const snipFormatOptions = [
  { value: 'png', label: 'PNG' },
  { value: 'jpeg', label: 'JPEG' },
];
const snipFormatLabel = computed(() =>
  snipFormatOptions.find((o) => o.value === snipFormat.value)?.label ?? '',
);
async function onSnipEnabledToggle(val: boolean) {
  await setSnipEnabled(val);
  showHint(val ? t('setting.general.snip_enabled_on') : t('setting.general.snip_enabled_off'));
}
async function onSnipAutoCopyToggle(val: boolean) {
  await setSnipAutoCopy(val);
  showHint(val ? t('setting.general.snip_auto_copy_on') : t('setting.general.snip_auto_copy_off'));
}
async function onSnipAutoHistoryToggle(val: boolean) {
  await setSnipAutoHistory(val);
  showHint(val ? t('setting.general.snip_auto_history_on') : t('setting.general.snip_auto_history_off'));
}
async function onSnipCaptureCursorToggle(val: boolean) {
  await setSnipCaptureCursor(val);
  showHint(val ? t('setting.general.snip_capture_cursor_on') : t('setting.general.snip_capture_cursor_off'));
}
async function saveSnipDelay() {
  const n = Number(snipDelayInput.value);
  await setSnipDelaySec(Number.isFinite(n) ? n : 0);
  snipDelayInput.value = String(useSnipDelaySec().value);
  showHint(t('setting.general.snip_delay_saved'));
}
async function selectSnipFormat(value: string) {
  if (value === snipFormat.value) return;
  await setSnipFormat(value === 'jpeg' ? 'jpeg' : 'png');
  showHint(t('setting.general.snip_format_saved', { name: snipFormatLabel.value }));
}
async function saveSnipMaskOpacity() {
  const n = Number(snipMaskOpacityInput.value);
  await setSnipMaskOpacity(Number.isFinite(n) ? n : SNIP_MASK_OPACITY_DEFAULT);
  snipMaskOpacityInput.value = String(useSnipMaskOpacity().value);
  showHint(t('setting.general.snip_mask_opacity_saved'));
}
async function saveSnipSaveDir() {
  await setSnipSaveDir(snipSaveDirInput.value.trim());
  showHint(t('setting.general.snip_save_dir_saved'));
}
/** 浏览选择默认保存目录（dialog 目录选择；取消不动现值） */
async function pickSnipSaveDir() {
  const dir = await open({ directory: true }).catch(() => null);
  if (!dir || typeof dir !== 'string') return;
  snipSaveDirInput.value = dir;
  await setSnipSaveDir(dir);
  showHint(t('setting.general.snip_save_dir_saved'));
}
/** 框选捕获范围：all = 全部显示器并集（可跨屏框选）；cursor = 仅光标所在屏 */
async function selectSnipCaptureScope(value: string) {
  const scope = value === 'cursor' ? 'cursor' : 'all';
  if (scope === snipCaptureScope.value) return;
  await setSnipCaptureScope(scope);
  showHint(t('setting.general.snip_capture_scope_saved'));
}
/** OCR 识别语言（BCP-47，如 zh-Hans-CN / en-US；留空 = 系统默认语言） */
async function saveSnipOcrLang() {
  await setSnipOcrLang(snipOcrLangInput.value.trim());
  snipOcrLangInput.value = useSnipOcrLang().value;
  showHint(t('setting.general.snip_ocr_lang_saved'));
}
/** 上传地址（https；留空 = 隐藏截图工具栏「上传」入口） */
async function saveSnipUploadUrl() {
  await setSnipUploadUrl(snipUploadUrlInput.value.trim());
  snipUploadUrlInput.value = useSnipUploadUrl().value;
  showHint(t('setting.general.snip_upload_url_saved'));
}
export {
  snipEnabled, snipAutoCopy, snipAutoHistory, snipFormat, snipSaveDir,
  snipCaptureCursor, snipCaptureScope, snipCaptureScopeLabel, snipCaptureScopeOptions,
  snipOcrLangInput, snipUploadUrlInput, snipDelayInput, snipMaskOpacityInput, snipSaveDirInput,
  snipFormatOptions, snipFormatLabel,
  onSnipEnabledToggle, onSnipAutoCopyToggle, onSnipAutoHistoryToggle, onSnipCaptureCursorToggle,
  saveSnipDelay, selectSnipFormat, saveSnipMaskOpacity, saveSnipSaveDir, pickSnipSaveDir,
  selectSnipCaptureScope, saveSnipOcrLang, saveSnipUploadUrl,
};

// ===== 图片缓存占用可视化 + 手动清理（上次做的磁盘清理策略缺闭环：填了上限但看不到实际占用）=====
const imageCacheUsedBytes = ref<number | null>(null);
const imageCacheCleaning = ref(false);
/** 操作区（立即清理/打开缓存）折叠态：默认折叠，避免按钮挤出设置面板右缘 */
const imageCacheOpsOpen = ref(false);

/** 上限标签：未设置/无效时按默认 256MB 显示（与仓储清理口径一致） */
const imageCacheLimitLabel = computed(() => {
  const parsed = parseInt(imageLimit.value ?? '', 10);
  return String(Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IMAGE_CACHE_MB);
});

/** 占用进度百分比（上限钳制 100%；未知时 0） */
const imageCachePercent = computed(() => {
  if (imageCacheUsedBytes.value === null) return 0;
  const limitBytes = Number(imageCacheLimitLabel.value) * 1024 * 1024;
  if (limitBytes <= 0) return 0;
  return Math.min(100, (imageCacheUsedBytes.value / limitBytes) * 100);
});

const imageCacheUsageText = computed(() => {
  const limit = imageCacheLimitLabel.value;
  if (imageCacheUsedBytes.value === null) return t('setting.general.image_cache_usage_unknown', { limit });
  const mb = imageCacheUsedBytes.value / 1024 / 1024;
  const used = mb < 10 ? mb.toFixed(1) : String(Math.round(mb));
  return t('setting.general.image_cache_usage', { used, limit });
});

/** 查询磁盘图片目录实际占用（Rust list_clipboard_image_files 返回文件名+字节数） */
async function refreshImageCacheUsage(): Promise<void> {
  try {
    const files = await invoke<ImageFileInfo[]>('list_clipboard_image_files');
    imageCacheUsedBytes.value = (files ?? []).reduce((s, f) => s + (f.size ?? 0), 0);
  } catch {
    imageCacheUsedBytes.value = null;
  }
}

/** 打开缓存：系统资源管理器查看图片缓存目录（%APPDATA%/S1d3Board/images，路径由 Rust 命令解析） */
async function openImageCacheFolder(): Promise<void> {
  try {
    await invoke('open_image_cache_dir');
  } catch (e) {
    console.error('打开图片缓存目录失败:', e);
    showHint(t('setting.general.image_cache_open_failed'), 'error');
  }
}

/** 立即清理（与清空数据库同款交互）：两步确认 → 清理（只删行，文件延迟）→ 5 秒撤回窗口 → 真删文件 */
const showCacheCleanConfirm = ref(false);
const cacheMsg = ref('');
// ===== 5 秒撤回窗口：清理只删条目行（备份到 image_cleanup_backup），文件待窗口结束才删除，期间可整体恢复 =====
const cacheUndoActive = ref(false);
const cacheUndoRemaining = ref(5);
const cacheFreedMb = ref('0');
let cacheUndoCountdownTimer: ReturnType<typeof setInterval> | null = null;
let cacheUndoExpireTimer: ReturnType<typeof setTimeout> | null = null;

const stopCacheUndoTimers = () => {
  if (cacheUndoCountdownTimer) {
    clearInterval(cacheUndoCountdownTimer);
    cacheUndoCountdownTimer = null;
  }
  if (cacheUndoExpireTimer) {
    clearTimeout(cacheUndoExpireTimer);
    cacheUndoExpireTimer = null;
  }
};

/** 窗口自然结束：真正删除待删文件 + 丢弃备份（失败无碍：下次启动迁移兜底清理遗留备份） */
async function expireCacheUndoWindow() {
  try {
    await dbService.finalizeImageCleanup();
  } catch { /* 下次启动兜底 */ }
}

/** 撤回清理：恢复被淘汰的条目、丢弃待删文件清单（文件从未离开原位，无需恢复文件） */
async function undoImageCleanup() {
  if (!cacheUndoActive.value) return;
  stopCacheUndoTimers();
  cacheUndoActive.value = false;
  try {
    await dbService.undoImageCleanup();
    cacheMsg.value = t('setting.general.image_cache_undo_done');
    await refreshImageCacheUsage();
  } catch (e) {
    console.error('撤回图片缓存清理失败:', e);
    cacheMsg.value = t('setting.general.image_cache_failed');
  }
}

/** 确认清理（两步确认后）：复用启动/新图入库同款清理实现，完成后按结果差异化反馈 */
async function confirmCleanImageCache(): Promise<void> {
  if (imageCacheCleaning.value) return;
  imageCacheCleaning.value = true;
  showCacheCleanConfirm.value = false;
  cacheMsg.value = '';
  try {
    // 连续清理：终结上一轮未过期的撤回窗口（本轮清理会覆盖备份表与待删清单，语义与清空数据库一致）
    stopCacheUndoTimers();
    cacheUndoActive.value = false;
    const result = await dbService.cleanupImageStorage();
    await refreshImageCacheUsage();
    if (result.failed) {
      showHint(t('setting.general.image_cache_failed'), 'error');
      return;
    }
    if (result.freedBytes <= 0) {
      // 无孤儿且未超上限：清理合法地无事可做——带占用/上限数字说明原因，避免「按钮没效果」的困惑
      showHint(t('setting.general.image_cache_clean_noop', { usage: imageCacheUsageText.value }));
      return;
    }
    // 开启 5 秒撤回窗口：文件尚未删除，倒计时归零后统一删除并丢弃备份
    cacheFreedMb.value = (result.freedBytes / 1024 / 1024).toFixed(1);
    cacheUndoRemaining.value = 5;
    cacheUndoActive.value = true;
    cacheUndoCountdownTimer = setInterval(() => {
      cacheUndoRemaining.value = Math.max(0, cacheUndoRemaining.value - 1);
    }, 1000);
    cacheUndoExpireTimer = setTimeout(() => {
      void expireCacheUndoWindow().then(() => {
        cacheUndoActive.value = false;
        cacheMsg.value = t('setting.general.image_cache_clean_done');
      });
    }, 5000);
  } catch {
    showHint(t('setting.general.image_cache_failed'), 'error');
  } finally {
    imageCacheCleaning.value = false;
  }
}

export {
  imageCacheOpsOpen, imageCachePercent, imageCacheUsageText, imageCacheCleaning,
  showCacheCleanConfirm, cacheMsg, cacheUndoActive, cacheUndoRemaining, cacheFreedMb,
  refreshImageCacheUsage, openImageCacheFolder, undoImageCleanup, confirmCleanImageCache,
};

/** 折叠/展开图片缓存操作区（模板中的标题箭头点击） */
function toggleImageCacheOps(): void {
  imageCacheOpsOpen.value = !imageCacheOpsOpen.value;
}
/** 两步确认：进入清理确认态 / 取消确认 */
function requestCacheCleanConfirm(): void {
  showCacheCleanConfirm.value = true;
}
function cancelCacheCleanConfirm(): void {
  showCacheCleanConfirm.value = false;
}
export { toggleImageCacheOps, requestCacheCleanConfirm, cancelCacheCleanConfirm };

// ===== 一次性加载入口：由 ClipboardSettings 在 onMounted 调用（幂等）=====
let clipboardLoadPromise: Promise<void> | null = null;

export function ensureClipboardSettingsLoaded(): Promise<void> {
  if (!clipboardLoadPromise) {
    clipboardLoadPromise = (async () => {
      maxLimit.value = await dbService.getKeyValue('max_save_count');
      imageLimit.value = await dbService.getKeyValue('image_cache_max_mb');
      // 保留天数（过期清理）：'' = 永久
      clipRetentionDays.value = (await dbService.getKeyValue('clip_retention_days')) || '';
      // 粘贴后恢复原剪贴板开关（默认关闭）
      pasteRestoreEnabled.value = (await dbService.getKeyValue('paste_restore_clipboard')) === '1';
      // 截图（snip）：设置一次性加载（遮罩暗度/目录/延时的输入框需同步字符串快照）
      await ensureSnipSettingsLoaded();
      snipMaskOpacityInput.value = String(useSnipMaskOpacity().value);
      snipSaveDirInput.value = useSnipSaveDir().value;
      snipDelayInput.value = String(useSnipDelaySec().value);
      snipOcrLangInput.value = useSnipOcrLang().value;
      snipUploadUrlInput.value = useSnipUploadUrl().value;
      // 图片缓存磁盘占用查询（失败显示统计中占位，不阻塞其余设置恢复）
      void refreshImageCacheUsage();
    })().catch(() => { /* 加载失败保持默认值 */ });
  }
  return clipboardLoadPromise;
}
