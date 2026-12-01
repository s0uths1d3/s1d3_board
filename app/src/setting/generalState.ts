/**
 * 通用分组的共享状态（模块级单例）。
 * 设置搜索会把通用分组的设置项渲染到「搜索结果虚拟分组」里，单项控件可能在任意分组
 * 激活时被挂载；状态不能放在「按分组只挂载一次」的父组件中。这里统一持有应用 / 外观 /
 * 待办提醒 / 数据管理四组的绑定值、持久化逻辑与异步加载入口。
 *
 * 清空数据库的 3 分钟撤回窗口必须保持模块作用域单例：设置页随 Tab 切换被卸载/重建，
 * 撤回状态若放组件内，切走即触发窗口终结把备份丢掉——用户「清空后切走再切回」就永远
 * 失去撤回机会。状态放模块级：切走仅隐藏 UI，倒计时继续，窗口内切回仍可撤回。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { enable, disable, isEnabled } from '@tauri-apps/plugin-autostart';
import dbService from '~/src/db/dbService';
import type { DataBundle } from '~/src/core/db/repositories/dataTransferRepository';
import { listAutoBackups, readAutoBackup } from '~/src/backup/autoBackup';
import { bus } from '~/src/core/events';
import { isTauri } from '~/utils/env';
import { notifyIsland } from '~/composables/useCopyIsland';
import { setFestivalEggEnabled, useFestivalEggEnabled } from '~/festival-eggs';
import { useMaskBlur, ensureMaskBlurLoaded, setMaskBlur, MASK_BLUR_DEFAULT } from '~/composables/useMaskBlur';
import { useColorScheme, setColorScheme, type ColorSchemeMode } from '~/composables/useColorScheme';
import { useTheme } from '~/composables/useTheme';
import { useI18n, setLocaleMode, LOCALES, type LocaleMode } from '~/composables/useI18n';
import { useTodoSmartRemind, setTodoSmartRemindEnabled } from '~/composables/useTodoSmartRemind';
import { useTodoSystemNotify, setTodoSystemNotifyEnabled } from '~/composables/useTodoSystemNotify';
import { useAutoHide, setAutoHideEnabled } from '~/composables/useAutoHide';
import { appUsageEnabled, setAppUsageEnabled } from '~/composables/useAppUsage';

const { localeMode, t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

/** 通用分组的全部设置项 id：SettingMain 用它把 15 条分支收敛为单一组件 */
export const GENERAL_ITEM_IDS: ReadonlySet<string> = new Set([
  'launch_at_startup', 'auto_hide', 'app_usage_tracking', 'replay_onboarding',
  'color_scheme', 'locale', 'mask_blur', 'festival_egg',
  'smart_reminder', 'todo_system_notify',
  'clear_database', 'export_data', 'import_data', 'auto_backup_restore',
]);

export function isGeneralItemId(id: string): boolean {
  return GENERAL_ITEM_IDS.has(id);
}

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
export function flushGeneralPendingWrites(): void {
  for (const { timer, write } of pendingWrites.values()) {
    clearTimeout(timer);
    void write().catch(() => {});
  }
  pendingWrites.clear();
}

/** 切语言（整页 reload）前的额外落库动作：SettingMain 注入其跨分组防抖输入
 *  （灵动岛延迟/时长），保证 reload 前最后一段输入不丢 */
let extraLocaleFlush: (() => void) | null = null;

export function setExtraLocaleFlush(fn: (() => void) | null): void {
  extraLocaleFlush = fn;
}

// ===== 开机自启（系统级设置，使用 tauri autostart 插件，不存数据库）=====
const autoStartEnabled = ref(false);
/** 初始化标志：读取系统自启状态时跳过 watch 的 enable/disable 与提示逻辑 */
let initializingAutoStart = false;

