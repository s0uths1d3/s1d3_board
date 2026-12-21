/**
 * 轻量性能埋点（性能诊断专用，最小可观测性方案）：
 * 仅 import.meta.dev 下激活，生产构建全部 no-op（零成本）。
 *
 * 路径覆盖（阶段 2 三条关键路径）：
 * - A 粘贴入板：paste:text:total / paste:image:total / sql:save / paste:e2e
 * - B 滚动浏览：sql:list / image:resolve / ui:fetchData / ui:loadMore / ui:render / longtask
 * - C 写读交叉：sampleFps 在写入风暴期间采样，数据带时间戳可与写窗口对齐
 *
 * 数据出口：
 * - window.__perfReport() → console 表格 + JSON（p50/p95/count 按 span 名聚合）
 * - window.__perfFps(ms)  → 采样一段时间的帧率（滚动人工测试用）
 */

type Meta = Record<string, unknown>;

export interface PerfSpanRecord {
    name: string;
    /** performance.now() 起点（毫秒，页面时间线） */
    t0: number;
    dur: number;
    meta?: Meta;
}

/** dev 构建才启用（vitest 环境 import.meta.dev 为 undefined → 自动关闭） */
export const PERF_ENABLED: boolean = (import.meta as { dev?: boolean }).dev === true;

const RING_MAX = 4000;
const spans: PerfSpanRecord[] = [];
const events: PerfSpanRecord[] = [];
const longTasks: Array<{ t: number; dur: number }> = [];

function push(buf: PerfSpanRecord[], rec: PerfSpanRecord): void {
    buf.push(rec);
    if (buf.length > RING_MAX) buf.shift();
}

/** 分段计时：const end = perfSpan('sql:save', { type }); … end({ rows }) */
export function perfSpan(name: string, meta?: Meta): (endMeta?: Meta) => void {
    if (!PERF_ENABLED) return () => {};
    const t0 = performance.now();
    let ended = false;
    return (endMeta?: Meta) => {
        if (ended) return;
        ended = true;
        push(spans, { name, t0, dur: performance.now() - t0, meta: { ...meta, ...endMeta } });
    };
}

/** 瞬时事件点（不带时长） */
export function perfEvent(name: string, meta?: Meta): void {
    if (!PERF_ENABLED) return;
    push(events, { name, t0: performance.now(), dur: 0, meta });
}

/** 首帧真实绘制后回调（双 rAF 近似 post-paint）：ui:render / paste:e2e 收尾用 */
export function afterPaintEnd(cb: () => void): void {
    if (!PERF_ENABLED) return;
    requestAnimationFrame(() => requestAnimationFrame(cb));
}

// ===== 粘贴端到端（paste:e2e）：监听端标记起点，列表渲染端收尾 =====
// e2e 含列表 150ms 去抖（fetchData 防抖），与用户「复制 → 卡片可见」体感一致。
// 窗口隐藏（托盘/最小化）时 rAF 冻结，「卡片可见」无从发生——此时终止会把
// 窗口重新唤起时长计入 e2e（实测秒级），污染 P95 分布，样本改记 skipped 事件
let pasteStartTs = 0;
let pastePending = false;

function windowHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function markPasteStart(): void {
    if (!PERF_ENABLED) return;
    if (windowHidden()) {
        perfEvent('paste:e2e:skipped', { reason: 'window_hidden_at_copy' });
        return;
    }
    pastePending = true;
    pasteStartTs = performance.now();
}

export function endPasteE2EIfPending(): void {
    if (!PERF_ENABLED || !pastePending) return;
    if (windowHidden()) {
        pastePending = false;
        perfEvent('paste:e2e:skipped', { reason: 'window_hidden_at_render' });
        return;
    }
    pastePending = false;
    push(spans, { name: 'paste:e2e', t0: pasteStartTs, dur: performance.now() - pasteStartTs });
}

// ===== longtask 观察器（dev 自动挂载）：>50ms 主线程阻塞统计 =====
if (PERF_ENABLED && typeof PerformanceObserver !== 'undefined') {
    try {
        new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
                longTasks.push({ t: e.startTime, dur: e.duration });
            }
            if (longTasks.length > RING_MAX) longTasks.splice(0, longTasks.length - RING_MAX);
        }).observe({ entryTypes: ['longtask'] });
    } catch { /* 环境不支持 longtask：跳过 */ }
}

// ===== FPS 采样（滚动 / 写读交叉场景） =====
export interface FpsSample { fps: number; totalFrames: number; longFrames: number; }

export function sampleFps(durationMs: number): Promise<FpsSample> {
    return new Promise((resolve) => {
        let totalFrames = 0;
        let longFrames = 0;
        let last = performance.now();
        const start = last;
        const tick = (now: number) => {
            const gap = now - last;
            last = now;
            totalFrames += 1;
            if (gap > 50) longFrames += 1;
            if (now - start >= durationMs) {
                resolve({
                    fps: Math.round((totalFrames / (now - start)) * 1000),
                    totalFrames,
                    longFrames,
                });
                return;
            }
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
}

// ===== 汇总导出 =====
interface SpanSummary { count: number; p50: number; p95: number; max: number; }

function summarize(list: PerfSpanRecord[]): Record<string, SpanSummary> {
    const byName = new Map<string, number[]>();
    for (const s of list) {
        const arr = byName.get(s.name);
        if (arr) arr.push(s.dur);
        else byName.set(s.name, [s.dur]);
    }
    const out: Record<string, SpanSummary> = {};
    for (const [name, durs] of byName) {
        durs.sort((a, b) => a - b);
        const pick = (q: number) => durs[Math.min(durs.length - 1, Math.floor(q * durs.length))]!;
        out[name] = {
            count: durs.length,
            p50: +pick(0.5).toFixed(1),
            p95: +pick(0.95).toFixed(1),
            max: +durs[durs.length - 1]!.toFixed(1),
        };
    }
    return out;
}

function installDevtools(): void {
    if (!PERF_ENABLED || typeof window === 'undefined') return;
    (window as unknown as Record<string, unknown>).__perfReport = () => {
        const report = {
            spans: summarize(spans),
            events: events.slice(-50),
            longTasks: { count: longTasks.length, recent: longTasks.slice(-20) },
        };
        console.table(
            Object.entries(report.spans).map(([name, s]) => ({ span: name, ...s })),
        );
        console.log('[perf] 完整报告（JSON）:', JSON.stringify(report));
        return report;
    };
    (window as unknown as Record<string, unknown>).__perfFps = (ms = 3000) => sampleFps(ms);
}
installDevtools();
