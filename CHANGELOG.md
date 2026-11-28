# 变更日志

版本使用 `主版本.次版本.修订版本`，每次发布记录实际变化、验证和未测范围。

## 0.5.2 — 2026-11-28

### 中文

- Markdown 译文保留代码块换行、列表标记和裸链接，纯文本另存为 `.txt`。翻译 PDF 或课件时，纯图页会保留原页并提示，其他页面继续处理。
- 修复 Markdown 代码块、独立公式和插图引用的原文定位。支持 5K 和双 4K 屏幕截图裁剪；自动重放上一条请求时会保留之后输入的草稿和附件。
- 文档预读和历史摘要按模型实际接收的输入量拆分。工具调用跨轮回答时保留段落，独立追问能复用主对话摘要并按时间顺序读取历史。
- 工作区读取遵守 `.readerignore` 并过滤凭据与输出目录。加强本地 API、MCP 和文档预览的访问检查，限制在本机回环地址启动服务，并为 PPTX 备注解压和大图解码设定资源上限。

### English

- Markdown translations preserve fenced code, list markers and bare URLs. Plain-text translations save as `.txt`. Translating a PDF or slide deck keeps image-only pages with a warning and continues with the remaining pages.
- Fixed source navigation for Markdown code blocks, display equations and image regions. Screen capture supports cropping 5K and dual-4K frames. Replaying an earlier submission preserves newer drafts and attachments.
- Document pre-reading and history summaries adapt to the model's effective input limit. Replies keep paragraph breaks between tool rounds, and follow-ups reuse the main chat's summary while preserving the order of messages.
- Workspace reads honor `.readerignore` and filter out credentials and output directories. Access checks cover the local API, MCP and document previews. The server binds to loopback addresses, and resource limits protect PPTX notes extraction and large-image decoding.

## 0.5.1 — 2026-11-12

- 修复 Windows CI 中已失效的 LibreOffice 下载地址，改用官方固定版本归档，继续校验原有 SHA-256；全部 Windows 检查仍为必需项。
- 本版收录下列 0.5.0 功能。0.5.0 标签保留为首次发布尝试记录：该次 CI 在准备 Office 时失败，没有发布正式安装包。
- Fixes the expired LibreOffice download URL in Windows CI using the official fixed-version archive, retaining SHA-256 verification and every required Windows check.
- Includes all 0.5.0 features below. The 0.5.0 tag is retained as the initial release attempt; Office preparation failed in CI and no formal release package was published.

## 0.5.0 — 2026-11-12

### 中文

- 合入上下文上限持久化、超长问题读取、旧运行细节清理、文档记忆缓存四项优化及其前置解析与性能改进。
- 长对话支持后台摘要、分阶段上下文压缩，以及服务拒绝后的预算收缩；学习到的预算保存在本机并于 30 天后过期，损坏的派生缓存可恢复。
- 支持工具的模型可分段读取超长问题，并回查获授权历史问题的原文；不支持工具的模型保留完整提问，容量不足时明确报错。
- 复用已解析文档、PDF 渲染资源及校验后的文档记忆；缓存命中仍核验身份与原文版本，重写缓存后重新校验。
- PDF 文字层、Word 表格与 OMML 公式、PowerPoint 结构化文本用于减少重复图像输入；有图形或无法可靠映射到页面的内容保守保留视觉读取。
- 流式回答按批写入，预读并发处理两个批次，概览增量合并。最近 20 次运行保留完整细节，较早且已结束的运行移除大块上下文快照与重复流事件，保留问题、答案、状态与已提交会话历史。
- 内置 Agent 提示词、表达偏好和阅读规则提供中英文版本；语言切换保留自定义提示词、输入草稿、原文及聊天内容。
- 中英文 README 同步提供 0.5.0 安装、升级与行为边界；SDK 协议保持 1.2.0。
- 更新 fast-xml-parser、Hono 与 Hono Node 适配器的修复版本；发布验收要求 Windows 构建、完整测试和依赖审计成功，测试不得跳过。

