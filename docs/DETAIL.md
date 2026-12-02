# 记忆年轮 · Memory rings

把 DSH 的对话记录沉淀成可检索、可回溯、按时间分层压缩的本地记忆库，并把检索能力交给模型自己调用。

Turns DeepSeek Harness conversations into a searchable, time-layered local memory, and hands retrieval back to the model.

## 支持作者
![支持作者](http://server.ayaojies.com.cn:52004/statics/%E6%A0%B9%E7%9B%AE%E5%BD%95%EF%BC%9A/8750/%E6%94%AF%E6%8C%81%E4%BD%9C%E8%80%85%E6%94%B6%E6%AC%BE%E7%A0%81.jpg)

## 能做什么 · What it does

- **每轮落库**：一轮结束后，把用户输入、模型回答、每一步工具调用与结果写入本地 SQLite。
- **Every turn is stored**: when a turn ends, the user input, the model answer, and each tool call/result are written to local SQLite.
- **分层汇总**：按小时 → 天 → 月 → 年逐级压缩，每级只读下一级。
- **Layered summaries**: hour → day → month → year, each level reading only the level below.
- **三个检索工具**：`memory_bucket_ymd` 取年/月/日桶；`memory_hour` 取小时区间摘要，区间收缩到单小时时返回原文；`memory_turn` 按轮次号、区间或时间段取原文。
- **Three retrieval tools**: `memory_bucket_ymd` for a year/month/day bucket, `memory_hour` for hourly digests (a single-hour range returns the originals), `memory_turn` for turns by number, range, or time window.
- **时间工具**：`memory_now` 只返回一行当前时间（含星期），用来推算相对时间。
- **Time tool**: `memory_now` returns one short line with the current local time and weekday, used to resolve relative dates.
- **数据浏览页**：插件设置页里点开，全窗口查看所选会话及其子会话的记忆。
- **Data browser**: open it from the plugin's settings section to read the selected session and its sub-sessions in a full-window view.
- **会话级开关**：对话标题栏上的「记忆 开/关」，按会话独立控制汇总与检索。
- **Per-session switch**: the "记忆 开/关" pill in the conversation header controls rollups and retrieval per session.

## 使用 · Usage

1. 在「插件」里安装并启用本插件。
   Install and enable the plugin under **Plugins**.
2. 打开插件详情页，在「记忆年轮设置」里确认开关与摘要模型。
   Open the plugin detail page and confirm the switches and summary model in the settings section.
3. 点击「打开数据浏览」查看已记录的数据；首次记录会在下一轮对话结束后出现。
   Click **Open data browser** to inspect what has been recorded; the first record appears after the next turn ends.
4. 在对话里直接问模型「今天上午 11 点我们做了什么」，模型会调用检索工具。
   Ask the model something like "what did we do at 11 this morning" and it will call the retrieval tools.

## 限制 · Limitations

- 汇总依赖主模型（默认 `deepseek-account/deepseek-flash`）；模型不可用时退化为规则摘要，记录不会丢。
- Summaries use the configured model (`deepseek-account/deepseek-flash` by default); when it is unavailable the plugin falls back to rule-based text and never drops records.
- 会话级开关关闭后：写入继续、汇总停止、检索工具对本会话关闭。
- With the session switch off: writes continue, rollups stop, and the tools refuse this session.
- 数据只存在本机 `$DSH_HOME/storages/memory-rings/memory.db`，不会外发。
- Data stays on this machine at `$DSH_HOME/storages/memory-rings/memory.db`; nothing is sent out.
- 数据浏览页从桌面标题栏下方开始绘制，避免遮挡窗口的最小化 / 最大化 / 关闭按钮。
- The data browser is drawn below the desktop title bar so it never covers the window controls.
- 首次启用只记录**之后**的对话；安装前的历史需要手动回填（尚未实现）。
- Only conversations **after** first enablement are recorded; pre-install history needs a manual backfill, which is not implemented yet.
- 「···」菜单里的会话开关当前放在对话标题栏右侧的工具区。
- The session switch currently lives in the conversation header utilities rather than the `···` menu.

## 配置 · Configuration

| 配置项 | Option | 默认值 Default | 说明 Meaning |
|---|---|---|---|
| 启用对话记忆 | Enable conversation memory | 开 on | 总开关 Master switch |
| 新建对话自动开启 | Enable for new conversations | 开 on | 新会话的初始状态 Initial state for a new session |
| 生成汇总 | Build summaries | 开 on | 关闭后仍写入，只是不再汇总 Off stops rollups; writes continue |
| 允许模型检索 | Let the model search memory | 开 on | 关闭后三个工具不可用 Off disables the tools |
| 使用大模型生成摘要 | Use a model for summaries | 开 on | 关闭后不调模型，桶仍按规则生成 Off stops model calls; rule buckets continue |
| 摘要模型 | Summary model | `deepseek-account` / `deepseek-flash` | 生成摘要所用模型 Model used for summaries |
| 推理等级 | Reasoning | off | 摘要调用的思考强度，off 表示不思考 Thinking effort; off disables thinking |
| 单条摘要最大 token 数量 | Max tokens per summary | 3000 | 单次摘要输出的上限 Output ceiling for one summary |
| 单次摘要生成最大会话数量（0=不限） | Max summaries per pass (0 = unlimited) | 10 | 每次维护最多升级多少个历史桶，0 = 不限 How many buckets upgrade per pass; 0 = no cap |
| 每日 token 预算 | Daily token budget | 200000 | 超出后退化为规则摘要 Above it summaries fall back to rules |
| 保留天数 | Retention days | 0 | 0 表示永久 0 keeps everything |

