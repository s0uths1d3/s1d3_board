import type { DatabaseConnection, SqlDatabase } from './connection';
import { invoke } from "@tauri-apps/api/core";
import { CLEAR_BACKUP_TABLES } from './repositories/backupRepository';

/**
 * 数据库迁移（core/db/migrator）：
 * 自 dbService.initDatabase / ensureFeatureColumns / migrateClipboardImagesToFiles
 * 原样平移（逻辑不重写），由 runDatabaseMigrations 以进程级 once 守卫驱动——
 * 连接就绪（PRAGMA/quick_check 由 connection.ts 负责）后执行：
 * 1. ensureFeatureColumns 兜底列迁移；2. 丢弃上次会话遗留的清空备份；3. 存量图片迁移（后台）。
 */

/**
 * 兜底列迁移（幂等）：部分环境下 Rust 侧 tauri-plugin-sql 迁移可能未执行
 * （如运行了旧可执行文件、迁移环节静默失败），导致新功能的列缺失、SQL 报错。
 * 此处在连接建立后按 PRAGMA 检查并补齐功能所需列；列已存在则跳过，
 * 与 Rust 侧 migration（同 DDL）互不冲突。
 */
/**
 * clipboard.type 约束放宽（兜底，对应 Rust v18）：v3 建列时带 CHECK (type IN ('text','image'))，
 * 富文本(html)/文件(files)类型无法写入；SQLite 不支持 DROP CONSTRAINT，按标准流程重建表。
 * 检测 sqlite_master 中的建表 SQL 含旧 CHECK 才重建（幂等：v18 重建后不再命中）。
 * 重建 DDL 已含 html_content 列，后续 wanted 循环对其余列做兜底补齐。
 */
/** clipboard 表新结构 DDL（与 Rust 侧 v18 迁移同构）：CHECK 已放宽，含 html_content */
function clipboardTableDdl(table: string) {
    return `
    CREATE TABLE ${table}
    (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        content      TEXT NOT NULL UNIQUE,
        created_at   TEXT DEFAULT CURRENT_TIMESTAMP,
        source       TEXT,
        is_favorite  INTEGER DEFAULT 0 CHECK (is_favorite IN (0, 1)),
        category     TEXT,
        count        INTEGER DEFAULT 1,
        updated_at   TEXT DEFAULT CURRENT_TIMESTAMP,
        type         TEXT DEFAULT 'text',
        source_app   TEXT,
        qr_text      TEXT,
        html_content TEXT
    )
`;
}

/** 重建收尾：补齐索引 + 校正 AUTOINCREMENT 序列（无行/无 sqlite_sequence 时 no-op） */
async function finalizeClipboardRebuild(db: SqlDatabase) {
    await db.execute('CREATE INDEX IF NOT EXISTS idx_timestamp ON clipboard (created_at DESC)');
    await db.execute('CREATE INDEX IF NOT EXISTS idx_source ON clipboard (source)');
    await db.execute('CREATE INDEX IF NOT EXISTS idx_favorite ON clipboard (is_favorite)');
    await db.execute('CREATE INDEX IF NOT EXISTS idx_clip_updated ON clipboard (updated_at DESC)');
    try {
        await db.execute("UPDATE sqlite_sequence SET seq = (SELECT MAX(id) FROM clipboard) WHERE name = 'clipboard'");
    } catch { /* sqlite_sequence 尚未创建（库内从无 AUTOINCREMENT 插入）：no-op */ }
}

/**
 * clipboard 表唯一约束漂移自愈：仓储 upsert（saveClipboard）依赖 UNIQUE(content)
 * 约束（INSERT ... ON CONFLICT(content) 单语句去重）。外部工具对库结构的实验性
 * 改动可能把约束重建为 UNIQUE(group_id, content) 之类的复合唯一——约束与语句
 * 不匹配时 INSERT 直接报错（ON CONFLICT clause does not match any UNIQUE
 * constraint，非锁错误不重试），表现为剪贴板从此不再入库：系统剪贴板已更新、
 * 灵动岛轮询照常提示"已复制"，但应用列表永远不刷新，故障被高度掩盖。
 * 检测：存在唯一约束但列集 ≠ (content) → 按标准 DDL 重建（每内容保最新一行，
 * 防拷贝撞唯一）；PRAGMA 无法判定（表缺失/桩环境返回空）则不动作。
 */
