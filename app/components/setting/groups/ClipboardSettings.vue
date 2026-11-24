<script setup lang="ts">
/**
 * 剪贴板分组的单项控件：从 SettingMain 的通用 v-else-if 分支链拆出，
 * 状态全部来自 ~/src/setting/clipboardState（搜索态下本组件可在任意分组中被挂载）。
 * 仅渲染设置项右侧控件，DOM 结构与分支顺序与拆分前保持一致。
 */
import { onBeforeUnmount, onMounted } from 'vue';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import type { SettingItem } from '~/src/setting/settingGroups';
import {
  ensureClipboardSettingsLoaded,
  flushClipboardPendingWrites,
  maxLimit,
  imageLimit,
  retentionOptions,
  clipRetentionDays,
  retentionLabel,
  selectRetention,
  popupPositionMode,
  POPUP_POSITION_OPTIONS,
  selectPopupPosition,
  tooltipEnabled,
  tooltipWrapEnabled,
  onTooltipWrapToggle,
  pasteRestoreEnabled,
  onPasteRestoreToggle,
  privacyPaused,
  onPrivacyPauseToggle,
  sensitiveFilterEnabled,
  onSensitiveFilterToggle,
  ignoredApps,
  ignoredAppsPanelOpen,
  ignoredAppInput,
  distinctAppsLoading,
  toggleIgnoredAppsPanel,
  toggleIgnoreApp,
  addManualIgnoredApp,
  mergedIgnoredRows,
  appIcons,
  appInitial,
  appSuggestOpen,
  appInputSuggestions,
  pickAppSuggestion,
  snipEnabled,
  snipAutoCopy,
  snipAutoHistory,
  snipFormat,
  snipCaptureCursor,
  snipCaptureScope,
  snipCaptureScopeLabel,
  snipCaptureScopeOptions,
  snipOcrLangInput,
  snipUploadUrlInput,
  snipDelayInput,
  snipMaskOpacityInput,
  snipSaveDirInput,
  snipFormatOptions,
  snipFormatLabel,
  onSnipEnabledToggle,
  onSnipAutoCopyToggle,
  onSnipAutoHistoryToggle,
  onSnipCaptureCursorToggle,
  saveSnipDelay,
  selectSnipFormat,
  saveSnipMaskOpacity,
  saveSnipSaveDir,
  pickSnipSaveDir,
  selectSnipCaptureScope,
  saveSnipOcrLang,
  saveSnipUploadUrl,
} from '~/src/setting/clipboardState';
import { SNIP_MASK_OPACITY_DEFAULT } from '~/src/snip/snipSettings';

defineProps<{ item: SettingItem }>();

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

onMounted(() => { void ensureClipboardSettingsLoaded(); });
onBeforeUnmount(() => flushClipboardPendingWrites());
</script>

