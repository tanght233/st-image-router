# Changelog

## 3.5.0 — 2026-12-27

- **修复中文规则被误当成英文规则、英文成品反而一路放行**：旧 `ruleRequiresEnglishOnly()` 只看 `promptRule.includes('英文')`，中文规则正文里的“严禁英文画风/摄影词”“保留英文名”会触发误判；随后 `validateGeneratedPrompt()` 只用这个错误布尔值单向检查 CJK，导致中文输出被拒、英文输出通过，且提示词缓存命中不再校验、旧提示词复用共用同一错误校验。
- **输出语言改为规则显式字段**：每条规则新增 `outputLanguage`（`auto` / `zh` / `en`，默认 `auto`）与 `allowOriginalText`（仅 `en` 生效，允许海报原文等保留 CJK）；`zh` 要求汉字 ≥ 8 且 ≥ 2×英文词数，`en` 无原文例外时拒收 CJK、有例外时仍要求拉丁字母占主体。运行时不再从 `promptRule` 正文猜语言；规则命中仍只读 `<imgthink>` 字段。
- **一次性迁移与导入导出兼容**：新增 `ruleLanguagePolicyVersion: 1`，旧配置与旧版规则集导入时按正向输出指令推断补齐字段（忽略“严禁/不要”等否定句与“保留英文名/中文名”等命名说明），无法判断归 `auto`；迁移后以显式字段为准，UI 初始化时自动保存。规则集导出/导入新增两个字段。
- **缓存与复用链路全部走新校验**：`makeCacheKey` 与 `buildFullLlmCacheKey` 纳入语言策略；`generatePromptForRule` 缓存命中先按当前规则校验，不通过删除并重写；`checkReusablePrompt` 自动拒绝旧英文成品（在 `zh` 规则下），手动/自动重画会重新调用 Rewriter。
- **设置页**：规则卡片「目标档案与提示词」区新增“输出语言校验”下拉与“允许画面原文/海报文字保留 CJK”勾选；复制规则完整复制两个字段。
- 测试 110 → 115 项：迁移只生效一次、真实中文规则同构文本推断、否定/命名语境、`zh`/`en`/`auto`/海报原文例外、缓存命中重校验、缓存键与全流程 LLM 缓存失效、英文重试反馈、旧英文提示词不复用、UI 渲染与字段持久化、导出导入兼容。

## 3.4.1 — 2026-12-25

- **修复规则启停后下拉仍显示「已停用」**：切换规则的启用/停用、改名、目标档案或提示词文本后，只持久化不重建设置面板，导致「最终兜底规则」「角色卡默认基底」「当前会话基底」下拉与基底状态文本仍保留渲染时的旧文案（如 Anima 已启用，下拉里还标注「（已停用）」）。新增 `refreshRuleDependentUi()` 就地重建这几个下拉的选项与基底状态；规则新增/复制/删除/移动后也同步刷新，不触碰其他输入框的焦点与内容。
- **修复切换到 Anima 后仍复用旧 Qwen 自然语言提示词**：已处理块点「路由生图」复用旧提示词时只做通用文本校验（长度、标签、CJK），英文长句会通过校验并被当成 Anima 的提示词发送。现在复用还要求该块有未过期的决策记录，且记录来自同一规则（`ruleId` 一致）与同一 `promptRule` 文本（决策记录新增 `rulePromptHash`）；切换规则、修改提示词规则，或旧记录缺少指纹时都会重新调用 Rewriter 改写。
- **Anima 旧「混合式」提示词规则一次性迁移**：只针对 `promptRule` 含「Anima Base 的混合式生图提示词转写器」标记的规则，恢复为内置纯标签默认版 `ANIMA_PROMPT_RULE_DEFAULT`（标签型、不要英文长句），并写入一次性标记 `animaTagPromptMigrationVersion: 1`；用户之后再次编辑（包括改回混合式）不会被覆盖。不改启用状态与其他规则字段。
- 测试 106 → 110 项：规则启停就地刷新下拉与基底状态、跨规则不复用旧提示词、同规则同提示词复用、旧记录缺指纹/提示词文本改动强制重写、Anima 混合式提示词一次性迁移与标记后不覆盖。