// 开机自启：切换时调用系统 autostart 插件（enable/disable）
watch(autoStartEnabled, async (val) => {
  // 初始化读取系统状态时跳过，避免每次进入设置页都误触发 enable/disable 和提示
  if (initializingAutoStart) return;
  if (!isTauri()) return;
  // 开发模式：autostart 注册的是 target/debug 二进制，开机时 Nuxt dev server
  // 尚未运行，WebView 加载 devUrl（localhost:12321）直接 ERR_CONNECTION_REFUSED。
  // 因此 dev 下不支持开启；若此前误注册过，顺带清理注册项。
  if (import.meta.env.DEV) {
    if (val) {
      autoStartEnabled.value = false;
      showHint(t('setting.general.startup_dev_unsupported'), 'error');
    } else {
      try {
        await disable();
      } catch { /* 本就未注册时忽略 */ }
    }
    return;
  }
  try {
    if (val) {
      await enable();
    } else {
      await disable();
    }
    showHint(val ? t('setting.general.startup_on') : t('setting.general.startup_off'));
  } catch (e) {
    console.error('设置开机自启失败:', e);
    // 失败回滚 UI 状态
    autoStartEnabled.value = !val;
    // 提示用户：Tauri autostart 默认写当前用户注册表（HKCU），一般无需管理员权限，
    // 失败多因系统策略/注册表权限限制
    showHint(t('setting.general.startup_failed'), 'error');
  }
});

// ===== 失焦自动隐藏 =====
/** 失焦自动隐藏开关：主窗口失焦后自动收起到托盘（app.vue 失焦钩子读取同一状态源） */
const { autoHideEnabled } = useAutoHide();
async function onAutoHideToggle(val: boolean) {
  await setAutoHideEnabled(val);
  showHint(val ? t('setting.general.auto_hide_on') : t('setting.general.auto_hide_off'));
}

// ===== 应用使用时长记录 =====
/** 应用使用时长记录开关：默认关闭（隐私）；切换失败时 composable 已回滚 UI，这里提示重试 */
async function onAppUsageToggle(val: boolean) {
  try {
    await setAppUsageEnabled(val);
    showHint(val ? t('setting.general.app_usage_on') : t('setting.general.app_usage_off'));
  } catch {
    showHint(t('setting.general.app_usage_failed'), 'error');
  }
}

// ===== 回看首次使用引导 =====
/** 回看首次使用引导（bus 派发 → 主窗口 OnboardingOverlay 重置到第一步重新弹出） */
function replayOnboarding() {
  bus.emit('onboarding:replay');
}

// ===== 配色：跟随系统 / 米色 / 浅色 / 深色 / 自定义，与标题栏按钮共用同一状态 =====
// scheme = 分段控件档位（mode）；resolvedScheme = system/custom 解析后的实际渲染配色
const { scheme, resolvedScheme } = useColorScheme();
const { ensureCustomApplied } = useTheme();
/** 外观分段控件用五档（快捷键循环仍只走原四档） */
const COLOR_SCHEME_UI_ORDER: ColorSchemeMode[] = ['system', 'default', 'light', 'dark', 'custom'];
const colorSchemeOptions = computed(() => COLOR_SCHEME_UI_ORDER.map(value => ({ value, label: t(`color_scheme.${value}`) })));
async function selectColorScheme(value: ColorSchemeMode) {
  if (scheme.value === value) return;
  // 首次切到自定义：没有可用主题时先以默认锚点落一套，避免落到空白自定义态
  if (value === 'custom') await ensureCustomApplied();
  else await setColorScheme(value);
  showHint(t('setting.general.color_scheme_saved', { name: t(`color_scheme.${value}`) }));
}
function onColorSchemeChange(value: string) {
  void selectColorScheme(value as ColorSchemeMode);
}

