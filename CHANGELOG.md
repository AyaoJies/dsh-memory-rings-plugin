# 更新日志 · Changelog

## 0.1.4 — 2026-12-05

- 检索工具输出精简：年月日只返回摘要；小时返回每小时的「时间 + 摘要」，单会话单小时额外给出每轮用户输入前 100 字、时间与轮次号。
- Slimmer tool payloads: year/month/day return the summary only; hours return time + summary, and a single hour in one session also lists each turn's first 100 user characters with time and turn number.
- 三个工具统一支持 `sessionId` 与分页（`page` / `total` / `hasMore`，每页 20 条），跨会话结果附带会话标题 `title`。
- All tools accept `sessionId` and page with `page` / `total` / `hasMore` (20 per page); cross-session results carry a `title`.
- `memory_turn` 改为 `turnNos` 数组查询：单个编号只给问与答，`includeSteps=true` 才附带工具调用与结果，多个编号永远不带步骤。
- `memory_turn` now takes a `turnNos` array: one number returns the question and answer only, `includeSteps=true` adds tool calls and results, several numbers never include steps.
- 天/月/年摘要改为「每小时/每天/每月一行」，输入先压成一行再喂模型，去掉重复的日期前缀，并在提示词里限制每行 256 字（不做代码截断）。
- Day/month/year summaries are now one line per hour/day/month, feed a single flattened line per child, drop duplicated date prefixes, and ask for at most 256 characters per line (no hard truncation).
- 数据浏览：摘要段落之间空一行；轮次详情支持 Markdown 预览/原文切换；图片按角色展示，支持原尺寸查看、滚轮缩放与拖动平移。
- Data browser: a blank line between summary paragraphs; turn details switch between Markdown preview and raw text; images render by role with an original-size viewer supporting wheel zoom and drag panning.
- 图片消息现在会被记录：`turn` 表新增 `images` 列，纯图片消息写入 `［图片］` 占位，并提供 `/attachment/<id>` 路由读取原图；启动时自动补齐最近缺图的轮次（也可 `POST /repair`）。
- Image messages are now stored: a new `images` column, a `［图片］` placeholder for image-only turns, and an `/attachment/<id>` route serving the original file; recent turns missing images are repaired on startup (or via `POST /repair`).

## 0.1.3 — 2026-12-02

- 每日 token 预算按**本地日期**自动归零：之前只在插件启动时检查一次、且用的是 UTC 日期，导致跨天后设置页仍显示昨天的用量，预算判断也会被昨天的数字挡住。
- The daily token budget now rolls over at **local midnight**: the check used to run only at plugin start and compared UTC dates, so a long-running host kept showing yesterday's usage and the budget gate stayed blocked.
- 四层摘要统一为**清单式**：小时按轮次一行、天按小时一行、月按天一行、年按月一行，末尾可带一行「小结：…」。
- All four rollups are now list-shaped: one line per turn for hours, per hour for days, per day for months, per month for years, with an optional closing "小结" line.
- 小时摘要改用**每轮完整原文**：用户输入与助手正式回答都不再截断，思考过程与工具调用不参与；天/月/年不再截断下级摘要，并按【时间标签】分段标注来源。
- Hour summaries now read the **full text of each turn**: the user's words and the assistant's formal answer are no longer truncated, while thinking and tool traffic stay out. Day/month/year summaries no longer truncate the level below and label every block with its time.
- 新增设置「推理等级」（默认 off，即不思考）与「单条摘要最大 token 数量」（默认 3000），生成摘要时的推理强度与输出上限都由它们控制。
- New settings: "Reasoning" (default off) and "Max tokens per summary" (default 3000); both control summary generation directly.
- 设置页把「单次摘要生成最大会话数量」与「每日 token 预算」移到下一行，为新增的两项腾出位置。
- The settings page moves the per-pass cap and the daily budget to a second row to make room for the two new controls.
- 模型输出被上限截断时会追加「…（输出达到上限，内容未写完）」，不再出现无声的半截摘要。
- When output hits the ceiling the summary ends with "…（输出达到上限，内容未写完）", so a truncated digest is no longer silent.

## 0.1.2 — 2026-12-01