### English

- Integrates persisted input budgets, oversized-question retrieval, old-run detail retention and validated memory caching, together with the preceding document and streaming improvements.
- Adds background history summaries and staged context recovery. Learned provider budgets persist locally for 30 days; malformed derived cache files can recover.
- Tool-enabled models can read long questions in slices and revisit authorized historical questions. Models without tools keep the complete question and report insufficient capacity explicitly.
- Reuses parsed documents, PDF rendering resources and validated document memory while checking identity and source changes. Structured PDF/Word/PowerPoint extraction retains visual fallbacks for uncertain content.
- Batches stream writes, reads two pre-reading batches concurrently and updates overviews incrementally. Full details are retained for the latest 20 runs; older finished runs keep questions, final answers, status and committed history.
- Ships Chinese and English Agent presets, expression rules, reading instructions and READMEs. Custom prompts and user content stay verbatim. The paper-inspired interface includes Light, Graphite and Lamplight themes.
- Updates vulnerable XML and HTTP dependencies. Windows is the maintained release platform; full tests, builds and the dependency audit must pass without skipped tests. SDK protocol remains 1.2.0.

### 本版同时收录的前期改动

- 以“灯下”深色外观替换墨蓝：提亮的暖褐深色，不使用接近纯黑的底色，Markdown 与文本文档改为暗棕纸张以减少夜间眩光（PDF 页面保持原样）；此前保存为墨蓝的偏好自动改用灯下。
- 字体排版：正文与 AI 回答使用 Noto Serif SC（思源宋体）450 字重，界面使用 Segoe UI Variable 搭配 Noto Sans SC（思源黑体），缺失时回退微软雅黑/华文宋体；中文界面下双引号、破折号保持全角，英文界面改用半角，撇号与截断省略号始终为半角；Markdown 的斜体与加粗在无对应字形的中文字体中也能显示；中英文、数字之间自动留出间距；英文界面的分组标题改用较紧字距。
- 界面改为“纸与墨”书卷风格：浅色、石墨灰、灯下三套主题统一配色、圆角与阴影层级；文档与 AI 回答正文使用衬线字体（优先 Noto Serif SC / 思源宋体，缺失时回退），表格改为三线表，文档纸张居中并限制行宽。侧栏顶部改为工作区卡片（显示名称与路径），文件树按类型着色图标；文件标签、栏头强调色、分隔条、输入框（随内容增高）、弹窗与欢迎页一并精修，界面框架略收紧；切换主题时不再出现控件颜色渐变不同步。
- 2026-10-29 起维护、构建、测试和安全审计仅覆盖 Windows；停止 macOS/Linux 构建与后续发布，npm 包声明仅支持 `win32`。
- 重新整理中英文 README，提供双向语言切换、真实示例截图、Windows 快速开始、数据说明与文档导航。
- 项目源码采用 Apache-2.0，加入完整 LICENSE、NOTICE 和 npm 许可证元数据；第三方组件及模型保留各自条款。
- 加强本地配置、资料、模型、审查证据和开发工具目录的 Git 忽略规则。
- 修复本轮官方安全审计问题：Fastify 5.12.7、Zod 4.6.7、MCP client/server 2.4.0、Node 适配器 2.1.2 及兼容的 Hono/fast-uri 修复版本。
- Windows CI 准备真实离线翻译与 Cognee 运行库，启用此前需要资源的测试，并通过 JSON 报告拒绝跳过或待执行的测试。
- 补齐 Cognee 首次准备时遗漏的原始嵌入模型分词器缓存，避免新机器离线索引时触发联网回退；加入禁止所有网络访问的真实分词器回归。

