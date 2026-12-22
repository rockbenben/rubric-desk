# DecisionDesk — AI 工作判断助手

DecisionDesk（`decision-desk`）用 Gemini Decision 2 辅助日常筛选、分类、评分和复核。可以随手判断一条消息，也可以用相同的模板处理整批材料。

## 日常使用

- **快速判断**。粘贴文字或一张截图，输入是非问题或选择模板，按 Ctrl + Enter 开始。支持 PNG、JPEG、WebP（最大 5 MB）和 TXT、Markdown、CSV、JSON 文本文件（最大 100 KB）。文本文件作为一条材料处理，逐行拆分请用批量处理。
- **模板库**。从消息回复、任务优先级、信息筛选、风险识别、工单分诊、翻译质检中选择，或新建包含是非、分类和评分问题的组合。内置模板可复制编辑。收藏保存在当前浏览器，个人模板与批量方案共用本地数据库。
- **判断历史**。逐项确认或纠正结论，可重新查看原文、图片和当时使用的模板，或删除记录。纠正只影响该次记录。
- **批量处理**。保留导入、规则、试运行、批量执行和复核导出五步流程。升级后沿用 `data/materialdesk.sqlite` 和桌面应用标识。旧结果缺少输入签名，首次增量执行会重新评估，使用云端时请留意用量。重评后需重新复核。

默认本地模拟仅供体验，不会理解截图内容。快速判断原文与图片保存在本机 SQLite。云端模式需确认后发送，正文、问题和示例中的手机号、邮箱和身份证号会在发送副本中脱敏。图片和分类、评分标准按原样发送，发送前请自行检查。

## Windows 全局快捷键

在 64 位 Windows 10/11 上用 `npm run dev` 或构建后的 `npm start` 启动，在本机浏览器通过 `localhost` 或 `127.0.0.1` 打开。建议单独打开一个窗口并保持 DecisionDesk 标签页处于选中状态。在「快速判断」里点「开启本次会话」，看到「已启用」后即可切到其他应用。

| 操作 | 作用 |
| --- | --- |
| Ctrl + Alt + J | 通过 Windows 辅助功能接口读取当前选中的文字，最多 10 万个 UTF-16 代码单元。密码框和不提供选区的应用请改用手动粘贴。 |
| Ctrl + Alt + K | 拖动框选屏幕区域。Esc 或右键取消。截图最大 2400 万像素，PNG 文件不超过 5 MB。 |
| Ctrl + Enter | 在快速判断输入区提交草稿。云端模式会再次请求确认。 |

快捷键仅填入材料，保留当前问题或模板。已有未提交材料时，可选择替换或忽略。不会读取剪贴板，也不会自动发送给模型。Windows 有时会限制窗口置前，遇到这种情况请切回原窗口。点击「关闭快捷键」、刷新或关闭页面会结束会话，不会配置开机启动。

每次开启时，服务端使用本机 .NET Framework 的 C# 编译器在临时目录构建并启动助手。仅一个窗口能同时占用这组快捷键。若系统限制运行或提示冲突，可以继续用 Ctrl + V 直接粘贴。

## 核心特性

1. **兼容不标准材料、字幕双语对照、Office/PDF 与本地目录直读**：支持直接拖入文件、整个文件夹、粘贴任意文本，或直接输入/选择本机目录路径进行**只读扫描**（支持字幕、DOCX、XLSX/XLS/ODS、PDF、TXT、Markdown、CSV/TSV、JSON/JSONL、聊天记录、图片与多文件混合目录），不绑定固定表格结构。
   - `.srt` / `.vtt` / `.ass` / `.ssa`：提取时间轴与字幕文本。单文件可识别分行的中英双语字幕。两份字幕同时导入时优先按起始时间配对，时间段重叠时可按相同序号匹配。识别出原文和译文后，系统会推荐翻译质量评分（0–3 分）、返工判定与问题归类。
   - `.docx`：纯 JS 提取正文段落文本（`mammoth`）。
   - `.xlsx` / `.xls` / `.ods`：提取所有工作表行数据为结构化 JSON 记录（保留工作表名与列名），支持按行拆分与字段勾选。
   - `.pdf`：提取可检索文本（`pdf-parse`），同时保留原始 PDF 附件数据，勾选多模态附件后可直接交由 Gemini Decision 2 原生理解版面与扫描内容。
