# st-image-router（智绘姬 imgthink 提示词适配器）

SillyTavern 第三方扩展：读取主聊天预设输出的 `<imgthink>` 画面规划，解析全部字段并按「硬覆盖 → 角色/会话基底 → 增强规则 / 能力卡 LLM 路由」三阶段选择目标规则与 ComfyUI 工作流档案，再调用 LLM 把规划改写成目标模型提示词，交给 **st-chatu8（智绘姬）** 本体生图并插图。

- 不修改 st-chatu8 本体文件即可运行（`patch-chatu8-host.mjs` 是可选补丁，仅修正参数面板的模型名显示）。
- 样式使用 st-chatu8 的主题变量，随智绘姬主题切换；支持手机宽度。

## 功能

- **全字段解析与结构化条件**：`<imgthink>` 解析为全字段对象，规则可分别指定 `fields`，支持 `allOf`（全部成立，子句内 OR）、`anyOf`、`exclude`、`fieldsNonEmpty`；字面词条与 `/pattern/flags` 正则均可；旧版关键词/正则规则自动等价翻译。
- **规则集与 v3 配置**：多规则集及 JSON 导入导出保留能力卡、结构化 `match`、硬覆盖 `override`、基底短板 `baseReject`；旧配置加载后默认 `routingMode: "rule"`，无命中时 v3 按最终兜底规则或第一条可用规则处理（`fallback.lastResort`），不再把该图按钮留在未命中状态。
- **三阶段 / 全流程路由**：阶段 1 硬覆盖（如画面文字非空 → Qwen）在四种模式下均生效；`hybrid` 下阶段 2 角色/会话基底直接放行，不调用 Router LLM；阶段 3 调用独立快速 Router LLM，以能力卡片做白名单 JSON 选择，失败/超时/非法输出自动降级到增强规则引擎 → `fallbackRuleId`。另有 **`llm_full` 全流程 LLM**：不用基底和 Router，让 Rewriter 模型一次读完整画面、能力卡与各规则 `promptRule`，直接返回 `{ruleId, reason, prompt}`；规则 id、JSON 或提示词格式校验失败时降级规则引擎 + 普通 Rewriter。硬覆盖命中时仍直接锁规则并用普通 Rewriter。
- **提示词改写（Rewriter）**：与 Router 分开配置；复用 st-chatu8 的 LLM API 配置，非流式 chat completions，支持并发、缓存、重试与超时配置。Router 输出只决定 ruleId，不会改写或拼接 `promptRule`。
- **规则级固定正负面提示词**：每条规则可设 `fixedPositive`（固定正面前置）、`fixedPositiveEnd`（固定正面后置）和 `fixedNegative`（固定负面）；最终正面按“前置固定 + Rewriter 主提示词 + 后置固定”拼接，重复的逗号标签会去重；固定负面只作用于本规则，不再把所有模型的全局负面硬套给目标模型。勾选 `useHostNegative` 时，再把宿主当前提示词预设的负面和 `UCP_comfyui` 叠在固定负面之前（适合 Anima 延续宿主 UCP；写实/Qwen 通常关闭）。
- **原生按钮点击也走路由**：点击聊天里的 st-chatu8 原生“生成图片”按钮时，适配器会拦截并改走当前路由模式（`rule`/`hybrid`/`llm`/`llm_full`），不再绕过 pending 路由让宿主用默认档案 + 全局 `anima` 预设直接出图；适配器自己触发的程序化点击带内部标记，不会被二次拦截。
- **多图支持**：一条回复多个 `<imgthink>` 块时逐块改写；同消息重复占位符会自动编号为 `__SIR_IMGTHINK_PENDING_1__ … _N__`，避免 st-chatu8 按 `data-link` 去重后只创建一个按钮；思维链中引用的占位符字样不会被误替换。
- **原生生图**：更新 st-chatu8 原生图片按钮的 `dataset.link` 后点击它；fetch 拦截器按目标档案渲染工作流；最终仍由 st-chatu8 本体接收 ComfyUI 响应、插图并缓存。
- **设置界面**：智绘姬设置 →「imgthink 适配」：顶部分为「模型与 LLM / 规则 / 测试与日志」三个分页（桌面端吸顶；≤820px 移动端自动取消吸顶并改为单行三等分，避免悬浮遮挡内容）；规则页支持规则复制、逐条折叠编辑与「全部收起」，规则内部再按普通匹配 / 能力卡 / 硬覆盖 / 基底短板 / 目标档案与提示词分组折叠；模型页把 Router 与 Rewriter 两张 LLM 子卡宽屏并排。切到「测试与日志」可运行规则测试器（显示解析字段、阶段、证据与 Router 降级原因；只试生成提示词，不生图）并查看最近处理日志。
- **自动生图开关**：设置页右上角「自动生图」默认开启，适配器改写完提示词后会自动点击智绘姬生图按钮并把提示词发送到 ComfyUI。关闭后仍会自动改写并保存提示词与单图决策，但不会自动点击，也不会发送 ComfyUI 请求；需手动点击图片按钮才会生图，首次点击直接复用已准备好的目标路由。关闭时同时停用宿主的自动 LLM 生图与自动点击开关，避免宿主绕过该设置。
- **单图决策面板开关**：设置页右上角「决策面板」默认开启，控制每张已处理图片下方的决策面板（命中规则 / 阶段 / 原因、过期提示、「改用其他规则重画」下拉和「设为角色基底」按钮）。关闭后立即移除页面中已有的决策面板且不再注入；单图决策数据仍保留在消息 `extra.stImageRouter` 中，之后重新开启可恢复显示；自动改写、生图路由与图片旁的路由/重写快捷按钮不受影响。
- **性能优化（v3.4.0）**：
  - 后台 `syncRouteRegenButtons()` 的 MutationObserver 只处理会新增/移除消息或原生图片按钮的变化，忽略适配器自身按钮/决策面板与图片展开、收起、预览等无关 DOM 变化；同步改为防抖 + `requestIdleCallback`（不可用时回退定时器），不再在生图进度或图片缩放时抢占主线程。
  - 图片旁的路由/重写伴随按钮只在首次创建或宿主按钮被替换时调用一次 `getComputedStyle()` 取色和样式；后续同步复用缓存，不再每次同步强制浏览器回流计算样式。
  - 设置页控件改为**原地增量更新**：切换四种选模方式、最终兜底、自动生图、决策面板、宿主自动开关、角色/会话基底，以及展开/收起/复制/删除/移动规则时都不再重建整个面板；分页淡入动画已移除，点击不再闪烁或跳滚动位置。
  - 配置弹窗关闭时，界面注入观察器不再随聊天流式更新反复调度；切到「测试与日志」分页时才刷新日志 DOM；ComfyUI 档案模型标签在同一次设置会话内按档案对象缓存，避免每次展开规则都重新解析全部工作流 JSON。
