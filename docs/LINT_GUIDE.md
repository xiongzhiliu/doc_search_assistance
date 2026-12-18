# Lint 与代码质量配置指南（Lint Guide）

本项目针对 TypeScript + CSS + 离线浏览器应用配置了一套完整的现代化代码检查与格式化体系，实现**静态类型检查 + 逻辑规范检查 + 离线约束守卫 + 样式规范检查 + 自动统一排版**五重质量保障。

---

## 1. 工具链架构总览

| 工具                        | 配置文件                                  | 负责范围                        | 核心作用                                                                       |
| --------------------------- | ----------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------ |
| **TypeScript (`tsc`)**      | `tsconfig.json`                           | `src/`、`tests/`、`*.config.ts` | 严格静态类型检查（`strict`、`noUncheckedIndexedAccess`）                       |
| **ESLint v9 (Flat Config)** | `eslint.config.js`                        | `.ts` / `.mjs` / `.js`          | 类型感知逻辑检查、Promise 泄漏检查、**禁止外部 URL 离线守卫**                  |
| **Stylelint**               | `.stylelintrc.json`                       | `src/**/*.css`                  | CSS 语法错误、现代颜色函数、重复属性与选择器规范检查                           |
| **Prettier**                | `.prettierrc` / `.prettierignore`         | 全部代码与配置文件              | 统一缩进、引号、分号、换行，并通过 `eslint-config-prettier` 避免与 ESLint 冲突 |
| **EditorConfig + VS Code**  | `.editorconfig` / `.vscode/settings.json` | 编辑器层                        | 保持跨平台行尾（`.bat` 用 CRLF，其余 LF）与保存时自动修复                      |

---

## 2. 核心配置文件说明

### 2.1 ESLint v9 扁平配置（`eslint.config.js`）

本项目采用 ESLint v9 推荐的 **Flat Config**，不再使用旧版 `.eslintrc.*`：

1. **忽略构建与第三方目录**：跳过 `dist/`、`release/`、`public/vendor/`、`test-fixtures/`，避免扫描压缩产物和 PDF.js 静态资源。
2. **仅对 `.ts` 开启类型感知规则（`recommendedTypeChecked`）**：
   - 通过 `parserOptions.projectService: true` 自动读取 `tsconfig.json`，准确捕获异步和类型隐患：
     - `@typescript-eslint/no-floating-promises`: 阻止未 `await` 或未 `void` 处理的悬空 Promise（防止 IndexedDB 事务静默失败）。
     - `@typescript-eslint/no-misused-promises`: 防止异步回调误用于同步条件判断。
     - `@typescript-eslint/consistent-type-imports`: 统一使用 `import type`，减小打包体积。
     - `@typescript-eslint/no-unused-vars`: 禁止无用变量（以下划线 `_` 开头的刻意占位参数除外）。
3. **项目专属离线安全守卫（`no-restricted-syntax`）**：
   - 在 `src/**/*.ts` 中禁止出现指向外部域名的 `http://` 或 `https://` 字面量（仅允许 `127.0.0.1` / `localhost`），从静态检查阶段杜绝误引入 CDN 或遥测地址。
4. **Node 脚本区分环境**：对 `scripts/**/*.mjs` 与 `eslint.config.js` 单独配置 Node 全局变量并关闭 `no-console`。
5. **与 Prettier 协同**：在配置数组末尾引入 `eslint-config-prettier`，关闭所有与 Prettier 冲突的纯格式类规则。

### 2.2 Stylelint（`.stylelintrc.json`）

- 继承 `stylelint-config-standard`，检查无效属性、颜色写法、媒体查询范围语法（如 `width <= 860px`）与冗余规则。
- 放宽 `selector-class-pattern` 与 `custom-property-pattern` 以兼容清晰的语义化类名与 CSS 变量。

### 2.3 Prettier（`.prettierrc`）

- `singleQuote: true`、`semi: true`、`trailingComma: "all"`、`printWidth: 100`、`endOfLine: "lf"`。
- 搭配 `.editorconfig` 确保 Windows 批处理文件 `*.bat` 保持 `crlf`，其余源码保持 `lf`。

### 2.4 TypeScript 严格模式（`tsconfig.json`）

- 开启 `strict: true`、`noUnusedLocals: true`、`noUnusedParameters: true`、`noFallthroughCasesInSwitch: true`、`noUncheckedIndexedAccess: true`，在编译前消除数组越界和空引用风险。

---

## 3. 日常使用命令

在 `offline-pdf-search` 目录下执行：

```bash
# 1. 一键执行全部质量门禁（类型检查 + ESLint + Stylelint + Prettier 校验 + 单元测试）
npm run check

# 2. 单独执行各项检查
npm run typecheck      # TypeScript 类型检查
npm run lint           # 同时运行 ESLint 与 Stylelint
npm run lint:ts        # 仅运行 ESLint
npm run lint:css       # 仅运行 Stylelint
npm run format:check   # 检查代码格式是否符合 Prettier

# 3. 自动修复与格式化
npm run lint:fix       # 自动修复可修复的 ESLint 与 Stylelint 问题
npm run format         # 使用 Prettier 统一格式化全部文件
```

---

## 4. VS Code 保存自动修复配置

仓库已内置 `.vscode/settings.json` 与 `.vscode/extensions.json`。使用 VS Code 打开 `offline-pdf-search` 目录后，安装推荐扩展：

- `dbaeumer.vscode-eslint`（ESLint）
- `esbenp.prettier-vscode`（Prettier）
- `stylelint.vscode-stylelint`（Stylelint）
- `editorconfig.editorconfig`（EditorConfig）

配置生效后，每次按 `Ctrl+S` 保存文件时将自动完成 Prettier 排版、ESLint 修复与 Stylelint 修复。

---

## 5. 从零在同类项目中复刻本 Lint 配置的步骤

如需在其他 TypeScript + Vite 前端项目中快速复刻：

```bash
npm install -D eslint @eslint/js typescript-eslint eslint-config-prettier globals \
  prettier stylelint stylelint-config-standard typescript @types/node
```

随后复制本项目的 `eslint.config.js`、`.prettierrc`、`.prettierignore`、`.stylelintrc.json`、`.editorconfig` 与 `.vscode/` 目录，并在 `package.json` 中添加对应的 `lint` / `format` / `check` 脚本即可。
