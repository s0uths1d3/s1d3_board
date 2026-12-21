//! 剪贴板图片缩略图（灵动岛显示提速）+ 二维码识别：复制图片时前端经插件读原图 base64（数 MB），
//! 岛窗口整包接收 + 全图解码是复杂图片显示慢的根因。剪贴板位图在 Rust 侧本就是
//! 解码好的像素数据——resize + PNG 编码毫秒级完成，前端/岛全程只传几十 KB 小图。
//! 同一次解码顺手做二维码扫描（quircs：C 库 quirc 绑定）：识别出 QR 内容随缩略图一并返回，
//! 前端据此在灵动岛显示链接、Ctrl+B 环盘把链接当文本切分，避免二次跨 IPC 传大图。
//! 缩略图仅 Windows 实现（CF_DIB 解析）；其他平台返回 None，前端回退原图链路（行为不劣化）。
//! 二维码补解码命令 clipboard_qr_from_data_url 为纯 Rust 实现，全平台可用。

/// 剪贴板图片处理结果：thumb = 岛显示缩略图（data URL，None 回退原图）；
/// qrText = 图片中识别出的二维码文本（非二维码/解码失败为 None）
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageInfo {
    pub thumb: Option<String>,
    pub qr_text: Option<String>,
}

/// 读取当前剪贴板图片并缩略（高 ≤ max_h，只缩不放）+ 二维码扫描。
/// 剪贴板打开冲突（插件轮询并发持有）时短暂重试，仍失败返回 None 由前端兜底。
#[tauri::command]
pub fn clipboard_image_thumb(max_h: u32) -> Option<ClipboardImageInfo> {
    platform_impl(max_h)
}

/// 从 data URL（base64 图片）解码二维码文本：存量图片条目补识别 / 右键判定用。
/// thorough=true（默认）走多尺度彻底扫描（512/1024/2048 三档，慢但全）；
/// false 走单档 512px 快扫（复制路径时序敏感）。按真实字节嗅探格式；无码/失败返回 None。
#[tauri::command]
pub fn clipboard_qr_from_data_url(data_url: String, thorough: Option<bool>) -> Option<String> {
    use base64::Engine;
    let b64 = data_url.split_once("base64,").map(|(_, b)| b).unwrap_or(&data_url);
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).ok()?;
    let img = image::load_from_memory(&bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    let rgba = img.to_rgba8().into_raw();
    if thorough.unwrap_or(true) {
        scan_qr_thorough(w, h, &rgba)
    } else {
        scan_qr_rgba(w, h, &rgba)
    }
}

#[cfg(target_os = "windows")]
fn platform_impl(max_h: u32) -> Option<ClipboardImageInfo> {
with_clipboard_dib(|w, h, rgba| {
    let thumb = thumb_png(w, h, rgba, max_h);
    let qr_text = scan_qr_rgba(w, h, rgba);
    Some(ClipboardImageInfo { thumb, qr_text })
})
}

/// 剪贴板图片探测（灵动岛 80ms 快速轮询用）：返回系统剪贴板序列号 + 是否含 CF_DIB。
/// GetClipboardSequenceNumber / IsClipboardFormatAvailable 不打开剪贴板、纳秒级返回，
/// 轮询零负担；前端据序列号变化立即触发 clipboard_capture_image（图片检测从插件
/// watcher 的 ~100-200ms 轮询延迟压到 ≤80ms）。
#[tauri::command]
pub fn clipboard_image_probe() -> ClipboardImageProbe {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::DataExchange::{
            GetClipboardSequenceNumber, IsClipboardFormatAvailable,
        };
        unsafe {
            ClipboardImageProbe { seq: GetClipboardSequenceNumber(), has_dib: IsClipboardFormatAvailable(8u32) != 0 }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        ClipboardImageProbe { seq: 0, has_dib: false }
    }
}

/// 探测结果：seq = 剪贴板全局序列号（内容一变就自增）；has_dib = 是否有位图可捕获
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageProbe {
    pub seq: u32,
    pub has_dib: bool,
}

