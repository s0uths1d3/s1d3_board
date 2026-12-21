import type { DatabaseConnection } from './connection';

/**
 * 数据库迁移（core/db/migrator）：
 * 仅做标准结构兜底建表（幂等 CREATE TABLE IF NOT EXISTS，与 Rust 侧最终 DDL 同构），
 * 由 runDatabaseMigrations 以进程级 once 守卫驱动，连接就绪（PRAGMA/quick_check 由
 * connection.ts 负责）后执行。
 * 不再兼容旧数据：不补列、不重建、不做存量迁移——库结构以 Rust 侧迁移链为唯一权威，
 * 旧库/漂移结构不再适配，SQL 报错即暴露（由用户重置或外部恢复）。
 * 表缺失（极端异常遗留）按标准 DDL 建空表，避免 no such table 卡死全功能；
 * 表已存在时 no-op，现有数据与结构一律不动。
 */

/** clipboard 表标准 DDL（与 Rust 侧 v18 迁移同构）：CHECK 已放宽，含 html_content */
function clipboardTableDdl() {
    return `
    CREATE TABLE IF NOT EXISTS clipboard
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

/** 标准建表清单（与 Rust 侧最终 DDL 同构；幂等） */
const CANONICAL_TABLES: string[] = [
    clipboardTableDdl(),
    `
    CREATE TABLE IF NOT EXISTS app_usage
    (
        stat_date      TEXT NOT NULL,
        app_name       TEXT NOT NULL,
        usage_seconds  INTEGER NOT NULL DEFAULT 0,
        active_seconds INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (stat_date, app_name)
    )
`,
    `
    CREATE TABLE IF NOT EXISTS app_icons
    (
        app_name TEXT PRIMARY KEY,
        icon     TEXT NOT NULL
    )
`,
    // 智能剪贴板：方案表（clip_templates，v17），与 Rust 侧 migration 同 DDL
    `
    CREATE TABLE IF NOT EXISTS clip_templates
    (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        body        TEXT NOT NULL,
        enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
    )
`,
    // 用户习惯记录（环形气泡选择/粘贴行为）
    `
    CREATE TABLE IF NOT EXISTS clip_habits
    (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        content_hash  TEXT NOT NULL,
        extractor_id  TEXT NOT NULL DEFAULT '',
        action        TEXT NOT NULL,
        segment_text  TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL
    )
`,
    // AI 结果冷却缓存
    `
    CREATE TABLE IF NOT EXISTS clip_ai_cache
    (
        key        TEXT PRIMARY KEY,
        output     TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )
`,
    // 灵动岛历史消息（全部弹岛来源汇聚写入，FIFO 保留最近 500 条）
    `
    CREATE TABLE IF NOT EXISTS island_history
    (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        kind       TEXT NOT NULL,
        text       TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
    )
`,
    // 便签表（对应 Rust v1 DDL）
    `
    CREATE TABLE IF NOT EXISTS note
    (
        id         text primary key,
        content    text not null,
        color      text,
        created_at text DEFAULT CURRENT_TIMESTAMP,
        updated_at text DEFAULT CURRENT_TIMESTAMP
    )
`,
    // 常用剪贴分组表（对应 Rust v24 + v25 description 列）
    `
    CREATE TABLE IF NOT EXISTS pinned_groups
    (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sort_order  INTEGER NOT NULL DEFAULT 0,
        is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
    )
`,
];

/** 标准索引清单（幂等） */
const CANONICAL_INDEXES: string[] = [
    'CREATE INDEX IF NOT EXISTS idx_timestamp ON clipboard (created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_source ON clipboard (source)',
    'CREATE INDEX IF NOT EXISTS idx_favorite ON clipboard (is_favorite)',
    'CREATE INDEX IF NOT EXISTS idx_clip_updated ON clipboard (updated_at DESC)',
];

/**
 * 存量卡点库补列清单（幂等，列已存在时 ALTER 报 duplicate column 吞掉）：
 * 迁移链曾因 v7 duplicate column 在全新库中断（详见 Rust v7 注释），部分线上库的
 * _sqlx_migrations 停在 v6 且因 checksum 校验失败跳过迁移链——这些库的表缺 v7+ 列，
 * 所有 INSERT 报 no such column。此处按 Rust 迁移链同 DDL 逐列补齐。
 */
const HEAL_COLUMNS: Array<[table: string, ddl: string]> = [
    ['clipboard', "ALTER TABLE clipboard ADD COLUMN source_app TEXT"],
    ['clipboard', "ALTER TABLE clipboard ADD COLUMN qr_text TEXT"],
    ['clipboard', "ALTER TABLE clipboard ADD COLUMN html_content TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN remind_mode TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN remind_at TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN priority_level INTEGER"],
    ['todo', "ALTER TABLE todo ADD COLUMN remind_rules TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN recurrence TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN parent_id TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN tags TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"],
    ['todo', "ALTER TABLE todo ADD COLUMN deleted_at TEXT"],
    ['todo', "ALTER TABLE todo ADD COLUMN links TEXT"],
    ['note', "ALTER TABLE note ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"],
    ['note', "ALTER TABLE note ADD COLUMN tags TEXT"],
    ['note', "ALTER TABLE note ADD COLUMN deleted_at TEXT"],
    ['note', "ALTER TABLE note ADD COLUMN remind_at TEXT"],
    ['note', "ALTER TABLE note ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"],
    ['pinned_clip', "ALTER TABLE pinned_clip ADD COLUMN tags TEXT"],
    ['pinned_clip', "ALTER TABLE pinned_clip ADD COLUMN group_id INTEGER NOT NULL DEFAULT 1"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN todo_reminded INTEGER NOT NULL DEFAULT 0"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN tab_app_usage INTEGER NOT NULL DEFAULT 0"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN tab_calendar INTEGER NOT NULL DEFAULT 0"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN clip_screenshot INTEGER NOT NULL DEFAULT 0"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN clip_cut INTEGER NOT NULL DEFAULT 0"],
    ['daily_stat', "ALTER TABLE daily_stat ADD COLUMN ai_analysis INTEGER NOT NULL DEFAULT 0"],
];

// 进程级 once 守卫：迁移只跑一次；失败清空 in-flight，下次调用重试（与原 ensureDbInitialized
// 失败后整体重试 initDatabase 的语义一致）
let migrationsDone = false;
let migrationsInFlight: Promise<void> | undefined;

/**
 * 启动迁移入口：标准结构兜底建表 + 默认分组播种。
 * 幂等（进程内仅一次）；并发调用共享同一次执行；现有表与数据一律不动。
 */
export function runDatabaseMigrations(conn: DatabaseConnection): Promise<void> {
    if (migrationsDone) return Promise.resolve();
    migrationsInFlight ??= (async () => {
        const db = await conn.ready();
        for (const ddl of CANONICAL_TABLES) {
            try {
                await db.execute(ddl);
            } catch (e) {
                // 单表失败不影响其余表与其余功能
                console.warn('[db] 兜底建表失败:', e);
            }
        }
        for (const ddl of CANONICAL_INDEXES) {
            try {
                await db.execute(ddl);
            } catch (e) {
                console.warn('[db] 兜底建索引失败:', e);
            }
        }
        // 存量卡点库补列（v7+ 缺失列；幂等，duplicate column 吞错）
        for (const [, ddl] of HEAL_COLUMNS) {
            try {
                await db.execute(ddl);
            } catch { /* 列已存在（迁移链已应用）：忽略 */ }
        }
        // v25 列兜底（幂等）：线上实测存在「运行旧可执行文件 → Rust 迁移链停在不带该列的
        // 旧版本」（_sqlx_migrations 停在 v6），CREATE TABLE IF NOT EXISTS 对已存在的表
        // 不会补列。列已存在时 ALTER 报 duplicate column，吞掉即可
        try {
            await db.execute("ALTER TABLE pinned_groups ADD COLUMN description TEXT NOT NULL DEFAULT ''");
        } catch { /* 列已存在（Rust v25 已迁移或重复兜底）：忽略 */ }
        // 默认分组播种（幂等：已有分组时不插入）
        try {
            await db.execute(`
                INSERT INTO pinned_groups (name, sort_order, is_default)
                SELECT '主分组', 0, 1 WHERE NOT EXISTS (SELECT 1 FROM pinned_groups)
            `);
        } catch (e) {
            console.warn('[db] 默认分组播种失败:', e);
        }
    })()
        .then(() => { migrationsDone = true; })
        .catch((e) => { migrationsInFlight = undefined; throw e; });
    return migrationsInFlight;
}
