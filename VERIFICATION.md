# pre.56 切号后恢复三个原任务（2026-11-23）

- 用户窗口 14:44 切号。三个旧轮次均没有完成事件。两个编辑区直到后续用户消息才出现新轮次。侧边栏先执行了此前排队的消息。旧的运行状态接口在本机返回未知，旧版准备重载时允许恢复清单为空。
- 使用官方扩展 26.1117.41037、独立的 VS Code 配置、测试账号和本地模拟模型。每组从空的恢复记录开始，侧边栏和两个编辑区分别执行不同的工作。切号后同时核对每条官方历史、轮次顺序和三个实际聊天页面的文字。
- 自动切号，三个对话均无队列。三个对话各出现一次继续消息，各完成一次续接。手动切号，只在侧边栏输入一条排队消息。三个对话各出现一次继续，侧边栏在续接完成后才处理原排队消息。两组都再次执行恢复，轮次数保持一致。
- pre.55 对照中三个旧任务均收到继续，但侧边栏排队消息一直停在官方的中断暂停状态。pre.56 使用官方队列推迟派发，并在原工作完成后唤醒。回归用例还覆盖某一页打开失败、用户主动停止和发送结果未知。
- ESLint、TypeScript、打包和差异检查通过。全量 720 项通过，27 项跳过。已本机安装并同步官方窗口适配。现用工作窗口何时加载新版，以及在该窗口下次实际切号的结果，仍待观察。

# pre.53 压缩后切换对话的真实窗口验收（2026-11-23）

- 官方 Codex 26.1117.41037 配合本机模拟模型，从没有交接记录的新会话开始。工作轮次内真实发生自动压缩，保持原轮次运行直到助手自行记录等待，再允许任务结束。
- pre.52 在单开编辑器、单开侧边栏时通过。同一原会话同时显示在侧边栏和编辑器时，已发送的续接只在编辑区打开，侧边栏仍显示原会话，交接记录持续停在 `sent`。原始截图会话则停在更早的 `pending` 阶段，两个现象分别核对。
- 最终 pre.53 安装包在三种布局各跑一次，均在原工作轮次结束后只生成一份摘要、一个目标会话和一个续接轮次，续接实际完成，目标输入框就绪、旧页面关闭。已核对目标工作区权限与原轮次一致。
- 将 pre.52 真实卡住的测试窗口和既有记录交给 pre.53，确认两个页面切到已存在的目标。官方线程集合及所有线程的轮次数未变。另用用户原记录和约 24 MiB 日志做只读回放，在模拟窗口确认空闲后仅请求一次摘要。真实用户窗口尚待重载验收。
- 回归测试先在旧版复现双开失败，修复后通过。ESLint、TypeScript、打包、差异检查通过，全量 680 项通过、26 项跳过。

---

# pre.49 官方更新后的页面自适配（2026-11-21 北京时间）

- 启动与官方扩展变化时自动检查侧栏注册、网页消息和路由。每个位置必须匹配唯一，切号前仍检查页面。识别失败保留登录和页面，拒绝覆盖有冲突的适配文件。
- 使用 26.1117.41037 原版宿主、消息和路由文件，改测试副本的版本号为 97.1121.12345。pre.48 拒绝，pre.49 自动安装且重复检查不重写。在独立 VS Code 窗口确认桥接协议 2 和真实侧栏路由。该窗口未登录，未执行真实切号。
- 静态检查、VSIX 打包和全量测试通过（659 通过、0 失败、26 跳过）。本机已安装 pre.49，运行文件和验证产物一致，用户工作窗口未重载。

---

# pre.48 官方 Codex 更新后的手动切号（2026-11-21 北京时间）

- 官方扩展已更新到 26.1117.41037，原适配只接受 26.1111.21308，手动切号在写新登录前被侧栏位置检查挡住。新增经过哈希验证的宿主、消息和路由注入点，沿用原桥接协议。
- ESLint、TypeScript、VSIX 打包通过。全量 654 通过、0 失败、26 跳过。使用同一版官方文件在隔离 VS Code 窗口启动，确认桥接命令已注册，返回协议 2 且能读取真实侧栏路由。隔离窗口未登录，没有执行真实账号切换。
- 本机已安装账号助手 1.5.9-pre.48，当前官方插件的适配文件与安装包一致，重复安装检查返回无修改。用户工作窗口留待当前任务结束后重载。