- 修复设置区出现在**其他插件**详情页的问题：之前只有「带斜杠的包名」才算数，于是子智能体等官方页面也被当成本插件，设置项串页显示。现在仅当页面主体确实指向本插件时才渲染。
- Fixes the settings section leaking onto **other plugins'** detail pages: the old check only trusted slash-containing package names, so official pages were treated as ours. The section now renders only when the page subject really points at this plugin.

## 0.1.1 — 2026-12-01

- README 增加「支持作者」区块，GitHub 首页与 npm 包页都能看到。
- Adds a "Support the author" section to the README so it shows on both the GitHub repository page and the npm package page.

## 0.1.0 — 2026-12-01

首个正式版本，发布到 npm 与 GitHub。
First stable release, published to npm and GitHub.

- 每轮对话结束自动落库（用户输入、模型输出、工具调用与结果）。
- Every turn is stored automatically: user input, model output, tool calls and results.
- 小时 / 天 / 月 / 年四级汇总；未闭合的周期先用规则摘要，闭合后再升级为模型摘要。
- Four-level rollups (hour, day, month, year); open periods use rule summaries and upgrade to model summaries once closed.
- 四个检索工具：`memory_now`、`memory_bucket_ymd`、`memory_hour`、`memory_turn`，默认只查当前会话，跨会话需显式传 `includeOtherSessions`。
- Four retrieval tools; lookups stay in the current session unless `includeOtherSessions` is passed explicitly.
- 数据浏览页：工作区 → 会话 → 子会话树、按维度检索、轮次原文、右键删除记忆、刷新。
- Data browser with workspace/session/sub-agent tree, per-dimension search, turn details, right-click delete and refresh.
- 设置项：启用记忆、新建对话默认开启、生成汇总、允许检索、使用大模型生成摘要、摘要模型、单次摘要生成最大会话数量、每日 token 预算、保留天数。
- Settings cover memory, defaults, rollups, retrieval, model summaries, model choice, per-pass cap, daily token budget and retention.
- 预算耗尽或关闭模型摘要时，桶仍按规则生成，数据不会断档。
- When the budget runs out or model summaries are off, buckets keep building from rules and no data is lost.
- 支持从历史会话导入记忆（规则摘要，零 token）。
- Supports importing memory from historical sessions (rule summaries, zero tokens).

## 0.0.24 — 2026-12-01

- 「单次摘要生成数量」改名为「单次摘要生成最大会话数量（0=不限）」，设为 0 时不再限制每次升级的桶数量。
- Renames the batch limit to "Max summaries per pass (0 = unlimited)"; zero now removes the cap entirely.
- 设置项后面加了「?」，悬停显示它的作用说明。
- Adds a "?" affordance next to the setting with a hover explanation.

## 0.0.23 — 2026-12-01

- 新增设置「单次摘要生成数量」（默认 10），位于摘要模型与每日 token 预算之间，用来控制每次维护最多升级多少个桶。
- New setting "Summaries per pass" (default 10), placed between the summary model and the daily budget, capping how many buckets upgrade per maintenance pass.
- 原来写死的每次 2 个改为可配置，取值 1–200。
- The hard-coded limit of two is now configurable between 1 and 200.

## 0.0.22 — 2026-12-01

- 修「规则摘要桶永远升不了级」：待升级的桶之前被当成"只写规则摘要"处理，导致每次刷新都重写一遍规则文本、从不调用模型。
- Fixes buckets that never upgraded: a pending bucket was rebuilt as a rule summary on every pass instead of calling the model.
- 现在待升级的桶会真正走模型，用量与摘要都会随之更新。
- Pending buckets now really call the model, so usage and summaries move again.

## 0.0.21 — 2026-12-01

- 修模型调用没有超时的问题：单次调用 45 秒未完成即中止，避免一次卡死的请求拖住整条维护链。
- Adds a 45-second timeout to every model call so one stalled request cannot block the maintenance pass.
- 汇总之上的重入保护改为自动恢复：卡住超过 10 分钟后允许新的刷新，不会再永久静默。
- The maintenance guard now self-heals: a pass stuck for more than ten minutes no longer mutes later refreshes.

