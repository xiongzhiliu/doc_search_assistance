# 第三方开源组件与参考项目许可清单

本工具为 100% 本地离线运行的独立实现，发行包中不包含任何远程 CDN 或外部 API 调用。以下列出运行时内置依赖、开发构建工具及调研参考线索的许可信息。

---

## 一、运行时内置第三方依赖（随离线发行包分发）

### 1. PDF.js (`pdfjs-dist`)

- **用途**：离线 PDF 解析、页面文字层提取、中文 CMap 映射与高分屏 Canvas 渲染（全部脚本、Worker、CMap、标准字体均已打包在 `app/vendor/pdfjs/` 本地目录中）。
- **版本**：`4.10.38`
- **项目地址**：https://github.com/mozilla/pdf.js
- **许可证**：Apache License 2.0
- **版权声明**：Copyright Mozilla and individual contributors.

### 2. idb

- **用途**：轻量化浏览器 IndexedDB 异步封装，用于本地持久化文档索引、文件句柄、收藏备注与检索历史。
- **版本**：`8.0.2`
- **项目地址**：https://github.com/jakearchibald/idb
- **许可证**：ISC License
- **版权声明**：Copyright (c) 2016, Jake Archibald.

---

## 二、开发、构建、Lint 与测试工具（仅用于源码开发与打包，不随发行包运行）

| 组件                                    | 许可证     | 用途                                 |
| --------------------------------------- | ---------- | ------------------------------------ |
| TypeScript                              | Apache-2.0 | 静态类型检查与编译                   |
| Vite                                    | MIT        | 本地开发服务器与离线静态产物构建     |
| Vitest                                  | MIT        | 单元测试运行框架                     |
| fake-indexeddb                          | Apache-2.0 | Node 环境下 IndexedDB 单元测试模拟   |
| ESLint / `@eslint/js`                   | MIT        | JavaScript / TypeScript 代码规范检查 |
| `typescript-eslint`                     | MIT        | TypeScript 类型感知 Lint 规则        |
| Prettier / `eslint-config-prettier`     | MIT        | 代码自动格式化与 ESLint 冲突规避     |
| Stylelint / `stylelint-config-standard` | MIT        | CSS 样式规范检查                     |
| `pdf-lib` / `@pdf-lib/fontkit`          | MIT        | 自动生成中文验收与压测测试 PDF 夹具  |

---

## 三、调研参考线索说明（遵循 `02_REFERENCES.md`）

本项目前端架构、中文跨行检索、坐标高亮与离线持久化均为**独立编写实现**，未直接拷贝以下仓库源码，仅作产品功能调研参考：

1. `MawiRecon/pdf-searcher`（MIT）— 参考目录树、多词同页检索与页内高亮交互思路。
2. `little-zhenyao/fileSearch` — 仅参考课程资料库、考前自检与双栏阅读理念，独立实现。
3. `hchouTW/doc_searcher` — 仅参考中文检索与可选 OCR 分层思路，独立实现。
4. `mozilla/pdf.js`（Apache-2.0）— 实际使用其官方 `pdfjs-dist` 包并遵循 Apache-2.0 许可保留声明。

---

## 四、Apache-2.0 与 ISC 简明声明

本发行包所包含的 `pdfjs-dist` 遵循 Apache License, Version 2.0；`idb` 遵循 ISC License。完整许可文本分别位于开发目录 `node_modules/pdfjs-dist/LICENSE` 与 `node_modules/idb/LICENSE`。