- **宿主状态开关**：顶部宿主状态条中的按钮可反复切换——宿主自动 LLM 生图 / 自动点击任一开启时点击全部关闭，全部关闭时点击全部开启，按钮文字随状态变化。
- **单图决策与重画**：每张已处理图片旁显示决策徽标（规则、阶段、原因；内容改动后标记已过期），可选择其他规则只重写该块提示词并重画，或用「设为角色基底」固定为该角色的默认基底；不重刷主聊天回复。
- **宿主参数面板补丁（可选）**：修正「查看生成参数」里 `模型` 字段可能显示成顶层模型名的问题。

## 环境要求

- SillyTavern（支持第三方扩展）
- 已安装并启用 **st-chatu8（智绘姬）**，且已有可用的 ComfyUI 工作流档案与 LLM API 配置
- 主聊天预设需要输出 `<imgthink>` 画面规划 + 占位符 `image###__SIR_IMGTHINK_PENDING__###`；可参考 [`examples/imgthink-prompt-module.txt`](examples/imgthink-prompt-module.txt)
- 运行测试需要 Node.js 20+；正常使用插件不需要本地构建

## 安装

### 方式 A：SillyTavern 扩展管理器（GitHub 地址）

1. 将本目录上传到 GitHub 仓库，仓库根目录必须直接包含 `manifest.json`（即本目录内容，不要再套一层文件夹）。
2. 在 SillyTavern 打开 **Extensions / 扩展** → **Install Extension / 安装扩展**，填入仓库地址：
   `https://github.com/tanght233/st-image-router`
