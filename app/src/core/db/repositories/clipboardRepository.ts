import { invoke } from "@tauri-apps/api/core";
import type { DatabaseConnection } from '../connection';
import type { ClipboardData } from '../../../entities';
import { bus } from '../../events';
import { perfSpan } from '../../perf';
import { resolveImageRows, deleteImageFileByRef, invalidateImageCache } from '../imageRef';
import { withPage, parseSearchTokens, searchPattern, createSearchMatcher, type PageQuery } from '../sql';
import type { RecordStats } from './noteRepository';

/** 剪贴板默认保留上限：设置项 max_save_count 未设置/无效时生效（防 DB 无限膨胀） */
export const DEFAULT_MAX_SAVE_COUNT = 1000;

/**
 * 图片缓存磁盘占用默认上限（MB）：设置项 image_cache_max_mb 未设置/无效时生效。
 * 用户可设置；默认 256MB（对比：内存解析缓存 64MB 预算，磁盘侧余量更大）。
 */
export const DEFAULT_IMAGE_CACHE_MB = 256;

/** 磁盘图片清单条目（Rust list_clipboard_image_files 返回） */
export interface ImageFileInfo {
    name: string;
    size: number;
}

/** 图片缓存清理结果：手动「立即清理」的差异化反馈依据（启动/入库联动场景忽略返回值） */
export interface ImageCleanupResult {
    /** 本次释放的磁盘字节数（孤儿文件 + 被淘汰条目的原图） */
    freedBytes: number;
    /** 删除的孤儿文件个数（无任何 DB 引用） */
    orphanCount: number;
    /** 超限淘汰的剪贴板条目数（行 + 原图一并删除） */
    victimCount: number;
    /** 清理过程出错（尽力而为语义：错误不外抛，仅标记结果） */
    failed?: boolean;
}

/** 剪贴板图片条目的清理候选字段（DB 行裁剪） */
export interface ImageCleanupRow {
    id: number;
    content: string;
    count: number;
    updated_at: number;
    is_favorite: number;
}

/** 清理计划：孤儿文件（DB 无引用）与超限淘汰（行+文件一起删） */
export interface ImageCleanupPlan {
    orphanFiles: string[];
    victimFiles: string[];
    victimRowIds: number[];
}

/**
 * 图片磁盘清理的淘汰选择（纯函数，便于单测）：
 * - 孤儿文件：磁盘上有、但既无剪贴板条目引用、也不在保护集（常用剪贴的图片副本）中 → 只删文件；
 * - 超限淘汰：总占用超出 limitBytes 时，按「使用次数少 → 最久未用」优先淘汰，
 *   收藏项（is_favorite=1）豁免——用户显式标记要留的内容不被清理挤掉；
 * - 返回待删文件名（不含 imgfile: 前缀）与待删行 id，调用方执行 DB 删除 + 文件删除 + 缓存失效。
 */
export function selectImageCleanupVictims(
    files: ImageFileInfo[],
    rows: ImageCleanupRow[],
    limitBytes: number,
    protectedRefs: string[] = [],
): ImageCleanupPlan {
    // 引用保护集：剪贴板 imgfile 引用 + 外部保护引用（常用剪贴等）
    const referenced = new Set<string>();
    const rowByRef = new Map<string, ImageCleanupRow>();
    for (const r of rows) {
        if (typeof r.content !== 'string' || !r.content.startsWith('imgfile:')) continue;
        referenced.add(r.content);
        rowByRef.set(r.content, r);
    }
    for (const p of protectedRefs) referenced.add(p);

    const sizeByRef = new Map<string, number>(
        files.map(f => [`imgfile:${f.name}`, f.size ?? 0]),
    );
    // ① 孤儿文件：磁盘有、无任何引用（残留垃圾，直接清）
    const orphanFiles = files
        .map(f => `imgfile:${f.name}`)
        .filter(ref => !referenced.has(ref))
        .map(ref => ref.slice('imgfile:'.length));

    // ② 超限淘汰：收藏豁免，按 count 升序（用得少先删）、updated_at 升序（久未用先删）、id 兜底
    const overBytes = files.reduce((s, f) => s + (f.size ?? 0), 0) - limitBytes;
    const victimFiles: string[] = [];
    const victimRowIds: number[] = [];
    if (overBytes > 0) {
        const candidates = rows
            .filter(r => r.is_favorite !== 1 && rowByRef.has(r.content))
            .sort((a, b) =>
                (a.count ?? 0) - (b.count ?? 0)
                || (a.updated_at ?? 0) - (b.updated_at ?? 0)
                || a.id - b.id,
            );
        let need = overBytes;
        for (const r of candidates) {
            if (need <= 0) break;
            const name = r.content.slice('imgfile:'.length);
            victimFiles.push(name);
            victimRowIds.push(r.id);
            need -= sizeByRef.get(r.content) ?? 0;
        }
    }
    return { orphanFiles, victimFiles, victimRowIds };
}

