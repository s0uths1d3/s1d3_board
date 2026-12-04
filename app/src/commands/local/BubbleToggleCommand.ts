import type { Command } from '../Command';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { availableMonitors, cursorPosition, getCurrentWindow } from '@tauri-apps/api/window';
import { listen, emit, emitTo, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { writeText } from 'tauri-plugin-clipboard-api';
import { register as registerGlobalShortcut, unregister as unregisterGlobalShortcut } from '@tauri-apps/plugin-global-shortcut';
import { saveClipboardTextExplicit, suppressUseCountBump } from '../../clipboard/clipboardListener';
import { parseClipItem } from '../../smart-clip/smartClip';
import { describeClipboardReadError, pickSelectedRingContent, resolveClipboardSource } from '../../smart-clip/clipboardSource';
import { planAnalysis, type AnalysisOutcome, type AnalysisPlan } from '../../smart-clip/analysis';
import { normalizeSegments, mergeAiSegments, type RingSegment } from '../../smart-clip/ringSegments';
import { recordPaste, recordAiAdoption } from '../../smart-clip/habitProfile';
import { notifyIsland, notifyIslandPaste, suppressIslandCopy } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';
import { classifyAiError } from '~/utils/aiError';
import { hashText } from '~/utils/hash';
import dbService from '../../db/dbService';
import { getSelectedItem } from './clipboardStore';

/**
 * Ctrl+B 环形片段盘（设计文档 §4.4，单窗口版）。
 *
 * 整环（环心控制盘 + 环绕气泡）收口在一只透明 overlay 窗口（components/ring/RingOverlay），
 * 选中 / 导航 / 翻页 / 键盘由页面自治；本命令只负责开关生命周期、解析与 AI 两阶段管线、
 * 写剪贴板 + 模拟粘贴、习惯落库等需要主窗口上下文的副作用。
 *
 * 两阶段上屏：阶段一本地拆分完成即推数据显示（不等 AI）；阶段二 AI 分析完成后把去重
 * 后的新增片段推给页面补位上环。每次会话以 ts 为纪元，await 恢复后先校验 epochAlive，
 * 环被关闭后旧异步流程立即失效。
 */

/** overlay 窗口逻辑尺寸：恰好容纳 8 槽位环（页面按窗口实际尺寸自适应布点） */
const OVERLAY_W = 920;
const OVERLAY_H = 640;
/** ready 握手超时：页面加载异常时放弃开环，不留无响应的幽灵环 */
const READY_TIMEOUT_MS = 8000;

interface RingSession {
  /** 会话纪元：每次开环取时间戳，旧异步流程据此自我失效 */
  ts: number;
  overlay: WebviewWindow;
  unlisteners: UnlistenFn[];
}

let ring: RingSession | null = null;
/** 开环流程进行中（含读剪贴板、建窗握手等 await）：期间的连按必须忽略，避免并发建环 */
let opening = false;
/** 当前环盘的内容源与 overlay label：长按 Ctrl+B 强制刷新时重分析/重投递用 */
let ringContent = '';
let ringLabel = '';

// ===== 待粘贴武装（Enter 加入剪贴板后的接力交互） =====
// 环内 Enter 只写剪贴板并关环；随后在目标应用里按一次回车即把该内容插入当前
// 激活输入框（模拟 Ctrl+V，原生粘贴 = 光标处插入，不覆盖已有输入）。
const PASTE_ARM_TIMEOUT_MS = 15000;
let pasteArmed = false;
let pasteArmTimer: ReturnType<typeof setTimeout> | null = null;

export class BubbleToggleCommand implements Command {
  async execute(event?: { state: string }): Promise<void> {
    if (event?.state !== 'Pressed') return;
    // openRing 内多次 await 期间 ring 尚未赋值，连按会并发开出两只环：
    // 后一只覆盖会话引用，前一只窗口无人关闭，旧内容/旧分析结果滞留在屏幕上
    if (opening) return;
    if (ring) {
      await closeRing(); // toggle off（粘贴后环已销毁，重按即全新开环）
      return;
    }
    opening = true;
    try { await openRing(); } finally { opening = false; }
  }
}

/**
 * 列表条目显式触发分析（右键「AI 分析」）：内容取自用户点名的历史条目，
 * 走与 Ctrl+B 完全相同的开环管线（本地切分 + 按设置开关执行 AI 分析）。
 * 入口显式、目标确定，不属于「隐式引用历史内容」。
 */
export async function analyzeClipboardItemContent(content: string): Promise<void> {
  const text = (content ?? '').trim();
  if (!text || opening) return;
  if (ring) await closeRing();
  opening = true;
  try { await openRing(text); } finally { opening = false; }
}

function epochAlive(ts: number): boolean {
  return !!ring && ring.ts === ts;
}

/** 延迟解绑：Tauri 2.11 的 listen 注册脚本走 webview eval 宏任务队列，listen 返回后
 *  立即解绑会因注册尚未执行而抛 unhandled rejection 且泄漏；先 yield 一次宏任务。 */
async function safeUnlisten(u: UnlistenFn): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  try { await u(); } catch { /* ignore */ }
}

