# Changelog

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
