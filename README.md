# CtxGraph

[![CI](https://github.com/wricke/ctxgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/wricke/ctxgraph/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Stdio%20Server-7c3aed)](https://modelcontextprotocol.io/)

**Local-First Tree-sitter AST Call-Graph Context Compressor (Personalized PageRank) & Conflict-Resolving Hybrid Memory Graph MCP Server for AI Coding Agents.**

[简体中文文档](./README.zh-CN.md)

---

## Why CtxGraph?

Modern AI coding agents (Claude Code, Cursor, Antigravity, Windsurf, Cline) hit **two universal systems bottlenecks** on real-world repositories:

1. **Context Window Bloat & Quota Burn**: Reading 15–40 related files dumps `70,000–130,000` tokens of unrelated sibling method bodies, repetitive imports, and boilerplate into the prompt—burning token quota and degrading LLM reasoning accuracy (*Lost in the Middle*).
2. **Cross-Session Amnesia & Contradictory Memory Pollution**: Switching sessions or clients loses project conventions, while naive append-only `MEMORY.md` files or pure vector stores return contradictory historical facts together (e.g., returning both *"Use MySQL 8.0"* and *"Migrated to PostgreSQL 16"*).

**CtxGraph** solves both locally with **zero cloud API keys** and **zero C++ native addon compilation headaches** (powered by WebAssembly `web-tree-sitter` + Node's built-in `node:sqlite` FTS5 engine).

```mermaid
flowchart LR
  Q["Task Query / MCP Tool Call"] --> AST["Tree-sitter WASM AST Parser<br/>(Java / TS / TSX / JS / Python / Go / Rust)"]
  AST --> G["Directed Symbol Graph G=(V,E)<br/>+ Inverted IDF Postings"]
  G --> PPR["Personalized PageRank (alpha=0.85)<br/>22 Power Iterations"]
  PPR --> PACK["Two-Tier Budgeted Knapsack<br/>FULL Focal Bodies + SKELETON 1/2-Hop Contracts"]
  Q --> MEM["SQLite WAL + FTS5 BM25 + 384d Vector<br/>Reciprocal Rank Fusion (k=60) + Auto-Superseding"]
```

---

## Real-World Benchmark (`agentscope-java` — 2,500 Files / 6.75M Tokens)

Measured locally on an enterprise Java/TypeScript repository (**2,500 source files**, **23,953 AST symbols**, **591,980 directed dependency edges**, **6,746,996 raw tokens**) with `tokenBudget = 3,000`:

- **Cold Tree-sitter WASM Parse + Graph Build (2,500 files)**: `5.13 s` (`~2.05 ms/file`)
- **Average Warm Personalized PageRank + AST Dehydration Latency**: **`161.45 ms`**

| Focal Engineering Query | Touched Files Raw Tokens | CtxGraph Compressed | Saved vs Touched Files | Fidelity Mix (`FULL` / `SKELETON`) | Warm Latency |
| :--- | ---: | ---: | ---: | :---: | ---: |
| `DurableTool Context` | 109,366 | **3,176** | **97.10%** | 5 FULL / 29 SKEL | 193.97 ms |
| `DurableSubagentTools Context` | 113,683 | **3,158** | **97.22%** | 7 FULL / 27 SKEL | 152.60 ms |
| `ClaudeSessionEventHandler json` | 130,301 | **3,135** | **97.59%** | 11 FULL / 25 SKEL | 134.63 ms |
| `ChatController json` | 71,986 | **3,176** | **95.59%** | 9 FULL / 24 SKEL | 164.62 ms |

> **Average 97.03% token reduction** against raw touched files while retaining 100% verbatim focal implementations and typed 1-hop/2-hop call contracts.

---

## Core Technical Pillars

### 1. Multi-Language Tree-sitter WASM AST Skeletonizer (`v0.2.0` Body Micro-Telemetry)
Supports **`Java`**, **`TypeScript`**, **`TSX`**, **`JavaScript`**, **`Python`**, **`Go`**, and **`Rust`**:
- Extracts classes, records, interfaces, structs, traits, enums, methods, functions, top-level `UPPER_SNAKE_CASE` architectural constants, decorators/annotations, leading Javadocs/docstrings, and outgoing call/type identifier references.
- **Static AST Body Micro-Telemetry (`v0.2.0`)**: Instead of blind `{ /* ... */ }` placeholders that hide computational cost and side effects, CtxGraph statically inspects collapsed syntax subtrees to annotate compute/IO tags, loop counts, and key domain calls in ~10 tokens:
  `... # [AST skeleton: 166L | GPU/DL,file-IO,loops:2 | calls: create_engine, generate_vcd, write_jsonl]` vs `... # [AST skeleton: 12L | CPU/num | calls: fit_platt]`.

### 2. Personalized PageRank ($\alpha = 0.85$) + Temporal Mainline & Declarative Config Grounding
- **Zero-Config Workspace Hygiene**: Priority-tiered Breadth-First Search (BFS) crawler with $O(1)$ structural probes automatically prunes custom-named Python virtualenvs (`pyvenv.cfg`, `conda-meta`, `Lib/site-packages`), HuggingFace/PyTorch weight dumps (`*.safetensors`, `pytorch_model.bin`), `.gitignore` rules, build/output artifacts, and SHA-1 duplicate migration mirrors—guaranteeing `src/` and `scripts/` are never starved.
- **Compiler Import-Scoped Graph & Temporal Mainline Evolution (`v0.2.0`)**: Enforces case-sensitive `import / from / use` scope gates and same-file lexical shadowing, annotates per-file modification dates (`modified: YYYY-MM-DD`), emits a `# [Workspace Evolution Timeline]` header, and boosts recently modified *connected* architecture drivers so LLMs never confuse legacy baselines with the active mainline.
- **Code-Linked Declarative Config Grounding (`v0.2.0`)**: Automatically condenses active YAML/TOML runtime configs (`configs/*.yaml`, `application.yml`, etc.) referenced by code (folding multi-line scalar lists inline) so LLMs see true active defaults and environment paths instead of guessing from code comments.
- Computes IDF-weighted + 384-dim semantic seed vector $\mathbf{p}$ and runs 22 power iterations with dangling-node mass conservation:
  $$\mathbf{r}^{(t+1)} = (1 - \alpha)\mathbf{p} + \alpha \left( \mathbf{W}^\top \mathbf{r}^{(t)} + d^{(t)} \mathbf{p} \right)$$
- Recalls critical **2-hop downstream dependencies even when they share zero lexical overlap** with the user's query, then upgrades top focal leaf nodes to `FULL` fidelity inside `tokenBudget`.

### 3. Conflict-Resolving Temporal Memory Graph + Hybrid RRF Search
- Backed by Node's built-in `node:sqlite` (`WAL` mode + `FTS5` `bm25()`) with CamelCase + CJK unigram/bigram pre-tokenization and deterministic `384-dim` L2-normalized Signed Random Projection bilingual concept embeddings.
- **Automatic Conflict Superseding**: Detects architectural slot migrations (`MySQL 8.0` $\to$ `PostgreSQL 16`), polarity reversals (`allow physical foreign keys` $\to$ `forbid physical foreign keys`), and open-domain deprecation statements (`Quartz` $\to$ `XXL-JOB`), automatically marking outdated facts `superseded` and linking provenance in `memory_edges`.
- **Reciprocal Rank Fusion ($k = 60$) $\times$ Ebbinghaus Decay**: Combines BM25 lexical precision with semantic vector recall, weighted by importance and category-specific exponential decay.

---

## Quick Start

### Install & Build from Source

```bash
git clone https://github.com/wricke/ctxgraph.git
cd ctxgraph
npm install
npm run build
```

### Mount as an MCP Server (Claude Code / Cursor / Antigravity / Windsurf)

Add `ctxgraph` to your `mcp_config.json` or `claude_desktop_config.json`:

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

### Exposed MCP Tools (7 Tools)

| Tool | Description |
| :--- | :--- |
| `ctx_compress_context` | Query-seeded AST + Personalized PageRank multi-file context compression under `tokenBudget`. |
| `ctx_file_skeleton` | Single-file Tree-sitter AST skeleton dehydration (~80%–90% token savings) with selective `keepFullSymbols`. |
| `ctx_symbol_graph` | Cross-file incoming caller & outgoing callee/type impact analysis before refactoring. |
| `mem_remember` | Stores durable project conventions, architectural decisions, preferences, or bugfixes with auto-superseding. |
| `mem_recall` | Hybrid SQLite FTS5 BM25 + 384-dim Semantic Vector RRF + Ebbinghaus temporal decay recall. |
| `mem_forget` | Archives an obsolete memory node by ID. |
| `mem_status` | Returns active, superseded, and archived memory graph counts & edge telemetry. |

### CLI Commands

```bash
# 1. Benchmark AST + PageRank compression on any local repository
node --no-warnings dist/cli.js bench /path/to/your-repo -b 3000

# 2. Extract budgeted multi-file context for a feature or bugfix
node --no-warnings dist/cli.js compress /path/to/your-repo -q "OrderService payment retry timeout" -b 2800

# 3. Dehydrate a single large file into its AST skeleton
node --no-warnings dist/cli.js skeleton /path/to/LargeService.java --keep executeCheckout

# 4. Store & recall conflict-free architectural memories
node --no-warnings dist/cli.js remember "Primary DB migrated from MySQL 8 to PostgreSQL 16" --scope my-app --category architecture
node --no-warnings dist/cli.js recall "database engine choice" --scope my-app --history
```

---

## License

[MIT](./LICENSE)
