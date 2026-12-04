import { ref, computed, watch } from 'vue';
import { listen, emit } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import dbService from '~/src/db/dbService';
import { bus } from '~/src/core/events';
import { isTauri } from '~/utils/env';
import {
  applyCustomTheme,
  clearCustomTheme,
  resolveThemeVariant,
  restoreThemeSnapshot,
  runtimeResolvedVariant,
  runtimeVariantPolicy,
} from '~/src/theme/themeApply';

/**
 * 配色模式：
 * - system：跟随系统深浅色（默认模式；系统深色 → dark 配色，系统浅色 → amber 暖米色）
 * - default（琥珀）/ light / dark：固定使用指定配色
 * - custom：用户自定义主题（新增第五档，仅从设置页主题方案管理启用；
 *   每套主题含浅/深双变体，跟随系统或固定变体由 theme_variant_policy_v1 决定）
 */
export type ColorSchemeMode = 'system' | 'default' | 'light' | 'dark' | 'custom';
/** 实际渲染用的配色（解析 system / custom 之后；custom 按变体映射到 light/dark） */
export type ColorScheme = 'default' | 'light' | 'dark';

const SCHEME_KEY = 'color_scheme';
/** localStorage 镜像键：KV（SQLite 经 IPC）读取是异步的，等它回来才应用持久化配色
 *  会让首帧先渲染默认配色再「快切」到真实配色。镜像在每次切换时同步双写，
 *  启动时首帧前同步恢复；所有 Tauri 窗口同源共享，子窗口同样受益 */
const SCHEME_LS_KEY = 'color_scheme';
/** 跨窗口同步事件：设置页/快捷键切换后广播给 tooltip/viewer 等子窗口 */
const SCHEME_EVENT = 'scheme:changed';

export const COLOR_SCHEME_LABELS: Record<ColorSchemeMode, string> = {
  system: '跟随系统',
  default: '米色',
  light: '浅色',
  dark: '深色',
  custom: '自定义',
};

/** 快捷键循环仍只包含原四档，不插入自定义主题 */
export const COLOR_SCHEME_ORDER: ColorSchemeMode[] = ['system', 'default', 'light', 'dark'];

/** 用户选择的配色模式（单例 ref；system 为默认，未手动选择过即跟随系统） */
const mode = ref<ColorSchemeMode>('system');
/** 系统当前是否深色（matchMedia 实时监听） */
const systemDark = ref(false);
/** 实际渲染配色：system 模式按系统深浅解析；custom 按主题变体策略解析；其余直出 */
const resolvedScheme = computed<ColorScheme>(() => {
  if (mode.value === 'custom') {
    // 优先用实际注入的变体（applyCustomTheme/快照恢复写入）：子窗口不加载主题状态、
    // runtimeVariantPolicy 停留默认值，按策略解析会与主窗口实际渲染的深浅相反
    // （固定深色自定义主题 + 系统浅色时，便签等按浅色适配 → 与主题不一致）。
    // 尚未应用/恢复过（首帧前）才退回策略解析
    return runtimeResolvedVariant.value
      ?? (resolveThemeVariant(runtimeVariantPolicy.value, systemDark.value) === 'dark' ? 'dark' : 'light');
  }
  if (mode.value !== 'system') return mode.value;
  return systemDark.value ? 'dark' : 'default';
});

let inited = false;
let mediaQuery: MediaQueryList | null = null;

/** 把配色应用到本窗口：自定义主题注入变量，内置四档走 <html data-scheme> */
function applyCurrentScheme() {
  if (typeof document === 'undefined') return;
  if (mode.value === 'custom') {
    if (applyCustomTheme(systemDark.value)) return;
    // 主题尚未从 KV 读回：优先用 localStorage 快照保住首帧，避免启动闪默认配色
    if (restoreThemeSnapshot()) return;
    // 完全没有主题数据：回退系统深浅色，保证界面始终可读
    clearCustomTheme();
    const fallback: ColorScheme = systemDark.value ? 'dark' : 'default';
    if (fallback === 'default') delete document.documentElement.dataset.scheme;
    else document.documentElement.dataset.scheme = fallback;
    return;
  }
  // 切回内置四档：清除全部内联变量与 custom 属性，恢复 data-scheme 原生行为
  clearCustomTheme();
  const s = resolvedScheme.value;
  if (s === 'default') delete document.documentElement.dataset.scheme;
  else document.documentElement.dataset.scheme = s;
}

function isColorSchemeMode(v: unknown): v is ColorSchemeMode {
  return v === 'system' || v === 'default' || v === 'light' || v === 'dark' || v === 'custom';
}

function readSystemDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function useColorScheme() {
  if (!inited) {
    inited = true;
    // 系统深浅色初始化 + 实时监听（系统切换深浅色时跟随刷新；custom + system 策略同样重注入）
    systemDark.value = readSystemDark();
    if (typeof window !== 'undefined' && window.matchMedia) {
      mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const onMediaChange = (e: MediaQueryListEvent) => {
        systemDark.value = e.matches;
        if (mode.value === 'system' || mode.value === 'custom') applyCurrentScheme();
      };
      // 现代 WebView 走 addEventListener；旧实现回退 addListener
      if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onMediaChange);
      else (mediaQuery as unknown as { addListener: (cb: (e: MediaQueryListEvent) => void) => void }).addListener(onMediaChange);
    }
    // 启动恢复配色：先同步读 localStorage 镜像（首帧前生效，消除启动快切），
    // KV 异步读为准校正（首次使用/镜像缺失时才可能不同）并回写镜像
    try {
      const cached = localStorage.getItem(SCHEME_LS_KEY);
      if (isColorSchemeMode(cached)) mode.value = cached;
    } catch { /* localStorage 不可用退回纯异步恢复 */ }
    dbService.getKeyValue(SCHEME_KEY).then((v) => {
      if (isColorSchemeMode(v)) {
        if (v !== mode.value) mode.value = v;
        try { localStorage.setItem(SCHEME_LS_KEY, v); } catch { /* 镜像写失败不影响功能 */ }
        applyCurrentScheme();
      }
    }).catch(() => { /* 读不到则保持跟随系统 */ });
    applyCurrentScheme();
    // 监听其他窗口的切换广播（主窗口切换时 tooltip/viewer 实时跟随）
    if (isTauri()) {
      listen<ColorSchemeMode>(SCHEME_EVENT, (ev) => {
        if (!isColorSchemeMode(ev.payload)) return;
        mode.value = ev.payload;
        applyCurrentScheme();
      }).catch(() => { /* 监听失败仅影响跨窗口同步 */ });
    }
    // 原生 UI（托盘右键菜单等）跟随应用配色：解析配色变化时（模式切换/系统深浅色变化/启动恢复）
    // 通知 Rust 侧强制原生菜单深浅色（Windows SetPreferredAppMode；其他平台 no-op 跟随系统）；
    // 同时派发事件让 init.ts 重建托盘菜单——菜单窗口在创建时快照主题，
    // 仅改 PreferredAppMode 对已存在的菜单不生效，必须重建才能实时跟随。
    if (isTauri()) {
      watch(resolvedScheme, (s) => {
        invoke('set_menu_theme', { theme: s === 'dark' ? 'dark' : 'light' }).catch(() => { /* 菜单主题跟随失败不影响应用 */ });
        if (typeof window !== 'undefined') {
          bus.emit('resolved-scheme-changed');
        }
      }, { immediate: true });
      // 窗口原生主题（标题栏/原生控件明暗）跟随配色：跟随系统模式传 null 恢复系统跟随，
      // 固定模式映射 light/dark（琥珀为暖米色浅色系 → light）；自定义主题按解析变体映射。
      watch([mode, resolvedScheme], ([m, s]) => {
        const theme = m === 'system' ? null : (s === 'dark' ? 'dark' : 'light');
        getCurrentWindow().setTheme(theme).catch(() => { /* 原生主题跟随失败不影响应用 */ });
      }, { immediate: true });
    }
  }
  return { scheme: mode, resolvedScheme };
}

/** 切换配色模式：应用 + 双写（localStorage 同步镜像 + KV 持久化）+ 广播给其他窗口 */
export async function setColorScheme(m: ColorSchemeMode): Promise<void> {
  mode.value = m;
  applyCurrentScheme();
  try {
    localStorage.setItem(SCHEME_LS_KEY, m);
  } catch { /* 镜像写失败仅损失下次启动的同步恢复 */ }
  try {
    await dbService.setKeyValue(SCHEME_KEY, m);
  } catch { /* 写入失败不影响本次会话 */ }
  if (isTauri()) {
    emit(SCHEME_EVENT, m).catch(() => {});
  }
}

/** 快速切换：跟随系统 → 琥珀 → 浅色 → 深色 → 跟随系统 循环（自定义主题不参与循环） */
export async function cycleColorScheme(): Promise<ColorSchemeMode> {
  const idx = COLOR_SCHEME_ORDER.indexOf(mode.value);
  const next = COLOR_SCHEME_ORDER[(idx + 1) % COLOR_SCHEME_ORDER.length]!;
  await setColorScheme(next);
  return next;
}
