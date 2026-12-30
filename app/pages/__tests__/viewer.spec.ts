import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

/**
 * 图片查看器端到端验证（#2 旋转/拖拽/hover 交互修复）：
 * 挂载真实 viewer.vue（mock @tauri-apps/api 事件桥），驱动真实事件链路：
 * - 主窗口 payload 载入多图；键盘 R 旋转后切图 → 旋转角归零（残留角度 bug 已修）
 * - 指针拖拽阈值（<3px 不进入拖拽态 → hover/单击不误触平移）
 */

const eventMocks = vi.hoisted(() => {
    const handlers: Record<string, (ev: { payload: unknown }) => void> = {};
    return {
        handlers,
        listen: vi.fn(async (name: string, cb: (ev: { payload: unknown }) => void) => {
            handlers[name] = cb;
            return () => {};
        }),
        emit: vi.fn(async () => {}),
    };
});

const winMocks = vi.hoisted(() => ({
    label: 'image-viewer-1',
    close: vi.fn(async () => {}),
    getCurrentWindow: null as unknown,
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: eventMocks.listen,
    emit: eventMocks.emit,
}));
vi.mock('@tauri-apps/api/window', () => ({
    getCurrentWindow: () => ({ label: winMocks.label, close: winMocks.close }),
}));
vi.mock('~/utils/env', () => ({ isTauri: () => true }));
vi.mock('~/composables/useTransparentWindow', () => ({ useTransparentWindow: vi.fn() }));

import Viewer from '../viewer.vue';

const IMG_A = 'data:image/png;base64,AAAA';
const IMG_B = 'data:image/png;base64,BBBB';

async function mountViewer() {
    const w = mount(Viewer, {
        attachTo: document.body,
        global: { directives: { tip: {} } },
    });
    await flushPromises();
    return w;
}

/** 主窗口 → 查看器：发送多图载荷 */
function sendPayload() {
    eventMocks.handlers['image-viewer:payload']?.({
        payload: { label: 'image-viewer-1', images: [IMG_A, IMG_B], index: 0 },
    });
}

const img = (w: Awaited<ReturnType<typeof mountViewer>>) => w.find('img.viewer-img');
const canvas = (w: Awaited<ReturnType<typeof mountViewer>>) => w.find('.viewer-canvas');
const styleOf = (w: Awaited<ReturnType<typeof mountViewer>>) => img(w).attributes('style');

let wrapper: Awaited<ReturnType<typeof mountViewer>> | null = null;

beforeEach(() => {
    vi.clearAllMocks();
    // happy-dom 无 setPointerCapture：查看器 onPointerDown 依赖它做拖拽捕获
    (HTMLElement.prototype as unknown as { setPointerCapture: unknown }).setPointerCapture = vi.fn();
    (HTMLElement.prototype as unknown as { releasePointerCapture: unknown }).releasePointerCapture = vi.fn();
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
});

describe('载荷载入与键盘交互', () => {
    it('挂载后监听 payload/switch 并回执 ready', async () => {
        wrapper = await mountViewer();
        expect(eventMocks.listen).toHaveBeenCalledWith('image-viewer:payload', expect.any(Function));
        expect(eventMocks.listen).toHaveBeenCalledWith('image-viewer:switch', expect.any(Function));
        expect(eventMocks.emit).toHaveBeenCalledWith('image-viewer:ready', 'image-viewer-1');
    });

    it('payload 载入首图：loading 结束、rotation=0、适配比例生效', async () => {
        wrapper = await mountViewer();
        sendPayload();
        await flushPromises();
        expect(img(wrapper!).exists()).toBe(true);
        expect(img(wrapper!).attributes('src')).toBe(IMG_A);
        expect(styleOf(wrapper!)).toContain('rotate(0deg)');
    });

    it('R 旋转 90° → 切换下一张 → 旋转角归零（残留角度 bug 已修）', async () => {
        wrapper = await mountViewer();
        sendPayload();
        await flushPromises();
        // 旋转两步到 180°
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
        await flushPromises();
        expect(styleOf(wrapper!)).toContain('rotate(180deg)');
        // 切下一张：旋转归零 + 换图 + 计数更新
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await flushPromises();
        expect(img(wrapper!).attributes('src')).toBe(IMG_B);
        expect(styleOf(wrapper!)).toContain('rotate(0deg)');
        expect(wrapper!.find('.viewer-count').text()).toBe('2 / 2');
    });

    it('applyPayload 新载荷（switch 事件）同样重置旋转', async () => {
        wrapper = await mountViewer();
        sendPayload();
        await flushPromises();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
        await flushPromises();
        expect(styleOf(wrapper!)).toContain('rotate(90deg)');
        eventMocks.handlers['image-viewer:switch']?.({
            payload: { label: 'image-viewer-1', images: [IMG_A, IMG_B], index: 0 },
        });
        await flushPromises();
        expect(styleOf(wrapper!)).toContain('rotate(0deg)');
    });
});

describe('拖拽平移阈值（hover/单击不误触）', () => {
    async function prepare() {
        wrapper = await mountViewer();
        sendPayload();
        await flushPromises();
    }

    it('按下后位移 <3px：不进入拖拽态（无 no-transition、无平移）', async () => {
        await prepare();
        await canvas(wrapper!).trigger('pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
        await canvas(wrapper!).trigger('pointermove', { clientX: 102, clientY: 101, pointerId: 1 });
        expect(img(wrapper!).classes()).not.toContain('no-transition');
        expect(styleOf(wrapper!)).toContain('translate(0px, 0px)');
    });

    it('位移 ≥3px 进入拖拽态：跟随平移 + 过渡禁用；抬起结束', async () => {
        await prepare();
        await canvas(wrapper!).trigger('pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
        await canvas(wrapper!).trigger('pointermove', { clientX: 140, clientY: 80, pointerId: 1 });
        expect(img(wrapper!).classes()).toContain('no-transition');
        expect(styleOf(wrapper!)).toContain('translate(40px, -20px)');
        await canvas(wrapper!).trigger('pointerup', { clientX: 140, clientY: 80, pointerId: 1 });
        expect(img(wrapper!).classes()).not.toContain('no-transition');
    });
});