## 3.4.0 — 2026-12-24

- **修复生图/图片展开收起时的卡顿与整机卡顿风险（后台同步）**：
  - `syncRouteRegenButtons()` 的 `MutationObserver` 之前对聊天区任意 `childList` 变化都安排同步；图片展开/收起、预览浮层、生图进度更新都会触发整轮 `.mes` 扫描、`getComputedStyle()` 取色和伴随按钮重排，形成无效主线程负载。现新增 `mutationsRequireRouteSync()`：只响应新增/移除了 `.mes` 或 `button.image-tag-button` 的变化，忽略适配器自身按钮/决策面板/样式节点以及图片预览浮层。
  - 路由按钮同步从固定 180ms 定时扫描改为防抖 280ms + 优先 `requestIdleCallback`（不支持时回退 `setTimeout`/直接执行），避免在图片解码、缩放动画或 LLM 流式输出时与主线程争抢。
  - `styleCompanionButton()` 之前每轮同步都对每个原生按钮调用 `getComputedStyle()` 并重写全部内联样式（读-写交替触发强制回流）。现在通过 `_sirStyledNative` / `_sirStyleKind` 缓存，仅首次创建或宿主按钮被替换时取色定型；状态标签/标题/dataset 也改为值变化才写入；样式表文本仅在内容变化时更新。浏览器实测连续 20 次同步的 `getComputedStyle` 调用为 0。
- **修复设置页点击控件闪烁与整页重绘（界面更新）**：
  - 移除 `.sir2-tab-panel` 每次重建都会重播的淡入动画。
  - `routingMode` / `fallbackRuleId` / `autoGenerate` / `showDecisionPanel` / 宿主自动开关 / 角色与会话基底改为原地增量更新（更新模式说明、Router 置灰与提示、兜底警告、自动生图状态胶囊、宿主状态条、基底状态文本），不再 `renderPane()` 重建整个设置面板。
  - 规则卡片展开/收起只替换当前 `.sir2-rule`；新增/复制/删除/移动规则只操作 `#sir2-rules` 中的单个或少量卡片并刷新序号与计数；`toggle` 折叠分区、文本输入继续零重绘。复选框在 `input` 持久化后不再被 `change` 重复处理。
  - 重新打开「imgthink 适配」标签时复用已渲染面板，仅在空面板时首次渲染；日志 DOM 仅在「测试与日志」分页激活时刷新；设置弹窗关闭时 UI MutationObserver 不再随聊天流式更新调度 `requestAnimationFrame` 注入检查。
  - ComfyUI 档案下拉的模型标签通过 `profileOptionItems()` 缓存（按档案对象/工作流引用失效），同一轮渲染只解析一次工作流，展开规则或复制单条规则时不再重复解析所有档案。
- 测试由 105 项增至 106 项（新增路由 DOM 变更过滤器测试）；Edge 无头浏览器真实交互/性能断言扩展到 47 项，覆盖「切模式/切开关不重建无关 DOM 节点」「折叠规则只替换自身卡片」「重复同步不再调用 getComputedStyle」。改动仅优化适配器自身的主线程开销，不改变生图/路由/提示词语义。

## 3.3.0 — 2026-12-24