/**
 * 剪贴板领域仓储（clipboard 表）：写入 upsert / 查询 / 收藏 / 使用计数 / 删除 /
 * 按上限裁剪（trim）与二维码补识别（decodeQrText）。
 * 图片引用（imgfile:）解析与原图文件删除在 core/db/imageRef.ts。
 * 自 dbService 原样平移，SQL 与事件派发时序逐字保留。
 */
export interface ClipboardRepository {
    /**
     * 写入一条剪贴板记录（文本或图片；sourceApp = 复制瞬间的前台进程名，可空；
     * qrText = 图片条目的二维码识别结果，可空）。
     * - 图片条目 content 存 imgfile: 文件引用（原图落盘）；islandImageContent = 岛事件用的
     *   原图 data URL（island:copy 的消费方按原图语义处理：岛回退渲染/出站推送/历史缩略图，
     *   引用串对它们无意义）。首次派发与本次二次派发传同一 dataUrl，内容去重不重复弹岛；
     * - 使用 INSERT ... ON CONFLICT(content) 单语句 upsert：并发监听回调同时到达时
     *   不会撞 content UNIQUE 约束（此前的"先查后插"存在竞态，第二条会抛错丢事件）；
     * - 新插入时额外做统计埋点与按上限裁剪；
     * - source_app / qr_text 仅在新插入时写入：应用自身粘贴也会写剪贴板（触发本函数），
     *   冲突时若更新会把历史条目的原始来源/识别结果覆盖为本次写入。
     */
    saveClipboard(content: string, type: 'text' | 'image' | 'html' | 'files', sourceApp?: string | null, qrText?: string | null, islandImageContent?: string, htmlContent?: string | null): Promise<void>;
    /** 标记"即将由本应用粘贴流程写剪贴板"：与 suppressIslandCopy 同源时序，写入前调用 */
    suppressUseCountBump(ms?: number): void;
    /** 存量图片条目的二维码补识别（见 dbService 门面同名方法的完整注释） */
    decodeQrText(id: number, content: string): Promise<string | null>;
    fetchClipboardData(filter: any, page?: PageQuery): Promise<ClipboardData[]>;
    fetchClipboardSingleData(id: number): Promise<ClipboardData | undefined>;
    /**
     * 最近 `sinceMs` 之后落库的图片条目的二维码文本（Ctrl+B 内容源）：
     * 只读 qr_text 单列，不解析原图（避免数 MB 的图片字节跨 IPC）；
     * 无最近图片返回 null，有图片但未识别出二维码返回 { qrText: null }。
     */
    fetchRecentImageQr(sinceMs: number): Promise<{ qrText: string | null } | null>;
    updateFavorite(id: number, value: number): Promise<void>;
    increaseUseCount(id: number): Promise<void>;
    increaseUseCountByContent(content: string): Promise<void>;
    deleteClipboardData(id: number): Promise<void>;
    /** 区间内按来源应用聚合的复制条数 Top N（统计页"来源应用"榜；startMs 含、endMs 不含） */
    fetchSourceAppTop(startMs: number, endMs: number, limit: number): Promise<{ app: string; cnt: number }[]>;
    /** 已记录条目的来源应用清单（全量去重 + 出现条数，按条数降序）：设置页"忽略来源应用"默认列表 */
    fetchDistinctSourceApps(): Promise<{ app: string; cnt: number }[]>;
    /**
     * 按保留天数过期清理（clip_retention_days：''/0/无效 = 永久保留，直接返回 0）：
     * 删除创建时间早于 cutoff 的条目（收藏项豁免，与上限裁剪同语义），图片条目联动删原图文件。
     * 触发点：应用启动（clipboard 模块 start，fire-and-forget）与设置变更（立即生效）。
     * 返回本次删除的条目数（仅日志/提示用）。
     */
    purgeExpiredClips(): Promise<number>;
    /**
     * 总占用超出「图片缓存上限」（image_cache_max_mb，默认 256MB）时，孤儿文件直接清、
     * 引用行按「使用次数少 → 最久未用」淘汰。本阶段只删 DB 行（victim 行先整行备份到
     * image_cleanup_backup 表），**文件一律不删**——待删清单暂存内存；5 秒窗口内
     * undoImageCleanup 可整行恢复（文件从未离开原位），窗口结束 finalizeImageCleanup
     * 才真正删除文件并丢弃备份。触发点：新图片入库后（fire-and-forget，等效即时 finalize）
     * 与设置页手动清理（前端驱动撤回窗口）。
     * 返回清理结果（预计释放字节/孤儿数/淘汰条目数，failed 标记过程出错）。
     */
    cleanupImageStorage(): Promise<ImageCleanupResult>;
    /** 撤回图片缓存清理：从备份表恢复被淘汰的条目行、丢弃待删文件清单（文件未删，无需恢复）。返回是否执行了撤回 */
    undoImageCleanup(): Promise<boolean>;
    /** 撤回窗口结束：删除待删清单中的文件（窗口内重新被引用的自动豁免）并丢弃备份表（幂等，可在无清理时安全调用） */
    finalizeImageCleanup(): Promise<void>;
}

