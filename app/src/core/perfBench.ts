/**
 * 性能压测脚本（阶段 4，dev-only）：主窗口 devtools 控制台执行
 *
 *   await window.__perfBench(1)    // 1x  = 造数 1,000 行
 *   await window.__perfBench(10)   // 10x = 造数 10,000 行
 *   await window.__perfBench(100)  // 100x = 造数 100,000 行
 *
 * 流程：清理残留 → 批量造数（recursive CTE 单语句，runId 标记）→ 读路径
 * （首页分页 / 深分页）→ 图片解析（真实落盘 30 张 800x600 PNG）→ 写路径
 * （30 条真实 saveClipboard 管道，含统计/裁剪副作用）→ 写读交叉 FPS →
 * 清理 → 汇总输出 + window.__perfReport()。
 *
 * 安全性：bench 行 updated_at 固定为 5 年前（早于任何真实数据），触发
 * max_save_count 裁剪时先淘汰 bench 行，用户真实数据不受影响；
 * 若配置了保留天数，残留 bench 行会在下次启动时被过期清理兜底删除。
 * 注意：写路径测试会真实派发 island:copy（岛会连续弹出，属预期现象）。
 */

import { ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { appConnection } from './db/appConnection';
import { PERF_ENABLED, perfSpan, sampleFps, type FpsSample } from './perf';
import { resolveImageRows, invalidateImageCache, IMAGE_FILE_PREFIX } from './db/imageRef';
import { saveClipboardTextExplicit } from '../clipboard/clipboardListener';
import clipboardService from '~/src/db/dbService';
import type { ClipboardData } from '~/src/entities';

/** 规模倍率：1x 对应约几千条的真实使用量级下限 */
const SCALE_ROWS: Record<number, number> = { 1: 1000, 10: 10000, 100: 100000 };
/** 写路径采样条数 */
const WRITE_SAMPLES = 30;
/** 图片解析采样张数 */
const IMAGE_SAMPLES = 30;

interface Pct { count: number; p50: number; p95: number; max: number; }

function pct(times: number[]): Pct {
    const s = [...times].sort((a, b) => a - b);
    const pick = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
    return {
        count: s.length,
        p50: +pick(0.5).toFixed(1),
        p95: +pick(0.95).toFixed(1),
        max: +s[s.length - 1]!.toFixed(1),
    };
}

/** 生成一张 800x600 唯一内容 PNG 并落盘（内容寻址：不同内容 → 不同文件） */
async function makeBenchImage(i: number): Promise<string | null> {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = `hsl(${(i * 37) % 360} 70% 55%)`;
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#fff';
    ctx.font = '48px sans-serif';
    ctx.fillText(`perf-bench #${i} ${Math.random()}`, 60, 120);
    const dataUrl = canvas.toDataURL('image/png');
    try {
        return await invoke<string | null>('save_clipboard_image', { dataUrl });
    } catch {
        return null;
    }
}

export interface BenchReport {
    scale: number;
    rows: number;
    readPageFirst: Pct;
    readPageDeep: Record<string, Pct>;
    imageResolve: Pct;
    writePipeline: Pct;
    crossFps: FpsSample;
    durationMs: number;
}

async function runBench(scale: 1 | 10 | 100): Promise<BenchReport> {
    const started = performance.now();
    const db = await appConnection.ready();
    const runId = Date.now();
    const n = SCALE_ROWS[scale] ?? SCALE_ROWS[1]!;

    // ===== 0. 清理上次可能残留的 bench 数据（崩溃中断兜底） =====
    await db.execute("DELETE FROM clipboard WHERE source_app = 'perf-bench'");
    await db.execute("DELETE FROM clipboard WHERE content LIKE 'bench-write:%'");

    // ===== 1. 批量造数（recursive CTE 单语句；updated_at 固定 5 年前，裁剪先淘汰 bench 行） =====
    console.log(`[bench] scale=${scale}x → 造数 ${n} 行 (runId=${runId}) ...`);
    const tGen = performance.now();
    await db.execute(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < $1) " +
        "INSERT INTO clipboard (content, category, type, created_at, updated_at, source_app) " +
        "SELECT 'bench:' || $2 || ':' || i, 'T', 'text', $3 - i, $3 - i, 'perf-bench' FROM seq",
        [n, runId, Date.now() - 5 * 365 * 24 * 3600 * 1000],
    );
    console.log(`[bench] 造数完成 ${(performance.now() - tGen).toFixed(0)}ms`);

    const report: BenchReport = {
        scale,
        rows: n,
        readPageFirst: { count: 0, p50: 0, p95: 0, max: 0 },
        readPageDeep: {},
        imageResolve: { count: 0, p50: 0, p95: 0, max: 0 },
        writePipeline: { count: 0, p50: 0, p95: 0, max: 0 },
        crossFps: { fps: 0, totalFrames: 0, longFrames: 0 },
        durationMs: 0,
    };

    const filter = ref({
        favorite: 0, searchContent: '', types: [] as string[],
        advanced: true, caseSensitive: false, sourceApp: '',
    });

    // ===== 2. 读路径：首页分页 ×10（路径 B 基准） =====
    {
        const times: number[] = [];
        for (let i = 0; i < 10; i++) {
            const t = performance.now();
            await clipboardService.fetchClipboardData(filter, { offset: 0, limit: 50 });
            times.push(performance.now() - t);
        }
        report.readPageFirst = pct(times);
        console.log('[bench] read:page(offset=0) →', report.readPageFirst);
    }

    // ===== 3. 读路径：深分页（offset 中点 / 尾部，暴露 ORDER BY + OFFSET 随规模退化） =====
    {
        const offsets = [Math.floor(n / 2), Math.max(0, n - 50)];
        for (const off of offsets) {
            const times: number[] = [];
            for (let i = 0; i < 5; i++) {
                const t = performance.now();
                await clipboardService.fetchClipboardData(filter, { offset: off, limit: 50 });
                times.push(performance.now() - t);
            }
            report.readPageDeep[`offset=${off}`] = pct(times);
            console.log(`[bench] read:page(${off}) →`, report.readPageDeep[`offset=${off}`]);
        }
    }

    // ===== 4. 图片解析：真实落盘 IMAGE_SAMPLES 张 → 批量解析（路径 B image:resolve） =====
    const imgRefs: string[] = [];
    try {
        console.log(`[bench] 生成 ${IMAGE_SAMPLES} 张测试图片 ...`);
        for (let i = 0; i < IMAGE_SAMPLES; i++) {
            const r = await makeBenchImage(i);
            if (r) imgRefs.push(r);
        }
        if (imgRefs.length > 0) {
            // 逐条插入图片行（30 条一次性 IPC 成本可忽略）
            for (const r of imgRefs) {
                await db.execute(
                    "INSERT INTO clipboard (content, category, type, created_at, updated_at, source_app) " +
                    "VALUES ($1, 'T', 'image', $2, $2, 'perf-bench')",
                    [r, Date.now() - 5 * 365 * 24 * 3600 * 1000],
                );
            }
            // 拉取 bench 图片行（缓存未命中前提：invalidate 后强制走读盘）
            invalidateImageCache(imgRefs);
            const rows = await db.select<ClipboardData[]>(
                `SELECT * FROM clipboard WHERE source_app = 'perf-bench' AND content IN (${imgRefs.map((_, i) => `$${i + 1}`).join(',')})`,
                imgRefs,
            );
            const times: number[] = [];
            for (let i = 0; i < 3; i++) {
                invalidateImageCache(imgRefs);
                const t = performance.now();
                await resolveImageRows(rows.map((r) => ({ ...r })));
                times.push(performance.now() - t);
            }
            report.imageResolve = pct(times);
            console.log('[bench] image:resolve →', report.imageResolve);
        }
    } finally {
        // 图片行留到统一清理（cleanup 段按 source_app 删行），文件句柄无需立即释放
    }

    // ===== 5. 写路径：真实 saveClipboard 管道（路径 A，含统计/裁剪副作用；岛会弹出属预期） =====
    {
        clipboardService.suppressUseCountBump(10 * 60 * 1000);
        const times: number[] = [];
        for (let i = 0; i < WRITE_SAMPLES; i++) {
            const t = performance.now();
            await saveClipboardTextExplicit(`bench-write:${runId}:${i}:${Math.random().toString(36).slice(2)}`);
            times.push(performance.now() - t);
        }
        report.writePipeline = pct(times);
        console.log('[bench] write:pipeline →', report.writePipeline);
    }

    // ===== 6. 写读交叉（路径 C）：查询风暴持续期间的帧率 =====
    {
        const end = perfSpan('bench:cross');
        let stop = false;
        const storm = (async () => {
            while (!stop) {
                await clipboardService.fetchClipboardData(filter, { offset: 0, limit: 50 }).catch(() => {});
            }
        })();
        report.crossFps = await sampleFps(3000);
        stop = true;
        await storm.catch(() => {});
        end();
        console.log('[bench] cross:fps →', report.crossFps);
    }

    // ===== 7. 清理 bench 数据 + 图片文件 =====
    await db.execute("DELETE FROM clipboard WHERE source_app = 'perf-bench'");
    await db.execute("DELETE FROM clipboard WHERE content LIKE 'bench-write:%'");
    for (const r of imgRefs) {
        if (!r.startsWith(IMAGE_FILE_PREFIX)) continue;
        await invoke('delete_clipboard_image_file', { file: r.slice(IMAGE_FILE_PREFIX.length) }).catch(() => {});
    }
    invalidateImageCache(imgRefs);
    report.durationMs = +(performance.now() - started).toFixed(0);

    console.log(`[bench] 完成（清理已执行），总耗时 ${report.durationMs}ms`);
    console.table([
        { 场景: 'read:page(offset=0)', ...report.readPageFirst },
        ...Object.entries(report.readPageDeep).map(([k, v]) => ({ 场景: `read:page(${k})`, ...v })),
        { 场景: 'image:resolve(未缓存)', ...report.imageResolve },
        { 场景: 'write:pipeline(含裁剪副作用)', ...report.writePipeline },
        { 场景: `cross:fps(查询风暴 3s)`, fps: report.crossFps.fps, longFrames: report.crossFps.longFrames },
    ]);
    const reportFn = (window as unknown as Record<string, unknown>).__perfReport as (() => unknown) | undefined;
    reportFn?.();
    return report;
}

/** 安装（clipboard.module start 调用，仅主窗口 + dev 生效） */
export function installPerfBench(): void {
    if (!PERF_ENABLED || typeof window === 'undefined') return;
    const w = window as unknown as Record<string, unknown>;
    if (w.__perfBench) return;
    w.__perfBench = (scale: 1 | 10 | 100 = 1) => runBench(scale);
    // SQL 取证钩子：EXPLAIN QUERY PLAN 等诊断查询用（只读场景自行把握，不做白名单）
    w.__perfSql = async (sql: string, params: unknown[] = []) => {
        const db = await appConnection.ready();
        return db.select(sql, params as never[]);
    };
    console.log('[perf] 压测已就绪：await window.__perfBench(1 | 10 | 100)');
}