---

# pre.44 取消后再次压缩（2026-11-19 北京时间）

- 原对话在 09:57:08 完成第 15 次压缩，同一轮于 09:59:38 正常结束。11 月 17 日留下的 `cancelled` 记录让旧版在读日志前直接跳过原会话。新版按取消时已观察到的压缩次数识别后续事件，旧记录以日志时间和取消记录修改时间判定，已有目标或提交结果不确定时保留记录。
- 在回归用例中复现旧版漏切。脱敏回放实际事件确认旧压缩不会重发，新压缩只发起一次摘要。在隔离 VS Code 编辑器中置入旧取消记录，再由官方插件执行一次真实压缩，后台完成摘要、创建新对话及切换。核对日志确认摘要一次，新对话只有一个已完成轮次，旧标签已关闭。
- ESLint、TypeScript、VSIX 打包通过。全量重跑 652 通过、0 失败、13 跳过。首次全量运行中，独立协作宿主启动测试有一次读取 IPC 密钥格式无效，单独复跑和全量重跑均通过。
- 已安装 pre.44，10 个运行文件与构建匹配。VSIX SHA-256: 9bd37fa54bd3d2b9c1a086e7d42aff3fe233b11bf16077b826a9d90d23e7a88b。用户原窗口尚未重载。

---

# pre.42 压缩交接复查（2026-11-18 北京时间）

- 补查并复现三条路径：摘要完成后二次核对收到未知状态时误取消；新对话已创建时日志追赶导致误取消；原生窗口未就绪在发送前抛错却被记为提交结果未知。修复后暂时不可核对会保留阶段，明确未发送会重试，提交结果未知仍停住。
- 使用最终 VSIX 和官方 26.1111.21308 在独立 VS Code 配置中分别进行编辑器与侧边栏真实验收，均由后台检测实际压缩并发起摘要。两次均自动创建新对话，续接实际完成，目标页面激活且输入框就绪，原页面已关闭；逐条核对目标日志确认只提交了一个轮次。
- 全量测试 645 通过、0 失败、13 跳过。使用当前官方版本的原始文件补齐并执行 13 个桥接用例，另 13 个旧版历史页用例缺相应资源。ESLint、TypeScript 和 VSIX 打包通过。
- 已安装 pre.42，10 个实际运行文件与验收包逐项相同。VSIX SHA-256: 9a4ae14aa9b14fd2e6fc5d0fa23eb55ceb75070c537427434ea664e53e7c8d83。现有工作窗口未重载，真实测试只使用独立的合成对话。

---

# pre.41 压缩交接修复（2026-11-18 北京时间）

- 实例：内网打包对话 14:20:27 记录压缩，14:28:02 同一轮写入 task_complete。期间及之后官方 IPC 多次断线。未见助手提交摘要。14:39 的取消记录对应后来的用户停止，未将它当作前一轮原因。
- 修改：交接检查与账号轮询、恢复快照及重置卡检查独立。摘要调用能确定未提交时保留待处理状态，下次从原轮次重新校验。官方回复未确认时仍停止重发。
- 三项新回归在 pre.40 复现，修复后通过。以这次的 8,300,151 字节压缩行大小和原正常完成事件做脱敏回放，模拟提交前断开后成功交接，目标创建、首轮发送及页面打开各一次。回放中的官方调用均模拟，未在用户原对话提交。
- npm run verify 和 npm run package 通过。全量 628 通过、0 失败、26 跳过（需提供隔离的官方扩展文件）。
- 已安装 pre.41，VS Code CLI 选中新版，10 项运行文件与构建匹配。VSIX SHA-256: e293a3036d76911f96eee842b2ff3e4cd4eb7b9582face0fbd01cc83e767c1dc。现有窗口尚未重载，真实页面换新需在重载后验证。

---

# Public build verification / 公开版验证

Version / 版本: `1.5.9-pre.40`

