import { describe, expect, it } from 'vitest';
import { settings } from '../settingGroups';

/** 展开全部设置项（含子分组） */
const allItems = settings.flatMap((group) => [
  ...group.items,
  ...(group.children ?? []).flatMap((child) => child.items),
]);

describe('settingGroups', () => {
  it('每个设置项都有非空稳定 id', () => {
    for (const item of allItems) {
      expect(item.id, `缺少 id：${item.label}`).toBeTruthy();
      expect(item.id).toBe(item.id.trim());
    }
  });

  it('id 全局唯一（界面分发依赖它）', () => {
    const seen = new Map<string, string>();
    for (const item of allItems) {
      const prev = seen.get(item.id);
      expect(prev, `id 重复：${item.id} 同时用于 ${prev} 与 ${item.label}`).toBeUndefined();
      seen.set(item.id, item.label);
    }
  });

  it('id 不随文案变化：与 label 后缀保持一致', () => {
    for (const item of allItems) {
      const suffix = item.label.split('.').pop();
      expect(item.id, `id 与 label 后缀不一致：${item.id} / ${item.label}`).toBe(suffix);
    }
  });
});