// ===== 语言：跟随系统 / 中文 / English（useI18n 统一管理，含首次系统探测与跨窗口同步）=====
const localeOptions = computed(() => [
  { value: 'system' as const, label: t('locale.system') },
  ...LOCALES.map((l) => ({ value: l.value, label: l.label })),
]);
const localeLabel = computed(() =>
  localeOptions.value.find((o) => o.value === localeMode.value)?.label ?? '',
);
async function selectLocale(value: LocaleMode) {
  if (localeMode.value === value) return;
  // 切语言走整页 reload：先把未落库的防抖输入写库，避免最后编辑的设置项被 reload 丢弃
  flushGeneralPendingWrites();
  extraLocaleFlush?.();
  try {
    await setLocaleMode(value);
  } catch {
    // 写库失败（重试后仍失败）：不 reload（会读回旧值静默回退），给出可见失败反馈
    showHint(t('setting.general.locale_save_failed'), 'error');
    return;
  }
  showHint(t('setting.general.locale_changed', { name: localeOptions.value.find(o => o.value === value)?.label ?? '' }));
}

// ===== 节日彩蛋 =====
/** 节日彩蛋总开关（festival-eggs 注入模块）：关闭后岛换装/徽章/主窗口点缀/台词全部消失；
 *  s1d3 内容彩蛋不属于节日体系，不受本开关影响 */
const { festivalEggEnabled } = useFestivalEggEnabled();
async function onFestivalEggToggle(val: boolean) {
  await setFestivalEggEnabled(val);
  showHint(val ? t('setting.general.festival_egg_on') : t('setting.general.festival_egg_off'));
}

// ===== 蒙版模糊度（0~1，默认 1）：模态浮层蒙层的背景模糊强度，0 = 关闭模糊 =====
const { maskBlur } = useMaskBlur();
const maskBlurInput = ref('');
// 实时保存：逐字符输入加 400ms 防抖，停顿后落库并钳制
watch(maskBlurInput, (val) => {
  debouncePersist('mask_blur', () => setMaskBlur(val.trim() === '' ? MASK_BLUR_DEFAULT : Number(val)));
});
/** 失焦保存：立即写入（不等防抖）并把输入框收敛为实际生效值（钳制/默认回填） */
async function saveMaskBlur() {
  const val = maskBlurInput.value.trim();
  await setMaskBlur(val === '' ? MASK_BLUR_DEFAULT : Number(val));
  maskBlurInput.value = String(maskBlur.value);
  showHint(t('setting.general.mask_blur_saved'));
}

// ===== 待办提醒开关 =====
/** 待办智能提醒（提前 30/10/5 分钟 + 自定义提醒）；关闭后仅保留到期时刻通知。
 *  必须走 setTodoSmartRemindEnabled 持久化：直接改共享 ref 不会写库，重启后设置回滚。 */
const { smartRemindEnabled } = useTodoSmartRemind();
async function onSmartRemindToggle(val: boolean) {
  await setTodoSmartRemindEnabled(val);
  showHint(val ? t('setting.general.smart_remind_on') : t('setting.general.smart_remind_off'));
}

/** 待办系统通知开关：仅控制提醒是否弹 OS 级系统通知（提示音/灵动岛不受影响）。
 *  必须走 setTodoSystemNotifyEnabled 持久化：直接改共享 ref 不会写库，重启后设置回滚。 */
const { todoSystemNotifyEnabled } = useTodoSystemNotify();
async function onTodoSystemNotifyToggle(val: boolean) {
  await setTodoSystemNotifyEnabled(val);
  showHint(val ? t('setting.general.todo_notify_on') : t('setting.general.todo_notify_off'));
}

// ===== 清空数据库：二次确认 + 3 分钟撤回窗口 =====
const showClearConfirm = ref(false);
const clearing = ref(false);
const clearMsg = ref('');
const undoActive = ref(false);
// 3 分钟撤回窗口（原 5 秒过短且误触即丢）：倒计时以 mm:ss 显示
const undoRemaining = ref(180);
let undoCountdownTimer: ReturnType<typeof setInterval> | null = null;
let undoExpireTimer: ReturnType<typeof setTimeout> | null = null;

// ===== 3 分钟撤回窗口：清空后数据先备份到 clear_backup_* 表，期间可合并恢复，超时丢弃备份 =====
// 状态在模块级：不随设置页卸载重置，切走再切回仍可撤回

