# Examples

- `rules.example.json`：可直接在「imgthink 适配 → 链接规则 → 导入」导入的示例规则集（包含写实 → Krea2、动漫/日系 → Anima、千问/海报 → Qwen 三条链接规则）。  
  **注意**：`targetProfile` 中的 `krea2`、`20_Anima_基础_turbo8步`、`qwen` 是本机示例档案名，导入或照抄前请改成你自己 st-chatu8 中实际存在的 ComfyUI 档案名；关键词、优先级、提示词规则也可按需修改。
- `imgthink-prompt-module.txt`：可放进主聊天预设的「imgthink 画面规划」提示词模块（输出 `<imgthink>` 字段 + 占位符 `image###__SIR_IMGTHINK_PENDING__###`）。把对应模块加入并启用你的聊天补全预设；同时停用旧的直接输出 `image###提示词###` 的模块。占位符不需要手写序号，插件会在收到消息时自动为同一条消息内的多个块分配唯一编号。

设置位置：智绘姬设置 →「imgthink 适配」。规则字段可手动在界面填写，也可以用其中的关键词/正则与提示词规则作为模板。
