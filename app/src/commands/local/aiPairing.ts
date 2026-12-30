import type { ClipboardData } from '~/src/entities';

/**
 * AI 分析的同源配对（Excel/图片格式兼容）：
 * Excel 复制（区域/表格）会同时向剪贴板写入位图与 HTML 文本（Explorer 复制表格文件时
 * 还会带上位图预览），入库后成为 image + text/html（或 files + image）多条独立条目。
 * AI 分析不再把两种格式当两条独立数据分析：
 * - text/html：直接分析本条（原行为不变）；
 * - image：关联同源文本条目（同来源应用 + 时间窗内，取时间最接近的一条）用其文本分析；
 * - files：仅表格类文件（xlsx/xls/csv）参与关联，其余文件类型不进入分析（返回 null）。
 * 优先在已加载列表内配对（零查询），查不到再按来源应用兜底查库。
 * （纯函数抽取自 index.vue：列表与兜底查询经 context 注入，便于独立单测）
 */

/** 同源配对窗口：同一来源应用、创建时间相差不超过该窗口的条目视为同一条数据的两种格式 */
export const AI_PAIR_WINDOW_MS = 15_000;

export interface AnalysisPairContext {
  /** 已加载条目列表（优先在列表内零查询配对） */
  list: ClipboardData[];
  /** 兜底查库：按来源应用取最近文本条目（仓储层 types ['text'] 同时覆盖 text/html）。
   *  非 Tauri 环境等不可查库场景由调用方返回 []（行为同"查不到"） */
  fetchTextsBySource?: (sourceApp: string) => Promise<ClipboardData[]>;
}

export async function resolveAnalysisText(item: ClipboardData, ctx: AnalysisPairContext): Promise<string | null> {
  const type = item.type ?? 'text';
  if (type === 'text' || type === 'html') return item.content;
  if (type === 'files') {
    try {
      const paths = JSON.parse(item.content) as unknown;
      const names = Array.isArray(paths) ? paths.map(String) : [];
      if (!names.some(p => /\.(xlsx|xls|csv)$/i.test(p))) return null;
    } catch { return null; }
  }
  const srcApp = item.source_app || '';
  const ts = parseInt(item.created_at) || 0;
  const newerFirst = (a: ClipboardData, b: ClipboardData) =>
    Math.abs((parseInt(a.created_at) || 0) - ts) - Math.abs((parseInt(b.created_at) || 0) - ts);
  // 1) 已加载列表内配对（零查询）
  const inList = ctx.list
    .filter((it: ClipboardData) => (it.type === 'text' || it.type === 'html')
      && (!srcApp || it.source_app === srcApp)
      && Math.abs((parseInt(it.created_at) || 0) - ts) <= AI_PAIR_WINDOW_MS)
    .sort(newerFirst)[0];
  if (inList?.content) return inList.content;
  // 2) 兜底查库：同来源应用的最近文本条目（时间窗内）
  if (!ctx.fetchTextsBySource || !srcApp) return null;
  try {
    const rows = await ctx.fetchTextsBySource(srcApp);
    const hit = rows
      .filter(it => Math.abs((parseInt(it.created_at) || 0) - ts) <= AI_PAIR_WINDOW_MS)
      .sort(newerFirst)[0];
    return hit?.content ?? null;
  } catch (e) {
    console.error('AI 同源文本配对查询失败:', e);
    return null;
  }
}