## 0.0.20 — 2026-12-01

- 设置页打开时每秒刷新一次「今日已用 token」，不再只在进入时取一次。
- The settings page now refreshes "used today" every second while it stays open.
- token 计数改用模型返回的真实 usage（input + output），流里拿不到时才退回估算。
- Token accounting now uses the model-reported usage (input + output) and only falls back to the estimate when the stream carries none.

## 0.0.19 — 2026-12-01

- 修复部分轮次「只有回答没有提问」：插件在用户消息与回答之间重启时，会从会话日志里把该轮的提问补回来，并重算摘要与所在小时桶。
- Fixes turns that stored only the answer: when the plugin restarts between the user message and the reply, the question is now recovered from the session log and the summary plus hour bucket are recomputed.
- 启动时会扫描最近三天里缺失提问的轮次并自动补齐。
- On startup the plugin scans the last three days for such turns and repairs them.

## 0.0.18 — 2026-12-01

- 设置的「摘要模型」与「每日 token 预算」合并到同一行，预算右侧显示**今日已用 token**。
- The summary model and the daily token budget now share one row, with today's token usage shown right after the budget.
- 「保留天数」默认值由 90 改为 **0（永久保留）**。
- The retention default changes from 90 days to **0 (keep forever)**.

## 0.0.17 — 2026-12-01

- 新增设置「使用大模型生成记忆摘要」：关闭后不再发起任何模型调用，效果等同预算为 0。
- New setting "Use a model for memory summaries": turning it off stops every model call, equivalent to a zero budget.
- 关闭时隐藏「摘要模型」与「每日 token 预算」两项设置；开启才显示。
- While it is off, the summary model and daily token budget controls are hidden; they appear again when it is on.

## 0.0.16 — 2026-12-01

- 修好「新桶不生成」：预算不足时不再中断整个小时循环，改为**只跳过模型摘要、照常创建规则桶**。
- Fixes missing buckets: an exhausted budget no longer aborts the hour loop; it only skips model summaries while rule-based buckets are still created.
- 候选小时改为**从新到旧**处理，今天的数据优先出现；每个会话每次最多升级 2 个桶，避免历史积压一次性烧掉预算。
- Candidate hours are processed newest-first so today shows up immediately, and each pass upgrades at most 2 buckets per session to avoid burning the budget on the backlog.
- 汇总任务加重入保护，5 分钟定时器不会重叠执行。
- Adds a re-entrancy guard so the five-minute maintenance pass never overlaps itself.

## 0.0.15 — 2026-12-01

- 设置项开关只在**勾选框本身或它的文字**上点击才生效，整行留白不再响应点击，避免误触改配置。
- A setting toggle now flips only when the box itself or its label text is clicked; the padded row no longer reacts, so a stray click cannot change the config.

## 0.0.14 — 2026-12-01

- 右键删除按钮改为按浮层坐标定位并直接以最终位置渲染，不再出现「先跳到远处再回弹」的跳动。
- The delete button is now positioned against the overlay box and painted at its final spot, so it no longer jumps from a wrong offset before settling.

## 0.0.13 — 2026-12-01

- 右键删除对**所有会话**开放：工作区里的会话、子会话、未归属会话都能删除其记忆。
- Right-click deletion now works for **every session**: workspace sessions, sub-agent sessions and unassigned ones alike.
- 列表顶部增加一行「右键会话可删除其记忆」的提示。
- A hint line at the top of the list explains the right-click action.

## 0.0.12 — 2026-12-01

- 刷新按钮改为强制重新读取会话语料：`GET /state?fresh=1` 会跳过 60 秒缓存，重新枚举 DSH 会话并预热标题。
- The Refresh button now forces a corpus re-read: `GET /state?fresh=1` skips the 60-second cache, re-enumerates DSH sessions and warms titles again.

## 0.0.11 — 2026-12-01

- 数据浏览页「关闭」左侧新增「刷新」按钮：重新拉取会话列表、配置与当前时间段的数据后再展示。
- Adds a Refresh button left of Close in the data browser: it re-fetches the session list, the config and the current time range before rendering again.

## 0.0.10 — 2026-12-01