3. 刷新酒馆页面。浏览器控制台出现 `[st-image-router] imgthink 提示词适配器已加载` 即加载成功。

> 插件无需构建，克隆/下载后即可被 SillyTavern 加载。

### 方式 B：手动复制

把本目录复制到：

`<SillyTavern>/public/scripts/extensions/third-party/st-image-router/`

确保该目录下直接存在 `manifest.json`，然后刷新酒馆。

## 配置

1. 在 **智绘姬设置 → LLM** 中确认至少有一个可用的 LLM API 配置：原有 Rewriter 默认使用 `默认`；建议为 Router 新增一个快速、非推理的 profile（默认 `routerLlm.profile: "默认"`，需要在界面里切换，或直接补充使用 `默认`）。
2. 打开 **智绘姬设置 →「imgthink 适配」**：
   - 确认「启用适配器」已开启；右上角「自动生图」默认开启（改写后自动发送到 ComfyUI），不想自动生图时把它关闭即可，适配器仍会自动改写提示词，但只在你手动点击图片按钮时才生图；旁边的「决策面板」控制每张图片下方是否显示命中规则 / 改用其他规则重画 / 设为角色基底，不需要时关掉即可；
   - 在「模型与 LLM」分页的全局设置中先选「怎么挑模型」的四张卡片之一（「只按规则选模型」=`rule`、「基底优先，异常再智能选」=`hybrid`、「每张图都让 AI 选模型」=`llm`、「全流程 LLM：一步选模 + 写词」=`llm_full`），再确认最终兜底规则、Router LLM（profile / maxTokens / timeout / temperature）与 Rewriter LLM（profile / maxTokens / 超时 / 并发 / 重试 / 缓存）；旧规则默认匹配字段收在「高级」折叠区，通常不用改；`llm_full` 直接沿用 Rewriter LLM 的 profile、tokens、超时和 temperature，Router 卡片在该模式与 `rule` 模式下不参与；
   - 非 `rule` 模式保存时会确保有可用兜底规则；若当前活动规则集没有可用规则，会明确提示；
   - 「角色 / 会话基底」：为当前角色卡设置默认基底；当前会话可覆盖为「继承角色卡 / 不使用基底 / 本会话固定某规则」。会话设置优先于角色卡；引用的规则已停用或删除时显示失效警告并进入阶段 3；
   - 在「规则」分页的规则集工具栏中切换/新建/重命名/删除规则集，或「导入」JSON 规则集、「导出」当前规则集；旧版扁平规则会自动迁移为「默认规则集」；
   - 在当前规则集中新增或编辑规则：
     - 规则卡片右上角「复制」：完整复制匹配条件、能力卡、硬覆盖、基底短板、目标档案、固定正负面、宿主负面开关与提示词规则，生成新 id 的副本并插入原规则下方；名称自动追加「副本 / 副本 2 …」，原规则、最终兜底与角色 / 会话基底绑定不受影响；
     - 普通匹配条件 `match`：字段范围（每行一个；留空继承全局字段；`*` 表示整段）、`allOf`（每行一个 AND 子句，子句内 OR 词条用 ` || ` 分隔）、`anyOf`、`exclude`、`fieldsNonEmpty`；字面词条或 `/pattern/flags` 正则；空条件永不命中；
     - 能力卡片 `capabilityCard`：2–3 句写给 Router LLM 的适用/不适用边界；
     - 硬覆盖 `override`：条件命中则优先锁定本规则（先于基底与 LLM）；条件为空不启用；
     - 基底短板 `baseReject`：仅在本规则作为 `hybrid` 基底时检查，命中则基底失效并进入阶段 3（本规则被排除出本轮候选，但仍可作为显式最终兜底并记录 forced）；
      - 目标 ComfyUI 档案：必须是本机 st-chatu8 中实际存在的档案名；
      - 固定提示词 `fixedPositive` / `fixedPositiveEnd` / `fixedNegative`：本规则专属的固定正面前缀、正面后置和固定负面；留空则不加。Anima 可填 `masterpiece, best quality, score_7, safe` 前置、`best quality, amazing quality, very aesthetic, absurdres` 后置，以及 `worst quality, low quality, score_1, score_2, score_3, artist name` 负面；
      - `useHostNegative`：勾选后会把宿主当前预设负面和 `UCP_comfyui` 放在本规则固定负面之前；不勾选则只用本规则 `fixedNegative`，避免把 Anima 的 `photo, realism` 等负面套给写实模型/Qwen；
      - 生图提示词规则 `promptRule`：只作为 Rewriter 的 system prompt，按目标模型的提示词格式编辑；
      - 输出语言校验 `outputLanguage`：`auto`（默认，不限制语言）/ `zh`（中文为主：汉字少于 8 个或汉字数不足英文词数 2 倍时拒绝重试）/ `en`（英文为主：出现 CJK 字符会被拒绝）。语言策略由本字段决定，运行时不再从 `promptRule` 正文猜；改写规则的目标语言后请同步调整此项；
      - `allowOriginalText`：仅 `outputLanguage=en` 时生效；允许画面原文/海报文字保留 CJK（整段仍须以拉丁字母为主），例如“英文海报提示词里原样保留中文标题”。规则命中仍只读取 `<imgthink>` 的字段，与输出语言校验互不影响；
   - 「模型与 LLM」分页顶部的「关闭 / 开启宿主自动 LLM 生图与自动点击」是可反复切换的按钮：适配器自动处理时建议保持关闭，关闭「自动生图」时也会自动把它们关闭；需要恢复宿主原行为时可再点一次开启；
   - 在「测试与日志」分页可用「规则测试器」粘贴一段 imgthink：会按当前路由模式/基底设置执行真实判定（需要时调用 Router 或全流程 LLM），显示全字段、命中阶段、证据、降级原因和试生成结果（不会生图）。
