# 记忆年轮 Memory rings · 需求整理 v1.3

> 本文档是插件的需求与设计记录，正文为中文；面向使用者的介绍见 [README](../README.md)（中英双语）。
> This is the requirements and design record for the plugin; the body is Chinese. The user-facing introduction is in [README](../README.md) (bilingual).

> **状态：需求梳理，不实现。** 等你说"开始做"再进入实现。
> **编号约定**：`R*` = 你的原始需求编号（R1、R2.2、R7.1…），跨轮次不变；`Q*` = 已确认/待确认问题；`S*` = 设计建议；`A–E` = 附录。
> v0.5 内容：**R6 及其相关项（R7.3、Q14/Q15/Q23）冻结**，当前有效范围 = R1–R5 + R7.1/R7.2/R7.4 + R8–R10。
> v0.6 内容：新增 **§9 附录 E：存储与索引设计（KV 方案）** —— 键编码、写入逻辑（每轮 / 小时 / 天月年）、查询逻辑（各维度）、已知坑。
> v0.7 内容：R7.2 增加子配置 **R7.2.6 新建对话是否自动开启（默认是）** + R7.2.7 应用时机 + R7.1.6 状态固化规则；新增 Q24/Q25。
> v0.8 内容：**E7 SQLite 方案复核** —— 运行时自带 `node:sqlite`（DSH 自身在用 FTS5），安装成本为零；Q1 倾向由 A（KV）改为 **B（SQLite）**；附录 A 增补 `node:sqlite` 与 `ctx.sessionQuery`。
> v0.9 内容：**E8 混合存储复核** —— DSH 的 FTS5 是只读派生索引（白名单 + 版本重置 + 无写接口），不能做写入目标；分界线应改为「原文 vs 派生」；新增 R2.2.8 与 Q26。
> v1.0 内容：**Q1/Q26 定案 = SQLite + A2（单库自建 + 历史回填）**；新增 **§10 附录 F：完整表结构**（8 张表 + FTS5 + 查询 + 事务 + 维护任务 + 容量估算）；新增 Q27–Q29。
> v1.1 内容：新增 **F9 规模与性能评估**（100 会话 × 1 万轮 × 5 万步）—— 瓶颈不在行数，而在深分页、FTS 常见词排序、短词全表扫；F4 补 keyset 分页查询。
> v1.2 内容：新增 **§11 命名方案**（四层命名 + 4 个候选 + 推荐「记忆年轮 / Memory rings」+ 发布前检查）。
> v1.3 内容：**命名定稿 = 记忆年轮 / Memory rings**；新增 **§12 汇总规范**（输入契约、各层字段规范、生成状态机、写作约束、标签规范、一致性校验、示例、成本估算）。

---

## 1. 一句话定位

把 DSH 的对话过程沉淀成**可检索、可回溯、按时间分层压缩的记忆库**，把检索能力以**工具**交给大模型自行调用，并提供**配置开关**与**数据浏览页**。

## 2. 整体结构

```mermaid
flowchart LR
    A[对话页] --> B[右上角 ···<br/>会话级开关]
    B --> C[插件设置页<br/>全局开关 + 补算询问 + 数据浏览按钮]
    C --> D[全窗口数据浏览页<br/>左侧工作区/会话 · 右侧检索表格]
    E[后台：每轮落库 → 水位线 → 小时/天/月/年汇总] --> D
```

---

## 3. 需求条目

### R1 基础数据能力（类关系型）

- **R1.1** 新增：写入一条 turn（轮次）+ 其 step（步）明细，原子或可补偿。
- **R1.2** 更新：允许事后补摘要/改标签，带版本号。
- **R1.3** 查询（会话内）：按 `turn_no` 精确/区间、按 `requested_at` 时间段、按 `tag` 过滤、组合条件。
- **R1.4** 查询（跨会话）：仅在工具参数显式要求时启用（R2.3.4）。
- **R1.5** 幂等：同一 `sessionId + turnNo` 重复写入不产生重复行。
- **R1.6** 会话删除/归档时的级联策略（Q7 待定）。
- **R1.7** 统计：按天/会话统计轮次数与存储量。

### R2 面向模型的工具

#### ~~R2.1 取当前会话 ID~~ —— **已撤销**（Q2）

> 结论：工具调用时运行时会自动带上当前 agent 上下文，`sessionId` 可直接取用，**不需要单独的取 ID 工具**。
> 替代方案：检索工具加一个参数 `includeOtherSessions: boolean`，用于"不记得在哪个会话"时的全量检索。

#### R2.2 每轮结束自动存储

- **R2.2.1** 触发点：本轮结束（模型不再输出、无待处理工具调用）。
- **R2.2.2** 写入字段：session ID、轮次数、本轮要求发出时间、本轮要求摘要、本轮相关标签、用户输入内容、模型回答内容。
- **R2.2.3** 步级拆分：每个 step 单独一行（含工具调用/结果）。
- **R2.2.4** 异步：不得拖慢对话；失败可重试、可补算。
- **R2.2.5** 降级顺序：原文先落库，摘要/标签后补（派生数据）。
- **R2.2.6** 异常轮次：用户打断、模型报错也要留痕（`status: aborted | error`）。
- **R2.2.7** 写入**不受**会话级开关与汇总开关影响，始终开启（Q12：保证重新开启后可重算）。
- **R2.2.8** 原文的**物理归属待定**（Q26）：若采用"引用式"（E8 的 A1），则"每步单独存储"指存**引用（`sessionId` + `seq`）+ 摘要**，原文按需从会话日志读取。

#### R2.3 检索工具

按用户描述性语句（"三天前聊的关于 xxx 的事"）定位历史对话，并结合当时内容完成当前任务。

- **R2.3.1** 工具调用时自动获得当前 `sessionId`，默认只查本会话。
- **R2.3.2** 三种意图：时间定位 / 内容定位 / 轮次定位。
- **R2.3.3** 允许破例跨会话检索，由工具参数控制（见 R2.3.4）。
- **R2.3.4** 参数 `includeOtherSessions: boolean`（默认 `false`）：为 `true` 时检索所有会话，结果标注所属 session（R4.2）。
- **R2.3.5** 结果结构稳定、紧凑、可引用（带 `turnId` 锚点，便于下钻原文）。
- **R2.3.6** 查不到时返回结构化原因（桶为空 / 配额超限 / 已关闭）。

#### R2.4 工具拆分（Q3）

| 工具 | 覆盖范围 | 入参要点 |
|---|---|---|
| `memory_bucket_ymd` | **年 / 月 / 日** | `dimension: year\|month\|day`、`value`（`2026` / `2026-11` / `2026-11-27`） |
| `memory_hour` | **小时**（支持区间） | `startHour` / `endHour`（`yyyy-MM-dd HH`） |
| `memory_turn` | **轮次** | 轮次号、轮次区间、或时间段 |

- **R2.4.1** 每个工具的描述写明"何时用、何时别用、返回什么粒度"。
- **R2.4.2** 三个工具均支持 `includeOtherSessions`。
- **R2.4.3** 数量口径已确认（Q18）：**就 3 个工具**，不设第四个。

### R3 多时间维度汇总

- **R3.1** 层级：turn → hour → day → month → year，每级**只读下一级**，不重扫原文。
- **R3.2** 触发：整点生成上一小时、零点生成前一天、月初生成上月、年初生成上年。
- **R3.3** 补算：重启/休眠后遗漏的桶要能识别并补生成。
- **R3.4** 重算：迟到的 turn 落入已生成的桶 → 标记脏 + `revision + 1`。
- **R3.5** 成本：空桶不调模型；超长输入先截断/分段再汇总。
- **R3.6** 大模型可按不同时间维度检索（与 R5 配合）。
- **R3.7 汇总水位线（新增，来自 Q12）**：
  - **R3.7.1** 每个 session 维护 `last_rolled_up_hour`，关闭汇总期间水位停住，turn 继续累积。
  - **R3.7.2** 重新开启汇总时，先算积压量（多少小时桶待生成、涉及多少轮次），**询问用户是否补算**，并给出预估 token。
  - **R3.7.3** 用户可拒绝；拒绝后水位不动，下次开关或手动触发时再问。
  - **R3.7.4** 补算按时间正序，逐级向上（先补 hour，再补 day/month/year）。
  - **R3.7.5** 询问出现在**两处**（Q21）：插件设置页内的确认弹窗 + 对话内的询问卡片。

### R4 检索范围规则

- **R4.1** 默认：只查当前会话（工具调用自动带 `sessionId`）。
- **R4.2** 例外：`includeOtherSessions=true` 时检索全部会话；每条结果必须标注所属 session，且限额更严。

### R5 检索结果限额与返回粒度（按 Q5 更新）

- **R5.1** 每个维度单次只查**一个连续时间段**，且限制跨度（上限见 Q20）：

| 维度 | 入参 | 返回内容 | 说明 |
|---|---|---|---|
| 年 | 单个 `yyyy` | 该桶完整记录（摘要 + 要点 + 标签） | 每次 1 条 |
| 月 | 单个 `yyyy-MM` | 该桶完整记录（摘要 + 要点 + 标签） | 每次 1 条 |
| 日 | 单个 `yyyy-MM-dd` | 该桶完整记录（摘要 + 要点 + 标签） | 每次 1 条 |
| 小时 | 区间 `[HH, HH]` | **各小时摘要列表**；区间收敛为单一桶时返回原文 | 支持区间检索 |
| 轮次 | 轮次号 / 区间 / 时间段 | **轮次内容** | 直接返回 |

