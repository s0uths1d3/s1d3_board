import { invoke } from "@tauri-apps/api/core";
import { onTextUpdate, onSomethingUpdate, readImageBase64, readFiles, startListening, hasHTML, readHtml } from 'tauri-plugin-clipboard-api';
import { bus } from "../core/events";
import { perfSpan, markPasteStart } from "../core/perf";
import { appConnection } from "../core/db/appConnection";
import { runDatabaseMigrations } from "../core/db/migrator";
import { createSettingsRepository } from "../core/db/repositories/settingsRepository";
import { createClipboardRepository, type ClipboardRepository } from "../core/db/repositories/clipboardRepository";
import { prewarmImageCacheByRef } from "../core/db/imageRef";
import statsService from "../statistics/statsService";
import {
    ensurePrivacyLoaded, isPrivacyPaused,
    ensureSensitiveFilterLoaded, isSensitiveFilterEnabled,
} from "../../composables/usePrivacySettings";
import { ensureIgnoredAppsLoaded, isIgnoredApp } from "../../composables/useIgnoredApps";
import { isSensitiveText } from "../privacy/sensitive";

/**
 * 剪贴板监听管道（自 dbService.startClipboardListener 平移，逻辑不重写）：
 * 文本/图片监听 → 落库（island:copy 双派发去重 / smart-clip:copy 仅文本 / clipboard:changed）→
 * 按上限裁剪。职责归 clipboard 模块（modules/clipboard.module.ts 的 start/stop 调用点）；
 * dbService 门面的同名方法与 suppressUseCountBump 委托至此，保证调用方与抑制语义不变。
 *
 * 仓储实例单例化：suppressUseCountBump 的抑制窗口（useCountSuppressUntil）存活在
 * 仓储闭包内——门面转发与本管道必须命中同一实例，应用自身粘贴才不会双计。
 */

// 组合装配（与原 dbService 构造器一致：appConnection 单例 + 设置仓储 + 统计埋点注入）
const settings = createSettingsRepository({ conn: appConnection });
const repo: ClipboardRepository = createClipboardRepository({
    conn: appConnection,
    getKeyValue: (key) => settings.getKeyValue(key),
    recordStats: (partial) => statsService.record(partial),
});

/** 已注册的监听反挂函数（stop 时反挂；start 前为空） */
const unlisteners: Array<() => void> = [];

/** 标记"即将由本应用粘贴流程写剪贴板"（门面 suppressUseCountBump 的委托目标） */
export function suppressUseCountBump(ms?: number): void {
    repo.suppressUseCountBump(ms);
}

/**
 * 复制瞬间的来源应用：查询当前前台进程名（复制不切换焦点，监听回调触发时前台仍是复制方）。
 * 查询失败不阻断入库（来源留空，UI 不显示）。模块级：快速通道捕获（tryCaptureClipboardImage）共用。
 */
const queryForegroundApp = async (): Promise<string | null> => {
    try {
        return (await invoke<string | null>('foreground_app_name')) ?? null;
    } catch { return null; }
};

/**
 * 启动剪贴板监听（先确保数据库迁移完成）：
 * 文本/图片更新 → 来源应用查询 → 落库 → 事件派发 → 裁剪。行为逐字保留原实现。
 */
