<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/anything-agy-horizontal-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/anything-agy-horizontal-color.svg" />
    <img alt="Anything-AGY" src="assets/brand/anything-agy-horizontal-color.svg" height="56" />
  </picture>
</p>

# Anything-AGY（Isolated AGY Workbench）

[English](README.en.md) | 简体中文

> **开发状态说明**：本项目目前处于 `0.x` 活跃开发阶段（当前版本 `0.1.0`），面向本机单人使用与多 Agent 本地编排接入；核心隔离引擎、守护服务与 Web 工作台已实现并通过单元测试与双 Profile 隔离集成测试，请结合实际环境按需验证后使用。

**Anything-AGY** 是面向 Google Antigravity CLI（`agy acp`）的**多 Profile 物理隔离本地守护服务**与**桌面风格 Web 工作台**。通过为每个 Profile 分配独立隔离根目录（`~/.anything-agy/profiles/<profileId>/`），实现系统规则（`AGENTS.md`）、插件与插件记忆（`plugin_data`）、MCP 服务（`mcp_config.json`）、CLI 权限设置与认证凭据的彻底物理隔离，同时绝不污染宿主 `~/.gemini/`。

---

## 核心特性

- **彻底的 Profile 级物理隔离**
  - 运行 `agy acp --gemini-dir .anything-agy/profiles/<profileId> --app-data-dir antigravity-cli --process-per-session --disable-telemetry`，屏蔽宿主 `~/.gemini/` 的规则与插件。
  - **不篡改子进程 `USERPROFILE`/`HOME`**：确保 Agent 会话内正常调用本机 `git`、`ssh`、`npm`、`uv` 等工具链，并无缝复用系统已登录的 Google OAuth 订阅额度。
  - 支持单 Profile 单独覆盖 `GEMINI_API_KEY`（只写存于 `secrets.json`，绝不写入 `settings.json` 或回传前端）。
- **只读宿主克隆与统一隔离插件安装**
  - 支持只读发现宿主 `~/.gemini/config/plugins/` 插件并一键纯代码克隆至指定 Profile（**严禁复制 `plugin-data` / `plugin_data`**）。
  - 外部插件（本地路径 / GitHub URL / 名称）统一在受控临时 `USERPROFILE` 下执行 `agy plugin install` 并入库，不触碰宿主环境。
  - 默认卸载插件保留该 Profile 的独立 `plugin_data`，支持显式传 `purgeData=true` 一并清理。
- **单一事实源与原生 SQLite 会话恢复**
  - Profile 文件目录为配置唯一事实源；`settings.json` 采用白名单合并写入（保留 `trustedWorkspaces` 等原生键）。
  - 基于 Node.js 内置 `node:sqlite`（`DatabaseSync` + WAL）存储会话索引、完整事件流与审批审计；支持服务重启孤儿自愈与 `closed` / 崩溃后自动 `session/load` 恢复上下文。
- **统一 REST + SSE API 与实时权限审批**
  - `apps/server`（Fastify）默认仅绑定 `127.0.0.1:4318`，校验回环 `Host`、阻止 `Sec-Fetch-Site: cross-site` 与非同源写请求，支持可选静态 Bearer Token（`AGY_WORKBENCH_TOKEN` 或 `daemon.json` 中的 `scrypt` 哈希）及 30 秒一次性 `sse-ticket`。
  - 支持 `interactive`（人工挂起审批）、`auto_deny`、`auto_allow`（严格仅选单次授权，绝不选持久化规则）三种审批策略，并支持同步等待 `?wait=true` 与 SSE 断点续传（`Last-Event-ID` / `?afterSeq=`）。
- **Antigravity Desktop 风格 Web 工作台**
  - 浅色极简工作台界面，全自研无障碍选择/开关/单选控件。
  - 对话区支持工具调用默认收起点击展开（含参数 JSON、红绿 Diff 与输出）、思考块 Turn 结束后按需展示、GFM 表格与本地文件引用胶囊渲染、内联及跨会话全局审批队列，以及 5 标签页 Profile 全生命周期设置抽屉。

---

## 四层 Monorepo 架构

```text
Web 工作台 (apps/web, React + Vite + Tailwind + Zustand) ──┐
                                                             ├──► apps/server (Fastify, 127.0.0.1:4318)
外部编排器 / 脚本 (如 Hermes, REST + SSE) ──────────────────┘       │ 安全防线 · 鉴权 · 同源静态托管
                                                                    ▼
                                                              packages/core (零 Web 框架依赖)
                                                               ├── ProfileStore   (文件事实源: ~/.anything-agy/profiles/<id>/)
                                                               ├── PluginService  (宿主发现 / 纯代码克隆 / 隔离 staging 安装)
                                                               ├── AcpManager     (按 Profile 池化 agy acp + JSON-RPC 2.0)
                                                               ├── ApprovalBroker (interactive / auto_allow / auto_deny)
                                                               └── SessionStore   (SQLite: ~/.anything-agy/app.db)
                                                                    ▲
                                                              packages/protocol (共享 Zod Schema、错误码与 SSE 帧契约)
```