- **R5.2** 年/月/日返回的是**该桶完整记录**（摘要 + 要点 + 标签等派生字段），**不含**其覆盖的 turn 原文（Q19 已确认）。
- **R5.3** 小时工具：区间 > 1 桶 → 每桶只给摘要 + 标签 + turnId 清单；= 1 桶 → 返回该桶原文（该小时内的 turn 内容，需上限）。**单次区间跨度 ≤ 24 小时**（Q20）。
- **R5.4** 轮次工具：直接返回轮次内容（用户原文 + 模型回答），按轮次条数限额。
- **R5.5** 跨会话检索：条数与字符数上限更严，命中过多要求收窄。
- **R5.6** 每次工具返回体积有硬上限，超出提示收窄或翻页。

### R6 轮次预览显示时间 ❄️ **已冻结（2026-11-27，不做）**

> **冻结原因**：右侧轮次轨是内置 UI，没有公开 Slot，只能靠替换 Chat View 或自绘浮层实现，成本与收益不匹配。
> 以下为存档内容；与其相关的 **R7.3**、配置项 `turnPreview.showTimestamp`、**Q14 / Q15 / Q23** 一并冻结。
> 日后解冻的前置条件：DSH 侧能提供轮次预览的扩展点（见附录 A）。

**现状**：对话右侧轮次小视图（一行一轮），悬停显示该轮"要求前几个字 + 结果前 4 行"。
**需求**：在该悬停预览内容的**右下角**增加一行时间，为用户发送这条消息的时间。

- **R6.1** 位置：预览内容右下角，右对齐，不遮挡已有文本。
- **R6.2** 时间取值：该轮用户消息的发送时间（与 `requested_at` 同源）。
- **R6.3** 格式：绝对时间，样式 `2026-11-27 13:34:34`（带秒）。
- **R6.4** 受 R7.3 开关控制，默认开启。
- **R6.5** 落点风险：轮次轨无公开 Slot（见附录 A）。

### R7 配置项

#### R7.1 会话级开关（右上角 `···`，「更多操作」菜单）
- **R7.1.1** 在 `···` 菜单中增加一项：控制**本会话**的**汇总 + 检索**。
- **R7.1.2** 按 `sessionId` 独立配置。
- **R7.1.3** 关闭后：**写入继续**（R2.2.7）；**汇总停止**；**检索工具对本会话关闭**（Q11：保留但不可查）。
- **R7.1.4** 重新开启：检测未汇总积压 → **询问用户是否补算**（R3.7.2，消耗 token）。
- **R7.1.5** 关闭后数据浏览页**仍可见**该会话数据，仅模型工具不可用（Q22）。
- **R7.1.6** 会话的**初始**开关状态取自 R7.2.6 的默认值；用户一旦在该菜单里显式设置过，就以显式值为准，不会被后来的默认值改动覆盖。

#### R7.2 全局开关（插件设置页）
- **R7.2.1** 全局控制是否启用记忆能力（含写入与汇总的总开关）。
- **R7.2.2** 全局关闭时 **R7.1 菜单项隐藏**（不是置灰）。
- **R7.2.3** 全局「汇总」可独立关闭：只停汇总、写入继续。
- **R7.2.4** 重新开启汇总时，同样**检测积压并询问是否补算**（Q12：插件级也要问，因为消耗 token）。
- **R7.2.5** 开关状态要在界面上即时生效，无需刷新页面。
- **R7.2.6 子配置：新建对话是否自动开启**（默认 **是**）
  - 只决定**会话创建那一刻**的初始状态，**不回溯**影响已存在的会话。
  - 该默认值在会话创建时**固化**进该会话的状态记录，避免日后修改默认值改变历史会话。
  - 全局总开关（R7.2.1）关闭时，此项置灰（此时无实际作用）。
- **R7.2.7** 应用时机：会话创建（`session/created`）。若创建时插件处于关闭状态，则在开启时按**当时**的默认值补写该会话状态（口径见 Q25）。

#### R7.3 ~~R6 的开关~~ ❄️ **随 R6 冻结**
- ~~允许用户控制是否在轮次预览里显示时间。~~

#### R7.4 配置项清单（建议稿，待确认）

| 配置项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `memory.enabled` | bool | true | 总开关（R7.2.1） |
| `memory.newSessionDefault` | bool | **true** | 新建对话自动开启记忆（R7.2.6） |
| `rollup.enabled` | bool | true | 汇总开关（R7.2.3） |
| `retrieval.enabled` | bool | true | 检索工具总开关 |
| `model` | string | `deepseek-account/deepseek-flash`（DeepSeek-V4.1-Flash） | Q4 |
| `askBeforeBackfill` | bool | true | 补算前询问：设置页弹窗 + 对话卡片（R3.7 / Q21） |
| `retentionDays` | number | 0（永久） | 保留期（Q7） |

### R8 数据浏览页面

入口：插件设置页中的按钮 → 点击后**全窗口**进入数据浏览页。

#### R8.1 左侧：工作区 / 会话
- **R8.1.1** 展示工作区、会话列表，样式与主界面左侧栏一致。
- **R8.1.2** 左键点击 session → 右侧展示**该 session 及其子会话**（Q17）在 R2.2 / R3 中的记录。
- **R8.1.3** 仅查看，不进入对话本身。

#### R8.2 右侧顶部固定工具条（第一行）
顺序：**时间区间选择** → **检索按钮** → **时间维度单选（小时 / 天 / 月 / 年）**。
- **R8.2.1** 固定在顶部，滚动表格时不移动。
- **R8.2.2** 时间控件的粒度**随所选维度切换**（Q16：选"月"则按月选）。

#### R8.3 默认值
- **R8.3.1** 时间区间：当前时间的前一个小时（精确到小时）。例 13:34 → `12:00–13:00`。
- **R8.3.2** 维度：**小时**。

#### R8.4 结果区
- **R8.4.1** 关系型数据库管理工具式表格（表头、斑马纹、可排序）。
- **R8.4.2** 分页（右下角分页器）或滚动懒加载，二者均可。
- **R8.4.3** 建议列：桶 key、时间范围、轮次数、摘要、标签、生成时间、revision。
- **R8.4.4** 行展开：该桶覆盖的 turn 列表（摘要级）。
- **R8.4.5** 二次下钻：点某条 turn → 看原文。
- **R8.4.6** 空态：明确提示"该区间无记录"。

### R9 时间桶边界语义

以**记录时间**（该轮用户请求发出的时间）为准，按维度截断：

| 维度 | 桶范围 |
|---|---|
| 小时 | `HH:00:00.000` – `HH:59:59.999` |
| 天 | `00:00:00.000` – `23:59:59.999` |
| 月 | 当月 1 日 `00:00:00.000` – 月末 `23:59:59.999` |
| 年 | 1 月 1 日 `00:00:00.000` – 12 月 31 日 `23:59:59.999` |

- **R9.1** 存储按左闭右开 `[start, end)` 存 UTC 毫秒，展示转用户时区、显示闭区间。
- **R9.2** 存 `tz` 与生成时区偏移，避免夏令时/时区变更错位。
- **R9.3** 一条 turn 只归属一个桶（按 `requested_at`）。

### R10 各时间维度的存储结构（建议稿）

设计原则：**公共信封 + 各维度特有内容**；上层只读下层；每层可重算；摘要必须带引用。

#### R10.1 公共信封（四维共用）

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | `2026-11-27T13` / `2026-11-27` / `2026-11` / `2026` |
| `dimension` | enum | `hour` / `day` / `month` / `year` |
| `session_id` | string | 归属会话（Q6 待定是否跨会话合并） |
| `range_start` / `range_end` | int(ms UTC) | 左闭右开 |
| `tz` / `tz_offset` | string / int | 生成时区与偏移 |
| `source_keys` | string[] | 下层 key 列表 |
| `turn_count` | int | 覆盖轮次数 |
| `status` | enum | `complete` / `partial` / `empty` |
| `dirty` | bool | 有迟到数据待重算 |
| `revision` | int | 重算版本 |
| `generated_at` | int | 生成时间 |
| `model` | string | 摘要模型 |
| `schema_version` | int | 迁移用 |

#### R10.2 hour

`turns[]`（`{turnId, requested_at, turn_no, brief≤40字, tags[]}`）、`summary`（≤300 字）、`tag_counts`、`tool_usage`、`open_threads`。

#### R10.3 day

`themes[]`（主题 + 关联 turnId）、`summary`（≤800 字）、`highlights[]`（5–10 条带 turnId）、`tag_counts`、`active_hours[]`、`decisions[]`、`todos[]`。

#### R10.4 month

`arc[]`（2–4 条主线）、`summary`（≤1500 字）、`topics[]`（+ 出现天数）、`milestones[]`（带日期与 turnId）、`tag_trend`、`coverage`（活跃天数/总天数）。

#### R10.5 year

`narrative`（≤2500 字，按月串联）、`eras[]`（阶段划分）、`recurring[]`、`preferences[]`、`month_index[]`。

#### R10.6 汇总契约

```mermaid
flowchart LR
    T[turn 原始] -->|汇总| H[hour]
    H -->|汇总| D[day]
    D -->|汇总| M[month]
    M -->|汇总| Y[year]
```

- **R10.6.1** 每级只读下一级，不读原文。
- **R10.6.2** 输入超预算时按"重要度 + 时间"截断，标记 `partial`。
- **R10.6.3** 派生层允许整桶重算；原文层（turn/step）不可变。
- **R10.6.4** 字段可裁剪：先跑最小集（`summary` + `tag_counts` + `turn_count`），再逐维度补。

---

## 4. 数据模型（原始层）

> 本节是概念模型；**物理表结构（SQLite DDL）、查询与事务见 §10 附录 F**。

### 4.1 关系

