# 设置功能重构方案

> 分析对象：`app/components/setting/`、`app/src/setting/`、`app/components/theme/`
> 目标：在不改变现有视觉与交互的前提下，消除结构性问题，降低修改风险。

## 1. 现状度量

| 文件 | 行数 |
| --- | --- |
| `app/components/setting/SettingMain.vue` | 633（原 3296） |
| `app/src/setting/clipboardState.ts` | 564 |
| `app/src/setting/generalState.ts` | 474 |
| `app/src/setting/smartState.ts` | 416 |
| `app/components/setting/groups/ClipboardSettings.vue` | 426 |
| `app/components/theme/ThemeManager.vue` | 333 |
| `app/components/setting/groups/IslandSettings.vue` | 247 |
| `app/components/setting/groups/SmartSettings.vue` | 246 |
| `app/components/setting/groups/ShortcutSettings.vue` | 242 |
| `app/components/setting/groups/GeneralSettings.vue` | 234 |
| `app/components/setting/groups/AboutSettings.vue` | 137 |
| `app/components/setting/groups/SmartAiControls.vue` | 102 |
| `app/components/setting/groups/NavSettings.vue` | 91 |
| `app/src/setting/aboutUpdate.ts` | 78 |
| `app/src/setting/settingGroups.ts` | 173 |
| `app/components/theme/ThemePreview.vue` | 131 |
| `app/components/theme/ThemeSchemeOverview.vue` | 104 |
| `app/components/setting/SettingInput.vue` | 72 |
| `app/components/setting/ShortcutRow.vue` | 68 |
| `app/components/setting/SettingItemLabel.vue` | 62 |

`SettingMain.vue` 内部（拆分完成后的度量）：

- 6 个 `ref` / `reactive`
- 3 个手写 `watch`
- 12 个函数
- 4 处直接调用 `dbService`
- 0 处按 i18n label 字符串分发（12 处按 `item.id` 分发，其余分组由独立组件承接）

## 2. 问题清单

> 进度：P0-1 ✅ 已完成 / P0-2 ✅ 已完成 / P0-3 ✅ 已完成

### P0 结构问题

#### P0-1 配置清单与界面渲染是两套来源，靠 i18n 字符串当分发键

`settingGroups.ts` 只声明 `label/value/type`，真实控件全部手写在模板里，并用以下方式分发：

```html
<template v-if="item.type === 'action' && item.label === 'setting.general.clear_database'">
<template v-else-if="item.type === 'action' && item.label === 'setting.general.export_data'">
<template v-else-if="item.type === 'input' && item.label === 'setting.general.api_key'">
```

后果：

- 修改任意 label 文案会静默中断功能（编译期无感知）
- `type` 枚举（`input/select/checkbox/action`）无法表达分段控件、文件选择、自定义弹层等现有控件
- 全局搜索索引来自 `settingGroups.ts`，界面来自模板，二者必然漂移；代码内已有「模板尾部按 title 挂载」这类手工对齐注释

**已完成**：`SettingItem` 增加 `id`，全部分发改为 `item.id`，`isWideSettingItem` 同步改为按 id 判断；新增
`app/src/setting/__tests__/settingGroups.spec.ts` 断言 id 非空、全局唯一、与 label 后缀一致。

#### P0-2 标题行渲染重复

搜索模式没有另起一套列表，而是复用同一段模板，但标题行内部把「搜索高亮 / 普通文本」的条件分支复制了两份
（可展开的图片缓存行 + 普通行），来源徽章也只在其中一份里处理。

**已完成**：抽出 `app/components/setting/SettingItemLabel.vue`，统一「名称 + 高亮 + 来源徽章 + 可选折叠箭头」，
两处调用点合并为一次组件调用；搜索态与普通态共用同一份渲染。

#### P0-3 单文件 3296 行

所有分组、所有交互、所有持久化逻辑挤在一个组件里，职责无法隔离：

- 无法按分组独立测试或独立修改
- 任何小改动都要在一个巨型文件里定位
- HMR 与类型推导都变慢

**已完成**：按分组抽离控件与状态，`SettingMain.vue` 3296 → 633 行；分组状态收敛到
`clipboardState.ts` / `smartState.ts` / `generalState.ts`，控件组件见 §3.3。