/** 整体关闭：销毁 overlay + 解绑监听 + 解除待粘贴武装（幂等，重入安全） */
async function closeRing(): Promise<void> {
  const current = ring;
  ring = null;
  ringContent = '';
  ringLabel = '';
  void disarmPendingPaste();
  // 解除主窗口失焦自动隐藏的豁免（app.vue tryHideMainWindow 据此跳过连带隐藏）
  (window as any).__ringActive = false;
  if (!current) return;
  current.unlisteners.forEach((u) => { void safeUnlisten(u); });
  void current.overlay.close().catch(() => {});
}

/** 光标所在显示器正中（逻辑坐标，不跟随鼠标） */
async function ringCenter(): Promise<{ cx: number; cy: number; monitor: { w: number; h: number } }> {
  const FALLBACK = { cx: 200, cy: 200, monitor: { w: 1920, h: 1080 } };
  try {
    const [cursor, monitors] = await Promise.all([cursorPosition(), availableMonitors()]);
    const inside = monitors.find((m) => {
      const { x, y } = m.position;
      return cursor.x >= x && cursor.x < x + m.size.width && cursor.y >= y && cursor.y < y + m.size.height;
    }) ?? monitors[0];
    if (!inside) return FALLBACK;
    const scale = inside.scaleFactor || 1;
    // monitor.position/size 为物理像素；Tauri 窗口 x/y/width/height 均为逻辑像素，需除以缩放
    return {
      cx: (inside.position.x + inside.size.width / 2) / scale,
      cy: (inside.position.y + inside.size.height / 2) / scale,
      monitor: {
        w: inside.size.width / scale,
        h: inside.size.height / scale,
      },
    };
  } catch {
    return FALLBACK;
  }
}

/** ready 握手：等 overlay 页面挂载完监听，超时放行 false */
function waitOverlayReady(label: string): Promise<boolean> {
  return new Promise((resolve) => {
    let un: UnlistenFn | null = null;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (un) void safeUnlisten(un);
      resolve(ok);
    };
    void listen('bubble:ring:ready', (ev) => {
      if ((ev.payload as string) !== label) return;
      finish(true);
    }).then((u) => {
      un = u;
      if (done) void safeUnlisten(u);
    });
    setTimeout(() => finish(false), READY_TIMEOUT_MS);
  });
}

/** 灵动岛失败文案：「类型标识 · 简明原因」 */
function aiErrIslandText(raw: string): string {
  const { t } = useI18n();
  const c = classifyAiError(raw);
  return c.detail ? t(`island.ai_err_${c.kind}`, { error: c.detail }) : t(`island.ai_err_${c.kind}`);
}

/** AI 跳过原因 → 灵动岛提示文案（开环预判与强制刷新共用） */
function skipIslandText(o: Extract<AnalysisOutcome, { type: 'skipped' }>): string {
  const { t } = useI18n();
  return o.reason === 'not_configured'
    ? t('island.ai_not_configured')
    : o.reason === 'too_long'
      ? t('island.ai_skipped_long', { n: o.maxChars ?? 1000 })
      // 过短必须带上实际字数：用户能立刻判断「被分析的是不是我以为的那段内容」
      : o.reason === 'too_short'
        ? t('island.ai_skipped_too_short', { n: o.chars ?? 0 })
        : t(`island.ai_skipped_${o.reason}`);
}

/**
 * 阶段一（本地拆分）：按预判分流立刻弹首屏岛；解析**本次唯一内容源**（按下瞬间的
 * 系统剪贴板），缓存命中的 AI 产出同步并入（阶段一即得最终片段）。
 * 不回退任何历史条目：解析失败时只降级为本次内容的原文单段。
 */