/**
 * clipboard_fix 残留自愈：漂移重建非原子（DDL 无法包事务），在 DROP clipboard 之后、
 * RENAME 之前被中断（应用被杀/锁竞争）会把全量数据滞留在 clipboard_fix；而下次启动的
 * 空表兜底（relaxClipboardTypeCheck 自愈二）会先建出空 clipboard，表现为剪贴板列表
 * "被清空"。启动时检测残留表并合并回 clipboard（OR IGNORE 防撞新表已有行/同 id 行），
 * 任何中断阶段都能收敛；clipboard 不存在（兜底建表也未完成）则直接把残留表改名顶上。
 */
async function salvageClipboardFixLeftover(db: SqlDatabase): Promise<void> {
    const found = await db.select<{ name: string }[]>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clipboard_fix'"
    );
    if (!Array.isArray(found) || found.length === 0) return;
    console.warn('[db] 检测到 clipboard_fix 残留（上次重建中断），合并数据回 clipboard');
    const srcCols = await db.select<{ name: string }[]>("PRAGMA table_info('clipboard_fix')");
    const dstCols = await db.select<{ name: string }[]>("PRAGMA table_info('clipboard')");
    if (!Array.isArray(dstCols) || dstCols.length === 0) {
        // clipboard 本体缺失：残留表即全量数据，改名顶上（此形态 relax 自愈一/二都覆盖不到）
        await db.execute('DROP TABLE IF EXISTS clipboard');
        await db.execute('ALTER TABLE clipboard_fix RENAME TO clipboard');
        await finalizeClipboardRebuild(db);
        console.info('[db] clipboard 缺失，已由 clipboard_fix 残留恢复');
        return;
    }
    const shared = (dstCols ?? [])
        .map(c => c.name)
        .filter(n => (srcCols ?? []).some(s => s.name === n));
    if (shared.length > 0) {
        await db.execute(
            `INSERT OR IGNORE INTO clipboard (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM clipboard_fix`
        );
    }
    await db.execute('DROP TABLE IF EXISTS clipboard_fix');
    await finalizeClipboardRebuild(db);
    console.info('[db] clipboard_fix 残留数据已合并回 clipboard');
}

async function normalizeClipboardUnique(db: SqlDatabase): Promise<void> {
    try {
        // 残留自愈先行：重建中断的数据救援优先于漂移检测（clipboard 可能刚被兜底建为空表）
        await salvageClipboardFixLeftover(db);
        const idx = await db.select<{ name: string; unique: number; origin: string }[]>(
            "PRAGMA index_list('clipboard')"
        );
        if (!Array.isArray(idx) || idx.length === 0) return; // 无法判定：不动作
        let contentUnique = false;
        let sawUnique = false;
        for (const i of idx) {
            if (!i.unique) continue;
            sawUnique = true;
            const cols = await db.select<{ name: string }[]>(`PRAGMA index_info('${i.name}')`);
            if (Array.isArray(cols) && cols.length === 1 && cols[0]?.name === 'content') {
                contentUnique = true;
            }
        }
        if (contentUnique || !sawUnique) return; // 规范结构 / 无唯一约束（罕见形态，不动）
        console.warn('[db] clipboard 唯一约束非 UNIQUE(content)（外部改动漂移），按标准 DDL 重建以恢复入库');
        await db.execute('DROP TABLE IF EXISTS clipboard_fix');
        await db.execute(clipboardTableDdl('clipboard_fix'));
        // 两表共有列拷贝，同内容多行（复合唯一下的合法形态）只保最新一行防撞唯一
        const srcCols = await db.select<{ name: string }[]>("PRAGMA table_info('clipboard')");
        const dstCols = await db.select<{ name: string }[]>("PRAGMA table_info('clipboard_fix')");
        const shared = (dstCols ?? [])
            .map(c => c.name)
            .filter(n => (srcCols ?? []).some(s => s.name === n));
        if (shared.length > 0) {
            await db.execute(
                `INSERT INTO clipboard_fix (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM clipboard `
                + 'WHERE id IN (SELECT MAX(id) FROM clipboard GROUP BY content)'
            );
        }
        await db.execute('DROP TABLE clipboard');
        await db.execute('ALTER TABLE clipboard_fix RENAME TO clipboard');
        await finalizeClipboardRebuild(db);
        console.info('[db] clipboard 表已按标准结构重建，入库功能恢复');
    } catch (e) {
        console.error('[db] clipboard 唯一约束自愈失败（下次启动重试）:', e);
    }
}

