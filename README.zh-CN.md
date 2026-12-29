# CtxGraph（中文文档）

[![CI](https://github.com/wricke/ctxgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/wricke/ctxgraph/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Stdio%20Server-7c3aed)](https://modelcontextprotocol.io/)

**本地优先的 Tree-sitter AST 依赖图上下文无损压缩引擎（Personalized PageRank）+ 冲突自消解混合记忆图谱 MCP Server。**

[English Documentation](./README.md)

---

## 解决什么核心痛点？

重度使用 Claude Code、Cursor、Antigravity、Windsurf 的开发者每天都会撞上两大底层瓶颈：

1. **上下文爆炸与 Token 燃烧**：AI 为了理解跨文件调用关系，往往把十几个关联文件整篇塞进上下文（动辄 **7万～13万 Tokens**），其中绝大多数是无关兄弟方法的实现细节与冗长 `import`——不仅瞬间烧光额度，还引发大模型注意力稀释（*Lost in the Middle*）。
2. **跨会话失忆与“脏记忆冲突”**：换个会话或客户端就得重新交代架构规范；而传统的 `MEMORY.md` 追加写入或纯向量检索库无法识别架构演进冲突（例如早期记了“主库用 MySQL 8.0”，后期记了“迁移到 PostgreSQL 16”，检索时两条同时召回误导 AI）。

**CtxGraph** 纯本地运行（零云端 API 依赖、零代码外泄、零 C++ 原生编译负担），基于 **WebAssembly Tree-sitter** 与 Node 原生 **`node:sqlite` (WAL + FTS5)** 提供两大硬核引擎：

---

## 真实大型开源仓库实测跑分（`agentscope-java`）

在拥有 **2,500 个源码文件、23,953 个 AST 符号、591,980 条有向依赖边、总计 6,746,996 Tokens** 的真实大型仓库上实测（预算 `tokenBudget = 3000`）：

- **冷启动 2,500 文件 WASM AST 解析 + 依赖图构建**：`5.13 s`（约 `2.05 ms/文件`）
- **热缓存单次 PageRank + AST 脱水查询平均延迟**：**`161.45 ms`**

| 真实代码库查询任务 | 涉及源文件原始 Tokens | CtxGraph 压缩后 Tokens | 相比涉及文件节省率 | 焦点完整实现 / 骨架契约 | 热查询延迟 |
| :--- | ---: | ---: | ---: | :---: | ---: |
| `DurableTool Context` | 109,366 | **3,176** | **97.10%** | 5 FULL / 29 SKEL | 193.97 ms |
| `DurableSubagentTools Context` | 113,683 | **3,158** | **97.22%** | 7 FULL / 27 SKEL | 152.60 ms |
| `ClaudeSessionEventHandler json` | 130,301 | **3,135** | **97.59%** | 11 FULL / 25 SKEL | 134.63 ms |
| `ChatController json` | 71,986 | **3,176** | **95.59%** | 9 FULL / 24 SKEL | 164.62 ms |

> 平均节省 **97.03% Token**，在 3,100 余 Tokens 预算内完整保留全部焦点方法源码与上下游类型签名契约！

---

## 三大核心算法模块

1. **7 语言 Tree-sitter WASM AST 骨架脱水引擎 + 方法体算力微画像（`v0.2.0`）**
   - 支持 `Java`、`TypeScript`、`TSX`、`JavaScript`、`Python`、`Go`、`Rust`：提取类、接口、结构体、Trait、方法、函数、顶层大写架构守卫常量、Javadoc/Docstring 与跨符号引用。
   - **静态方法体微画像（Body Micro-Telemetry）**：折叠非焦点方法体时不再变成黑盒，而是静态扫描语法树自动标注算力/副作用标签、循环重数与关键内部调用（例如 `# [AST skeleton: 166L | GPU/DL,file-IO,loops:2 | calls: ...]` vs `CPU/num`），杜绝大模型估错算力开销。
2. **跨文件依赖图个性化 PageRank ($\alpha = 0.85$) + 演进时间轴与配置联动（`v0.2.0`）**
   - **零配置工程抗噪索引**：采用分层优先级广度遍历（Priority-Tiered BFS）与 $O(1)$ 结构探针，自动秒级剪枝任意自定义命名的 Python/Conda 虚拟环境（`pyvenv.cfg`、`conda-meta`、`site-packages`）、大模型权重目录（`*.safetensors`）、实验产物目录与 `.gitignore` 忽略项，并通过 SHA-1 内容哈希自动去重嵌套镜像目录。
   - **连通架构演进时间轴（Temporal Mainline Evolution）**：基于严格区分大小写的 `import / from / use` 作用域门控建图，自动输出仓库活跃时间跨度与最新连通主线脚本（`Latest active connected mainline`），防止大模型将早期历史基线误判为当前主线。
   - **声明式配置浓缩锚点（Declarative Config Grounding）**：自动提取被代码引用的 `configs/*.yaml` / `application.yml` / `*.toml` 核心键值并内联折叠长列表，让大模型直接读取真实生效的默认参数与环境路径。
3. **冲突自消解时序记忆图谱 + 混合 RRF 检索引擎**
   - **架构冲突自动覆写（Auto-Superseding）**：通过架构槽位识别 + 极性反转检测（`允许外键` $\to$ `严禁外键`）+ 开放域非对称词项覆盖率检测（`Quartz` $\to$ `废弃 Quartz 迁移至 XXL-JOB`），自动将旧记忆标记为 `superseded` 并在 `memory_edges` 记录演进血缘。
   - **Reciprocal Rank Fusion ($k=60$) $\times$ 艾宾浩斯时间衰减**：融合驼峰/中文单双字预分词的 SQLite FTS5 `bm25()` 与 `384` 维双语架构概念签名随机投影向量。

---

## 快速上手

```bash
git clone https://github.com/wricke/ctxgraph.git
cd ctxgraph
npm install
npm run build
```

### 挂载到 Antigravity / Claude Code / Cursor (`mcp_config.json`)

```json
{
  "mcpServers": {
    "ctxgraph": {
      "command": "node",
      "args": ["--no-warnings", "/absolute/path/to/ctxgraph/dist/cli.js", "serve"]
    }
  }
}
```

### CLI 命令行使用

```bash
# 对任意真实仓库执行 AST + PageRank 压缩率基准跑分
node --no-warnings dist/cli.js bench /path/to/repo -b 3000

# 按开发任务与 Token 预算提取跨文件无损上下文
node --no-warnings dist/cli.js compress /path/to/repo -q "ReActAgent tool execution" -b 2800

# 单文件语法树骨架脱水
node --no-warnings dist/cli.js skeleton /path/to/LargeService.java

# 记忆写入（自动冲突消解）与混合检索
node --no-warnings dist/cli.js remember "项目主数据库已迁移到 PostgreSQL 16" --scope my-app --category architecture
node --no-warnings dist/cli.js recall "数据库选型" --scope my-app --history
```

---

## 开源协议

[MIT](./LICENSE)
