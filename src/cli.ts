#!/usr/bin/env node
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { WorkspaceCompressor } from './compressor.js';
import { MemoryGraphDB } from './memory/memoryGraph.js';
import { resolveDefaultDbPath, startStdioMcpServer } from './mcp/server.js';
import { MemoryCategory } from './types.js';

function parseFlag(args: string[], flags: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i]) && i + 1 < args.length) {
      return args[i + 1];
    }
  }
  return undefined;
}

function hasBooleanFlag(args: string[], flags: string[]): boolean {
  return args.some((a) => flags.includes(a));
}

function printHelp(): void {
  console.log(`
CtxGraph v0.1.1 — AST Call-Graph Context Compressor (PPR) & Conflict-Resolving Memory Graph MCP

Usage:
  ctxgraph serve [--db <sqlitePath>]
      Start stdio MCP server for Claude Code, Cursor, Antigravity, Windsurf, etc.

  ctxgraph compress <workspaceDir> -q "<query>" [-b <tokenBudget>] [--json]
      Run Tree-sitter AST + Personalized PageRank context compression under a strict token budget.

  ctxgraph skeleton <filePath> [--keep sym1,sym2]
      Dehydrate a single source file into its AST skeleton (~80%-90% token savings).

  ctxgraph graph <workspaceDir> -s "<symbolName>"
      Inspect incoming callers and outgoing callees/types for a symbol across the workspace.

  ctxgraph remember "<fact>" [--scope <project>] [--category <cat>] [--subject <slot>] [--db <path>]
      Store an architectural fact with automatic slot conflict detection & superseding.

  ctxgraph recall "<query>" [--scope <project>] [--history] [--db <path>]
      Recall active memories via Hybrid FTS5 BM25 + 384-dim Semantic Vector RRF.

  ctxgraph bench <workspaceDir> [-b <tokenBudget>]
      Run a multi-query quantitative AST + PageRank compression benchmark on a real repository.
`);
}

async function runBenchmark(workspaceDir: string, tokenBudget: number): Promise<void> {
  const absDir = path.resolve(workspaceDir);
  const compressor = new WorkspaceCompressor();

  console.log(`\n[CtxGraph Benchmark] Indexing AST & Dependency Graph for: ${absDir} ...`);
  const tIndex0 = performance.now();
  const { files, graph } = await compressor.indexWorkspace(absDir);
  const indexMs = Number((performance.now() - tIndex0).toFixed(1));
  const rawWorkspaceTokens = files.reduce((s, f) => s + f.rawTokens, 0);

  if (files.length === 0 || graph.symbols.length === 0) {
    console.error(`No supported source files found in ${absDir}`);
    process.exit(1);
  }

  // Pick 4 high-degree focal architectural queries directly from the repo's real symbol graph
  // so the benchmark works deterministically on ANY Java / TS / Python / Go / Rust codebase!
  const degreeScored = graph.symbols
    .map((sym) => {
      const outDeg = (graph.outgoing.get(sym.id) ?? []).length;
      const inDeg = (graph.incoming.get(sym.id) ?? []).length;
      return { sym, deg: outDeg + inDeg * 1.5 };
    })
    .filter(
      (x) =>
        (x.sym.kind === 'method' || x.sym.kind === 'function' || x.sym.kind === 'class') &&
        x.sym.name.length >= 4 &&
        !/test/i.test(x.sym.filePath)
    )
    .sort((a, b) => b.deg - a.deg);

  const chosenQueries: string[] = [];
  const seenFiles = new Set<string>();
  for (const item of degreeScored) {
    if (seenFiles.has(item.sym.filePath)) continue;
    seenFiles.add(item.sym.filePath);
    chosenQueries.push(`${item.sym.qualifiedName.replace(/\./g, ' ')}`);
    if (chosenQueries.length >= 4) break;
  }

  console.log(`- Cold Tree-sitter WASM Parse + Graph Build: ${indexMs} ms`);
  console.log(
    `- Scanned Files: ${files.length} | AST Symbols: ${graph.symbols.length} | Directed Dependency Edges: ${graph.edges.length}`
  );
  console.log(`- Total Raw Workspace Tokens: ${rawWorkspaceTokens.toLocaleString()} tokens`);
  console.log(`- Target Context Budget per Query: ${tokenBudget.toLocaleString()} tokens\n`);

  console.log(
    `| Query (Auto-Sampled Focal Task) | Touched Files Raw | Compressed Tokens | Saved vs Touched | Saved vs Repo | Full / Skel | Warm Latency |`
  );
  console.log(
    `| :--- | ---: | ---: | ---: | ---: | :---: | ---: |`
  );

  let sumTouched = 0;
  let sumCompressed = 0;
  let sumLatency = 0;

  for (const q of chosenQueries) {
    const rep = await compressor.compressContext({
      workspacePath: absDir,
      query: q,
      tokenBudget,
    });
    sumTouched += rep.touchedFilesRawTokens;
    sumCompressed += rep.compressedTokens;
    sumLatency += rep.elapsedMs;

    const shortQ = q.length > 34 ? `${q.slice(0, 31)}...` : q;
    console.log(
      `| \`${shortQ}\` | ${rep.touchedFilesRawTokens.toLocaleString()} | **${rep.compressedTokens.toLocaleString()}** | **${rep.savingsVsTouchedFilesPercent}%** | **${rep.savingsVsWorkspacePercent}%** | ${rep.fullSymbolsCount}F / ${rep.skeletonSymbolsCount}S | ${rep.elapsedMs} ms |`
    );
  }

  const avgSavedTouched =
    sumTouched > 0
      ? (((sumTouched - sumCompressed) / sumTouched) * 100).toFixed(2)
      : '0.00';
  const avgSavedRepo =
    rawWorkspaceTokens > 0
      ? (
          ((rawWorkspaceTokens - sumCompressed / Math.max(1, chosenQueries.length)) /
            rawWorkspaceTokens) *
          100
        ).toFixed(2)
      : '0.00';
  const avgWarmMs = (sumLatency / Math.max(1, chosenQueries.length)).toFixed(2);

  console.log(
    `\nSummary: Average **${avgSavedTouched}%** token reduction vs raw touched files (**${avgSavedRepo}%** vs full repo), warm PPR query latency **${avgWarmMs} ms**.\n`
  );
}