3. 参考规则集：[`examples/rules.example.json`](examples/rules.example.json)，可在界面「导入」直接导入。其中 `targetProfile` 名称只是示例，导入后需改成你自己的档案名。
4. 在主聊天预设里加入/启用输出 imgthink + 占位符的模块（参考 [`examples/imgthink-prompt-module.txt`](examples/imgthink-prompt-module.txt)），不要启用旧版直接输出生图提示词的模块。
5. 正常聊天发送消息，插件会自动完成：硬覆盖检查 →（hybrid）基底直通 → 动态分发（规则 / Router / 全流程 LLM）→ 生成 Rewriter 主提示词（普通模式由 Rewriter 改写，全流程模式已在同一次调用产出）→ 拦截器按目标规则的固定正负面拼成最终提示词并渲染目标工作流 → 写回消息并保存 → 写入单图决策 → 点击原生按钮 → 按目标档案生图并插图。
6. 已处理图片下方（`.mes_text` 之外）会出现决策面板：显示规则/阶段/原因，可下拉选择「改用其他规则重画」（只重写当前块并强制调用 Rewriter，不调用 Router），或在有效决策上点击「设为角色基底」。

## 宿主参数面板补丁（可选）

st-chatu8 在调用 `replacepro()` **之前**就构造了 `genParams`（包括 `model`、`resolvedPrompt`、`negativePrompt`、`yushe`），所以当 fetch 拦截器把工作流改写到 Anima / Qwen 等目标档案后，「查看生成参数」里的模型、实际提示词、负面提示词和提示词预设可能仍显示宿主拦截前的值（例如 Qwen 模型却显示全局 `anima` 预设的前缀；实际请求和出图不受影响，可看 ComfyUI 历史或适配器 `stage=route` 日志确认）。

