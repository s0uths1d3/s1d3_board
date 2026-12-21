import { describe, expect, it, vi } from 'vitest';
import { connWith, stubDb, type RecordedCall } from '../repositories/__tests__/helpers';

// runDatabaseMigrations 为进程级 once 守卫：各场景经 resetModules 取全新模块状态独立执行
async function freshRun(db: Parameters<typeof connWith>[0]) {
    vi.resetModules();
    const { runDatabaseMigrations } = await import('../migrator');
    const conn = await connWith(db);
    await runDatabaseMigrations(conn);
}

describe('migrator', () => {
    it('标准结构兜底建表 + 默认分组播种，且进程内幂等 once', async () => {
        const { db, executes } = stubDb();
        vi.resetModules();
        const { runDatabaseMigrations } = await import('../migrator');
        const conn = await connWith(db);

        await runDatabaseMigrations(conn);

        // 全部为幂等建表（IF NOT EXISTS），覆盖核心业务表
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS clipboard') && c.sql.includes('html_content'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS app_usage'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS clip_templates'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS clip_habits'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS island_history'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS note'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS pinned_groups'))).toBe(true);
        // 索引兜底 + 默认分组播种
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE INDEX IF NOT EXISTS idx_clip_updated'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes("INSERT INTO pinned_groups") && c.sql.includes('WHERE NOT EXISTS'))).toBe(true);

        // 不再兼容旧数据：无重建 / 无 PRAGMA 探测 / 无遗留备份与图片迁移
        expect(executes.some((c: RecordedCall) => c.sql.includes('DROP TABLE'))).toBe(false);
        expect(executes.some((c: RecordedCall) => c.sql.includes('PRAGMA'))).toBe(false);
        expect(executes.some((c: RecordedCall) => c.sql.includes('clipboard_v18') || c.sql.includes('clipboard_fix') || c.sql.includes('clear_backup'))).toBe(false);
        // 唯一的表级 ALTER：v25 列兜底（旧可执行文件迁移链停更时补 description 列）
        expect(executes.some((c: RecordedCall) => c.sql.includes("ALTER TABLE pinned_groups ADD COLUMN description"))).toBe(true);
        // 存量卡点库补列（v7+ 缺失列，duplicate column 吞错）：覆盖 v18/v19/v20 等关键列
        expect(executes.some((c: RecordedCall) => c.sql.includes("ALTER TABLE clipboard ADD COLUMN source_app"))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes("ALTER TABLE clipboard ADD COLUMN html_content"))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes("ALTER TABLE todo ADD COLUMN priority_level"))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes("ALTER TABLE daily_stat ADD COLUMN clip_screenshot"))).toBe(true);

        // 幂等 once：第二次调用不重复执行
        const firstCount = executes.length;
        await runDatabaseMigrations(conn);
        expect(executes.length).toBe(firstCount);
    });

    it('单表建表失败不阻断其余表与播种', async () => {
        const { db, executes } = stubDb();
        // 让第一条（clipboard）建表失败：直接覆写 execute 对特定 SQL 抛错
        const origExecute = db.execute as unknown as (sql: string) => Promise<unknown>;
        (db as { execute: unknown }).execute = async (sql: string) => {
            if (sql.includes('CREATE TABLE IF NOT EXISTS clipboard')) throw new Error('boom');
            return origExecute(sql);
        };

        await freshRun(db);

        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS app_usage'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes('CREATE TABLE IF NOT EXISTS note'))).toBe(true);
        expect(executes.some((c: RecordedCall) => c.sql.includes("INSERT INTO pinned_groups"))).toBe(true);
    });
});