<template>
  <SettingInput
      v-if="item.type === 'input' && item.id === 'clipboard_limit'"
      v-model="maxLimit"
      :placeholder="t('setting.general.clipboard_limit_placeholder')"
      @save="showHint(t('setting.general.clipboard_limit_saved'))"
  />
  <!-- 图片缓存上限：输入框与名称同行；占用进度条/操作按钮收进名称前箭头的折叠区 -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'image_limit'"
      v-model="imageLimit"
      :placeholder="t('setting.general.image_limit_placeholder')"
      @save="showHint(t('setting.general.image_limit_saved'))"
  />
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'tooltip_window'"
      v-model="tooltipEnabled"
      :tip-on="t('setting.general.tooltip_tip_on')" :tip-off="t('setting.general.tooltip_tip_off')"
      :label="t('setting.general.tooltip_window')"
      @change="showHint(tooltipEnabled ? t('setting.general.tooltip_on') : t('setting.general.tooltip_off'))"
  />
  <!-- 隐私模式：一键暂停剪贴板记录（托盘菜单同款开关；开启后复制内容不入库不弹岛） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'privacy_pause'"
      :model-value="privacyPaused"
      :tip-on="t('setting.general.privacy_pause_tip_on')" :tip-off="t('setting.general.privacy_pause_tip_off')"
      :label="t('setting.general.privacy_pause')"
      @change="onPrivacyPauseToggle"
  />
  <!-- 敏感内容防护：命中卡号/验证码/密码形态的文本不落库 -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'sensitive_filter'"
      :model-value="sensitiveFilterEnabled"
      :tip-on="t('setting.general.sensitive_tip_on')" :tip-off="t('setting.general.sensitive_tip_off')"
      :label="t('setting.general.sensitive_filter')"
      @change="onSensitiveFilterToggle"
  />
  <!-- 来源应用忽略名单：折叠态显示数量摘要，展开后集中管理（手动添加 + 单一应用列表点选切换） -->
  <template v-else-if="item.type === 'action' && item.id === 'ignored_apps'">
    <div class="flex items-center justify-between gap-3">
      <p class="min-w-0 truncate text-xs text-ink-faint">
        {{ t('setting.general.ignored_apps_summary', { count: ignoredApps.length }) }}
      </p>
      <button type="button" class="btn-soft shrink-0 px-3 py-1.5 text-xs" @click="toggleIgnoredAppsPanel">
        {{ ignoredAppsPanelOpen ? t('common.cancel') : t('setting.general.ignored_apps_manage') }}
      </button>
    </div>
    <!-- 展开/收起动画与待办「新增任务」同款：collapse-wrap grid-rows 高度过渡 -->
    <div class="collapse-wrap" :class="{ 'is-open': ignoredAppsPanelOpen }">
      <div>
        <div class="mt-2 space-y-2">
      <!-- 手动添加：进程名（与列表展示一致，小写）；输入时按已知应用给匹配建议 -->
      <div class="flex gap-2">
        <input
            v-model="ignoredAppInput"
            type="text"
            class="min-w-0 flex-1 rounded-lg border border-line bg-surface-field px-3 py-1.5 text-xs text-ink outline-none focus:border-gold"
            :placeholder="t('setting.general.ignored_apps_input_hint')"
            @keydown.enter="addManualIgnoredApp"
            @focus="appSuggestOpen = true"
            @blur="appSuggestOpen = false"
        />
        <button type="button" class="btn-soft shrink-0 px-3 py-1.5 text-xs" @click="addManualIgnoredApp">
          {{ t('setting.general.ignored_apps_add') }}
        </button>
      </div>
      <!-- 匹配建议（最多 5 条）：点选即加入忽略名单；mousedown.prevent 防 blur 吞掉点击 -->
      <ul v-if="appSuggestOpen && appInputSuggestions.length > 0" class="space-y-1">
        <li v-for="s in appInputSuggestions" :key="s.app">
          <button
              type="button"
              class="flex w-full items-center justify-between rounded-lg border border-line bg-surface-field px-3 py-1.5 text-xs transition-colors hover:border-accent"
              @mousedown.prevent
              @click="pickAppSuggestion(s.app)"
          >
            <span class="flex min-w-0 items-center gap-1.5">
              <img
                  v-if="appIcons.get(s.app)"
                  :src="appIcons.get(s.app)"
                  class="size-4 shrink-0 rounded object-contain"
                  alt=""
              />
              <span
                  v-else
                  class="flex size-4 shrink-0 items-center justify-center rounded bg-gold/15 text-[10px] font-bold text-gold"
              >{{ appInitial(s.app) }}</span>
              <span class="truncate text-ink">{{ s.app }}</span>
              <!-- 运行中标识：绿点（数据源为实时进程枚举的项显示） -->
              <span
                  v-if="s.running"
                  class="size-1.5 shrink-0 rounded-full bg-green-500"
                  v-tip="t('setting.general.ignored_apps_running')"
              />
            </span>
            <span v-if="s.cnt > 0" class="shrink-0 text-ink-faint tabular-nums">
              {{ t('setting.general.ignored_apps_count', { count: s.cnt }) }}
            </span>
          </button>
        </li>
      </ul>
      <!-- 应用列表：手动添加（无记录）的应用合并展示；已忽略置顶高亮，点选切换 -->
      <p class="text-xs text-ink-faint">{{ t('setting.general.ignored_apps_list_title') }}</p>
      <p v-if="distinctAppsLoading" class="text-xs text-ink-faint">
        {{ t('setting.general.ignored_apps_loading') }}
      </p>
      <p v-else-if="mergedIgnoredRows.length === 0" class="text-xs text-ink-faint">
        {{ t('setting.general.ignored_apps_no_record') }}
      </p>
      <ul v-else class="max-h-56 space-y-1 overflow-y-auto pr-1">
        <li v-for="row in mergedIgnoredRows" :key="row.app">
          <button
              type="button"
              class="flex w-full items-center justify-between rounded-lg border px-3 py-1.5 text-xs transition-colors"
              :class="ignoredApps.includes(row.app)
                ? 'border-accent bg-surface-field hover:border-accent'
                : 'border-line bg-surface-field hover:border-accent'"
              @click="toggleIgnoreApp(row.app)"
          >
            <span class="flex min-w-0 items-center gap-1.5">
              <!-- 应用图标：Rust 采样提取的 PNG；缺失时用首字母占位 -->
              <img
                  v-if="appIcons.get(row.app)"
                  :src="appIcons.get(row.app)"
                  class="size-4 shrink-0 rounded object-contain"
                  alt=""
              />
              <span
                  v-else
                  class="flex size-4 shrink-0 items-center justify-center rounded bg-gold/15 text-[10px] font-bold text-gold"
              >{{ appInitial(row.app) }}</span>
              <svg v-if="ignoredApps.includes(row.app)" class="size-3.5 shrink-0 text-gold" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 6 9 17l-5-5" />
              </svg>
              <span class="truncate" :class="ignoredApps.includes(row.app) ? 'text-gold' : 'text-ink'">{{ row.app }}</span>
            </span>
            <span v-if="row.cnt > 0" class="shrink-0 text-ink-faint tabular-nums">
              {{ t('setting.general.ignored_apps_count', { count: row.cnt }) }}
            </span>
          </button>
        </li>
      </ul>
        </div>
      </div>
    </div>
  </template>
  <!-- 粘贴后恢复原剪贴板：粘贴完成约 1 秒后写回粘贴前内容（默认关闭） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'paste_restore_clipboard'"
      :model-value="pasteRestoreEnabled"
      :tip-on="t('setting.general.paste_restore_tip_on')" :tip-off="t('setting.general.paste_restore_tip_off')"
      :label="t('setting.general.paste_restore_clipboard')"
      @change="onPasteRestoreToggle"
  />
  <!-- 截图总开关：Ctrl+Alt+A 全局唤起（关闭后快捷键弹岛提示） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'snip_enabled'"
      :model-value="snipEnabled"
      :tip-on="t('setting.general.snip_enabled_tip_on')" :tip-off="t('setting.general.snip_enabled_tip_off')"
      :label="t('setting.general.snip_enabled')"
      @change="onSnipEnabledToggle"
  />
  <!-- 截图后自动复制：确认后写系统剪贴板，任意应用可直接粘贴 -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'snip_auto_copy'"
      :model-value="snipAutoCopy"
      :tip-on="t('setting.general.snip_auto_copy_tip_on')" :tip-off="t('setting.general.snip_auto_copy_tip_off')"
      :label="t('setting.general.snip_auto_copy')"
      @change="onSnipAutoCopyToggle"
  />
  <!-- 截图自动入历史：作为图片条目进剪贴板历史（可搜索/收藏/转待办） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'snip_auto_history'"
      :model-value="snipAutoHistory"
      :tip-on="t('setting.general.snip_auto_history_tip_on')" :tip-off="t('setting.general.snip_auto_history_tip_off')"
      :label="t('setting.general.snip_auto_history')"
      @change="onSnipAutoHistoryToggle"
  />
  <!-- 延时截图：按键后倒计时再进入框选（0~5 秒） -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'snip_delay'"
      v-model="snipDelayInput"
      :placeholder="'0'"
      @save="saveSnipDelay"
  />
  <!-- 捕获鼠标光标：截图画面包含系统光标（默认关） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'snip_capture_cursor'"
      :model-value="snipCaptureCursor"
      :tip-on="t('setting.general.snip_capture_cursor_tip_on')" :tip-off="t('setting.general.snip_capture_cursor_tip_off')"
      :label="t('setting.general.snip_capture_cursor')"
      @change="onSnipCaptureCursorToggle"
  />
  <!-- 框选捕获范围：全部显示器并集（可跨屏框选）/ 仅光标所在屏 -->
  <UiDropdown
      v-else-if="item.type === 'select' && item.id === 'snip_capture_scope'"
      class="w-full"
      align="end"
      match-trigger-width
      :aria-label="t('setting.general.snip_capture_scope')"
      panel-class="glass-card menu w-full rounded-2xl p-2"
  >
    <template #trigger="{ open: ddOpen }">
      <button type="button" tabindex="-1" class="btn-soft flex w-full items-center justify-between rounded-xl border border-accent bg-surface-field px-3 py-2 text-ink">
        <span>{{ snipCaptureScopeLabel }}</span>
        <svg class="h-4 w-4 opacity-60 transition-transform duration-200" :class="ddOpen ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </template>
    <ul class="menu p-2">
      <li v-for="opt in snipCaptureScopeOptions" :key="opt.value">
        <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl"
            :class="snipCaptureScope === opt.value ? 'text-gold' : ''"
            @click="selectSnipCaptureScope(opt.value)"
        >
          <span>{{ opt.label }}</span>
          <svg v-if="snipCaptureScope === opt.value" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </button>
      </li>
    </ul>
  </UiDropdown>
  <!-- OCR 识别语言：BCP-47（留空 = 系统默认） -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'snip_ocr_lang'"
      v-model="snipOcrLangInput"
      :placeholder="t('setting.general.snip_ocr_lang_placeholder')"
      @save="saveSnipOcrLang"
  />
  <!-- 上传地址：https 图床/自建服务；留空隐藏截图工具栏上传入口 -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'snip_upload_url'"
      v-model="snipUploadUrlInput"
      :placeholder="t('setting.general.snip_upload_url_placeholder')"
      @save="saveSnipUploadUrl"
  />
  <!-- 保存格式：保存到文件时使用 PNG / JPEG -->
  <UiDropdown
      v-else-if="item.type === 'select' && item.id === 'snip_format'"
      class="w-full"
      align="end"
      match-trigger-width
      :aria-label="t('setting.general.snip_format')"
      panel-class="glass-card menu w-full rounded-2xl p-2"
  >
    <template #trigger="{ open: ddOpen }">
      <button type="button" tabindex="-1" class="btn-soft flex w-full items-center justify-between rounded-xl border border-accent bg-surface-field px-3 py-2 text-ink">
        <span>{{ snipFormatLabel }}</span>
        <svg class="h-4 w-4 opacity-60 transition-transform duration-200" :class="ddOpen ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </template>
    <ul class="menu p-2">
      <li v-for="opt in snipFormatOptions" :key="opt.value">
        <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl"
            :class="snipFormat === opt.value ? 'text-gold' : ''"
            @click="selectSnipFormat(opt.value)"
        >
          <span>{{ opt.label }}</span>
          <svg v-if="snipFormat === opt.value" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </button>
      </li>
    </ul>
  </UiDropdown>
  <!-- 遮罩不透明度：框选时选区外的暗化程度（10~80 百分比） -->
  <SettingInput
      v-else-if="item.type === 'input' && item.id === 'snip_mask_opacity'"
      v-model="snipMaskOpacityInput"
      :placeholder="String(SNIP_MASK_OPACITY_DEFAULT)"
      @save="saveSnipMaskOpacity"
  />
  <!-- 默认保存目录：空 = 每次保存时询问；右侧浏览按钮选目录 -->
  <div
      v-else-if="item.type === 'input' && item.id === 'snip_save_dir'"
      class="flex w-full items-center gap-1.5"
  >
    <SettingInput
        v-model="snipSaveDirInput"
        class="min-w-0 flex-1"
        :placeholder="t('setting.general.snip_save_dir_placeholder')"
        @save="saveSnipSaveDir"
    />
    <button type="button" class="btn-soft shrink-0 px-2 py-1.5 text-xs" @click="pickSnipSaveDir">
      {{ t('setting.general.snip_save_dir_browse') }}
    </button>
  </div>
  <!-- 剪贴板预览换行：默认关闭（每行保持原始单行，超宽内容横向滚动） -->
  <UiToggleSwitch
      v-else-if="item.type === 'checkbox' && item.id === 'tooltip_wrap'"
      :model-value="tooltipWrapEnabled"
      :tip-on="t('setting.general.tooltip_wrap_tip_on')" :tip-off="t('setting.general.tooltip_wrap_tip_off')"
      :label="t('setting.general.tooltip_wrap')"
      @change="onTooltipWrapToggle"
  />
  <!-- 保留天数（过期清理）：永久/7/30/90/365，变更立即执行一次清理 -->
  <UiDropdown
      v-else-if="item.type === 'select' && item.id === 'clip_retention'"
      class="w-full"
      align="end"
      match-trigger-width
      :aria-label="t('setting.general.clip_retention')"
      panel-class="glass-card menu w-full rounded-2xl p-2"
  >
    <template #trigger="{ open }">
      <button type="button" tabindex="-1" class="btn-soft flex w-full items-center justify-between rounded-xl border border-accent bg-surface-field px-3 py-2 text-ink">
        <span>{{ retentionLabel }}</span>
        <svg class="h-4 w-4 opacity-60 transition-transform duration-200" :class="open ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </template>
    <ul class="menu p-2">
      <li v-for="opt in retentionOptions" :key="opt.value">
        <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl"
            :class="clipRetentionDays === opt.value ? 'text-gold' : ''"
            @click="selectRetention(opt.value)"
        >
          <span>{{ opt.label }}</span>
          <svg v-if="clipRetentionDays === opt.value" class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </button>
      </li>
    </ul>
  </UiDropdown>
  <!-- 窗口弹出位置：三选一分段控件（跟随系统风格，选中金色高亮） -->
  <UiSegmented
      v-else-if="item.type === 'select' && item.id === 'popup_position'"
      :model-value="popupPositionMode"
      :options="POPUP_POSITION_OPTIONS"
      block
      :label="t('setting.general.popup_position')"
      @update:model-value="selectPopupPosition"
  />
</template>
