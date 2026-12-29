# RubricDesk · AI 批量评估与复核

> 自定义判断模板，批量评估工单和字幕，人工复核后导出 Excel。

[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE) [![365 开源计划 #052](https://img.shields.io/badge/365%20%E5%BC%80%E6%BA%90%E8%AE%A1%E5%88%92-%23052-1f6feb)](https://github.com/rockbenben/365opensource)

[快速开始](#快速开始) · [试用双语字幕](#批量检查双语字幕) · [使用指南](docs/guide.md)

原始材料和记录保存在本机。Windows x64 桌面安装包从 [GitHub Releases](https://github.com/rockbenben/rubric-desk/releases) 获取；若暂无正式版，也可安装 Node.js 22.12+ 从源码运行本机 Web 工作台。无需 API Key 即可体验关键词模拟，需要真实 AI 评估时再配置模型。

![RubricDesk 工单分诊结果，显示是否升级、问题类型和紧急程度，每项均可确认或纠正](docs/images/ticket-review.png)

## 快速开始

安装 Node.js 22.12 或更高版本，在含有 `package.json` 的项目目录中依次运行以下命令。项目 CI 使用 Node.js 26。

```bash
npm ci
npm run dev
```

1. 打开 [本机工作台](http://localhost:5173/)。在「快速判断」中粘贴示例工单：客户反馈付款成功后仍显示待支付，刷新后订单消失，请今天下班前确认能否恢复订单并回复客户。
2. 在下拉菜单选择「工单分诊」，点击「开始判断」或在输入框中按 `Ctrl + Enter`。
3. 查看「是否升级」「问题类型」和「紧急程度」。例如，模拟结果把问题归为「其他」，你可以点「纠正」改选分类，之后在「判断历史」中查看。

本地模拟只匹配关键词，无法读图或核对译文语义。截图中的置信度仅供体验复核流程。

## 批量检查双语字幕

打开「批量处理」→「导入与整理」，点击「示例：双语字幕质检 (SRT)」。预览会显示 **8 条材料**，可以对照时间轴、原文和译文。点击「确认导入这 8 条材料」后，材料才会保存到当前工作区。

确认后会自动进入「目标与规则」，选择翻译质检规则，先试运行几条，检查评分标准是否合适，再批量执行。到「人工复核与导出」筛选需要返工的条目，导出 Excel 即可分别查看「处理结果明细」和「规则结论统计」。

也可以将以下[合成样例](samples/)按组拖入导入区。字幕中刻意保留了否定词丢失、单位错误等问题，供质检练习使用。

| 样例文件 | 预览结果 |
| --- | --- |
| [bilingual-subtitle-qa.srt](samples/bilingual-subtitle-qa.srt) | 8 条双语字幕 |
| [英文字幕](samples/paired-ep01.en.srt)和[中文字幕](samples/paired-ep01.zh.srt)一起拖入 | 3 对原文与译文 |
| [candidate-screening.jsonl](samples/candidate-screening.jsonl) | 5 条虚构简历 |
| [product-tickets.csv](samples/product-tickets.csv) | 6 条产品工单 |

批量处理还支持 PDF、Word、电子表格、聊天记录和图片。可按段落、表格行或整篇拆分，也可以导出 CSV、JSON 和 Markdown。详见[格式、拆分和导出](docs/guide.md#批量处理)。

## 让模板沿用你的判断标准

- **积累示例**。纠正只影响当前记录。选择「加入模板示例」并保存，之后使用该模板时才会带上示例。
- **比较版本**。把一部分已复核材料[留作独立测试集](docs/guide.md#独立测试集)，用相同材料比较新旧模板，查看哪些题改对了、哪些反而出错。
- **决定是否上线**。用[独立验证集](docs/guide.md#独立验证集)检查候选版本。上线后可跟踪人工复核准确率，必要时[回退正式版本](docs/guide.md#回退正式版本)。

## 界面语言

顶部语言选择器支持 18 种界面语言：简体中文、繁體中文、English、日本語、한국어、Español、Português (Brasil)、Français、Deutsch、Italiano、Русский、العربية、हिन्दी、Bahasa Indonesia、ไทย、Türkçe、Tiếng Việt、বাংলা（默认跟随系统），即时切换并记住选择。界面、操作提示、部分已知本地服务错误以及 Excel、CSV、Markdown 导出的报表标题随所选语言变化；JSON 的字段、原始资料、规则、复核答案与历史记录均保持原样。内置模板名称和说明可本地化展示，但规则与示例仍保留原始语言。

## 模型与数据

右上角的设置可切换到「云端判断引擎」并填写 Gemini API Key，或选择「本地判断模型接口」连接兼容 Decisions 协议的自建 HTTP 服务。使用云端模型可能产生费用。

原始材料和判断历史保存在本机，Web 版默认使用 `data/materialdesk.sqlite`。快速判断发送到云端前会请求确认，对正文、问题和示例中的手机号、邮箱和身份证号做脱敏。**图片、分类和评分标准按原样发送**。批量运行前请检查勾选的字段和附件。

## 桌面端与开发

Windows x64 桌面版使用 Tauri 2，下载对应版本的 `-setup.exe` 并核对 `SHA256SUMS`。安装包未签名，系统可能显示安全提醒；已安装的桌面版无需另装 Node.js，更新时先关闭应用并手动安装新版。源码构建需要 Rust、MSVC、WebView2 等依赖。源码预览的 Web 工作台没有桌面全局快捷键。

Windows 桌面端可按 `Ctrl + Alt + J` 读取选中文字，按 `Ctrl + Alt + K` 框选截图。先在「全局快捷键」中点击「开启本次会话」。两种操作都只填入草稿，需要手动提交。

[快捷键与系统要求](docs/guide.md#windows-全局快捷键) · [Tauri 2 桌面端打包](docs/guide.md#tauri-2-桌面端打包与运行) · [构建与合成数据验收](docs/guide.md#构建与合成数据验收)

遇到问题可在 [GitHub Issues](https://github.com/rockbenben/rubric-desk/issues) 反馈，附系统及应用版本、复现步骤和脱敏信息，不要提交原始材料或 API Key。

## 关于 365 开源计划

[365 开源计划](https://github.com/rockbenben/365opensource) 的第 **#052** 个项目——一个人 + AI，一年 300+ 个开源项目。

[提交你的需求 →](https://365.aishort.top/) · [Discord](https://discord.gg/PZTQfJ4GjX) · [Telegram](https://t.me/aishort_top)
