# Reader Workbench

[简体中文](README.md) · **English**　 |　 [Run the latest source](#run-on-windows) · [Download v0.5.1](https://github.com/LINYEANSHU/reader-workbench/releases/tag/v0.5.1) · [Windows CI](https://github.com/LINYEANSHU/reader-workbench/actions/workflows/ci.yml?query=branch%3Amain)

Read a paper, ask a question and check the source side by side in a browser on Windows. Use the main chat to work through a section, then select an equation or capture a figure for a separate follow-up. A source link takes you back to the page, passage or image region behind the answer.

<a href="assets/readme/workbench.en.png"><picture>
  <source media="(max-width: 600px)" srcset="assets/readme/source-detail.en.png">
  <img src="assets/readme/reading-panes.en.png" width="100%" alt="A paper, its main chat and a separate follow-up. The answer explaining evidence and interpretation links back to page 1.">
</picture></a>

*Captured in v0.5.1 using a sample document and fixed demo responses.* [View the full workbench](assets/readme/workbench.en.png)

## Recent changes

These fixes are on `main`. The downloadable release is **v0.5.1**. Build from source to use the changes below.

| When you… | What changed |
| --- | --- |
| Translate technical notes | Markdown translations keep line breaks in code blocks, list markers and bare URLs. Plain-text files save as `.txt`. |
| Translate a PDF or slide deck with scanned pages | An image-only page is kept with a warning while translation continues. For PDFs with a text layer, fragments are assembled into lines and paragraphs first. |
| Follow a reference | Fenced code with blank lines and display equations keep their source positions. A citation to an image region highlights the referenced area. |
| Capture a figure or start the next question | Crop from a 5K or dual-4K capture. A replayed submission preserves the draft and attachments you entered afterward. |

Pre-reading also splits batches to fit the model's effective input limit. Workspace scans honor `.readerignore` and exclude credential files and output directories. [Fixes in this update](https://github.com/LINYEANSHU/reader-workbench/commit/b5db9add386247d6ab9ed96f34dbfe02e4d44afe) · [Release history](CHANGELOG.md)

## Run on Windows

Install **Node.js 24+** and **Git**, then run the following in PowerShell. Windows x64 is the primary validation platform.

```powershell
git clone https://github.com/LINYEANSHU/reader-workbench.git
cd reader-workbench
npm ci
npm run build
npm start
```

The workbench opens in your browser at `http://127.0.0.1:4317` by default. For later sessions, double-click `Start-Reader.cmd`. Original-page Office previews require a separate LibreOffice installation. [Installation and dependency checks](docs/installation.md)

<details>
<summary>Install the published v0.5.1 package</summary>

Download `reader-workbench-0.5.1.tgz` and `SHA256SUMS.txt` from the [GitHub release](https://github.com/LINYEANSHU/reader-workbench/releases/tag/v0.5.1). In the download folder, compare the hash with the checksum file before installing.

```powershell
Get-FileHash .\reader-workbench-0.5.1.tgz -Algorithm SHA256
npm install --global .\reader-workbench-0.5.1.tgz
reader-workbench web
```

</details>

## Read your first document

1. **Choose what to read.** Open a folder and pick a PDF, Word document, PowerPoint deck, Markdown file, text file or image. For a long deck, start with a range such as `2-3,10-15` and add more pages later.
2. **Connect a model.** In Settings → Model connections, enter an OpenAI Chat Completions-compatible service URL, model name and API key. Choose a vision-capable model for image questions.
3. **Ask something you can check.** Try “Which experiment supports this claim? Include the page number.” Open the source from the main chat. Select text and choose **Ask AI**, or press `Ctrl+Shift+X` to capture a figure and explore it in a separate conversation.

### Translations and reading notes

Use **Translate document** to preview a translation and save a copy. Markdown retains code and equations, Word exports an editable full-document DOCX, and PDFs and slide decks pair source pages with translated pages. Image-only pages are preserved without automatic OCR. Use your configured AI model or install the separate offline Chinese–English translation engine. [Translation setup and usage](docs/installation.md#本地中英翻译)

Experimental **workspace memory** retrieves related passages across files for ordinary questions. Selection questions stay within their authorized source range. Follow-ups are read-only by default. To save notes, enable **Allow file generation for this request**. Output goes to `outputs/<session>/` by default. [Set up workspace memory](docs/workspace-memory.md)

### Data and permissions

Originals stay in their folders. The workspace's `.reader-workbench/` directory holds chat history and page memory. Model connections and keys live in the local user configuration directory. **When you use a remote model, the text, memory and page images needed for your question are sent to that service.** The interface supports English and Simplified Chinese and preserves drafts when you switch. Directory plugins and external MCP commands require local authorization. [Plugins and permissions](docs/plugins.md)

## How the agent works

The local web service queues questions by session and assembles permitted sources, completed chat history and page memory for the model. It checks tool permissions before execution and commits the completed answer to the current conversation. Each follow-up can refer to completed main-chat history and keeps its own thread.

<details>
<summary>Explore the architecture, the journey of a question and the source code</summary>

![How the reading interface and local API connect to the agent, its tools and workspace storage](assets/readme/agent-architecture.en.svg)

![How a question moves through the queue, source selection and tool calls before the answer is committed](assets/readme/agent-workflow.en.svg)

[Session queue](packages/core/src/runs/service.ts) · [Context builder](packages/core/src/sessions/context.ts) · [Model and tool loop](packages/core/src/runs/tool-loop.ts) · [Permission checks](packages/core/src/tools/executor.ts)

</details>

[HTTP API](docs/api.md) · [MCP service](docs/mcp.md) · [Windows verification](docs/verification.md) · [Apache-2.0 license](LICENSE) · [Third-party terms](docs/THIRD_PARTY.md). Supporting guides are in Chinese.
