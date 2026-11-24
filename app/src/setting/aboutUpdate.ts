/**
 * 关于页 / 更新检查的共享状态（模块级单例）。
 * 静默检查需在「设置页挂载」时触发，而非进入关于分组时：
 * 状态与检查函数放在模块作用域，SettingMain.onMounted 调 ensureAboutAutoChecked，
 * AboutSettings 只负责展示与手动检查，二者共用同一份结果。
 */
import { ref } from 'vue';
import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '~/utils/env';

/** 版本单一来源：tauri.conf.json 的 version（经 getVersion 读取）；纯 Web 环境回退到该常量 */
export const FALLBACK_VERSION = '0.5.0';
export const APP_REPO = 'https://github.com/s0uths1d3/s1d3_board';
export const APP_RELEASES_API = 'https://api.github.com/repos/s0uths1d3/s1d3_board/releases/latest';

export type UpdateState = 'idle' | 'checking' | 'latest' | 'available' | 'error';

export const appVersion = ref(FALLBACK_VERSION);
export const updateState = ref<UpdateState>('idle');
export const latestVersion = ref('');
export const releaseUrl = ref('');

/** 语义化版本比较：>0 表示 a 更新 */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 联网检查 GitHub Releases 最新版本（10s 超时；仓库暂无 Release 视为已最新），
 * 只更新共享状态，不弹提示——提示由调用方按 i18n 决定。
 */
export async function runUpdateCheck(): Promise<Exclude<UpdateState, 'idle'>> {
  if (updateState.value === 'checking') return 'checking';
  updateState.value = 'checking';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(APP_RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (res.status === 404) {
      // 仓库还没有任何 Release：不存在更新
      latestVersion.value = '';
      updateState.value = 'latest';
      return 'latest';
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    latestVersion.value = String(data.tag_name ?? '').replace(/^v/i, '');
    releaseUrl.value = String(data.html_url || `${APP_REPO}/releases`);
    const hasNew = compareVersions(latestVersion.value, appVersion.value) > 0;
    updateState.value = hasNew ? 'available' : 'latest';
    return updateState.value;
  } catch (e) {
    console.error('检查更新失败:', e);
    updateState.value = 'error';
    return 'error';
  }
}

/** 读取应用版本（Tauri 环境）；失败保持回退版本 */
export async function ensureAppVersion(): Promise<void> {
  if (!isTauri()) return;
  try {
    appVersion.value = await getVersion();
  } catch { /* 读取失败保持回退版本 */ }
}

/** 会话内仅自动检查一次（模块作用域，跨组件挂载保留） */
let aboutAutoChecked = false;

/** 设置页挂载时调用：静默执行一次更新检查，时机与拆分前一致 */
export function ensureAboutAutoChecked(): void {
  void ensureAppVersion();
  if (aboutAutoChecked) return;
  aboutAutoChecked = true;
  void runUpdateCheck();
}