- 新增简体中文 / English 界面切换，欢迎页和工作台工具栏均可选择，浏览器保存偏好；导航、阅读、设置、统计、截图和语音控件使用同一套语言状态。切换不重置输入草稿，不翻译文档、聊天正文或用户提示词。
- 提供互相链接的中文 `README.md` 与英文 `README.en.md`，明确源码新增功能与已发布 0.4.0 软件包的区别。
- 新增试验性 Cognee 工作区关联记忆：递归发现资料、合并重复文字、按版本核验来源，并为普通提问附少量跨文件原文；选区与首读范围仍保持隔离。独立本地运行库、模型及配置不进入仓库或发行包。
- 工作区记忆状态检查失败后可自动恢复；修改检索问题、更新资料或关闭功能时清除旧结果，忽略已取消检索的延迟响应，避免误把旧证据当作当前结果。
- 完善私有运行库、数据库日志、设计检查与 Python 缓存的忽略规则。
- 修复依赖审计发现的漏洞：更新 Vitest 与 Markdown 解析器，统一使用现有 KaTeX 0.19.0，并为 PowerPoint 依赖固定已修复的图片尺寸解析器；修复后的 KaTeX、image-size、rehype-katex、remark-math、pptxgenjs 运行时依赖子树（含传递依赖与许可证）随 tarball 一起打包，使本地压缩包与全局安装同样得到已审计的依赖树，不再依赖 npm 对包内 shrinkwrap 或根 overrides 的处理；三平台 CI 增加完整依赖安全审计。
- 修复 `34a0219` 暴露的冷安装内存耗尽回归：根 `bundleDependencies` 会让 npm 将 katex 视为 bundled 节点并按依赖方原始范围校验，从而绕过 `overrides` 的 0.19.0，使全新 `npm ci` 在 Arborist 中无限替换 katex 直至约 2 GB 堆耗尽。现将 89 个运行时依赖改由 `prepack`/`postpack` 仅注入打包清单，源码安装恢复正常的 override 解析；`npm-shrinkwrap.json` 的 433 个镜像 tarball 地址统一为 `registry.npmjs.org`。以 2048 MB 堆、全新缓存和默认脚本/完整开发依赖实测冷安装 49.9 秒通过且审计 0 漏洞，打包消费者分布测试 61.8 秒通过。
- 安全修复（代码审查 2026-10-28）：插件和外部 MCP 的执行授权改存于本机全局配置目录，按工作区路径、插件代码摘要、清单与设置绑定。打开资料目录时不再导入未授权插件，停用插件也不导入模块；工作区内保存的 MCP 启动命令须本机授权后才连接。随应用发布且未改动的内置插件无需授权。升级后，此前从目录安装的插件需在“插件”设置中点击“信任并启用”一次。
- 安全修复：PDF 页渲染在读取前校验已保存的 PDF 与页图像路径必须位于该文档版本缓存内，渲染缓存目录由工作区重新推导，不再信任数据库中的绝对路径。
- DOCX 翻译改用有界解压：按实际展开字节限制单成员 64 MiB、总量 128 MiB、成员 5000 个及异常压缩比，不信任 ZIP 头中的大小字段，可随任务取消。
- “新建连接”使用不冲突的配置名称，保存时拒绝与已有连接同名；更改服务地址的来源后须重新输入 API Key，不再沿用旧密钥。
- 工作区记忆加入本次上下文的关联资料可继续用页读取、段落与搜索工具核查，范围仍限宿主授予的页。
- “另存译文”使用任务开始时配置的输出目录；加载更早聊天历史时同时加载对应截图。
- 移除“翻译所选文字”：选区不再走文档翻译并生成译文文件，选中文字请用“询问 AI”在临时对话中获得解释或译文。文档处理接口拒绝 `selection` 参数，SDK 的 `DocumentProcessingHost` 不再提供 `selection`；“一键翻译”仍支持全文或页码范围。

## 0.4.0 — 2026-10-19