```mermaid
erDiagram
    SESSION ||--o{ TURN : has
    TURN ||--o{ STEP : contains
    TURN ||--o{ TURN_TAG : tagged
    TURN }o--|| HOUR_BUCKET : belongs_to
    HOUR_BUCKET ||--o{ DAY_BUCKET : rolls_up
    DAY_BUCKET ||--o{ MONTH_BUCKET : rolls_up
    MONTH_BUCKET ||--o{ YEAR_BUCKET : rolls_up
```

### 4.2 turn（轮次主表）

| 字段 | 说明 |
|---|---|
| `id` | `sessionId:turnNo` |
| `session_id` / `turn_no` | 会话与轮次 |
| `requested_at` | 用户请求发出时间 |
| `completed_at` | 本轮关闭时间 |
| `tz` | 生成时区 |
| `summary` / `tags` | 摘要与标签 |
| `user_text` / `assistant_text` | 原文 |
| `step_count` | 步数 |
| `bucket_key` | 归属小时桶 |
| `status` | `ok` / `aborted` / `error` |
| `schema_version` | 版本 |

### 4.3 step

`id`（`sessionId:turnNo:stepNo`）、`turn_id`、`step_no`、`kind`（`assistant_text`/`tool_call`/`tool_result`/`error`）、`content`、`tool_name`、`at`。

### 4.4 必要索引

1. `session_id + turn_no`
2. `session_id + requested_at`
3. `tag + session_id + requested_at`
4. `bucket_key + session_id`
5. 跨会话用的全局 `requested_at` 序
6. `session_id → last_rolled_up_hour`（水位线，R3.7）

---

## 5. 附录 A：与 DSH 运行时的对接点（已核对当前安装）

| 需求 | 机制 | 说明 / 风险 |
|---|---|---|
| R2.2 每轮结束触发 | 事件 `agent/turn-stopping`（serial，**会被 await**） | 不能在此同步调模型 |
| 完整事件流 | 事件 `session/event`（提交后 fire-and-forget） | 先落原始事件 |
| 刷盘检查点 | 事件 `session/flush` | 关闭前确保写完 |
| R2.3 sessionId | 工具执行上下文自带 agent（你的判断成立） | 无需单独工具（R2.1 已撤销） |
| 注册工具 | `ctx.tools.register(def, options)` | 三个工具 |
| 轮次边界 | `ctx.agents.turnBoundaryOf(session)` | 判定新轮次 |
| 持久化 | `ctx.storageDomain.open(spec)`：KV + zod | 无 SQL、无二级索引，需自建 |
| **SQLite 可用性** | `node:sqlite` 内置（`DatabaseSync`），**DSH 自身即用** | 无原生模块、无 ABI 问题、无构建脚本 |
| **全文检索（可复用）** | 服务 `ctx.sessionQuery`：`searchEvents` / `searchSessions` / `readSession` / `listEvents` / `filterEvents` | DSH 自带 SQLite FTS5 索引；覆盖**安装插件之前**的历史 |
| 定时 | `ctx.timer`（进程内） | 不持久，必须配补算 |
| 子会话列表（R8.1.2） | `ctx.subagents.listDescendants(rootSessionId)` | 已确认可用 |
| R7.2.6 新会话默认值 | 事件 `session/created`（只读创建公告，`Scoped<Session>`） | 创建时固化为该会话状态；fork/子会话继承见 Q24 |
| R6 轮次预览 ❄️ | Slot 树**没有**轮次轨扩展点 | 已冻结，不做 |
| R7.1 `···`「更多操作」 | 最可能是 `conversation.session.header.views.actions`（View 标签行 More 菜单，当前已有 1 条 `entry-customization`，`replaceRisk: none`） | 备选 `conversation.session.header.utilities`（已占 forge-panel / schedule-catalog）；实现时注册一行即可验证 |
| R7.2 设置页 | Config schema 自动渲染表单；自定义区用 `plugins.detail.section` / `plugins.bundle.config` | 补算询问需要自定义区（按钮 + 确认）；对话内询问卡片可用 `ask_user_question` 或 actionCards |
| R8 全窗口页 | `shell.overlay`（推荐）或注册 `main` 新 key | overlay 改动最小 |
| R8.1 左侧列表 | 客户端 `useWorkspaces` / `useSessions` | 样式复用主界面 |
| R8.4 分页 | KV 无排序保证 → 设计"字典序即时间序"的 key + 游标 | 见 S10 |
| Q4 默认模型 | 本机已确认 id：`deepseek-account/deepseek-flash`，显示名 **DeepSeek-V4.1-Flash** | 配置里存 id，界面显示名 |

**R6 落点 ❄️（已冻结）**：右侧轮次轨是内置 UI，无公开 Slot。当时评估的三条路——替换 Chat View 自绘 / 加在用户消息气泡上 / `shell.overlay` 自绘对齐层——留作存档，当前不投入。若日后解冻，先在 DSH 侧确认能否提供轮次预览 Slot。

---

## 6. 附录 B：设计建议

- **S1 存储**：KV + 自建索引表；查询模式已被 R5 限死，无需通用 SQL。
- **S2 分层**：原文层不可变，派生层可整桶重算。
- **S3 摘要异步**：`turn-stopping` 只做"落原文 + 入队"。
- **S4 时间**：存 UTC + 记时区，桶 key 用容器时区换算。
- **S5 桶归属唯一**：按 `requested_at`。
- **S6 标签双轨**：模型语义标签 + 规则标签（工具名/文件/项目）。
- **S7 摘要可追溯**：要点带 `turnId`。
- **S8 工具要窄**：三个工具分工明确，描述里写边界。
- **S9 配置四层**：全局（Config）> 会话（per-session 表）> 汇总水位（R3.7）> 单次调用参数。会话级状态用 `sessionId` 为 key 存。
- **S10 浏览页分页**：基于 `bucket_key` 字典序索引游标，避免全表扫描。
- **S11 补算询问**：给出"待补 X 小时 / 约 Y 轮 / 预估 Z token"，让用户一次决策；拒绝不改变水位。

---

## 7. 附录 C：问题清单

### 已确认 ✅

| # | 结论 |
|---|---|
| Q2 | 不做 session ID 工具；工具上下文自带，跨会话用参数控制 |
| Q3 | 工具拆分为 3 个（Q18 已确认） |
| Q4 | 用用户配置的模型，默认 DeepSeek-V4.1-Flash（`deepseek-account/deepseek-flash`） |
| Q5 | 年/月/日返完整记录；小时返摘要、单桶时返原文；轮次直接返内容 |
| Q11 | 会话关闭后：数据保留，检索工具关闭 |
| Q12 | 会话级：写入继续、汇总与检索关闭；重新开启时检测积压并询问补算；全局汇总同样询问 |
| Q13 | 该 `···` 的悬停提示为「更多操作」→ 落点最可能是 `views.actions`（附录 A，实现时注册一行验证） |
| Q14 ❄️ | ~~绝对时间~~（随 R6 冻结） |
| Q15 ❄️ | ~~R6 开关默认开启~~（随 R6 冻结） |
| Q16 | 时间控件随维度切换粒度 |
| Q17 | 数据浏览覆盖所选会话**及其子会话** |
| Q18 | 工具就 **3 个**，不设第四个 |
| Q19 | 年/月/日返回**该桶完整记录**（摘要/要点/标签），不含 turn 原文 |
| Q20 | 小时工具单次区间 **≤ 24h** |
| Q21 | 补算询问**两处都要**：设置页确认弹窗 + 对话内询问卡片 |
| Q22 | 会话关闭后数据浏览页**可见**，仅模型工具关闭 |
| Q23 ❄️ | ~~时间格式带秒~~（随 R6 冻结） |
| **Q1** | 存储后端 = **SQLite**（`node:sqlite` 内置，零原生依赖），见 E7 |
| **Q26** | 原文**复制**进自建库 + 一次性历史回填（= A2 方案，见 E8、附录 F） |

### 待确认 ⏳

| # | 问题 | 选项 | 倾向 |
|---|---|---|---|
| Q6 | 小时桶是否按会话分 | A. 按会话　B. 全局一个桶 | A |
| Q7 | 会话删除后记忆 | A. 级联删除　B. 保留　C. 用户配置 | C（默认 A） |
| Q8 | 是否过滤无关轮次 | A. 全记　B. 只记有内容的 | A |
| Q9 | 区间开闭/时区 | 左闭右开 + 用户时区（已写 R9） | 确认即可 |
| Q10 | 迟到数据重算时机 | 立即 / 次日 | 次日 |
| **Q24** | fork / 子会话 / 恢复会话是否继承源会话的记忆状态 | A. fork 继承源、subagent 继承父、resume 用自身　B. 一律按默认值 | A |
| **Q25** | 全局关闭期间新建的会话，何时固化记忆状态 | A. 开启时按"当时"默认值补写　B. 留作"未初始化"，等用户手动开 | A |
| **Q27** | `step.content` 单条上限（工具结果可能几 MB） | 32KB / 128KB / 不限 | 32KB 截断 + 标 `truncated` |
| **Q28** | 中文分词方案（F3） | A. trigram　B. unicode61　C. 双表 | A + 短词 LIKE 兜底 |
| **Q29** | 会话标题 / cwd 是否缓存进 `session` 表 | A. 缓存 + 事件更新　B. 每次实时读 DSH | A |

> 剩余 10 个都属"实现前定一下就行"的参数，未答复时按"倾向"执行。
> R6 的 Slot 技术未知已随 R6 冻结，不再列为待办。

---

## 8. 附录 D：实施顺序（不是本次任务）

