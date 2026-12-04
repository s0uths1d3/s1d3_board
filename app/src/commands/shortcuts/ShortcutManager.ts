import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import type { ShortcutConfig } from './ShortcutConfig';
import statsService from "~/src/statistics/statsService";
import { isEditingField } from "~/utils/focusNavigation";
import { isElementDragging } from "~/src/core/dragState";

/** 长按重复：首次触发后的等待（留出识别当前分组的视觉时间） */
const HOLD_REPEAT_DELAY_MS = 500;
/** 长按重复：之后的连续切换节拍（过快会导致看不清当前分组） */
const HOLD_REPEAT_INTERVAL_MS = 350;
/** 长按重复：节拍活性校验——物理键按住期间系统持续上报自动重复 keydown（约 30 次/秒），
 *  以此作为「键仍在按住」的活信号；信号超时（键已松开/焦点异常）节拍自停，
 *  不依赖 keyup 事件必达 */
const HOLD_REPEAT_STALE_MS = 600;
/** 长按重复：安全上限（防止 Released 事件丢失时无限切换） */
const HOLD_REPEAT_MAX_MS = 10000;

/** 单个快捷键的长按重复定时器集合 */
interface HoldRepeatState {
    timeout?: ReturnType<typeof setTimeout>;
    interval?: ReturnType<typeof setInterval>;
    cap?: ReturnType<typeof setTimeout>;
    /** 上一拍命令是否仍在执行：避免慢命令叠加造成切换错乱 */
    busy?: boolean;
    /** 最近一次自动重复 keydown / Pressed 的时间戳（活信号） */
    lastRepeatAt?: number;
}

export class ShortcutManager {
    private localHandlers: (() => void)[] = [];
    /** JS 侧注册的全局快捷键清单：清理时逐个注销（见 unregisterAllGlobals） */
    private globalKeys: string[] = [];
    /** 正在长按重复的快捷键（id → 定时器）：按住期间仅由定时器驱动，松开即清理 */
    private holdTimers = new Map<string, HoldRepeatState>();
    /** 失焦/隐藏守卫只绑定一次 */
    private guardsBound = false;

    /** 执行命令并埋点：长按重复与首次触发共用（异常不外抛，避免中断后续按键） */
    private async triggerCommand(config: ShortcutConfig, event?: { state: 'Pressed' | 'Released' }): Promise<void> {
        void statsService.record({ shortcut_count: 1 });
        try {
            await config.command.execute(event ?? { state: 'Pressed' });
        } catch (e) {
            console.error(`[Shortcut Command Failed] ${config.id}:`, e);
        }
    }

    /**
     * 开始长按重复：首次触发由调用方立即执行，这里只负责"按住后"的连续触发。
     * 延迟 HOLD_REPEAT_DELAY_MS 后按 HOLD_REPEAT_INTERVAL_MS 节拍重复；每拍先做
     * 活性校验（自动重复 keydown 流停止 = 键已松开）再执行，松开即停不依赖 keyup。
     * 复用已有占位状态（首按触发后、startHoldRepeat 前到达的系统重复不再逐个透发）。
     */
    private startHoldRepeat(config: ShortcutConfig): void {
        const state = this.holdTimers.get(config.id) ?? {};
        state.lastRepeatAt = Date.now();
        state.timeout ??= setTimeout(() => {
            state.interval = setInterval(() => {
                // 活性校验：自动重复流已停（键松开/焦点丢失）→ 自停
                if (Date.now() - (state.lastRepeatAt ?? 0) > HOLD_REPEAT_STALE_MS) {
                    this.stopHoldRepeat(config.id);
                    return;
                }
                // 串行化：上一拍未完成时跳过本拍，避免命令堆积导致分组切换顺序错乱
                if (state.busy) return;
                state.busy = true;
                void this.triggerCommand(config).finally(() => { state.busy = false; });
            }, HOLD_REPEAT_INTERVAL_MS);
        }, HOLD_REPEAT_DELAY_MS);
        // 兜底：即使收不到 Released（窗口失焦/事件丢失）也不会无限切换
        state.cap = setTimeout(() => this.stopHoldRepeat(config.id), HOLD_REPEAT_MAX_MS);
        this.holdTimers.set(config.id, state);
    }