- 新增资源管理器式工作区选择：目录树、磁盘与常用位置、地址栏、面包屑、前进后退及筛选；统一外观、模型和临时分支选择菜单，支持模型搜索、键盘操作与控制提示。
- 新增版本隔离的首读计划：PDF/Office 支持全部、前几页或多段页码，补读复用逐页缓存。PDF/PPT 走视觉预读，Markdown/Word 走文本；普通来源工具遵守当前阅读范围，选区只提交相关文字。
- 文档记忆支持公式编号、中文描述、图表和术语检索，返回可跳转的页级或文字来源；分别展示选定范围完成与全文完成。
- 新增随包启用的 `document-translation` 文档处理插件：整篇/选区提取、进度、取消、预览、下载与显式另存。Markdown 保留代码、公式和本地图像；Word 输出可编辑 DOCX；PDF/PPT 输出原页与译文伴随页配对的对照 PDF。原文件不覆盖，无文本层扫描页不自动 OCR，Word 不支持按预览页裁分原 DOCX。
- 新增默认的本地中英离线翻译，提供独立安装/修复脚本、运行库就绪检查及可选 AI 模型翻译。私有解释器与模型不进入源码或发行包；安装器部署验收限 Windows x64，专业术语需预览校对。
- 主对话支持归档与恢复，保留历史和临时分支；全部归档后保持空状态，手动创建或恢复后继续。启动跳过已删除的工作目录，不重新创建它。
- 模型连接、密钥、提示词、模型选择、思考档位和截图快捷键迁入用户级 `agent/` 目录并跨工作区共用；受保护备份和旧服务存活检查避免迁移冲突，文档、会话和输出仍按工作区隔离。
- 输入容量固定为 1,000,000 tokens；移除输出上限设置，各模型请求使用供应商默认输出长度。文档预读缩小批次重试并校验空页/关系记录，避免格式异常触发字段访问错误。
- 新增 Windows 双击启动器 `Start-Reader.cmd`，复用 PowerShell 启动流程并传递参数与退出码。
- 修复仅更换 API Key 后已打开工作区仍沿用旧 Key 的缓存问题，新请求使用新凭据，已有任务保留原租约。Markdown 翻译保护标准缩进代码块，并按解析器语义嵌入含括号、空格的本地图像。
- SDK 协议保持 1.2.0，添加可选文档处理和来源字段；此前 0.3.0 的外观、个性化、思考控制、上下文压缩与用量统计继续可用。