1. **v0.1**：turn/step 落库 + `memory_turn` 工具 + 会话内检索。
2. **v0.2**：`memory_hour` 工具 + 标签 + 配置项骨架（R7.2/R7.4）。
3. **v0.3**：hour/day 汇总 + 启动补算 + 水位线（R3.7）。
4. **v0.4**：`memory_bucket_ymd` + month/year + 跨会话参数。
5. **v0.5**：R8 数据浏览页 + R7.1 会话级开关。
6. **v1.0**：隐私开关、导出/清理、容量控制。

**实现进度（2026-11-30，v0.0.1 已安装）**

| 项 | 状态 |
|---|---|
| SQLite 库 + 8 张表 + trigram FTS | ✅ 已建（`$DSH_HOME/storages/memory-rings/memory.db`） |
| 每轮落库（turn/step/tag） | ✅ 已验证（子会话 1 轮 + 1 条 FTS 记录） |
| 三个检索工具 | ✅ 已注册可用 |
| 小时桶 + 模型摘要 | ✅ 已验证（生成了真实中文摘要，非规则兜底） |
| 天/月/年桶 | ⚠️ 代码就绪，只在对应周期闭合后生成 |
| 数据浏览页 / 设置页 / 会话开关 | ✅ 已注册到 slot，画面待刷新验证 |
| 历史回填（A2 的回填部分） | ❌ 未实现（当前只记录安装之后的对话） |
| 保留期清理（`retentionDays`） | ❌ 未实现 |
| 跨会话标签检索、桶的重算级联 | ⚠️ 部分（dirty 标记已写，级联重算走定时任务） |

---

## 9. 附录 E：存储与索引设计（KV 方案）

### E1 先把 KV 的能力边界说清

- 只有 `get / put / delete / update / entries / keys`，**没有范围查询、没有排序保证、没有事务**。
- 打开域时 `loadAll()` 把全部记录读进内存并逐条 zod 校验 → 之后所有查询都是**内存 Map 遍历**：`get` 是 O(1)，`keys()` 是全扫。
- 因此设计目标只有两条：
  1. 让**最常见查询等于一次 `get`**（主键即查询条件）；
  2. 让剩下的查询退化为**前缀扫描**，且前缀能把扫描面压到"一个会话 / 一个标签 / 一个时间段"。

### E2 键设计

固定宽度 + 零填充，保证**字典序 = 时间序**：

- 时间统一 **UTC 毫秒，13 位零填充**（本地时间只用于展示与桶标签）。
- 轮次号 **6 位零填充**（`000042`），上限 99 万轮，超出再扩到 7 位。
- 分隔符用 `|`；会话 ID 是 UUID 天然安全，**只有标签需要转义**（`%`→`%25`，`|`→`%7C`）。

| 表 | 键 | 值 | 用途 |
|---|---|---|---|
| `turn` | `<sid>\|<turnNo>` | turn 全量记录 | 主数据 |
| `step` | `<sid>\|<turnNo>\|<stepNo>` | step 记录 | 步级明细 |
| `turn_hour` | `<sid>\|<hourMs>\|<turnNo>` | turnId | 按小时找轮次（汇总/下钻） |
| `turn_tag` | `<sid>\|<tag>\|<ms>\|<turnNo>` | turnId | 按标签找轮次 |
| `turn_time` | `<ms>\|<sid>\|<turnNo>` | turnId | 跨会话按时间找轮次 |
| `session_meta` | `<sid>` | 计数 / 水位 / 开关 | O(1) 读会话状态 |
| `hour`/`day`/`month`/`year` | `<sid>\|<bucketMs>` | 桶记录 | 汇总数据 |

> **存储主键 ≠ 展示 key**：桶记录的 `key` 字段仍是 `2026-11-27T13` 这种可读标签（R10.1），主键用 `<bucketMs>` 只是为了排序与 O(1) `get`。

拆成两个域：

- `memory_raw`（`layout: per-record`）：turn / step / 三个索引 / meta —— 高频写、单条更新，避免整文件重写。
- `memory_rollup`（`layout: single`）：四个桶表 —— 数据量小，时常用整桶覆盖。

### E3 写入逻辑

#### E3.1 每轮结束（R2.2）

1. `turn-stopping` 只做三件事：从会话事件组装 turn 记录 → 塞进内存队列 → 立即返回（不阻塞收尾）。
2. 后台 writer 落盘，**顺序固定（先可重建的，后不可重建的）**：
   1. `step` 行（每步一条）
   2. `turn` 行
   3. 三个索引行：`turn_hour`、`turn_tag`、`turn_time`
   4. `session_meta`：`lastTurnNo` / `turnCount`（`update()` 读改写）
3. 每轮 5–10 次 `put`。中途失败不要紧：索引可由 turn 反推重建，**`turn` 行必须最后确认成功**；启动时跑一次修复扫描补齐缺失索引。

#### E3.2 小时桶

- 触发：整点后（`ctx.timer`）或浏览页按需。
- 读 `session_meta.lastRolledUpHour` → 用 `turn_hour` 前缀扫出该小时轮次 → 算免费字段（`turn_count`/`tag_counts`/`tool_usage`/`turns[]`）→ **只有 `summary` / `open_threads` 调模型**。
- `put` 小时桶 → 推进水位。
- 桶已存在又来数据（迟到）→ `update` 打 `dirty`，并把上层 day/month/year 逐级打脏。

#### E3.3 天 / 月 / 年桶

- **不需要扫描**：按子桶的 `<bucketMs>` 逐个 `get`
  - day：当天 24 个 hour 键（夏令时日为 23/25 个）
  - month：28–31 个 day 键
  - year：12 个 month 键
- 缺失的子桶 → `status: partial`。
- 确定性字段（`turn_count`/`tag_counts`）由子桶**求和**，不回读原文；只有叙述性字段调模型。
- 整桶覆盖写，`revision + 1`。

#### E3.4 级联与重算

`hour.dirty` → `day.dirty` → `month.dirty` → `year.dirty`。维护任务按时间正序、从下往上补。补算只动派生层，**原文永久不变**。

### E4 查询逻辑

#### E4.1 年 / 月 / 日（`memory_bucket_ymd`）

算出 `<bucketMs>` → `get` → 直接返回整条（R5.2）。**成本：1 次 get**。缺记录返回结构化 `empty`，不返回空数组。

#### E4.2 小时区间（`memory_hour`）

跨度 ≤ 24h（Q20）：
1. 枚举区间内的小时 → 逐个 `get` 小时桶（≤24 次）。
2. 返回各桶摘要 + 标签 + turnId 清单。
3. **区间只剩 1 个桶**时：`turn_hour` 前缀扫出该小时 turnId → `get` turn 行 → 返回原文（受字符上限约束）。

#### E4.3 轮次（`memory_turn`）

- 指定轮次号：`get`，O(1)。
- 轮次区间：零填充保证键连续，逐个 `get`。
- 时间段：`turn_hour` 前缀扫 → 得 turnId → `get`。

#### E4.4 标签（R1.3）

`turn_tag` 前缀 `<sid>|<tag>|` → 按键内 `<ms>` 数值过滤时间范围 → `get` turn。

#### E4.5 跨会话（`includeOtherSessions=true`）

`turn_time` 按键前缀取时间区间 → 命中即 turnId，**天然按时间有序**。
- 成本：扫全表键（内存迭代，10 万键约 1–3ms），再按限额截断。
- 保护：先数命中量，超阈值直接返回"请收窄条件"。

### E5 已知坑与对策

| 坑 | 说明 | 对策 |
|---|---|---|
| 无事务 | 写到一半崩溃 → 索引与 turn 不一致 | 固定写序 + 启动修复（索引可重建） |
| 写放大 | 每轮 5–10 次 `put`，每次落盘 | 队列 + 微批（同一 tick 的多轮合并）；meta 按需才 `update` |
| 全表驻留内存 | `loadAll` 把 turn 原文读进内存，10 万轮 × 2KB ≈ 200MB | `retentionDays` 定期裁剪；原文按月分表轮转；超阈值归档 |
| 单表膨胀 | 键越多，前缀扫越慢 | turn 相关表按月分片（`turn_00..turn_11` 轮转），旧月只读 |
| 时区 | 键用 UTC，本地日/月边界要换算 | 查询前把本地区间换成 UTC ms；记录存 `tz` 便于重算 |
| 删除级联 | 删会话要连带删索引 | 用 `turn_hour` 定位 turnId → 删 turn/step/三索引 → 删桶 |
| 汇总迟到 | 桶已生成又来数据 | `dirty` 标记 + 逐级重算（E3.4） |

### E6 取舍

- ✅ 零外部依赖、零原生模块、无 SQL 面；查询成本可预测。
- ✅ 检索模式已被 R5 限死（一个桶 / 一个会话 / 一个时间段），前缀扫描足够。
- ⚠️ 不适合"任意条件组合"（如"某标签 × 某项目 × 某天"三条件交叉），需要再加索引表。
- ⚠️ 数据量到百万级需重新评估（届时可整表导出 SQLite 做离线分析，实时路径仍走 KV）。

### E7 SQLite 方案复核（2026-11-30）

**结论：成本比原先估计低一个数量级，Q1 倾向由 A 改为 B。**

关键原因：这里的"内嵌 SQLite"**不是原生模块**，而是运行时自带的 `node:sqlite`。

核实证据（当前安装）：

- 安装目录 `version` 文件 = `44.7.0`（Electron 44）。
- DSH 自带包 `@deepseek-ai/dsh-session-query-sqlite/lib/index.js`：
  - `const { DatabaseSync } = await import("node:sqlite")`
  - `CREATE VIRTUAL TABLE ... USING fts5(..., tokenize = 'unicode61')`
- `app.asar.unpacked` 里**没有任何 sqlite 的 `.node`**（只有 node-pty / koffi / sharp / ripgrep 等）→ 证明确实走内置模块。

需要做的事（都不涉及编译）：