export function createClipboardRepository({ conn, getKeyValue, recordStats }: {
    conn: DatabaseConnection;
    /** 读取设置 KV（裁剪上限 max_save_count / 全量查询动态上限）——注入设置仓储，避免反向依赖 */
    getKeyValue: (key: string) => Promise<string>;
    /** 统计埋点（fire-and-forget）——注入统计服务，仓储不直接依赖统计实现 */
    recordStats: RecordStats;
}): ClipboardRepository {
    /** 本应用粘贴写入抑制窗口：窗口内 saveClipboard 的 ON CONFLICT 不递增 count
     *  （粘贴流程已由命令层显式 increaseUseCount，剪贴板监听再 bump 会双计） */
    let useCountSuppressUntil = 0;

    /** 上次可撤回清理的待删文件清单（imgfile 文件名）：窗口期内文件保留在磁盘，finalizeImageCleanup 才删除；null = 无进行中的可撤回清理 */
    let pendingImageCleanupFiles: string[] | null = null;

    /**
     * 按设置项「剪贴板最大存储数量」（max_save_count）裁剪剪贴板：
     * 超出上限时删除最旧记录。未设置或值无效时按默认上限（1000）裁剪，
     * 防止数据库无限膨胀。
     * 收藏项（is_favorite=1）豁免裁剪；常用剪贴（pinned_clip）为独立内容副本表，天然不受影响。
     * 图片条目删除时联动删除原图文件（imgfile: 引用）。
     */
    async function trimClipboard(): Promise<void> {
        try {
            const maxRaw = await getKeyValue('max_save_count');
            const parsed = parseInt(maxRaw ?? '', 10);
            // 未设置/空串/0/负数/非数字 → 默认上限（0 无「存 0 条」的实际意义，视为未配置）
            const max = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_SAVE_COUNT;

            const db = await conn.ready();
            const rows: any[] = await db.select("SELECT COUNT(*) AS cnt FROM clipboard");
            const count = rows?.[0]?.cnt as number | undefined;
            if (count === undefined || count <= max) return;

            const excess = count - max;
            // 先取出将被淘汰的行（候选条件与删除完全一致），图片条目联动删原图文件；
            // 裁剪候选排除收藏项（is_favorite=1）：收藏是用户显式标记要留的内容，不被上限挤掉；
            // 收藏占比高时可能删完 excess 后仍超上限——下次插入时再继续淘汰，语义可接受
            const victims: { id: number; type: string; content: string }[] = await db.select(
                "SELECT id, type, content FROM clipboard WHERE is_favorite <> 1 ORDER BY updated_at ASC, id ASC LIMIT $1",
                [excess]
            );
            if (victims.length === 0) return;
            // 单语句删除（子查询候选条件与上方 SELECT 完全一致）：
            // 原分批按 id IN 删除（500/批）在 excess 达数万行时是数百次串行 IPC 往返，
            // 压测 10 万行 excess 实测单次写库 2.4s（sql:save 尾部爆炸根因）；
            // 新插入的 updated_at 更大不会挤进候选集，子查询集合与 victims 稳定一致
            await conn.executeWithRetry(
                "DELETE FROM clipboard WHERE id IN (SELECT id FROM clipboard WHERE is_favorite <> 1 ORDER BY updated_at ASC, id ASC LIMIT $1)",
                [excess]
            );
            for (const v of victims) {
                if (v.type === 'image') deleteImageFileByRef(v.content);
            }
        } catch (e) {
            console.error('裁剪剪贴板失败:', e);
        }
    }

    /**
     * 磁盘图片缓存清理（接口语义见 ClipboardRepository.cleanupImageStorage 注释）：
     * ① Rust 列举 images 目录（文件名 + 字节数），总占用未超上限直接返回；
     * ② 常用剪贴的图片副本（pinned_clip）虽不在 clipboard 表，同样引用 imgfile 文件，
     *    加入保护集——否则未用满上限时孤儿判定会误删常用剪贴的原图；
     * ③ 孤儿文件（无任何 DB 引用）只删文件；超限部分按淘汰序删行 + 删文件 + 失效内存缓存。
     * 任何失败仅记日志（清理是尽力而为的维护操作，不影响主流程）。
     * 提升到工厂作用域：saveClipboard 的新图入库联动触发与本方法共用同一实现。
     */
    async function cleanupImageStorage(): Promise<ImageCleanupResult> {
        const noop: ImageCleanupResult = { freedBytes: 0, orphanCount: 0, victimCount: 0 };
        try {
            const raw = await getKeyValue('image_cache_max_mb');
            const parsed = parseInt(raw ?? '', 10);
            const limitBytes = (Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IMAGE_CACHE_MB) * 1024 * 1024;

            const files = await invoke<ImageFileInfo[]>('list_clipboard_image_files');
            if (!files || files.length === 0) return noop;
            const totalBytes = files.reduce((s, f) => s + (f.size ?? 0), 0);

            const db = await conn.ready();
            const rows: ImageCleanupRow[] = await db.select(
                "SELECT id, content, count, updated_at, is_favorite FROM clipboard WHERE type = 'image'",
            );
            // 保护集：常用剪贴的图片副本（imgfile 引用，与剪贴板条目共用同一落盘文件）
            let protectedRefs: string[] = [];
            try {
                const pinned: { content: string }[] = await db.select(
                    "SELECT content FROM pinned_clip WHERE type = 'image'",
                );
                protectedRefs = pinned.map(p => p.content).filter(c => typeof c === 'string');
            } catch { /* 表缺失等异常：保护集为空，继续（孤儿判定不受影响） */ }

            const plan = selectImageCleanupVictims(files, rows, limitBytes, protectedRefs);
            const freedBytes =
                plan.orphanFiles.reduce((s, n) => s + (files.find(f => f.name === n)?.size ?? 0), 0)
                + plan.victimFiles.reduce((s, n) => s + (files.find(f => f.name === n)?.size ?? 0), 0);
            if (plan.orphanFiles.length === 0 && plan.victimRowIds.length === 0) return noop;

            // 与「清空数据库」同款可撤回语义：victim 行先整行备份（撤回时恢复），文件一律不删——
            // 待删清单暂存内存，窗口结束（finalizeImageCleanup）才真正删除；撤回时丢弃清单即可
            await db.execute("DROP TABLE IF EXISTS image_cleanup_backup");
            if (plan.victimRowIds.length > 0) {
                await db.execute(
                    "CREATE TABLE image_cleanup_backup AS SELECT * FROM clipboard WHERE id IN ("
                    + plan.victimRowIds.map((_, j) => `$${j + 1}`).join(',') + ")",
                    plan.victimRowIds,
                );
            }
            // ① 孤儿文件：只进待删清单（DB 本就无引用，撤回 = 丢弃清单，无需恢复任何状态）
            // ② 超限淘汰：删行（分批防参数上限，与 trimClipboard 同策略）；文件同样进待删清单
            for (let i = 0; i < plan.victimRowIds.length; i += 500) {
                const chunk = plan.victimRowIds.slice(i, i + 500);
                await conn.executeWithRetry(
                    `DELETE FROM clipboard WHERE id IN (${chunk.map((_, j) => `$${j + 1}`).join(',')})`,
                    chunk,
                );
            }
            // 淘汰行的内存解析缓存一并失效：引用与文件都不复存在，缓存命中会展示幽灵图
            // （撤回场景文件仍在磁盘，行恢复后内存缓存按需重新解析即可）
            if (plan.victimFiles.length > 0) {
                invalidateImageCache(plan.victimFiles.map(n => `imgfile:${n}`));
            }
            pendingImageCleanupFiles = [...plan.orphanFiles, ...plan.victimFiles];
            console.info(
                `图片缓存清理（可撤回）：预计释放 ${(freedBytes / 1024 / 1024).toFixed(1)}MB`
                + `（孤儿 ${plan.orphanFiles.length} 个 / 淘汰条目 ${plan.victimRowIds.length} 条，`
                + `上限 ${Math.round(limitBytes / 1024 / 1024)}MB，原占用 ${(totalBytes / 1024 / 1024).toFixed(1)}MB）`,
            );
            return { freedBytes, orphanCount: plan.orphanFiles.length, victimCount: plan.victimRowIds.length };
        } catch (e) {
            console.error('图片缓存清理失败:', e);
            // 尽力而为语义：错误不外抛（启动/入库联动场景无消费方），failed 标记供手动清理提示失败
            return { ...noop, failed: true };
        }
    }

    /**
     * 撤回图片缓存清理：恢复被淘汰的条目行 + 丢弃待删文件清单。
     * 文件在窗口期内从未离开磁盘，撤回无需任何文件操作；孤儿文件本就无引用，同样只丢清单。
     */
    async function undoImageCleanup(): Promise<boolean> {
        if (!pendingImageCleanupFiles) return false;
        pendingImageCleanupFiles = null;
        const db = await conn.ready();
        // 窗口内用户可能重新复制了同一图片（同 content 新行已插入）：OR IGNORE 保留新行，备份旧行让位
        await db.execute("INSERT OR IGNORE INTO clipboard SELECT * FROM image_cleanup_backup").catch(() => { /* 备份表不存在（纯孤儿清理）= 无行可恢复 */ });
        await db.execute("DROP TABLE IF EXISTS image_cleanup_backup");
        return true;
    }

    /**
     * 撤回窗口结束：真正删除待删清单中的文件 + 丢弃备份表。
     * 窗口内同内容图片可能重新入库（save_clipboard_image 内容寻址复用同名文件），
     * 删除前按 clipboard 表当前引用豁免，避免误删在用原图。
     */
    async function finalizeImageCleanup(): Promise<void> {
        const files = pendingImageCleanupFiles;
        pendingImageCleanupFiles = null;
        const db = await conn.ready();
        if (files && files.length > 0) {
            const refs = await db.select<{ content: string }[]>(
                "SELECT content FROM clipboard WHERE content IN ("
                + files.map((_, j) => `$${j + 1}`).join(',') + ")",
                files.map(n => `imgfile:${n}`),
            ).catch(() => [] as { content: string }[]);
            const usedRefs = new Set(refs.map(r => r.content));
            const deletable = files.filter(n => !usedRefs.has(`imgfile:${n}`));
            if (deletable.length > 0) {
                await invoke('delete_clipboard_image_files', { files: deletable });
            }
        }
        await db.execute("DROP TABLE IF EXISTS image_cleanup_backup").catch(() => {});
    }

    return {
        cleanupImageStorage,
        undoImageCleanup,
        finalizeImageCleanup,

        suppressUseCountBump(ms = 1200): void {
            useCountSuppressUntil = Date.now() + ms;
        },

        async saveClipboard(content: string, type: 'text' | 'image' | 'html' | 'files', sourceApp?: string | null, qrText?: string | null, islandImageContent?: string, htmlContent?: string | null): Promise<void> {
            // 性能埋点：写库全链路（路径 A sql 段，含统计/裁剪/清理等 await 副作用）
            const end = perfSpan('sql:save', { type });
            try {
                const db = await conn.ready();
                const now = Math.floor(Date.now());
                // 先查一次用于区分"新插入 / 计数递增"（统计与裁剪只应发生在新插入时）；
                // 写入本身用 ON CONFLICT 单语句 upsert，即使并发事件在查询后插入也不会撞 UNIQUE 丢事件。
                const existingRecord: ClipboardData[] = await db.select(
                    "SELECT id FROM clipboard WHERE content = $1",
                    [content]
                );
                const isNew = existingRecord.length === 0;
                // 本应用粘贴流程的写入：命令层已显式计数，重复复制 bump 抑制为 +0，防双计
                const bump = Date.now() >= useCountSuppressUntil ? 1 : 0;

                const result = await conn.executeWithRetry<{ lastInsertId?: number | bigint }>(
                    "INSERT INTO clipboard (content, category, type, created_at, updated_at, source_app, qr_text, html_content) VALUES ($1, $2, $3, $4, $5, $7, $8, $9) " +
                    "ON CONFLICT(content) DO UPDATE SET count = count + $6, updated_at = $5",
                    [content, 'T', type, now, now, bump, sourceApp ?? null, qrText ?? null, htmlContent ?? null]
                );
                console.log(`Clipboard ${type} saved (upsert):`, result);
                // 灵动岛：复制行为反馈（文本/图片、重复复制同一内容同样提示；
                // 本应用粘贴流程的写入由 island 模块抑制，不会误报"已复制"）。
                // 图片传 islandImageContent（原图 data URL）而非 content（文件引用）：
                // 与监听回调的首次派发同串，lastShownCopy 按内容去重不重复弹岛
                bus.emit('island:copy', {
                    content: type === 'image' && islandImageContent ? islandImageContent : content, type, qrText,
                });
                if (!isNew) return;

                // 统计埋点（fire-and-forget）：新插入文本/富文本剪贴 +1（字符量按纯文本兜底计）；
                // 图片 base64 / 文件路径列表不计入"打字量"（files 按文本类计数但仅 +1 不计字符）
                if (type === 'text' || type === 'html') {
                    void recordStats({ clip_text: 1, clip_chars: content.length });
                } else if (type === 'files') {
                    void recordStats({ clip_text: 1 });
                } else {
                    void recordStats({ clip_image: 1 });
                }
                // 新记录插入后按「剪贴板最大存储数量」裁剪最旧记录
                await trimClipboard();

                // 图片条目：按「图片缓存上限」联动清理磁盘（孤儿文件 + 不常用原图优先淘汰；
                // fire-and-forget，清理失败不影响入库）。联动场景无撤回交互，清理后立即 finalize 真删
                if (type === 'image') {
                    void cleanupImageStorage().then((r) => {
                        if (!r.failed) return finalizeImageCleanup();
                    });
                }

                // 智能剪贴板：新文本入库 → 广播复制事件（处理层 smartClip 解析进内存 store；
                // 设计文档 §4.1 触发点）。仅文本参与解析管道。
                if (type === 'text') {
                    const insertedId = Number(result.lastInsertId);
                    bus.emit('smart-clip:copy', {
                        id: insertedId, content, ts: Date.now(),
                    });
                }
            } finally {
                end();
            }
        },

        /**
         * 存量图片条目的二维码补识别：复制时未扫出的老数据（qr_text IS NULL）在列表可见时
         * 惰性调用——Rust 侧从 data URL 解码（纯 Rust 全平台可用），结果写库。
         * 已扫无码写 ''（哨兵：自动路径防每次渲染重复扫描），已识别写文本。
         * 守卫：NULL（未扫描）与 ''（已扫无码）可写入（右键主动重试允许覆盖空哨兵重扫），已有识别结果不覆盖。
         * 返回写入值：'' = 已扫无码，二维码文本 = 识别成功，null = 命令/写库失败（库未变更，可重试）。
         */
        async decodeQrText(id: number, content: string): Promise<string | null> {
            // 与原实现一致：db 未初始化时 execute 抛错被 catch 归为 null（不主动触发连接加载）
            if (!conn.peek()) return null;
            try {
                const qrText = (await invoke<string | null>('clipboard_qr_from_data_url', { dataUrl: content })) ?? '';
                await conn.executeWithRetry(
                    "UPDATE clipboard SET qr_text = $1 WHERE id = $2 AND (qr_text IS NULL OR qr_text = '')",
                    [qrText, id]
                );
                return qrText;
            } catch {
                return null;
            }
        },

        async fetchClipboardData(filter: any, page?: PageQuery): Promise<ClipboardData[]> {
            const db = await conn.ready();
            // 性能埋点：列表查询全链路（路径 B，含末尾 resolveImageRows 图片解析）
            const end = perfSpan('sql:list', { page: page ? `${page.offset}+${page.limit}` : 'full' });

            const favorite: number = filter.value.favorite;
            const content: string = filter.value.searchContent;
            // 类型多选筛选：[] / 缺省 = 全部类型（兼容未传该字段的旧调用）
            const types: string[] = filter.value.types ?? [];

            // 搜索词分组：高级搜索开启时组内词元 OR（| 相连）、组间 AND；`*` `?` 为通配符、
            // 双引号短语为整句词元。关闭时整串按字面单词元（advanced 缺省视为开启，兼容旧调用）。
            // 大小写区分开关（caseSensitive 缺省不区分，兼容旧调用）：区分时切 GLOB 算子（* ? 通配语义不变）
            const advanced = filter.value.advanced !== false;
            const caseSensitive = filter.value.caseSensitive === true;
            const matcher = createSearchMatcher(caseSensitive);
            const groups = parseSearchTokens(content, advanced).map(group =>
                group.map(kw => matcher.wrap(searchPattern(kw, advanced, caseSensitive))),
            );

            // 统一收集 WHERE 条件，按 $1/$2… 顺序编号参数
            const conds: string[] = [];
            const params: any[] = [];
            let paramIdx = 0;

            if (favorite === 1) {
                paramIdx += 1;
                conds.push(`is_favorite = $${paramIdx}`);
                params.push(favorite);
            }

            // 来源应用筛选（'' / 缺省 = 全部应用，兼容未传该字段的旧调用）
            const sourceApp: string = filter.value.sourceApp ?? '';
            if (sourceApp) {
                paramIdx += 1;
                conds.push(`source_app = $${paramIdx}`);
                params.push(sourceApp);
            }

            if (types.length > 0) {
                // 类型多选：每个词元在所选类型的对应字段中匹配（图片本体无文本，按二维码识别结果检索）。
                // 类型 → [类型限定 SQL, 匹配字段]；组内（词元 × 类型）任一命中即可（OR），组间 AND
                const condsByType: Array<[typeSql: string, field: string]> = [];
                if (types.includes('text')) condsByType.push(["type IN ('text', 'html')", 'content']);
                if (types.includes('files')) condsByType.push(["type = 'files'", 'content']);
                if (types.includes('image')) condsByType.push(["type = 'image'", 'qr_text']);
                for (const group of groups) {
                    const parts: string[] = [];
                    for (const pattern of group) {
                        const perType = condsByType.map(([typeSql, field]) => {
                            paramIdx += 1;
                            params.push(pattern);
                            return `(${typeSql} AND ${field} ${matcher.op} $${paramIdx}${matcher.suffix})`;
                        });
                        parts.push(perType.length === 1 ? perType[0]! : `(${perType.join(' OR ')})`);
                    }
                    conds.push(parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`);
                }
                // 无搜索词时的纯类型限定：groups 为空时上面的循环体不执行，
                // 类型条件会完全丢失（表现为「已筛选: 文本」却返回全部类型）——
                // 此时仅按所选类型过滤，不叠加内容匹配
                if (groups.length === 0) {
                    conds.push(`(${condsByType.map(([typeSql]) => typeSql).join(' OR ')})`);
                }
            } else {
                // 默认（全部）：文本/富文本条目按内容匹配、图片条目按二维码识别结果匹配，
                // 组内任一模式命中任一字段即可（OR），组间 AND；搜索词按字面匹配（转义/大小写语义由 matcher 决定）
                for (const group of groups) {
                    const parts: string[] = [];
                    for (const pattern of group) {
                        paramIdx += 1;
                        const pContent = paramIdx;
                        paramIdx += 1;
                        const pQr = paramIdx;
                        parts.push(`((type IN ('text', 'html') AND content ${matcher.op} $${pContent}${matcher.suffix}) OR qr_text ${matcher.op} $${pQr}${matcher.suffix})`);
                        params.push(pattern, pattern);
                    }
                    conds.push(parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`);
                }
            }

            const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : 'WHERE 1=1';

            // 全量查询的上限随「剪贴板最大存储数量」（max_save_count）动态调整；
            // 收藏列表仍保持 100 条上限；未设置时回退默认值。上限钳制到 1 万，
            // 防止极端配置一次性把全表（含图片 base64）拉进内存。
            // 传入 page 时为流式分页查询：以 page.limit 为准（收藏列表受 100 条上限约束），
            // 避免每次滚动把全表（含图片 base64）拉进内存。
            let limit = favorite === 1 ? 100 : 500;
            if (page) {
                limit = favorite === 1 ? Math.min(page.limit, 100 - page.offset) : page.limit;
                if (limit <= 0) { end({ rows: 0 }); return []; }
            } else {
                const maxRaw = await getKeyValue('max_save_count');
                const parsed = parseInt(maxRaw ?? '', 10);
                if (parsed > 0) {
                    limit = favorite === 1 ? Math.min(parsed, 100) : Math.min(parsed, 10000);
                }
            }

            const baseSql = `SELECT * FROM clipboard ${whereSql} ORDER BY updated_at DESC, id DESC`;
            let rows: ClipboardData[];
            if (page) {
                const { sql, params: pageParams } = withPage(page, params);
                rows = await db.select(baseSql + sql, pageParams) as ClipboardData[];
            } else {
                rows = await db.select(baseSql + ` LIMIT ${limit}`, params) as ClipboardData[];
            }
            // 图片条目 content 为 imgfile: 文件引用：读取边界统一换回原图 data URL，
            // 列表/tooltip/查看器/粘贴等下游消费与旧 base64 时代完全一致
            const resolved = await resolveImageRows(rows);
            end({ rows: resolved.length });
            return resolved;
        },

        async fetchClipboardSingleData(id: number): Promise<ClipboardData | undefined> {
            const db = await conn.ready();
            const data = await db.select("SELECT * FROM clipboard WHERE id = $1", [id]) as ClipboardData[]
            return (await resolveImageRows(data))[0]
        },

        async fetchRecentImageQr(sinceMs: number): Promise<{ qrText: string | null } | null> {
            const db = await conn.ready();
            const rows = await db.select(
                "SELECT qr_text FROM clipboard WHERE type = 'image' AND created_at >= $1 ORDER BY created_at DESC, id DESC LIMIT 1",
                [sinceMs],
            ) as { qr_text: string | null }[];
            const row = rows[0];
            if (!row) return null;
            return { qrText: row.qr_text && row.qr_text.length > 0 ? row.qr_text : null };
        },

        async updateFavorite(id: number, value: number): Promise<void> {
            await conn.executeWithRetry("UPDATE clipboard SET is_favorite = $2 WHERE id = $1", [id, value]);
            // 统计埋点（fire-and-forget）：收藏/取消收藏切换 +1
            void recordStats({ favorite_toggle: 1 });
        },

        async increaseUseCount(id: number): Promise<void> {
            const now = Math.floor(Date.now());
            await conn.executeWithRetry("UPDATE clipboard SET count = count + 1, updated_at = $2 WHERE id = $1", [id, now]);
            // 统计埋点（fire-and-forget）：粘贴使用 +1
            void recordStats({ clip_use: 1 });
        },

        /**
         * 全局 Ctrl+V 粘贴感知计数：按内容精确匹配剪贴板条目并复用 increaseUseCount
         * （count+1 + updated_at + clip_use 统计）。内容不在剪贴板历史中（应用未运行时复制、
         * 已被上限裁剪）时不计数；图片 base64 编码不稳定，调用方仅对文本调用。
         * 应用自身粘贴由 Rust PASTE_INJECTING 拦截不 emit，与此处无双计。
         */
        async increaseUseCountByContent(content: string): Promise<void> {
            const db = await conn.ready();
            const rows = await db.select("SELECT id FROM clipboard WHERE content = $1 LIMIT 1", [content]) as { id: number }[];
            if (rows.length === 0) return;
            await this.increaseUseCount(rows[0]!.id);
        },

        async deleteClipboardData(id: number): Promise<void> {
            const db = await conn.ready();
            // 删库前取出条目：图片条目联动删除原图文件（imgfile: 引用；旧 base64 条目自动跳过）
            const rows = await db.select(
                "SELECT type, content FROM clipboard WHERE id = $1", [id]
            ) as { type: string; content: string }[];
            await db.execute("DELETE FROM clipboard WHERE id = $1", [id]);
            if (rows[0]?.type === 'image') deleteImageFileByRef(rows[0].content);
        },

        async fetchSourceAppTop(startMs: number, endMs: number, limit: number): Promise<{ app: string; cnt: number }[]> {
            const db = await conn.ready();
            return await db.select<{ app: string; cnt: number }[]>(
                `SELECT source_app AS app, COUNT(*) AS cnt FROM clipboard
                 WHERE source_app IS NOT NULL AND source_app <> ''
                   AND created_at >= $1 AND created_at < $2
                 GROUP BY source_app ORDER BY cnt DESC LIMIT $3`,
                [startMs, endMs, limit]
            );
        },

        async fetchDistinctSourceApps(): Promise<{ app: string; cnt: number }[]> {
            const db = await conn.ready();
            return await db.select<{ app: string; cnt: number }[]>(
                `SELECT source_app AS app, COUNT(*) AS cnt FROM clipboard
                 WHERE source_app IS NOT NULL AND source_app <> ''
                 GROUP BY source_app ORDER BY cnt DESC`
            );
        },

        async purgeExpiredClips(): Promise<number> {
            // 未配置/无效/0 → 永久保留（0 无"存 0 天"的实际意义，与 max_save_count 同口径）
            const raw = await getKeyValue('clip_retention_days');
            const days = parseInt(raw ?? '', 10);
            if (!Number.isFinite(days) || days <= 0) return 0;

            const db = await conn.ready();
            const cutoff = Date.now() - days * 86_400_000;
            // 收藏项豁免（用户显式标记要留的内容，与上限裁剪同语义）。
            // created_at 为毫秒数字（saveClipboard 写入）；极早期 TEXT 存量行在类型序中恒大于数字，
            // 不会被选中（漏删无害，避免 CAST 兜底误删全部老数据的反噬）。
            const victims: { id: number; type: string; content: string }[] = await db.select(
                "SELECT id, type, content FROM clipboard WHERE is_favorite <> 1 AND created_at < $1",
                [cutoff]
            );
            if (victims.length === 0) return 0;

            // 分批按 id 删除（SQL 参数上限约束，与 trimClipboard 同款）
            const ids = victims.map((v) => v.id);
            for (let i = 0; i < ids.length; i += 500) {
                const chunk = ids.slice(i, i + 500);
                await conn.executeWithRetry(
                    `DELETE FROM clipboard WHERE id IN (${chunk.map((_, j) => `$${j + 1}`).join(',')})`,
                    chunk
                );
            }
            // 图片条目联动删除原图文件（imgfile: 引用；失败容忍，孤儿文件由图片缓存清理兜底）
            for (const v of victims) {
                if (v.type === 'image') deleteImageFileByRef(v.content);
            }
            console.info(`[clipboard] 过期清理完成：删除 ${victims.length} 条（保留 ${days} 天）`);
            return victims.length;
        },
    };
}