### P1 持久化层

- 24 个 watch 各自手写 `debouncePersist('raw_kv_key', ...)`，KV 键以字符串字面量散落，存在拼写风险
- 默认值、钳制、防抖、`flushPendingWrites` 在每项里重复实现
- 跨窗口同步路径不统一：部分走 composable，部分直接 `dbService`
- 设置页随 Tab 卸载重建，导致需要模块级单例兜底（`settingOrderCache`、`lastActiveSettingTitle`、清空撤回窗口）

### P2 一致性与测试

- `app/src/setting/` 目前仅有 `settingGroups.spec.ts`（id 非空/唯一/与 label 后缀一致），数值钳制、撤回窗口、导入导出校验仍不可测
- 反馈通道混用：`showHint`（灵动岛）与内联提示文字并存
- 破坏性操作（清空数据库、导入覆盖、恢复备份）确认/撤回体验不一致

## 3. P0 改造方案

### 3.1 引入稳定 id

`SettingItem` 增加 `id` 字段，界面分发只依赖 `id`，与文案解耦：

```ts
export interface SettingItem {
  /** 稳定标识：界面分发、搜索定位、测试断言都用它，禁止随文案变化 */
  id: string;
  label: string;
  value: string | string[];
  type: 'input' | 'select' | 'checkbox' | 'action';
  groupTitle?: string;
}
```

id 采用扁平短名，与现有 i18n key 的后缀保持一致，便于迁移：

| 现有 label | 新 id |
| --- | --- |
| `setting.general.color_scheme` | `color_scheme` |
| `setting.general.clear_database` | `clear_database` |
| `setting.general.api_key` | `api_key` |
| `setting.general.snip_save_dir` | `snip_save_dir` |

迁移规则：取 `label` 最后一个 `.` 之后的部分；若出现重名再人工加前缀。全部 id 必须唯一，可加单元测试断言。

模板里的分发改为：

```html
<template v-if="item.id === 'clear_database'">…</template>
<template v-else-if="item.id === 'export_data'">…</template>
```

同时删除 `item.type ===` 前缀判断中多余的部分，`type` 仅保留给搜索索引与默认控件兜底。

> ✅ 已完成：58 处分发全部改为 `item.id`，并补了 id 唯一性单测。

### 3.2 抽出设置行组件

新增 `app/components/setting/SettingItemLabel.vue`：

- props：`text`、`search`、`highlight`、`expandable`（可折叠箭头）、`expanded`、`tip`、`badge`
- 统一处理：名称、搜索高亮、来源徽章、可展开行的点击区与箭头旋转
- 普通列表与搜索结果共用该组件，消除标题行的重复条件分支

> ✅ 已完成：两处调用点合并为一次组件调用，`SettingItemLabel` 已落地。

### 3.3 按分组拆分组件

`SettingMain.vue` 只保留：左侧分类导航、分组顺序、搜索框、滚动容器、分派渲染。

```
app/components/setting/
├── SettingMain.vue              # 布局 + 分组顺序 + 搜索 + 分派（633 行）
├── SettingItemLabel.vue         # 已有：标题行（名称/高亮/徽章/折叠箭头）
├── SettingInput.vue             # 已有
├── ShortcutRow.vue              # 已有
└── groups/
    ├── ShortcutSettings.vue     # 已有：快捷键
    ├── NavSettings.vue          # 已有：导航栏
    ├── ClipboardSettings.vue    # 已有：剪贴板 / 预览 / 隐私 / 截图控件
    ├── IslandSettings.vue       # 已有：灵动岛 API + Webhook 卡片
    ├── SmartSettings.vue        # 已有：智能剪贴板专属块（模式 / 开关 / 提取规则 / 缓存窗口）
    ├── SmartAiControls.vue      # 已有：AI 子组控件
    ├── GeneralSettings.vue      # 已有：应用 / 外观 / 待办提醒 / 数据管理控件
    └── AboutSettings.vue        # 已有：关于 + 更新检查
```

> 实际拆分按「单 item 控件组件」落地：搜索模式复用同一渲染链，控件状态必须模块级共享，
> 因此每行控件由 `groups/*Settings.vue`（props: `{ item }`）渲染，状态收敛到 `app/src/setting/*State.ts`。

