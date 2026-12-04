import type { DatabaseConnection } from '../connection';
import type { PinnedClip, PinnedGroup } from '../../../entities';
import { withPage, type PageQuery } from '../sql';

/**
 * 常用剪贴领域仓储（pinned_clip）。
 * 自 dbService 原样平移，SQL 逐字保留。
 */
export interface PinnedClipRepository {
    /** 获取常用剪贴列表（不限量，可无限存储；传 page 时按流式分页返回）。
     *  排序：手动顺序优先（拖拽重排回填 sort_order ≥ 1），未排序存量（0）按时间倒序续接在后。
     *  groupId > 0 只返回该分组（分组间互不干扰）；缺省/0 = 全部分组。 */
    fetchPinnedClips(page?: PageQuery, groupId?: number): Promise<PinnedClip[]>;
    /** 获取单个常用剪贴项 */
    fetchPinnedClip(id: number): Promise<PinnedClip | undefined>;
    /** 新增常用剪贴项（最新一条排最前）。常用剪贴不限量存储：不会自动裁剪旧数据。 */
    insertPinnedClip(content: string, type: 'text' | 'image', name?: string, source?: string, groupId?: number): Promise<void>;
    /** 判断常用剪贴中是否已存在相同内容（按 content + type 去重，范围限定同一分组）。 */
    isPinnedContentExist(content: string, type: 'text' | 'image', groupId?: number): Promise<boolean>;
    /**
     * 更新常用剪贴项（文本可改内容；图片替换传新 base64；name 可编辑）。
     * tags：条目标签数组（JSON 字符串落 tags 列，null/undefined 清空或不变——
     * 见实现：tags 传 undefined 保持原值，null 或数组则覆盖）。
     */
    updatePinnedClip(id: number, content: string, name: string, type: 'text' | 'image',
        tags?: string[] | null): Promise<void>;
    /** 置顶/取消置顶常用剪贴项（置顶后排序优先；pinned=false 取消置顶） */
    pinPinnedClip(id: number, pinned: boolean): Promise<void>;
    /** 批量回填手动顺序（拖拽重排落位）：单条 CASE WHEN 原子更新，只动 sort_order */
    updatePinnedClipSortOrder(items: Array<{ id: number; sortOrder: number }>): Promise<void>;
    /** 删除单条常用剪贴项（仅从常用剪贴移除，不影响剪贴板主列表原条目） */
    deletePinnedClip(id: number): Promise<void>;
    /** 移动单条常用剪贴项到指定分组（拖拽跨组移动落位；只动 group_id） */
    movePinnedClipToGroup(id: number, groupId: number): Promise<void>;

    // ===== 分组管理（pinned_groups）=====

    /** 分组列表（按 sort_order 升序，含各组条目数 count 与可选描述 description） */
    listPinnedGroups(): Promise<PinnedGroup[]>;
    /** 新建分组（追加到末尾，可选描述），返回新建行 */
    createPinnedGroup(name: string, description?: string): Promise<PinnedGroup>;
    /** 重命名分组（可同时更新可选描述；description 缺省时清空为空串由调用方传入原值保持） */
    renamePinnedGroup(id: number, name: string, description?: string): Promise<void>;
    /** 按传入 id 顺序整体回写 sort_order */
    reorderPinnedGroups(orderedIds: number[]): Promise<void>;
    /**
     * 删除分组（调用方保证至少保留一个分组）：
     * - mode='move'：组内条目迁移到 targetId（归为未排序，按时间续接）；
     * - mode='delete'：组内条目全部删除。
     * 删除默认分组时，自动把剩余分组中排序最前的一组提升为默认。
     */
    deletePinnedGroup(id: number, mode: 'move' | 'delete', targetId?: number): Promise<void>;
}