async function parseRingSegments(
  content: string,
  plan: AnalysisPlan | null,
): Promise<{ segments: RingSegment[]; parseError?: string }> {
  const { t } = useI18n();
  // 功能状态（含两个 AI 开关全关）一律经灵动岛如实告知，不静默
  if (plan?.type === 'skipped') notifyIsland({ kind: 'info', text: skipIslandText(plan.outcome) });
  else if (plan?.type === 'cached') notifyIsland({ kind: 'success', text: t('island.ai_done') });
  else if (plan?.type === 'ai') notifyIsland({ kind: 'loading', text: t('island.parsing'), sticky: true });

  // AI 链路：环盘只展示 AI 产出（关键词 / 要点 / 总结），原文已由环心 hub 完整展示，
  // 不再在环上重复占独立槽位；本地拆分仅用于非 AI 链路兜底
  if (plan?.type === 'ai') return { segments: [] };
  if (plan?.type === 'cached') return { segments: mergeAiSegments([], plan.outcome) };

  let raw: Array<{ text: string; extractorId?: string }> = [];
  let parseError: string | undefined;
  try {
    // id 固定为 0：本次内容不绑定列表中任何条目（缓存键仍含内容与配置版本，语义不变）
    const entry = await parseClipItem(0, content, Date.now(), (e) => {
      parseError ??= String(e); // 降级软错误（首个优先）：灵动岛提示失败原因用
    });
    raw = entry.segments.map((s) => ({ text: s.text, extractorId: s.extractorId }));
  } catch (e) {
    parseError = String(e);
  }
  // 解析失败只降级为本次内容的原文单段，绝不借用历史条目（单一内容源原则）
  if (raw.length === 0) raw = [{ text: content }];
  const segments = normalizeSegments(raw);

  // 解析失败：环降级展示本次内容原文单段，灵动岛给出错误原因
  if (parseError) {
    notifyIsland({ kind: 'error', text: t('island.parse_failed', { error: aiErrIslandText(parseError) }) });
    return { segments, parseError };
  }
  return { segments };
}

/**
 * 打开环形。时序：注册握手监听 → 建 overlay 窗 → 挂指令通道 → 阶段一解析 →
 * 推数据 → 显示取焦 → 阶段二 AI。全程纪元校验，环被关闭即中止。
 */