async function main(): Promise<void> {
  const [, , subcmd, ...rest] = process.argv;

  if (!subcmd || subcmd === '--help' || subcmd === '-h' || subcmd === 'help') {
    printHelp();
    return;
  }

  if (subcmd === 'serve') {
    const dbPath = parseFlag(rest, ['--db']);
    await startStdioMcpServer({ dbPath });
    return;
  }

  if (subcmd === 'compress') {
    const workspaceDir = rest[0] && !rest[0].startsWith('-') ? rest[0] : '.';
    const query = parseFlag(rest, ['-q', '--query']);
    if (!query) {
      console.error('Error: missing required query flag `-q "<query>"`');
      process.exit(1);
    }
    const budgetStr = parseFlag(rest, ['-b', '--budget']);
    const tokenBudget = budgetStr ? Number(budgetStr) : 3500;
    const asJson = hasBooleanFlag(rest, ['--json']);

    const compressor = new WorkspaceCompressor();
    const report = await compressor.compressContext({
      workspacePath: workspaceDir,
      query,
      tokenBudget,
    });

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `// [CtxGraph] Scanned ${report.filesScanned} files (${report.totalSymbols} symbols, ${report.totalDependencyEdges} edges) in ${report.elapsedMs} ms`
      );
      console.log(
        `// [CtxGraph] Tokens: ${report.compressedTokens} / budget ${report.tokenBudget} (Saved ${report.savingsVsTouchedFilesPercent}% vs touched files [${report.touchedFilesRawTokens}], ${report.savingsVsWorkspacePercent}% vs workspace [${report.rawWorkspaceTokens}])`
      );
      console.log(
        `// [CtxGraph] Fidelity: ${report.fullSymbolsCount} FULL focal bodies + ${report.skeletonSymbolsCount} SKELETON dependency contracts\n`
      );
      console.log(report.compressedContext);
    }
    return;
  }

  if (subcmd === 'skeleton') {
    const targetFile = rest[0];
    if (!targetFile) {
      console.error('Error: missing `<filePath>` argument');
      process.exit(1);
    }
    const keepRaw = parseFlag(rest, ['--keep', '-k']);
    const keepList = keepRaw ? keepRaw.split(',').map((s) => s.trim()) : [];
    const compressor = new WorkspaceCompressor();
    const res = await compressor.skeletonizeFile(targetFile, keepList);
    console.log(
      `// [CtxGraph Skeleton] ${res.rawTokens} -> ${res.skeletonTokens} tokens (${res.savingsPercent}% saved, ${res.symbolCount} symbols)\n`
    );
    console.log(res.skeleton);
    return;
  }

  if (subcmd === 'graph') {
    const workspaceDir = rest[0] && !rest[0].startsWith('-') ? rest[0] : '.';
    const symbolName = parseFlag(rest, ['-s', '--symbol']);
    if (!symbolName) {
      console.error('Error: missing `-s "<symbolName>"`');
      process.exit(1);
    }
    const compressor = new WorkspaceCompressor();
    const res = await compressor.inspectSymbolNeighborhood({
      workspacePath: workspaceDir,
      symbolName,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (subcmd === 'remember') {
    const content = rest[0];
    if (!content || content.startsWith('-')) {
      console.error('Error: usage `ctxgraph remember "<fact>" [--scope <s>] [--category <c>]`');
      process.exit(1);
    }
    const dbPath = resolveDefaultDbPath(parseFlag(rest, ['--db']));
    const scope = parseFlag(rest, ['--scope']);
    const category = parseFlag(rest, ['--category']) as MemoryCategory | undefined;
    const subject = parseFlag(rest, ['--subject']);
    const objectValue = parseFlag(rest, ['--value']);

    const db = new MemoryGraphDB(dbPath);
    try {
      const res = db.remember({ content, scope, category, subject, objectValue });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (subcmd === 'recall') {
    const query = rest[0];
    if (!query || query.startsWith('-')) {
      console.error('Error: usage `ctxgraph recall "<query>" [--scope <s>] [--history]`');
      process.exit(1);
    }
    const dbPath = resolveDefaultDbPath(parseFlag(rest, ['--db']));
    const scope = parseFlag(rest, ['--scope']);
    const includeHistory = hasBooleanFlag(rest, ['--history']);

    const db = new MemoryGraphDB(dbPath);
    try {
      const hits = db.recall({ query, scope, includeHistory });
      console.log(JSON.stringify({ count: hits.length, hits }, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (subcmd === 'bench') {
    const workspaceDir = rest[0] && !rest[0].startsWith('-') ? rest[0] : '.';
    const budgetStr = parseFlag(rest, ['-b', '--budget']);
    const tokenBudget = budgetStr ? Number(budgetStr) : 3000;
    await runBenchmark(workspaceDir, tokenBudget);
    return;
  }

  console.error(`Unknown subcommand: ${subcmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('[CtxGraph Error]', err instanceof Error ? err.message : err);
  process.exit(1);
});
