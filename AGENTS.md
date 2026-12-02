# 记忆年轮 · 开发约定

## 发布节奏（重要，优先级最高）

- **日常改动不发版。** 改代码、改文档、修 bug 都只做本地修改，**不**修改 `package.json` 的 `version`、**不** `git push`、**不**打 tag、**不**创建 GitHub Release、**不** `npm publish`。
- **只有用户明确要求发版时**（例如说「发版」「发布一版」「提到 0.1.x」「推 GitHub / 发 npm」），才执行完整发布流程。
- 判断标准：**一次改动请求 ≠ 一次发版请求。** 即使改动已完成并通过自测，也不要顺手发版。
- 不确定时先问一句「这次要发版吗？」，不要默认发。

## 发版检查清单

1. 统一版本号：`package.json` 的 `version` 与 `client.js` 的 `CLIENT_VERSION` 保持一致。
2. 在 `CHANGELOG.md` 顶部新增该版本条目（中文在上、英文在下）。
3. 语法检查：`node --check index.js` 与 `node --check client.js`。
4. 涉及 Host 代码时重载插件（`plugin_manager` 禁用 → 启用），确认 `/memory-rings/api/state` 正常；只改 Client 时代码刷新页面即可。
5. 提交并推送：`git push`（远端 `ssh://git@ssh.github.com:443/AyaoJies/dsh-memory-rings-plugin.git`）。
6. 打标签并推送：`git tag -a vX.Y.Z` → `git push origin vX.Y.Z`。
7. GitHub Release：本机没有 `gh`、也没有 `GITHUB_TOKEN`，需由用户在网页完成（打开预填好的 `releases/new?tag=...` 页面并粘贴说明）。
8. npm 发布：`npm publish --registry=https://registry.npmjs.org`（必须显式指定官方源，全局源是 npmmirror 镜像）。
9. 发布后核对：`npm view dsh-memory-rings-plugin version --registry=https://registry.npmjs.org`、远端 tag 与 HEAD 一致。

## 代码约定

- Host 与 Client 是同一个包的两半：`index.js`（Host，`export function apply(ctx)`）与 `client.js`（`window.__ModuleLoader__.load`）。
- 设置项持久化在插件自己的数据库 `meta` 表（`cfg.*` 键），不要写进 DSH 配置。
- 文档一律中英对照：一段中文，紧跟同一段英文。
- 模型 id 与显示名要区分：配置里存 `deepseek-flash`，界面显示 `DeepSeek-V4.1-Flash`。
- 写文件用 UTF-8（不带 BOM）、LF 行尾。
