import { describe, expect, it } from 'vitest';
import { createPinnedClipRepository } from '../pinnedClipRepository';
import { connWith, stubDb } from './helpers';

describe('pinnedClipRepository', () => {
    it('fetchPinnedClips：手动顺序优先 + 未排序存量时间兜底 + 分页参数化', async () => {
        const { db, selects } = stubDb(() => [{ id: 1, content: 'x', type: 'text' }]);
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        const rows = await repo.fetchPinnedClips({ offset: 40, limit: 20 });

        expect(rows).toHaveLength(1);
        const sql = selects.at(-1)?.sql ?? '';
        expect(sql).toContain("CASE WHEN sort_order > 0 THEN 0 ELSE 1 END");
        expect(sql).toContain('LIMIT $1 OFFSET $2');
        expect(selects.at(-1)?.params).toEqual([20, 40]);
    });

    it('updatePinnedClipSortOrder：单条 CASE WHEN 批量回填（空列表不执行）', async () => {
        const { db, executes } = stubDb();
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.updatePinnedClipSortOrder([]);
        expect(executes).toHaveLength(0);

        await repo.updatePinnedClipSortOrder([{ id: 7, sortOrder: 1 }, { id: 3, sortOrder: 2 }]);
        expect(executes[0]?.sql).toContain('UPDATE pinned_clip SET sort_order = CASE id WHEN $1 THEN $3 WHEN $2 THEN $4 END');
        expect(executes[0]?.sql).toContain('WHERE id IN ($1, $2)');
        expect(executes[0]?.params).toEqual([7, 3, 1, 2]);
    });

    it('fetchPinnedClips：传 groupId 时按分组过滤（分页参数顺延）', async () => {
        const { db, selects } = stubDb(() => []);
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.fetchPinnedClips({ offset: 0, limit: 20 }, 7);

        const sql = selects.at(-1)?.sql ?? '';
        expect(sql).toContain('WHERE group_id = $1');
        expect(sql).toContain('LIMIT $2 OFFSET $3');
        expect(selects.at(-1)?.params).toEqual([7, 20, 0]);
    });

    it('insertPinnedClip：name/source 缺省写空串，group_id 落当前分组', async () => {
        const { db, executes } = stubDb();
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.insertPinnedClip('hello', 'text', undefined, undefined, 3);

        expect(executes[0]?.sql).toContain('INSERT INTO pinned_clip (content, type, name, source, sort_order, created_at, updated_at, group_id)');
        expect(executes[0]?.params).toEqual(['hello', 'text', '', '', 0, expect.any(Number), expect.any(Number), 3]);
    });

    it('isPinnedContentExist：按 content + type + 分组查重', async () => {
        const hit = createPinnedClipRepository({ conn: await connWith(stubDb(() => [{ id: 1 }]).db) });
        expect(await hit.isPinnedContentExist('a', 'text', 2)).toBe(true);

        const miss = createPinnedClipRepository({ conn: await connWith(stubDb().db) });
        expect(await miss.isPinnedContentExist('a', 'text')).toBe(false);
    });

    it('pinPinnedClip：置顶写时间戳，取消置顶清空', async () => {
        const { db, executes } = stubDb();
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.pinPinnedClip(5, true);
        expect(executes[0]?.params).toEqual([5, expect.any(Number), expect.any(Number)]);

        await repo.pinPinnedClip(5, false);
        expect(executes[1]?.params).toEqual([5, '', expect.any(Number)]);
    });

    it('deletePinnedClip：仅删常用剪贴条目', async () => {
        const { db, executes } = stubDb();
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.deletePinnedClip(9);

        expect(executes[0]?.sql).toBe('DELETE FROM pinned_clip WHERE id = $1');
        expect(executes[0]?.params).toEqual([9]);
    });

    // ===== 分组管理 =====

    it('listPinnedGroups：左连接聚合各组条目数，按 sort_order 升序', async () => {
        const { db, selects } = stubDb(() => [
            { id: 1, name: '主分组', sort_order: 0, is_default: 1, count: 2 },
        ]);
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        const rows = await repo.listPinnedGroups();

        expect(rows[0]?.name).toBe('主分组');
        expect(selects.at(-1)?.sql).toContain('LEFT JOIN pinned_clip p ON p.group_id = g.id');
        expect(selects.at(-1)?.sql).toContain('ORDER BY g.sort_order ASC, g.id ASC');
    });

    it('createPinnedGroup：按最大 sort_order 追加（描述可选，缺省为空串）', async () => {
        const { db, executes } = stubDb((sql) => {
            if (sql.includes('MAX(sort_order)')) return [{ next: 5 }];
            return [];
        });
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        const created = await repo.createPinnedGroup(' 工作 ');

        expect(created).toMatchObject({ name: '工作', description: '', sort_order: 5, is_default: 0, count: 0 });
        expect(executes.find((c) => c.sql.includes('INSERT INTO pinned_groups'))?.params).toEqual(['工作', '', 5]);
    });

    it('deletePinnedGroup(move)：内容迁移到目标组并归为未排序，删除默认组时提升剩余分组', async () => {
        const { db, executes } = stubDb((sql) => {
            if (sql.includes('SELECT id, is_default FROM pinned_groups')) {
                return [{ id: 1, is_default: 1 }, { id: 2, is_default: 0 }];
            }
            return [];
        });
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.deletePinnedGroup(1, 'move', 2);

        const migrate = executes.find((c) => c.sql.includes('UPDATE pinned_clip SET group_id = $2'));
        expect(migrate?.params).toEqual([1, 2]);
        expect(executes.some((c) => c.sql === 'DELETE FROM pinned_groups WHERE id = $1')).toBe(true);
        expect(executes.some((c) => c.sql === 'UPDATE pinned_groups SET is_default = 1 WHERE id = $1' && (c.params as number[])[0] === 2)).toBe(true);
    });

    it('deletePinnedGroup(delete)：删除组内条目与分组；最后一个分组不可删', async () => {
        const { db, executes } = stubDb((sql) => {
            if (sql.includes('SELECT id, is_default FROM pinned_groups')) {
                return [{ id: 1, is_default: 1 }, { id: 2, is_default: 0 }];
            }
            return [];
        });
        const repo = createPinnedClipRepository({ conn: await connWith(db) });

        await repo.deletePinnedGroup(2, 'delete');
        expect(executes.some((c) => c.sql === 'DELETE FROM pinned_clip WHERE group_id = $1' && (c.params as number[])[0] === 2)).toBe(true);

        const single = createPinnedClipRepository({ conn: await connWith(stubDb((sql) => (
            sql.includes('SELECT id, is_default FROM pinned_groups') ? [{ id: 1, is_default: 1 }] : []
        )).db) });
        await expect(single.deletePinnedGroup(1, 'delete')).rejects.toThrow('cannot delete the last group');
    });
});
