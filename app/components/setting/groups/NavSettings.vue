<script setup lang="ts">
/**
 * 导航栏分组：Tab 顺序与显示开关（剪贴板/设置强制保留；设置固定最末不参与排序）。
 * 从 SettingMain 拆出；长按拖拽排序状态随分组生命周期。
 */
import { ref } from 'vue';
import { navRows, reorderTab, persistNavConfig, setTabEnabled } from '~/composables/useTabs';
import { useLongPressReorder } from '~/composables/useLongPressReorder';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

/** 导航配置列表的拖动状态 key */
const navDraggingKey = ref<string | null>(null);
const navReorder = useLongPressReorder({
  container: '[data-nav-config-list]',
  items: '.nav-config-item',
  axis: 'y',
  onReorder: (from, to) => reorderTab(from as any, to as any),
  onDrop: () => { void persistNavConfig(); },
  onStateChange: (k) => { navDraggingKey.value = k; },
});

/** 导航配置行开关点击：拖拽结束后的 click 抑制切换。
 *  等待持久化结果：写入失败时以 error 提示代替成功提示——此前保存被静默吞掉，
 *  改动看似生效、重启即丢失（用户视角 = "不记住导航栏设置"） */
async function onNavRowToggle(row: (typeof navRows.value)[number]) {
  if (navReorder.consumeDragged()) return;
  const name = t('titlebar.' + row.key);
  // row.enabled 为切换前的状态：原显示 → 现隐藏，反之亦然
  const ok = await setTabEnabled(row.key, !row.enabled);
  if (!ok) {
    showHint(t('setting.shortcuts.nav_save_failed', { name }), 'error');
    return;
  }
  showHint(t(row.enabled ? 'setting.shortcuts.nav_row_hidden' : 'setting.shortcuts.nav_row_shown', { name }));
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="glass-card rounded-2xl shadow-soft" data-nav-config-list>
      <TransitionGroup name="reorder-list" tag="ul">
        <li key="__header__" class="border-b border-accent p-4 pb-2 text-xs uppercase tracking-wide text-ink-faint">
          {{ t('setting.shortcuts.nav_section_title') }}
        </li>
        <li
            v-for="row in navRows"
            :key="row.key"
            class="nav-config-item flex cursor-pointer items-center justify-between gap-4 border-b border-accent/50 p-4 last:border-b-0 transition-all duration-200 ease-soft"
            :class="navDraggingKey === row.key ? 'cursor-grabbing bg-gold/10 opacity-50 scale-[0.98]' : ''"
            :data-reorder-key="row.key"
            @pointerdown="navReorder.pressStart(row.key, $event)"
        >
        <div class="flex items-center gap-3">
          <svg class="h-4 w-4 shrink-0 text-ink-faint/70" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M8 9h.01M8 15h.01M16 9h.01M16 15h.01M12 9h.01M12 15h.01" />
            <circle cx="8" cy="9" r="0.1" /><circle cx="8" cy="15" r="0.1" />
            <circle cx="12" cy="9" r="0.1" /><circle cx="12" cy="15" r="0.1" />
            <circle cx="16" cy="9" r="0.1" /><circle cx="16" cy="15" r="0.1" />
          </svg>
          <div class="flex flex-col">
            <div class="flex items-center gap-1.5 text-ink" :class="{ 'opacity-50': !row.enabled }">
              {{ t('titlebar.' + row.key) }}
              <svg v-if="row.locked" class="h-3.5 w-3.5 text-ink-faint" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="5" y="11" width="14" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              </svg>
            </div>
            <div v-if="row.locked" class="text-xs text-ink-faint">{{ t('setting.shortcuts.builtin_locked') }}</div>
          </div>
        </div>
        <!-- 右侧操作：内置项显示锁定图标；其余为可切换胶囊开关 -->
        <svg
            v-if="row.locked"
            class="h-4 w-4 text-ink-faint/70"
            viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" stroke-linejoin="round"
            v-tip="t('setting.shortcuts.builtin_locked')"
        >
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
        <UiToggleSwitch
            v-else
            :model-value="row.enabled"
            :tip-on="t('setting.shortcuts.nav_hide_tip')" :tip-off="t('setting.shortcuts.nav_show_tip')"
            :label="t('titlebar.' + row.key)"
            @change="onNavRowToggle(row)"
        />
      </li>
      </TransitionGroup>
    </div>
    <p class="text-xs text-ink-faint">
      {{ t('setting.shortcuts.nav_hint') }}
    </p>
  </div>
</template>
