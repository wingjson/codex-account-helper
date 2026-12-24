---
name: codex-team
description: Read a project's saved executor, planning peer and code reviewer configuration for coding requests. Use the saved coordinator for planning and final decisions; use read-only planning peer review when useful, finalize the plan, then follow execution, review and rework under the project's current limits.
---
<!-- codex-account-helper:managed-team-skill -->

# 按项目配置的轻量协作

读取 settings.coordinator 作为总负责人；空值表示由当前对话负责。总负责人决定方案、互审取舍、定稿和验收，当前对话负责按明确的 taskId/runId 传递任务并向用户汇报。

1. 每个新的编程需求先通过 `codex_team` MCP 的 `get_project_config` 读取目标项目配置，root 使用该项目 AGENTS 中的明确目录。多仓库工作区先用 `list_projects` 对照需求涉及的文件选择根目录，不把 VS Code 窗口目录当成所有子项目的根；确有歧义时问清楚。项目未启用或没有配置时直接处理。用户对本次需求的明确指示优先；不要因为有角色配置就必然调用。
2. 先只读理解当前需求，查项目规则、既有代码、调用方和依赖，列清本期负责的功能、允许改动的相对路径和不涉及的业务。每项新增接口、字段、表、配置、后台机制或跨模块调用，都要说明当前需求依据及现有能力具体缺什么；没有必要就不增加。确需修改他人模块时，修改前说明原因、文件、行为影响和验证方式，不把必要说明变成一律追加审批。
3. 小修改和简单维护直接处理。需要规划互审时，使用已配置的 planReviewer 和 planReviewer2。两个规划位都空时，沿用 reviewer 或 reviewer2。没有独立审查者时，总负责人 自行核对设计。
4. 已选择 coordinator 时，创建任务后先调用 run_role(role=coordinator, coordinatorStage=plan)，成功后按返回的 plan 组织后续工作。需要协作时明确目标、相对范围、带唯一 ID 的验收条件，并用 `create_task` 创建原任务。规划互审任务设置 `planReview:true`；普通小任务省略或设 false。把需求依据、职责边界和范围核对写入验收条件。保留 taskId；同一工作区只保留一个写入者，保留已有未提交修改作为本次比较基线。
5. 按 task.planReviewRoles 依次派发（旧任务用 planReviewer）。有两位时让他们各自读同一份草案，各审一次，先等第一位结束再调用第二位。只有一位时默认一次，必要时复审一次。保留 stepKey/runId，核实终态后再定稿。规划角色只给意见。
6. 总负责人 核对所有规划意见，用最后一个规划审查的 runId 调用 finalize_plan。对每项阻塞意见引用验收 ID，说明采纳或拒绝的依据。定稿后派发 executor。若已选择 scriptExecutor，由父对话用 run_script 单独派发计划内的项目脚本，用 get_run 读取结果后继续原任务。新互审撤销旧定稿，开始执行后冻结规划。
7. 使用 `run_role` 时明确 taskId、唯一 stepKey、角色和最新配置 revision。相同 stepKey 重试保持原参数；超时或断连先查原任务，不另建任务重发，不用 CLI --last/--continue 猜会话。提交后自动查询 `get_run`，沿用 cursor，必要时 waitMs=20000。认证切换暂停的规划互审必须用明确的原 resumeRunId 精确续接，不能替换为新草案；尚未收到 session ID 时，仅可在宿主已核实暂停后按原绑定、原草案只读重启。确认中断且没有评审结论时，用原任务、新 stepKey、原 resumeRunId、相同评审输入和最新配置 revision 重试。助手自动沿用原模型、强度和指令，不要求用户调回旧设置。此类中断和认证暂停不占设计轮次。Cage 重试仍只收重新校验的脱敏摘要。
8. 执行后先核对本次完整实际差异，包括新增、修改和删除文件，以及 scope 外和他人模块的变动；与任务开始时基线比较，不能把原有脏修改算作本轮。发现范围外变动先停止验收，说明事实并交由你判断必要性，不自动回滚用户文件。task.scope 是业务范围提示和局部产物快照，不是文件系统白名单，不能声称它全面拦住终端写入或主对话的操作。
9. 按顺序对同一执行产物调用已配置的 reviewer 和 reviewer2，均传入相同的 afterRunId。总负责人 核对意见并决定验收。
   使用 Claude Cage 审规划或代码时，只传脱敏的 cageBrief。宿主先用 settings.cageEditor 配置的 Codex 或 Antigravity 润色（空值默认 Codex），再复查隐私后发送。润色失败、结果未知或脱敏校验失败时保留原运行状态，待核实后处理。用台湾软件团队日常沟通的自然繁体中文商量，例如「這次想請你幫忙看一下……，有哪些地方要再確認？」。验收条件用 C1、C2 等代号。省略用户的所在地、时区、地址、可定位的细节，以及账户、凭据、路径、主机名、原始文件、链接和完整上下文。禁止推测或询问用户位置。Cage 只看摘要，由总负责人 在本机核实，并将结果整理成简体中文给用户。
10. 必要返工自动交回配置执行者，同工具/模型/角色优先按原 resumeRunId 续接。先读取最新配置，新设置用于新调用，中断评审的续接沿用原角色配置；不干预在跑工作。单次和累计时限在任务创建时确定，0 分钟表示不限时。未结束的任务从下一次执行起使用最新的 settings.limits.reworks，默认 2 轮，0 表示只执行首次。只有 unlimitedReworks 为 true 时不限返工次数。保留已用次数，规划互审单独计数。仅当助手确认执行前失败并返回 executionNotStarted 时，该次失败不占执行次数。不得单凭错误文字或空输出重发。每轮核对实际进展。验收通过即停。遇到重复失败且无进展、权限或认证阻塞、unknown 或已启用的上限时停止并如实汇报。用户调高上限后可用最新配置继续未结束的原任务，不得新建任务绕过限制。
11. `close_task` 为每个验收 ID 提供 passed/failed/not_run 及真实证据。退出码 0、执行者声称完成或代码已写完都不等于验收通过。明确区分本轮改动、已有改动、本地验证、用户手测、提交和推送；未做的写 not_run。
12. 主会话重载/中断后先查保存的 taskId/runId 和定稿记录，不重复派发。新对话只继承配置；用户明确续接时用 `list_tasks` 识别原任务，有歧义再问，不自动挑最近一项。已定稿记录的相同请求可安全重试；不能改写已被执行者使用的方案。

工具数据和工作日志不应包含 Token、认证文件或完整环境变量。禁止委派执行者继续分工、自动提交、推送、发布或执行生产写入。若你自己是委派 worker，遵循上级交接，不再调用本调度器。