| 事项 | 工作量 | 说明 |
|---|---|---|
| 依赖安装 | **0** | 无第三方包、无 node-gyp、无 Electron ABI 重编、无构建脚本审批 |
| 建表 + 迁移 | 中 | `PRAGMA user_version` 自管，DDL 手写 |
| 索引 | 低 | `CREATE INDEX`，正是 KV 方案最痛的地方 |
| 事务 | 低 | `BEGIN/COMMIT`，KV 的"无事务"硬伤消失 |
| 分页 | 极低 | `LIMIT/OFFSET` 直接满足 R8.4 |
| 聚合 | 极低 | `GROUP BY` 出 `tag_counts` / `turn_count` |
| 全文检索 | 低 | FTS5 可用；也可复用 `ctx.sessionQuery` |
| 文件管理 | 中 | 插件数据目录 + WAL + 定期清理 / VACUUM |

真正的成本点（不是编译）：

1. **`DatabaseSync` 是同步 API** → 长查询阻塞主进程。对策：查询必须走索引；统计靠预聚合（桶表）；R8 用真分页。
2. **`node:sqlite` 仍是实验性 API** → 升级可能改签名。对策：pin 行为 + 回归测试；DSH 自身也在用，风险可控。
3. **单文件损坏半径大** → 需要备份；KV 是 per-record，坏一条影响小。
4. **schema 迁移是长期负担** → 以后每次加字段都要写迁移。

对比：

| 维度 | KV + 自建索引 | SQLite（`node:sqlite`） |
|---|---|---|
| 安装成本 | 0 | 0 |
| 范围查询 | 前缀扫 + 内存过滤 | 索引，原生 |
| 全文检索 | 需自建倒排 | FTS5 内置 |
| 聚合 | 手算 | `GROUP BY` |
| 事务 | 无 | 有 |
| 分页 | 游标 | `LIMIT/OFFSET` |
| 迁移负担 | 无 schema，加字段自由 | 每次都要迁移 |
| 内存占用 | 全表驻留 | 按需页缓存 |
| 损坏半径 | 单条记录 | 整个文件 |

**修订建议（三选一）**：

- **B1 纯 SQLite（推荐）**：原文 + 摘要 + 桶全进一个库，自建 FTS5。
- **B2 混合**：原文与摘要进 SQLite；**跨会话内容检索优先走 `ctx.sessionQuery`**（它已对全部会话事件建好 FTS5 索引，**连插件安装之前的历史也能搜**），自建库只负责时间桶与轮次结构化数据。
- **B3 纯 KV**：仅当"零 schema、零迁移"优先级最高时选。

B2 的额外价值：R4.2 的跨会话全量检索，插件自己的库拿不到"安装前"的数据，`sessionQuery` 正好补上这段空窗；两路结果合并成同一返回结构即可。

### E8 能否"轮次/步用 DSH 的 FTS5、年月日时用自建 FTS5"？（2026-11-30 复核）

**结论：可以作为「读」混用，不能作为「写」混用。**

`ctx.sessionQuery` 底层是 DSH 的**派生只读索引**，证据（`dsh-session-query-sqlite/lib/index.js`）：

- 表名白名单 `DERIVED_USER_TABLES`（只认 8 张表）：出现任何陌生表 → `throw new Error("... has unrecognized user tables")`，**服务直接起不来**。
- `PRAGMA application_id` 校验：不是它自己的 id 就拒绝打开该库。
- `user_version !== 8` → `resetDerivedSchema()` 执行 **DROP 全部表**，即任何版本升级都会清空。
- 对外只有读方法：`searchEvents / searchSessions / readSession / listEvents / filterEvents / traceSession`，**没有写入接口**。

所以"把轮次/步写进 DSH 的 FTS5"不可行：既破坏了它的索引（服务起不来），又会在下一次升级时被清空。

**正确的分界线不是时间维度，而是「原文 vs 派生」：**

| 数据 | 性质 | 建议归属 |
|---|---|---|
| 用户原文 / 模型回答 / 工具调用与结果 | 原文：大、与 session log 重复、已有权威源 | DSH 会话日志（可经 `sessionQuery` 读） |
| 轮次摘要 / 标签 / 时间桶 | 派生：小、只此一份、必须自己负责 | 自建 SQLite + FTS5 |

为什么不按"轮次/步 vs 年月日时"切：轮次与步**就是原文**（体积大、和会话日志重复、已有权威源），年月日时才是**派生**（小、唯一）。按时间维度切会出现"同一个库既存原文又存派生"的错位，反而更难维护。

三种架构：

| 方案 | 原文 | 派生 | 优点 | 缺点 |
|---|---|---|---|---|
| **A1 分层**（你设想的修正版） | 不复制，按需读 `sessionQuery` | 自建库 | 存储最省；天然覆盖安装前历史 | 查询需两路合并；删会话后原文不可追；下钻依赖日志 |
| **A2 单库自建 + 历史回填**（推荐） | 复制进自建库 | 同库 | 查询单源、语义一致；删会话后仍可查 | 存储翻倍；需一次性回填 |
| **A3 双源实时合并** | 实时读 `sessionQuery` | 自建库 | 无重复存储 | 运行时合并/去重/排序，复杂度最高 |

**推荐 A2**：把"安装前历史"用一次性启动回填解决（读 `sessionQuery.readSession` 灌进自建 FTS5），运行时只有一个数据源；回填完成后不再依赖 `sessionQuery`。既拿到覆盖性，又没有双源合并的复杂度。

**若选 A1**，必须接受：R8.4.5 的二次下钻在"会话已删除 / 日志被清理"时只能降级为仅显示摘要——这与 Q11「保留但不可查」、Q7「删除级联」需要一起定（见 Q26）。

---

## 10. 附录 F：SQLite 表结构设计（A2：单库自建 + 历史回填）

### F0 设计原则

1. **单一数据源**：一个库文件，运行时只查自己；`sessionQuery` 只用于**一次性历史回填**。
2. **两层分离**：原文层（`turn`/`step`）不可变；派生层（`turn.summary`、`tag`、`bucket`）可整块重算。
3. **时间一律存 UTC 毫秒**（INTEGER）；本地时间只作为可读 `label` 冗余存一份，桶边界由本地时区换算得出（R9）。
4. **公共列进 SQL 列、维度特有结构进 JSON**：桶的查询维度（会话 / 时间 / 维度）都落在公共列上，`payload` 只用于展示，不参与过滤。

### F1 表清单总览

| 表 | 职责 | 对应需求 |
|---|---|---|
| `session` | 会话登记、子会话树、会话级开关、汇总水位 | R7.1 / R3.7 / R8.1.2 / Q17 |
| `turn` | 轮次原文 + 摘要 + 标签冗余 | R2.2.2 / R10 |
| `step` | 步级明细 | R2.2.3 |
| `tag` | 标签（多对多，模型标签 + 规则标签） | R2.2.2 / R1.3 / R10.2 |
| `bucket` | 小时 / 天 / 月 / 年四种桶（单表 + `dimension`） | R3 / R10 / R5 |
| `turn_fts` / `bucket_fts` | FTS5 全文索引 | R2.3.3 / R4.2 |
| `job` | 后台任务（摘要、汇总、回填、清理） | R2.2.4 / R3.3 / R3.7 |
| `meta` | 全局 KV（schema 版本、回填游标、GC 时间） | — |

**为什么四种桶用一张表**：R8 浏览页要"按维度筛选 + 按时间分页"，单表一句 `WHERE dimension=? AND bucket_start BETWEEN ? AND ?` 就够；四张表就得 UNION，且后续加"季度 / 周"维度又要改结构。

### F2 DDL

#### F2.1 session

```sql
CREATE TABLE session (
  session_id        TEXT PRIMARY KEY,
  parent_session_id TEXT,                    -- NULL = 根会话，支持子会话树
  root_session_id   TEXT,
  depth             INTEGER NOT NULL DEFAULT 0,
  title             TEXT,                    -- 展示用，来自 DSH（Q29）
  cwd               TEXT,
  workspace_id      TEXT,
  tz                TEXT NOT NULL,           -- IANA，如 Asia/Shanghai
  created_at        INTEGER NOT NULL,
  last_active_at    INTEGER NOT NULL,
  last_turn_no      INTEGER NOT NULL DEFAULT 0,
  memory_enabled    INTEGER NOT NULL DEFAULT 1,     -- R7.1，创建时固化（R7.1.6）
  memory_source     TEXT    NOT NULL DEFAULT 'default', -- 'default' | 'user'
  last_rolled_up_hour INTEGER,               -- 水位线：已完成汇总的最后一个小时桶起点（R3.7）
  backfilled_at     INTEGER,                 -- 历史回填完成时间（NULL = 未回填）
  schema_version    INTEGER NOT NULL
);
CREATE INDEX session_by_parent  ON session(parent_session_id);
CREATE INDEX session_by_active  ON session(last_active_at DESC);
```

#### F2.2 turn（原文层）

```sql
CREATE TABLE turn (
  turn_pk        INTEGER PRIMARY KEY,        -- rowid，FTS 外部内容用
  session_id     TEXT    NOT NULL REFERENCES session(session_id) ON DELETE CASCADE,
  turn_no        INTEGER NOT NULL,
  requested_at   INTEGER NOT NULL,           -- 用户消息发出时间（UTC ms）
  completed_at   INTEGER,
  bucket_hour    INTEGER NOT NULL,           -- 归属小时桶起点（UTC ms，R9.3）
  status         TEXT    NOT NULL,           -- ok | aborted | error
  user_text      TEXT    NOT NULL,
  assistant_text TEXT,
  summary        TEXT,                       -- 派生（R2.2.2 本轮要求摘要）
  summary_model  TEXT,
  summarized_at  INTEGER,
  step_count     INTEGER NOT NULL DEFAULT 0,
  tool_names     TEXT,                       -- JSON 数组：规则标签来源
  tags_text      TEXT,                       -- 空格分隔的标签串，仅供 FTS
  revision       INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL,
  UNIQUE(session_id, turn_no)                -- 幂等键（R1.5）
);
CREATE INDEX turn_by_session_time ON turn(session_id, requested_at);
CREATE INDEX turn_by_time         ON turn(requested_at);   -- 跨会话时间检索（R4.2）
```