拆分边界原则：

- 状态随分组走：某分组自己的 `ref` / `watch` / 持久化函数一并移入该组件
- 仅跨分组共享的状态（配色、语言、工具提示开关）保留在 `SettingMain` 或既有 composable
- 主题面板（`ThemeManager` / `ThemeSchemeOverview`）作为外观分组内的子组件挂载，位置不变

抽取顺序（每步独立提交、独立跑类型检查）：

1. ✅ `AboutSettings`：应用信息 / 主页 / 检查更新（已落地，SettingMain 3296 → 3103 行）
2. ✅ `ShortcutSettings`：快捷键两组列表 + 数字快捷粘贴折叠组（已落地，SettingMain 3103 → 2877 行）
3. ✅ `IslandSettings`：API 卡片 + Webhook 卡片（已落地，SettingMain 2877 → 2665 行；显示效果项仍由配置驱动渲染块负责）
4. ✅ `NavSettings`：导航栏 tab 顺序与显示开关（已落地，SettingMain 2665 → 2592 行）
5. ✅ `ClipboardSettings`：剪贴板 / 预览 / 隐私 / 截图控件 + `clipboardState.ts`（已落地，SettingMain 2592 → 1814 行）
6. ✅ `SmartSettings` + `SmartAiControls`：智能剪贴板专属块 + AI 子组 + `smartState.ts`（已落地，SettingMain 1814 → 1210 行）
7. ✅ `GeneralSettings`：应用 / 外观 / 待办提醒 / 数据管理 + `generalState.ts`（已落地，SettingMain 1210 → 633 行）

注意两处行为敏感点：

- ✅ 关于页的静默更新检查需跟随设置页挂载触发：已将状态与检查函数收敛到 `app/src/setting/aboutUpdate.ts`，由 `SettingMain.onMounted` 调 `ensureAboutAutoChecked()`（会话内一次），不再依赖进入关于分组
- ✅ 清空数据库的 3 分钟撤回窗口已随 `generalState.ts` 迁移，并保持模块级单例

### 3.4 分组内渲染由配置驱动

> 实现调整：原方案设想的分组级 `SettingRow.vue` 未采用。原因是搜索结果复用同一渲染链且控件可交互，
> 分组级状态无法按需共享；实际落地为「单 item 控件组件 + 模块级状态」：
> 设置行布局仍由 `SettingMain` 统一渲染，控件按 id 委派给 `groups/ClipboardSettings.vue`、
> `SmartAiControls.vue`、`GeneralSettings.vue`，状态收敛到 `src/setting/clipboardState.ts`、
> `smartState.ts`、`generalState.ts`。这样新增一项设置 = 配置加一条 + 对应控件组件加一个分支。

## 4. P1 改造方案（后续）

1. 新增 `useSetting(key, opts)`：统一 `default / clamp / debounce / flush / 跨窗口同步`，替换 24 个手写 watch
2. KV 键收敛到 `src/setting/keys.ts` 常量表，禁止组件内出现裸字符串
3. 设置面板改用 `KeepAlive` 或提升为 store，移除 `settingOrderCache`、`lastActiveSettingTitle` 等模块级修补

## 5. P2 改造方案（后续）

1. 为钳制逻辑、清空撤回窗口、导入导出校验补单测（`app/src/setting/__tests__/`）
2. 反馈通道统一走 `notifyIsland`，删除内联提示文字
3. 数据管理区的破坏性操作统一复用 `DeleteConfirm` + 进度 + 结果反馈

## 6. 验收标准

P0 完成需同时满足：

- [x] 模板中不再出现 `item.label === '...'` 形式的分发
- [x] `SettingItem.id` 全量唯一（单测断言）
- [x] 标题行不再有重复的搜索高亮分支，普通态与搜索态复用 `SettingItemLabel`
- [x] `SettingMain.vue` 行数显著下降，分组逻辑移入 `groups/`（P0-3 完成：3296 → 633 行）
- [x] 分组顺序、滚动定位、搜索高亮、说明气泡、整行宽项行为保持不变
- [x] `npx vue-tsc --noEmit` 通过
- [x] `npm test -- --run` 全绿（49 文件 / 489 用例）
- [x] `npm run build` 成功
