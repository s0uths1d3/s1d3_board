<script setup lang="ts">
/**
 * 关于分组：应用信息 / 项目主页 / 检查更新。
 * 版本与静默检查状态共享自 ~/src/setting/aboutUpdate，静默检查在设置页挂载时触发。
 */
import { openUrl } from '@tauri-apps/plugin-opener';
import { writeText } from 'tauri-plugin-clipboard-api';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import { isTauri } from '~/utils/env';
import { APP_REPO, appVersion, latestVersion, releaseUrl, runUpdateCheck, updateState } from '~/src/setting/aboutUpdate';
import appIcon from '~/assets/icon/icon.png';
import authorAvatarS1d3 from '~/assets/authtor_avator/79643224.png';
import authorAvatarZhang from '~/assets/authtor_avator/18749843.png';

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

/** 关于页作者列表：头像 + 名字（头像置于名字左侧） */
const APP_AUTHORS = [
  { name: 's1d3', avatar: authorAvatarS1d3 },
  { name: 'ZhangJun2017', avatar: authorAvatarZhang },
];

/**
 * 手动检查更新：共享状态由 aboutUpdate 模块维护；静默检查在设置页挂载时已触发。
 * 手动点击时弹灵动岛给出各结果提示；自动检查静默执行（卡片内状态仍更新）。
 */
async function checkUpdate(options?: { silent?: boolean }) {
  const silent = options?.silent ?? false;
  if (updateState.value === 'checking') return;
  if (!silent) showHint(t('setting.about.checking_hint'), 'info');
  const result = await runUpdateCheck();
  if (silent || result === 'checking') return;
  if (result === 'latest') showHint(t('setting.about.up_to_date_hint'));
  else if (result === 'available') showHint(t('setting.about.new_version_hint', { version: latestVersion.value }));
  else showHint(t('setting.about.update_failed_hint'), 'error');
}

async function openRepoPage() {
  try {
    if (isTauri()) await openUrl(APP_REPO);
    else window.open(APP_REPO, '_blank', 'noopener');
  } catch (e) {
    console.error('打开主页失败:', e);
    showHint(t('setting.about.open_repo_failed'), 'error');
  }
}

async function openReleasePage() {
  const url = releaseUrl.value || `${APP_REPO}/releases`;
  try {
    if (isTauri()) await openUrl(url);
    else window.open(url, '_blank', 'noopener');
  } catch (e) {
    console.error('打开发布页失败:', e);
    showHint(t('setting.about.open_release_failed'), 'error');
  }
}

async function copyRepoLink() {
  try {
    if (isTauri()) await writeText(APP_REPO);
    else await navigator.clipboard.writeText(APP_REPO);
    showHint(t('setting.about.repo_link_copied'));
  } catch (e) {
    console.error('复制链接失败:', e);
    showHint(t('setting.about.copy_failed'), 'error');
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- 应用信息 -->
    <div class="glass-card rounded-2xl p-5">
      <div class="flex items-center gap-4">
        <img :src="appIcon" alt="s1d3 board" class="h-14 w-14 shrink-0 rounded-xl shadow-soft" />
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-lg font-semibold text-ink">s1d3 board</span>
            <span class="rounded-full border border-gold/40 bg-gold/10 px-2 py-0.5 text-xs text-gold tabular-nums">v{{ appVersion }}</span>
          </div>
          <p class="mt-1 text-xs leading-relaxed text-ink-faint">{{ t('setting.about.description') }}</p>
          <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-faint">
            <span>{{ t('setting.about.author_label') }}</span>
            <span v-for="author in APP_AUTHORS" :key="author.name" class="flex items-center gap-1.5">
              <img :src="author.avatar" :alt="author.name" class="h-4 w-4 shrink-0 rounded-full object-cover" />
              <span class="text-ink-soft">{{ author.name }}</span>
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- 项目主页 -->
    <div class="glass-card rounded-2xl p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-sm text-ink">{{ t('setting.about.repo') }}</div>
          <div class="truncate text-xs text-ink-faint">{{ APP_REPO }}</div>
        </div>
        <div class="flex shrink-0 gap-2">
          <button type="button" class="btn-soft px-3 py-1.5 text-xs" v-tip="t('setting.about.copy_repo')" @click="copyRepoLink">
            {{ t('setting.about.copy_link') }}
          </button>
          <button type="button" class="btn-gold px-3 py-1.5 text-xs" v-tip="t('setting.about.open_repo')" @click="openRepoPage">
            {{ t('setting.about.open_repo_short') }}
          </button>
        </div>
      </div>
    </div>

    <!-- 检查更新 -->
    <div class="glass-card rounded-2xl p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-sm text-ink">{{ t('setting.about.check_update') }}</div>
          <div class="mt-0.5 text-xs text-ink-faint">
            <template v-if="updateState === 'checking'">{{ t('setting.about.checking_new') }}</template>
            <template v-else-if="updateState === 'latest'">{{ t('setting.about.up_to_date_with_version', { version: appVersion }) }}</template>
            <template v-else-if="updateState === 'available'">
              {{ t('setting.about.new_version') }} <span class="font-semibold text-gold">v{{ latestVersion }}</span>
              <button type="button" class="text-gold underline underline-offset-2" @click="openReleasePage">{{ t('setting.about.view_release') }}</button>
            </template>
            <template v-else-if="updateState === 'error'">{{ t('setting.about.check_failed') }}</template>
            <template v-else>{{ t('setting.about.check_online') }}</template>
          </div>
        </div>
        <button
            type="button"
            class="btn-soft shrink-0 px-3 py-1.5 text-xs"
            :disabled="updateState === 'checking'"
            @click="checkUpdate()"
        >
          {{ updateState === 'checking' ? t('setting.about.checking') : t('setting.about.check_update') }}
        </button>
      </div>
    </div>

    <p class="text-xs text-ink-faint">
      {{ t('setting.about.star_hint') }}
    </p>
  </div>
</template>