async function openRing(contentOverride?: string): Promise<void> {
  // 重新开环即放弃上一次的待粘贴武装（用户回到环盘浏览，回车恢复系统原语义）
  void disarmPendingPaste();
  // 内容源优先级（设计文档 §24）：
  //   1. contentOverride：右键「AI 分析本条」，用户点名条目；
  //   2. 主窗口可见且选中了文本/富文本行：分析「当前选中项」（不是列表第一项，也不是剪贴板旧内容）；
  //   3. 其余情况：当前系统剪贴板，绝不回退历史。
  // 窗口不可见时不用选中项——此时选择可能已过期，会重现「结果与对象不符」的旧问题。
  let content: string;
  if (contentOverride !== undefined) {
    content = contentOverride;
  } else {
    let picked: string | null = null;
    try {
      if (await getCurrentWindow().isVisible()) picked = pickSelectedRingContent(getSelectedItem());
    } catch {
      picked = null; // 无权限/窗口已销毁：按剪贴板处理
    }
    if (picked !== null) {
      content = picked;
    } else {
      const source = await resolveClipboardSource();
      if (source.kind !== 'text') {
        const { t } = useI18n();
        const text = source.kind === 'empty'
          ? t('island.ctrl_b_empty')
          : source.kind === 'error'
            // 带上具体原因（如「剪贴板被其他程序占用」），不笼统报「失败」
            ? t('island.ctrl_b_read_failed', { error: describeClipboardReadError(source.error) })
            : t(`island.ctrl_b_unsupported_${source.reason}`);
        notifyIsland({ kind: source.kind === 'error' ? 'error' : 'info', text });
        return;
      }
      content = source.content;
    }
  }
  const ts = Date.now();
  ringContent = content;
  // 环活跃期间豁免主窗口失焦自动隐藏（app.vue），并收掉已显示的主窗口 tooltip
  (window as any).__ringActive = true;
  void emit('tooltip:hide').catch(() => {});
  const label = `clipboard-bubble-ring-${ts}`;
  ringLabel = label;
  (window as any).__childOpeningUntil = Date.now() + 600;

  // 预判先行（毫秒级，无 AI 成本）：按下瞬间定分流去向；预判异常按无 AI 链路降级
  const planP: Promise<AnalysisPlan | null> = planAnalysis(content).catch((e) => {
    console.error('[ring] AI 预判失败，按无 AI 链路处理:', e);
    return null;
  });

  const readyP = waitOverlayReady(label); // 先注册握手监听再建窗，杜绝握手丢失
  const { cx, cy, monitor } = await ringCenter();
  // 小屏收缩：overlay 不越出光标所在显示器（页面按实际视口自适应收缩环半径）
  const w = Math.min(OVERLAY_W, Math.max(480, monitor.w - 16));
  const h = Math.min(OVERLAY_H, Math.max(360, monitor.h - 16));
  const overlay = new WebviewWindow(label, {
    url: '/bubble?mode=ring',
    title: 'Smart Clipboard',
    width: w,
    height: h,
    x: Math.round(cx - w / 2),
    y: Math.round(cy - h / 2),
    resizable: false,
    decorations: false,
    transparent: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    // 创建期不取焦点：隐窗持焦会吞掉用户键盘输入；显示后由 setFocus 显式获取
    focus: false,
    focusable: true,
    shadow: false,
    visible: false,
  });
  ring = { ts, overlay, unlisteners: [] };
  overlay.once('tauri://created', () => {
    (window as any).__childOpeningUntil = Date.now() + 400;
  });
  overlay.once('tauri://error', () => {
    if (epochAlive(ts)) void closeRing();
  });

  // 指令通道（页面 → 命令）：粘贴 / 关闭 / 钉住习惯
  const on = async (name: string, handler: (payload: any) => void): Promise<void> => {
    const un = await listen(name, (ev) => handler(ev.payload));
    if (!epochAlive(ts)) { void safeUnlisten(un); return; } // await 期间环已被关闭：防泄漏
    ring!.unlisteners.push(un);
  };
  await on('ring:paste-req', (p) => void pasteRing(p));
  await on('ring:copy-req', (p) => void copyRing(p));
  await on('ring:refresh-req', () => void refreshRing());
  await on('ring:close', () => void closeRing());
  await on('ring:habit', (p) => recordHabit(p));
  if (!epochAlive(ts)) return;

  // ---- 阶段一：本地拆分 → 推数据 → 显示 ----
  const plan = await planP;
  if (!epochAlive(ts)) return;
  // 编码/密钥内容：跳过 AI 分析，也不把无意义的编码字符串拆上环（灵动岛已提示原因）。
  // 环盘展示这类内容既无分析价值，又会把 base64/密钥原样暴露在浮动面板里
  if (plan?.type === 'skipped' && plan.outcome.reason === 'encoded') {
    notifyIsland({ kind: 'info', text: useI18n().t('island.ai_skipped_encoded') });
    return;
  }
  const base = await parseRingSegments(content, plan);
  if (!epochAlive(ts)) return;
  // 非 AI 链路：无片段或仅原文单段 → 环盘无分析价值不开环（灵动岛已提示原因）。
  // AI 链路允许空环开环：环心 hub 展示原文 + 解析中，AI 产出到位后补位上环
  if (plan?.type !== 'ai' && base.segments.length <= 1) {
    await closeRing();
    return;
  }

  const ready = await readyP;
  if (!epochAlive(ts)) return;
  if (!ready) { await closeRing(); return; }
  await emitTo(label, 'ring:data', {
    segments: base.segments,
    source: content,
    contentHash: hashText(content),
    aiPending: plan?.type === 'ai',
  }).catch(() => {});
  await overlay.show().catch(() => {});
  if (!epochAlive(ts)) return;
  await overlay.setFocus().catch(() => {});

  // ---- 阶段二：AI 分析完成 → 新增片段推给页面补位上环 ----
  // 解析失败时跳过：AI 大概率同源失败，且失败弹岛会与 parseError 弹岛重叠
  if (base.parseError || plan?.type !== 'ai') return;
  // 归属校验键：页面侧据此拒绝「不属于本次内容」的 AI 投递
  const contentHash = hashText(content);
  const outcome = await plan.start();
  if (!epochAlive(ts)) return;
  if (outcome.type === 'failed') {
    // 先熄灭环心"解析中"状态条（环保留时不能残留假进行态），再弹失败岛
    void emitTo(label, 'ring:ai-result', { segments: [], status: 'failed', contentHash }).catch(() => {});
    notifyIsland({ kind: 'error', text: aiFailedIsland(String(outcome.error)) });
    if (base.segments.length <= 1) await closeRing(); // 仅原文单段：无增量价值
    return;
  }
  if (outcome.type !== 'done') return;
  notifyIsland({ kind: 'success', text: useI18n().t('island.ai_done') });
  const added = mergeAiSegments(base.segments, outcome);
  if (added.length > 0) {
    void emitTo(label, 'ring:ai-result', { segments: added, status: 'done', contentHash }).catch(() => {});
  } else if (base.segments.length <= 1) {
    await closeRing(); // AI 产出与原文全重复且基础仅单段：无增量价值
  }
}

