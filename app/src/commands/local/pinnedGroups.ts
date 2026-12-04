import { computed, ref } from 'vue';
import type { PinnedClip, PinnedGroup } from '~/src/entities';
import clipboardService from '~/src/db/dbService';
import { DEFAULT_PINNED_GROUP_ID, setActivePinnedGroupId } from '~/src/pinned/activeGroup';
import { notifyIsland } from '~/composables/useCopyIsland';
import { useI18n } from '~/composables/useI18n';

/**
 * 常用剪贴分组共享状态（常用剪贴页与本地命令共用）。
 *
 * - groups：分组列表（按 sort_order，含各组条目数）；
 * - activeGroupId：当前分组，同时写入 settings KV（active_pinned_group）与
 *   pinned/activeGroup 内存单例——dbService 读写常用剪贴时据此落到当前分组；
 * - 切组通知常用剪贴页重置为首屏并重查（registerPinnedGroupRefresh）。
 */

export const groups = ref<PinnedGroup[]>([]);
export const activeGroupId = ref<number>(DEFAULT_PINNED_GROUP_ID);
export const groupsLoading = ref(false);
/** 分组管理面板是否打开：打开期间单键切组停用（避免输入分组名时误触发） */
export const groupManagerOpen = ref(false);
/** 正在被长按拖拽的常用剪贴项（null = 无拖拽）：分组胶囊据此高亮为可放置目标，
 *  并在拖拽松手落点命中胶囊时把该项移动到对应分组（跨组拖拽移动） */
export const draggingPinnedClip = ref<PinnedClip | null>(null);

export const activeGroup = computed(
  () => groups.value.find((g) => g.id === activeGroupId.value) ?? groups.value[0],
);

/** 切组后的列表刷新钩子（常用剪贴页注册：清空已加载并重查第一页） */
type RefreshHandler = () => void | Promise<void>;
let refreshHandler: RefreshHandler | null = null;

/** 注册切组刷新钩子，返回注销函数（组件卸载时调用，避免悬挂引用） */
export function registerPinnedGroupRefresh(handler: RefreshHandler): () => void {
  refreshHandler = handler;
  return () => {
    if (refreshHandler === handler) refreshHandler = null;
  };
}

const ACTIVE_GROUP_KEY = 'active_pinned_group';
let initPromise: Promise<void> | null = null;

async function refreshGroups(): Promise<void> {
  groups.value = await clipboardService.listPinnedGroups();
}

/** 重新拉取分组列表（含各组条目数） */
export async function reloadPinnedGroups(): Promise<void> {
  try {
    await refreshGroups();
  } catch (e) {
    console.error('刷新常用剪贴分组失败:', e);
  }
}

/** 把分组应用到内存状态（不落库、不提示） */
function applyActive(id: number): void {
  activeGroupId.value = id;
  setActivePinnedGroupId(id);
}

/** 启动加载分组列表与上次所选分组（幂等；失败保持默认分组） */
export function initPinnedGroups(): Promise<void> {
  initPromise ??= (async () => {
    groupsLoading.value = true;
    try {
      await refreshGroups();
      let persisted = 0;
      try {
        persisted = parseInt((await clipboardService.getKeyValue(ACTIVE_GROUP_KEY)) ?? '', 10) || 0;
      } catch { /* KV 未就绪：按默认分组 */ }
      const target = groups.value.some((g) => g.id === persisted)
        ? persisted
        : (groups.value.find((g) => g.is_default === 1)?.id ?? groups.value[0]?.id ?? DEFAULT_PINNED_GROUP_ID);
      applyActive(target);
    } catch (e) {
      console.error('加载常用剪贴分组失败:', e);
    } finally {
      groupsLoading.value = false;
    }
  })();
  return initPromise;
}

/** 切换分组：更新内存 + 持久化 + 重置列表 + 岛内视觉反馈 */
export async function switchPinnedGroup(id: number, opts: { silent?: boolean } = {}): Promise<void> {
  if (!groups.value.some((g) => g.id === id)) return;
  if (activeGroupId.value === id) return;
  applyActive(id);
  // 持久化不阻塞切换主流程（内存状态已切换，列表重查立即开始）
  void clipboardService.setKeyValue(ACTIVE_GROUP_KEY, String(id)).catch((e) => {
    console.error('保存当前常用剪贴分组失败:', e);
  });
  await refreshHandler?.();
  if (!opts.silent) {
    const { t } = useI18n();
    notifyIsland({ kind: 'info', text: t('clip.pinned_group_switched', { name: activeGroup.value?.name ?? '' }) });
  }
  // 分组条目数随手刷新（不阻塞切换主流程）
  void refreshGroups();
}