async function relaxClipboardTypeCheck(db: SqlDatabase) {
    try {
        // 同时探测 clipboard 与 clipboard_v18：重建流程非原子（DDL 无法包事务——
        // tauri-plugin-sql 连接池下 BEGIN/COMMIT 可能落在不同连接），中断会留下半成品状态
        const tables = await db.select<{ name: string; sql: string }[]>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('clipboard', 'clipboard_v18')"
        );
        const clipboard = tables?.find((t) => t.name === 'clipboard');
        const legacy = tables?.find((t) => t.name === 'clipboard_v18');

        // 自愈一：上次重建中断在 DROP 旧表之后 —— clipboard_v18 已含全量数据，补完改名即恢复
        if (!clipboard && legacy) {
            await db.execute('ALTER TABLE clipboard_v18 RENAME TO clipboard');
            await finalizeClipboardRebuild(db);
            console.info('[db] 检测到 clipboard 表重建中断，已由 clipboard_v18 恢复');
            return;
        }
        // 自愈二：表完全缺失（更早异常遗留）——按新结构兜底建表，避免 no such table 卡死全功能
        if (!clipboard && !legacy) {
            await db.execute(clipboardTableDdl('clipboard'));
            await finalizeClipboardRebuild(db);
            console.info('[db] clipboard 表缺失，已按 v18 结构兜底重建');
            return;
        }
        // 常规重建：表存在且 DDL 带旧 CHECK 约束。先清上次 INSERT 阶段失败可能残留的 v18，
        // 否则重试时 CREATE TABLE clipboard_v18 报 already exists、重建永远无法完成
        const ddl = clipboard!.sql ?? '';
        if (!ddl.includes("type IN ('text', 'image')") && !ddl.includes("type IN ('text','image')")) return;
        await db.execute('DROP TABLE IF EXISTS clipboard_v18');
        await db.execute(clipboardTableDdl('clipboard_v18'));
        await db.execute(`
            INSERT INTO clipboard_v18
                (id, content, created_at, source, is_favorite, category, count, updated_at, type, source_app, qr_text, html_content)
            SELECT id, content, created_at, source, is_favorite, category, count, updated_at, type, source_app, qr_text, NULL
            FROM clipboard
        `);
        await db.execute('DROP TABLE clipboard');
        await db.execute('ALTER TABLE clipboard_v18 RENAME TO clipboard');
        await finalizeClipboardRebuild(db);
        console.info('[db] clipboard 表已重建放宽 type 约束（v18 兜底）');
    } catch (e) {
        console.warn('[db] clipboard 表 type 约束放宽失败:', e);
    }
}