`patch-chatu8-host.mjs`（当前 V3）在 st-chatu8 的 `buildGenParams()` 返回前加一段查表代码：读取适配器在创建 pending 路由时登记的 `globalThis.__SIR_ROUTE_INFO_BY_PROMPT__`（最终正负面、规则名、目标模型），覆盖 ComfyUI 记录的 `result.model`、`result.resolvedPrompt`、`result.negativePrompt`、`result.yushe`，并移除已不实的 `promptTriggers/promptReplaceId/yusheRandom`；若旧环境只有 `__SIR_MODEL_BY_PROMPT__` 则回退到只修模型。

在插件目录执行：

```bash
node patch-chatu8-host.mjs --apply     # 打补丁（幂等；自动备份到 st-chatu8/.sir-patch-backup/）
node patch-chatu8-host.mjs --status    # 查看是否已打补丁
node patch-chatu8-host.mjs --restore   # 从备份还原
# 可选参数：
#   --host <st-chatu8 目录>   默认取同级的 ../st-chatu8
#   --optional                找不到 st-chatu8 时跳过并正常退出
```

说明：

- SillyTavern 的「Install Extension」不会执行 `npm install` 或 `postinstall`；通过 GitHub 安装后请手动执行一次 `--apply`。
- 若使用 `npm install`，`package.json` 的 `postinstall` 会自动运行 `--apply --optional`（st-chatu8 不在默认位置时会跳过）。
- **st-chatu8 本体更新并覆盖 JS 文件后，需要重新执行 `--apply`。**
- 补丁只修正**新生成**图片的参数记录；已经生成的历史图片不会回溯更新。
- 从 V1/V2 旧补丁升级会自动使用 `.sir-patch-backup/` 里的干净原件迁移到 V3；若此前从未打过补丁，直接 `--apply` 即可。
- 该补丁依赖 st-chatu8 的 `buildGenParams` 结构，若宿主结构变化锚点找不到，脚本会报错退出而不改动文件。

## 配置项默认值

| 设置 | 默认值 | 说明 |
|---|---|---|
| `version` | `3` | 设置结构版本；v2 加载时自动迁移到内存中的 v3 结构 |
| `enabled` | `false`（通过界面开启后为 `true`） | 适配器总开关 |
| `autoGenerate` | `true` | 自动生图总开关：`true` 时改写完成后自动点击智绘姬原生按钮生图；`false` 时只自动改写，手动点击图片按钮后才发送到 ComfyUI |
| `showDecisionPanel` | `true` | 单图决策面板开关：`true` 时在每张已处理图片下方注入规则命中、改用其他规则重画与设为角色基底面板；`false` 时移除并停止注入，决策数据仍保留 |
| `routingMode` | `rule` | `rule` 纯增强规则；`hybrid` 硬覆盖→基底→Router/规则兜底；`llm` 每图 Router LLM；`llm_full` 全流程一步选模+写词（使用 Rewriter LLM 配置，阶段 1 硬覆盖始终生效） |
| `fallbackRuleId` | `''` | 最终兜底规则；已设置即生效并忽略 enabled；未设置时仍取第一条可用规则（lastResort） |
| `routerLlm.profile` | `默认` | Router LLM 的智绘姬 profile；建议改成快速非推理 profile |
| `routerLlm.maxTokens` | `96` | Router 输出上限（32–512） |
| `routerLlm.timeoutMs` | `4000` | Router 超时（1000–15000 ms），失败立即降级 |
| `routerLlm.temperature` | `0` | Router 采样温度（0–1） |
| `matchFields` | `['画风判断', '画风锁']` | 旧规则与未填写字段范围的 `match`/条件继承的默认字段；留空匹配整段 imgthink |
| `llm.profile` | `默认` | 复用 st-chatu8 的 LLM 配置名 |
| `llm.maxTokens` | `4096` | Rewriter 最大输出 tokens |
| `llm.timeoutMs` | `120000` | Rewriter 单次 LLM 超时（ms） |
| `llm.temperature` | `0.4` | 采样温度 |
| `concurrency` | `2` | 每条消息 LLM 并发数（1–5） |
| `retries` | `1` | Rewriter 失败重试次数（0–3；Router 失败不重试，直接降级） |
| `cache` | `true` | 页面内存提示词缓存（最多 300 条） |
| 规则 `fixedPositive` | `''` | 固定正面前置，拼在 Rewriter 主提示词之前；留空不加 |
| 规则 `fixedPositiveEnd` | `''` | 固定正面后置，拼在主提示词之后；可放 AQT 等质量标签；留空不加 |
| 规则 `fixedNegative` | `''` | 该规则专属固定负面；留空则不加 |
| 规则 `useHostNegative` | `false` | 为 `true` 时在固定负面之前叠加宿主当前预设负面与 `UCP_comfyui`；默认不继承 |
| 规则 `outputLanguage` | `auto` | 输出语言策略：`auto` 不校验；`zh` 要求中文为主、拒绝英文为主的结果；`en` 要求英文为主、拒绝 CJK 结果（可配合 `allowOriginalText`） |
| 规则 `allowOriginalText` | `false` | 仅 `en` 有效：允许画面原文/海报文字保留 CJK，但整段仍须以拉丁字母为主；防止整段中文成品借豁免通过 |
| `unmatched` / `defaultRuleId` | 旧字段别名 | 仅为兼容旧调用保留；运行时读取/同步 `fallbackRuleId`，界面只编辑 `fallbackRuleId` |

