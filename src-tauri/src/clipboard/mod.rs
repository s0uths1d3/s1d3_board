//! 剪贴板域（截图工具版仅保留图片文件存取与 DIB 解析）：
//! `image_store` 提供 imgfile: 引用的存取与 data URL 编解码（snip 入库/OCR 使用）；
//! `thumb::parse_dib` 供 snip_capture 集成测试作为 DIB 结构解析参照使用。

pub mod image_store;
pub mod thumb;