- 修正右键删除按钮的位置偏移：渲染后测量实际位置并自动校正，按钮左上角现在紧贴鼠标点击点（+4px）。
- Fixes the right-click menu offset: after rendering, its real position is measured and corrected, so the button's top-left corner now sits right at the pointer (+4px).

## 0.0.9 — 2026-12-01

- 删除交互改为**右键**：在「未归属工作区」的会话上点右键，删除按钮浮现在点击位置的右下角，点它才执行删除（仍带确认）。
- Deletion is now a right-click action: right-click a session under "No workspace" and a delete button appears at the bottom-right of the click point; the confirmation dialog still applies.
- 页头显示客户端版本号，便于确认刷新是否生效。
- The page header now shows the client version so a stale bundle is easy to spot.

## 0.0.8 — 2026-12-01

- 数据浏览页的「未归属工作区」里的会话现在可以删除：确认后清空该会话的轮次、步骤、标签、所有时间桶与标题缓存。
- Sessions under "No workspace" in the data browser can now be deleted: after a confirmation, all of that session's turns, steps, tags, buckets and cached title are removed.
- 删除通过 `POST /memory-rings/api/session/delete` 完成，返回被删除的行数。
- Deletion runs through `POST /memory-rings/api/session/delete` and returns the affected row counts.

## 0.0.7 — 2026-12-01

- 精简 `memory_now` 的输出：只返回一行 `当前时间：yyyy-MM-dd HH:mm:ss 星期X`，不再返回大段标签与区间。
- Simplifies `memory_now`: it now returns a single line `当前时间：yyyy-MM-dd HH:mm:ss 星期X` instead of the full label/range payload.

## 0.0.6 — 2026-12-01

- 新增工具 `memory_now`：返回当前时间，以及「当前小时 / 今天 / 昨天 / 近 7 天 / 本月 / 上月 / 今年 / 去年」等可直接填入检索参数的标签和区间。
- New tool `memory_now`: returns the current time plus labels and ranges (this hour, today, yesterday, last 7 days, this month, last month, this year, last year) that can be fed straight into the retrieval parameters.
- 系统提示补充：用户用相对时间提问时，先调 `memory_now`，不要自己猜日期。
- The system prompt now tells the model to call `memory_now` first for relative-time questions instead of guessing dates.

## 0.0.5 — 2026-12-01

- 取消上一版的「自动跨会话回退」：检索**默认严格只查当前会话**，只有显式传 `includeOtherSessions: true` 才会查全部会话。
- Removes the automatic cross-session fallback from 0.0.4: retrieval now strictly stays in the current session unless `includeOtherSessions: true` is passed.
- 当前会话查不到时，返回 `reason: empty` + `sessionOnly: true` + `otherSessionsWithData: N`，提示可以带参数重试。
- An empty in-session result now returns `reason: empty`, `sessionOnly: true` and `otherSessionsWithData: N`, hinting that the same query can be retried with the flag.
- 系统提示改为：先按默认查一次，查不到再带 `includeOtherSessions` 重试。
- The system prompt now says: query the current session first, then retry with `includeOtherSessions` when it comes back empty.

## 0.0.4 — 2026-12-01

- 三个检索工具在**当前会话查不到**时会自动改查全部会话，结果里带上 `sessionId` 与 `searchedAllSessions` 标记。
- The three tools now fall back to every session when the current one has nothing, marking results with `sessionId` and `searchedAllSessions`.
- 新增一条系统提示，告诉模型这三个工具可以跨会话回忆，避免在新会话里直接回答「没有记录」。
- A system-prompt section now tells the model these tools reach beyond the current session, so a fresh session stops answering "no records".
- 工具描述补充了跨会话检索的说明。
- Tool descriptions now document the cross-session behavior.

## 0.0.3 — 2026-12-01

- 当前小时、当天、当月、当年的汇总现在会即时生成（标记「进行中」），刚结束的对话马上能在数据浏览里看到。
- 当前小时：the current hour, day, month and year are now condensed immediately and marked as open, so the latest conversation shows up right away.
- 新增「导入历史对话」按钮：把插件安装之前的会话日志导入记忆库，只生成规则摘要，不消耗 token。
- New "Import history" button: replays session logs that predate the plugin into the memory store using rule-based summaries only, costing no tokens.
- 导入会话会记录导入时间，重复点击只处理尚未导入的会话。
- Imported sessions are stamped, so a second click only processes the remaining ones.

