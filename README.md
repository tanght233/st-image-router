# st-image-router（智绘姬 imgthink 提示词适配器）

SillyTavern 第三方扩展：读取主聊天预设输出的 `<imgthink>` 画面规划，按人类可编辑的关键词 / 正则链接规则选择目标 ComfyUI 工作流档案，调用 LLM 把规划改写成目标模型提示词，再交给 **st-chatu8（智绘姬）** 本体生图并插图。

- 不修改 st-chatu8 本体文件即可运行（`patch-chatu8-host.mjs` 是可选补丁，仅修正参数面板的模型名显示）。
- 样式使用 st-chatu8 的主题变量，随智绘姬主题切换；支持手机宽度。

## 功能

- **规则集与链接规则**：可保存多组可选规则集（下拉切换、新建、重命名、删除、JSON 导入 / 导出）；每个规则集内是一组链接规则：只从 `画风判断` / `画风锁`（可配置匹配字段）提取文本，按优先级匹配关键词或正则，选中「目标 ComfyUI 档案 + 生图提示词规则」。旧版扁平规则自动迁移为「默认规则集」。
- **LLM 改写**：复用 st-chatu8 的 LLM API 配置（默认名为 `默认`），非流式 chat completions；支持并发、缓存、重试与超时配置。
- **多图支持**：一条回复多个 `<imgthink>` 块时逐块改写；同消息重复占位符会自动编号为 `__SIR_IMGTHINK_PENDING_1__ … _N__`，避免 st-chatu8 按 `data-link` 去重后只创建一个按钮；思维链中引用的占位符字样不会被误替换。
- **原生生图**：更新 st-chatu8 原生图片按钮的 `dataset.link` 后点击它；fetch 拦截器按目标档案渲染工作流；最终仍由 st-chatu8 本体接收 ComfyUI 响应、插图并缓存。
- **设置界面**：智绘姬设置 →「imgthink 适配」：全局设置、可折叠的链接规则、规则测试器（只调 LLM，不生图）、最近处理日志。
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

1. 在 **智绘姬设置 → LLM** 中确认至少有一个可用 LLM API 配置（插件默认使用名为 `默认` 的配置，可在适配器页切换）。
2. 打开 **智绘姬设置 →「imgthink 适配」**：
   - 确认「启用适配器」已开启；
   - 全局设置中确认匹配字段（默认 `画风判断`、`画风锁`）、LLM 配置、并发/重试/超时/缓存；
   - 在「链接规则」的规则集工具栏中切换/新建/重命名/删除规则集，或「导入」JSON 规则集、「导出」当前规则集；旧版扁平规则会自动迁移为「默认规则集」；
   - 在当前规则集中新增或编辑规则：
     - 关键词 / 正则：只匹配上方匹配字段提取出的文本；
     - 目标 ComfyUI 档案：必须是本机 st-chatu8 中实际存在的档案名；
     - 生图提示词规则：作为 LLM 的 system prompt，按目标模型的提示词格式编辑；
   - 点击「关闭宿主自动 LLM 生图与自动点击」（适配器需要自己控制改写与点击顺序）；
   - 可用「规则测试器」粘贴一段 imgthink，先看规则命中与 LLM 改写结果（不会生图）。
3. 参考规则集：[`examples/rules.example.json`](examples/rules.example.json)，可在界面「导入」直接导入。其中 `targetProfile` 名称只是示例，导入后需改成你自己的档案名。
4. 在主聊天预设里加入/启用输出 imgthink + 占位符的模块（参考 [`examples/imgthink-prompt-module.txt`](examples/imgthink-prompt-module.txt)），不要启用旧版直接输出生图提示词的模块。
5. 正常聊天发送消息，插件会自动完成：匹配规则 → LLM 改写 → 写回消息并保存 → 点击原生按钮 → 按目标档案生图并插图。

## 宿主参数面板补丁（可选）

st-chatu8 在调用 `replacepro()` **之前**就用顶层 `MODEL_NAME` 构造了 `genParams.model`，所以当 fetch 拦截器把工作流改写到 Anima / Qwen 等目标档案后，「查看生成参数」里的 `模型` 字段可能仍显示成顶层模型名（实际请求和出图不受影响，可看 ComfyUI 历史确认）。