---

## 环境要求

- **Node.js**：`>= 22.12.0`（使用内置 `node:sqlite` 与 `node:crypto`，无需原生 C++ 编译）
- **pnpm**：`12.x`
- **Antigravity CLI (`agy`)**：`>= 1.5.25`（已安装并位于 `PATH` 中，或通过 `AGY_BIN` 指定可执行文件路径）

---

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 构建全部包与 Web 前端
pnpm run build

# 3. 启动本地守护服务（默认监听 http://127.0.0.1:4318，同时托管 WebUI）
pnpm run start
```

开发模式（同时启动后端服务与 Vite 热更新开发服务器）：

```bash
pnpm run dev
```

---

## 配置与安全边界

- **隔离数据根目录**：`~/.anything-agy/`（`profiles/`、`app.db`、`daemon.json`）。
- **守护服务配置（`~/.anything-agy/daemon.json` 与环境变量）**：
  - `AGY_WORKBENCH_PORT` / `port`：监听端口，默认 `4318`（仅监听 `127.0.0.1`）。
  - `AGY_WORKBENCH_TOKEN` / `authTokenHash`（`scrypt:<saltHex>:<hashHex>`）：启用后除 `GET /api/v1/health` 外所有 `/api/v1/*` 接口均需携带 `Authorization: Bearer <token>`。
  - `AGY_BIN` / `agyBinPath`：覆盖 `agy` 可执行文件路径。
  - `idleTimeoutMs`：Profile 级空闲 ACP 进程自动回收时间（默认 `900000` ms，即 15 分钟）。
  - `AGY_WORKBENCH_DEV_ORIGIN`：开发模式额外放行的前端跨域源。

---

## Hermes / 外部编排器接入

Anything-AGY 为 Hermes 等外部多 Bot 编排系统提供开箱即用的隔离接入层，复用同一套本地回环 REST + SSE 守护服务（外部触发的 `source: "api"` 会话与待审批请求均可在 Web 工作台实时观测与人工接管）：

- **MCP Server + Hermes Skill（推荐，零侵入插件形态）**：
  - 标准 stdio MCP Server：`packages/hermes-adapter/dist/mcp-server.js`（零新增依赖，暴露 12 个工具，覆盖隔离 Profile 创建/克隆/`AGENTS.md` 写入/白名单设置/宿主纯代码插件克隆、任务派发、跨 Profile 接力与审批查询/处理；不暴露明文密钥读写与破坏性删除）。
  - 配套 Hermes Skill：[integrations/hermes/skills/anything-agy/SKILL.md](integrations/hermes/skills/anything-agy/SKILL.md) 与配置示例 [integrations/hermes/mcp-config.example.yaml](integrations/hermes/mcp-config.example.yaml)。
- **TypeScript 适配器（`packages/hermes-adapter` / `@anything-agy/hermes-adapter`）**：
  - `AnythingAgyClient`：零第三方依赖的强类型 HTTP + SSE 客户端，支持 Bearer Token 直连 SSE、`Last-Event-ID` / `afterSeq` 断点续传、多模态图片输入、Profile 全量管理、`GET /api/v1/sessions?source=api` 与 `GET /api/v1/events?profileId=...` 范围过滤。
  - `HermesBridge`：提供 `dispatch()`（按 `sessionKey` 复用会话、`interactive` 实时审批回调）、`handoff()`（跨 Profile 无损 Fork 接力，如 `dev-bot → review-bot`）以及标准化的 Function-Calling 工具集（`getToolDefinitions()` / `invokeTool()`）。
- **零依赖 Python 客户端（`integrations/hermes/anything_agy_client.py`）**：
  - 仅依赖 Python 3.9+ 标准库，提供 `AnythingAgyClient`、`HermesBridge`（`dispatch` / `handoff`）、`encode_image_file` 与流式 SSE 迭代器。

---

## 开发与验证命令

```bash
pnpm run typecheck   # 全仓 TypeScript strict 类型检查
pnpm run build       # 构建 protocol / core / server 与 Web 前端
pnpm run test        # 运行全部单元、集成与双 Profile E2E 隔离测试
```

---

## 贡献与安全

- 参与贡献请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 发现安全漏洞请勿提交公开 Issue，请按 [SECURITY.md](SECURITY.md) 私密报告。
- 更新历史见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)
