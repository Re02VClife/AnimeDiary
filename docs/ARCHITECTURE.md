# 架构

> 最后核对：2026-12-03 · v1.3.62
>
> **本文是项目结构的唯一事实来源。** README 只讲功能和用法，AI.md 只讲 AI 模块，
> HANDOVER.md 只讲发版、部署和踩过的坑。目录、分层、数据流、单一入口有变化时改这里。

## 1. 设计原则

1. **本地优先**：主数据是用户自己的 `番评分.xlsx`，应用只是它的界面。数据库、云同步都不是。
2. **单一实现**：同一类逻辑只允许一个入口（清单见 §10）。这个项目历史上最贵的 bug
   都是"两份实现悄悄漂移"。
3. **分层单向**：`core` 不依赖任何上层；`server` 不认识 React；`features` 不 import
   `src/components`。违反方向的新代码不允许合入。
4. **前后端同源**：开发与打包后跑的是**同一份** `/api` 处理器，没有两套后端。
5. **可降级**：外部能力（AI、Bangumi、QQ 音乐、本地库、拉片插件、FFmpeg、ASR）缺失时
   只关闭对应功能，不影响评分与 Excel 主流程。

## 2. 目录地图

```text
core/               纯函数，零 IO、零 React、零业务单例（22 个文件）
features/           业务模块，每个目录一块独立功能（11 个模块）
src/                应用层：入口、全局组件、主题、类型
  components/         通用 UI 组件（24 个 tsx）
  features/           后加业务模块（5 个），与顶层 features/ 并存
  theme/              主题预设与 ThemeContext
  types/              全局类型（AnimeEntry / ScoreTemplate / 内置模板工厂）
context/            AnimeContext：useReducer 全局状态 + 写入链路
electron/           主进程、preload、本地 API 服务、热更新、网络栈
server/             /api 路由与网络/文件逻辑，dev 与生产共用（15 个 ts）
plugins/            自包含插件 watch-analysis（拉片 + AI 影评）
tests/              Vitest 单元/集成测试 + fixtures
scripts/            构建、打包、图标、UI 快照等一次性工具
docs/               AI 操作手册、架构图、截图
build/              打包资源（图标、rcedit）
```

## 3. 分层与依赖方向

```text
                    ┌──────────────────────────────────────────┐
                    │  src/App.tsx · components/ · src/features │  应用层
                    └───────────────┬──────────────────────────┘
                                    │ 只能向下
                    ┌───────────────▼──────────────────────────┐
                    │  features/*（业务）  context/（全局状态）  │  业务层
                    └───────────────┬──────────────────────────┘
                                    │
                    ┌───────────────▼──────────────────────────┐
                    │  core/*（纯函数、类型、协议）             │  内核层
                    └──────────────────────────────────────────┘

      浏览器 ── fetch('/api/*') ──► server/api-routes.ts ──► server/* 子模块
                                        │
                    dev: Vite 中间件 ────┤
                    生产: electron/api-server.js（127.0.0.1:51730，同一 handler）
                                        │
                                        └──► plugins/watch-analysis（唯一接触点）
```

规则：

- `core/` 只 import `core/` 和标准库（2026-12 扫全仓库 import 核对，0 违规）。
- `features/` 之间**允许少量单向依赖**（见 §4 的箭头），但禁止成环。
- `server/` 不 import `src/`、`features/`、`context/`；需要共享逻辑时放 `core/`。
- **统一用相对路径 import**，不用路径别名（`@/`、`@core/` 这些配置已删除，全仓库零使用）。
- `plugins/` 与主应用只有一处耦合：`server/api-routes.ts` 的 `registerWatchRoutes` +
  注入 `resolveLocalFile`。
- `src/features/` 与顶层 `features/` **并存是现状，不是设计**：后加模块（bangumi-sync 等）
  落在了 `src/features/`。新模块优先放顶层 `features/`；已有模块保持原位，不要为了整齐
  做一次全量搬迁。

## 4. 业务模块

### features/（11 个）

| 模块 | 职责 | 依赖的其他模块 |
|---|---|---|
| `anime-data/` | Excel 读写、模板持久化、localStorage、导入导出、D 列重建 | → image-management |
| `ai-analysis/` | AI Skill 注册表、对话 agent、批量打标、LLM 客户端 | → anime-data、ranking、music |
| `anime-detail/` | 评分滑块 (`ScoreSlider`) | — |
| `character-complete/` | 角色资料补全、重复角色卡合并 | → anime-data |
| `character-voice/` | 角色原声语音：B 站搜索/下载 + ffmpeg 切片 | — |
| `image-management/` | 图片列表/保存/删除、去白底、海报工具 | — |
| `media-complete/` | 缺字段扫描与批量补全 | → anime-data |
| `music/` | QQ 音乐绑定、歌单选择、播放器 | — |
| `ranking/` | 百分位排名、分数分布、名次序列 | — |
| `search-add/` | Bangumi / AniList 搜索入库 | → media-complete |
| `watch-calendar/` | 追番时间轴 | — |

### src/features/（5 个）

