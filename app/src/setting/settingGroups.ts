/**
 * 设置分组静态定义（SettingMain 与全局搜索面板共用）：
 * GlobalSearch 据此构建设置项索引供 Ctrl+P 搜索，命中后跳转设置页并写入搜索词
 * 定位到具体选项——清单单一来源，两处结果天然一致。
 */

export interface SettingItem {
  /**
   * 稳定标识：界面分发、搜索定位、测试断言都用它。
   * 禁止随文案变化；与 i18n key 的后缀保持一致，便于迁移。
   */
  id: string;
  label: string;
  value: string | string[];
  type: 'input' | 'select' | 'checkbox' | 'action';
  /** 搜索结果专用：命中项的来源分组标题（正常渲染时无此字段，用于结果列表显示归属） */
  groupTitle?: string;
}

/** 子分组：顶层分组内的分节卡片（标题 + 该节设置项），控制左侧分类数量 */
export interface SettingChildGroup {
  title: string;
  items: SettingItem[];
}

export interface SettingGroup {
  title: string;
  type: string;
  items: SettingItem[];
  /** 子分组（有则渲染为多张分节卡片，items 直挂方式仅剩类型兼容默认值） */
  children?: SettingChildGroup[];
}

export const settings: SettingGroup[] = [
  {
    title: 'setting.categories.shortcuts',
    type: 'shortcut',
    items: [],
  },
  {
    title: 'setting.categories.nav',
    type: 'nav',
    items: [],
  },
  {
    // 剪贴板：存储上限 / 悬浮预览 / 隐私与安全 三个子分组
    title: 'setting.categories.clipboard',
    type: 'general',
    items: [],
    children: [
      {
        title: 'setting.subgroups.clipboard_general',
        items: [
          { id: 'clipboard_limit', label: 'setting.general.clipboard_limit', value: '', type: 'input' },
          { id: 'image_limit', label: 'setting.general.image_limit', value: '', type: 'input' },
          { id: 'clip_retention', label: 'setting.general.clip_retention', value: '', type: 'select' },
          { id: 'popup_position', label: 'setting.general.popup_position', value: '', type: 'select' },
        ],
      },
      {
        title: 'setting.subgroups.preview',
        items: [
          { id: 'tooltip_window', label: 'setting.general.tooltip_window', value: '', type: 'checkbox' },
          { id: 'tooltip_wrap', label: 'setting.general.tooltip_wrap', value: '', type: 'checkbox' },
          { id: 'paste_restore_clipboard', label: 'setting.general.paste_restore_clipboard', value: '', type: 'checkbox' },
        ],
      },
      {
        title: 'setting.subgroups.privacy',
        items: [
          { id: 'privacy_pause', label: 'setting.general.privacy_pause', value: '', type: 'checkbox' },
          { id: 'sensitive_filter', label: 'setting.general.sensitive_filter', value: '', type: 'checkbox' },
          { id: 'ignored_apps', label: 'setting.general.ignored_apps', value: '', type: 'action' },
        ],
      },
      {
        // 截图（snip）：开关 / 自动复制 / 自动入历史 / 保存格式 / 遮罩暗度 / 默认目录 / 延时 / 捕获光标
        title: 'setting.subgroups.clipboard_snip',
        items: [
          { id: 'snip_enabled', label: 'setting.general.snip_enabled', value: '', type: 'checkbox' },
          { id: 'snip_auto_copy', label: 'setting.general.snip_auto_copy', value: '', type: 'checkbox' },
          { id: 'snip_auto_history', label: 'setting.general.snip_auto_history', value: '', type: 'checkbox' },
          { id: 'snip_delay', label: 'setting.general.snip_delay', value: '', type: 'input' },
          { id: 'snip_capture_cursor', label: 'setting.general.snip_capture_cursor', value: '', type: 'checkbox' },
          { id: 'snip_capture_scope', label: 'setting.general.snip_capture_scope', value: '', type: 'select' },
          { id: 'snip_ocr_lang', label: 'setting.general.snip_ocr_lang', value: '', type: 'input' },
          { id: 'snip_upload_url', label: 'setting.general.snip_upload_url', value: '', type: 'input' },
          { id: 'snip_format', label: 'setting.general.snip_format', value: '', type: 'select' },
          { id: 'snip_mask_opacity', label: 'setting.general.snip_mask_opacity', value: '', type: 'input' },
          { id: 'snip_save_dir', label: 'setting.general.snip_save_dir', value: '', type: 'input' },
        ],
      },
    ],
  },
  {
    // 灵动岛：显示效果子组 + 灵动岛 API 与 Webhook 配置卡片（模板尾部按 title 挂载）
    title: 'setting.categories.island',
    type: 'island',
    items: [],
    children: [
      {
        title: 'setting.subgroups.island_display',
        items: [
          { id: 'island_hint', label: 'setting.general.island_hint', value: '', type: 'checkbox' },
          { id: 'island_delay', label: 'setting.general.island_delay', value: '', type: 'input' },
          { id: 'island_duration', label: 'setting.general.island_duration', value: '', type: 'input' },
        ],
      },
    ],
  },
  {
    // 智能与 AI：智能剪贴板专属块在前（模板按 type==='smart' 渲染），AI 分析子组卡片在后
    title: 'setting.categories.smart',
    type: 'smart',
    items: [],
    children: [
      {
        title: 'setting.subgroups.ai',
        items: [
          { id: 'ai_provider', label: 'setting.general.ai_provider', value: '', type: 'select' },
          { id: 'ai_base_url', label: 'setting.general.ai_base_url', value: '', type: 'input' },
          { id: 'ai_model', label: 'setting.general.ai_model', value: '', type: 'input' },
          { id: 'ai_test', label: 'setting.general.ai_test', value: '', type: 'action' },
          { id: 'api_key', label: 'setting.general.api_key', value: '', type: 'input' },
          { id: 'ai_analysis_max', label: 'setting.general.ai_analysis_max', value: '', type: 'input' },
        ],
      },
    ],
  },
  {
    // 通用：应用 / 外观与语言 / 待办与提醒 / 数据管理 四个子组
    title: 'setting.categories.general',
    type: 'general',
    items: [],
    children: [
      {
        title: 'setting.subgroups.app',
        items: [
          { id: 'launch_at_startup', label: 'setting.general.launch_at_startup', value: '', type: 'checkbox' },
          { id: 'auto_hide', label: 'setting.general.auto_hide', value: '', type: 'checkbox' },
          { id: 'app_usage_tracking', label: 'setting.general.app_usage_tracking', value: '', type: 'checkbox' },
          { id: 'replay_onboarding', label: 'setting.general.replay_onboarding', value: '', type: 'action' },
        ],
      },
      {
        title: 'setting.subgroups.appearance',
        items: [
          { id: 'color_scheme', label: 'setting.general.color_scheme', value: '', type: 'select' },
          { id: 'locale', label: 'setting.general.locale', value: '', type: 'select' },
          { id: 'mask_blur', label: 'setting.general.mask_blur', value: '', type: 'input' },
          { id: 'festival_egg', label: 'setting.general.festival_egg', value: '', type: 'checkbox' },
        ],
      },
      {
        title: 'setting.subgroups.todo_notify',
        items: [
          { id: 'smart_reminder', label: 'setting.general.smart_reminder', value: '', type: 'checkbox' },
          { id: 'todo_system_notify', label: 'setting.general.todo_system_notify', value: '', type: 'checkbox' },
        ],
      },
      {
        title: 'setting.subgroups.data',
        items: [
          { id: 'clear_database', label: 'setting.general.clear_database', value: '', type: 'action' },
          { id: 'export_data', label: 'setting.general.export_data', value: '', type: 'action' },
          { id: 'import_data', label: 'setting.general.import_data', value: '', type: 'action' },
          { id: 'auto_backup_restore', label: 'setting.general.auto_backup_restore', value: '', type: 'action' },
        ],
      },
    ],
  },
  {
    title: 'setting.categories.about',
    type: 'about',
    items: [],
  }
];
