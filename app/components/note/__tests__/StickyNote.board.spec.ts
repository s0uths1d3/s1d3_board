import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { Note } from '~/src/entities';

/**
 * 便签板端到端验证（#5 瀑布流 / #9 右键菜单+删除链路 / #10 编辑切换守卫）：
 * 挂载真实 StickyNote.vue，StickyNoteItem 以可发事件的桩替身参与渲染，
 * ContextMenu / DeleteConfirm 用真实组件——右键菜单项组装、点击删除后的软删链路
 * 与编辑态切换守卫走组件真实代码路径（mock 边界仅 DB / Tauri 环境等外部副作用）。
 */

const dbMocks = vi.hoisted(() => ({
    fetchNotes: vi.fn(async () => [] as unknown[]),
    insertNote: vi.fn(async () => {}),
    updateNote: vi.fn(async () => {}),
    deleteNote: vi.fn(async () => {}),
    purgeNote: vi.fn(async () => {}),
    fetchDeletedNotes: vi.fn(async () => []),
    restoreNote: vi.fn(async () => {}),
    updateNoteSortOrder: vi.fn(async () => {}),
    getKeyValue: vi.fn(async () => null),
    setKeyValue: vi.fn(async () => {}),
}));

const envMocks = vi.hoisted(() => ({ tauri: true }));

vi.mock('~/src/db/dbService', () => ({ default: dbMocks }));
vi.mock('~/utils/env', () => ({ isTauri: () => envMocks.tauri }));
vi.mock('~/composables/useCopyIsland', () => ({ notifyIsland: vi.fn() }));
vi.mock('~/src/commands/local/dispatchClip', () => ({ clipToTodos: vi.fn(async () => 1) }));
vi.mock('tauri-plugin-clipboard-api', () => ({ writeText: vi.fn(async () => {}) }));
vi.mock('~/src/smart-clip/aiClient', () => ({
    loadAiConfig: vi.fn(async () => ({ apiKey: '', baseUrl: '' })),
    aiComplete: vi.fn(async () => ''),
}));
vi.mock('~/src/commands/shortcuts/InitShortcuts', async () => {
    const { ref } = await import('vue');
    return { shortcuts: ref([]) };
});

import StickyNote from '../StickyNote.vue';
import { useI18n } from '~/composables/useI18n';

/** 卡片替身：真实 StickyNoteItem 的重依赖（tauri 窗口 API / 桌面钉住）被隔离，
 *  但保留右键菜单（context-menu 携带 note+event）与编辑态（dblclick/finish-edit/
 *  request-edit）交互面，父组件按真实事件链路响应 */
const NoteItemStub = defineComponent({
    name: 'StickyNoteItemStub',
    props: {
        note: { type: Object, required: true },
        editing: { type: Boolean, default: false },
    },
    emits: ['context-menu', 'request-edit', 'finish-edit', 'request-delete', 'update', 'select'],
    template: `<div class="note-stub" :data-id="note.id" :data-editing="editing ? '1' : '0'"
        @dblclick="$emit('request-edit')"
        @contextmenu.prevent="$emit('context-menu', note, $event)"><span>{{ note.content }}</span></div>`,
});

function makeNote(partial: Partial<Note> & { id: string; content: string }): Note {
    return {
        color: '#dcc88a',
        created_at: String(Date.now()),
        updated_at: String(Date.now()),
        ...partial,
    };
}

const notesFixture = () => [
    makeNote({ id: 'note-a', content: '便签 A' }),
    makeNote({ id: 'note-b', content: '便签 B' }),
];

async function mountBoard() {
    dbMocks.fetchNotes.mockResolvedValue(notesFixture());
    const w = mount(StickyNote, {
        attachTo: document.body,
        global: {
            directives: { tip: {} },
            stubs: {
                StickyNoteItem: NoteItemStub,
                SearchInputBar: { template: '<div class="search-stub"><slot /></div>' },
                UiDropdown: { template: '<div class="dropdown-stub"><slot name="trigger" /><slot /></div>' },
            },
        },
    });
    await flushPromises();
    return w;
}

/** 右键菜单面板（ContextMenu Teleport 到 body） */
const ctxPanel = () => document.body.querySelector('.z-\\[99999\\]') as HTMLElement | null;
const ctxButtons = () => (ctxPanel() ? Array.from(ctxPanel()!.querySelectorAll('button')) : []);

let wrapper: Awaited<ReturnType<typeof mountBoard>> | null = null;

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
});