> `turn.tags_text` 是**冗余**（权威源是 `tag` 表），只为 FTS 服务；写入时同事务更新，另有修复任务校验（F6.4）。

#### F2.3 step（原文层）

```sql
CREATE TABLE step (
  step_pk    INTEGER PRIMARY KEY,
  turn_pk    INTEGER NOT NULL REFERENCES turn(turn_pk) ON DELETE CASCADE,
  step_no    INTEGER NOT NULL,
  kind       TEXT    NOT NULL,   -- assistant_text | tool_call | tool_result | error
  at         INTEGER NOT NULL,
  content    TEXT    NOT NULL,   -- 见 Q27 的截断策略
  tool_name  TEXT,
  truncated  INTEGER NOT NULL DEFAULT 0,
  UNIQUE(turn_pk, step_no)
);
CREATE INDEX step_by_turn ON step(turn_pk, step_no);
```

#### F2.4 tag

```sql
CREATE TABLE tag (
  turn_pk INTEGER NOT NULL REFERENCES turn(turn_pk) ON DELETE CASCADE,
  tag     TEXT    NOT NULL,
  kind    TEXT    NOT NULL,      -- model | rule
  PRIMARY KEY (turn_pk, tag)
);
CREATE INDEX tag_by_name ON tag(tag, turn_pk);
```

#### F2.5 bucket（单表四维度）

```sql
CREATE TABLE bucket (
  session_id     TEXT    NOT NULL REFERENCES session(session_id) ON DELETE CASCADE,
  dimension      TEXT    NOT NULL CHECK (dimension IN ('hour','day','month','year')),
  bucket_start   INTEGER NOT NULL,      -- 本地边界换算出的 UTC ms，左闭
  bucket_end     INTEGER NOT NULL,      -- 右开
  label          TEXT    NOT NULL,      -- '2026-11-27T13' / '2026-11-27' / '2026-11' / '2026'
  tz             TEXT    NOT NULL,
  tz_offset      INTEGER NOT NULL,      -- 生成时偏移（分钟）
  turn_count     INTEGER NOT NULL DEFAULT 0,
  status         TEXT    NOT NULL,      -- complete | partial | empty
  dirty          INTEGER NOT NULL DEFAULT 0,
  revision       INTEGER NOT NULL DEFAULT 1,
  summary        TEXT,
  payload        TEXT,                  -- JSON：维度特有字段（R10.2–R10.5）
  tag_counts     TEXT,                  -- JSON {"tag": n}
  source_keys    TEXT,                  -- JSON 数组：子桶 label
  model          TEXT,
  generated_at   INTEGER,
  schema_version INTEGER NOT NULL,
  PRIMARY KEY (session_id, dimension, bucket_start)
);
CREATE INDEX bucket_by_dim_time    ON bucket(dimension, bucket_start);
CREATE INDEX bucket_by_session_time ON bucket(session_id, bucket_start);
CREATE INDEX bucket_dirty          ON bucket(dimension, bucket_start) WHERE dirty = 1;
```

`payload` 形状（对应 R10.2–R10.5）：

| dimension | payload 内容 |
|---|---|
| `hour` | `{turns:[{turnNo, at, brief, tags[]}], tool_usage, open_threads}` |
| `day` | `{themes[], highlights[], active_hours[], decisions[], todos[]}` |
| `month` | `{arc[], topics[], milestones[], tag_trend, coverage}` |
| `year` | `{eras[], recurring[], preferences[], month_index[]}` |

> R10.1 的 `range_start` / `range_end` 就落在 `bucket_start` / `bucket_end`；`key` 落在 `label`。字段一一对应，没有丢项。

#### F2.6 FTS5

```sql
CREATE VIRTUAL TABLE turn_fts USING fts5(
  user_text, assistant_text, summary, tags_text,
  content = 'turn', content_rowid = 'turn_pk',
  tokenize = 'trigram'            -- 中文场景（Q28）
);

CREATE VIRTUAL TABLE bucket_fts USING fts5(
  summary, tags_text,
  content = 'bucket', content_rowid = 'rowid',
  tokenize = 'trigram'
);
```

外部内容表的同步用触发器（`AFTER INSERT/DELETE/UPDATE` 三个），删改时先写 `'delete'` 指令再插新值；模式固定，这里只给插入：

```sql
CREATE TRIGGER turn_ai AFTER INSERT ON turn BEGIN
  INSERT INTO turn_fts(rowid, user_text, assistant_text, summary, tags_text)
  VALUES (new.turn_pk, new.user_text, new.assistant_text, new.summary, new.tags_text);
END;
```

> 数据损坏或批量导入后可用 `INSERT INTO turn_fts(turn_fts) VALUES('rebuild');` 整体重建。

#### F2.7 job / meta

```sql
CREATE TABLE job (
  job_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL,   -- summarize_turn | rollup_hour | rollup_day | rollup_month | rollup_year | backfill | gc | repair
  session_id  TEXT,
  dimension   TEXT,
  bucket_start INTEGER,
  state       TEXT    NOT NULL,   -- pending | running | done | failed
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX job_pending ON job(state, created_at) WHERE state = 'pending';

CREATE TABLE meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
-- 例：('schema_version','1')、('backfill.cursor', ...)、('gc.last_run_at', ...)
```

### F3 中文分词的现实问题（Q28）

DSH 自己的索引用 `tokenize = 'unicode61'`。这对中文基本等于「整句一个 token」——搜"对话"匹配不到"我们的对话记录"。

三个选择：

| 方案 | 效果 | 代价 |
|---|---|---|
| `trigram` | 支持任意子串，中文效果好 | 索引体积约为原文 1–1.5 倍；**MATCH 最少 3 字符** |
| `unicode61` | 英文/代码效果好，中文几乎不可用 | 索引小 |
| 双表（各建一份） | 兼顾 | 写入放大、维护两套 |

建议：**trigram 为主**；1–2 个字的短查询退化为 `LIKE '%xx%'`（trigram 索引也能加速 LIKE 前缀匹配，但短词仍需扫描，用限额兜住）。

### F4 典型查询

```sql
-- ① 会话 + 子会话树（R8.1.2 / Q17）
WITH RECURSIVE tree(id) AS (
  SELECT session_id FROM session WHERE session_id = :sid
  UNION ALL
  SELECT s.session_id FROM session s JOIN tree t ON s.parent_session_id = t.id
)
SELECT * FROM tree;

-- ② 数据浏览页表格（R8.2 / R8.4，分页 + 维度过滤）
SELECT label, bucket_start, bucket_end, turn_count, summary,
       tag_counts, status, dirty, revision, generated_at
FROM bucket
WHERE session_id IN (SELECT id FROM tree)
  AND dimension = :dim
  AND bucket_start >= :from AND bucket_start < :to
ORDER BY bucket_start DESC
LIMIT :limit OFFSET :offset;

-- ②b 同一查询的 keyset 版本（推荐：避免深翻页 O(offset) 退化）
SELECT ...
FROM bucket
WHERE session_id IN (SELECT id FROM tree)
  AND dimension = :dim
  AND bucket_start >= :from AND bucket_start < :to
  AND (:cursor IS NULL OR bucket_start < :cursor)   -- 上一页最后一行的 bucket_start
ORDER BY bucket_start DESC
LIMIT :limit;

-- ③ 标签 + 时间段（R1.3）
SELECT t.turn_pk, t.turn_no, t.requested_at, t.summary
FROM tag g JOIN turn t ON t.turn_pk = g.turn_pk
WHERE g.tag = :tag AND t.session_id = :sid
  AND t.requested_at >= :from AND t.requested_at < :to
ORDER BY t.requested_at DESC
LIMIT :limit;

-- ④ 跨会话时间检索（R4.2）
SELECT turn_pk, session_id, turn_no, requested_at, summary
FROM turn
WHERE requested_at >= :from AND requested_at < :to
ORDER BY requested_at DESC
LIMIT :limit;

-- ⑤ 内容检索（FTS，R2.3.3）
SELECT t.turn_pk, t.session_id, t.turn_no,
       snippet(turn_fts, -1, '[', ']', '…', 24) AS snip
FROM turn_fts JOIN turn t ON t.turn_pk = turn_fts.rowid
WHERE turn_fts MATCH :q
  AND (:sid IS NULL OR t.session_id = :sid)
ORDER BY rank
LIMIT :limit;
```

### F5 写入事务与幂等

一轮对话 = **一个事务**，顺带解决 KV 方案的无事务问题：

```sql
BEGIN IMMEDIATE;
INSERT INTO turn (...) VALUES (...)
  ON CONFLICT(session_id, turn_no) DO UPDATE SET ...;   -- 幂等（R1.5）
INSERT INTO step (...) VALUES (...);                     -- 每步一条
INSERT INTO tag  (...) VALUES (...);                     -- 每个标签一条
UPDATE turn SET tags_text = :joined WHERE turn_pk = :pk;
UPDATE session SET last_turn_no = MAX(last_turn_no, :n),
                   last_active_at = :t
  WHERE session_id = :sid;
COMMIT;
```

