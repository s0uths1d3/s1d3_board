import type { ClipboardData,Note,Todo,PinnedClip,ClipScheme, PinnedGroup } from "../entities";
import { appConnection } from "../core/db/appConnection";
import { runDatabaseMigrations } from "../core/db/migrator";
import { createSettingsRepository, type SettingsRepository } from "../core/db/repositories/settingsRepository";
import { createClipboardRepository, type ClipboardRepository, type ImageCleanupResult } from "../core/db/repositories/clipboardRepository";
import { createPinnedClipRepository, type PinnedClipRepository } from "../core/db/repositories/pinnedClipRepository";
import { createTodoRepository, type TodoRepository } from "../core/db/repositories/todoRepository";
import { createNoteRepository, type NoteRepository } from "../core/db/repositories/noteRepository";
import { createSchemeRepository, type SchemeRepository } from "../core/db/repositories/schemeRepository";
import { createIslandHistoryRepository, type IslandHistoryRepository } from "../core/db/repositories/islandHistoryRepository";
import { createBackupRepository, type BackupRepository } from "../core/db/repositories/backupRepository";
import { createDataTransferRepository, type DataTransferRepository, type DataBundle } from "../core/db/repositories/dataTransferRepository";
import type { PageQuery } from "../core/db/sql";
import statsService from "~/src/statistics/statsService";
import { startClipboardListener, suppressUseCountBump } from "../clipboard/clipboardListener";
import { getActivePinnedGroupId } from "../pinned/activeGroup";

/** 本地时区日期串 → 毫秒区间（end 开区间）：统计 UI 移除后由 chartMath 收拢为此局部实现 */
function dateRangeToMs(from: string, to: string): { startMs: number; endMs: number } {
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    const startMs = new Date(fy ?? 0, (fm ?? 1) - 1, fd ?? 1).getTime();
    const endMs = new Date(ty ?? 0, (tm ?? 1) - 1, (td ?? 1) + 1).getTime();
    return { startMs, endMs };
}

/**
 * 数据库服务门面：
 * 领域逻辑已拆分至 core/db/repositories/*（每领域一个仓储）与 core/db/migrator.ts，
 * 本文件只做**兼容门面**——对外公有方法签名逐一保留（27+ 处调用方零改动），内部一行委托；
 * 事件派发（island:copy 双派发去重 / smart-clip:copy 仅文本 / clipboard:changed）、
 * SQL（ON CONFLICT upsert、imgfile: 解析、500/批裁剪、NOT EXISTS 守卫、
 * source_app/qr_text 仅 INSERT 写入、islandImageContent 尾参）等隐式行为在仓储内逐字平移。
 */
export type { PageQuery } from "../core/db/sql";

class DatabaseService {
    private static instance: DatabaseService;
    private readonly settings: SettingsRepository;
    private readonly clipboard: ClipboardRepository;
    private readonly pinnedClip: PinnedClipRepository;
    private readonly todo: TodoRepository;
    private readonly note: NoteRepository;
    private readonly scheme: SchemeRepository;
    private readonly islandHistory: IslandHistoryRepository;
    private readonly backup: BackupRepository;
    private readonly dataTransfer: DataTransferRepository;

    private constructor() {
        // 仓储装配（组合根）：统一走 appConnection 单例（WAL/busy_timeout/quick_check/execWithRetry）；
        // 统计埋点与统计清空注入 statsService（服务层），设置 KV 注入设置仓储——仓储不反向依赖服务实现
        this.settings = createSettingsRepository({ conn: appConnection });
        this.clipboard = createClipboardRepository({
            conn: appConnection,
            getKeyValue: (key) => this.settings.getKeyValue(key),
            recordStats: (partial) => statsService.record(partial),
        });
        this.pinnedClip = createPinnedClipRepository({ conn: appConnection });
        this.todo = createTodoRepository({ conn: appConnection, recordStats: (partial) => statsService.record(partial) });
        this.note = createNoteRepository({ conn: appConnection, recordStats: (partial) => statsService.record(partial) });
        this.scheme = createSchemeRepository({ conn: appConnection });
        this.islandHistory = createIslandHistoryRepository({ conn: appConnection });
        this.backup = createBackupRepository({ conn: appConnection });
        this.dataTransfer = createDataTransferRepository({ conn: appConnection });
    }

    public static getInstance(): DatabaseService {
        if (!DatabaseService.instance) {
            DatabaseService.instance = new DatabaseService();
        }
        return DatabaseService.instance;
    }

    public async ensureDbInitialized() {
        await runDatabaseMigrations(appConnection);
    }

    /**
     * 启动剪贴板监听：监听管道职责归 clipboard 模块
     * （app/src/clipboard/clipboardListener.ts，经 modules/clipboard.module 的 start 调用）；
     * 门面保留方法签名转发，兼容直接调用方。
     */
    public async startClipboardListener() {
        await startClipboardListener();
    }

