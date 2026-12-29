import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { WorkspaceCompressor } from '../compressor.js';
import { MemoryGraphDB } from '../memory/memoryGraph.js';

export function resolveDefaultDbPath(customPath?: string): string {
  if (customPath && customPath.trim()) {
    if (customPath.trim() === ':memory:') return ':memory:';
    return path.resolve(customPath);
  }
  if (process.env.CTXGRAPH_DB_PATH) {
    if (process.env.CTXGRAPH_DB_PATH.trim() === ':memory:') return ':memory:';
    return path.resolve(process.env.CTXGRAPH_DB_PATH);
  }
  return path.join(os.homedir(), '.ctxgraph', 'memory.sqlite');
}

export function createCtxGraphServer(options?: { dbPath?: string }): {
  server: McpServer;
  compressor: WorkspaceCompressor;
  memoryDb: MemoryGraphDB;
} {
  const dbPath = resolveDefaultDbPath(options?.dbPath);
  const memoryDb = new MemoryGraphDB(dbPath);
  const compressor = new WorkspaceCompressor();

  const server = new McpServer({
    name: 'ctxgraph',
    version: '0.1.0',
  });

  // 1. AST + Personalized PageRank Multi-File Context Compression
  server.registerTool(
    'ctx_compress_context',
    {
      title: 'AST + PageRank Lossless Context Compressor',
      description:
        'Builds a multi-language Tree-sitter AST call/type dependency graph for a workspace, runs query-seeded Personalized PageRank, and packs full focal implementations + 1-hop/2-hop AST dependency signatures strictly inside tokenBudget (typically saving 70%-95% tokens vs raw files).',
      inputSchema: {
        workspacePath: z
          .string()
          .describe('Absolute path to the repository or subdirectory to analyze'),
        query: z
          .string()
          .describe('Task, bug description, or symbol query to focus PageRank around'),
        tokenBudget: z
          .number()
          .int()
          .min(250)
          .max(32000)
          .optional()
          .describe('Maximum BPE token budget for the packed context (default: 3500)'),
        entryFiles: z
          .array(z.string())
          .optional()
          .describe('Optional relative file paths known to be primary entry points'),
      },
    },
    async ({ workspacePath, query, tokenBudget, entryFiles }) => {
      const report = await compressor.compressContext({
        workspacePath,
        query,
        tokenBudget,
        entryFiles,
      });

      const header = [
        `# CtxGraph AST+PPR Context Pack`,
        `- Workspace: ${report.workspacePath} (${report.filesScanned} files, ${report.totalSymbols} symbols, ${report.totalDependencyEdges} AST edges)`,
        `- Token Compression: ${report.compressedTokens} tokens (vs ${report.touchedFilesRawTokens} touched-files raw [${report.savingsVsTouchedFilesPercent}% saved], vs ${report.rawWorkspaceTokens} workspace raw [${report.savingsVsWorkspacePercent}% saved])`,
        `- Allocation: ${report.fullSymbolsCount} FULL focal symbols + ${report.skeletonSymbolsCount} SKELETON dependency contracts in ${report.elapsedMs} ms`,
        ``,
      ].join('\n');

      return {
        content: [
          {
            type: 'text',
            text: `${header}${report.compressedContext}`,
          },
        ],
      };
    }
  );

  // 2. Single-File AST Skeleton Dehydrator
  server.registerTool(
    'ctx_file_skeleton',
    {
      title: 'Single-File Tree-sitter AST Skeletonizer',
      description:
        'Parses a large source file (Java, TypeScript, TSX, JS, Python, Go, Rust) and strips method implementation bodies while preserving 100% of imports summary, docstrings, class/interface hierarchies, and typed signatures (~80%-90% token reduction).',
      inputSchema: {
        filePath: z.string().describe('Absolute path to the source file'),
        keepFullSymbols: z
          .array(z.string())
          .optional()
          .describe('Optional method/function names whose full implementation body should be preserved'),
      },
    },
    async ({ filePath, keepFullSymbols }) => {
      const res = await compressor.skeletonizeFile(filePath, keepFullSymbols ?? []);
      const meta = `// [CtxGraph Skeleton] ${res.rawTokens} -> ${res.skeletonTokens} tokens (${res.savingsPercent}% saved across ${res.symbolCount} AST symbols)\n`;
      return {
        content: [{ type: 'text', text: `${meta}${res.skeleton}` }],
      };
    }
  );

  // 3. Cross-File Symbol Caller/Callee Graph Explorer
  server.registerTool(
    'ctx_symbol_graph',
    {
      title: 'AST Symbol Caller & Callee Dependency Explorer',
      description:
        'Finds incoming callers and outgoing callee/type dependencies for any class, interface, method, or function across the workspace AST graph before refactoring.',
      inputSchema: {
        workspacePath: z.string().describe('Absolute path to workspace directory'),
        symbolName: z.string().describe('Symbol name or qualified Class.method name'),
      },
    },
    async ({ workspacePath, symbolName }) => {
      const res = await compressor.inspectSymbolNeighborhood({
        workspacePath,
        symbolName,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  // 4. Conflict-Resolving Durable Memory Write
  server.registerTool(
    'mem_remember',
    {
      title: 'Store Architectural Fact with Automatic Conflict Superseding',
      description:
        'Persists a durable project convention, architectural decision, user preference, or bugfix lesson in the local SQLite Memory Graph. Automatically detects and supersedes contradictory older memories on the same architectural slot.',
      inputSchema: {
        content: z.string().describe('Clear, self-contained architectural rule, decision, or preference'),
        category: z
          .enum(['architecture', 'convention', 'decision', 'bugfix', 'preference'])
          .optional()
          .describe('Memory category (controls Ebbinghaus temporal decay rate)'),
        scope: z
          .string()
          .optional()
          .describe('Project scope identifier (e.g. repo name or "global", default: "global")'),
        subject: z
          .string()
          .optional()
          .describe('Optional canonical slot key (e.g. "database.engine", "auth.strategy"); auto-inferred if omitted'),
        objectValue: z
          .string()
          .optional()
          .describe('Optional canonical value for slot conflict checks (e.g. "PostgreSQL 16")'),
        importance: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('Importance weight from 1 to 5 (default: 3)'),
      },
    },
    async (args) => {
      const result = memoryDb.remember(args);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                stored: result.node,
                autoSupersededCount: result.supersededNodes.length,
                supersededOldFacts: result.supersededNodes.map((n) => ({
                  id: n.id,
                  subject: n.subject,
                  oldContent: n.content,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 5. Hybrid BM25 + Semantic Vector RRF Memory Recall
  server.registerTool(
    'mem_recall',
    {
      title: 'Hybrid FTS5 BM25 + Semantic Vector RRF Memory Recall',
      description:
        'Recalls active, conflict-free memories across sessions using SQLite FTS5 BM25 (with CamelCase & CJK bigram pre-tokenization) fused with 384-dim semantic vector cosine similarity via Reciprocal Rank Fusion (RRF) and temporal decay.',
      inputSchema: {
        query: z.string().describe('Natural language or code identifier query (supports English + Chinese)'),
        scope: z
          .string()
          .optional()
          .describe('Project scope filter (automatically includes "global" memories as well)'),
        limit: z.number().int().min(1).max(30).optional().describe('Max hits to return (default: 8)'),
        includeHistory: z
          .boolean()
          .optional()
          .describe('Include superseded historical decisions linked via memory_edges'),
      },
    },
    async ({ query, scope, limit, includeHistory }) => {
      const hits = memoryDb.recall({ query, scope, limit, includeHistory });
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: hits.length, hits }, null, 2) }],
      };
    }
  );

  // 6. Forget / Archive Memory
  server.registerTool(
    'mem_forget',
    {
      title: 'Archive Obsolete Memory Node',
      description: 'Marks a specific memory ID as archived and removes it from active recall.',
      inputSchema: {
        id: z.string().describe('Memory ID (e.g. mem_a1b2c3d4e5f6)'),
      },
    },
    async ({ id }) => {
      const archived = memoryDb.forget(id);
      return {
        content: [{ type: 'text', text: JSON.stringify({ id, archived }) }],
      };
    }
  );

  // 7. Memory Graph Status
  server.registerTool(
    'mem_status',
    {
      title: 'Memory Graph Telemetry & Status',
      description: 'Returns active, superseded, and archived node counts and superseding graph edge statistics.',
      inputSchema: {
        scope: z.string().optional().describe('Optional scope filter'),
      },
    },
    async ({ scope }) => {
      const stats = memoryDb.stats(scope);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ dbPath, ...stats }, null, 2),
          },
        ],
      };
    }
  );

  return { server, compressor, memoryDb };
}

export async function startStdioMcpServer(options?: { dbPath?: string }): Promise<void> {
  const { server } = createCtxGraphServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