## 目录结构

```text
st-image-router/
├── manifest.json             # SillyTavern 扩展清单（仓库根目录必需）
├── index.js                  # 入口：安装 fetch 拦截器、启动引擎与 UI
├── adapter.js                # 纯逻辑：规则匹配、imgthink 解析、占位符编号/替换、输出清洗
├── router.js                 # 纯逻辑：v3 三阶段路由、条件求值、Router 输出校验/降级
├── engine.js                 # 运行时：统一路由入口、Router/改写 LLM、决策、手动重画、按钮与面板
├── interceptor.js            # AbortController 来源探针 + fetch 改写 + 路由登记
├── workflow.js               # ComfyUI 目标档案模板解析、渲染、模型解析
├── ui.js / style.css         # 「imgthink 适配」设置页（路由、基底、结构化条件、测试器）
├── patch-chatu8-host.mjs     # 可选的 st-chatu8 参数记录修正补丁
├── package.json              # 无依赖；仅脚本与测试入口
├── examples/
│   ├── rules.example.json    # 三条示例链接规则（档案名需按本机修改）
│   └── imgthink-prompt-module.txt
├── docs/routing-pipeline-v3-plan.md  # v3 方案与实施结果
├── tests/                    # Node 内置测试框架单测（98 项）
├── CHANGELOG.md
├── LICENSE
└── .github/workflows/tests.yml
```

## 测试

```bash
node --test tests/adapter.test.mjs tests/router.test.mjs tests/engine-routing.test.mjs tests/ui-render.test.mjs tests/interceptor-adapter.test.mjs tests/workflow.test.mjs tests/host-patch.test.mjs
```

或：

```bash
npm test
```

当前 115 项测试覆盖：旧 51 项回归（规则集迁移/选择、占位符、拦截器、工作流模板、宿主补丁等）+ 全字段解析（含旧配置的斜杠/括号/长字段名）、结构化条件与无效正则诊断、v2→v3 迁移、规则集新字段导入导出、三阶段优先级、LLM 白名单校验与故障降级、全流程 LLM 一步模式的 JSON/规则 id/提示词格式校验与降级/缓存、规则级固定正负面组合/标签去重/宿主负面 opt-in、默认规则固定提示词一次性迁移、输出语言策略（旧配置一次性推断迁移、`zh`/`en`/`auto` 对称校验、海报原文例外、缓存命中重校验、缓存键与全流程 LLM 缓存失效、同规则旧英文提示词不再复用）、宿主补丁 V3 参数面板修正与 V1/V2 迁移、决策持久化/过期、角色会话绑定（真实 `writeExtensionField` 桩）、真实引擎自动流程（含 swipe 同步/竞态取消）与手动指定规则单块重画、外部 AbortSignal 取消、设置页渲染/四种模式卡片/宿主开关/字段处理器持久化、复制规则深拷贝与唯一命名、分页与折叠状态记忆、`autoGenerate=false` 仅改写不点击且保留手动路由、点击守卫一次性放行已准备路由、开关持久化与宿主自动开关联动、`showDecisionPanel` 归一化/开关持久化/关闭时移除决策面板、路由 DOM 变更过滤器（忽略自身界面/图片预览、响应新消息与图片按钮）、API Key 不泄露。

