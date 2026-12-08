# AI账号助手 · AI Account Helper

[English](README.en.md) · [下载安装包](https://github.com/wingjson/codex-account-helper/releases) · [MIT 许可证](LICENSE.txt)

用于 Windows 上 VS Code 的本地扩展，提供 Codex 账号轮换、原任务恢复、压缩后的新对话交接，以及按项目选择总负责人的轻量协作。单账号也可使用；自动轮换需要至少两个可用账号。

## 功能

- **账号与额度**：导入本机 `auth.json`、查询官方额度、调整账号顺序，达到阈值后选择下一可用账号。
- **账号导出**：点击“导出全部账号”选择保存目录，每个账号生成一个独立的 `*.auth.json`，包含已停用账号。导出文件含登录凭据，在另一台电脑的助手中可多选导入。
- **Antigravity 账号**：在账号管理页保存 VS Code 版 Antigravity 当前登录，再通过官方插件添加另一个 Google 账号。凭据存入 VS Code 安全存储，手动切换后重载窗口并核对原生身份；运行任务或其它 Antigravity 进程会阻止切换。
- **任务恢复**：切号前保存已识别的原对话和运行任务，重载后恢复侧边栏及编辑器位置。停止、完成和发送结果不明的任务按各自状态处理，避免重复执行。
- **压缩后交接**：检测到压缩后等待当前轮次完成，生成有界摘要，在原位置激活全新对话并关闭旧标签，历史记录保留。新标题为 `日期 续接 · 原对话名`。已压缩的旧对话再次工作时也会进入交接；仅查看历史不会触发。保留近期用户原话及原模型、思考等级和可精确继承的权限设置。
- **按项目协作**：配置总负责人、执行者、规划互审和代码审查。总负责人可选择 Codex、Claude Code、Grok、Antigravity 或 Claude Cage，负责方案、定稿和验收；留空沿用当前对话。
- **Cage 沟通**：每次发送前由 Codex 或 Antigravity 实际润色成台湾团队日常沟通的繁体口吻，再次检查位置和本机信息脱敏。面板可选择润色工具、模型和思考强度，留空默认 Codex。结果向用户显示为简体中文。
- **重置卡**：查询官方重置卡、人工确认使用，以及单独开启的临期自动使用。

所有账号、恢复记录和协作配置保存在本机。公开版沿用当前进程的环境与代理设置，不注入开发者的启动器、固定代理或预加载脚本。

## 安装与使用

1. 安装官方 OpenAI Codex 扩展。
2. 从 [Releases](https://github.com/wingjson/codex-account-helper/releases) 下载 `.vsix`。
3. 在 VS Code 扩展页选择 **从 VSIX 安装**，或运行：

   ```powershell
   code --install-extension .\codex-account-helper.vsix
   ```

4. 执行 **开发人员：重新加载窗口**。
5. 从命令面板打开 **AI账号助手：打开账号管理**，导入账号并刷新额度。
6. 在 **配置轻量协作** 中选择角色和本机 CLI，按项目保存。

默认在五小时剩余额度不高于 5% 或周剩余额度不高于 0% 时尝试轮换。当前账号每 60 秒检查一次；明确的额度中断会提前触发查询。自动交接、自动恢复和检查间隔可在 `codexAccountHelper` 设置中调整。

压缩交接会增加一次摘要模型调用。它在当前轮次结束后发生，不会在压缩出现的瞬间中断正在执行的工作。

新对话先确认首轮发送，再命名、加载并激活页面，最后关闭旧标签。只有页面切换完成才记录交接成功；加载失败只重试页面操作，不重发任务。摘要期间有新的工作轮次时，保留换新意图并重新汇总最新进度。发送结果不确定时停止；无法精确继承的权限配置会阻止交接并保留原对话。

## 运行范围

- Windows x64；VS Code 1.101 或更高；Node.js 22.13 或更高用于协作和开发。
- 官方 Codex 更新后，助手会自动核对侧边栏、页面消息和路由的结构。核对通过会安装适配，按 VS Code 的正常更新流程重载当前窗口后生效。结构不匹配时会说明原因，保留现有登录和页面。
- 官方新建页的历史入口无法识别时，编辑器右上角会显示备用历史按钮，可打开当前工作区最近的本地对话。
- CLI 沿用各自已有的安装与登录。可在协作面板指定路径。
- 多个窗口共用同一 VS Code 配置和 Codex home 时，共用本机账号登录；每个窗口分别保存页面恢复记录。
- 项目不附带第三方 CLI、官方扩展文件、账号凭据或本地会话历史。

## 从源码构建

在 Windows 上安装 Node.js 22.13+；构建进程守卫还需要系统的 .NET Framework C# 编译器。

```powershell
npm ci
npm run verify
npm test
npm run package
```

产物为根目录的 `codex-account-helper.vsix`。`src/` 是扩展和协作实现，`media/` 是面板与窄桥接，`test/` 是测试，`tools/WorkerGuard.cs` 是 Windows 进程守卫源码。

部分原生集成测试需要显式提供 `CODEX_BRIDGE_UPSTREAM`，指向受支持版本的官方扩展副本。此副本不在仓库中分发；普通测试使用隔离夹具，不需要真实模型账号。

## 来源与许可

基于 [imskriaz/codex-manager](https://github.com/imskriaz/codex-manager) 的 MIT 代码演进。保留上游署名；来源说明见 [UPSTREAM.md](UPSTREAM.md)，依赖许可见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。

这是独立维护的扩展项目。
