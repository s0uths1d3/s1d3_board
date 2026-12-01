import type { Command } from '../Command';
import { cyclePinnedGroup } from './pinnedGroups';

/**
 * 单键切换常用剪贴分组（默认 Ctrl+G）：按分组展示顺序循环切到下一组，
 * 常用剪贴列表随切组重置重查；视觉反馈由 pinnedGroups.switchPinnedGroup 统一弹岛。
 */
export class CyclePinnedGroupCommand implements Command {
    async execute(event?: { state: string }): Promise<void> {
        if (event?.state !== 'Pressed') return;
        await cyclePinnedGroup();
    }
}