- **新增「决策面板」开关（`showDecisionPanel`，默认 `true`）**：位于设置页右上角，与「启用适配器」「自动生图」并排。开启时保持原有行为，在每张已处理图片下方显示单图决策面板（命中规则 / 阶段 / 原因 / 过期提示、「改用其他规则重画」下拉、「设为角色基底」按钮）；关闭后 `syncRouteRegenButtons()` 立即移除页面中已有的 `.sir-route-panel` 并跳过后续注入。单图决策数据仍写入消息 `extra.stImageRouter`，重新开启后会基于现有数据恢复面板；自动改写、生图路由以及图片旁的路由/重写快捷按钮不受影响。
- **移动端分页条修复**：此前 `@media (max-width:600px)` 把三个分页强制为 `flex: 1 1 100%` 且分页条仍 `position: sticky`，手机上变成三行并悬浮遮住大半内容。现在 ≤820px 时取消吸顶（`position: static`）、分页条保持 `flex-wrap: nowrap` 单行三等分；≤600px 时隐藏分页图标、缩小计数胶囊与内边距。390×844 手机视口实测：`position: static`、分页条总高 44px、1 行、无横向溢出。
- 配置归一化保持向后兼容：旧配置缺少 `showDecisionPanel` 时按 `true` 处理。测试由 103 项增至 105 项，新增决策面板开关默认/持久化、关闭时移除面板的用例；Edge 无头浏览器真实交互验证扩展到 39 项（含面板注入、关闭即时移除、重新开启恢复、快捷按钮保留），并完成手机视口排版测量与截图检查。

## 3.2.0 — 2026-12-24

- **新增「自动生图」开关（`autoGenerate`，默认 `true`）**：设置页右上角与「启用适配器」并排显示；Hero 下方用状态胶囊明确提示「改写后自动生图（发送到 ComfyUI）」或「仅自动改写，不自动发送 ComfyUI」。默认行为与旧版一致（改写完自动点击生图），关闭后仍自动改写并写回消息、保存单图决策与目标路由，但不点击原生按钮、不发送 ComfyUI 请求；手动点击图片按钮才生图，首次点击会由点击守卫一次性放行、直接复用已准备好的目标路由，后续点击恢复走适配器的正常重画流程。
- **宿主自动开关联动**：关闭「自动生图」时同时把宿主的 `autoLLMImageGen` / `zidongdianji` / `zidongdianji2` 置为 `false` 并保存，避免宿主自己的自动 LLM 生图或自动点击绕过适配器开关；宿主状态条与说明文案同步更新。
- **日志与 toast 区分模式**：`processMessage` 摘要新增 `autoGenerate` / `awaitingManual`；关闭自动生图时 LLM 日志显示「准备写入按钮（自动生图已关闭）」，dispatch 日志记录「等待手动点击生图」，toast 提示手动点击图片按钮，不再误报「已交给智绘姬生图」；`__engineTest__` 无变化，测试仍可直接观察 pending route。
- 配置归一化保持向后兼容：旧配置缺少 `autoGenerate` 时按 `true` 处理。测试从 100 项增至 103 项，新增 `autoGenerate=false` 仅改写不点击、点击守卫首次放行/后续重路由、UI 开关持久化与宿主开关联动；另用本机 Edge 无头浏览器完成 29 项真实点击验证。

## 3.1.0 — 2026-12-24

- **复制规则**：每条规则卡片新增「复制」按钮。`duplicateRule()` 通过 JSON 深拷贝 + `normalizeRule()` 归一化完整复制匹配条件、能力卡、硬覆盖、基底短板、目标档案、固定正负面、宿主负面开关与 `promptRule`，生成新的规则 id；名称自动追加「副本 / 副本 2 / 副本 3…」，副本插入原规则正下方并自动展开。原规则内容、最终兜底指向以及角色/会话基底绑定均不变。
- **设置页分页**：原先纵向堆叠的长页面改为「模型与 LLM / 规则 / 测试与日志」三个吸顶分页，默认打开「规则」；切换分页只更新显示状态，不重渲染输入，未保存的编辑不会丢。宿主状态条与「角色 / 会话基底」归入「模型与 LLM」页，规则测试器与处理日志归入「测试与日志」页。
- **规则卡片内折叠**：展开后的规则编辑器拆为「普通匹配条件 / 能力卡片 / 硬覆盖 / 基底短板 / 目标档案与提示词」五个可折叠分区，摘要行显示条件数量、是否已启用、目标档案等状态胶囊；默认只展开普通匹配条件，按「规则 id + 分区」记忆展开状态，并新增「全部收起」按钮。原有字段名、保存逻辑与校验逻辑不变。
- **紧凑与并排布局**：Router LLM 与 Rewriter LLM 两张子卡在宽屏下并排显示，窄屏自动还原单列；压缩 Hero、区块间距与输入框行高；规则头部的「复制」按钮在窄屏自动换行；移动端分页、折叠区网格自动单列；支持 `prefers-reduced-motion` 关闭淡入动画。
- 测试由 98 项增至 100 项：新增复制规则深拷贝/唯一命名/插入位置/绑定不变，以及分页显隐、折叠默认状态与状态记忆、全部收起、复制按钮渲染等断言。另用本机 Edge 无头浏览器对隔离 fixture 做了 24 项真实点击交互验证（复制、分页、键盘切换、折叠事件与重渲染保持）。

