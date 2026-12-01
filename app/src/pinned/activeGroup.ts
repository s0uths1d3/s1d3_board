/**
 * 当前常用剪贴分组（内存单例）。
 *
 * 独立成无依赖模块：仓储/门面层据此决定读写哪个分组，UI 与命令层负责切组；
 * 持久化（settings KV active_pinned_group）由 pinnedGroups store 完成，避免循环依赖。
 */

/** 默认主分组 id（迁移播种，存量常用剪贴归入该组） */
export const DEFAULT_PINNED_GROUP_ID = 1;

let activeGroupId = DEFAULT_PINNED_GROUP_ID;

/** 当前分组 id（同步读取：常用剪贴写入/粘贴路径用） */
export function getActivePinnedGroupId(): number {
    return activeGroupId;
}

/** 设置当前分组 id（仅内存；持久化由 pinnedGroups store 完成） */
export function setActivePinnedGroupId(id: number): void {
    if (Number.isFinite(id) && id > 0) activeGroupId = id;
}
