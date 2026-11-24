<script setup lang="ts">
/**
 * 快捷键分组：全局/局部快捷键列表 + 两组数字快捷粘贴（默认折叠）。
 * 从 SettingMain 拆出；录制监听、错误状态与折叠状态随分组生命周期。
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import {
  shortcuts, updateShortcutKey, resetShortcut, resetAllShortcuts,
  toggleShortcutEnabled, setShortcutGroupEnabled, resetShortcutGroup, failedShortcutIds,
} from '~/src/commands/shortcuts/InitShortcuts';
import { formatShortcutForDisplay, parseKeyEvent } from '~/utils/shortcutFormat';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import ShortcutRow from '~/components/setting/ShortcutRow.vue';

const { t } = useI18n();

/** 设置页即时反馈提示 → 灵动岛 */
const showHint = (msg: string, kind: 'success' | 'error' | 'info' = 'success') =>
  notifyIsland({ kind, text: msg });

// ===== 快捷键录制 =====
/** 当前正在录制的快捷键 id（null 表示未在录制） */
const recordingId = ref<string | null>(null);
/** 各快捷键的错误信息（冲突等） */
const errorMap = ref<Record<string, string>>({});
let recorderHandler: ((e: KeyboardEvent) => void) | null = null;

/** 行内错误：录制/冲突错误优先，其次启动期注册失败提示（该键未生效，标红可见） */
function shortcutRowError(id: string): string {
  return errorMap.value[id]
    ?? (failedShortcutIds.value.has(id) ? t('shortcut.register_failed_hint') : '');
}

/** 快捷键设置组渲染数据 */
const shortcutItems = computed(() =>
  shortcuts.value.map(s => {
    // 数字快捷粘贴（Ctrl+1~0 / Ctrl+Shift+1~0）单独归类，默认折叠展示
    const group = s.id.startsWith('pinned_paste') ? 'pinned'
      : s.id.startsWith('slot_paste') ? 'slot' : 'normal';
    // 数字快捷粘贴共用同一个 i18n key，按 {n} 占位（标题里的数字 1~10）；其余项 title 已是 i18n key
    const mPinned = s.id.match(/^pinned_paste_(\d+)$/);
    const mSlot = s.id.match(/^slot_paste_(\d+)$/);
    const label = mPinned
      ? t('shortcut.pinned_paste', { n: Number(mPinned[1]) })
      : mSlot
        ? t('shortcut.slot_paste', { n: Number(mSlot[1]) })
        : t(s.title);
    return {
      id: s.id,
      label,
      key: s.key,
      scope: s.scope,
      display: s.key ? formatShortcutForDisplay(s.key) : t('shortcut.unbound'),
      isModified: s.key !== s.defaultKey,
      enabled: s.enabled,
      group,
    };
  })
);

/** 按全局/局部分组的快捷键渲染数据（排除数字快捷粘贴，它们单独折叠展示） */
const shortcutGroups = computed(() =>
  (['global', 'local'] as const).map(scope => {
    const items = shortcutItems.value.filter(i => i.scope === scope && i.group === 'normal');
    return {
      title: scope === 'global' ? t('shortcut.group_global') : t('shortcut.group_local'),
      scope,
      items,
      hasModified: items.some(i => i.isModified),
    };
  })
);

/** 两组可折叠的数字快捷粘贴（默认折叠，支持一键开启/关闭/还原） */
const collapsibleGroups = computed(() => [
  { key: 'pinned', title: t('shortcut.group_pinned'), items: shortcutItems.value.filter(i => i.group === 'pinned') },
  { key: 'slot', title: t('shortcut.group_slot'), items: shortcutItems.value.filter(i => i.group === 'slot') },
]);
/** 折叠状态（默认收起） */
const collapsed = ref<Record<string, boolean>>({ pinned: true, slot: true });

function toggleCollapse(key: string) {
  collapsed.value[key] = !collapsed.value[key];
}

/** 组内是否全部启用（整组胶囊开关的状态判定） */
function groupAllEnabled(group: { key: string; items: { enabled: boolean }[] }): boolean {
  return group.items.length > 0 && group.items.every(i => i.enabled);
}

/** 单项启用/禁用开关：切换后给出即时反馈 */
function toggleShortcutWithHint(id: string) {
  const item = shortcuts.value.find(s => s.id === id);
  const next = !item?.enabled;
  toggleShortcutEnabled(id);
  showHint(next ? t('setting.shortcuts.enabled_hint') : t('setting.shortcuts.disabled_hint'));
}

/** 整组胶囊开关：点击在「全部启用 / 全部禁用」间切换 */
async function toggleGroup(group: { key: string; items: { id: string; enabled: boolean }[] }) {
  const enable = !groupAllEnabled(group);
  await setShortcutGroupEnabled(group.items.map(i => i.id), enable);
  showHint(enable ? t('setting.shortcuts.group_enabled') : t('setting.shortcuts.group_disabled'));
}