/** 单键快捷切换：按展示顺序循环到下一分组（仅一个分组时提示） */
export async function cyclePinnedGroup(): Promise<void> {
  if (groupManagerOpen.value) return;
  if (groups.value.length === 0) await initPinnedGroups();
  const { t } = useI18n();
  if (groups.value.length <= 1) {
    notifyIsland({ kind: 'info', text: t('clip.pinned_group_only_one') });
    return;
  }
  const idx = groups.value.findIndex((g) => g.id === activeGroupId.value);
  const next = groups.value[(idx + 1) % groups.value.length]!;
  await switchPinnedGroup(next.id);
}

/** 新建分组并立即切换；名称为空由调用方校验；描述可选（胶囊 hover 提示展示） */
export async function createPinnedGroup(name: string, description?: string): Promise<PinnedGroup | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  try {
    const created = await clipboardService.createPinnedGroup(trimmed, description);
    await refreshGroups();
    if (created.id > 0) await switchPinnedGroup(created.id, { silent: true });
    return created;
  } catch (e) {
    console.error('新建常用剪贴分组失败:', e);
    notifyIsland({ kind: 'error', text: useI18n().t('clip.pinned_group_create_failed') });
    return null;
  }
}

/** 重命名分组（可同时更新可选描述） */
export async function renamePinnedGroup(id: number, name: string, description?: string): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) return false;
  try {
    await clipboardService.renamePinnedGroup(id, trimmed, description);
    await refreshGroups();
    return true;
  } catch (e) {
    console.error('重命名常用剪贴分组失败:', e);
    notifyIsland({ kind: 'error', text: useI18n().t('clip.pinned_group_rename_failed') });
    return false;
  }
}

/** 上移 / 下移分组（direction=-1 上移，+1 下移），并整体回写顺序 */
export async function movePinnedGroup(id: number, direction: -1 | 1): Promise<void> {
  const list = [...groups.value];
  const from = list.findIndex((g) => g.id === id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= list.length) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item!);
  groups.value = list;
  try {
    await clipboardService.reorderPinnedGroups(list.map((g) => g.id));
  } catch (e) {
    console.error('调整常用剪贴分组顺序失败:', e);
    notifyIsland({ kind: 'error', text: useI18n().t('clip.pinned_group_reorder_failed') });
    await refreshGroups();
  }
}

/**
 * 删除分组：move = 组内内容迁移到 targetId；delete = 组内内容全部删除。
 * 当前分组被删时自动切到默认/首个分组并刷新列表。
 */
export async function deletePinnedGroup(
  id: number,
  mode: 'move' | 'delete',
  targetId?: number,
): Promise<boolean> {
  try {
    await clipboardService.deletePinnedGroup(id, mode, targetId);
    const wasActive = activeGroupId.value === id;
    await refreshGroups();
    if (wasActive) {
      const next = groups.value.find((g) => g.is_default === 1) ?? groups.value[0];
      if (next) {
        activeGroupId.value = 0; // 强制 switch 生效（id 相同也可重查）
        await switchPinnedGroup(next.id, { silent: true });
      }
    } else {
      await refreshHandler?.();
    }
    notifyIsland({ kind: 'success', text: useI18n().t('clip.pinned_group_deleted') });
    return true;
  } catch (e) {
    console.error('删除常用剪贴分组失败:', e);
    notifyIsland({ kind: 'error', text: useI18n().t('clip.pinned_group_delete_failed') });
    return false;
  }
}

/** 触发常用剪贴列表刷新（导入数据等外部变更后调用；未挂载时为空操作） */
export async function refreshPinnedList(): Promise<void> {
  await refreshHandler?.();
}

/** 拖拽移动：把常用剪贴项移动到目标分组（落到当前分组视为无效拖放，静默返回）。
 *  成功后刷新分组计数 + 重查列表（原分组视图移除该项），灵动岛反馈结果。 */
export async function movePinnedClipToGroup(id: number, groupId: number): Promise<boolean> {
  if (groupId === activeGroupId.value) return false;
  const { t } = useI18n();
  try {
    await clipboardService.movePinnedClipToGroup(id, groupId);
    await refreshGroups();
    await refreshHandler?.();
    notifyIsland({ kind: 'success', text: t('clip.pinned_moved_to_group', { name: groups.value.find(g => g.id === groupId)?.name ?? '' }) });
    return true;
  } catch (e) {
    console.error('移动常用剪贴到分组失败:', e);
    notifyIsland({ kind: 'error', text: t('clip.pinned_move_to_group_failed') });
    return false;
  }
}

/**
 * 数据导入（替换式恢复）后同步分组：备份包可能不含分组表/分组 id 已变化，
 * 当前分组失效时回退到默认分组，避免列表按不存在的分组过滤后一片空白。
 */
export async function syncPinnedGroupsAfterImport(): Promise<void> {
  await reloadPinnedGroups();
  if (groups.value.some((g) => g.id === activeGroupId.value)) return;
  const target = groups.value.find((g) => g.is_default === 1) ?? groups.value[0];
  if (target) applyActive(target.id);
}
