import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { Note } from '~/src/entities';

/**
 * 便签卡片端到端验证（#9 删除按钮可点 / #11 标签 chips 行内编辑 / #5 break-inside-avoid）：
 * 挂载真实 StickyNoteItem.vue，交互走真实 DOM 事件链路
 * （按钮 .stop 防误触拖拽、chips 点击 → 行内输入 → blur 提交）。
 * mock 边界：tauri 窗口 API / 桌面钉住 / 快捷键配置 / DB。
 */

const dbMocks = vi.hoisted(() => ({
    getKeyValue: vi.fn(async () => null),
    setKeyValue: vi.fn(async () => {}),
}));

const envMocks = vi.hoisted(() => ({ tauri: false }));

vi.mock('~/src/db/dbService', () => ({ default: dbMocks }));
vi.mock('~/utils/env', () => ({ isTauri: () => envMocks.tauri }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: class {} }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'test' }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));
vi.mock('~/composables/useDesktopPin', () => ({
    openDesktopPin: vi.fn(async () => null),
    followDesktopPin: vi.fn(async () => null),
    setDesktopPinFollowing: vi.fn(),
    setDesktopPinFollowState: vi.fn(),
    DESKTOP_PIN_FOLLOW_SIZE: 200,
}));
vi.mock('~/src/commands/shortcuts/InitShortcuts', async () => {
    const { ref } = await import('vue');
    return { shortcuts: ref([]) };
});

import StickyNoteItem from '../StickyNoteItem.vue';
import { useI18n } from '~/composables/useI18n';

function makeNote(partial: Partial<Note> & { id: string; content: string }): Note {
    return {
        color: '#dcc88a',
        created_at: String(Date.now()),
        updated_at: String(Date.now()),
        ...partial,
    };
}

function mountItem(note: Note) {
    return mount(StickyNoteItem, {
        props: { note },
        attachTo: document.body,
        global: { directives: { tip: {} } },
    });
}

let wrapper: ReturnType<typeof mountItem> | null = null;

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
});

describe('#5 瀑布流卡片要素', () => {
    it('卡片根节点带 break-inside-avoid（瀑布流防跨列截断）+ 纵向间距 mb-4', () => {
        wrapper = mountItem(makeNote({ id: 'n1', content: '内容' }));
        // 多根组件（卡片 + Teleport 幽灵卡）：直接定位卡片元素
        const card = wrapper.find('.sticky-note-card');
        expect(card.exists()).toBe(true);
        expect(card.element.className).toContain('break-inside-avoid');
        expect(card.element.className).toContain('mb-4');
        expect(card.attributes('data-note-id')).toBe('n1');
    });
});

describe('#9 删除按钮', () => {
    it('点击删除按钮 → emit request-delete（.stop 防止事件穿透触发卡片选中/拖拽）', async () => {
        wrapper = mountItem(makeNote({ id: 'n2', content: '待删便签' }));
        // 非回收站视图工具栏中唯一 text-danger 按钮即删除
        const deleteBtn = wrapper.findAll('button').find(b => b.element.className.includes('text-danger'));
        expect(deleteBtn).toBeDefined();
        await deleteBtn!.trigger('click');
        expect(wrapper.emitted('request-delete')).toHaveLength(1);
        // .stop：点击动作按钮不应触发卡片本身的选中/拖拽链路
        expect(wrapper.emitted('select')).toBeUndefined();
    });
});

describe('#11 标签行内编辑', () => {
    it('点击标签 chip → 行内输入框出现；blur 提交 → emit update-tags', async () => {
        wrapper = mountItem(makeNote({ id: 'n3', content: '有标签便签', tags: ['工作', '重要'] }));
        const { t } = useI18n();
        // 只读态渲染 chips
        const chips = wrapper.findAll('span').filter(s => s.text().startsWith('#'));
        expect(chips.map(s => s.text())).toEqual(['#工作', '#重要']);
        // 点击 chip → 行内编辑态（input 替换 chips），并预填现有标签
        await chips[0]!.trigger('click');
        await flushPromises();
        const input = wrapper.find('input[type="text"]');
        expect(input.exists()).toBe(true);
        expect((input.element as HTMLInputElement).value).toBe('工作 重要');
        // 编辑并失焦提交
        await input.setValue('工作 新标签');
        await input.trigger('blur');
        await flushPromises();
        const emitted = wrapper.emitted('update-tags');
        expect(emitted).toHaveLength(1);
        expect(emitted![0]).toEqual(['n3', ['工作', '新标签']]);
    });

    it('Esc 取消行内编辑：不 emit update-tags，chips 恢复只读态', async () => {
        wrapper = mountItem(makeNote({ id: 'n4', content: '标签', tags: ['a'] }));
        const chip = wrapper.findAll('span').find(s => s.text() === '#a')!;
        await chip.trigger('click');
        await flushPromises();
        const input = wrapper.find('input[type="text"]');
        await input.setValue('a 修改但放弃');
        await input.trigger('keydown.esc');
        await flushPromises();
        expect(wrapper.emitted('update-tags')).toBeUndefined();
        expect(wrapper.find('input[type="text"]').exists()).toBe(false);
        expect(wrapper.findAll('span').some(s => s.text() === '#a')).toBe(true);
    });

    it('回车提交：blur 触发同链路 emit', async () => {
        wrapper = mountItem(makeNote({ id: 'n5', content: '标签', tags: ['x'] }));
        await wrapper.findAll('span').find(s => s.text() === '#x')!.trigger('click');
        await flushPromises();
        const input = wrapper.find('input[type="text"]');
        await input.setValue('x y');
        await input.trigger('keydown.enter');
        await flushPromises();
        // enter.prevent → blur() → commitTagsDraft
        expect(wrapper.emitted('update-tags')![0]).toEqual(['n5', ['x', 'y']]);
    });
});

describe('双击进编辑', () => {
    it('双击只读内容区 → emit request-edit（#10 编辑切换的上游入口）', async () => {
        wrapper = mountItem(makeNote({ id: 'n6', content: '双击我' }));
        await wrapper.find('.flex-1.whitespace-pre-wrap').trigger('dblclick');
        expect(wrapper.emitted('request-edit')).toHaveLength(1);
    });
});