/** 一键还原组内全部快捷键为默认（图标按钮） */
async function resetGroup(group: { key: string; items: { id: string }[] }) {
  await resetShortcutGroup(group.items.map(i => i.id));
  showHint(t('setting.shortcuts.group_reset'));
}

function startRecording(id: string) {
  if (recordingId.value) return;
  recordingId.value = id;
  // capture 阶段监听，抢在 ShortcutManager 之前拦截按键
  recorderHandler = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      cancelRecording();
      return;
    }
    const newKey = parseKeyEvent(e);
    if (!newKey) return; // 只按了修饰键，等待主键
    commitRecording(id, newKey);
  };
  window.addEventListener('keydown', recorderHandler, true);
}

function cancelRecording() {
  if (recorderHandler) {
    window.removeEventListener('keydown', recorderHandler, true);
    recorderHandler = null;
  }
  recordingId.value = null;
}

async function commitRecording(id: string, newKey: string) {
  cancelRecording();
  const err = await updateShortcutKey(id, newKey);
  if (err) {
    errorMap.value[id] = err;
    showHint(t('setting.shortcuts.save_failed') + err, 'error');
  } else {
    delete errorMap.value[id];
    showHint(t('setting.shortcuts.saved_hint'));
  }
}

async function resetOne(id: string) {
  const err = await resetShortcut(id);
  if (err) {
    errorMap.value[id] = err;
    showHint(t('setting.shortcuts.reset_failed') + err, 'error');
  } else {
    delete errorMap.value[id];
    showHint(t('setting.shortcuts.reset_done_hint'));
  }
}

async function resetAll(scope?: 'global' | 'local') {
  cancelRecording();
  await resetAllShortcuts(scope);
  errorMap.value = {};
  showHint(t('setting.shortcuts.all_reset_hint'));
}

// 分组切换时组件随之卸载，卸载即取消录制
onBeforeUnmount(() => {
  cancelRecording();
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div v-for="group in shortcutGroups" :key="group.scope">
      <ul class="glass-card rounded-2xl shadow-soft">
        <li class="border-b border-accent p-4 pb-2 text-xs uppercase tracking-wide text-ink-faint">
          {{ group.title }}
        </li>
        <li v-for="item in group.items" :key="item.id">
          <ShortcutRow
              :item="item"
              :recording="recordingId === item.id"
              :error="shortcutRowError(item.id)"
              @toggle="toggleShortcutWithHint(item.id)"
              @record="startRecording(item.id)"
              @reset="resetOne(item.id)"
          />
        </li>
      </ul>
      <div v-if="group.hasModified" class="mt-2 flex justify-end">
        <button class="btn-soft" @click="resetAll(group.scope)">
          <svg class="mr-1 inline h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          {{ t('shortcut.reset_all') }}
        </button>
      </div>
    </div>

    <!-- 两组数字快捷粘贴：默认折叠 + 一键开启/关闭/还原 -->
    <div v-for="cg in collapsibleGroups" :key="cg.key" class="glass-card rounded-2xl shadow-soft">
      <div class="flex items-center justify-between gap-2 border-b border-accent p-4">
        <button
            type="button"
            class="flex items-center gap-2 text-xs uppercase tracking-wide text-ink-faint transition-colors hover:text-ink"
            @click="toggleCollapse(cg.key)"
        >
          <svg class="size-4 transition-transform duration-300 ease-soft" :class="collapsed[cg.key] ? '' : 'rotate-90'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 18 6-6-6-6" />
          </svg>
          {{ cg.title }}
        </button>
        <div class="flex items-center gap-3">
          <!-- 整组启用/禁用胶囊开关 -->
          <UiToggleSwitch
              size="sm"
              :model-value="groupAllEnabled(cg)"
              :tip-on="t('setting.shortcuts.disable_group_tip')" :tip-off="t('setting.shortcuts.enable_group_tip')"
              :label="cg.title"
              @change="toggleGroup(cg)"
          />
          <!-- 一键还原（图标按钮） -->
          <button
              type="button"
              class="btn-soft p-2"
              v-tip="t('setting.shortcuts.reset_group')"
              @click="resetGroup(cg)"
          >
            <svg class="size-[1.2em]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
          </button>
        </div>
      </div>
      <!-- 折叠动画与待办「新增任务」同款：collapse-wrap grid-rows 高度过渡 -->
      <div class="collapse-wrap" :class="{ 'is-open': !collapsed[cg.key] }">
        <div>
          <ul>
            <li v-for="item in cg.items" :key="item.id">
              <ShortcutRow
                  :item="item"
                  :recording="recordingId === item.id"
                  :error="shortcutRowError(item.id)"
                  @toggle="toggleShortcutWithHint(item.id)"
                  @record="startRecording(item.id)"
                  @reset="resetOne(item.id)"
              />
            </li>
          </ul>
        </div>
      </div>
    </div>

    <p class="text-xs text-ink-faint">
      {{ t('setting.shortcuts.shortcut_hint') }}
    </p>
  </div>
</template>
