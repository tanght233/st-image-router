# 项目规则

## 每次修改必须提交并推送

- 每次对仓库做修改（代码、UI、样式、测试、示例、文档等）完成后，必须立即 `git add` 目标文件、创建 `git commit`，并推送 `git push origin main`。除非用户明确要求本轮不要提交/推送，否则不得把已完成的修改留在未提交状态。
- 提交前必须运行测试（推荐 `npm.cmd test`，本机 `npm.ps1` 可能被策略禁用）；测试不通过不得把该修改当作完成交付。
- 不得提交 `settings.json`、`HANDOFF.md`、`backups/`、API Key、临时预览或其他本机私有/密钥数据；提交前检查 `git status`。
- 推送若遇到网络失败（域名解析、HTTPS 挂起、连接重置等）：本地 commit 必须保留，立即重试；挂起时可改用 `git -c http.version=HTTP/1.1 push origin main`。本机系统代理当前为 `http://127.0.0.1:7890`；直连被重置时使用 `git -c http.proxy=http://127.0.0.1:7890 -c https.proxy=http://127.0.0.1:7890 -c http.version=HTTP/1.1 push origin main`。推送完成后必须核对远端 `main` 与本地 HEAD 一致。
- 每次握手/交接更新 `HANDOFF.md` 时写明当前 HEAD 与是否已推送；不要把未推送状态留到下一轮。