    /** 标记"即将由本应用粘贴流程写剪贴板"：与 suppressIslandCopy 同源时序，写入前调用 */
    public suppressUseCountBump(ms = 1200): void {
        suppressUseCountBump(ms);
    }

    public async decodeQrText(id: number, content: string): Promise<string | null> {
        return this.clipboard.decodeQrText(id, content);
    }

    public async fetchClipboardData(filter: any, page?: PageQuery): Promise<ClipboardData[]> {
        await this.ensureDbInitialized();
        return this.clipboard.fetchClipboardData(filter, page);
    }

    public async fetchClipboardSingleData(id: number): Promise<ClipboardData | undefined> {
        await this.ensureDbInitialized();
        return this.clipboard.fetchClipboardSingleData(id);
    }

    /** 最近 sinceMs 后落库图片条目的二维码文本（Ctrl+B 内容源；只读 qr_text，不解析原图） */
    public async fetchRecentImageQr(sinceMs: number): Promise<{ qrText: string | null } | null> {
        await this.ensureDbInitialized();
        return this.clipboard.fetchRecentImageQr(sinceMs);
    }

    /** 区间内复制来源应用 Top N（统计页"来源应用"榜；YYYY-MM-DD 闭区间，内部换算毫秒边界） */
    public async fetchSourceAppTop(from: string, to: string, limit = 5): Promise<{ app: string; cnt: number }[]> {
        await this.ensureDbInitialized();
        const { startMs, endMs } = dateRangeToMs(from, to);
        return this.clipboard.fetchSourceAppTop(startMs, endMs, limit);
    }

    /** 已记录条目的来源应用清单（全量去重 + 出现条数）：设置页"忽略来源应用"默认列表 */
    public async fetchDistinctSourceApps(): Promise<{ app: string; cnt: number }[]> {
        await this.ensureDbInitialized();
        return this.clipboard.fetchDistinctSourceApps();
    }

    /** 按保留天数过期清理（clip_retention_days，未配置=永久）：启动与设置变更时触发，返回删除条数 */
    public async purgeExpiredClips(): Promise<number> {
        await this.ensureDbInitialized();
        return this.clipboard.purgeExpiredClips();
    }

    /** 磁盘图片缓存清理（图片缓存上限可设置，默认 256MB；孤儿文件 + 不常用原图优先淘汰）。
     * 可撤回第一阶段：只删 DB 行（victim 行备份到 image_cleanup_backup），文件延迟到 finalizeImageCleanup 删除；
     * 返回清理结果：设置页手动「立即清理」按结果开启撤回窗口，启动/入库联动场景忽略返回值 */
    public async cleanupImageStorage(): Promise<ImageCleanupResult> {
        await this.ensureDbInitialized();
        return this.clipboard.cleanupImageStorage();
    }

    /** 撤回图片缓存清理：恢复被淘汰条目行 + 丢弃待删文件清单（文件窗口期内未删，无需恢复）。返回是否执行了撤回 */
    public async undoImageCleanup(): Promise<boolean> {
        await this.ensureDbInitialized();
        return this.clipboard.undoImageCleanup();
    }

    /** 图片缓存清理撤回窗口结束：删除待删文件（窗口内重新被引用的自动豁免）并丢弃备份表（幂等） */
    public async finalizeImageCleanup(): Promise<void> {
        await this.ensureDbInitialized();
        return this.clipboard.finalizeImageCleanup();
    }

    public async updateFavorite(id: number, value: number): Promise<void> {
        await this.ensureDbInitialized();
        return this.clipboard.updateFavorite(id, value);
    }

    public async increaseUseCount(id: number): Promise<void> {
        await this.ensureDbInitialized();
        return this.clipboard.increaseUseCount(id);
    }

    public async increaseUseCountByContent(content: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.clipboard.increaseUseCountByContent(content);
    }

    public async deleteClipboardData(id: number): Promise<void> {
        await this.ensureDbInitialized();
        return this.clipboard.deleteClipboardData(id);
    }

    // ===== 常用剪贴（pinned_clip）=====

    /** 常用剪贴列表：默认只取当前分组（分组间互不干扰） */
    public async fetchPinnedClips(page?: PageQuery): Promise<PinnedClip[]> {
        await this.ensureDbInitialized();
        return this.pinnedClip.fetchPinnedClips(page, getActivePinnedGroupId());
    }

    public async fetchPinnedClip(id: number): Promise<PinnedClip | undefined> {
        await this.ensureDbInitialized();
        return this.pinnedClip.fetchPinnedClip(id);
    }

