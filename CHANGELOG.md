# Changelog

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