2. **自动识别与可调整预览**：自动检测输入结构并推荐拆分方式（按段落、标题、聊天发言、表格行、JSON 记录、逐行或整篇），确认前可随时调整预览。
3. **原始数据只读留存与核验**：所有导入的原始文件/粘贴内容均以只读快照（含 SHA-256 校验值）写入本地 SQLite `raw_sources` 表，支持在导入页随时查看只读原文，绝不破坏或覆写原始材料；支持工作区新建、重命名与安全清理。
4. **主动推荐操作 + 一句话生成与细化规则**：
   - 默认支持**纯 Gemini Decision 2 元意图路由**（无需额外模型授权），自动识别题型与业务场景，并在分类缺省时提供一键自定义标签引导；
   - 可选接入 **`web-tools-by-ai` 兼容的多厂商 OpenAI 接口**（DeepSeek / OpenAI / OpenRouter / 硅基流动 / 阿里云百炼 / 本地 Ollama / LM Studio 等）或 **Gemini 生成模型**，结合本地脱敏样本自动生成更精准的规则 JSON；
   - 支持一键导入 `web-tools-by-ai` 导出的 `translate-settings.json`；Provider 目录文件 `shared/providerCatalog.generated.ts` 由上游 `web-tools-by-ai` 运行 `yarn sync:providers --consumer=material-desk` 自动同步下发，无需手动维护。
5. **自然语言 + 正反例闭环**：支持在线编辑规则与正反例示范；在试运行和人工复核结果中均可一键「+正例 / +反例」教给模型，系统自动递增规则版本并触发精准增量重评。
6. **云端发送字段透明确认 + 本地隐私脱敏**：运行前逐项勾选将发送到云端的字段与图片/PDF 附件，支持发送前本地脱敏（手机号、邮箱、身份证号），脱敏仅作用于云端副本，本机原始快照保持完整。
7. **先试运行，再批量执行**：先跑样本检查概率与置信度，满意后启动批量执行；支持暂停、恢复、停止、失败重试、按规则版本精准增量跳过，以及 RPM/TPM/RPD 滑动窗口限流。
8. **结论分布总览、精准检索复核、多格式与 Excel 双表导出**：顶部汇总每条规则的结论分布与平均分（点击结论条即可筛选），支持关键词搜索、按规则结论筛选、「一键批量确认高置信度结果」、原生 **Excel (`.xlsx`) 双工作表**（`处理结果明细` + `规则结论统计`）/ CSV / JSON / Markdown 导出（可选仅导出当前筛选子集），以及方案库保存与 JSON 导入/导出。

## 技术架构与可扩展性

- **前端 & 桌面端**：React + TypeScript + Vite + **Tauri 2 桌面端外壳**（`src-tauri/`），支持原生系统目录选择器（`pick_local_folder`）并在桌面端发布版中自动拉起本地后台服务。
- **本地后端与存储**：Node.js + Express + SQLite（基于 `sql.js` 落盘至 `data/materialdesk.sqlite`，Windows 零原生 C++ 编译依赖）。
- **可扩展模块**：
  - `server/parsers/documentExtractor.ts` & `server/parsers/localScanner.ts`：纯 JS 富文档文本提取器与本地路径只读扫描器。
  - `server/parsers/index.ts`：通过 `registerParser()` 扩展更多文档、媒体或聊天导出格式。
  - `server/adapters/base.ts`：通过实现 `DecisionModelAdapter` 扩展更多模型后端；内置 `GeminiDecisionAdapter`（官方 `v1beta/decisions` REST 接口，支持多模态 `ContentBlock[]`）与 `LocalMockDecisionAdapter`（零 API Key 体验与自动化验收）。

## 快速启动（Web / 本地开发）

请使用 Node.js 22.12 或更高版本。CI 使用 Node.js 24。

```bash
npm ci
npm run dev
```

启动后在浏览器访问 `localhost:5173`。默认内置本地模拟模式，可直接体验完整流程；在右上角「设置」中填写 Google AI Studio API Key 并切换为「真实云端引擎」即可调用 `gemini-decision-2`。

## 试用合成样例

在「批量处理」的「导入与整理」页面点击示例按钮即可预览。也可以从 `samples/` 中按下表逐组拖入文件。确认导入后，项目才会保存到当前工作区。

| 文件 | 自动识别结果 |
| --- | --- |
| `bilingual-subtitle-qa.srt` | 8 条中英双语字幕 |
| `paired-ep01.en.srt` 和 `paired-ep01.zh.srt` 一起拖入 | 3 对原文与译文 |
| `candidate-screening.jsonl` | 5 条虚构简历记录 |
| `product-tickets.csv` | 6 条产品工单 |

字幕样例故意保留了否定词丢失、单位错误和习语直译等问题，供翻译质检练习使用。请勿将译文作为操作指引。

## Tauri 2 桌面端打包与运行

需本机已安装 Rust 工具链与 Windows WebView2：

```bash
npm run build
npm run tauri:build
```

如需在桌面端开发模式下热重载，可在 `src-tauri/tauri.conf.json` 的 `build` 节点补充 `"devUrl"` 指向 Vite 开发端口后运行 `npm run tauri:dev`。

## 构建与合成数据验收

```bash
npm run typecheck
npm run build
npm run verify:synthetic
```
