# Release 清理与恢复手册（2026-12-04）

## 已执行的操作

1. `dev` 分支全部 40 个提交以 `--no-ff` 合并进 `main`（合并提交 `d9087db`）
2. 版本号升至 0.6.0（`tauri.conf.json` / `Cargo.toml` / `Cargo.lock`），`CHANGELOG.md` 增补 0.6.0 小节（`54082d2`）
3. 推送 `main`，推送轻量 tag `v0.6.0` → CI 三平台构建成功，release 自动创建（6 个资产：exe / msi / dmg / deb / AppImage / rpm）
4. 删除了除 v0.6.0 外的全部 8 个 release（**仅删 release，git 标签全部保留**）

### 被删除的 release 与对应 tag（标签仍在仓库中，可恢复）

| tag | 指向提交 | 日期 |
|---|---|---|
| v0.5.1 | `1f4f257` | 2026-10-12 |
| v0.5.0 | `e9a04f8` | 2026-10-09 |
| v0.4.0-preview | `7c2dc15` | 2026-09-21 |
| v0.3.1 | `49ab3a1` | 2026-09-08 |
| v0.3.0 | `ca2d3be` | 2026-09-05 |
| v0.2.1 | `ac95c4c` | 2026-08-31 |
| v0.2.0 | `3567aa9` | 2026-08-30 |
| v0.1.0 | `70d351a` | 2026-08-25 |

### 删除造成的不可逆损失

- 各旧 release 的**发布说明正文**（v0.4.0 起可按 `CHANGELOG.md` 对应小节重建，v0.3.1 及更早无本地记录）
- 各旧 release 的**安装包资产**（可通过 CI 从对应 tag 重新构建，见下文）

git 标签、源码提交历史、CI 构建配置均未受影响。

## 恢复操作

前置条件：`gh auth login`（或设置 `GH_TOKEN`）；仓库 Secrets（`TAURI_SIGNING_PRIVATE_KEY` 等）仍在。

### 恢复单个旧版本（以 v0.5.1 为例）

**推荐：CI 重新构建资产并自动重建 release**

```powershell
# 注意 --ref 必须指定 tag 名，否则 checkout 的是 main 当前代码而非该版本代码
gh workflow run release.yml --ref v0.5.1 -f tag=v0.5.1
```

或网页操作：GitHub → Actions → "Build and Attach to Release" → Run workflow →
分支下拉框**手动输入 tag 名**（如 `v0.5.1`）→ tag 输入框填同名 → 运行。

构建完成后 softprops 会自动创建 release（正文为 `CHANGELOG.md` 全文），随后修正标题与说明：

```powershell
gh release edit v0.5.1 --title "v0.5.1" --notes "<发布说明，v0.4.0+ 可复制 CHANGELOG.md 对应小节>"
```

### 只重建 release 记录、不重新构建安装包

```powershell
gh release create v0.5.1 --target 1f4f257 --title "v0.5.1" --notes "<发布说明>"
```

### 特殊情况

- `v0.4.0-preview` 恢复时加 `--prerelease`
- 批量恢复：对上表逐个 tag 重复上述步骤
- 注意：workflow 的 push tag 触发只对**新推送的 tag** 生效；旧 tag 已存在，直接 `git push origin v0.5.1` 不会触发构建，必须走 `workflow_dispatch`

## 防误操作提示

- 删除 release（GitHub API `DELETE /releases/{id}`）不会删除 git 标签；反之删标签不影响 release
- 当前 release 恢复流程依赖仓库 Secrets，请勿在清理时删除 Actions secrets