export function createPinnedClipRepository({ conn }: { conn: DatabaseConnection }): PinnedClipRepository {
    return {
        async fetchPinnedClips(page?: PageQuery, groupId?: number): Promise<PinnedClip[]> {
            const db = await conn.ready();
            const scoped = Number.isFinite(groupId) && (groupId ?? 0) > 0;
            // 手动顺序：sort_order ≥ 1 的已排序项在前（0 保留为「未排序」标记），
            // 未排序存量按时间倒序续接在后——与流式分页天然契合（重排只回填已加载范围）
            const baseSql =
                "SELECT * FROM pinned_clip " +
                (scoped ? "WHERE group_id = $1 " : '') +
                "ORDER BY " +
                "CASE WHEN sort_order > 0 THEN 0 ELSE 1 END, " +
                "CASE WHEN sort_order > 0 THEN sort_order ELSE 0 END, " +
                "created_at DESC, id DESC";
            const baseParams: unknown[] = scoped ? [groupId] : [];
            if (page) {
                const { sql, params } = withPage(page, baseParams);
                return await db.select(baseSql + sql, params) as PinnedClip[];
            }
            return await db.select(baseSql, baseParams) as PinnedClip[];
        },

        async fetchPinnedClip(id: number): Promise<PinnedClip | undefined> {
            const db = await conn.ready();
            const rows = await db.select("SELECT * FROM pinned_clip WHERE id = $1", [id]) as PinnedClip[];
            return rows[0];
        },

        async insertPinnedClip(content: string, type: 'text' | 'image', name?: string, source?: string, groupId?: number): Promise<void> {
            const db = await conn.ready();
            const now = Math.floor(Date.now());
            const gid = Number.isFinite(groupId) && (groupId ?? 0) > 0 ? groupId : 1;
            await db.execute(
                "INSERT INTO pinned_clip (content, type, name, source, sort_order, created_at, updated_at, group_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
                [content, type, name || '', source || '', 0, now, now, gid]
            );
        },

        async isPinnedContentExist(content: string, type: 'text' | 'image', groupId?: number): Promise<boolean> {
            const db = await conn.ready();
            const gid = Number.isFinite(groupId) && (groupId ?? 0) > 0 ? groupId : 1;
            const rows = await db.select(
                "SELECT id FROM pinned_clip WHERE content = $1 AND type = $2 AND group_id = $3 LIMIT 1",
                [content, type, gid]
            ) as { id: number }[];
            return rows.length > 0;
        },

        /**
         * 更新常用剪贴项（文本可改内容；图片替换传新 base64；name 可编辑）。
         * tags 可选字段：undefined = 不变（兼容既有调用方），null/'' = 清空，
         * 有值 = 覆盖（tags 数组序列化为 JSON 字符串落 tags 列）。
         */
        async updatePinnedClip(id: number, content: string, name: string, type: 'text' | 'image',
            tags?: string[] | null): Promise<void> {
            const db = await conn.ready();
            const now = Math.floor(Date.now());
            const sets = ["content = $2", "name = $3", "type = $4", "updated_at = $5"];
            const params: any[] = [id, content, name, type, now];
            let idx = 5;
            if (tags !== undefined) {
                idx += 1;
                sets.push(`tags = $${idx}`);
                params.push(tags === null ? '' : JSON.stringify(tags));
            }
            await db.execute(`UPDATE pinned_clip SET ${sets.join(', ')} WHERE id = $1`, params);
        },

        async pinPinnedClip(id: number, pinned: boolean): Promise<void> {
            const db = await conn.ready();
            const now = Math.floor(Date.now());
            await db.execute(
                "UPDATE pinned_clip SET pinned_at = $2, updated_at = $3 WHERE id = $1",
                [id, pinned ? now : '', now]
            );
        },

        /** 批量回填手动顺序（拖拽重排落位）：单条 CASE WHEN 批量 UPDATE（原子落位，
         *  只动 sort_order 不触碰 created_at/updated_at——时间兜底序与轮询签名不受影响） */
        async updatePinnedClipSortOrder(items: Array<{ id: number; sortOrder: number }>): Promise<void> {
            if (items.length === 0) return;
            const db = await conn.ready();
            const cases = items.map((it, i) => `WHEN $${i + 1} THEN $${items.length + i + 1}`).join(' ');
            const inList = items.map((_, i) => `$${i + 1}`).join(', ');
            const params = [...items.map(it => it.id), ...items.map(it => it.sortOrder)];
            await db.execute(`UPDATE pinned_clip SET sort_order = CASE id ${cases} END WHERE id IN (${inList})`, params);
        },

        async deletePinnedClip(id: number): Promise<void> {
            const db = await conn.ready();
            await db.execute("DELETE FROM pinned_clip WHERE id = $1", [id]);
        },

        async movePinnedClipToGroup(id: number, groupId: number): Promise<void> {
            const db = await conn.ready();
            await db.execute(
                "UPDATE pinned_clip SET group_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [id, groupId]
            );
        },

        // ===== 分组管理（pinned_groups）=====

        async listPinnedGroups(): Promise<PinnedGroup[]> {
            const db = await conn.ready();
            return await db.select<PinnedGroup[]>(
                `SELECT g.id, g.name, g.description, g.sort_order, g.is_default, g.created_at, g.updated_at,
                        COUNT(p.id) AS count
                 FROM pinned_groups g
                 LEFT JOIN pinned_clip p ON p.group_id = g.id
                 GROUP BY g.id
                 ORDER BY g.sort_order ASC, g.id ASC`
            );
        },

        async createPinnedGroup(name: string, description?: string): Promise<PinnedGroup> {
            const trimmed = (name ?? '').trim();
            if (!trimmed) throw new Error('group name required');
            const desc = (description ?? '').trim();
            const db = await conn.ready();
            const rows = await db.select<{ next: number }[]>(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM pinned_groups"
            );
            const sortOrder = Number(rows?.[0]?.next ?? 0);
            const res = await db.execute(
                "INSERT INTO pinned_groups (name, description, sort_order, is_default) VALUES ($1, $2, $3, 0)",
                [trimmed, desc, sortOrder]
            );
            return {
                id: Number((res as { lastInsertId?: number | bigint })?.lastInsertId ?? 0),
                name: trimmed,
                description: desc,
                sort_order: sortOrder,
                is_default: 0,
                count: 0,
            };
        },

        async renamePinnedGroup(id: number, name: string, description?: string): Promise<void> {
            const trimmed = (name ?? '').trim();
            if (!trimmed) throw new Error('group name required');
            const desc = (description ?? '').trim();
            const db = await conn.ready();
            await db.execute(
                "UPDATE pinned_groups SET name = $2, description = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [id, trimmed, desc]
            );
        },

        async reorderPinnedGroups(orderedIds: number[]): Promise<void> {
            const db = await conn.ready();
            for (let i = 0; i < orderedIds.length; i++) {
                await db.execute(
                    "UPDATE pinned_groups SET sort_order = $2 WHERE id = $1",
                    [orderedIds[i], i]
                );
            }
        },

        async deletePinnedGroup(id: number, mode: 'move' | 'delete', targetId?: number): Promise<void> {
            const db = await conn.ready();
            const groups = await db.select<{ id: number; is_default: number }[]>(
                "SELECT id, is_default FROM pinned_groups ORDER BY sort_order ASC, id ASC"
            );
            if (groups.length <= 1) throw new Error('cannot delete the last group');
            const victim = groups.find((g) => g.id === id);
            if (!victim) return;

            if (mode === 'move') {
                if (!targetId || targetId === id || !groups.some((g) => g.id === targetId)) {
                    throw new Error('invalid target group');
                }
                // 迁移为未排序（sort_order=0），在目标组内按时间续接，避免与已有手动顺序冲突
                await db.execute(
                    "UPDATE pinned_clip SET group_id = $2, sort_order = 0 WHERE group_id = $1",
                    [id, targetId]
                );
            } else {
                await db.execute("DELETE FROM pinned_clip WHERE group_id = $1", [id]);
            }
            await db.execute("DELETE FROM pinned_groups WHERE id = $1", [id]);

            // 默认分组被删：把剩余分组中排序最前的一组提升为默认（始终有且仅有一个默认组）
            if (victim.is_default === 1) {
                const promote = groups.find((g) => g.id !== id);
                if (promote) {
                    await db.execute("UPDATE pinned_groups SET is_default = 1 WHERE id = $1", [promote.id]);
                }
            }
        },
    };
}