| 模块 | 职责 | 依赖 |
|---|---|---|
| `bangumi-sync/` | Bangumi OAuth、条目匹配、评分上传 | core、anime-data |
| `frame-stats/` | 张数检测 UI：统计面板、记录选择器、HTTP 客户端 | core |
| `local-library/` | 本地番剧库：目录扫描、绑定、选集播放 | core、bangumi-sync |
| `quick-actions/` | 顶栏快捷动作定义 | — |
| `review-timeline/` | 评价时间轴显示偏好 | — |

### 关键组件（`src/components/`）

体量最大的几个，改之前先读：

| 文件 | 说明 |
|---|---|
| `AnimeDetailModal.tsx` | 详情面板（评分、雷达图、海报轮播、拉片/影评入口）。全项目最大组件 |
| `Sidebar.tsx` | 侧栏：时间轴、排行榜、标签、维度排序（含张数伪维度） |
| `AnimeGrid.tsx` | 海报网格与卡片 |
| `SettingsModal.tsx` | 设置四页：外观 / 数据 / 工具 / 关于 |
| `ExcelEditor.tsx` | 应用内表格视图（列定义与读值在 `excel-editor-model.ts`） |
| `AIChatDrawer.tsx` | AI 对话抽屉 |
| `RadarChart.tsx` | 雷达图（`symbol: 'none'` 是有意的） |

## 5. 服务端（`server/`）

`api-routes.ts`（≈170KB）是总路由，按前缀分派到各子模块。子模块只做网络/文件/协议，
纯逻辑放 `core/` 里对应的同名文件。

| 文件 | 领域 |
|---|---|
| `api-routes.ts` | 总路由：excel / images / bangumi / anilist / ai / music / local / frame-stats / watch |
| `ai-gateway.ts` / `ai-routes.ts` | LLM 网关：重试、超时、取消、用量记账、工具调用、SSE |
| `bangumi-account.ts` | Bangumi OAuth 与账号接口 |
| `bg-removal.ts` / `image-codec.ts` | 去白底、图片编解码 |
| `character-sources.ts` / `character-voice.ts` | 角色资料源、B 站语音抓取 |
| `frame-stats.ts` | 张数计数器发现/启动、记录扫描、`frame-stats.json` |
| `local-library.ts` | 本地番剧库扫描与流式播放（Range 206） |
| `media-sources.ts` | 海报/截图等媒体源 |
| `music-qq.ts` / `music-login-window.ts` | QQ 音乐只读接口、登录窗（生产走 Electron） |
| `operations-log.ts` | `operations.jsonl` 写操作日志 |
| `proxy-fetch.ts` | 读系统代理的 fetch（dev 下访问 Bangumi 必需） |

## 6. 桌面壳（`electron/`）

| 文件 | 职责 |
|---|---|
| `main.js` | 窗口、单实例锁、标题栏配色、IPC、启动本地 API |
| `preload.js` | 受控桥接（`window.api`），**只在安装包里，热更新改不了** |
| `api-server.js` | 用同一个 `createApiHandler` 起 `127.0.0.1:51730` |
| `updater.js` | 热更新：检查、下载、校验、切换 `web-update` |
| `net-fetch.js` | Chromium 网络栈的 fetch，绕过 DNS 污染 |
| `excel-template.js` | 首次启动生成空白 `番评分.xlsx` |

## 7. 插件（`plugins/watch-analysis/`）

自包含、Port/Adapter 分层，依赖方向严格单向：

```text
core/（纯逻辑与类型）
  ↑
ports/（6 个可替换接口：Cut / Transcript / Motion / Music / Sheet / Vision）
  ↑
adapters/（引擎实现，互不知晓）
  ↑
runtime/（worker ESM 子进程、job 管理、协议）
  ↑
server/（路由、落盘、影评生成）
  ↑
ui/（面板组件）
```

- **worker 必须是独立子进程**：`dsh-video-storyboard` 是纯 ESM，主进程是 CJS bundle；
  且解码一集会吃满 CPU。
- 打包靠 `asarUnpack`（子进程读不到 asar 内文件）。
- 换切镜 / 字幕 / 动感 / 配乐引擎 = 只加一个 adapter，pipeline 不动。
- 台词来源优先级：内嵌字幕轨 → 同目录字幕文件 → MOSS 本地 ASR（默认不跑）。

## 8. 数据流

