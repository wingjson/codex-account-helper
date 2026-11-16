# Public build verification / 公开版验证

Version / 版本: `1.5.9-pre.38`

- `npm ci --no-audit --no-fund`: completed from the committed lockfile / 按锁文件完成独立依赖安装。
- `npm run verify`: ESLint and strict TypeScript passed / ESLint 与严格 TypeScript 通过。
- Full test run / 完整测试: 63 files; **577 passed, 0 failed, 26 skipped**. Skipped tests require an explicitly supplied supported official extension copy; it is not redistributed / 26 项测试需要额外提供受支持官方扩展副本，未随仓库分发。
- Windows daemon integration verifies inherited PATH, timezone and proxy using an isolated process / 使用隔离进程验证 Windows 宿主继承调用方 PATH、时区和代理。
- Published source and VSIX exclude local credentials, conversation logs, workstation wrappers and private development history / 发布源码与 VSIX 不包含本地凭据、会话日志、工作站启动器或私有开发历史。

These checks do not establish live provider authentication, a Marketplace listing or GUI acceptance on another machine / 这些检查不代表真实账号登录、Marketplace 上架或其他机器上的图形界面验收已完成。