`patch-chatu8-host.mjs` 在 st-chatu8 的 `buildGenParams()` 返回前加一段查表代码：根据最终提示词读取适配器登记的 `globalThis.__SIR_MODEL_BY_PROMPT__`（由 `resolveTargetModel` 计算的目标档案实际模型），覆盖 ComfyUI 记录的 `result.model`。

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
- 该补丁依赖 st-chatu8 的 `buildGenParams` 结构，若宿主结构变化锚点找不到，脚本会报错退出而不改动文件。

## 配置项默认值

| 设置 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false`（通过界面开启后为 `true`） | 适配器总开关 |
| `matchFields` | `['画风判断', '画风锁']` | 只匹配这些字段；留空匹配整段 imgthink |
| `llm.profile` | `默认` | 复用 st-chatu8 的 LLM 配置名 |
| `llm.maxTokens` | `4096` | LLM 最大输出 tokens |
| `llm.timeoutMs` | `120000` | 单次 LLM 超时（ms） |
| `llm.temperature` | `0.4` | 采样温度 |
| `concurrency` | `2` | 每条消息 LLM 并发数（1–5） |
| `retries` | `1` | LLM 失败重试次数（0–3） |
| `cache` | `true` | 页面内存提示词缓存（最多 300 条） |
| `unmatched` | `skip` | 未命中规则时跳过并禁用该块按钮 |

## 目录结构

```text
st-image-router/
├── manifest.json             # SillyTavern 扩展清单（仓库根目录必需）
├── index.js                  # 入口：安装 fetch 拦截器、启动引擎与 UI
├── adapter.js                # 纯逻辑：规则匹配、imgthink 解析、占位符编号/替换、输出清洗
├── engine.js                 # 运行时：消息事件处理、LLM 调用、按钮更新与点击
├── interceptor.js            # AbortController 来源探针 + fetch 改写 + 路由登记
├── workflow.js               # ComfyUI 目标档案模板解析、渲染、模型解析
├── ui.js / style.css         # 「imgthink 适配」设置页（主题同步、规则折叠）
├── patch-chatu8-host.mjs     # 可选的 st-chatu8 参数记录修正补丁
├── package.json              # 无依赖；仅脚本与测试入口
├── examples/
│   ├── rules.example.json    # 三条示例链接规则（档案名需按本机修改）
│   └── imgthink-prompt-module.txt
├── tests/                    # Node 内置测试框架单测（44 项）
├── CHANGELOG.md
├── LICENSE
└── .github/workflows/tests.yml
```

## 测试

```bash
node --test tests/adapter.test.mjs tests/interceptor-adapter.test.mjs tests/workflow.test.mjs tests/host-patch.test.mjs
```

或：

```bash
npm test
```

当前 44 项测试覆盖：规则集迁移/选择、规则集序列化与导入导出校验、规则/字段匹配、占位符编号幂等与思维链排除、带编号占位符解析与替换、拦截器改写与占位符阻断、工作流模板渲染、宿主补丁的幂等/备份/还原/锚点异常检测、`resolveTargetModel` 与实际渲染模型一致性。

## 已知限制

- 只处理带 `<imgthink>` + 占位符的生图块；旧的 `image###提示词###` 直出图不会自动路由。
- 不自动展开 `${...}$` 角色/服装槽位；请让主预设直接写出完整外貌与服装描述。
- 提示词缓存为页面内存，刷新后清空；缓存键包含规则 `promptRule`，修改规则后不会命中旧缓存。
- 未命中规则或 LLM 失败时跳过该块（不会偷偷回退到其它模型或默认提示词）。
- 多图时需等待同一消息所有块的 LLM 改写完成才开始点击生图。
- 宿主补丁依赖 st-chatu8 内部函数结构，st-chatu8 大版本更新后请先运行 `--status` / `--apply` 检查。

## 许可

MIT，见 [LICENSE](LICENSE)。