const stopUndoTimers = () => {
  if (undoCountdownTimer) {
    clearInterval(undoCountdownTimer);
    undoCountdownTimer = null;
  }
  if (undoExpireTimer) {
    clearTimeout(undoExpireTimer);
    undoExpireTimer = null;
  }
};

/** 撤回窗口倒计时显示（mm:ss）：180 秒纯数字倒数可读性差 */
const undoRemainingLabel = computed(() => {
  const m = Math.floor(undoRemaining.value / 60);
  const s = undoRemaining.value % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
});

/** 窗口结束（到期/组件卸载）：丢弃备份，清空彻底生效 */
const expireUndoWindow = async () => {
  stopUndoTimers();
  undoActive.value = false;
  try {
    await dbService.finalizeClear();
  } catch { /* 备份清理失败无碍：下次启动仍会兜底清理 */ }
};

/** 撤回清空：整表恢复清空前的数据（剪贴板/便签/待办/统计） */
async function undoClearDatabase() {
  if (!undoActive.value) return;
  stopUndoTimers();
  undoActive.value = false;
  try {
    const ok = await dbService.undoClearDatabase();
    clearMsg.value = ok ? t('setting.general.clear_restored') : t('setting.general.cleared_detail');
    if (ok) {
      // 触发剪贴板列表刷新（若在其他页已挂载），待办/统计由各自 Tab 重新挂载时拉取
      try {
        const { fetchData } = await import('~/src/commands/local/clipboardStore');
        await fetchData();
      } catch (_) { /* 列表未挂载时忽略 */ }
    }
  } catch (e) {
    clearMsg.value = t('setting.general.clear_failed') + (e as Error).message;
  }
}

async function confirmClearDatabase() {
  if (clearing.value) return;
  clearing.value = true;
  clearMsg.value = '';
  try {
    // 连续清空：终结上一轮未过期的撤回窗口（其备份由本轮清空的备份覆盖）
    stopUndoTimers();
    undoActive.value = false;
    await dbService.finalizeClear();

    await dbService.clearDatabase();
    // 触发剪贴板列表刷新（若在其他页已挂载）
    try {
      const { fetchData } = await import('~/src/commands/local/clipboardStore');
      await fetchData();
      // 常用剪贴分组随备份包恢复：同步分组并刷新已挂载的常用剪贴列表
      const pinnedGroups = await import('~/src/commands/local/pinnedGroups');
      await pinnedGroups.syncPinnedGroupsAfterImport();
      await pinnedGroups.refreshPinnedList();
    } catch (_) { /* 列表未挂载时忽略 */ }
    // 开启 3 分钟撤回窗口：倒计时归零后自动丢弃备份
    undoRemaining.value = 180;
    undoActive.value = true;
    undoCountdownTimer = setInterval(() => {
      undoRemaining.value = Math.max(0, undoRemaining.value - 1);
    }, 1000);
    undoExpireTimer = setTimeout(() => {
      void expireUndoWindow().then(() => {
        if (!clearMsg.value) clearMsg.value = t('setting.general.cleared_detail');
      });
    }, 180000);
  } catch (e) {
    clearMsg.value = t('setting.general.clear_failed') + (e as Error).message;
  } finally {
    clearing.value = false;
    showClearConfirm.value = false;
  }
}

// 撤回窗口不随组件卸载终结：状态与定时器在模块级，
// 切走设置页后倒计时继续，超时自动 finalize；期间切回设置页仍可撤回

// ===== 数据备份：导出/导入 JSON（剪贴历史换机迁移；图片以 dataUrl 自包含） =====
const exportingData = ref(false);
const showImportConfirm = ref(false);
const importingData = ref(false);