- Dependencies retain the previously installed lockfile versions; this patch changes no dependency versions / 沿用已安装的锁文件依赖，本次未变更依赖版本。
- `npm run verify`: ESLint and strict TypeScript passed / ESLint 与严格 TypeScript 通过。
- Full test run / 完整测试: 63 files; **625 passed, 0 failed, 26 skipped**. Skipped tests require an explicitly supplied supported official extension copy; it is not redistributed / 26 项测试需要额外提供受支持官方扩展副本，未随仓库分发。
- Live acceptance on 2026-11-17 with official extension 26.1111.21308 / 真实验收：隔离 VS Code 配置中，由助手自身后台监控完成官方压缩、原会话摘要、新建会话、首轮续接及页面打开；新会话已完成回复。The actual background monitor handled official compaction, source summary, new-thread creation, first-turn continuation and page opening; the target turn completed.
- Both editor and sidebar live acceptance verified the fresh page was active with a ready composer, the old route/tab was gone, the new name was `2026-11-17 续接 · original name`, and the summary reached the new thread / 编辑器与侧边栏分别完成真实页面验收：新对话已激活且输入框就绪、旧路由及标签消失、标题关联原主题、摘要已送达新会话。
- Live source and target retained identical cwd, model, effort, approval policy, sandbox, permission profile, disabled plugins, summary preference and service tier. The target had exactly one turn and no tool calls / 实测源、目标执行设置一致；目标恰有一轮，无工具调用。
- Regression coverage includes historical compaction during resumed work, current UserMessage journal events, first-turn connection ownership, turn-start invalidation, uncertain sends and opening retries without resending / 回归覆盖旧压缩会话继续工作、新版用户日志事件、首轮连接归属、已开始轮次失效、发送不确定及页面重试不重发。
- Adapter update checks use the currently installed helper's files instead of a stale window's installation path / 页面适配更新读取当前已安装助手的文件，不再使用旧窗口保留的安装路径。
- Windows daemon integration verifies inherited PATH, timezone and proxy using an isolated process / 使用隔离进程验证 Windows 宿主继承调用方 PATH、时区和代理。
- Published source and VSIX exclude local credentials, conversation logs, workstation wrappers and private development history / 发布源码与 VSIX 不包含本地凭据、会话日志、工作站启动器或私有开发历史。

Live acceptance used the default collaboration mode and danger-full-access profile. Unrepresentable permission profiles and planning-only sessions remain blocked rather than changing permissions. This does not establish Marketplace availability or GUI acceptance on another machine / 真实验收使用默认协作模式与完全访问权限；无法精确继承的权限配置及仅规划会话仍停止交接。这不代表 Marketplace 上架或其他机器上的界面验收已完成。


# pre.54 AI账号助手与可选总负责人验收（2026-11-23）

- 显示名称、命令面板、设置标题和账号面板统一为 AI账号助手。
- 协作页新增总负责人，可选 Codex、Claude Code、Grok、Antigravity、Claude Cage；空值沿用当前对话。真实调度记录包含方案、定稿及验收阶段，执行和关闭任务会检查相应结果，旧配置和旧任务兼容。
- Cage 每次发送前实际运行 Codex 或 Antigravity Neon 进行台湾繁体口吻润色，随后重新校验位置、身份及本机信息。空配置默认 Codex。模拟覆盖润色失败、结果未知、隐私信息、取消与认证切换，以上情况均保持 Cage 未发送。
- npm run verify 通过，TypeScript 严格检查和 ESLint 通过。全量测试 695 项通过、27 项跳过。安装包构建通过。
- 使用隔离项目和原生工具，真实验证 Codex 润色后向 Cage Haiku 发送脱敏摘要，收到有效方案。润色正文 106 字，Cage 回报模型 claude-haiku-5-5；已检查方案内容及简体回传。Neon 润色分支通过模拟测试。
- 本机安装 local-tools.codex-account-helper@1.5.9-pre.54，已核对安装副本的 extension、host、MCP、team.js 和 Skill 与验收源码生成内容一致。VSIX SHA256 e794ea3e241c04791108cfe9f2e57f43f685fa77fc97f87959439f9773c81b84。
- 本轮从已有脏工作区建立独立比较基线，核对了实际增量。未提交或推送。当前已打开窗口仍需按正常扩展更新流程重载后显示新版。