export async function startClipboardListener(): Promise<void> {
    await runDatabaseMigrations(appConnection);

    // 隐私开关状态落定后再挂监听：回调内同步读取开关值才有意义
    // （隐私模式 / 敏感防护 / 来源应用忽略名单；读取失败保持默认值，不阻断监听启动）
    await Promise.all([ensurePrivacyLoaded(), ensureSensitiveFilterLoaded(), ensureIgnoredAppsLoaded()]).catch(() => {});

    // 文本更新
    unlisteners.push(await onTextUpdate(async (newText) => {
        // 性能埋点：粘贴入板端到端（路径 A）。skipped 元数据标记被拦截的剪贴板事件，
        // 不计入有效粘贴样本
        const endPaste = perfSpan('paste:text:total');
        try {
            // 隐私模式：暂停一切记录（不落库 / 不弹岛 / 不解析）
            if (isPrivacyPaused()) { endPaste({ skipped: 'privacy' }); return; }
            // 敏感内容防护：命中卡号 / 验证码 / 密码形态的文本不落库（默认开启，设置页可关）。
            // 拦截必须可感知——静默丢弃会让用户误以为「复制丢了」（粘贴出来的是上一条内容）。
            // 载荷为 i18n key（岛端翻译）：本模块若 import useI18n 会构成
            // dbService → 本模块 → useI18n → dbService 的模块级循环（TDZ 崩溃）
            if (isSensitiveFilterEnabled() && isSensitiveText(newText)) {
                bus.emit('island:notice', 'clip.sensitive_blocked');
                endPaste({ skipped: 'sensitive' });
                return;
            }
            // 来源应用忽略名单：命中应用复制的内容不落库、不弹岛（按应用粒度的选择性忽略）
            const sourceApp = await queryForegroundApp();
            if (isIgnoredApp(sourceApp)) { endPaste({ skipped: 'ignored_app' }); return; }
            markPasteStart();
            // 富文本保留：剪贴板同时含 text/html 时按 html 条目入库——content 存纯文本兜底
            // （列表/搜索/tooltip 全链路按纯文本工作），html_content 单独存 HTML 源码（粘贴还原用）。
            // readHtml 可能回传 CF_HTML 全文（含 <!--StartFragment--> 注释框架），裁出真实片段；
            // 读取失败/为空回退纯文本条目，行为不劣化
            let htmlContent: string | null = null;
            try {
                if (await hasHTML()) {
                    const raw = await readHtml();
                    const m = raw?.match(/<!--\s*StartFragment\s*-->([\s\S]*?)<!--\s*EndFragment\s*-->/i);
                    const html = (m ? m[1] : raw)?.trim();
                    if (html) htmlContent = html;
                }
            } catch { /* HTML 读取不可用：回退纯文本条目 */ }
            await repo.saveClipboard(newText, htmlContent ? 'html' : 'text', sourceApp, null, undefined, htmlContent);
            // 写库成功后通知前端列表立即刷新（事件驱动，替代每秒轮询）
            bus.emit('clipboard:changed');
        } catch (err) {
            console.error('保存剪贴板文本失败:', err);
        } finally {
            endPaste();
        }
    }));

    // 图片/文件更新：onImageUpdate 在某些平台/格式下回传的是文件路径而非 base64，
    // 改用 onSomethingUpdate 判定类型后主动 readImageBase64() 获取真实数据。
    unlisteners.push(await onSomethingUpdate(async (updated) => {
        // ===== 文件复制（资源管理器多选等写入 CF_HDROP）：路径列表落库 =====
        // content 存 JSON.stringify(paths)（粘贴时解析还原 writeFiles）；
        // 复制文件不触发文本监听（无 CF_UNICODETEXT），不会与文本条目重复
        if (updated.files) {
            try {
                // 隐私模式：暂停一切记录（路径列表也是敏感信息）
                if (isPrivacyPaused()) return;
                // 来源应用忽略名单：命中应用复制的文件不落库、不弹岛
                const sourceApp = await queryForegroundApp();
                if (isIgnoredApp(sourceApp)) return;
                const paths = await readFiles().catch(() => [] as string[]);
                if (!paths || paths.length === 0) return;
                await repo.saveClipboard(JSON.stringify(paths), 'files', sourceApp);
                // 写库成功后通知前端列表立即刷新（事件驱动，替代每秒轮询）
                bus.emit('clipboard:changed');
            } catch (err) {
                console.error('读取剪贴板文件失败:', err);
            }
            return;
        }
        if (!updated.image) return;
        await tryCaptureClipboardImage();
    }));

    // 注意：startListening 的 listenTypes 参数会整体覆盖默认值
    // （默认 text/html/rtf/image/files 全开），必须显式传入 text + image + files，
    // 只传 { image: true } 会关闭文本监听，导致 TEXT_CHANGED 永不触发。
    await startListening({ text: true, image: true, files: true });
    console.log("Clipboard listener started");
}