## 3.0.1 — 2026-12-24

- 宿主参数面板补丁升级到 V3（`SIR_GENPARAMS_PROMPT_FIX_V3`）：旧 V2 只修正 `genParams.model`，导致“查看生成参数”里的“实际提示词/负面提示词/提示词预设”仍显示宿主拦截前的全局 `anima` 预设拼接结果。V3 通过 `globalThis.__SIR_ROUTE_INFO_BY_PROMPT__`（待路由创建时登记最终正负面、规则名、模型）同时覆盖 `resolvedPrompt`、`negativePrompt`、`yushe`，并移除已不实的 `promptTriggers/promptReplaceId/yusheRandom`；保留旧 `__SIR_MODEL_BY_PROMPT__` 仅模型回退。`--apply` 会自动从 V1/V2 补丁的干净备份迁移到 V3。说明：实际发往 ComfyUI 的提示词在 3.0.0 已正确；此次修正的是“查看生成参数”显示与保存的 genParams。真实环境更新插件后需在服务端运行一次 `node patch-chatu8-host.mjs --apply`，并刷新页面；历史图片的旧参数记录不回溯。

## 3.0.0 — 路由管线 v3（2026-12-24）

- 新增纯逻辑 `router.js` 与三阶段路由：阶段 1 硬覆盖 `override` / 基底短板 `baseReject`；阶段 2 `hybrid` 角色卡/会话基底直通；阶段 3 独立快速 Router LLM 读能力卡做白名单 JSON 选模，失败自动降级增强规则引擎与最终兜底。
- `<imgthink>` 全字段解析；结构化条件支持 `fields / allOf / anyOf / exclude / fieldsNonEmpty`；旧关键词/正则规则加载时等价翻译。
- 配置结构升到 v3：`routingMode / fallbackRuleId / routerLlm / capabilityCard / match / override / baseReject`；v2 的 `unmatched`/`defaultRuleId` 保留为兼容别名。`npm test` 从 51 项增至 96 项。
- 决策持久化：每图记录 `stage / ruleId / matchedBy / reason / evidence / router / 内容哈希 / model` 到 `message.extra.stImageRouter`，按 swipe:block 隔离并在内容改动后标记过期。
- 聊天图片决策面板（位于 `.mes_text` 之外，不污染宿主逻辑文本）：显示规则、阶段、原因与过期状态；支持“改用其他规则重画”（只重写该块、强制 Rewriter、不调用 Router）与“设为角色基底”；抽象重写带 swipe/内容哈希竞态取消。
- 设置页可读性重排：路由模式由长下拉框改为可点选的中文说明卡（「只按规则选模型」/「基底优先，异常再智能选」/「每张图都让 AI 选模型」/「全流程 LLM」），Router 与 Rewriter 拆成两张独立子卡，旧规则默认字段收进「高级」折叠区，并补充基底作用与结果文案。
- 新增第四种模式 `llm_full`「全流程 LLM：一步选模 + 写词」：由 Rewriter 模型一次读取完整画面、能力卡与各候选 `promptRule`，返回 `{ruleId, reason, prompt}`；校验失败/非法输出自动降级规则引擎 + 普通 Rewriter，复用独立结果缓存。四种模式卡片调整为 2×2；`rule`/`llm_full` 下 Router 卡片置灰说明；设置网格标签统一“标题在上、说明在下”并按行高撑满，任意说明换行时输入框仍底部对齐。
- 宿主状态按钮改为可反复切换：宿主自动 LLM 生图 / 自动点击任一开启则点击全部关闭，全部关闭时再点全部开启，按钮文字随状态更新。
- 首次为默认规则集补齐能力卡与保护条件（不改 `promptRule`、正则、启停状态与全局配置）：Qwen 负责文字 override 与硬核 R18 基底短板；Krea2 提升 priority 到 120 并增加硬核写实 override，避免被排在前面的 Qwen 宽正则抢先；Anima 仍停用，仅填能力卡与可在启用后生效的 baseReject。备份见 `backups/st-image-router-tests/rule-defaults-20261223-230035/settings.json`。
- 修复手动/自动重画复用已有图片按钮时，st-chatu8 原生按钮上残留的 `dataset.change`（旧提示词）、`dataset.video`、`dataset.activeMode` 等状态没有清理的问题：宿主优先发送 `change || link`，之前只替换 `dataset.link` 会让实际请求仍带旧提示词，拦截器匹配不到新 pending 路由；表现为选择了 Anima 且模型档案已是 Anima，但实际提示词仍是上一轮 Qwen 的英文长句，日志也缺少 `stage=route ... 已发送至 ComfyUI`。现在点击前统一清空 `change/video/activeMode/videoPrompt*/retouch*`，保留 `dataset.requestId` 以便已有 span 接住新图，并补充手动/自动流程回归断言。
- 每条规则新增固定正负面提示词：`fixedPositive`（正面前置）、`fixedPositiveEnd`（正面后置）、`fixedNegative`（固定负面）与 `useHostNegative`（是否叠加宿主当前负面/UCP）。拦截器按“前置固定 + Rewriter 主提示词 + 后置固定”拼正面，固定负面按本规则渲染；逗号标签大小写不敏感去重；不再默认把宿主全局负面或别的模型固定词套给目标模型。UI / 规则导入导出 / 内置规则及示例均已更新；Anima 规则默认把 `masterpiece, best quality, score_7, safe`、AQT 后置与 `worst quality, … artist name` 负面拆到正确槽位，Qwen/Krea 留空且不继承 Anima 的 UCP。备份见 `backups/st-image-router-tests/rule-fixed-prompts-20261224-004319/settings.json`。
- 增加一次性默认规则迁移（`fixedPromptDefaultsVersion: 1`）：旧配置或旧标签页把三条默认规则的固定字段保存为空/缺失时，新版加载仍会自动补齐 Anima 的固定正负面，并在界面初始化时保存；用户之后主动清空不会被反复回填。
- 修复直接点击原生 st-chatu8 “生成图片”按钮绕过适配器的问题：已处理消息里的原生按钮点击现在被 capture 拦截并调用 `handleRouteRegenClick` 按当前规则重新路由/改写（`llm_full` 会重新一步选模+写词）；适配器自动/手动内部点击通过 `sirInternalClick` 标记放行。之前原生直点没有 pending 路由，宿主会用当前默认档案 + 全局 `yushe.anima` 拼提示词，导致出现“Qwen 模型 + Anima 前缀/标签格式”的错误请求；日志里也没有 `stage=route` 记录。
- 规则测试器展示解析后的全字段、阶段、证据、Router 耗时/失败码与降级结果；全局设置新增路由模式、最终兜底、Router LLM 独立配置及角色/会话基底选择。
- 文档：新增 `docs/routing-pipeline-v3-plan.md`（方案、任务、验收与实施结果）；更新 README 配置说明与默认值。
- 审查补强：自动流程的 swipe/编辑取消与 `swipes[swipe_id]` 同步、决策延后写入；角色基底改用 `ctx.writeExtensionField()` 真持久化；新旧规则字段归并规则、任意字段名解析兼容、无效正则诊断与导入拒绝、Router 去 `reasoning_effort`、缓存键补全。

