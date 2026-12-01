<script setup lang="ts">
/**
 * 通用分组的单项控件：从 SettingMain 的通用 v-else-if 分支链拆出，
 * 状态全部来自 ~/src/setting/generalState（搜索态下本组件可在任意分组中被挂载）。
 * 仅渲染设置项右侧控件，DOM 结构与分支顺序与拆分前保持一致；
 * 标题区的撤回提示 / 导入确认文案 / 配色全宽布局与主题面板仍留在 SettingMain。
 */
import { onBeforeUnmount, onMounted } from 'vue';
import { useI18n } from '~/composables/useI18n';
import type { SettingItem } from '~/src/setting/settingGroups';
import {
  ensureGeneralSettingsLoaded,
  flushGeneralPendingWrites,
  showClearConfirm,
  clearing,
  confirmClearDatabase,
  exportingData,
  showImportConfirm,
  importingData,
  exportData,
  importDataConfirmed,
  replayOnboarding,
  autoBackupOpen,
  autoBackupLoadingList,
  autoBackupList,
  autoBackupPending,
  restoringBackup,
  autoBackupLabel,
  toggleAutoBackupList,
  restoreAutoBackup,
  autoStartEnabled,
  autoHideEnabled,
  onAutoHideToggle,
  festivalEggEnabled,
  onFestivalEggToggle,
  smartRemindEnabled,
  onSmartRemindToggle,
  todoSystemNotifyEnabled,
  onTodoSystemNotifyToggle,
  appUsageEnabled,
  onAppUsageToggle,
  localeMode,
  localeOptions,
  localeLabel,
  selectLocale,
  maskBlurInput,
  saveMaskBlur,
  scheme,
  colorSchemeOptions,
  onColorSchemeChange,
} from '~/src/setting/generalState';

defineProps<{ item: SettingItem }>();

const { t } = useI18n();

onMounted(() => { void ensureGeneralSettingsLoaded(); });
onBeforeUnmount(() => flushGeneralPendingWrites());
</script>