- 幂等键：`UNIQUE(session_id, turn_no)`；重放同一个 turn 只更新不新增。
- `BEGIN IMMEDIATE`：直接拿写锁，避免读锁升级冲突。
- 崩溃安全：事务未提交则整轮回滚，重启后由 `job` 表重排（F6）。

### F6 维护任务

| 任务 | 触发 | 动作 |
|---|---|---|
| F6.1 摘要 | turn 落库后 | 生成 `summary` + 标签，回写并同步 `tags_text` |
| F6.2 小时汇总 | 整点 / 启动补算 | 读该小时 turn → 算统计 → 写 `bucket` → 推进 `last_rolled_up_hour` |
| F6.3 上级汇总 | 子桶全 `complete` 后 | day ← 24 个 hour，month ← 日，year ← 月；缺子桶标 `partial` |
| F6.4 修复 | 启动 | 校验 `tags_text`、补齐缺失桶、`turn_fts` 重建（可选） |
| F6.5 清理 | 每日 | 按 `retentionDays` 删 `turn`（级联 step/tag）→ 受影响的桶标 `dirty` 重算 |
| F6.6 回填 | 首次启用 | 用 `sessionQuery.listSessions()` + `readSession()` 逐会话灌入，写完置 `backfilled_at`，可断点续跑 |

### F7 容量估算

| 规模 | 原文 | FTS 索引 | 汇总 | 合计 |
|---|---|---|---|---|
| 1 万轮 | 20–50 MB | +8–15 MB | 可忽略 | **30–65 MB** |
| 10 万轮 | 200–500 MB | +80–150 MB | 数 MB | **0.3–0.7 GB** |

到 10 万轮就要认真考虑 `retentionDays` 和原文截断（Q27）。

### F8 待确认的小问题

| # | 问题 | 倾向 |
|---|---|---|
| Q27 | `step.content` 单条上限（工具结果可能几 MB） | 32 KB 截断，标 `truncated=1`，原文按 `seq` 回读 |
| Q28 | 中文分词方案 | trigram + 短词 LIKE 兜底 |
| Q29 | 会话标题 / cwd 是否缓存在 `session` 表 | 缓存 + 事件更新（否则浏览页要实时打 DSH） |

### F9 规模与性能评估（100 会话 × 1 万轮 × 5 万步）

**数据量**：100 × 10,000 = **100 万轮**；100 × 50,000 = **500 万步**；原文 5–10 GB（取决于截断），FTS 索引再加 5–10 GB。

**结论：行数本身不是瓶颈，SQLite 处理千万行是常规量级。** 真正的瓶颈是四条特定路径。

| # | 路径 | 机制 | 百万级预期 | 风险 |
|---|---|---|---|---|
| 1 | 点查（某会话某小时桶） | 主键 / 索引点查 | < 1 ms | 无 |
| 2 | 会话内时间窗查 turn | `(session_id, requested_at)` 索引范围 | 1–5 ms | 无 |
| 3 | 跨会话 24h 检索 | `(requested_at)` 索引范围 | 1–10 ms | 无 |
| 4 | 标签 + 时间段 | `(tag, turn_pk)` 索引 | 5–20 ms | 无 |
| 5 | 浏览页第 1 页 | 索引范围 + `LIMIT` | 1–5 ms | 无 |
| 6 | 浏览页**第 500 页** | `OFFSET` 深翻页是 O(offset) | **数十 ms → 秒级** | ⚠️ 高 |
| 7 | FTS 罕见词 | trigram 索引 | 5–30 ms | 无 |
| 8 | FTS **常见词**（如"代码"） | 候选几十万 + `ORDER BY rank` 全排序 | **100 ms–数秒** | ⚠️ 高 |
| 9 | **1–2 字短词** `LIKE '%xx%'` | trigram 不覆盖，退化为全表扫 | **秒级** | ⚠️ 高 |
| 10 | `VACUUM` / 备份 / `integrity_check` | 全库 | 分钟级 | 需维护窗口 |
| 11 | 首次历史回填 | 5M 插入 + FTS 构建 | 数十秒–分钟 | 需分批提交 |

**对策（按性价比排序）**：

1. **原文截断（Q27）** —— 一步砍掉最大头。工具结果是体积主因，截到 32 KB 并标 `truncated`，原文按 `seq` 回读。
2. **保留期（Q7 / `retentionDays`）** —— 原文留 90 天，摘要永久。存量直接线性下降。
3. **分页改 keyset**（不用 `OFFSET`）：见 F4 ② 的游标版本。
4. **FTS 必带时间窗**（R5 已经强制）：候选集天然被压小。
5. **`PRAGMA` 调优**：`journal_mode=WAL`、`synchronous=NORMAL`、`cache_size=-64000`（64 MB）、`mmap_size`、定期 `ANALYZE` / `PRAGMA optimize`。
6. **索引只建必要的**：`step` 只建 `(turn_pk, step_no)`，**不要**给 500 万步建 `requested_at` 索引——没人会按时间单独查步。
7. **回填分批**：每 1000 行一个事务，避免超大 WAL。

**如果还不够**（比如单会话就到百万轮）：按会话分库——每个会话一个 SQLite 文件，跨会话检索走"会话清单 + 逐库查询"，成本与并发都可控。但这会把 A2 的"单源"拆掉，属于最后手段，先不做。

> 以上是**估算**而不是实测。实现后必须补一组基准测试（100 万轮合成数据），把这张表换成真实数字。

---

## 11. 命名方案（已定稿：记忆年轮 / Memory rings）

### 11.1 一个插件要起四个名字

| 层 | 示例 | 约束 |
|---|---|---|
| 包名 | `@local/dsh-memory-rings` | npm 合法名；发布前查占用 |
| Patch row id | `memory-rings` | 全局唯一，`cordis.patch.yml` 里用 |
| 中文标题 | 记忆年轮 | `locale/zh.json` → `meta.title` |
| 英文标题 | Memory rings | `locale/en.json`，**sentence case**（只首词大写） |
| 工具前缀 | `memory_*` | 已定：`memory_bucket_ymd` / `memory_hour` / `memory_turn` |
| 图标 | 同心圆 | SVG/PNG/WebP ≤ 256 KiB |

### 11.2 候选

| 名称 | 英文 | 语义贴合 | 评价 |
|---|---|---|---|
| **记忆年轮** ⭐ | Memory rings | ★★★★ | 年轮 = 按时间一层层累积，正好对应 hour/day/month/year 四层；图标好画；中文好念 |
| 回响 | Echo | ★★★ | 检索即"过去的声音回来"；短、国际化好；但 Echo 撞名多（Amazon Echo 等） |
| 编年 | Chronicle | ★★★ | 编年体直接对应时间分层；但偏"记录"、不体现"检索" |
| 拾忆 | Recall | ★★★ | 召回语义精准；但 **与 Windows 的 Recall 撞车**，不建议 |

### 11.3 定稿：记忆年轮 / Memory rings

- 中文标题：`记忆年轮`
- 英文标题：`Memory rings`（sentence case）
- 包名建议：`@local/dsh-memory-rings`（本地安装）→ 发布时换成自己的 scope
- row id：`memory-rings`
- 一句话描述（中文）：**按小时、天、月、年记录并压缩对话，让模型能回溯过去聊过什么。**
- 一句话描述（英文）：`Records and condenses conversations by hour, day, month, and year so the model can recall what was discussed.`
- 图标构想：三层同心环（对应时/日/月/年）＋ 环上一个小高亮点代表"当前桶"。

**理由**：这个名字把插件最独特的东西——**时间分层压缩**——直接编码进去了。叫"记忆 xxx"的插件很多，但"年轮"这个意象同时说明了"按时间累积"和"可回溯"，而且图标几乎不用设计。

### 11.4 发布前检查

- npm 包名是否被占用（`npm view <name>`）。
- 插件市场索引里是否已有同名 bundle。
- `locale/en.json` 与 `locale/zh.json` 的 `meta.title` / `meta.description` 都要写，不能只写一个。
- 图标要**真实渲染验证**过（文件名合法 ≠ 能画出来）。

---

## 12. 汇总规范（小时 / 天 / 月 / 年）

### G0 四条总原则

1. **统计与叙述分离**：`turn_count`、`tag_counts`、`tool_usage`、`active_hours` 这类字段**永远由规则算**，不交给模型；模型只写 `summary`、`highlights`、`themes`、`narrative` 这类叙述字段。
2. **只读下一级**：hour 读 turn，day 读 hour，month 读 day，year 读 month。任何一层都不重扫原文。
3. **叙述必须可追溯**：每条要点/主题带引用（`turnNo` 或子桶 `label`），不能出现无法定位的说法。
4. **可重算**：同一输入 + 同一 `prompt_version` + 同一 `model` → 结果稳定（温度 0），重算时 `revision + 1`。

### G1 输入契约（每一层读什么）

| 目标 | 输入 | 每单位预算 |
|---|---|---|
| hour | 该小时内的 `turn`：`user_text`(截 300 字) + `assistant_text`(截 500 字) + `tags` + `tool_names` + `status` | 最多 60 轮；超出按重要度采样 |
| day | 24 个小时桶的 `summary` + `turns[].brief` + `tag_counts` + `tool_usage` | 全部 24 条，不采样 |
| month | 28–31 个天桶的 `summary` + `highlights` + `tag_counts` | 全部，但天摘要超长时只取前 400 字 |
| year | 12 个月桶的 `summary` + `topics` + `milestones` | 全部 |

**重要度排序**（用于 hour 内超预算采样）：
含决定/结论 > 含代码或命令 > 含错误与修复 > 含文件路径 > 普通问答 > 寒暄。

**预算硬上限**（防超长输入）：

| 层 | 输入 token 上限 | 输出 token 上限 |
|---|---|---|
| hour | 4k | 600 |
| day | 8k | 1.2k |
| month | 16k | 2k |
| year | 16k | 3k |