## 2.1.0 — 2026-12-23

- 链接规则升级为**可选规则集**：一个设置里可保存多组规则集，顶部下拉切换；每个规则集内含原有的一组链接规则（关键词 / 正则 / 目标档案 / 提示词规则）。
- 规则集操作：新建（自动带一条空白规则并展开）、重命名（直接改名称输入框）、删除（至少保留一个规则集）、**导入 JSON**、**导出 JSON**。导入会创建新规则集（不覆盖现有），重名自动加序号；非法 JSON / 结构给出错误提示。
- 旧版扁平 `rules` 自动迁移为「默认规则集」，无需手动调整；引擎在切换规则集后立即使用当前规则集匹配。
- 界面：规则集工具栏样式 + 移动端换行，单测增至 44 项，补充规则集迁移/序列化/导入导出单测。
- 安装说明：实际运行目录建议使用本仓库 `git clone`，这样 SillyTavern「更新扩展」的 git pull 才能直接拉取更新。

## 2.0.5 — 2026-12-23

- 修复「目标 ComfyUI 档案」下拉标签：不再读取 st-chatu8 档案里可能过期/占位的 `MODEL_NAME`，改为从档案 `worker` 工作流 JSON 解析实际主模型（与 `resolveTargetModel` 一致）；过滤「连接后选择」占位文字。
- 现在修改/替换档案工作流后，下拉显示真实模型：如 `qwen — Qwen\qwen_image_2.1_int8_convrot.safetensors`、`20_Anima_基础_turbo8步 — anima-base-v1.0.safetensors`。