本版操作步骤见 [README](README.md#新版功能怎么用)，实际验证和边界见 [0.4.0 发布验证](docs/evidence/2026-10-19/release-0.4.0/validation.md)。以下修复也包含在本版中，部分已在 0.3.0 后续源码提交完成：

- 修复工作区数据库并发首次访问时重复打开句柄，以及关闭期间仍可能重新打开存储的问题；退出时等待未完成的存储访问并拒绝后续打开。
- 修复 macOS 浏览器验收中的异步时序：窗口缩小后等待弹层完成定位；先关闭浏览器上下文，再关闭测试服务和清理工作区。
- 修复临时对话切换分支后滚动位置被延迟接口或自动滚动覆盖；历史和截图布局就绪后仅恢复一次，并提前保留截图缩略图尺寸。

## 0.3.0 — 2026-10-15

- 新增浅色、石墨灰和墨蓝外观，本机保存选择；统一阅读区、输入、菜单、设置、插件、语音和截图的主题样式，改进窄窗口布局、分栏设置菜单和选区菜单定位。
- 设置新增提示词与个性化：系统提示词、个性化指令、四种预设及表达偏好可编辑、预览和持久保存，随后请求使用已保存设置。
- 新增可折叠的思考档位选择，主对话、临时追问、选区与截图请求使用所选档位；兼容 DeepSeek 的思考控制字段。
- 新增模型与工作区 Token 统计，记录输入、输出、缓存及回传覆盖。全部主对话和临时追问用量统一放在底栏，跨模型及历史连接配置累计，当前上下文按会话分别展示；缺失统计不冒充零用量。
- 优先使用服务明确提供的上下文容量，保留手填容量与输出上限。接近容量压力时压缩上下文并复用检查点，保留原始档案、来源、近期轮次和待处理图像；超限时仅进行一次安全重试。
- 文档记忆面板默认折叠，清空临时对话入口移至栏头，模型连接中的可编辑配置默认折叠。文件栏新增“一键翻译”预留按钮，翻译功能尚未实现。
- SDK 协议升级至 1.2.0，增加可选的容量解析、容量来源及摘要上下文参数，保持对 `^1.1.0` 插件的兼容。
- 修复 Windows 原生屏幕截图授权成功后首个视频接收端偶发无画面：对取帧超时允许一次重连，继续使用同一已授权视频流；取消、拒绝或轨道结束时不重试，最终失败仍释放轨道。
- 原生截图测试分别等待授权与画面，并保存失败阶段、窗口和 trace；Windows CI 连续执行 10 次真实截图，保留像素及轨道释放检查。

本次发布验证与凭据扫描记录见 `docs/evidence/2026-10-15/release-0.3.0/`。历史真实模型探测和界面审计保留原日期与范围；本次版本整理不调用用户的远程模型 API。跨平台 CI 状态以本版本提交对应的 Actions 结果为准。

## 0.2.0 — 2026-10-12

- 新增随包自动启用的 `visual-document-memory` 插件（1.0.0），SDK 协议扩展至 1.1.0。
- PDF、转换后的 Word/PPT 和图片在本地准备全部页图像；首次提问按模型限制一次或分批读完各页，持久保存逐页记忆、页码、不确定内容和全文概览。
- 后续提问携带本地记忆与历史，取消默认重复发送第 1 页；需要时只回看指定页。页面图片不进入预读对话历史或工具结果。
- 预读任务共享，独立取消；已完成批次可继续。工作区、文档内容版本、模型和插件提示版本分别隔离；重建保留旧记忆。
- 添加阅读进度、页记忆查看及本地重建入口，状态/页码/重建 API；停用状态在重启后保留。
- DeepSeek 官方 `deepseek-flash` 使用独立图像数量与请求体限制；其他兼容端点保留保守限制。
- 修复原生浏览器截图偶尔截入等待遮罩的旧视频帧；截图回归保留实际像素及页码验证。

已用当前本地凭据完成两页真实 DeepSeek 图像预读和后续记忆回答，后续请求发送 0 张图。类型检查、构建、127 项核心测试及 35 项浏览器测试通过。原始文件、页图像、记忆及历史保存在本地；本地保存记忆不等于模型服务端持久会话。文字/Markdown 保留原有解析路径；文本模型使用 OCR 时需停用视觉记忆插件。验收证据见 `docs/evidence/2026-10-12/visual-document-memory/` 和 `visual-memory-live.json`。

## 0.1.0 — 2026-10-12

首次本地版本。既有开发提交完整保留并合并至当前目录的 `main`。

- 先选择工作区，阅读 Markdown、PDF、Word、PPT；原文件保留，生成文件保存于所选工作区。
- 文件、主对话、临时对话三栏可排列和独立缩放；临时对话动态继承主记忆，保持自身追问且不回写主对话。
- LLM API 配置、思考深度、选字右键询问、截图快捷键和内置离线 SenseVoice 语音输入。
- 独立插件 SDK、Python 工具、外部 MCP、HTTP API 及 MCP HTTP/stdio 服务。
- 修复无凭据 MCP、取消提交边界、临时写文件权限、重复请求、Markdown 图片、临时分支入口、复制工作区身份及长草稿恢复问题。
- 建立 Git 发布标签、变更日志及迭代说明，忽略依赖、构建文件、运行缓存、工作区数据库、私有配置和临时执行记录。

此前独立审查后的验收结果为核心 101/101、浏览器 34/34、20 页渲染、真实离线中英文识别及发行包空目录安装通过。原始证据见 `docs/evidence/2026-10-12/final-review-fixes/`；合并后的检查另行记录在 `docs/evidence/2026-10-12/git-versioning/`。

真实 LLM 最终调用遵照用户禁用要求未执行；macOS/Linux 实机、物理麦克风、人工 OS 选择器和可选系统全局热键 helper 仍未测。没有配置远程仓库或对外推送。
