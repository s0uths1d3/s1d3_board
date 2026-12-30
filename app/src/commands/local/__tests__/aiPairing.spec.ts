import { describe, expect, it, vi } from 'vitest';
import { resolveAnalysisText, AI_PAIR_WINDOW_MS, type AnalysisPairContext } from '../aiPairing';
import type { ClipboardData } from '~/src/entities';

/**
 * AI 分析同源配对（#1 数据格式兼容性）：Excel 复制会同时产生 image + text/html（或
 * files + image）多条独立条目，AI 分析须经同源关联拿到一份文本开环，而非当两条数据分析。
 * 覆盖：text/html 直通、image 同源配对/跨源/超窗/兜底查库、files 表格 vs 非表格。
 */

function clip(partial: Partial<ClipboardData> & { id: number; content: string }): ClipboardData {
    return {
        type: 'text',
        created_at: String(1_700_000_000_000),
        ...partial,
    } as ClipboardData;
}

function ctx(list: ClipboardData[], fetchTextsBySource?: AnalysisPairContext['fetchTextsBySource']): AnalysisPairContext {
    return { list, fetchTextsBySource };
}

describe('text/html 条目：直通本条内容', () => {
    it('text 条目直接返回 content，不查列表不查库', async () => {
        const fetch = vi.fn();
        const item = clip({ id: 1, content: '表格数据', type: 'text', source_app: 'Excel' });
        await expect(resolveAnalysisText(item, ctx([], fetch))).resolves.toBe('表格数据');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('html 条目直接返回 content', async () => {
        const item = clip({ id: 2, content: '<table><tr><td>1</td></tr></table>', type: 'html', source_app: 'Excel' });
        await expect(resolveAnalysisText(item, ctx([]))).resolves.toBe('<table><tr><td>1</td></tr></table>');
    });

    it('type 缺省按 text 处理', async () => {
        const item = clip({ id: 3, content: '纯文本' });
        delete (item as { type?: string }).type;
        await expect(resolveAnalysisText(item, ctx([]))).resolves.toBe('纯文本');
    });
});

describe('image 条目：同源文本配对', () => {
    const base = 1_700_000_000_000;
    const image = () => clip({ id: 10, content: 'data:image/png;base64,xxx', type: 'image', source_app: 'Excel', created_at: String(base) });

    it('列表内同源文本（时间窗内）配对成功，且取时间最接近的一条', async () => {
        const list = [
            clip({ id: 11, content: '较早的文本', type: 'text', source_app: 'Excel', created_at: String(base - 10_000) }),
            clip({ id: 12, content: '最接近的文本', type: 'html', source_app: 'Excel', created_at: String(base - 2_000) }),
            clip({ id: 13, content: '更近的异源文本', type: 'text', source_app: 'Word', created_at: String(base) }),
        ];
        await expect(resolveAnalysisText(image(), ctx(list))).resolves.toBe('最接近的文本');
    });

    it('跨来源应用不配对', async () => {
        const list = [clip({ id: 21, content: 'Word 的文本', type: 'text', source_app: 'Word', created_at: String(base) })];
        await expect(resolveAnalysisText(image(), ctx(list))).resolves.toBeNull();
    });

    it('超出配对窗口（>15s）不配对', async () => {
        const list = [clip({ id: 22, content: '旧文本', type: 'text', source_app: 'Excel', created_at: String(base - AI_PAIR_WINDOW_MS - 1) })];
        await expect(resolveAnalysisText(image(), ctx(list))).resolves.toBeNull();
    });

    it('列表配不上且无兜底函数 → null', async () => {
        await expect(resolveAnalysisText(image(), ctx([]))).resolves.toBeNull();
    });

    it('列表配不上 → 兜底查库命中时间窗内文本', async () => {
        const fetch = vi.fn(async () => [
            clip({ id: 31, content: '库里的表格文本', type: 'text', source_app: 'Excel', created_at: String(base - 1_000) }),
            clip({ id: 32, content: '窗外的旧文本', type: 'text', source_app: 'Excel', created_at: String(base - AI_PAIR_WINDOW_MS - 5_000) }),
        ]);
        await expect(resolveAnalysisText(image(), ctx([], fetch))).resolves.toBe('库里的表格文本');
        expect(fetch).toHaveBeenCalledWith('Excel');
    });

    it('兜底查库也查不到 → null', async () => {
        const fetch = vi.fn(async () => []);
        await expect(resolveAnalysisText(image(), ctx([], fetch))).resolves.toBeNull();
    });

    it('兜底查库抛错 → 吞错返回 null（分析入口不崩）', async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetch = vi.fn(async () => { throw new Error('db locked'); });
        await expect(resolveAnalysisText(image(), ctx([], fetch))).resolves.toBeNull();
        expect(err).toHaveBeenCalled();
        err.mockRestore();
    });
});

describe('files 条目：仅表格类文件参与关联', () => {
    const base = 1_700_000_000_000;

    it('xlsx 文件 → 配对同源文本', async () => {
        const item = clip({ id: 40, content: JSON.stringify(['C:/r/报表.xlsx']), type: 'files', source_app: 'Explorer', created_at: String(base) });
        const list = [clip({ id: 41, content: '表格文本', type: 'text', source_app: 'Excel', created_at: String(base) })];
        // files 条目 source_app 记录的是文件管理器；同源判定按条目自身 source_app，
        // Excel 文本来源不同 → 列表配不上 → 走兜底（此处验证配对判定路径本身）
        const fetch = vi.fn(async () => [clip({ id: 42, content: '库中文本', type: 'text', source_app: 'Explorer', created_at: String(base) })]);
        await expect(resolveAnalysisText(item, ctx(list, fetch))).resolves.toBe('库中文本');
    });

    it('docx 非表格文件 → 不进入分析（null）', async () => {
        const item = clip({ id: 43, content: JSON.stringify(['C:/r/文档.docx']), type: 'files', source_app: 'Explorer', created_at: String(base) });
        await expect(resolveAnalysisText(item, ctx([]))).resolves.toBeNull();
    });

    it('非法 JSON 内容 → null（不抛错）', async () => {
        const item = clip({ id: 44, content: 'not-json', type: 'files', source_app: 'Explorer', created_at: String(base) });
        await expect(resolveAnalysisText(item, ctx([]))).resolves.toBeNull();
    });

    it('csv/xls 大小写不敏感', async () => {
        const item = clip({ id: 45, content: JSON.stringify(['C:/R/Data.CSV']), type: 'files', source_app: 'E', created_at: String(base) });
        const fetch = vi.fn(async () => [clip({ id: 46, content: 'csv 文本', type: 'text', source_app: 'E', created_at: String(base) })]);
        await expect(resolveAnalysisText(item, ctx([], fetch))).resolves.toBe('csv 文本');
    });
});