    /** 新增常用剪贴：写入当前分组（Ctrl+U 添加/复制添加均落当前组） */
    public async insertPinnedClip(content: string, type: 'text' | 'image', name?: string, source?: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.insertPinnedClip(content, type, name, source, getActivePinnedGroupId());
    }

    /** 批量回填常用剪贴手动顺序（拖拽重排落位） */
    public async updatePinnedClipSortOrder(items: Array<{ id: number; sortOrder: number }>): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.updatePinnedClipSortOrder(items);
    }

    /** 内容查重：限定当前分组（不同分组可各自保留同一条内容） */
    public async isPinnedContentExist(content: string, type: 'text' | 'image'): Promise<boolean> {
        await this.ensureDbInitialized();
        return this.pinnedClip.isPinnedContentExist(content, type, getActivePinnedGroupId());
    }

    /** 更新常用剪贴项：tags 可选（undefined=不变，null/''=清空，tags 数组序列化 JSON） */
    public async updatePinnedClip(id: number, content: string, name: string, type: 'text' | 'image',
        tags?: string[] | null): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.updatePinnedClip(id, content, name, type, tags);
    }

    public async pinPinnedClip(id: number, pinned: boolean): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.pinPinnedClip(id, pinned);
    }

    public async deletePinnedClip(id: number): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.deletePinnedClip(id);
    }

    // ===== 常用剪贴分组 =====

    /** 分组列表（按 sort_order 升序，含各组条目数） */
    public async listPinnedGroups(): Promise<PinnedGroup[]> {
        await this.ensureDbInitialized();
        return this.pinnedClip.listPinnedGroups();
    }

    public async createPinnedGroup(name: string): Promise<PinnedGroup> {
        await this.ensureDbInitialized();
        return this.pinnedClip.createPinnedGroup(name);
    }

    public async renamePinnedGroup(id: number, name: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.renamePinnedGroup(id, name);
    }

    public async reorderPinnedGroups(orderedIds: number[]): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.reorderPinnedGroups(orderedIds);
    }

    /** 删除分组：move = 组内内容迁移到 targetId；delete = 内容一起删除 */
    public async deletePinnedGroup(id: number, mode: 'move' | 'delete', targetId?: number): Promise<void> {
        await this.ensureDbInitialized();
        return this.pinnedClip.deletePinnedGroup(id, mode, targetId);
    }

    /**
     * 清空业务数据（剪贴板 / 便签 / 待办）与统计数据（daily_stat），
     * 保留配置表（settings、shortcut_binding）与常用剪贴（pinned_clip）。
     * 统计清空钩子注入备份仓储，保持原调用顺序（业务表 → 统计 → 自增计数重置）。
     */
    public async clearDatabase(): Promise<void> {
        await this.ensureDbInitialized();
        return this.backup.clearDatabase(() => statsService.clearAll());
    }

    public async undoClearDatabase(): Promise<boolean> {
        await this.ensureDbInitialized();
        return this.backup.undoClearDatabase();
    }

    public async finalizeClear(): Promise<void> {
        await this.ensureDbInitialized();
        return this.backup.finalizeClear();
    }

    /**
     * 保存单个快捷键到 shortcut_binding 规范化表（按 shortcut_id upsert）
     */
    public async saveShortcutSetting(id: string, value: string, scope: string, title: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.settings.saveShortcutSetting(id, value, scope, title);
    }

    /** 加载已保存的快捷键配置（返回 { id, value }[]） */
    public async loadShortcutSettings(): Promise<{ id: string; value: string }[]> {
        await this.ensureDbInitialized();
        return this.settings.loadShortcutSettings();
    }

    public async setKeyValue(key : string,value: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.settings.setKeyValue(key, value);
    }

    public async getKeyValue(key:string): Promise<string> {
        await this.ensureDbInitialized();
        return this.settings.getKeyValue(key);
    }

    // ===================== 智能剪贴板：方案（smart-clip，设计文档 §4.3） =====================

    public async fetchClipSchemes(): Promise<ClipScheme[]> {
        await this.ensureDbInitialized();
        return this.scheme.fetchClipSchemes();
    }

    public async saveClipScheme(scheme: ClipScheme): Promise<void> {
        await this.ensureDbInitialized();
        return this.scheme.saveClipScheme(scheme);
    }

    public async deleteClipScheme(id: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.scheme.deleteClipScheme(id);
    }

    // ===================== 智能剪贴板：用户习惯记录 + AI 结果冷却缓存 =====================

    public async insertClipHabit(h: {
        contentHash: string;
        extractorId: string;
        action: 'paste' | 'pin';
        segmentText: string;
    }): Promise<void> {
        await this.ensureDbInitialized();
        return this.scheme.insertClipHabit(h);
    }

    /** 灵动岛历史：全部弹岛来源（复制/粘贴/AI/设置操作/第三方 API）汇聚写入，FIFO 保留最近 500 条 */
    public async insertIslandHistory(h: { kind: string; text: string }): Promise<void> {
        await this.ensureDbInitialized();
        return this.islandHistory.insertIslandHistory(h);
    }

    /** 灵动岛历史查询（GET /api/history 的数据源）：按时间倒序（最新在前） */
    public async getIslandHistory(
        limit = 500,
        filter?: { kind?: string; from?: number; to?: number },
    ): Promise<Array<{ id: number; kind: string; text: string; createdAt: number }>> {
        await this.ensureDbInitialized();
        return this.islandHistory.getIslandHistory(limit, filter);
    }

    /** 清空灵动岛历史 */
    public async clearIslandHistory(): Promise<void> {
        await this.ensureDbInitialized();
        return this.islandHistory.clearIslandHistory();
    }

    /** 偏好摘要：最近 100 次 paste 中，各提取器产出被粘贴的次数（降序 Top5） */
    public async fetchHabitDigest(): Promise<Array<{ extractorId: string; count: number }>> {
        await this.ensureDbInitialized();
        return this.scheme.fetchHabitDigest();
    }

    /** 读取 AI 结果缓存：窗口期内命中返回输出，过期/不存在返回 null（windowSec = 0 表示每次重新生成） */
    public async getAiCache(key: string, windowSec: number): Promise<string | null> {
        await this.ensureDbInitialized();
        return this.scheme.getAiCache(key, windowSec);
    }

    /** 写入/刷新 AI 结果缓存 */
    public async setAiCache(key: string, output: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.scheme.setAiCache(key, output);
    }

    // ===== 数据备份（导出/导入 JSON，见 dataTransferRepository 设计取舍）=====

    /** 导出全部数据表（剪贴板/便签/待办/常用剪贴/统计；图片条目自包含 dataUrl） */
    public async exportData(): Promise<DataBundle> {
        await this.ensureDbInitialized();
        return this.dataTransfer.exportData();
    }

    /** 替换式导入：重建图片文件 → 清空 6 表 → 整批写入 */
    public async importData(bundle: DataBundle): Promise<void> {
        await this.ensureDbInitialized();
        return this.dataTransfer.importData(bundle);
    }

    public async insertNote(note: Note): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.insertNote(note);
    }

    public async updateNote(note: Note): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.updateNote(note);
    }

    public async deleteNote(noteId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.deleteNote(noteId);
    }

    public async purgeNote(noteId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.purgeNote(noteId);
    }

    public async restoreNote(noteId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.restoreNote(noteId);
    }

    public async updateNoteSortOrder(items: Array<{ id: string; sortOrder: number }>): Promise<void> {
        await this.ensureDbInitialized();
        return this.note.updateNoteSortOrder(items);
    }

    public async fetchDeletedNotes(page?: PageQuery): Promise<Note[]> {
        await this.ensureDbInitialized();
        return this.note.fetchDeletedNotes(page);
    }

    public async fetchNotes(filter: any, page?: PageQuery): Promise<Note[]> {
        await this.ensureDbInitialized();
        return this.note.fetchNotes(filter, page);
    }

    public async fetchSingleNote(noteId: string): Promise<Note | undefined> {
        await this.ensureDbInitialized();
        return this.note.fetchSingleNote(noteId);
    }

    public async insertTodo(todo: Todo): Promise<void> {
        await this.ensureDbInitialized();
        return this.todo.insertTodo(todo);
    }

    public async updateTodo(todo: Todo): Promise<void> {
        await this.ensureDbInitialized();
        return this.todo.updateTodo(todo);
    }

    public async deleteTodo(todoId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.todo.deleteTodo(todoId);
    }

    /** 彻底删除（回收站中清除）：真 DELETE，父任务连带子任务 */
    public async purgeTodo(todoId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.todo.purgeTodo(todoId);
    }

    /** 从回收站恢复（软删任务）：清 deleted_at，子任务随父级联 */
    public async restoreTodo(todoId: string): Promise<void> {
        await this.ensureDbInitialized();
        return this.todo.restoreTodo(todoId);
    }

    public async fetchTodos(filter: any, page?: PageQuery): Promise<Todo[]> {
        await this.ensureDbInitialized();
        return this.todo.fetchTodos(filter, page);
    }

    /** 回收站列表：已软删任务，按删除时间倒序 */
    public async fetchDeletedTodos(page?: PageQuery): Promise<Todo[]> {
        await this.ensureDbInitialized();
        return this.todo.fetchDeletedTodos(page);
    }

    public async fetchSingleTodo(todoId: string): Promise<Todo | undefined> {
        await this.ensureDbInitialized();
        return this.todo.fetchSingleTodo(todoId);
    }
}

const clipboardService = DatabaseService.getInstance();

export default clipboardService