/// 打开剪贴板读 CF_DIB 解析为 RGBA 交给回调消费（thumb / capture 共用）。
/// 剪贴板是全局互斥资源：clipboard 插件的 200ms 轮询可能正持有打开状态，
/// OpenClipboard 失败短暂重试（10ms × 3），仍失败放弃（宁缺勿错）。
#[cfg(target_os = "windows")]
fn with_clipboard_dib<T>(consume: impl FnOnce(u32, u32, &[u8]) -> Option<T>) -> Option<T> {
use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
use windows_sys::Win32::Foundation::HGLOBAL;
use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
unsafe {
    let mut opened = false;
    // 25ms × 8（约 200ms 窗口）：clipboard 插件 200ms 停等轮询常正持有打开状态，
    // 重试太短（旧 10ms×3）会频繁让快速通道失败掉进旧链路（数 MB 往返，慢数倍）
    for _ in 0..8 {
        if OpenClipboard(std::ptr::null_mut()) != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    if !opened {
        return None;
    }
    let result = (|| {
        // 8 = CF_DIB：BITMAPINFOHEADER（+调色板/掩码）+ 原始像素
        let h = GetClipboardData(8u32);
        if h.is_null() {
            return None;
        }
        let hglobal = h as HGLOBAL;
        let size = GlobalSize(hglobal);
        if size == 0 {
            return None;
        }
        let ptr = GlobalLock(hglobal) as *const u8;
        if ptr.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(ptr, size);
        let decoded = parse_dib(bytes);
        GlobalUnlock(hglobal);
        let (w, h, rgba) = decoded?;
        consume(w, h, &rgba)
    })();
    CloseClipboard();
    result
}
}

// ===================== 复制快速通道：单命令捕获 =====================

/// 单命令捕获结果：file_ref = 原图落盘引用（DB 直接存）；thumb = 岛显示缩略图；
/// qr_text = 二维码文本。原图 data URL 不随命令返回（多 MB 跨 IPC 是延迟大头），
/// 前端按需读盘（见 platform_capture 注释）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedClipboardImage {
    pub file_ref: String,
    pub thumb: Option<String>,
    pub qr_text: Option<String>,
}

/// 复制图片快速通道（取代旧三段串行链路）：剪贴板位图读一次，PNG 落盘 +
/// 缩略图 + 二维码扫描一并完成。旧链路「插件 readImageBase64（多 MB IPC）→
/// save_clipboard_image（多 MB 回传落盘）→ clipboard_image_thumb（重复读剪贴板）」
/// 把数 MB 原图跨进程搬运 3 次，串行排队是截图后延迟入列的主因；快速通道
/// 原图只随本命令返回一次。async 定义使落盘/编码离开主线程。
/// 捕获失败（非 Windows/剪贴板锁冲突/格式不支持/超限）返回 None，前端回退旧链路。
#[tauri::command]
pub async fn clipboard_capture_image(
    app: tauri::AppHandle,
    max_h: u32,
) -> Option<CapturedClipboardImage> {
    platform_capture(&app, max_h)
}

#[cfg(target_os = "windows")]
fn platform_capture(app: &tauri::AppHandle, max_h: u32) -> Option<CapturedClipboardImage> {
    // 性能埋点：捕获命令分段计时（encode 落盘 / thumb / qr），println 输出到 dev 终端
    let t_total = std::time::Instant::now();
    let result = with_clipboard_dib(|w, h, rgba| {
        // 原图 PNG 只编码一次（Fast 压缩档，见 encode_rgba_png）：字节直接落盘。
        // 原图 data URL 不再随命令返回——多 MB 字符串跨 IPC 是截图入列/弹岛慢的
        // 大头，前端按需经 read_clipboard_image_file(s) 拉取（OS 页缓存，读刚刚写
        // 的文件近乎零成本）；编码失败/超限返回 None 整体回退旧链路
        let t = std::time::Instant::now();
        let png_bytes = crate::clipboard::image_store::encode_rgba_png(w, h, rgba)?;
        let encode_ms = t.elapsed().as_millis();

        let t = std::time::Instant::now();
        let file_ref = crate::clipboard::image_store::save_png_bytes_image(app, &png_bytes)?;
        let save_ms = t.elapsed().as_millis();

        let t = std::time::Instant::now();
        let thumb = thumb_png(w, h, rgba, max_h);
        let thumb_ms = t.elapsed().as_millis();

        let t = std::time::Instant::now();
        let qr_text = scan_qr_rgba(w, h, rgba);
        let qr_ms = t.elapsed().as_millis();

        println!(
            "[perf] clipboard_capture_image size={w}x{h} encode={encode_ms}ms save={save_ms}ms thumb={thumb_ms}ms qr={qr_ms}ms"
        );
        Some(CapturedClipboardImage { file_ref, thumb, qr_text })
    });
    println!("[perf] clipboard_capture_image total={}ms", t_total.elapsed().as_millis());
    result
}