## 2.0.4 — 2026-12-23

- 界面美化：样式作用域限定在 `#st-chatu8-tab-image-router`，颜色 / 圆角 / 字体改用 st-chatu8 主题变量，随智绘姬主题自动同步。
- 规则列表默认折叠为摘要行（关键词 / 正则条数 / 目标档案 / 缺失提示），点击展开编辑；新增规则自动展开。
- 标题「链接规则（人类直接编辑）」改为「链接规则」，区块说明缩短。
- 增加 390px 移动端适配与宿主弹窗同构的预览验证。
- 打包整理：GitHub 仓库结构、MIT LICENSE、examples、CHANGELOG、CI 测试工作流；宿主补丁脚本增加 `--optional`。

## 2.0.3

- 修复多图占位符对齐：只处理真实 `<image><imgthink>…</imgthink>image###…###</image>` 块中的占位符，思维链 / `<imgthink>` 体内 / 块外的同名引用不再参与编号或替换。
- 刷新后残留占位符文本会自动触发宿主重扫；旧消息带重复占位符时给出明确提示。
- 新增 `patch-chatu8-host.mjs`：修正 st-chatu8「查看生成参数」中 `genParams.model` 显示顶层模型名的问题（可选，可 `--restore`）。
- 单测扩充到 42 项。

## 2.0.2

- 多图修复：同一消息多个相同的 `image###__SIR_IMGTHINK_PENDING__###` 会自动编号为 `_1__ … _N__`，避免 st-chatu8 按 `data-link` 去重后只生成 1 个按钮。
- 兼容已编号占位符的解析与替换，拦截器对被改写的占位符同样 409 拦截。

## 2.0.0

- 完成 imgthink 提示词适配器最小版本：
  - 主预设只输出 `<imgthink>` 画面规划 + `image###__SIR_IMGTHINK_PENDING__###`；
  - 读取规划、只提取匹配字段、按人类可编辑的关键词 / 正则规则选择目标 ComfyUI 档案与提示词规则；
  - 调用 LLM 改写提示词，替换原始消息占位符并保存；更新按钮 `dataset.link` 并点击；
  - fetch 拦截器按目标档案渲染工作流，由 st-chatu8 本体接收结果、插图并缓存；
  - 设置页、规则测试器与处理日志。