const stubById = (id: string) => wrapper!.findAll('.note-stub').find(el => el.attributes('data-id') === id)!;
const stubComponentById = (id: string) =>
    wrapper!.findAllComponents(NoteItemStub).find(c => (c.vm.$props as { note: Note }).note.id === id)!;

describe('#5 瀑布流布局', () => {
    it('网格容器使用多列瀑布流（columns 断点列数 + 列间距）', async () => {
        wrapper = await mountBoard();
        const grid = wrapper.find('.columns-1');
        expect(grid.exists()).toBe(true);
        expect(grid.classes()).toContain('sm:columns-2');
        expect(grid.classes()).toContain('md:columns-3');
        expect(grid.classes()).toContain('lg:columns-4');
        expect(grid.classes()).toContain('xl:columns-5');
        expect(grid.classes()).toContain('gap-4');
    });
});

describe('#9 右键菜单与删除链路', () => {
    it('卡片右键打开菜单：8 个动作项 + 更改配色行（功能颗粒度对齐 Clip）', async () => {
        wrapper = await mountBoard();
        const { t } = useI18n();
        await stubById('note-a').trigger('contextmenu');
        await flushPromises();
        expect(ctxPanel()).not.toBeNull();
        const labels = ctxButtons().map(b => b.textContent!.trim());
        // 普通动作项：复制/编辑/置顶/钉桌/AI 摘要/AI 提取/转待办/删除（配色行是色点按钮，单独断言）
        expect(labels).toContain(t('note.copy_content'));
        expect(labels).toContain(t('common.edit'));
        expect(labels).toContain(t('note.pin'));
        expect(labels).toContain(t('note.pin_desktop'));
        expect(labels).toContain(t('note.ai_summary'));
        expect(labels).toContain(t('note.ai_extract'));
        expect(labels).toContain(t('note.to_todo'));
        expect(labels).toContain(t('common.delete'));
        // 更改配色行（colorRow）：非普通按钮渲染，包含默认六色色点
        expect(ctxPanel()!.textContent).toContain(t('common.change_color'));
        const colorDots = ctxButtons().filter(b => b.className.includes('rounded-full'));
        expect(colorDots.length).toBe(6);
    });

    it('点击菜单「删除」→ 软删落库 + 卡片移出列表（点击删除无法删除的 bug 已修）', async () => {
        wrapper = await mountBoard();
        const { t } = useI18n();
        await stubById('note-b').trigger('contextmenu');
        await flushPromises();
        const deleteBtn = ctxButtons().find(b => b.textContent!.trim() === t('common.delete'))!;
        expect(deleteBtn.className).toContain('text-danger');
        await deleteBtn.click();
        await flushPromises();
        expect(dbMocks.deleteNote).toHaveBeenCalledWith('note-b');
        // 本地即时移出（useInfiniteList.remove）：卡片从渲染列表消失
        expect(wrapper.findAll('.note-stub').map(el => el.attributes('data-id'))).toEqual(['note-a']);
        // 菜单点击后自动关闭
        expect(ctxPanel()).toBeNull();
    });
});

describe('#10 编辑切换守卫（双击另一便签不丢编辑态）', () => {
    it('编辑 A 时双击 B：编辑态切换到 B；A 的晚到保存回调不清掉 B 的编辑态', async () => {
        wrapper = await mountBoard();
        const a = stubComponentById('note-a');
        const b = stubComponentById('note-b');
        // 双击 A 进入编辑
        await stubById('note-a').trigger('dblclick');
        await flushPromises();
        expect(stubById('note-a').attributes('data-editing')).toBe('1');
        // 双击 B → 动画不重置、直接切到 B 的编辑态
        await stubById('note-b').trigger('dblclick');
        await flushPromises();
        expect(stubById('note-b').attributes('data-editing')).toBe('1');
        expect(stubById('note-a').attributes('data-editing')).toBe('0');
        // A 的保存动画回调晚到（finish-edit）：不能把 B 踢出编辑态
        a.vm.$emit('finish-edit');
        await flushPromises();
        expect(stubById('note-b').attributes('data-editing')).toBe('1');
        // B 自己的 finish-edit 才清编辑态
        b.vm.$emit('finish-edit');
        await flushPromises();
        expect(stubById('note-b').attributes('data-editing')).toBe('0');
    });

    it('右键菜单「编辑」同样进入编辑态', async () => {
        wrapper = await mountBoard();
        const { t } = useI18n();
        await stubById('note-a').trigger('contextmenu');
        await flushPromises();
        const editBtn = ctxButtons().find(b => b.textContent!.trim() === t('common.edit'))!;
        await editBtn.click();
        await flushPromises();
        expect(stubById('note-a').attributes('data-editing')).toBe('1');
    });
});