```text
Excel(.xlsx) ⟷ /api/excel/* ⟷ features/anime-data/excel-service ⟷ AnimeContext ⟷ UI
localStorage / IndexedDB ⟷ storage-service · template-service ⟷ AnimeContext ⟷ UI
Bangumi / AniList ⟷ server/* ⟷ feature service ⟷ UI
LLM ⟷ features/ai-analysis/llm-service ⟷ /api/ai/* ⟷ server/ai-gateway ⟷ provider
QQ 音乐 ⟷ /api/music/* ⟷ server/music-qq ⟷ core/music-links ⟷ features/music ⟷ UI
本地番剧库 ⟷ /api/local/* ⟷ server/local-library ⟷ core/local-library
          ⟷ src/features/local-library ⟷ 设置「本地」/ 卡片播放键 / 选集播放器
张数计数器(外部程序) ⟷ /api/frame-stats/* ⟷ server/frame-stats ⟷ core/frame-stats
          ⟷ src/features/frame-stats ⟷ 设置「工具」/ 详情面板编辑区 / 侧栏「张数」
拉片插件 UI ⟷ /api/watch/* ⟷ plugins/server/routes ⟷ runtime/job ⟷ worker 子进程 ⟷ adapters
角色语音 ⟷ /api/character/voice/* ⟷ server/character-voice ⟷ B 站 + ffmpeg ⟷ audio/
```

## 9. 数据落点

| 数据 | 位置 | 进 Excel？ |
|---|---|---|
| 评分、评价、标签、模板 JSON、海报 URL | `番评分.xlsx` | 是（唯一真源） |
| 分类、模板、显示偏好 | localStorage / IndexedDB | 否 |
| 音乐绑定 / 歌单缓存 / 登录态 | `DATA_DIR/music-*.json` | 否 |
| 本地番剧库绑定 | `DATA_DIR/local-library.json` | 否 |
| 张数检测配置与记录 | `DATA_DIR/frame-stats.json` | 否（G 列只存净张/秒） |
| 拉片报告 / 分镜图 | `DATA_DIR/watch-reports/` | 否 |
| AI 影评 | `DATA_DIR/ai-reviews/` | 否 |
| 角色语音 | `DATA_DIR/audio/{角色名}/` | 否 |
| AI 配置（含 Key） | `DATA_DIR/ai-config.json` | 否，且**绝不入库** |
| 写操作日志 | `DATA_DIR/operations.jsonl` | 否 |

`DATA_DIR`：dev = 仓库根目录；生产 = `文档/AnimeDiary`（回退 `userData/AnimeDiary`）。

## 10. 单一入口（硬约定）

| 能力 | 唯一入口 | 不要再有第二份 |
|---|---|---|
| 总评计算 | `core/overall.ts` | ✔ `core/math.ts` 的旧 `calcOverall` 已删除 |
| 排名 | `features/ranking/ranking-service.ts` | `AnimeDetailModal.nearbyRanking` 是邻邻口径，语义不同 |
| 名次序列绘图 | `features/ranking/score-rank-series.ts` | 只服务画图，不是排名结论 |
| Excel 写入 | `features/anime-data/excel-service.ts` | `updateAnimeEntry` / `appendAnimeEntry` |
| Excel 列映射 | `features/anime-data/excel-mapping.ts` | `EDITABLE_COLS` 是写入白名单 |
| 模板读写 | `features/anime-data/template-service.ts` | `getTemplate` / `getTemplateDimensions` |
| 图片服务 | `features/image-management/image-service.ts` | 原来的 `src/services/imageService.ts` 已合并删除 |
| AI 工具契约 | `core/app-tools.ts` + `features/ai-analysis/app-tools.ts` | 写工具只能回调 `host.saveAnime` |
| 音乐/本地库/张数的 key | `core/music-links.ts` 的 `animeKeyFor` | `模板::标题`，刻意不用行号 |
| 数值格式化 | `core/math.ts` 的 `round2` / `formatScore` / `fmt2` | — |

## 11. 新功能放哪里

| 你要加的东西 | 放这里 |
|---|---|
| 纯计算、解析、校验 | `core/`（附单测） |
| 新的业务域（有 UI + 状态） | `features/<name>/` |
| 新的 `/api` 能力 | `server/api-routes.ts` 挂路由 + `server/<domain>.ts` 放实现 |
| 新的全局状态 | `context/AnimeContext.tsx` |
| 新的通用组件 | `src/components/` |
| 新的 AI 只读能力 | `features/ai-analysis/skill-registry.ts` 注册 |
| 新的 AI 写工具 | `core/app-tools.ts` 定义 + `features/ai-analysis/app-tools.ts` 执行 |
| 新的拉片引擎 | `plugins/watch-analysis/adapters/` 加一个 adapter |
| 新的主题 | `src/theme/presets.ts` |

## 12. 已知架构债

这些是**有意的现状**，不是待办清单。动它们之前先评估收益，别为了"整齐"做大搬迁。

1. **`features/` 与 `src/features/` 并存**：两套位置都能放业务模块。新模块放顶层。
2. **`server/api-routes.ts` 与 `AnimeDetailModal.tsx` 过大**：172KB / 137KB。拆分会带来
   大量 import 变更，收益低于风险。
3. **`src/components/` 与 `features/*/` 都有组件**：组件归属按"是否被多个业务复用"判断，
   没有强制规则。
4. **`features/ai-analysis/` 有 20+ 文件**：Skill、对话、缓存、权限都在一个目录里，
   按能力拆分收益有限。
5. **插件 UI 直接 import 插件内部文件**：宿主用 `WatchPanel` / `AiReviewModal` 的具体路径，
   插件的 `ui/index.ts` barrel 已删除（无人使用）。
