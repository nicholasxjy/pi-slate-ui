# pi-slate-ui 设计规范与架构

`pi-slate-ui` 是面向 [Pi](https://docs.pi.dev/latest/extensions) 的编辑式排版（Editorial Typography）展示层扩展。它不修改宿主的模型调度、工具执行、按键系统或会话持久化，而是从信息架构、视觉层级、色彩校准与状态栏密度控制出发，重塑 Pi 在全屏（fullscreen）与常规滚动（regular）模式下的阅读秩序与交互效率。

---

## 设计原则

### 1. 三级注意力层级（Attention Hierarchy）

终端里信息过载的根因是「所有状态争夺同一种亮度与版式空间」。`pi-slate-ui` 严格划分三级层级：

- **Tier 1 · 首要内容（Foreground）**
  - 用户输入与命令：全屏采用统一 2 列对齐的左置强调条 `  ▎ ` 与微弱 `userMessageBg` 背景带（右侧仅在首行放置轻量时间戳，不添加上下空行带宽），长提示超过 3 行自动折叠并支持点击或 `←`/`→` 展开；常规模式保持加粗提示符与完整滚动历史。
  - 模型正文与代码：完整保留终端自然留白（2 列统一左衬距），使用独立 `mdHeading`、`mdCode`、`mdLink` 与语义列表符号 `•`，移除多余装饰脚注。
  - 运行态与报错工具：运行中工具使用强调色 `▸` 脉冲与浅面板背景；失败工具以加粗 `┃` 轨与 `error` 语义色 `✗` 默认保持展开，错误退出状态直接可读。
- **Tier 2 · 结构与导航（Structural & Interactive）**
  - **开边细线编辑器（`SlateEditor`）**：采用上下双水平细线（`  ───...`）构建轻盈边界，取消封闭盒框，降低视觉束缚感；聚焦行使用 `❯`（Shell `!` / `!!` 模式切换为 `▎` 与底部 `shell` 标签），失焦空状态显示 `Ask anything…`；全屏模式下，思考和工具运行状态单独显示在输入框上方，左侧留两列，与正文对齐。状态行显示循环放大、收缩的星形图标（`· ✢ ✳ ✶ ✻ ✽`）、阶段名称（如 `Thinking…`、`Reading`、`Running N tools`）和耗时，空闲或宽度不足时不占行。`/`、`/skill`、`@file` 补全菜单以 `▸ ` 标示选中项并附带对齐描述列与滚动指示条。全屏补全菜单与编辑器共用一条分隔线，优先为每个候选项保留一行，剩余高度允许描述换行。
  - **编辑式欢迎页（`SessionHeader`）**：全屏首次启动展示居中 `▎ Pi` 版本头、当前工作区/Git 状态、分割线、`▸ ` 交互操作列表（Resume session / Select model / Changelog / Quit）及发行说明或快捷键提示；常规输入任意首字符即瞬时退场，退场后不再占据任何顶部高度。窗口缩小至无法显示菜单时，清除选中项并将光标还给编辑器。
  - **轻量 Sticky Prompt**：当长回复滚出视口时，顶部固定显示所属用户提示（超过 2 行时配合居中 `▲` 收起/跳转指示），点击即可回溯起点；无常驻顶部状态栏。
  - **思考块（Thinking）**：流式输出时在 `│` 细轨内实时预览最新 3 行（前附 `…`），结束后自动折叠为单行 `◇ Thought · X.Xs`，可通过 `Ctrl+E`、点击或 `←`/`→`（空输入选中时）独立展开完整 Markdown。
- **Tier 3 · 外围辅助（Chrome）**
  - 已完成工具调用自动折叠为单行安静摘要（`  │ ✓ Read path`、`  │ ✓ Edit file +N -M`、`  │ ✓ Code Mode · summary · N calls`），次要详情通过 `Ctrl+O` 或点击渐进披露（Progressive Disclosure）。
  - 全部辅助符号（如 `◇`、`✓`、`│`、`·`）与分割线刻意压缩对比度，避免抢占代码与回答的视线焦点。

---

## 底部状态栏（Adaptive Statusline）

为消除无谓的顶部常驻 chrome 并最大化垂直阅读空间，`pi-slate-ui` 将工作区坐标、模型推理配置、上下文进度与 Token 遥测整合至编辑器下方的自适应双行状态栏（无 topbar）：

- **第一行（Workspace & Git）**：左对齐使用 Nerd Font 图标与细竖线分隔（` | `）呈现工作区位置与 Git 状态，右对齐在有空间时呈现扩展状态（`setStatus`）或欢迎页 Pi 版本号：
  - `\uf07b 目录路径 | \ue725 Git 分支 +新增 −删除`（路径使用 `accent`，分支使用 `success`，增删计数沿用 diff 语义色）
- **第二行（Model, Thinking, Context & Tokens）**：左对齐呈现当前模型、思考等级、实心色块上下文进度条与会话累积 `In`/`Out` 计数；右对齐在存在缓存或费用数据时展示 `R:` / `W:` / `CH:` / `$cost`：
  - `模型名 | 思考等级 | ████████ pct% | In:N | Out:N`（模型名使用加粗 `mdHeading`，思考等级使用 `syntaxKeyword`，进度条仅使用前景色 `█` 与 `scrollbarTrack` 空槽，保持终端原生背景透明）
- **确定性缩退顺序（Deterministic Shrink）**：当终端变窄时，按信息保留价值由低到高依次降级或折叠：
  - 第一行：`dir`（全路径 → 目录名） → `git`（分支+净增删 → `分支*`） → 隐藏右侧 → 隐藏 `dir`（仅保留 `git`）
  - 第二行：右侧完整缓存与费用 → 仅费用/`R:` → 隐藏右侧 → 上下文条从 8 格缩退为 4 格 → 隐藏 `Out:` → 隐藏 `In:` → 隐藏思考等级 → 上下文条缩退为纯 `pct%`。仍放不下时缩短模型名，优先保留完整百分比。连模型名与百分比都无法辨识时仅保留模型名。
- **上下文色温告警**：上下文用量 `< 75%` 使用 `accent`；`75%–89%` 切换 `warning`；`≥ 90%` 切换 `error`；未知用量使用 `muted`。
- **高度响应式与补全态**：当终端高度 `< 18` 行或处于命令补全菜单状态时自动折叠第一行，仅保留第二行核心模型/上下文/Token 遥测。

---

## OKLCH 色彩体系与原生背景继承

### 原生画布继承（Native Canvas Inheritance）

`pi-slate-ui` **默认继承用户终端模拟器的原生背景与透明度**，不再通过私密 ANSI 序列劫持或全屏铺底色块覆盖桌面背景；仅用户消息窄带、选中高亮与运行态/展开态工具输出面板使用克制的半透明感层次色，与任意终端配色自然融合。

### 双主题对比度与色觉工程（`slate-dark` / `slate-light`）

`themes/slate-dark.json` 与 `themes/slate-light.json` 在 OKLCH 感知均匀色彩空间中独立校准（浅色主题并非深色数值的简单反转）：

1. **APCA 感知对比度分级**：
   - 正文与标题（Tier 1 `text` / `userMessageText` / `mdHeading`）：`Lc ≥ 75`
   - 次级元信息与路径（Tier 2 `muted` / `toolTitle`）：`Lc ∈ [49, 72]`
   - 折叠/静默辅助内容（Tier 3 `dim`）：`Lc ∈ [30, 51]`
   - 结构分割线与边框（Chrome `borderMuted`）：`Lc < 31`，保证分隔清晰但不喧宾夺主
2. **256 色终端安全回退**：真彩 token 在 256 色映射下仍严格保持 `text > muted > dim` 的单调亮度序。
3. **色觉障碍（CVD）可区分度**：Diff 增删色（`toolDiffAdded` / `toolDiffRemoved`）以及运行/警告/报错语义色在红绿色盲（Deuteranopia / Protanopia）模拟矩阵下仍具备明确色距分离（`Δ >= 100`）。

---

## 统一布局网格与扩展边界

- **2 列左轨系统**：全屏正文、用户 `▎ ` 提示、思考 `│` 预览、工具 `│`/`┃` 轨以及第三方扩展记录（`PluginOutput` / `alignNotice` / `alignPluginRecord`）统一收敛到一致的水平基线，避免多层嵌套产生视觉锯齿。
- **第三方工具与历史会话**：所有工具经过 `resolveToolRenderer` 封装统一标题与状态轨，同时透传插件原生交互组件（鼠标点击/焦点/键盘输入）；断开原插件恢复旧会话时，仍可展示保存的原始参数与文本结果，没有耗时字段的旧思考记录也能正常折叠与展开。
- **渲染缓存与零拷贝流式架构**：全部截取、换行、对齐均通过 `@earendil-works/pi-tui` 的终端显示列宽（display width）完成；窄窗流式工具输出采用零中间拼接的环形下标缓存、预拆分头尾切片与宽符号快速路径（避免大字符串父缓冲滞留老年代），Codemode 采用对象身份与块级增量缓存，Thinking 动画与布局缓存解耦重绘，`formatStatuslineRows`（`formatStatuslineTopRow` / `formatStatuslineBottomRow`）采用 `O(1)` 预测量整数算术缩退。

---

## Compact 输出流模式

在 `settings.json` 中设置 `"compact": true`，或用 `/ui-compact on` 在当前会话启用。默认关闭。启用后，用户提示与回复正文保持原有对齐，辅助信息使用低对比度的 `dim`，工具详情按需展开。

- **连续调用共用一行**。全屏模式将相邻的读取、搜索、编辑、命令、Code Mode（含普通失败与子调用错误）、技能读取、已完成的 Agent、MCP 和纯文本插件调用合并。运行时显示 `│ ▸ 6 tool calls · 2 running`，完成后显示 `│ ✓ 6 tool calls · 2 files changed +3 -2`；命令或 Code Mode 脚本失败时，`✗` 仅出现在失败计数前，如 `│ Ran 4 commands · ✗ 2 failed`（保持柔和 `│` 轨道，脚本/命令硬错误使用 `error` 色，仅 Code Mode 子调用错误使用 `warning` 色，按顶层调用计数）。同类调用保留 `Read 2 files`、`Ran 3 commands`、`Ran 2 Code Mode scripts` 等短标签。窄窗先收起文件改动数说明，再收起附加的技能数，优先保留失败个数与增删统计，并在必要时截断主标签以保住失败个数。
- **技能计数**。读取 `<名称>/SKILL.md` 时，技能与普通文件分开计数，按各自的原始完整路径去重。纯读取组显示 `Read 2 skills` 或 `Read 3 files · 1 skill`，混合调用组显示 `6 tool calls · 1 skill`。
- **正文和异常独立显示**。用户输入和模型正文划分不同组。单条孤立失败（无相邻工具或思考）、非执行类失败工具（如 `read`/`edit`/失败 `Agent`）、中断、截断、`fullOutputPath`/`fullOutputError`、图片、Agent 交接和交互式插件控件均保留独立显示。展开包含失败命令的分组时，失败成员保留 `┃ ✗`、错误预览、退出状态及上下留白。常规滚动模式每次调用保留短标题，避免回改终端滚动历史。
- **展开与恢复**。点击摘要查看步骤，点击成员查看详情，点击 `▾` 组头收起整组。并行调用乱序完成时保留已打开的组和成员。多行纯文本插件消息与记录缩至一行，点击可查看原文。`Ctrl+O` 全局展开工具、插件记录和正常完成的 `Worked for` 耗时，再按一次恢复折叠。
- **思考与提示**。相邻已结束的思考随工具组折叠，正文中的折叠思考和前置空行一起隐藏。已选中或手动展开的思考仍可见。`Ctrl+E` 查看当前选中或最近的思考，`Ctrl+T` 切换思考可见性。全屏长提示默认预览两行。
- **流式预览**。`streamingPreview` 默认关闭。设置 `"compact": { "enabled": true, "streamingPreview": true }` 后，运行中的工具独立显示，Slate 最多追加一行最新输出、状态或思考内容，完成后自动折叠。

---

## 验证体系

- `npm run check`：TypeScript 类型检查。
- `npm test`：组件状态、布局对齐、编辑器、思考、工具与别名行为单元测试。
- `npm run test:design`：静态 OKLCH / APCA / 256-color / 色觉障碍不变式检查 + 真实 Pi 1.8.0 PTY 下断点缩放（`120×40`、`80×40`、`60×24`、`38×24`、`38×14`）、原生背景继承、Chrome 行数预算（≤ 5 行）、深浅切换、错误 `┃` 轨自动验证。
- `npm run test:pty`：完整 `tmux` + 离线 fixture provider 端到端交互套件，覆盖欢迎页、键盘重映射、Slash/Skill 补全与内联着色、思考流与历史恢复、Git 净增删与离屏节流、插件工具交互及常规滚动模式。
- `npm run bench`：分别统计同宽缓存重绘、窄窗流式更新与展开 Codemode 渲染耗时，防性能回退。
- [会话回放与输入延迟](./README.md#rendering-benchmarks)分别衡量固定工作量下的渲染吞吐和真实 PTY 输入反馈。
