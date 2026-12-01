//! 装配根（截图工具版）：仅保留 snip / ai / db / commands 域——
//! 域模块在此注册插件、登记命令清单；各域自身不感知装配细节。

mod ai;
mod clipboard;
mod commands;
mod core;
mod db;
mod snip;

use std::sync::Arc;
use tauri::Manager;

use clipboard::image_store::FsImageStore;
use core::traits::ImageStoreHandle;

// 对外（tests/ 集成测试）公共 API：DIB 结构解析（snip 测试参照）、数据库迁移链、AI 引擎 base_url 规整
pub use clipboard::thumb;
pub use db::migrations;
pub use ai::engine;
pub use snip::capture;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_clipboard::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:s1d3_board.db", db::migrations::migrations())
                .build(),
        )
        .setup(|app| {
            // 依赖注入装配（State 不进 invoke 载荷的语义见 traits.rs）：
            // 截图入库/OCR 经 image_store 读写 imgfile: 引用，需要 FsImageStore 注入
            app.manage(ImageStoreHandle(Arc::new(FsImageStore::new(app.handle().clone()))));
            // 主窗口冷启动居中：按所在显示器实际尺寸/DPR 居中（跨分辨率自适应）；
            // 仅建窗时执行一次，后续 Ctrl+I 唤出位置由前端 applyPopupPosition（弹出位置模式）接管
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.center();
            }
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .on_tray_icon_event(|tray, event| {
            // 托盘点击转发给前端：自绘托盘菜单（tray-menu 窗口）由 JS 侧定位显示。
            // 项目版本的 @tauri-apps/api TrayIcon 无 JS 事件订阅 API，只能 Rust 转发。
            // 仅转发单击松开（Up）帧避免 Down/Up 双发；左右键都转发（与原原生菜单行为一致）
            if let tauri::tray::TrayIconEvent::Click {
                button_state: tauri::tray::MouseButtonState::Up,
                position,
                ..
            } = &event
            {
                use tauri::Emitter;
                // 只转发 position（点击光标物理坐标，恒有效）：实测部分 Windows 环境
                // rect 上报全 0，不能作为定位依据；菜单以光标为锚
                let _ = tray.app_handle().emit("tray-click", serde_json::json!({ "position": position }));
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::menu::set_menu_theme,
            commands::lifecycle::quit_app,
            ai::engine::ai_test_connection,
            ai::engine::ai_complete,
            ai::engine::ai_vision_complete,
            ai::secret::ai_key_get,
            ai::secret::ai_key_set,
            snip::capture::snip_capture_screen,
            snip::capture::snip_crop_region,
            snip::capture::snip_write_clipboard_dib,
            snip::capture::snip_windows_at_point,
            snip::capture::snip_export_file,
            snip::capture::snip_capture_region,
            snip::capture::snip_scroll_at,
            snip::capture::snip_read_preview,
            snip::capture::snip_stitch_vertical,
            snip::capture::snip_upload_image,
            snip::ocr::snip_ocr_region,
            snip::ocr::snip_ocr_languages,
            snip::ocr::snip_ocr_boxes,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