## 已知限制

- 只处理带 `<imgthink>` + 占位符的生图块；旧的 `image###提示词###` 直出图不会自动路由。
- 不自动展开 `${...}$` 角色/服装槽位；请让主预设直接写出完整外貌与服装描述。
- 提示词缓存为页面内存，刷新后清空；缓存键包含规则 `promptRule`、`outputLanguage`、`allowOriginalText`，修改规则后不会命中旧缓存；即使命中也会先按当前规则重新校验，不通过会删缓存并重写。
- v3 在至少有一条可用规则时不会漏单：LLM 失败或规则未命中会按 `fallbackRuleId` → 第一条可用规则（`fallback.lastResort`）兜底；显式兜底忽略 `enabled`。只有完全没有任何可用规则时才禁用该块并明确报错。旧的 `unmatched: "skip"` 不再直接阻止 last-resort。
- 阶段 2 基底直通只省掉 Router LLM，不省掉 Rewriter；提示词已存在且通过目标规则校验、或命中 Rewriter 缓存时才会跳过改写。
- Router 是独立的一次 LLM 调用，需要可用的 profile；若 Router 失败会降级规则/兜底并记录错误码，不会中断出图，也不会污染 `promptRule`。
- 单图手动切模会强制调用 Rewriter 生成目标规则格式的提示词，不能复用旧规则的提示词。
- 固定提示词在点击生图、拦截器渲染目标工作流时拼接；修改规则中的固定正负面后，需要对图片重新路由/重画才会更新已保存的提示词，不会自动重写历史消息。固定正负面不参与 Router 选模，也不影响 Rewriter 主提示词缓存键。
- 默认不继承宿主 `yushe[yusheid_comfyui]` 的固定正面或 `UCP_comfyui`；需要时请在规则里填写，或勾选 `useHostNegative`（只叠加负面）。宿主全局正面预设 `AQT_comfyui` 不会自动加到规则固定正面里。
- 默认三条规则（`sir-rule-qwen-nl` / `sir-rule-realistic-krea2` / `sir-rule-anime-anima`）在新版首次加载配置时会一次性迁移固定提示词默认值（`fixedPromptDefaultsVersion: 1`），界面初始化时自动保存；之后在 UI 里清空这些字段不会再次自动补回。若旧标签页仍用旧内存覆盖 `settings.json`，刷新到新页面后会自动重新迁移并保存。
- 输出语言字段 `outputLanguage` / `allowOriginalText` 在旧配置升级（`ruleLanguagePolicyVersion: 1`）或导入旧规则集时按 `promptRule` 的正向输出指令一次性推断补齐；无法判断的规则归 `auto`（不限制），之后始终以显式字段为准。运行时规则命中只读 `<imgthink>` 字段，语言校验只读规则的显式策略，不再扫描 `promptRule` 关键词。
- `llm_full` 全流程模式只对动态分发生效：阶段 1 硬覆盖命中时仍直接锁规则并用普通 Rewriter；该模式会把所有候选的能力卡和各组 `promptRule` 一起发给 Rewriter 模型，因此输出提示词容量、耗时与费用都高于独立 Router（后者仅 96 tokens）；任一步校验失败都会回退到规则引擎 + 普通 Rewriter。
- 多图时需等待同一消息所有块的 LLM 改写完成才开始点击生图。
- 宿主补丁依赖 st-chatu8 内部函数结构，st-chatu8 大版本更新后请先运行 `--status` / `--apply` 检查。

## 许可

MIT，见 [LICENSE](LICENSE)。