/** AI 阶段失败文案（与解析失败同规范） */
function aiFailedIsland(raw: string): string {
  const { t } = useI18n();
  return t('island.parse_failed', { error: aiErrIslandText(raw) });
}

interface RingIntent {
  text?: string;
  extractorId?: string;
  contentHash?: string;
  action?: string;
  segmentText?: string;
}

/** 粘贴：关环让焦点回目标应用 → 写剪贴板 → 模拟粘贴，并落一条习惯记录（为该提取器投票） */
async function pasteRing(req: RingIntent): Promise<void> {
  const text = String(req?.text ?? '');
  if (!text) return;
  const extractorId = String(req?.extractorId ?? '');
  const contentHash = String(req?.contentHash ?? '');
  await closeRing();
  // 粘贴也会写剪贴板：抑制随之触发的"已复制"误报（入库计数仍由剪贴板监听 bump 承担）
  suppressIslandCopy();
  try {
    await writeText(text);
  } catch {
    return;
  }
  void notifyIslandPaste(text, 'text');
  setTimeout(() => { invoke('paste').catch(() => {}); }, 200);
  if (contentHash) {
    void dbService.insertClipHabit({
      contentHash,
      extractorId,
      action: 'paste',
      segmentText: text.slice(0, 200),
    }).catch(() => {});
  }
  void recordPaste(text, extractorId).catch(() => {});
  if (extractorId === 'ai-analysis') void recordAiAdoption().catch(() => {});
}

/** 解除待粘贴武装：注销全局回车拦截（幂等） */
async function disarmPendingPaste(): Promise<void> {
  if (!pasteArmed) return;
  pasteArmed = false;
  if (pasteArmTimer) { clearTimeout(pasteArmTimer); pasteArmTimer = null; }
  try { await unregisterGlobalShortcut('Enter'); } catch { /* 未注册/已注销 */ }
}

/** 武装待粘贴：注册一次性全局回车拦截——用户在目标输入框按回车即模拟 Ctrl+V，
 *  把剪贴板中的总结内容插入光标处（原生粘贴语义 = 不覆盖已有输入）。
 *  15s 未按自动解除，避免长期劫持回车；重新开环/关环同样解除 */
async function armPendingPaste(): Promise<void> {
  await disarmPendingPaste();
  pasteArmed = true;
  try {
    await registerGlobalShortcut('Enter', (ev) => {
      if (ev.state !== 'Pressed') return;
      void disarmPendingPaste().then(() => {
        // 焦点已随环关闭回到目标应用，稍候片刻再模拟粘贴，让焦点切换稳定
        setTimeout(() => { invoke('paste').catch(() => {}); }, 120);
      });
    });
  } catch {
    pasteArmed = false; // 注册失败（被占用等）：回车保持系统原语义，复制本身已生效
    return;
  }
  pasteArmTimer = setTimeout(() => void disarmPendingPaste(), PASTE_ARM_TIMEOUT_MS);
}

/** 加入剪贴板（Enter）：立即关闭环盘 + 写剪贴板 + 显式落库，并武装一次"回车粘贴"接力。
 *  写剪贴板失败自动重试一次（环关闭瞬间剪贴板可能被短暂占用）；显式落库不依赖
 *  插件 watcher 的自写触发（自写可能被过滤导致"复制了却不出现在剪贴板列表"），
 *  与 watcher 双触发的重复计数由抑制窗口压为 +0。 */
