# 截图工具功能测试与问题排查清单

> 排查范围：快捷键注册与触发 / 普通框选 / 长截图 / 编辑标注 / 导出保存 / 多显示器·DPI / 后台与异常恢复。
> 优先级定义：**P0** = 核心功能阻塞；**P1** = 核心功能缺陷（可用但体验/正确性受损）；**P2** = 边界/健壮性；**P3** = 优化项。

---

## 一、已知问题扩展

### 问题 1（P0）截图快捷键触发后自动完成框选并直接生成截图，无法自主框选

**现象**：按下截图快捷键后，未经过任何鼠标框选操作，选区即被填满并立即产出截图，用户无法选择/调整范围。

**触发条件（代码级，按可能性排序）**

1. **非「自由框选」入口被触发或键位误触**：截图实际注册了 4 个全局入口
   `Control+Alt+A`(region) / `F`(fullscreen) / `W`(window) / `R`(last)，键位相邻极易误触。
   后三者会**预选区域并直接进入 `selected` 态**：
   - [InitShortcuts.ts](app/src/commands/shortcuts/InitShortcuts.ts#L247-L284) 定义四个入口默认键位；
   - [preselect.ts](app/src/snip/preselect.ts#L42-L48) `preselectSource`：`fullscreen`/`window`/`last` 产生预选矩形，仅 `region` 返回 `null`；
   - [snip.vue](app/pages/snip.vue#L341-L346) `startSession`：只要 `preselect` 有效即 `selection.value = {...preselect}` 并置 `mode='selected'`。

2. **`last` 入口复用残留选区**：[snipSettings.ts](app/src/snip/snipSettings.ts#L273-L287) `getSnipLastRegion` 从 KV 读上次选区，若上次是全屏/大区域，`Ctrl+Alt+R` 会立即铺满并进入 `selected`。

3. **热键残留 / 键盘自动重复事件被页内确认逻辑吸收**：overlay 获得焦点的瞬间，全局热键的 `keydown`（尤其长按连发/自动重复）可能残留在页内监听里：
   - [snip.vue](app/pages/snip.vue#L790-L793) `Enter` 在 `mode==='selected'` 且无标注工具时直接 `confirmSelection('copy')`；
   - [snip.vue](app/pages/snip.vue#L1189-L1201) `confirmSelection` 无 `e.repeat` 过滤、无「预选需二次确认」校验，立即 `emit('snip:confirm')` 生成截图。

**影响范围**：全部截图入口；一旦误触发，用户完全丧失自主框选能力，属核心功能阻塞。

**修复方案（技术实现方向）**

1. **预选必须二次确认**：在 `startSession` 里区分「预选态」与「用户框选态」。预选进入 `selected` 后，`confirmSelection` / `Enter` / 双击一律要求显式二次确认（工具条「确认」按钮或再次 `Enter`），绝不因预选自动出图。落地点 [snip.vue](app/pages/snip.vue#L341-L346) 增加 `preselected=true` 标记。
2. **按键吸收窗口**：`startSession` 后 150ms 内忽略 `keydown`/`dblclick`（置 `ignoreInputUntil = Date.now()+150`），阻断热键残留事件误确认。落地点 [snip.vue](app/pages/snip.vue#L720) `onKeydown` 与 [L1168] `onDblClick`。
3. **过滤键盘自动重复**：`onKeydown` 首行加 `if (e.repeat) return;`。
4. **`last` 入口空值防护**：确认 `getSnipLastRegion` 无历史返回 `null`（当前已实现，需补单测锁定），且 `region` 入口永远不下发 preselect（当前已正确，需回归测试防回退）。

---

### 问题 2（P1）长截图无实时预览，无法确认已捕获内容范围

**现象**：长截图模式下，屏幕进入鼠标穿透态，画面只剩一个「转圈 + 帧数 + 秒数」的 HUD，**没有任何已捕获内容的实时预览**，用户只能靠滚动感觉，无法确认已覆盖范围。

**代码依据**

- [snip.vue](app/pages/snip.vue#L1632) 进入 `longMode=true`；
- [snip.vue](app/pages/snip.vue#L1647) `setIgnoreCursorEvents(true)` 使 overlay 鼠标穿透（保证用户能滚目标窗口）；
- [snip.vue](app/pages/snip.vue#L2038-L2044) 长截图期间仅渲染 HUD（帧数 + 秒数 + spinner），冻结画面/遮罩/选区被 `.snip-long-mode` 样式隐藏；
- 捕获结果只记录 `longFrames` 计数与 `refs` 数组，**未在捕获过程中回渲染任何画面**（[snip.vue](app/pages/snip.vue#L1652-L1668)）。

**影响范围**：长截图核心体验缺失，易漏内容、重复滚动或提前/滞后停止。

**修复方案（技术实现方向）**

1. **增加实时预览层**：在穿透主区之外新增一个不抢焦点、不遮挡滚动区的**浮动预览小窗（minimap / 增长式缩略图）**。每捕获到新帧（[snip.vue](app/pages/snip.vue#L1653) 拿到 `fileRef` 后），立即 `decode` 该帧并追加渲染到预览 canvas，实时展示「已拼接高度 / 已捕获范围」。
2. **可选：Rust 侧增量 stitch**：在 [capture.rs](src-tauri/src/snip/capture.rs#L639-L679) 的 `snip_capture_region` 捕获循环里，新增 `snip_stitch_preview` 返回「已拼到当前帧」的中间预览引用，前端按帧拉取，避免前端重复解码大图。
3. 预览窗口定位到选区外侧（不覆盖用户正在滚动的内容），并在 HUD 同步显示「已捕获高度 N px」。

---

## 二、全流程全模块排查清单（按优先级排序）

### 问题 3（P1）全局热键冲突无主动检测机制

- **现象**：`Control+Alt+A` 与微信/QQ/系统自带截图等常见软件冲突，被占用后截图快捷键静默失效或抢占，用户无明确提示。
- **代码依据**：[ShortcutManager.ts](app/src/commands/shortcuts/ShortcutManager.ts#L92-L124) `register` 仅 `catch` 异常继续，未区分「被系统/他程序占用」；失败项汇总进 [InitShortcuts.ts](app/src/commands/shortcuts/InitShortcuts.ts#L290-L308) `failedShortcutIds` 仅设置页标红，无主动弹岛提醒。
- **修复方案**：在 Rust `register` 返回的错误码里区分「注册失败原因」，前端对截图等核心快捷键失败时**弹岛提示 + 设置页标红 + 建议改键**；新增「检测冲突」按钮一键回读注册状态。

### 问题 4（P2）延时截图定时器无守卫，重复触发叠加

- **现象**：设置 `snip_delay_sec>0` 时，快速连按截图键会叠加多个 `setTimeout`。
- **代码依据**：[ScreenshotCommand.ts](app/src/commands/global/ScreenshotCommand.ts#L28-L31) `setTimeout(() => openSnip(...))` 无去重/取消；`openSnip` 虽有 `opening/snip` 守卫（[snipManager.ts](app/src/snip/snipManager.ts#L319-L328)）防并发，但多次触发会造成「提示重复弹出、最后一次延时不定」的观感异常。
- **修复方案**：命令层记录 `delayTimer`，重复触发时 `clearTimeout` 重置；`openSnip` 前再校验 `isSnipOpen()`，二次触发按取消处理。

### 问题 5（P2）长截图静止判定与超时硬限制偏粗糙

- **现象**：静止判定 `idle>=6 次 × 350ms ≈ 2.1s`（[snip.vue](app/pages/snip.vue#L1665)）且需 `>=2` 帧才结束；另有 20s 硬超时（[snip.vue](app/pages/snip.vue#L1652)）。慢滚动或长页面容易被误判「滚动结束」提前拼接，或超时截断。
- **修复方案**：静止阈值与最大时长做成可配置项；超时前 3s 弹岛倒计时提示；超时仍拼接已捕获帧而非直接放弃。

### 问题 6（P2）多显示器混合 DPI 下的缩放基准

- **现象**：覆盖窗 `scale` 取「光标所在屏」的 `scaleFactor`（[snipManager.ts](app/src/snip/snipManager.ts#L425-L429)），混合 DPI 多屏下非光标屏内容存在缩放开销/潜在偏移（代码注释已自述该平台限制）。
- **修复方案**：捕获后逐屏记录各自 `scaleFactor`，混合 DPI 时对非光标屏区域做补偿或至少给出限制提示；补多屏混合 DPI 的集成用例。

### 问题 7（P3）异常中断与残留清理

- **现象/依据**：截图会话靠 `snip` 会话纪元 + `pendingFull` 8s 超时兜底（[snipManager.ts](app/src/snip/snipManager.ts#L379-L388)）；覆盖窗/贴图窗销毁有 `tauri://error`/`destroyed` 监听重置（[snipManager.ts](app/src/snip/snipManager.ts#L143-L146、L218-L223)）。但进程强杀时残留的全分辨率落盘临时文件无明确清理入口。
- **修复方案**：启动时清理 `images` 目录下未被任何 `imgfile:` 引用且创建时间早于阈值（如 24h）的孤儿截图文件，复用现有 `imageRef` 孤儿清理链路。

### 问题 8（P3）编辑标注与导出保存的可用性待验证（人工回归）

- **现状（代码具备）**：标注工具齐全（rect/ellipse/arrow/line/pen/highlighter/text/mosaic/step/move + 撤销/重做/删除/复制，[snip.vue](app/pages/snip.vue#L1305-L1330)）；保存走页面自闭环 `doSave`（覆盖窗直连 Rust，[snipManager.ts](app/src/snip/snipManager.ts#L654-L656) 注释说明跨窗口事件链曾静默断点）。
- **待验证项**：保存路径记忆、格式（png/jpg）与质量参数、`Ctrl+S` 快捷保存、复制到剪贴板 DIB 格式在第三方软件（微信/Word/PS）的粘贴兼容性、马赛克大块下的性能。
- **修复方向**：为 `doSave` 补错误码透传与可见失败提示（当前失败仅岛内 toast）；补充保存/粘贴兼容性回归用例。

---

## 三、修复落地顺序建议

1. **P0 问题 1**：预选二次确认 + 按键吸收窗口 + `e.repeat` 过滤（改动集中在 `snip.vue`）。
2. **P1 问题 2**：长截图实时预览层（`snip.vue` 捕获循环 + 模板，可先做前端 minimap，再考虑 Rust 增量 stitch）。
3. **P1 问题 3**：快捷键冲突主动检测与提示（`ShortcutManager` + Rust 注册错误码）。
4. **P2 问题 4/5/6**：延时守卫、长截图阈值可配置、混合 DPI 补偿。
5. **P3 问题 7/8**：孤儿文件清理、编辑/导出回归补强。