async function ensureFeatureColumns(db: SqlDatabase) {
    // type CHECK 放宽先行：重建 DDL 已含 html_content，避免重建后重复补列
    await relaxClipboardTypeCheck(db);
    // 唯一约束漂移自愈（在补列前：标准 DDL 列集即权威，缺列随后由 wanted 循环兜底）
    await normalizeClipboardUnique(db);
    // 兜底建表：app_usage / app_icons / clip_templates（方案）
    // ——防止旧二进制（无对应迁移）下前端查询/写入报 no such table
    try {
        await db.execute(`
            CREATE TABLE IF NOT EXISTS app_usage
            (
                stat_date      TEXT NOT NULL,
                app_name       TEXT NOT NULL,
                usage_seconds  INTEGER NOT NULL DEFAULT 0,
                active_seconds INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (stat_date, app_name)
            )
        `);
        await db.execute(`
            CREATE TABLE IF NOT EXISTS app_icons
            (
                app_name TEXT PRIMARY KEY,
                icon     TEXT NOT NULL
            )
        `);
        // 智能剪贴板：方案表（clip_templates，v17），与 Rust 侧 migration 同 DDL
        await db.execute(`
            CREATE TABLE IF NOT EXISTS clip_templates
            (
                id         TEXT PRIMARY KEY,
                name       TEXT NOT NULL,
                body       TEXT NOT NULL,
                enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);
        // 用户习惯记录（环形气泡选择/粘贴行为）与 AI 结果冷却缓存
        await db.execute(`
            CREATE TABLE IF NOT EXISTS clip_habits
            (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                content_hash  TEXT NOT NULL,
                extractor_id  TEXT NOT NULL DEFAULT '',
                action        TEXT NOT NULL,
                segment_text  TEXT NOT NULL DEFAULT '',
                created_at    INTEGER NOT NULL
            )
        `);
        await db.execute(`
            CREATE TABLE IF NOT EXISTS clip_ai_cache
            (
                key        TEXT PRIMARY KEY,
                output     TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
        `);
        // 灵动岛历史消息（全部弹岛来源汇聚写入，FIFO 保留最近 500 条）
        await db.execute(`
            CREATE TABLE IF NOT EXISTS island_history
            (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                kind       TEXT NOT NULL,
                text       TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL
            )
        `);
        // 便签表兜底建表（对应 Rust v1 DDL）：防极端旧二进制下 note 查询报 no such table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS note
            (
                id         text primary key,
                content    text not null,
                color      text,
                created_at text DEFAULT CURRENT_TIMESTAMP,
                updated_at text DEFAULT CURRENT_TIMESTAMP
            )
        `);
        // 常用剪贴分组表兜底（对应 Rust v24）：旧二进制下分组管理查询报 no such table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS pinned_groups
            (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                name       TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.execute(`
            INSERT INTO pinned_groups (name, sort_order, is_default)
            SELECT '主分组', 0, 1 WHERE NOT EXISTS (SELECT 1 FROM pinned_groups)
        `);
    } catch (e) {
        console.warn('[db] 兜底建表 app_usage/app_icons/clip_templates/clip_habits/clip_ai_cache 失败:', e);
    }
    const wanted = [
        { table: 'todo', column: 'remind_mode', ddl: 'ALTER TABLE todo ADD COLUMN remind_mode TEXT' },
        { table: 'todo', column: 'remind_at', ddl: 'ALTER TABLE todo ADD COLUMN remind_at TEXT' },
        { table: 'todo', column: 'priority_level', ddl: 'ALTER TABLE todo ADD COLUMN priority_level INTEGER' },
        { table: 'todo', column: 'remind_rules', ddl: 'ALTER TABLE todo ADD COLUMN remind_rules TEXT' },
        { table: 'daily_stat', column: 'todo_reminded', ddl: 'ALTER TABLE daily_stat ADD COLUMN todo_reminded INTEGER NOT NULL DEFAULT 0' },
        { table: 'daily_stat', column: 'todo_chars', ddl: 'ALTER TABLE daily_stat ADD COLUMN todo_chars INTEGER NOT NULL DEFAULT 0' },
        { table: 'daily_stat', column: 'tab_app_usage', ddl: 'ALTER TABLE daily_stat ADD COLUMN tab_app_usage INTEGER NOT NULL DEFAULT 0' },
        // 日历 Tab 访问统计（Rust 迁移 v22 对应的前端 wanted 兜底）：
        // 旧可执行文件未跑 v22 时，统计查询/落库会因缺列直接报错
        { table: 'daily_stat', column: 'tab_calendar', ddl: 'ALTER TABLE daily_stat ADD COLUMN tab_calendar INTEGER NOT NULL DEFAULT 0' },
        // 智能剪贴板统计：AI 分析成功次数 / 剪切（Ctrl+X）成功次数
        { table: 'daily_stat', column: 'ai_analysis', ddl: 'ALTER TABLE daily_stat ADD COLUMN ai_analysis INTEGER NOT NULL DEFAULT 0' },
        { table: 'daily_stat', column: 'clip_cut', ddl: 'ALTER TABLE daily_stat ADD COLUMN clip_cut INTEGER NOT NULL DEFAULT 0' },
        { table: 'app_usage', column: 'active_seconds', ddl: 'ALTER TABLE app_usage ADD COLUMN active_seconds INTEGER NOT NULL DEFAULT 0' },
        // 智能剪贴板「方案」（原模板）：独立标题/描述 + 成员提取器 id 列表（JSON）
        { table: 'clip_templates', column: 'title', ddl: 'ALTER TABLE clip_templates ADD COLUMN title TEXT' },
        { table: 'clip_templates', column: 'description', ddl: 'ALTER TABLE clip_templates ADD COLUMN description TEXT' },
        { table: 'clip_templates', column: 'members', ddl: 'ALTER TABLE clip_templates ADD COLUMN members TEXT' },
        // 剪贴条目来源应用（复制瞬间的前台进程名；存量数据为 NULL，UI 空值不显示）
        { table: 'clipboard', column: 'source_app', ddl: 'ALTER TABLE clipboard ADD COLUMN source_app TEXT' },
        // 剪贴图片二维码识别结果（复制时 Rust 侧解码；存量未扫描 NULL，已扫无码 ''）
        { table: 'clipboard', column: 'qr_text', ddl: 'ALTER TABLE clipboard ADD COLUMN qr_text TEXT' },
        // 富文本正文（HTML）：html 类型条目的原始 HTML（content 保持纯文本语义）
        { table: 'clipboard', column: 'html_content', ddl: 'ALTER TABLE clipboard ADD COLUMN html_content TEXT' },
        // 常用剪贴所属分组（v24）：分组管理查询/写入依赖该列
        { table: 'pinned_clip', column: 'group_id', ddl: 'ALTER TABLE pinned_clip ADD COLUMN group_id INTEGER NOT NULL DEFAULT 1' },
        // 常用剪贴板条目标签（tags 存 JSON 字符串数组，应用层解析）
        { table: 'pinned_clip', column: 'tags', ddl: 'ALTER TABLE pinned_clip ADD COLUMN tags TEXT' },
        // 待办功能扩展六列（对应 Rust v19）：循环规则 / 子任务父 id / 标签 / 手动排序 / 软删 / 链接
        { table: 'todo', column: 'recurrence', ddl: 'ALTER TABLE todo ADD COLUMN recurrence TEXT' },
        { table: 'todo', column: 'parent_id', ddl: 'ALTER TABLE todo ADD COLUMN parent_id TEXT' },
        { table: 'todo', column: 'tags', ddl: 'ALTER TABLE todo ADD COLUMN tags TEXT' },
        { table: 'todo', column: 'sort_order', ddl: 'ALTER TABLE todo ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0' },
        { table: 'todo', column: 'deleted_at', ddl: 'ALTER TABLE todo ADD COLUMN deleted_at TEXT' },
        { table: 'todo', column: 'links', ddl: 'ALTER TABLE todo ADD COLUMN links TEXT' },
        // 便签功能扩展四列（对应 Rust v20）：置顶 / 标签 / 软删 / 提醒时刻
        { table: 'note', column: 'pinned', ddl: 'ALTER TABLE note ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0' },
        { table: 'note', column: 'tags', ddl: 'ALTER TABLE note ADD COLUMN tags TEXT' },
        { table: 'note', column: 'deleted_at', ddl: 'ALTER TABLE note ADD COLUMN deleted_at TEXT' },
        { table: 'note', column: 'remind_at', ddl: 'ALTER TABLE note ADD COLUMN remind_at TEXT' },
        // 手动排序序号（拖动重排持久化，v21；存量 0，进入手动排序时回填）
        { table: 'note', column: 'sort_order', ddl: 'ALTER TABLE note ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0' },
    ];
    let addedPriorityLevel = false;
    for (const { table, column, ddl } of wanted) {
        try {
            const cols = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
            if (Array.isArray(cols) && !cols.some(c => c.name === column)) {
                await db.execute(ddl);
                console.info(`[db] 补齐列 ${table}.${column}`);
                // 记录"本次实际执行的补列"，供补列后的数据回填判断使用
                if (table === 'todo' && column === 'priority_level') {
                    addedPriorityLevel = true;
                }
            }
        } catch (e) {
            // 单列补齐失败（如表尚未创建）不影响其余列与其余功能
            console.warn(`[db] 检查/补齐列 ${table}.${column} 失败:`, e);
        }
    }
    if (addedPriorityLevel) {
        // 刚补建 priority_level 时回填存量数据：旧三档文本 → 0/127/255（WHERE 保证幂等）
        try {
            await db.execute(
                "UPDATE todo SET priority_level = CASE priority WHEN 'low' THEN 0 WHEN 'medium' THEN 127 WHEN 'high' THEN 255 ELSE 127 END WHERE priority_level IS NULL"
            );
            console.info('[db] 已回填 priority_level 存量数据');
        } catch (e) {
            console.warn('[db] 回填 priority_level 失败:', e);
        }
    }
}

/**
 * 存量图片迁移（fire-and-forget 后台任务）：旧版本把图片 base64 整包存 DB（库体积膨胀主因），
 * 分批调 Rust 落盘（sha256 去重 + 20MB 上限），content 就地替换为 imgfile: 引用。
 * - 目标引用已存在（同一图片新旧两条记录并存）：跳过保留原 base64 行，不删行不合并不动收藏标记；
 * - 超过单条上限 / 落盘失败 / 单条异常：保留原样，下次启动自动重试；
 * - 批间串行逐条处理，启动延迟 3s 避开首屏查询与岛窗口预建高峰。
 */
async function migrateClipboardImagesToFiles(db: SqlDatabase): Promise<void> {
    await new Promise((r) => setTimeout(r, 3000));
    try {
        const rows = await db.select(
            "SELECT id FROM clipboard WHERE type = 'image' AND content NOT LIKE 'imgfile:%'"
        ) as { id: number }[];
        const BATCH = 50;
        for (let i = 0; i < rows.length; i += BATCH) {
            const ids = rows.slice(i, i + BATCH).map((r) => r.id);
            if (ids.length === 0) break;
            const batch = await db.select(
                `SELECT id, content FROM clipboard WHERE id IN (${ids.map((_, j) => `$${j + 1}`).join(',')})`,
                ids
            ) as { id: number; content: string }[];
            for (const row of batch) {
                try {
                    const ref = await invoke<string | null>('save_clipboard_image', { dataUrl: row.content });
                    if (!ref) continue; // 超限/解码失败：保留原样，下次启动重试
                    // NOT EXISTS 守卫：目标引用已存在（同图重复条目）时不更新，避免撞 content UNIQUE
                    await db.execute(
                        "UPDATE clipboard SET content = $1 WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM clipboard WHERE content = $1)",
                        [ref, row.id]
                    );
                } catch { /* 单条失败不影响其余 */ }
            }
        }
    } catch (e) {
        console.warn('[db] 存量图片迁移失败（下次启动重试）:', e);
    }
}

// 进程级 once 守卫：迁移只跑一次；失败清空 in-flight，下次调用重试（与原 ensureDbInitialized
// 失败后整体重试 initDatabase 的语义一致）
let migrationsDone = false;
let migrationsInFlight: Promise<void> | undefined;

/**
 * 启动迁移入口：连接就绪后执行兜底列迁移 + 丢弃遗留清空备份 + 触发存量图片迁移。
 * 幂等（进程内仅一次）；并发调用共享同一次执行。
 */
export function runDatabaseMigrations(conn: DatabaseConnection): Promise<void> {
    if (migrationsDone) return Promise.resolve();
    migrationsInFlight ??= (async () => {
        const db = await conn.ready();
        await ensureFeatureColumns(db);
        // 上次会话遗留的清空备份：撤回窗口随进程结束已失效，直接丢弃（幂等）
        for (const { backup } of CLEAR_BACKUP_TABLES) {
            await db.execute(`DROP TABLE IF EXISTS ${backup}`).catch(() => {});
        }
        // 图片缓存清理的条目备份（image_cleanup_backup）：同理随进程失效，直接丢弃（幂等）
        await db.execute('DROP TABLE IF EXISTS image_cleanup_backup').catch(() => {});
        // 存量图片迁移（fire-and-forget 后台任务）：旧 base64 条目分批落盘换 imgfile: 引用，
        // 失败/超限保留原样下次重试，不阻塞启动
        void migrateClipboardImagesToFiles(db);
    })()
        .then(() => { migrationsDone = true; })
        .catch((e) => { migrationsInFlight = undefined; throw e; });
    return migrationsInFlight;
}
