# 中文离线文档检索助手（doc_search_assistance · v2.2.0）

面向课程复习与允许查阅电子资料的开卷考试场景：提供 **Windows 独立桌面 `.exe` 应用**与**轻量离线版**，支持 **PDF / PPTX / DOCX / PPT / DOC / MD / TXT** 多格式文档，100% 本地离线全文+语义检索、内置离线中英文 OCR、多资料库与拖拽排序、连续垂直滚动阅读器，以及右下角可配置多模态辅助面板。

---

## 核心特性

### P0 验收能力

- **全中文三栏工作台**：左列目录树与文档健康统计、中列按文档分组的检索结果与懒加载缩略图、右列高分屏原页阅读器。
- **中文优化检索**：中文连续子串、英文忽略大小写、空格分词同页 AND、支持单个短词；自动拼接被换行或排版空格拆开的中文词（如“有限\n元”），并保留每个字符到原文坐标的映射以完整跨行高亮。
- **原页阅读与精准高亮**：点击结果直达首个命中，支持上一处 / 下一处、上一页 / 下一页、页码跳转、多级缩放与适应宽度（高亮随缩放精确对齐）、返回结果后保留查询词与列表位置；扫描/无文字页仍可清晰阅读。
- **100% 本地离线零联网**：PDF.js 脚本、Web Worker、中文 CMap、标准字体全部本地打包，内置 CSP 拒绝外链请求，原文件严格只读；提供 Windows 零依赖本地启动器（仅监听 `127.0.0.1`）。
- **考前预建索引与身份核验**：IndexedDB 持久化索引，SHA-256 内容指纹区分同名异内容文件（防串页）并检测磁盘文件变更（绝不沿用旧页码），提供一键清空本地数据与考前断网自检面板。

### 增强与开卷考试专项能力

- **多格式文档全面支持**：原生支持 `.pdf`、`.pptx`（逐页提取幻灯片标题、表格、嵌入图片与备注）、`.docx`（完整保留标题、表格、列表与插图）、`.md` / `.txt`（智能 UTF-8/GB18030 解码）以及旧版 `.doc` / `.ppt` 文本提取。
- **多资料库管理、拖拽排序与关闭重开无损持久化**：支持新建/编辑/删除多个独立资料库、左侧文档**拖拽排序**（默认自然数字排序：`第2章` 在 `第10章` 之前）、批量移动/删除、一键收起左栏（`Ctrl+B`）与全分区拖拽调宽；桌面版数据直接保存在 `.exe` 同级 `data/` 目录，关闭重开不丢数据。
- **连续垂直滚动原页阅读器**：PDF 与 PPTX/DOCX/TXT 均默认支持**连续垂直滚动浏览**（虚拟懒加载，顺滑翻看跨页例题与推导），自动同步当前页码与跨页高亮，同时支持一键切换「连续 / 单页」与双栏对照。
- **离线语义检索 + 简答题/计算题例题强化 + 内置离线 OCR**：内置 100% 本地 BM25 语义联想与工科同义词扩展，支持整段粘贴计算/简答题干自动剥离代入数值并提升例题/公式页权重；结果按文档分组且支持独立折叠、3 档卡片预览（缩略图+悬停高清大图 / 大图预览 / 纯文字）；内置本地 Tesseract WASM + 中英文离线 OCR 模型，扫描页一键识别并高亮。
- **右下角极简多模态辅助面板**：平时仅显示极简图标，点击面板外区域或按 `Esc` 自动收起；支持保存多套模型路由配置方案、按路由一键拉取可选模型列表、流式结合课件作答与点击引用 `[文档 第X页]` 跳原页，并支持 **`Ctrl+V` 贴图 / 上传图片 / 一键截当前 PDF 页** 发送给视觉多模态模型。

---

## 目录结构

```text
offline-pdf-search/
├── index.html                  # 入口页面（含严格离线 CSP）
├── eslint.config.js            # ESLint v9 Flat Config（含类型感知规则与离线 URL 守卫）
├── .stylelintrc.json           # Stylelint CSS 规范配置
├── .prettierrc                 # Prettier 格式化配置
├── tsconfig.json               # TypeScript 严格模式配置
├── vite.config.ts              # Vite 离线打包配置（自动复制本地 PDF.js 资源）
├── launcher/                   # 仅监听 127.0.0.1 的零依赖启动器（Windows .bat/.ps1 与 Linux/macOS .sh）
├── src/
│   ├── core/                   # 文本规范化、坐标映射、查询解析、检索引擎、SHA-256 指纹、目录树
│   ├── pdf/                    # 离线 PDF.js 封装（LRU 文档句柄与缩略图缓存）
│   ├── storage/                # IndexedDB 持久化层
│   ├── ocr/                    # 可选离线 OCR 扩展层（默认关闭）
│   ├── app/                    # 资料库管理与三栏 UI 控制器
│   └── styles/                 # 响应式样式表（浅色/深色主题）
├── scripts/
│   ├── generate-test-pdfs.mjs  # 自动生成 03_TESTS.md 验收 PDF 与 1000 页压测夹具
│   └── package-release.mjs     # 打包可离线解压运行的发行 ZIP
├── tests/
│   ├── unit/                   # Vitest 单元测试
│   └── e2e/                    # 真实浏览器全流程验收与压测脚本
└── docs/
    ├── LINT_GUIDE.md           # Lint 与代码质量配置详解
    └── TEST_REPORT.md          # 实际测试记录、性能基准与平台覆盖说明
```

---

## 开发、Lint 与打包命令

```bash
# 安装依赖
npm install

# 启动本地开发服务（仅监听 127.0.0.1:18923）
npm run dev

# 一键运行全部代码质量门禁（TypeScript + ESLint + Stylelint + Prettier + 单元测试）
npm run check

# 单独运行 Lint 或自动修复
npm run lint
npm run lint:fix
npm run format

# 生成 03_TESTS.md 验收 PDF 与 1000 页压测 PDF
npm run fixtures:generate
node scripts/generate-test-pdfs.mjs --stress

# 构建离线产物并打包发行 ZIP（输出至 release/pdf-exam-search-offline-v1.0.0.zip）
npm run package:release
```

详细文档：

- 中文使用与考前自检指南：[QUICKSTART_CN.md](./QUICKSTART_CN.md)
- Lint 与代码规范配置详解：[docs/LINT_GUIDE.md](./docs/LINT_GUIDE.md)
- 第三方开源许可清单：[THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)
- 测试与压测报告：[docs/TEST_REPORT.md](./docs/TEST_REPORT.md)
