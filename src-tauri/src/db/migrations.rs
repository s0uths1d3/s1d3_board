//! 数据库迁移（tauri-plugin-sql）：Database.load 时按版本增量执行，
//! 每个迁移为内联 SQL；新迁移追加到 vec 末尾（版本号递增，不得修改已发布的条目）。
use tauri_plugin_sql::Migration;
// MigrationKind 再导出：tests/ 集成测试不直接依赖 tauri-plugin-sql，断言迁移 kind 时经本模块引入
pub use tauri_plugin_sql::MigrationKind;

pub fn migrations() -> Vec<Migration> {
    vec![
                        Migration {
                            version: 1,
                            description: "Create clipboard table, FTS, indexes and triggers",
                            kind: MigrationKind::Up,
                            sql: r#"
CREATE TABLE IF NOT EXISTS clipboard
(
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    content     TEXT NOT NULL UNIQUE,
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
    source      TEXT,
    is_favorite INTEGER DEFAULT 0 CHECK (is_favorite IN (0, 1)),
    category    TEXT,
    count       INTEGER DEFAULT 1,
    updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE IF NOT EXISTS clipboard_fts USING fts5
(
    content,
    content='clipboard',
    content_rowid='id'
);

create table if not exists todo
(
    id          text primary key,
    title       text not null,
    description text,
    completed   int  not null check ( completed in (0, 1) ),
    priority    text check ( priority in ('low', 'medium', 'high')),
    category    text,
    created_at   text DEFAULT CURRENT_TIMESTAMP,
    updated_at   text,
    dueDate     text
);

create table if not exists note
(
    id        text primary key,
    content   text not null,
    color     text,
    created_at  text DEFAULT CURRENT_TIMESTAMP,
    updated_at text DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings
(
    id            INTEGER PRIMARY KEY,
    key           TEXT NOT NULL UNIQUE,
    value         TEXT,
    type          TEXT NOT NULL CHECK (type IN ('shortcut', 'general', 'other', 'ai_setting')),
    description   TEXT,
    scope         TEXT,
    create_at  text DEFAULT CURRENT_TIMESTAMP,
    updated_at text DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO settings (key, value, type, description, scope, updated_at)
VALUES ('max_save_count', '500', 'general', '最大保存数量', 'global', DATETIME('now'));
INSERT INTO settings (key, value, type, description, scope, updated_at)
VALUES ('color_scheme', 'light', 'general', '最大保存数量', 'global', DATETIME('now'));

INSERT INTO settings (key, value, type, description, scope, updated_at)
VALUES ('api_key', NULL, 'ai_setting', 'api设置', 'global', DATETIME('now'));

-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_CommandOrControl_I', 'CommandOrControl+I', 'shortcut', '显示与隐藏窗口', 'global', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_Escape', 'Escape', 'shortcut', '隐藏窗口', 'global', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_ArrowUp', 'ArrowUp', 'shortcut', '选择上一项', 'local', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_ArrowDown', 'ArrowDown', 'shortcut', '选择下一项', 'local', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_CommandOrControl+F', 'CommandOrControl+F', 'shortcut', '搜索', 'local', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_delete', 'delete', 'shortcut', '删除选择项', 'local', DATETIME('now'));
-- INSERT INTO settings (key, value, type, description, scope, last_modified)
-- VALUES ('shortcut_I', 'I', 'shortcut', '收藏选择选', 'local', DATETIME('now'));

CREATE INDEX IF NOT EXISTS idx_timestamp ON clipboard (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_source ON clipboard (source);
CREATE INDEX IF NOT EXISTS idx_favorite ON clipboard (is_favorite);

CREATE TRIGGER IF NOT EXISTS clipboard_after_insert
    AFTER INSERT
    ON clipboard
BEGIN
    INSERT INTO clipboard_fts (rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS clipboard_after_update
    AFTER UPDATE
    ON clipboard
BEGIN
    UPDATE clipboard_fts SET content = new.content WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS clipboard_after_delete
    AFTER DELETE
    ON clipboard
BEGIN
    DELETE FROM clipboard_fts WHERE rowid = old.id;
END;
                            "#
                        },
                        Migration {
                            version: 2,
                            description: "Drop orphan shortcut_setting table, add normalized shortcut_binding table",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 删除 v1 中定义但从未使用的孤儿表（列定义非法且职责被 settings 表取代）
DROP TABLE IF EXISTS shortcut_setting;

-- 规范化快捷键绑定表，与通用 settings KV 解耦，便于未来扩展（多套方案/分组/用户维度）
CREATE TABLE IF NOT EXISTS shortcut_binding
(
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    shortcut_id   TEXT NOT NULL UNIQUE,
    key           TEXT NOT NULL,
    scope         TEXT NOT NULL CHECK (scope IN ('global', 'local')),
    description   TEXT,
    created_at    TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_shortcut_scope ON shortcut_binding (scope);
                            "#
                        },
                        Migration {
                            version: 3,
                            description: "Add type column to clipboard, restrict FTS to text only",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 新增 type 列，区分文本(text)与图片(image)
ALTER TABLE clipboard ADD COLUMN type TEXT DEFAULT 'text'
    CHECK (type IN ('text', 'image'));

-- 图片不进全文索引：删除并重建触发器，仅当 type='text' 时同步 FTS
DROP TRIGGER IF EXISTS clipboard_after_insert;
DROP TRIGGER IF EXISTS clipboard_after_update;
DROP TRIGGER IF EXISTS clipboard_after_delete;

CREATE TRIGGER IF NOT EXISTS clipboard_after_insert
    AFTER INSERT
    ON clipboard
BEGIN
    INSERT INTO clipboard_fts (rowid, content)
    SELECT new.id, new.content WHERE new.type = 'text';
END;

CREATE TRIGGER IF NOT EXISTS clipboard_after_update
    AFTER UPDATE
    ON clipboard
BEGIN
    DELETE FROM clipboard_fts WHERE rowid = old.id;
    INSERT INTO clipboard_fts (rowid, content)
    SELECT new.id, new.content WHERE new.type = 'text';
END;

CREATE TRIGGER IF NOT EXISTS clipboard_after_delete
    AFTER DELETE
    ON clipboard
BEGIN
    DELETE FROM clipboard_fts WHERE rowid = old.id;
END;

-- 重建 FTS：清除历史数据中的图片 base64（如有），仅保留文本
INSERT INTO clipboard_fts (clipboard_fts) VALUES ('rebuild');
                            "#
                        },
                        Migration {
                            version: 4,
                            description: "Create pinned_clip table for quick clipboard (frequently used) items",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 常用剪贴（快捷功能）表：可排序、可编辑；文本可改内容，图片仅支持替换
CREATE TABLE IF NOT EXISTS pinned_clip
(
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    content     TEXT NOT NULL,
    type        TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'image')),
    name        TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pinned_sort ON pinned_clip (sort_order);
                            "#
                        },
                        Migration {
                            version: 5,
                            description: "Add source and pinned_at columns to pinned_clip",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 来源应用（从剪贴板添加时带入；手动新增可为空）
ALTER TABLE pinned_clip ADD COLUMN source TEXT;
-- 置顶时间（置顶后按此排序置顶优先；为空表示未置顶）
ALTER TABLE pinned_clip ADD COLUMN pinned_at TEXT;
                            "#
                        },
                        Migration {
                            version: 6,
                            description: "Create daily_stat table for permanent usage statistics",
                            kind: MigrationKind::Up,
                            sql: r#"
CREATE TABLE IF NOT EXISTS daily_stat
(
    stat_date       TEXT PRIMARY KEY,             -- 统计日期 YYYY-MM-DD（本地时区），一行一天
    clip_text       INTEGER NOT NULL DEFAULT 0,  -- 新增文本剪贴数
    clip_image      INTEGER NOT NULL DEFAULT 0,  -- 新增图片剪贴数
    clip_use        INTEGER NOT NULL DEFAULT 0,  -- 粘贴使用次数（Enter / Ctrl+数字）
    clip_chars      INTEGER NOT NULL DEFAULT 0,  -- 复制字符总量（文本剪贴时累加 content.length）
    todo_added      INTEGER NOT NULL DEFAULT 0,  -- 待办新增数
    todo_completed  INTEGER NOT NULL DEFAULT 0,  -- 待办完成数
    todo_deleted    INTEGER NOT NULL DEFAULT 0,  -- 待办删除数
    todo_chars      INTEGER NOT NULL DEFAULT 0,  -- 待办内容量（新建时累加标题+描述字符数）
    note_added      INTEGER NOT NULL DEFAULT 0,  -- 便签新增数
    note_deleted    INTEGER NOT NULL DEFAULT 0,  -- 便签删除数
    favorite_toggle INTEGER NOT NULL DEFAULT 0,  -- 收藏切换次数
    usage_seconds   INTEGER NOT NULL DEFAULT 0,  -- 当日窗口可见+聚焦时长（秒）
    shortcut_count  INTEGER NOT NULL DEFAULT 0,  -- 快捷键使用次数
    tab_clip        INTEGER NOT NULL DEFAULT 0,  -- 剪贴板 Tab 访问次数
    tab_todo        INTEGER NOT NULL DEFAULT 0,  -- 待办 Tab 访问次数
    tab_note        INTEGER NOT NULL DEFAULT 0,  -- 便签 Tab 访问次数
    tab_pinned      INTEGER NOT NULL DEFAULT 0,  -- 常用剪贴板 Tab 访问次数
    tab_setting     INTEGER NOT NULL DEFAULT 0,  -- 设置 Tab 访问次数
    tab_statistics  INTEGER NOT NULL DEFAULT 0,  -- 统计 Tab 访问次数
    active_dawn     INTEGER NOT NULL DEFAULT 0,  -- 清晨 05:00-08:59 操作次数
    active_day      INTEGER NOT NULL DEFAULT 0,  -- 白天 09:00-17:59 操作次数
    active_evening  INTEGER NOT NULL DEFAULT 0,  -- 晚间 18:00-22:59 操作次数
    active_night    INTEGER NOT NULL DEFAULT 0   -- 深夜 23:00-04:59 操作次数
);
                            "#
                        },
                        Migration {
                            version: 7,
                            description: "No-op: todo_chars already covered by v6 daily_stat DDL (legacy duplicate-column fix)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 历史遗留修复：v6 的 daily_stat 建表 DDL 已包含 todo_chars 列，本迁移原为
-- ALTER TABLE daily_stat ADD COLUMN todo_chars —— 在全新库上必报 duplicate column，
-- 导致整条迁移链在 v7 中断（v8+ 全部缺失，所有 INSERT 语句报 no such column，
-- 表现为新用户全部新建功能不可用）。
-- 现网无任何数据库成功应用过本版本（迁移链从未跑通 v7），改写本版本文本不影响
-- 任何存量库的 checksum 校验；存量库的 daily_stat 已含 todo_chars，无需任何动作。
SELECT 1;
                            "#
                        },
                        Migration {
                            version: 8,
                            description: "Add todo remind_mode/remind_at columns for smart due-time reminders",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 待办提醒：remind_mode = smart(智能默认)/off(不提醒)/custom(自定义)；NULL 视为 smart
-- remind_at = 自定义提醒时刻（本地 ISO YYYY-MM-DDTHH:mm，与 dueDate 同格式）
ALTER TABLE todo ADD COLUMN remind_mode TEXT;
ALTER TABLE todo ADD COLUMN remind_at TEXT;
-- 提醒触发次数统计
ALTER TABLE daily_stat ADD COLUMN todo_reminded INTEGER NOT NULL DEFAULT 0;
                            "#
                        },
                        Migration {
                            version: 9,
                            description: "Add todo priority_level (0-255) and migrate legacy priority tiers",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 数值化优先级：0-255，越大越优先；旧三档文本映射为 0/127/255
ALTER TABLE todo ADD COLUMN priority_level INTEGER;
UPDATE todo SET priority_level = CASE priority WHEN 'low' THEN 0 WHEN 'medium' THEN 127 WHEN 'high' THEN 255 ELSE 127 END;
                            "#
                        },
                        Migration {
                            version: 10,
                            description: "Add todo remind_rules JSON column for multiple custom reminder alarms",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 自定义提醒闹钟列表（JSON）：[{id,kind:'percent'|'offset'|'at',value}]
ALTER TABLE todo ADD COLUMN remind_rules TEXT;
                            "#
                        },
                        Migration {
                            version: 11,
                            description: "Drop write-only FTS index and triggers (search uses LIKE; FTS only added write overhead)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 全文索引自创建以来从未被任何查询使用（前端搜索走 LIKE），
-- 每次剪贴板写入却要维护 1-3 次索引写，属于纯开销；删除触发器与索引表。
DROP TRIGGER IF EXISTS clipboard_after_insert;
DROP TRIGGER IF EXISTS clipboard_after_update;
DROP TRIGGER IF EXISTS clipboard_after_delete;
DROP TABLE IF EXISTS clipboard_fts;
                            "#
                        },
                        Migration {
                            version: 12,
                            description: "Add updated_at index for main clipboard list ordering",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 主列表与裁剪查询均按 updated_at 排序（ORDER BY updated_at DESC/ASC），
-- 原 idx_timestamp 建在 created_at 上用不上，补齐对应索引。
CREATE INDEX IF NOT EXISTS idx_clip_updated ON clipboard (updated_at DESC);
                            "#
                        },
                        Migration {
                            version: 13,
                            description: "Drop unused pinned_clip sort_order index (sorting uses pinned_at/created_at)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- sort_order 恒为 0，实际排序用 pinned_at/created_at，该索引无任何查询可用。
DROP INDEX IF EXISTS idx_pinned_sort;
                            "#
                        },
                        Migration {
                            version: 14,
                            description: "Fix color_scheme seed default to 'system' and correct its description",
                            kind: MigrationKind::Up,
                            sql: r#"
-- v1 误将 color_scheme 播种为 'light'（description 是复制的"最大保存数量"），
-- 与代码中"跟随系统（system）"的文档化默认值冲突，导致跟随系统永不生效；一次性纠正。
UPDATE settings SET value = 'system', description = '配色模式' WHERE key = 'color_scheme' AND value = 'light';
                            "#
                        },
                        Migration {
                            version: 15,
                            description: "Create app_usage table for per-application desktop usage tracking; add appUsage tab stat column",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 桌面应用使用时长：按天×应用累计（前台窗口维度；总量与活跃量分列，挂机 = 总 - 活跃）
CREATE TABLE IF NOT EXISTS app_usage
(
    stat_date      TEXT NOT NULL,               -- 统计日期 YYYY-MM-DD（本地时区）
    app_name       TEXT NOT NULL,               -- 应用标识（Windows/Linux 进程名、macOS 应用名）
    usage_seconds  INTEGER NOT NULL DEFAULT 0,  -- 前台总时长（秒，含挂机）
    active_seconds INTEGER NOT NULL DEFAULT 0,  -- 活跃时长（秒，键鼠无输入>5分钟的部分不计入）
    PRIMARY KEY (stat_date, app_name)
);

-- 新导航 Tab「应用时长」的访问统计列
ALTER TABLE daily_stat ADD COLUMN tab_app_usage INTEGER NOT NULL DEFAULT 0;
                            "#
                        },
                        Migration {
                            version: 16,
                            description: "Create app_icons table to persist extracted application icons",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 应用图标缓存（PNG data URL）：Rust 侧采样时提取，前端随拉取持久化，跨会话复用
CREATE TABLE IF NOT EXISTS app_icons
(
    app_name TEXT PRIMARY KEY,
    icon     TEXT NOT NULL
);
                            "#
                        },
                        Migration {
                            version: 17,
                            description: "Create smart-clip rule and template tables",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 智能剪贴板：clip 分词/复制规则（separator 分隔符拆分 / regex 正则提取）
CREATE TABLE IF NOT EXISTS clip_rules
(
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL CHECK (type IN ('separator', 'regex')),
    pattern    TEXT NOT NULL,
    priority   INTEGER NOT NULL DEFAULT 0,
    enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 智能剪贴板：片段重组/加工模板（body 支持占位符，见 smart-clip/template.ts）
CREATE TABLE IF NOT EXISTS clip_templates
(
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    body       TEXT NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
                            "#
                        },
                        Migration {
                            version: 18,
                            description: "Extend clipboard with rich-text column, relax type CHECK; add pinned_clip tags",
                            kind: MigrationKind::Up,
                            sql: r#"
-- clipboard.type 在 v3 定义时带 CHECK (type IN ('text','image')) 约束，无法直接存
-- 富文本(html)/文件(files)类型；SQLite 不支持 DROP CONSTRAINT，按标准流程重建表放宽约束，
-- 同时补齐富文本列（与前端 ensureFeatureColumns 兜底逻辑同 DDL）。
CREATE TABLE clipboard_v18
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
    -- 富文本正文（HTML）：仅 html 类型条目有值，content 保持纯文本语义（搜索/岛显示/合并复制）
    html_content TEXT
);

INSERT INTO clipboard_v18
    (id, content, created_at, source, is_favorite, category, count, updated_at, type, source_app, qr_text, html_content)
SELECT
    id, content, created_at, source, is_favorite, category, count, updated_at, type, NULL, NULL, NULL
FROM clipboard;
-- 注意：这里不能 SELECT source_app / qr_text —— 迁移链历史上从未在任何真实库上跑过
-- v7+（v7 duplicate column 中断），现存库的 clipboard 均无这两列，硬引用会使 v18 本身
-- 失败（全新用户报错根因之一）。NULL 化无数据可丢：qr_text 由前端首次可见时惰性补扫
-- 自愈（decodeQrText），source_app 为展示性元数据。

DROP TABLE clipboard;
ALTER TABLE clipboard_v18 RENAME TO clipboard;

-- 表重建后原索引随旧表删除，按既有定义重建
CREATE INDEX IF NOT EXISTS idx_timestamp ON clipboard (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_source ON clipboard (source);
CREATE INDEX IF NOT EXISTS idx_favorite ON clipboard (is_favorite);
CREATE INDEX IF NOT EXISTS idx_clip_updated ON clipboard (updated_at DESC);

-- AUTOINCREMENT 序列校正：显式 id 复制后 sqlite_sequence 应已同步，此处兜底（无行时为 no-op）
UPDATE sqlite_sequence SET seq = (SELECT MAX(id) FROM clipboard) WHERE name = 'clipboard';

-- 常用剪贴板：条目标签（tags 存 JSON 字符串数组，应用层解析）
ALTER TABLE pinned_clip ADD COLUMN tags TEXT;
                            "#
                        },
                        Migration {
                            version: 19,
                            description: "Extend todo with recurrence/subtask/tags/sort/trash/links columns",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 待办功能扩展六列（与前端 ensureFeatureColumns 兜底同 DDL）：
-- 循环规则（JSON：{freq,interval,weekdays?,monthDay?,from}）；NULL = 不循环，子任务不参与
ALTER TABLE todo ADD COLUMN recurrence TEXT;
-- 子任务父任务 id（单层嵌套）；NULL = 顶级任务
ALTER TABLE todo ADD COLUMN parent_id TEXT;
-- 标签（JSON 字符串数组，应用层解析；'' = 无标签）
ALTER TABLE todo ADD COLUMN tags TEXT;
-- 兄弟作用域手动排序号（越大越靠后；未设置 0 时排序按创建时间兜底）
ALTER TABLE todo ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
-- 软删时间戳（毫秒文本）；NULL = 未删除，删除任务先进回收站
ALTER TABLE todo ADD COLUMN deleted_at TEXT;
-- 链接/附件条目（JSON 数组 [{title,url}]；v1 仅链接）
ALTER TABLE todo ADD COLUMN links TEXT;

CREATE INDEX IF NOT EXISTS idx_todo_parent ON todo (parent_id);
CREATE INDEX IF NOT EXISTS idx_todo_deleted ON todo (deleted_at);
                            "#
                        },
                        Migration {
                            version: 20,
                            description: "Extend note with pinned/tags/trash/remind columns",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 便签功能扩展四列（与前端 ensureNoteFeatureColumns 兜底同 DDL）：
-- 置顶标记：1 = 置顶（置顶区优先展示，不受排序影响）
ALTER TABLE note ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
-- 标签（JSON 字符串数组，应用层解析；'' = 无标签）
ALTER TABLE note ADD COLUMN tags TEXT;
-- 软删时间戳（毫秒文本）；NULL = 未删除，删除便签先进回收站
ALTER TABLE note ADD COLUMN deleted_at TEXT;
-- 提醒时刻（ISO 文本）；NULL = 无提醒
ALTER TABLE note ADD COLUMN remind_at TEXT;

CREATE INDEX IF NOT EXISTS idx_note_deleted ON note (deleted_at);
                            "#
                        },
                        Migration {
                            version: 21,
                            description: "Add note sort_order for manual drag ordering",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 手动排序序号（拖动重排持久化；应用层按 updated/created/color 排序时忽略此列）。
-- 存量便签统一 0，首次进入手动排序时按当前可视顺序整列回填。
ALTER TABLE note ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
                            "#
                        },
                        Migration {
                            version: 22,
                            description: "Add calendar tab stat column to daily_stat",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 新导航 Tab「日历」的访问统计列（与 v15 的 tab_app_usage 同模式）
ALTER TABLE daily_stat ADD COLUMN tab_calendar INTEGER NOT NULL DEFAULT 0;
                            "#
                        },
                        Migration {
                            version: 23,
                            description: "Add screenshot stat column to daily_stat",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 截图（snip）成功次数：独立于 clip_image 的截图动作计数（.docs/screenshot-spec.md P1-T5）
ALTER TABLE daily_stat ADD COLUMN clip_screenshot INTEGER NOT NULL DEFAULT 0;
                            "#
                        },
                        Migration {
                            version: 24,
                            description: "Create pinned_groups and add pinned_clip.group_id",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 常用剪贴分组：分组独立存放常用剪贴内容，可重命名 / 排序 / 删除；默认提供一个主分组。
-- description 列直接并入建表 DDL（原 v25 单独 ALTER——前端兜底建的表已含该列会报
-- duplicate column；本链从未在真实库上跑过 v24+，并入无 checksum 风险）
CREATE TABLE IF NOT EXISTS pinned_groups
(
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 初始默认分组（幂等：仅当表内无任何分组时插入）
INSERT INTO pinned_groups (name, sort_order, is_default)
SELECT '主分组', 0, 1
WHERE NOT EXISTS (SELECT 1 FROM pinned_groups);

-- 条目归属：存量数据统一归入默认分组 1
ALTER TABLE pinned_clip ADD COLUMN group_id INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_pinned_group ON pinned_clip (group_id, sort_order);
                            "#
                        },
                        Migration {
                            version: 25,
                            description: "No-op: pinned_groups.description already covered by v24 DDL (legacy duplicate-column fix)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 历史遗留修复：description 列已并入 v24 建表 DDL（原 ALTER 在前端兜底已建表的
-- 库上报 duplicate column；该链版本从未在真实库上应用过，改写无 checksum 风险）。
SELECT 1;
                            "#
                        },
                        Migration {
                            version: 26,
                            description: "Add composite index for clipboard list ordering (updated_at DESC, id DESC)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 列表查询按 ORDER BY updated_at DESC, id DESC 排序：单列 idx_clip_updated 无法
-- 覆盖 id 次序，SQLite 需对 SELECT *（含 html_content 长文本列）做临时 B-tree
-- 全量排序——10 万行压测深分页单次查询尾部 600ms+。复合索引直接按索引序输出，
-- 消除排序步骤（现有 idx_clip_updated 保留：部分查询仅按 updated_at 过滤仍可用）
CREATE INDEX IF NOT EXISTS idx_clip_updated_id ON clipboard (updated_at DESC, id DESC);
                            "#
                        },
                        Migration {
                            version: 27,
                            description: "Add daily_stat.clip_cut / ai_analysis columns (lost in historical refactor, stats page queried them)",
                            kind: MigrationKind::Up,
                            sql: r#"
-- 历史丢失列修复：statsService / StatsPage / useCopyIsland 统计维度声明了
-- clip_cut（剪切成功次数）与 ai_analysis（AI 分析次数），.docs/database.md 亦标注
-- 「Rust 侧迁移补齐」，但迁移链自 bf50cbc 模块化重构以来从未包含对应迁移——
-- 全新库统计页加载即报 no such column: clip_cut。此处补齐（列默认 0，存量数据无感）。
ALTER TABLE daily_stat ADD COLUMN clip_cut INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_stat ADD COLUMN ai_analysis INTEGER NOT NULL DEFAULT 0;
                            "#
                        }
    ]
}