// ===== 图片复制捕获（快速通道，双触发源共用）=====
// 触发源 1：插件原生 watcher onSomethingUpdate（~100-200ms 轮询延迟）；
// 触发源 2：灵动岛 80ms 快速轮询的 clipboard_image_probe（序列号变化 + 有位图，≤80ms）。
// capturing 互斥：两源并发只捕获一次，捕获失败自动释放由下一轮轮询/事件重试。
let capturingImage = false;

/** 捕获当前剪贴板图片：快速通道单命令落盘（原图不过前端 IPC），派发岛事件 + 入库。
 *  隐私暂停 / 来源应用被忽略时静默跳过。返回是否进入了捕获流程。 */
export async function tryCaptureClipboardImage(): Promise<boolean> {
    if (capturingImage) return false;
    // 隐私模式：暂停一切记录（快速通道捕获也不做，应用对剪贴板「失明」）
    if (isPrivacyPaused()) return false;
    capturingImage = true;
    try {
        // 来源应用忽略名单：命中应用复制的图片不落盘、不落库、不弹岛
        const sourceApp = await queryForegroundApp();
        if (isIgnoredApp(sourceApp)) return false;
        // 性能埋点：图片粘贴入板端到端（路径 A）+ 捕获命令分段
        const endTotal = perfSpan('paste:image:total');
        markPasteStart();
        const endInvoke = perfSpan('paste:image:invoke');
        // ===== 快速通道（Windows）：单命令捕获 =====
        // 旧链路 readImageBase64（数 MB IPC）→ save_clipboard_image（数 MB 回传落盘）→
        // clipboard_image_thumb（重复读剪贴板）把原图跨进程搬运 3 次，串行排队是
        // 截图后延迟入列的主因；快速通道剪贴板位图在 Rust 侧读一次，落盘/缩略图/
        // 二维码一并完成，原图字节不过 IPC（岛只收几十 KB 缩略图；列表按需读盘预热）。
        // 捕获不可用（非 Windows/剪贴板锁冲突/格式不支持/超限）回退旧链路，行为不劣化。
        const captured = await invoke<{ fileRef: string; thumb: string | null; qrText: string | null } | null>(
            'clipboard_capture_image', { maxH: 384 },
        ).catch(() => null);
        endInvoke();
        if (captured?.fileRef) {
            // 后台按引用读盘预热解析缓存（刚写的文件在 OS 页缓存，近乎零成本）：
            // 随后的列表刷新 resolveImageRows 命中缓存，新图不再触发额外读盘
            prewarmImageCacheByRef(captured.fileRef);
            // 先派发岛事件（缩略图直显，不等写库）；content 用 imgfile: 引用（原图语义
            // 由出站桥按需展开），saveClipboard 写库后的二次派发按同内容去重跳过
            bus.emit('island:copy', { content: captured.fileRef, type: 'image', thumb: captured.thumb, qrText: captured.qrText });
            // 落盘已由捕获命令完成，直接存 imgfile: 引用；QR 已扫：无码写 '' 哨兵不再补扫
            await repo.saveClipboard(captured.fileRef, 'image', sourceApp, captured.qrText ?? '', captured.fileRef);
            // 写库成功后通知前端列表立即刷新（事件驱动，替代每秒轮询）
            bus.emit('clipboard:changed');
            endTotal({ channel: 'fast' });
            return true;
        }
        // ===== 旧链路（回退） =====
        const base64 = await readImageBase64();
        if (!base64) { endTotal({ channel: 'fallback', empty: true }); return false; }
        // 拼上 data URL 前缀（无前缀时浏览器会把它当相对路径向 dev server 发请求导致 431）
        const dataUrl = base64.startsWith('data:')
            ? base64
            : `data:image/png;base64,${base64}`;
        // 原图落文件（Rust 侧 sha256 内容寻址去重 + 20MB 单条上限）：DB 只存 imgfile: 引用，
        // 原图字节不再进 SQLite。落盘失败/超限返回 null，回退存 dataUrl 兜底（不丢数据）
        let storeContent = dataUrl;
        try {
            const fileRef = await invoke<string | null>('save_clipboard_image', { dataUrl });
            if (fileRef) storeContent = fileRef;
        } catch { /* 落盘不可用：存 dataUrl 兜底 */ }
        // 岛显示级缩略图 + 二维码识别：Rust 侧从剪贴板位图（解码好的像素）直接
        // resize+编码（毫秒级，几十 KB）并顺手扫描 QR——原图（数 MB）整包广播给岛窗口
        // + 全图解码是复杂图片岛显示慢的根因。非 Windows/读取失败返回 null：岛回退原图渲染
        let thumb: string | null = null;
        let qrText: string | null = null;
        let qrScanned = false; // 二维码扫描是否已执行（决定无码时写 '' 哨兵还是留 NULL）
        try {
            const info = await invoke<{ thumb: string | null; qrText: string | null } | null>('clipboard_image_thumb', { maxH: 384 });
            thumb = info?.thumb ?? null;
            qrText = info?.qrText ?? null;
            qrScanned = info !== null;
        } catch { /* 命令不可用：回退 */ }
        if (!qrScanned) {
            // 缩略命令不可用（非 Windows）或剪贴板读取冲突：data URL 纯 Rust 解码兜底二维码
            // 复制路径时序敏感（弹岛延迟敏感）：走单档 512px 快扫；彻底多尺度留给右键判定/懒解码
            try { qrText = (await invoke<string | null>('clipboard_qr_from_data_url', { dataUrl, thorough: false })) ?? null; qrScanned = true; } catch { /* ignore */ }
        }
        // 先派发岛事件（带缩略图/二维码链接，弹岛不等写库），saveClipboard 写库后的二次派发由内容去重跳过
        bus.emit('island:copy', { content: dataUrl, type: 'image', thumb, qrText });
        // 已扫无码写 '' 哨兵（qr_text 非 NULL 不再补扫）；扫描完全不可用留 NULL（列表可见时补解码重试）。
        // 尾参 dataUrl：岛事件语义需要原图（DB 存的是文件引用，见 saveClipboard 注释）
        await repo.saveClipboard(storeContent, 'image', sourceApp, qrScanned ? (qrText ?? '') : null, dataUrl);
        // 写库成功后通知前端列表立即刷新（事件驱动，替代每秒轮询）
        bus.emit('clipboard:changed');
        endTotal({ channel: 'fallback' });
        return true;
    } finally {
        capturingImage = false;
    }
}