/** 字节数格式化（导出完成提示用；JSON 字符数≈字节数，dataUrl 为 ASCII，提示用途无需精确） */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 导出全部业务与统计数据为 JSON 文件（系统保存对话框选位置） */
async function exportData() {
  if (exportingData.value) return;
  exportingData.value = true;
  try {
    const bundle = await dbService.exportData();
    const path = await save({
      defaultPath: `s1de-board-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!path) return;
    const json = JSON.stringify(bundle);
    await writeTextFile(path, json);
    // 带文件大小反馈：图片库经 base64 体积暴涨，用户导出后应能核对文件规模是否符合预期
    showHint(t('setting.general.export_data_done', { size: formatBytes(json.length) }));
  } catch (e) {
    console.error('导出数据失败:', e);
    showHint(t('setting.general.export_data_failed') + (e as Error).message, 'error');
  } finally {
    exportingData.value = false;
  }
}

/** 导入备份：选择 JSON 文件，替换式恢复全部数据（二次确认后触发） */
async function importDataConfirmed() {
  if (importingData.value) return;
  showImportConfirm.value = false;
  importingData.value = true;
  try {
    const path = await open({
      multiple: false,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!path || typeof path !== 'string') return;
    const bundle = JSON.parse(await readTextFile(path)) as DataBundle;
    if (!bundle || typeof bundle !== 'object' || !bundle.tables) {
      throw new Error('invalid backup bundle');
    }
    await dbService.importData(bundle);
    // 触发剪贴板列表刷新（若在其他页已挂载），待办/统计由各自 Tab 重新挂载时拉取
    try {
      const { fetchData } = await import('~/src/commands/local/clipboardStore');
      await fetchData();
      // 常用剪贴分组随备份包恢复：同步分组并刷新已挂载的常用剪贴列表
      const pinnedGroups = await import('~/src/commands/local/pinnedGroups');
      await pinnedGroups.syncPinnedGroupsAfterImport();
      await pinnedGroups.refreshPinnedList();
    } catch (_) { /* 列表未挂载时忽略 */ }
    showHint(t('setting.general.import_data_done'));
  } catch (e) {
    console.error('导入数据失败:', e);
    const msg = (e as Error)?.message ?? '';
    // 常见失败本地化：JSON.parse 失败（文件不是合法 JSON）/ 备份版本不兼容——
    // 直接拼原始 e.message 对用户是英文技术乱码，其余未知错误仍拼原文便于排查
    if (e instanceof SyntaxError || /unexpected token|json/i.test(msg)) {
      showHint(t('setting.general.import_bad_file'), 'error');
    } else if (/version/i.test(msg)) {
      showHint(t('setting.general.import_bad_version'), 'error');
    } else {
      showHint(t('setting.general.import_data_failed') + msg, 'error');
    }
  } finally {
    importingData.value = false;
  }
}

// ===== 自动备份恢复：列出每日首启快照（Rust 侧 backups 目录，保留 7 份），两步确认后替换式恢复 =====
const autoBackupOpen = ref(false);
const autoBackupLoadingList = ref(false);
const autoBackupList = ref<string[]>([]);
const autoBackupPending = ref('');
const restoringBackup = ref('');

/** 备份文件名 → 展示日期（s1de-board-auto-2026-10-08.json → 2026-10-08） */
function autoBackupLabel(name: string): string {
  return name.replace(/^s1de-board-auto-/, '').replace(/\.json$/, '');
}

/** 展开/收起备份列表：每次展开重新拉取（Rust list_auto_backups，倒序新→旧） */
async function toggleAutoBackupList() {
  autoBackupOpen.value = !autoBackupOpen.value;
  if (!autoBackupOpen.value || autoBackupLoadingList.value) return;
  autoBackupLoadingList.value = true;
  autoBackupPending.value = '';
  try {
    autoBackupList.value = await listAutoBackups();
  } catch (e) {
    console.error('加载自动备份列表失败:', e);
    autoBackupList.value = [];
    showHint(t('setting.general.auto_backup_list_failed'), 'error');
  } finally {
    autoBackupLoadingList.value = false;
  }
}

/** 恢复自动备份：同一条目两步确认 → 读取 → 替换式导入（错误映射与手动导入一致） */
async function restoreAutoBackup(name: string) {
  if (restoringBackup.value) return;
  if (autoBackupPending.value !== name) {
    autoBackupPending.value = name;
    return;
  }
  autoBackupPending.value = '';
  restoringBackup.value = name;
  try {
    const bundle = JSON.parse(await readAutoBackup(name)) as DataBundle;
    if (!bundle || typeof bundle !== 'object' || !bundle.tables) {
      throw new Error('invalid backup bundle');
    }
    await dbService.importData(bundle);
    // 触发剪贴板列表刷新（若在其他页已挂载），待办/统计由各自 Tab 重新挂载时拉取
    try {
      const { fetchData } = await import('~/src/commands/local/clipboardStore');
      await fetchData();
      // 常用剪贴分组随备份包恢复：同步分组并刷新已挂载的常用剪贴列表
      const pinnedGroups = await import('~/src/commands/local/pinnedGroups');
      await pinnedGroups.syncPinnedGroupsAfterImport();
      await pinnedGroups.refreshPinnedList();
    } catch (_) { /* 列表未挂载时忽略 */ }
    showHint(t('setting.general.import_data_done'));
  } catch (e) {
    console.error('恢复自动备份失败:', e);
    const msg = (e as Error)?.message ?? '';
    if (e instanceof SyntaxError || /unexpected token|json/i.test(msg)) {
      showHint(t('setting.general.import_bad_file'), 'error');
    } else if (/version/i.test(msg)) {
      showHint(t('setting.general.import_bad_version'), 'error');
    } else {
      showHint(t('setting.general.import_data_failed') + msg, 'error');
    }
  } finally {
    restoringBackup.value = '';
  }
}

// ===== 一次性加载入口：由 GeneralSettings 在 onMounted 调用（幂等）=====
let generalLoadPromise: Promise<void> | null = null;

export function ensureGeneralSettingsLoaded(): Promise<void> {
  if (!generalLoadPromise) {
    generalLoadPromise = (async () => {
      // 读取当前开机自启状态（仅桌面容器内可用）；
      // 用 initializingAutoStart 标记，避免触发 watch 误发 enable/disable 与提示。
      // 注意：watch 默认异步（flush: 'pre'），必须 await nextTick() 等回调执行完再清除标记，
      // 否则 watch 在下一 tick 运行时标记已为 false，仍会误发提示。
      if (isTauri()) {
        initializingAutoStart = true;
        try {
          autoStartEnabled.value = await isEnabled();
          // dev 下清理误注册的自启项（指向 debug 二进制，开机无 dev server 必然白屏）
          if (import.meta.env.DEV && autoStartEnabled.value) {
            await disable();
            autoStartEnabled.value = false;
            console.warn('[autostart] 开发模式下检测到开机自启注册，已清理');
          }
        } catch (e) {
          console.error('读取开机自启状态失败:', e);
        }
        await nextTick();
        initializingAutoStart = false;
      }
      // 蒙版模糊度：加载落定后回填输入框（未设置过则显示默认值）
      await ensureMaskBlurLoaded();
      maskBlurInput.value = String(maskBlur.value);
    })().catch(() => { /* 加载失败保持默认值 */ });
  }
  return generalLoadPromise;
}

export {
  autoStartEnabled,
  autoHideEnabled, onAutoHideToggle,
  appUsageEnabled, onAppUsageToggle,
  replayOnboarding,
  scheme, resolvedScheme, colorSchemeOptions, onColorSchemeChange,
  localeMode, localeOptions, localeLabel, selectLocale,
  festivalEggEnabled, onFestivalEggToggle,
  maskBlurInput, saveMaskBlur,
  smartRemindEnabled, onSmartRemindToggle,
  todoSystemNotifyEnabled, onTodoSystemNotifyToggle,
  showClearConfirm, clearing, clearMsg, undoActive, undoRemainingLabel,
  undoClearDatabase, confirmClearDatabase,
  exportingData, showImportConfirm, importingData, exportData, importDataConfirmed,
  autoBackupOpen, autoBackupLoadingList, autoBackupList, autoBackupPending, restoringBackup,
  autoBackupLabel, toggleAutoBackupList, restoreAutoBackup,
};
