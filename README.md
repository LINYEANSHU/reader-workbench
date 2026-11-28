# Reader Workbench · 阅读工作台

**简体中文** · [English](README.en.md)　 |　 [下载 v0.5.2](https://github.com/LINYEANSHU/reader-workbench/releases/download/v0.5.2/reader-workbench-0.5.2.tgz) · [Windows 安装](#在-windows-上运行) · [Windows CI](https://github.com/LINYEANSHU/reader-workbench/actions/workflows/ci.yml?query=branch%3Amain)

一个在 Windows 浏览器里并排读原文、问 AI、核对出处的工作台。读论文时，可以在主对话里梳理整节，再选中一个公式或截下一张图单独追问。点回答里的来源，就能回到对应的页、段落或图片区域。

<picture>
  <source media="(max-width: 600px)" srcset="assets/readme/source-detail.zh-CN.png">
  <img src="assets/readme/reading-panes.zh-CN.png" width="100%" alt="原文、主对话与独立追问并排。追问“证据与推断有什么区别？”的回答下方有返回第 1 页的来源按钮。">
</picture>

*v0.5.1 实机截图，自编示例文档和固定演示回答。* [查看完整工作台](assets/readme/workbench.zh-CN.png)

## v0.5.2 更新

| 阅读时 | 现在的表现 |
| --- | --- |
| 翻译技术笔记 | Markdown 译文保留代码块的换行、列表标记和裸链接。纯文本原稿另存为 `.txt`。 |
| 翻译含扫描页的 PDF 或课件 | 遇到纯图页会保留原页并提示，其余页面继续翻译。有文字层的 PDF 会先把零散文字拼回行和段落。 |
| 回查公式、代码或插图 | 跨空行的代码块和独立公式保留原文位置。跳转到带区域坐标的图片引用时，会高亮对应位置。 |
| 截图或连续提问 | 支持在 5K 或双 4K 画面上取景后裁剪。上一条请求自动重放时，新输入的草稿和附件会保留。 |

文档预读也会按模型实际可接收的输入量拆分批次。工作区扫描遵守 `.readerignore`，并排除凭据类文件与生成目录。[v0.5.2 发行说明](https://github.com/LINYEANSHU/reader-workbench/releases/tag/v0.5.2) · [完整更新记录](CHANGELOG.md)

## 在 Windows 上运行

在 **Windows x64** 上安装 **Node.js 24+**，将 [v0.5.2 安装包](https://github.com/LINYEANSHU/reader-workbench/releases/download/v0.5.2/reader-workbench-0.5.2.tgz) 和 [SHA-256 校验文件](https://github.com/LINYEANSHU/reader-workbench/releases/download/v0.5.2/SHA256SUMS.txt) 下载到同一目录。在该目录打开 PowerShell，校验通过后安装并启动。

```powershell
$hash = (Get-FileHash .\reader-workbench-0.5.2.tgz -Algorithm SHA256).Hash
if ($hash -ne ((Get-Content .\SHA256SUMS.txt -Raw).Trim() -split '\s+')[0]) { throw 'SHA-256 mismatch' }
npm install --global .\reader-workbench-0.5.2.tgz
reader-workbench web
```

浏览器会打开本地工作台，默认地址为 `http://127.0.0.1:4317`。Office 原版页面预览需要另装 LibreOffice。[安装与依赖检查](docs/installation.md)

<details>
<summary>从源码运行</summary>

安装 Git 后，在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/LINYEANSHU/reader-workbench.git
cd reader-workbench
npm ci
npm run build
npm start
```

完成首次构建后，可双击 `Start-Reader.cmd` 启动。

</details>

## 读第一份文档

1. **选定阅读范围。** 打开自己的资料目录，选择 PDF、Word、PowerPoint、Markdown、纯文本或图片。读长篇课件时，可以先读 `2-3,10-15` 页，之后再补读。
2. **连接模型。** 在「设置 → 模型连接」填入兼容 OpenAI Chat Completions 的服务地址、模型名和 API Key。需要看图时选支持视觉的模型。
3. **问一个能回到原文的问题。** 试试「作者用哪组实验支持这个结论？请标出页码。」在主对话中打开来源。选中文字点「询问 AI」，或按 `Ctrl+Shift+X` 框选图表，就能在独立追问中继续，主对话保留原来的阅读线索。

### 译文与阅读笔记

「一键翻译」支持预览后另存。Markdown 保留代码和公式，Word 全文导出可编辑 DOCX，PDF 和 PowerPoint 将原页与译文伴读页配对。纯图页不自动 OCR。可选择已配置的 AI 模型，也可单独安装本地中英离线翻译引擎。[翻译安装与用法](docs/installation.md#本地中英翻译)

需要跨文件寻找出处时，可启用试验性的**工作区记忆**，为普通提问检索同一资料目录里的相关原文。选区追问只使用获准的局部来源。独立追问默认只读，需要写笔记时可勾选「本次允许生成文件」，结果默认存入 `outputs/<session>/`。[配置工作区记忆](docs/workspace-memory.md)

### 数据与权限

原文留在原目录。聊天和页记忆存放在工作区的 `.reader-workbench/`，模型连接和密钥保存在本机用户配置目录。**使用远程模型时，回答所需的文字、记忆和页面图像会发送给所选服务。** 界面支持简体中文和 English，切换语言会保留草稿。目录插件和外部 MCP 的执行权限由本机授权。[插件与权限](docs/plugins.md)

## Agent 如何工作

本地 Web 服务按会话排队，把获准阅读的原文、已完成的对话和页记忆交给模型。工具请求先检查权限，完整回答成功后才写入当前会话。独立追问可引用已完成的主对话，也有自己的历史。

<details>
<summary>展开架构图、一次提问的流程与源码入口</summary>

![从阅读界面和本地 API 到 Agent、受控工具和工作区存储](assets/readme/agent-architecture.zh-CN.svg)

![从请求排队、准备阅读范围，到模型调用工具并提交回答](assets/readme/agent-workflow.zh-CN.svg)

[会话排队](packages/core/src/runs/service.ts) · [上下文构建](packages/core/src/sessions/context.ts) · [模型与工具循环](packages/core/src/runs/tool-loop.ts) · [权限校验](packages/core/src/tools/executor.ts)

</details>

[HTTP API](docs/api.md) · [MCP 服务](docs/mcp.md) · [Windows 验证说明](docs/verification.md) · [Apache-2.0 许可证](LICENSE) · [第三方组件与模型条款](docs/THIRD_PARTY.md)