/** 停止监听（模块 stop）：反挂文本/图片监听。startListening 无对应停止 API，保持插件级监听 */
export async function stopClipboardListener(): Promise<void> {
    while (unlisteners.length) {
        const off = unlisteners.pop();
        try { off?.(); } catch { /* 反挂失败不阻断其余收尾 */ }
    }
}

/**
 * 显式文本落库（绕过系统剪贴板 watcher）：环盘 Enter 复制等"本应用主动写剪贴板"的场景，
 * 插件 watcher 对自写内容的触发时机不可靠（不同平台可能过滤自身写入，导致复制了却不入库），
 * 显式落库保证"复制即入库 + 列表实时刷新"。与 watcher 触发的 saveClipboard 由
 * ON CONFLICT(content) 幂等去重：双触发时同内容不重复建行，计数双发由抑制窗口压为 +0。
 * 隐私/敏感/忽略名单检查与 watcher 回调同口径。
 */
export async function saveClipboardTextExplicit(text: string): Promise<void> {
    if (!text) return;
    if (isPrivacyPaused()) return;
    if (isSensitiveFilterEnabled() && isSensitiveText(text)) {
        bus.emit('island:notice', 'clip.sensitive_blocked');
        return;
    }
    const sourceApp = await queryForegroundApp();
    if (isIgnoredApp(sourceApp)) return;
    await repo.saveClipboard(text, 'text', sourceApp);
    // 写库成功后通知前端列表立即刷新（与 watcher 回调同款事件驱动）
    bus.emit('clipboard:changed');
}