#[cfg(not(target_os = "windows"))]
fn platform_capture(_app: &tauri::AppHandle, _max_h: u32) -> Option<CapturedClipboardImage> {
// macOS/Linux 暂无缩略/落盘链路：返回 None，前端回退旧链路（行为不劣化）
None
}

/// 二维码快速扫描（复制时序敏感路径）：RGBA 像素 → 等比缩到 ≤512px（Triangle 均值降采样，
/// 避免点采样混叠破坏 QR 模块网格）→ 逐像素灰度化 → rqrr 网格检测 + 解码。
/// 无码/失败返回 None（零成本跳过，不影响非二维码图片链路）；彻底识别走 scan_qr_thorough。
pub fn scan_qr_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<String> {
    let img = image::RgbaImage::from_raw(w, h, rgba.to_vec())?;
    scan_at_scale(&img, SCAN_MAX)
}

/// 二维码彻底扫描（右键判定/懒解码路径）：依次尝试 512 / 1024 / 2048px 三档缩放
/// （任一档成功即返回）。小码嵌大图（截图角落）在低档失败、高档成功；细模块大码
/// 在低档即可解码，高档兜底。三档全失败返回 None。
pub fn scan_qr_thorough(w: u32, h: u32, rgba: &[u8]) -> Option<String> {
    let img = image::RgbaImage::from_raw(w, h, rgba.to_vec())?;
    for target in [SCAN_MAX, 1024, 2048] {
        if let Some(text) = scan_at_scale(&img, target) {
            return Some(text);
        }
    }
    None
}

/// 快速档目标尺寸（复制路径单尺度扫描用）
const SCAN_MAX: u32 = 512;