## 0.0.2 — 2026-12-01

数据浏览页的默认时间区间向前多取一个周期，打开即能看到最近的变化。
The data browser's default ranges now cover one extra period back, so recent activity is visible immediately.

- 小时：前一日 0 点（含）→ 当日 23 点（含）。
- Hour: yesterday 00:00 through today 23:00 (inclusive).
- 天：上一月第一天（含）→ 当月最后一天（含）。
- Day: first day of the previous month through the last day of this month (inclusive).
- 月：上一年第一个月（含）→ 当年最后一个月（含）。
- Month: January of the previous year through December of this year (inclusive).
- 年：2026 年（含）→ 当年（含）。
- Year: 2026 through the current year (inclusive).

结果仍按时间倒序排列。
Results remain ordered newest first.

- 文档：README 与插件详情页改为逐条「中文在上、英文在下」对照。
- Docs: README and the plugin detail page now pair every line as Chinese above English.

## 0.0.1 — 2026-11-30

首个公开版本。
First public release.

**存储 · Storage**

- 本地 SQLite（`node:sqlite`）存储，包含 `session` / `turn` / `step` / `tag` / `bucket` / `title_cache` / `meta` 表。
- FTS5 全文索引（`trigram` 分词，不支持时回退 `unicode61`）。
- 每轮一个事务：步骤 → 轮次 → 标签 → 计数。

- Local SQLite (`node:sqlite`) store with `session` / `turn` / `step` / `tag` / `bucket` / `title_cache` / `meta` tables.
- FTS5 full-text index (`trigram` tokenizer, `unicode61` fallback).
- One transaction per turn: steps → turn → tags → counters.

**写入 · Ingestion**

- 从会话事件流（`turn/start` … `turn/end`）捕获轮次，不阻塞对话收尾。
- 每轮生成模型摘要，失败时退化为规则摘要；标签由规则生成（工具名、文件类型、报错、待办）。

- Turn capture from the session event feed (`turn/start` … `turn/end`) without blocking the turn.
- Per-turn model summary with rule-based fallback; rule tags (tool names, file types, errors, TODOs).

**汇总 · Rollups**

- 小时 → 天 → 月 → 年，每级只读下一级。
- 未闭合周期生成轻量的 `partial` 桶，闭合后用模型摘要覆盖。
- 脏标记级联，五分钟维护定时器。

- hour → day → month → year, each level reading only the level below.
- Open periods produce cheap `partial` buckets; closed periods upgrade to model summaries.
- Dirty-flag cascade and a five-minute maintenance timer.

**工具 · Tools**

- `memory_bucket_ymd`、`memory_hour`（≤ 24 小时；单小时区间附原文）、`memory_turn`。

- `memory_bucket_ymd`, `memory_hour` (≤ 24 h; single-hour ranges include originals), `memory_turn`.

**界面 · UI**

- 全窗口数据浏览页：工作区 → 会话 → 子会话树、小时/天/月/年切换、原生时间选择器、结果按时间倒序、子会话行带归属标签。
- 插件设置区：全局开关、按 provider 分组的模型选择器、token 预算、保留天数。
- 对话标题栏的「记忆 开/关」胶囊。
- 侧边栏底部的数据浏览入口。

- Full-window data browser: workspace → session → sub-agent tree, hour/day/month/year switch, native time pickers, descending results, session attribution on sub-agent rows.
- Plugin settings section: global switches, provider-grouped model picker, token budget, retention days.
- Per-session "记忆 开/关" pill in the conversation header.
- Sidebar foot entry that opens the browser.

**已知缺口 · Known gaps**

- 安装前的历史不回填。
- 保留天数未执行清理。
- 会话开关位于标题栏工具区，不在「···」菜单。

- No historical backfill before installation.
- Retention cleanup not enforced.
- Session switch lives in the header utilities rather than the `···` menu.
