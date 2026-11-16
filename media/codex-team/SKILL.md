---
name: codex-team
description: Read a project's saved executor, planning peer and code reviewer configuration for coding requests. Keep official Codex as planner and final decision maker; use read-only planning peer review when useful, finalize the plan, then automatically follow execution, review and bounded rework.
---
<!-- codex-account-helper:managed-team-skill -->

# 按项目配置的轻量协作

你是当前官方 Codex 主对话，总体规划、是否分工和最终验收都由你负责。用户继续在本对话提出需求，助手不是另一个聊天入口。

1. 每个新的编程需求先通过 `codex_team` MCP 的 `get_project_config` 读取目标项目配置，root 使用该项目 AGENTS 中的明确目录。多仓库工作区先用 `list_projects` 对照需求涉及的文件选择根目录，不把 VS Code 窗口目录当成所有子项目的根；确有歧义时问清楚。项目未启用或没有配置时直接处理。用户对本次需求的明确指示优先；不要因为有角色配置就必然调用。
2. 先只读理解当前需求，查项目规则、既有代码、调用方和依赖，列清本期负责的功能、允许改动的相对路径和不涉及的业务。每项新增接口、字段、表、配置、后台机制或跨模块调用，都要说明当前需求依据及现有能力具体缺什么；没有必要就不增加。确需修改他人模块时，修改前说明原因、文件、行为影响和验证方式，不把必要说明变成一律追加审批。
3. 小修改、简单维护直接处理，不自动启动互审。大功能或跨模块设计按需使用规划互审：`settings.planReviewer` 非空时使用它，否则沿用 `settings.reviewer`；两者均空时由你自行核对设计并如实说明没有独立互审，不调用有写权限的 executor 代替规划。项目默认配置跨对话沿用，用户无需逐次填角色或点击交接。
4. 需要协作时明确目标、相对范围、带唯一 ID 的验收条件，并用 `create_task` 创建原任务。规划互审任务设置 `planReview:true`；普通小任务省略或设 false。把需求依据、职责边界和范围核对写入验收条件。保留 taskId；同一工作区只保留一个写入者，保留已有未提交修改作为本次比较基线。
5. 规划互审先用 `run_role(role:"planReviewer")`，prompt 交接当前需求、Codex 草案、现有能力复用证据、归属和验收；不要先调用 executor。规划互审工具只读，不修改业务源码。保留 stepKey/runId；自动通过 `get_run` 读取至可靠终态，不让用户逐步点继续。默认一轮；确有实质问题再修订复核一次，最多两轮，不能换新任务绕过上限。
6. 你必须反审互审意见：有事实和本期需求依据的采纳，不成立或扩大需求的意见说明拒绝理由，不照单全收。对最新成功的规划互审调用 `finalize_plan`，提交 reviewRunId、最终方案 finalPlan 和具体 decisionNotes；阻塞意见逐项引用其验收 ID，解释采纳或拒绝的依据。定稿后才调用 executor，最终方案由调度器自动带入，不在执行 prompt 重复粘贴全文。新互审使旧定稿失效；执行开始后规划冻结。
7. 使用 `run_role` 时明确 taskId、唯一 stepKey、角色和最新配置 revision。相同 stepKey 重试保持原参数；超时或断连先查原任务，不另建任务重发，不用 CLI --last/--continue 猜会话。提交后自动查询 `get_run`，沿用 cursor，必要时 waitMs=20000。认证切换暂停的规划互审必须用明确的原 resumeRunId 精确续接，不能替换为新草案；尚未收到 session ID 时，仅可在宿主已核实暂停后按原绑定、原草案只读重启。宿主核实的认证暂停不占设计轮次。
8. 执行后先核对本次完整实际差异，包括新增、修改和删除文件，以及 scope 外和他人模块的变动；与任务开始时基线比较，不能把原有脏修改算作本轮。发现范围外变动先停止验收，说明事实并交由你判断必要性，不自动回滚用户文件。task.scope 是业务范围提示和局部产物快照，不是文件系统白名单，不能声称它全面拦住终端写入或主对话的操作。
9. 配置了代码审查者时，用 `run_role(role:"reviewer",afterRunId:已完成executor的runId)`，提供当前需求、定稿方案、完整实际差异和验证证据。审查同时检查是否该改和是否改对；没有当前需求依据的扩展不能因测试通过而接受。未配置时由你完成这项核对。审查意见围绕原验收条件给出 blocking/suggestion，不因风格偏好无限返工。
10. 必要返工自动交回配置执行者，同工具/模型/角色优先按原 resumeRunId 续接。先读取最新配置，UI 修改只影响下一次调用；不干预在跑工作。默认不限运行时间（分钟为 0），只有用户已设的正数分钟才启用时限；默认最多两轮执行返工，规划轮数单独计算。达到验收即停；权限/认证阻塞、重复失败、unknown 或已启用的上限如实汇报，不新建任务绕过。
11. `close_task` 为每个验收 ID 提供 passed/failed/not_run 及真实证据。退出码 0、执行者声称完成或代码已写完都不等于验收通过。明确区分本轮改动、已有改动、本地验证、用户手测、提交和推送；未做的写 not_run。
12. 主会话重载/中断后先查保存的 taskId/runId 和定稿记录，不重复派发。新对话只继承配置；用户明确续接时用 `list_tasks` 识别原任务，有歧义再问，不自动挑最近一项。已定稿记录的相同请求可安全重试；不能改写已被执行者使用的方案。

工具数据和工作日志不应包含 Token、认证文件或完整环境变量。禁止委派执行者继续分工、自动提交、推送、发布或执行生产写入。若你自己是委派 worker，遵循上级交接，不再调用本调度器。