async function copyRing(req: RingIntent): Promise<void> {
  const text = String(req?.text ?? '');
  if (!text) return;
  const extractorId = String(req?.extractorId ?? '');
  const contentHash = String(req?.contentHash ?? '');
  const { t } = useI18n();
  // 需求：触发总结操作后，当前总结展示窗口立即自动关闭
  await closeRing();
  let written = false;
  for (let attempt = 0; attempt < 2 && !written; attempt++) {
    try {
      await writeText(text);
      written = true;
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 120)); // 短暂退避后重试
    }
  }
  if (!written) {
    notifyIsland({ kind: 'error', text: t('bubble.copy_failed') });
    return;
  }
  // 复制即入库 + 列表实时刷新：显式落库不赌 watcher 是否触发自写事件；
  // 抑制窗口内的二次 saveClipboard（watcher 也触发时）计数压为 +0 不双计
  suppressUseCountBump(1200);
  void saveClipboardTextExplicit(text).catch((e) => console.error('[ring] 显式落库失败:', e));
  // 需求：剪贴板悬浮提示（灵动岛）随内容更新自动弹出并按停留时长自动消失
  // （saveClipboard 内 island:copy 派发 → 弹"已复制"，与显式落库同串去重不重复弹）
  void armPendingPaste();
  if (contentHash) {
    void dbService.insertClipHabit({
      contentHash,
      extractorId,
      action: 'copy',
      segmentText: text.slice(0, 200),
    }).catch(() => {});
  }
}

/** 长按 Ctrl+B 强制刷新：无视本地缓存重新调用 AI（总结/关键词提取），完成后更新缓存项。
 *  环盘先重置为"解析中"（AI 片段清空、环心 pending），完成后新片段补位上环 */
async function refreshRing(): Promise<void> {
  if (!ring || !ringContent) return;
  const label = ringLabel;
  const ts = ring.ts;
  const content = ringContent;
  const contentHash = hashText(content);
  const { t } = useI18n();
  notifyIsland({ kind: 'loading', text: t('island.parsing'), sticky: true });
  // bypassCache：无视最近 10 条缓存强制重跑；完成后 setAiCache 原地刷新对应缓存项
  const plan = await planAnalysis(content, { bypassCache: true }).catch((e) => {
    console.error('[ring] 强制刷新预判失败:', e);
    return null;
  });
  if (!epochAlive(ts)) return;
  if (!plan || plan.type !== 'ai') {
    // 开关被关/未配置/内容过长过短等：如实提示，保留环上现有内容
    const info = plan?.type === 'skipped'
      ? skipIslandText(plan.outcome)
      : t('island.ai_not_configured');
    notifyIsland({ kind: 'info', text: info });
    return;
  }
  // 环盘重置为解析中：AI 片段清空（AI 链路下环上原本只有 AI 片段）
  void emitTo(label, 'ring:data', { segments: [], source: content, contentHash, aiPending: true }).catch(() => {});
  const outcome = await plan.start();
  if (!epochAlive(ts)) return;
  if (outcome.type === 'failed') {
    void emitTo(label, 'ring:ai-result', { segments: [], status: 'failed', contentHash }).catch(() => {});
    notifyIsland({ kind: 'error', text: aiFailedIsland(String(outcome.error)) });
    return;
  }
  if (outcome.type !== 'done') return;
  notifyIsland({ kind: 'success', text: t('island.ai_done') });
  void emitTo(label, 'ring:ai-result', { segments: mergeAiSegments([], outcome), status: 'done', contentHash }).catch(() => {});
}

/** 钉住习惯记录（钉住也是一次强偏好信号；AI 产出被采纳记分子） */
function recordHabit(req: RingIntent): void {
  const seg = String(req?.segmentText ?? '');
  if (!req?.contentHash || !seg) return;
  const extractorId = String(req?.extractorId ?? '');
  const action = req.action === 'pin' ? 'pin' : 'paste';
  void dbService.insertClipHabit({
    contentHash: String(req.contentHash),
    extractorId,
    action,
    segmentText: seg.slice(0, 200),
  }).catch(() => {});
  void recordPaste(seg, extractorId).catch(() => {});
  if (extractorId === 'ai-analysis') void recordAiAdoption().catch(() => {});
}