超限就**先折半压缩再加**（例如月输入超限时，把 31 天按周分 5 组先各压 200 字），而不是直接截断尾巴——截尾巴会丢掉月末的事。

### G2 各层字段规范

#### hour

| 字段 | 类型 | 生成方式 | 约束 |
|---|---|---|---|
| `summary` | string | 模型 | ≤ 300 字，3–5 句 |
| `turns[]` | array | 规则 | 每项 `{turnNo, at, brief(≤40字), tags[]}`，`brief` 取用户输入前 40 字 |
| `tag_counts` | object | 规则 | 取 Top 20 |
| `tool_usage` | object | 规则 | 取 Top 10 |
| `open_threads` | string[] | 模型 | 该小时结束时仍未完成的事，≤ 5 条 |
| `status` | enum | 规则 | `complete` / `partial`（有 turn 缺摘要）/ `empty` |

#### day

| 字段 | 类型 | 生成方式 | 约束 |
|---|---|---|---|
| `summary` | string | 模型 | ≤ 800 字 |
| `themes[]` | array | 模型 | `{title, summary, refs[turnNo 或 label]}`，≤ 6 个 |
| `highlights[]` | array | 模型 | `{text, ref}`，5–10 条 |
| `decisions[]` | string[] | 模型 | 当天做出的决定/结论，≤ 10 条 |
| `todos[]` | string[] | 模型 | 当天遗留的待办，≤ 10 条 |
| `active_hours[]` | array | 规则 | `{label, turnCount}` |
| `tag_counts` | object | 规则 | 由 24 个小时合并 |

#### month

| 字段 | 类型 | 生成方式 | 约束 |
|---|---|---|---|
| `summary` | string | 模型 | ≤ 1500 字 |
| `arc[]` | array | 模型 | 本月主线 `{title, summary, refs[day label]}`，2–4 条 |
| `topics[]` | array | 模型 | `{name, days, refs}`，≤ 10 个 |
| `milestones[]` | array | 模型 | `{date, text, ref}`，≤ 8 条 |
| `tag_trend` | object | 规则 | `{new[], faded[]}`，与本月初次出现/消失对比 |
| `coverage` | object | 规则 | `{activeDays, totalDays}` |

#### year

| 字段 | 类型 | 生成方式 | 约束 |
|---|---|---|---|
| `narrative` | string | 模型 | ≤ 2500 字，按月串联 |
| `eras[]` | array | 模型 | 阶段 `{fromMonth, toMonth, title, summary}`，≤ 6 段 |
| `recurring[]` | array | 模型 | 反复出现的主题，≤ 10 条 |
| `preferences[]` | array | 模型 | 沉淀下来的偏好/约定（技术选型、习惯），≤ 15 条 |
| `month_index[]` | array | 规则 | `{label, oneLine}`，12 条 |

### G3 生成流程（每一层同一个状态机）

```text
触发 → 取输入 → 规则统计 → 预算裁剪 → 调模型(JSON 输出)
     → 校验(schema + 引用可解析 + 长度) → 落库 → 上层标脏
```

- **模型只返回 JSON**，由 `payload` 直接存；不返回 JSON 就重试 1 次，仍失败则 `status=partial` 且 `summary=null`（统计字段照样保留）。
- **校验不过不落库**：引用指向不存在的 turn/子桶、超长度、缺必填字段 → 视为失败。
- **失败重试**：最多 3 次，指数退避；连续失败进 `job` 表的 `failed`，等人工或下次触发。
- **幂等**：重算前先算输入指纹（`source_keys` + 各子桶 `revision` 的哈希），指纹没变就跳过。

### G4 摘要写作规范（写进 prompt 的硬约束）

1. **只写事实**：发生了什么、结论是什么、什么没做完。不写"用户可能想""感觉"这类推测。
2. **保留专有名词**：文件名、函数名、命令、报错原文**原样保留**——检索依赖它们。
3. **绝对时间**：写"11-27 13:20"，不写"刚才""昨天"。
4. **人称**：统一第三人称——"用户提出…""回答指出…"，不用"你/我"。
5. **不夸大**：没有完成的事写成"待办/未完成"，不能写成"已完成"。
6. **宁可少写**：信息不足就留空，不编。

### G5 标签规范

- **规则标签**（免费、可复现）：工具名、文件扩展名、项目目录名、编程语言、错误类型（`TypeError`）、命令名。
- **模型标签**（3–8 个）：中文名词短词，如 `数据库`、`插件开发`、`权限`；不复用同义不同形。
- **归一化**：小写化、去重、去停用词、同义词映射（`记忆库/记忆系统 → 记忆库`，映射表放配置）。
- **合并规则**：`tag` 表为权威源，`turn.tags_text` 是给 FTS 的冗余串；两者同事务写。

### G6 一致性校验（F6.4 修复任务的一部分）

| 校验 | 规则 |
|---|---|
| 计数一致 | `day.turn_count == Σ hour.turn_count`；月、年同理 |
| 引用可解析 | 所有 `refs` 指向的 turn / 子桶必须存在 |
| 长度合规 | 各字段不超 G2 预算 |
| 覆盖率 | `month.coverage.activeDays` == 有数据的 day 桶数 |
| 空洞 | `day.source_keys` 必须覆盖 24 个小时（缺失的记 `partial`，不静默跳过） |

### G7 一个小时的完整示例

输入（3 轮）：用户在 13:05 问插件目录结构，13:22 贴了一个报错，13:40 修好后要求整理需求。

输出：

```json
{
  "summary": "用户先确认了插件的目录结构，随后贴出 node:sqlite 加载报错，定位为 Electron 版本不匹配，修复后要求把讨论整理成需求文档。本轮完成了目录确认与报错修复两项。",
  "turns": [
    {"turnNo": 12, "at": 1764306300000, "brief": "插件目录结构怎么放", "tags": ["插件开发"]},
    {"turnNo": 13, "at": 1764307320000, "brief": "node:sqlite 加载失败", "tags": ["插件开发", "报错"]},
    {"turnNo": 14, "at": 1764308400000, "brief": "整理成需求文档", "tags": ["文档"]}
  ],
  "tag_counts": {"插件开发": 2, "报错": 1, "文档": 1},
  "tool_usage": {"read": 2, "bash": 1},
  "open_threads": [],
  "status": "complete"
}
```

### G8 成本估算（按默认模型）

| 层 | 单次输入 | 单次输出 | 频率 |
|---|---|---|---|
| hour | 1–4k tokens | ~400 | 每小时 |
| day | 4–8k | ~800 | 每天 |
| month | 8–16k | ~1.5k | 每月 |
| year | 12–16k | ~2k | 每年 |

按每天 8 个活跃小时算：**每天 ≈ 8 × 400 + 800 ≈ 4k 输出 token**，一个月 ≈ 12 万输出 token。这是"记忆"的固定开销，R3.5 的"空桶不调模型"和 R3.7 的"补算前询问"就是为它设的闸。

---

## 13. 变更记录

| 版本 | 日期 | 内容 |
|---|---|---|
| v0.1 | 2026-11-27 | 初稿：R1–R5 + 数据模型 + 运行时对接点 |
| v0.2 | 2026-11-27 | 新增 R6–R10；按原始编号重排 |
| v0.3 | 2026-11-27 | 落实 Q2–Q5、Q11–Q17；撤销 R2.1；工具定为 3 个；R5 改为区间检索 + 返回粒度策略；配置语义细化 + R7.4 清单；R3.7 水位线与补算询问；R8.1 含子会话；新增 Q18–Q23 |
| v0.4 | 2026-11-27 | 落实 Q18–Q23：工具确认 3 个；年/月/日返回桶完整记录；小时区间 ≤24h；补算询问双落点（设置页 + 对话卡片）；关闭会话后浏览页仍可见；时间格式带秒 |
| v0.5 | 2026-11-27 | **R6 冻结**（不做）；随之下线 R7.3、配置项 `turnPreview.showTimestamp`、Q14/Q15/Q23；实施顺序移除 v0.6 |
| v0.6 | 2026-11-27 | 新增 §9 附录 E：KV 键编码、双域布局、写入逻辑、查询逻辑（按维度）、已知坑与取舍 |
| v0.7 | 2026-11-30 | 新增配置子项 `memory.newSessionDefault`（新建对话自动开启，默认是）+ 应用时机与固化规则；新增 Q24/Q25 |
| v0.8 | 2026-11-30 | E7 复核：`node:sqlite` 内置（DSH 自身在用 FTS5），SQLite 成本大幅低于初估；Q1 倾向改为 B；附录 A 增补 `node:sqlite` 与 `ctx.sessionQuery` |
| v0.9 | 2026-11-30 | E8 复核：DSH 的 FTS5 为只读派生索引，不能写入；分界线改为「原文 vs 派生」；新增 R2.2.8 / Q26（A1/A2/A3 三架构） |
| v1.0 | 2026-11-30 | Q1/Q26 定案（SQLite + A2）；新增 §10 附录 F：8 张表 DDL、FTS5 与中文分词、5 条典型查询、写事务与幂等、维护任务、容量估算；新增 Q27–Q29 |
| v1.1 | 2026-11-30 | 新增 F9 规模与性能评估（百万轮 / 五百万步）：11 条路径的耗时估算 + 7 条对策；F4 补 keyset 分页 |
| v1.2 | 2026-11-30 | 新增 §11 命名方案：四层命名结构、4 个候选对比、推荐「记忆年轮 / Memory rings」 |
| v1.3 | 2026-11-30 | 命名定稿；新增 §12 汇总规范：输入契约与预算、四层字段表、生成状态机、写作约束、标签规范、一致性校验、小时示例、成本估算 |