/// 单档扫描：最长边 > target 时 Triangle 降采样（面积均值，抗混叠），否则按原图；
/// BT.601 整数灰度 → rqrr 自适应二值化 + 网格检测 + 解码，返回首个非空文本。
fn scan_at_scale(img: &image::RgbaImage, target: u32) -> Option<String> {
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return None;
    }
    let long = w.max(h);
    let scaled: image::RgbaImage = if long > target {
        let s = target as f64 / long as f64;
        let nw = ((w as f64 * s).round() as u32).max(1);
        let nh = ((h as f64 * s).round() as u32).max(1);
        image::imageops::resize(img, nw, nh, image::imageops::FilterType::Triangle)
    } else {
        img.clone()
    };
    let (sw, sh) = (scaled.width() as usize, scaled.height() as usize);
    let rgba = scaled.as_raw();
    let mut gray: Vec<u8> = vec![0; sw * sh];
    for (i, px) in rgba.chunks_exact(4).enumerate() {
        // ITU-R BT.601 整数近似灰度（77/151/28），QR 阈值检测对灰度精度不敏感
        gray[i] = ((px[0] as u32 * 77 + px[1] as u32 * 151 + px[2] as u32 * 28) >> 8) as u8;
    }
    // quircs（C 库 quirc 绑定）识别：内置 Otsu 自适应二值化 + 网格检测 + 纠错解码，
    // 对 Logo 遮挡码（微信/QQ 群二维码）的识别强于 rqrr。逐个解码取首个非空文本。
    let mut decoder = quircs::Quirc::new();
    for code in decoder.identify(sw, sh, &gray) {
        let Ok(code) = code else { continue };
        if let Ok(data) = code.decode() {
            let text = String::from_utf8_lossy(&data.payload).trim().to_string();
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

/// 解析 CF_DIB 内存布局 → (宽, 高, RGBA 像素)。
/// 仅支持 24/32bpp 的 BI_RGB(0) / BI_BITFIELDS(3)——主流截图与图片工具的产出形态，
/// 其余格式（16bpp/压缩）返回 None 由前端兜底。
#[cfg(target_os = "windows")]
pub fn parse_dib(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if bytes.len() < 40 {
        return None;
    }
    // 读取小端 u32/i32：越界返回 None（闭包显式 Option，调用处 ? 传播）
    let rd_u32 = |o: usize| -> Option<u32> {
        Some(u32::from_le_bytes(bytes.get(o..o + 4)?.try_into().ok()?))
    };
    let rd_i32 = |o: usize| -> Option<i32> {
        Some(i32::from_le_bytes(bytes.get(o..o + 4)?.try_into().ok()?))
    };
    let header_size = rd_u32(0)? as usize;
    if header_size < 40 || header_size > bytes.len() {
        return None;
    }
    let w = rd_i32(4)?;
    let height = rd_i32(8)?;
    let bpp = u16::from_le_bytes(bytes.get(14..16)?.try_into().ok()?) as u32;
    let compression = rd_u32(16)?;
    if w <= 0 || height == 0 || !matches!(bpp, 24 | 32) {
        return None;
    }
    if !matches!(compression, 0 | 3) {
        return None;
    }
    let top_down = height < 0;
    let h = height.unsigned_abs();
    let w = w as u32;
    // 像素数据偏移：header（V4/V5 头内嵌掩码）+ BI_BITFIELDS 时旧式头（40B）后的 3 个 mask
    let mut offset = header_size;
    if compression == 3 && header_size < 108 {
        offset += 12;
    }
    let stride = ((w * bpp + 31) / 32 * 4) as usize;
    if bytes.len() < offset + stride * h as usize {
        return None;
    }
    // u64 计算像素总量，防超大图 w*h*4 溢出 u32
    let total = (w as u64) * (h as u64) * 4;
    let mut rgba = vec![0u8; total as usize];
    for y in 0..h as usize {
        // DIB 默认 bottom-up（biHeight 正值），翻转为自上而下
        let src_y = if top_down { y } else { h as usize - 1 - y };
        let row = &bytes[offset + src_y * stride..];
        for x in 0..w as usize {
            let dst = &mut rgba[(y * w as usize + x) * 4..][..4];
            if bpp == 32 {
                // BGRA → RGBA（标准 mask：R 0x00FF0000 / G 0x0000FF00 / B 0x000000FF）
                dst[0] = row[x * 4 + 2];
                dst[1] = row[x * 4 + 1];
                dst[2] = row[x * 4];
                dst[3] = row[x * 4 + 3];
            } else {
                dst[0] = row[x * 3 + 2];
                dst[1] = row[x * 3 + 1];
                dst[2] = row[x * 3];
                dst[3] = 255;
            }
        }
    }
    // 截图等来源的 alpha 位常无效（全 0）：按不透明兜底，防整图透明不可见
    if bpp == 32 && !rgba.chunks_exact(4).any(|px| px[3] != 0) {
        for px in rgba.chunks_exact_mut(4) {
            px[3] = 255;
        }
    }
    Some((w, h, rgba))
}

/// RGBA 像素 → 缩略图 data URL（高 > max_h 时只缩不放，Triangle 滤镜）。
/// 仅岛显示缩略图链路使用（384px 小图，Default 压缩毫秒级）；原图落盘/data URL
/// 已由 image_store::encode_rgba_png（Fast 档）单次编码承担，此处不再参与。
#[cfg(target_os = "windows")]
/// RGBA → 缩略图 PNG data URL（高度超 max_h 时 Triangle 缩放）。pub(crate)：
/// snip 裁剪结果复用同款缩略图（岛显示 384px 档）。
pub(crate) fn thumb_png(w: u32, h: u32, rgba: &[u8], max_h: u32) -> Option<String> {
    use base64::Engine;
    use std::io::Cursor;
    let img = image::RgbaImage::from_raw(w, h, rgba.to_vec())?;
    let scale = if h > max_h {
        max_h as f64 / h as f64
    } else {
        1.0
    };
    let out: image::DynamicImage = if scale < 1.0 {
        let nw = ((w as f64 * scale).round() as u32).max(1);
        let nh = ((h as f64 * scale).round() as u32).max(1);
        image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Triangle).into()
    } else {
        img.into()
    };
    let mut png = Cursor::new(Vec::new());
    out.write_to(&mut png, image::ImageFormat::Png).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png.into_inner())
    ))
}

#[cfg(not(target_os = "windows"))]
fn platform_impl(_max_h: u32) -> Option<ClipboardImageInfo> {
    // macOS/Linux 暂不实现缩略：返回 None，前端回退原图链路（与既有行为一致，不劣化）
    None
}