<template>
  <!-- 操作型设置项（如清空数据库）：二次确认 -->
  <template v-if="item.type === 'action' && item.id === 'clear_database'">
    <button v-if="!showClearConfirm" type="button"
            class="btn-soft w-full text-danger"
            @click="showClearConfirm = true">
      {{ t('setting.general.clear_database') }}
    </button>
    <div v-else class="flex gap-2">
      <button type="button" class="btn-soft flex-1 text-danger"
              :disabled="clearing" @click="confirmClearDatabase">
        {{ clearing ? t('setting.general.clearing') : t('setting.general.clear_confirm_btn') }}
      </button>
      <button type="button" class="btn-soft flex-1"
              :disabled="clearing" @click="showClearConfirm = false">
        {{ t('common.cancel') }}
      </button>
    </div>
  </template>
  <!-- 数据备份：导出 JSON（图片以 dataUrl 自包含），一键换机迁移；
       范围说明（备份不含设置与快捷键）走 v-tip：贴按钮弹出、自动避让，不再压住下方行 -->
  <template v-else-if="item.type === 'action' && item.id === 'export_data'">
    <button type="button" class="btn-soft w-full disabled:opacity-50"
            v-tip="t('setting.general.export_scope_note')"
            :disabled="exportingData" @click="exportData">
      {{ exportingData ? t('setting.general.export_data_doing') : t('setting.general.export_data') }}
    </button>
  </template>
  <!-- 导入备份：二次确认（替换式恢复）→ 系统文件对话框 -->
  <template v-else-if="item.type === 'action' && item.id === 'import_data'">
    <button v-if="!showImportConfirm" type="button" class="btn-soft w-full"
            @click="showImportConfirm = true">
      {{ t('setting.general.import_data') }}
    </button>
    <div v-else class="flex gap-2">
      <button type="button" class="btn-soft flex-1"
              :disabled="importingData" @click="importDataConfirmed">
        {{ importingData ? t('setting.general.import_data_doing') : t('setting.general.import_confirm_btn') }}
      </button>
      <button type="button" class="btn-soft flex-1"
              :disabled="importingData" @click="showImportConfirm = false">
        {{ t('common.cancel') }}
      </button>
    </div>
  </template>
  <!-- 回看使用引导：bus 事件触发主窗口引导层重新弹出 -->
  <template v-else-if="item.type === 'action' && item.id === 'replay_onboarding'">
    <button type="button" class="btn-soft w-full" @click="replayOnboarding">
      {{ t('setting.general.replay_onboarding') }}
    </button>
  </template>
  <!-- 自动备份恢复：展开每日快照列表（保留 7 份），同条目两步确认后替换式恢复 -->
  <template v-else-if="item.type === 'action' && item.id === 'auto_backup_restore'">
    <!-- 范围与覆盖警告说明走 v-tip：贴按钮弹出、自动避让，不再压住下方内容 -->
    <button type="button" class="btn-soft w-full"
            v-tip="t('setting.general.auto_backup_hint')"
            :disabled="restoringBackup !== ''" @click="toggleAutoBackupList">
      {{ autoBackupOpen ? t('common.cancel') : t('setting.general.auto_backup_restore_btn') }}
    </button>
    <!-- 展开列表与待办「新增任务」同款折叠动画：collapse-wrap -->
    <div class="collapse-wrap" :class="{ 'is-open': autoBackupOpen }">
      <div>
        <div class="mt-1 space-y-1">
      <p v-if="autoBackupLoadingList" class="text-xs text-ink-faint">
        {{ t('setting.general.auto_backup_loading') }}
      </p>
      <p v-else-if="autoBackupList.length === 0" class="text-xs text-ink-faint">
        {{ t('setting.general.auto_backup_empty') }}
      </p>
      <template v-else>
        <div v-for="name in autoBackupList" :key="name" class="flex items-center gap-1">
          <span class="flex-1 truncate text-xs text-ink-faint">{{ autoBackupLabel(name) }}</span>
          <button type="button" class="btn-soft shrink-0 px-2 py-0.5 text-xs"
                  :class="autoBackupPending === name ? 'text-danger' : ''"
                  :disabled="restoringBackup !== ''" @click="restoreAutoBackup(name)">
            {{ restoringBackup === name
                ? t('setting.general.auto_backup_restoring')
                : (autoBackupPending === name ? t('setting.general.auto_backup_confirm') : t('setting.general.auto_backup_restore_btn')) }}
          </button>
        </div>
      </template>
        </div>
      </div>
    </div>
  </template>
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'launch_at_startup'"
      v-model="autoStartEnabled"
      :label="t('setting.general.launch_at_startup')"
  />
  <!-- 失焦自动隐藏：主窗口失焦后自动收起到托盘；关闭后保持显示，手动收起 -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'auto_hide'"
      :model-value="autoHideEnabled"
      :label="t('setting.general.auto_hide')"
      @change="onAutoHideToggle"
  />
  <!-- 节日彩蛋总开关：节日期间自动更换灵动岛限时主题与界面点缀（外观子组） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'festival_egg'"
      :model-value="festivalEggEnabled"
      :tip-on="t('setting.general.festival_egg_tip_on')" :tip-off="t('setting.general.festival_egg_tip_off')"
      :label="t('setting.general.festival_egg')"
      @change="onFestivalEggToggle"
  />
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'smart_reminder'"
      :model-value="smartRemindEnabled"
      :tip-on="t('setting.general.smart_remind_tip_on')" :tip-off="t('setting.general.smart_remind_tip_off')"
      :label="t('setting.general.smart_reminder')"
      @change="onSmartRemindToggle"
  />
  <!-- 待办系统通知：仅控制提醒是否弹 OS 级系统通知弹窗，提示音与灵动岛提醒不受影响 -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'todo_system_notify'"
      :model-value="todoSystemNotifyEnabled"
      :tip-on="t('setting.general.todo_notify_tip_on')" :tip-off="t('setting.general.todo_notify_tip_off')"
      :label="t('setting.general.todo_system_notify')"
      @change="onTodoSystemNotifyToggle"
  />
  <!-- 应用使用时长记录：默认关闭（隐私），开启后 Rust 侧监听前台应用并按天累计 -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'app_usage_tracking'"
      :model-value="appUsageEnabled"
      :tip-on="t('setting.general.app_usage_tip_on')" :tip-off="t('setting.general.app_usage_tip_off')"
      :label="t('setting.general.app_usage_tracking')"
      @change="onAppUsageToggle"
  />
  <!-- 语言：跟随系统 / 中文 / English -->
  <UiDropdown
      v-else-if="item.type === 'select' && item.id === 'locale'"
      class="w-full"
      align="end"
      match-trigger-width
      :aria-label="t('setting.general.locale')"
      panel-class="glass-card menu w-full rounded-2xl p-2"
  >
    <template #trigger="{ open }">
      <button type="button" tabindex="-1" class="btn-soft flex w-full items-center justify-between rounded-xl border border-accent bg-surface-field px-3 py-2 text-ink">
        <span>{{ localeLabel }}</span>
        <svg class="h-4 w-4 opacity-60 transition-transform duration-200" :class="open ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </template>
    <ul class="menu p-2">
      <li v-for="opt in localeOptions" :key="opt.value">
        <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl"
            :class="localeMode === opt.value ? 'text-gold' : ''"
            @click="selectLocale(opt.value)"
        >
          <span>{{ opt.label }}</span>
          <svg v-if="localeMode === opt.value" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </button>
      </li>
    </ul>
  </UiDropdown>
  <!-- 蒙版模糊度：0~1 小数（默认 1），模态浮层蒙层背景模糊强度 -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'mask_blur'"
      v-model="maskBlurInput"
      :placeholder="t('setting.general.mask_blur_placeholder')"
      @save="saveMaskBlur"
  />
  <!-- 配色：跟随系统 / 米色 / 浅色 / 深色 / 自定义（全宽分段控件） -->
  <UiSegmented
      v-else-if="item.type === 'select' && item.id === 'color_scheme'"
      :model-value="scheme"
      :options="colorSchemeOptions"
      block
      :label="t('setting.general.color_scheme')"
      @update:model-value="onColorSchemeChange"
  />
</template>