    /** 停止指定快捷键的长按重复（幂等） */
    private stopHoldRepeat(id: string): void {
        const state = this.holdTimers.get(id);
        if (!state) return;
        if (state.timeout) clearTimeout(state.timeout);
        if (state.interval) clearInterval(state.interval);
        if (state.cap) clearTimeout(state.cap);
        this.holdTimers.delete(id);
    }

    /** 是否处于长按重复中（用于忽略系统自动重复上报的 Pressed，避免双倍切换） */
    private isHolding(id: string): boolean {
        return this.holdTimers.has(id);
    }

    /** 清空全部长按重复（失焦/隐藏/注销时调用，避免定时器悬挂） */
    private stopAllHoldRepeats(): void {
        for (const id of [...this.holdTimers.keys()]) this.stopHoldRepeat(id);
    }

    /** 窗口失焦、页面隐藏时强制停止长按重复：此时可能收不到 keyup / Released */
    private bindGuards(): void {
        if (this.guardsBound || typeof window === 'undefined') return;
        this.guardsBound = true;
        window.addEventListener('blur', () => this.stopAllHoldRepeats());
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.stopAllHoldRepeats();
        });
    }

    async register(config: ShortcutConfig) {
        this.bindGuards();
        // 未绑定（空 key）或单独禁用的快捷键不注册/不响应
        if (!config.key) {
            console.log(`[Shortcut Unbound] ${config.id}`);
            return;
        }
        if (config.enabled === false) {
            console.log(`[Shortcut Disabled] ${config.id}`);
            return;
        }
        if (config.scope === 'global') {
            // 先注销可能残留的同名全局快捷键（HMR/reload 后 Rust 侧可能仍占用），
            // 避免 "HotKey already registered" 导致该快捷键失效
            try {
                await unregister(config.key);
            } catch (e) {
                // 未注册过则忽略
            }
            await register(config.key, async (event) => {
                const state = (event as { state?: 'Pressed' | 'Released' } | undefined)?.state ?? 'Pressed';
                // 松开主键：立即停止长按重复（Windows 侧 global-hotkey 轮询 GetAsyncKeyState 上报 Released）
                if (state === 'Released') {
                    this.stopHoldRepeat(config.id);
                    return;
                }
                // 长按期间若系统重复上报 Pressed：刷新活信号并交给定时器驱动，避免双倍切换
                if (config.holdRepeat && this.isHolding(config.id)) {
                    const st = this.holdTimers.get(config.id);
                    if (st) st.lastRepeatAt = Date.now();
                    return;
                }
                if (config.holdRepeat) {
                    // 先占位进入 holding：首拍前（命令 await 期间）到达的系统重复不再逐个透发
                    this.holdTimers.set(config.id, { lastRepeatAt: Date.now() });
                }
                await this.triggerCommand(config, event as { state: 'Pressed' | 'Released' });
                if (config.holdRepeat) this.startHoldRepeat(config);
            });
            if (!this.globalKeys.includes(config.key)) this.globalKeys.push(config.key);
            console.log(`[Global Shortcut Registered] ${config.key}`);
        } else if (config.scope === 'local') {
            const handler = async (e: KeyboardEvent) => {
                const key = config.key.toLowerCase();
                const pressedKey = e.key.toLowerCase();

                // 长按产生的重复按键：方向键导航与 Ctrl+←/→ 切换标签允许长按连续响应（e.repeat 也响应）；
                // 命令类快捷键（如 Enter 粘贴、Delete 等）长按仍只触发一次，避免误操作。
                const repeatableKeys = ['arrowup', 'arrowdown', 'arrowleft', 'arrowright'];
                if (e.repeat && !repeatableKeys.includes(pressedKey)) return;

                // 注意：'Control+X' 小写后是 'control+x'，不含子串 'ctrl'，
                // 必须同时匹配 'ctrl' 与 'control'（以及 mac 的 'command'），否则 Ctrl+Enter 等键永远无法命中。
                const ctrl = key.includes('ctrl') || key.includes('control') || key.includes('command');
                const alt = key.includes('alt');
                const shift = key.includes('shift');

                // 切标签快捷键若被污染为无修饰方向键（如 ArrowLeft），
                // 强制按 Ctrl+←/→ 匹配：保证 Ctrl+←/→ 始终有效，单按方向键不会误切标签。
                // 用户自定义的带修饰键配置（如 Alt+←/→）不受影响。
                const isSwitchTab = config.id === 'switch_prev_tab' || config.id === 'switch_next_tab';
                const effectiveCtrl = isSwitchTab && !ctrl && !alt && !shift ? true : ctrl;

                // —— 编辑态守卫（在匹配前拦截，但不误伤"命令面板"式搜索框）——
                const target = e.target as HTMLElement | null;
                const cls = target?.classList;
                const inSearchSurface = !!cls && (cls.contains('todo-search-input') || cls.contains('list-search-input'));
                if (isEditingField(e.target)) {
                    const hasCmdModifier = e.ctrlKey || e.metaKey || e.altKey;
                    if (hasCmdModifier || pressedKey === 'escape') {
                        // 带修饰键（Ctrl+←/→ 切标签、Ctrl+Enter 保存、Ctrl+L 收藏等）与 Esc：
                        // 不参与文本编辑，放行继续匹配——否则主页面默认聚焦在搜索框里，
                        // Ctrl+←/→ 切换标签等快捷键会全部失效。
                    } else if (inSearchSurface) {
                        // 搜索框是"命令面板"：无修饰的方向键/Enter 放行（列表选择、Enter 粘贴）。
                        // Delete 同样放行——主列表 Tab 默认/切入即聚焦搜索框（clip 切 tab 强制聚焦），
                        // 在此吞掉会让"Del 删除选中项"在绝大多数时候失效；且前向删除（Forward Delete）
                        // 几乎不用于文本编辑。Backspace 保持原生删字，不劫持文本编辑。
                        if (pressedKey === 'backspace') return;
                    } else {
                        // 其余可编辑元素（便签 textarea、常用剪贴编辑框等）：
                        // 无修饰键的原生文本键（Enter 换行、删字、移动光标、输入）不触发命令，
                        // 避免便签无法换行、编辑框里误触发"隐藏窗口+模拟粘贴"
                        return;
                    }
                }

                // 精确匹配修饰键：配置了某修饰键必须按下，未配置则不许按下。
                // 避免如 Ctrl+Enter 同时命中「Enter 粘贴」（无修饰键）导致双重触发。
                const modifierMatch =
                    (effectiveCtrl === (e.ctrlKey || e.metaKey)) &&
                    (alt === e.altKey) &&
                    (shift === e.shiftKey);

                const mainKey = key.split('+').pop()?.trim() ?? '';
                // 数字键（Ctrl+1~0 / Ctrl+Shift+1~0）：用 e.code 匹配（如 'Digit1'），
                // 因为 Shift 组合下 e.key 会变成符号字符（美式键盘 Shift+1 为 '!'），精确比对会失效。
                // mainKey 已兜底为空字符串，避免 undefined 传入正则/模板字符串。
                const isDigitKey = /^[0-9]$/.test(mainKey);
                const mainKeyMatch = isDigitKey
                    ? (e.code ?? '').toLowerCase() === `digit${mainKey}`
                    : pressedKey === mainKey;
                const isMatch = mainKeyMatch && modifierMatch;

                if (isMatch) {
                    // 拖拽进行中 Esc 让位：元素拖动（待办重排/变子任务、日历改期、便签重排/拖出钉桌）
                    // 期间按 Esc 的语义是「取消本次拖拽」（组件自带 Esc 取消 / 浏览器取消 DnD），
                    // 不执行 hide_window；不 preventDefault 以保留浏览器取消拖拽的默认行为。
                    if (config.id === 'hide_window' && isElementDragging()) return;
                    // 命中本地快捷键：阻止默认行为（如 Enter 在输入框的换行/提交），避免与命令重复触发。
                    // stopImmediatePropagation 阻断同 window 上其余局部快捷键监听器，
                    // 保证最先注册的 Ctrl+←/→ 切换标签拥有最高优先级，且不产生双重触发。
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    // 已进入长按重复：刷新活信号并忽略系统自动重复的 keydown（重复触发由定时器统一节拍）
                    if (config.holdRepeat && this.isHolding(config.id)) {
                        const st = this.holdTimers.get(config.id);
                        if (st) st.lastRepeatAt = Date.now();
                        return;
                    }
                    if (config.holdRepeat) {
                        // 先占位进入 holding：首拍前（命令 await 期间）到达的系统自动重复不再逐个透发
                        this.holdTimers.set(config.id, { lastRepeatAt: Date.now() });
                    }
                    await this.triggerCommand(config, { state: 'Pressed' });
                    if (config.holdRepeat) this.startHoldRepeat(config);
                } else if (pressedKey === 'arrowup' || pressedKey === 'arrowdown') {
                    // 方向键即使未命中命令也阻止默认滚动，避免页面随方向键滚动
                    e.preventDefault();
                }
            };
            window.addEventListener('keydown', handler);
            this.localHandlers.push(() => window.removeEventListener('keydown', handler));
            // 长按重复：组合键任一部分松开即停止（主键或修饰键）。按住 Ctrl+→ 连切时
            // 松开 Ctrl、只留方向键按住，组合已不完整——继续连切不符合直觉。
            // keyup 事件自带当时的修饰键按住状态，据此判定组合是否完整
            if (config.holdRepeat) {
                const parts = config.key.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
                const releaseKey = parts.pop() ?? '';
                const releaseIsDigit = /^[0-9]$/.test(releaseKey);
                const wantsCtrl = parts.includes('ctrl') || parts.includes('control') || parts.includes('command');
                const wantsAlt = parts.includes('alt');
                const wantsShift = parts.includes('shift');
                const upHandler = (e: KeyboardEvent) => {
                    const released = (e.key ?? '').toLowerCase();
                    const mainReleased = releaseIsDigit
                        ? (e.code ?? '').toLowerCase() === `digit${releaseKey}`
                        : released === releaseKey;
                    const modReleased =
                        (wantsCtrl && !(e.ctrlKey || e.metaKey)) ||
                        (wantsAlt && !e.altKey) ||
                        (wantsShift && !e.shiftKey);
                    if (mainReleased || modReleased) this.stopHoldRepeat(config.id);
                };
                window.addEventListener('keyup', upHandler);
                this.localHandlers.push(() => window.removeEventListener('keyup', upHandler));
            }
            console.log(`[Local Shortcut Registered] ${config.key}`);
        }
    }

    /** 注册全部快捷键，返回注册失败的项（供调用方判定"保存成功但键已失效"并回滚） */
    async registerAll(configs: ShortcutConfig[]): Promise<ShortcutConfig[]> {
        const failed: ShortcutConfig[] = [];
        // Ctrl+←/→ 切换标签页优先注册：先注册的监听器先执行，
        // 配合命中后的 stopImmediatePropagation 实现最高优先级。
        const priorityIds = new Set(['switch_prev_tab', 'switch_next_tab']);
        const priority = configs.filter(c => priorityIds.has(c.id));
        const rest = configs.filter(c => !priorityIds.has(c.id));
        for (const config of [...priority, ...rest]) {
            // 逐个注册并容错：某个快捷键（如全局 Ctrl+I 与系统冲突）注册失败时，
            // 不中断后续注册，确保方向键等本地快捷键始终生效。
            try {
                await this.register(config);
            } catch (e) {
                failed.push(config);
                console.error(`[Shortcut Register Failed] ${config.key}:`, e);
            }
        }
        return failed;
    }

    /** 注销所有全局快捷键（仅 JS 侧管理的键） */
    async unregisterAllGlobals() {
        // 逐个注销而非插件级 unregisterAll：后者清空整个插件注册表，
        // 会连 Rust 侧启动时注册的钩子（全局 Ctrl+V 粘贴感知）一并误删，
        // 导致 Ctrl+V 钩子在前端 initShortcuts 时被静默清除、粘贴感知永久失效
        for (const key of this.globalKeys) {
            try {
                await unregister(key);
            } catch {
                // 已失效/未注册的键忽略（register 前也有逐键预注销兜底）
            }
        }
        this.globalKeys = [];
        console.log('[All Global Shortcuts Unregistered]');
    }

    /** 注销所有局部快捷键 */
    unregisterAllLocals() {
        this.localHandlers.forEach(unregister => unregister());
        this.localHandlers = [];
        console.log('[All Local Shortcuts Unregistered]');
    }

    /** 注销所有快捷键 */
    async unregisterAll() {
        // 先停长按重复，避免定时器在注销后继续驱动命令
        this.stopAllHoldRepeats();
        await this.unregisterAllGlobals();
        this.unregisterAllLocals();
    }
}
