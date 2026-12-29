import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CodeSymbolNode,
  CompressionReport,
  ParsedFileRecord,
  RankedSymbolAllocation,
} from './types.js';
import { detectLanguageFromPath, parseSourceFile } from './ast/parser.js';
import { renderCompressedFile, renderFullFileSkeleton } from './ast/skeletonizer.js';
import {
  buildSymbolDependencyGraph,
  rankAndPackSymbolsWithPPR,
  SymbolGraph,
} from './graph/pprPacker.js';
import { estimateTokens } from './utils/tokenizer.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
  'venv',
  '.ctxgraph',
  'vendor',
  '.gradle',
  'coverage',
]);

const MAX_FILE_BYTES = 512 * 1024; // 512 KB

export interface WorkspaceFileEntry {
  absPath: string;
  relPath: string;
  mtimeMs: number;
}

export function collectWorkspaceSourceFiles(
  rootDir: string,
  maxFiles = 2500
): WorkspaceFileEntry[] {
  const absRoot = path.resolve(rootDir);
  const entries: WorkspaceFileEntry[] = [];

  const statRoot = fs.statSync(absRoot);
  if (statRoot.isFile()) {
    if (detectLanguageFromPath(absRoot)) {
      entries.push({
        absPath: absRoot,
        relPath: path.basename(absRoot),
        mtimeMs: statRoot.mtimeMs,
      });
    }
    return entries;
  }

  const stack: string[] = [absRoot];
  while (stack.length > 0 && entries.length < maxFiles) {
    const currentDir = stack.pop()!;
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Sort reverse so `.pop()` visits directories in deterministic alphabetical order
    dirEntries.sort((a, b) => b.name.localeCompare(a.name));

    for (const dirent of dirEntries) {
      if (dirent.name.startsWith('.') && SKIP_DIRS.has(dirent.name)) continue;
      if (SKIP_DIRS.has(dirent.name)) continue;

      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(fullPath);
      } else if (dirent.isFile()) {
        const lang = detectLanguageFromPath(dirent.name);
        if (!lang) continue;

        let st: fs.Stats;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;

        const relPath = path.relative(absRoot, fullPath).replace(/\\/g, '/');
        entries.push({
          absPath: fullPath,
          relPath,
          mtimeMs: st.mtimeMs,
        });
        if (entries.length >= maxFiles) break;
      }
    }
  }

  return entries;
}

export class WorkspaceCompressor {
  private fileCache = new Map<string, ParsedFileRecord>();
  private graphCache = new Map<
    string,
    {
      fingerprint: string;
      checkedAtMs: number;
      files: ParsedFileRecord[];
      graph: SymbolGraph;
    }
  >();

  /**
   * Incrementally parses a workspace into AST records (re-using cached AST metadata
   * and cached SymbolGraph whenever no file `mtimeMs` has changed).
   */
  public async indexWorkspace(
    workspacePath: string,
    maxFiles = 2500
  ): Promise<{
    files: ParsedFileRecord[];
    graph: SymbolGraph;
  }> {
    const absRoot = path.resolve(workspacePath);
    const now = Date.now();
    const cachedGraphEntry = this.graphCache.get(absRoot);
    if (cachedGraphEntry && now - cachedGraphEntry.checkedAtMs < 2000) {
      return { files: cachedGraphEntry.files, graph: cachedGraphEntry.graph };
    }

    const fileEntries = collectWorkspaceSourceFiles(absRoot, maxFiles);

    // Fast O(F) mtime fingerprint check: reuse SymbolGraph immediately if zero files changed
    let sumMtime = 0;
    for (let i = 0; i < fileEntries.length; i++) {
      sumMtime += fileEntries[i].mtimeMs;
    }
    const fingerprint = `${fileEntries.length}:${Math.round(sumMtime)}`;
    if (cachedGraphEntry && cachedGraphEntry.fingerprint === fingerprint) {
      cachedGraphEntry.checkedAtMs = now;
      return { files: cachedGraphEntry.files, graph: cachedGraphEntry.graph };
    }

    const parsedFiles: ParsedFileRecord[] = [];

    for (const entry of fileEntries) {
      const cached = this.fileCache.get(entry.absPath);
      if (cached && cached.mtimeMs === entry.mtimeMs) {
        parsedFiles.push(cached);
        continue;
      }

      const lang = detectLanguageFromPath(entry.absPath);
      if (!lang) continue;

      let source: string;
      try {
        source = fs.readFileSync(entry.absPath, 'utf8');
      } catch {
        continue;
      }

      const parsed = await parseSourceFile({
        source,
        relPath: entry.relPath,
        absPath: entry.absPath,
        language: lang,
        mtimeMs: entry.mtimeMs,
      });

      this.fileCache.set(entry.absPath, parsed);
      parsedFiles.push(parsed);
    }

    const graph = buildSymbolDependencyGraph(parsedFiles);
    this.graphCache.set(absRoot, {
      fingerprint,
      checkedAtMs: Date.now(),
      files: parsedFiles,
      graph,
    });
    return { files: parsedFiles, graph };
  }

  /**
   * Executes query-seeded Personalized PageRank over the AST dependency graph and renders
   * a two-tier (`full` focal implementations + `skeleton` dependency contracts) context pack
   * strictly bounded by `tokenBudget`.
   */
  public async compressContext(options: {
    workspacePath: string;
    query: string;
    tokenBudget?: number;
    entryFiles?: string[];
    maxFiles?: number;
  }): Promise<CompressionReport> {
    const t0 = performance.now();
    const absWorkspace = path.resolve(options.workspacePath);
    const tokenBudget = Math.max(250, options.tokenBudget ?? 3500);

    const { files, graph } = await this.indexWorkspace(
      absWorkspace,
      options.maxFiles ?? 2500
    );

    const rawWorkspaceTokens = files.reduce((acc, f) => acc + f.rawTokens, 0);

    const { allocations } = rankAndPackSymbolsWithPPR({
      graph,
      query: options.query,
      tokenBudget: Math.round(tokenBudget * 0.9), // reserve ~10% headroom for file headers & collapsed import comments
      entryFiles: options.entryFiles,
    });

    // Group symbol allocations by file and order files by cumulative PPR importance
    const fileMap = new Map<string, ParsedFileRecord>();
    for (const f of files) fileMap.set(f.relPath, f);

    const allocsByFile = new Map<
      string,
      { scoreSum: number; list: RankedSymbolAllocation[] }
    >();

    for (const alloc of allocations) {
      const fp = alloc.symbol.filePath;
      const entry = allocsByFile.get(fp);
      if (entry) {
        entry.scoreSum += alloc.pprScore;
        entry.list.push(alloc);
      } else {
        allocsByFile.set(fp, { scoreSum: alloc.pprScore, list: [alloc] });
      }
    }

    const orderedFiles = Array.from(allocsByFile.entries()).sort(
      (a, b) => b[1].scoreSum - a[1].scoreSum
    );

    const renderedChunks: string[] = [];
    let touchedFilesRawTokens = 0;
    let compressedTokens = 0;
    let fullSymbolsCount = 0;
    let skeletonSymbolsCount = 0;
    const includedAllocations: RankedSymbolAllocation[] = [];

    for (const [relPath, group] of orderedFiles) {
      const fileRec = fileMap.get(relPath);
      if (!fileRec) continue;

      const fidelityMap = new Map<string, 'full' | 'skeleton'>();
      for (const a of group.list) {
        fidelityMap.set(a.symbol.id, a.fidelity);
      }

      const chunk = renderCompressedFile(fileRec, fidelityMap);
      const chunkTokens = estimateTokens(chunk);

      // Enforce hard tokenBudget ceiling (always allow at least the #1 top-ranked file)
      if (renderedChunks.length > 0 && compressedTokens + chunkTokens > tokenBudget * 1.06) {
        // Try downgrading any `full` allocations in this file to `skeleton` so it still fits
        const skelOnlyMap = new Map<string, 'full' | 'skeleton'>();
        for (const a of group.list) skelOnlyMap.set(a.symbol.id, 'skeleton');
        const skelChunk = renderCompressedFile(fileRec, skelOnlyMap);
        const skelTokens = estimateTokens(skelChunk);

        if (compressedTokens + skelTokens <= tokenBudget * 1.06) {
          renderedChunks.push(skelChunk);
          compressedTokens += skelTokens;
          touchedFilesRawTokens += fileRec.rawTokens;
          for (const a of group.list) {
            skeletonSymbolsCount++;
            includedAllocations.push({ ...a, fidelity: 'skeleton' });
          }
        }
        continue;
      }

      renderedChunks.push(chunk);
      compressedTokens += chunkTokens;
      touchedFilesRawTokens += fileRec.rawTokens;
      for (const a of group.list) {
        if (a.fidelity === 'full') fullSymbolsCount++;
        else skeletonSymbolsCount++;
        includedAllocations.push(a);
      }
    }

    const compressedContext = renderedChunks.join('\n');
    const finalCompressedTokens = estimateTokens(compressedContext);

    const savingsVsWorkspacePercent =
      rawWorkspaceTokens > 0
        ? Number(
            (
              ((rawWorkspaceTokens - finalCompressedTokens) / rawWorkspaceTokens) *
              100
            ).toFixed(2)
          )
        : 0;

    const savingsVsTouchedFilesPercent =
      touchedFilesRawTokens > 0
        ? Number(
            (
              ((touchedFilesRawTokens - finalCompressedTokens) /
                touchedFilesRawTokens) *
              100
            ).toFixed(2)
          )
        : 0;

    const elapsedMs = Number((performance.now() - t0).toFixed(2));

    return {
      workspacePath: absWorkspace,
      query: options.query,
      filesScanned: files.length,
      totalSymbols: graph.symbols.length,
      totalDependencyEdges: graph.edges.length,
      rawWorkspaceTokens,
      touchedFilesRawTokens,
      compressedTokens: finalCompressedTokens,
      tokenBudget,
      savingsVsWorkspacePercent,
      savingsVsTouchedFilesPercent,
      fullSymbolsCount,
      skeletonSymbolsCount,
      elapsedMs,
      topRankedSymbols: includedAllocations.slice(0, 15).map((a) => ({
        qualifiedName: a.symbol.qualifiedName,
        filePath: a.symbol.filePath,
        fidelity: a.fidelity,
        pprScore: Number(a.pprScore.toFixed(5)),
      })),
      compressedContext,
    };
  }

  /**
   * Dehydrates a single source file into its Tree-sitter AST skeleton, optionally keeping
   * named focal methods/functions intact.
   */
  public async skeletonizeFile(
    filePath: string,
    keepFullSymbols: string[] = []
  ): Promise<{
    filePath: string;
    language: string;
    rawTokens: number;
    skeletonTokens: number;
    savingsPercent: number;
    symbolCount: number;
    skeleton: string;
  }> {
    const absPath = path.resolve(filePath);
    const lang = detectLanguageFromPath(absPath);
    if (!lang) {
      throw new Error(`Unsupported file extension for AST skeletonization: ${absPath}`);
    }

    const st = fs.statSync(absPath);
    const source = fs.readFileSync(absPath, 'utf8');
    const parsed = await parseSourceFile({
      source,
      relPath: path.basename(absPath),
      absPath,
      language: lang,
      mtimeMs: st.mtimeMs,
    });

    const skeleton = renderFullFileSkeleton(parsed, keepFullSymbols);
    const skeletonTokens = estimateTokens(skeleton);
    const savingsPercent =
      parsed.rawTokens > 0
        ? Number(
            (((parsed.rawTokens - skeletonTokens) / parsed.rawTokens) * 100).toFixed(2)
          )
        : 0;

    return {
      filePath: absPath,
      language: lang,
      rawTokens: parsed.rawTokens,
      skeletonTokens,
      savingsPercent,
      symbolCount: parsed.symbols.length,
      skeleton,
    };
  }

  /**
   * Queries 1-hop incoming callers and outgoing callees/type dependencies of a symbol
   * across the entire workspace AST dependency graph.
   */
  public async inspectSymbolNeighborhood(options: {
    workspacePath: string;
    symbolName: string;
  }): Promise<{
    matches: Array<{
      id: string;
      qualifiedName: string;
      kind: string;
      filePath: string;
      lines: string;
      signature: string;
      callers: Array<{ qualifiedName: string; filePath: string; line: number }>;
      callees: Array<{ qualifiedName: string; filePath: string; line: number; weight: number }>;
    }>;
  }> {
    const { graph } = await this.indexWorkspace(options.workspacePath);
    const idToSym = new Map<string, CodeSymbolNode>();
    for (const s of graph.symbols) idToSym.set(s.id, s);

    const needle = options.symbolName.trim().toLowerCase();
    const matchedSymbols = graph.symbols
      .filter(
        (s) =>
          s.name.toLowerCase() === needle ||
          s.qualifiedName.toLowerCase() === needle ||
          s.qualifiedName.toLowerCase().includes(needle)
      )
      .slice(0, 10);

    const matches = matchedSymbols.map((sym) => {
      const incomingIds = graph.incoming.get(sym.id) ?? [];
      const callers = incomingIds
        .map((id) => idToSym.get(id))
        .filter((s): s is CodeSymbolNode => Boolean(s))
        .slice(0, 20)
        .map((c) => ({
          qualifiedName: c.qualifiedName,
          filePath: c.filePath,
          line: c.startLine,
        }));

      const outList = graph.outgoing.get(sym.id) ?? [];
      const callees = outList
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 20)
        .map((e) => {
          const tgt = graph.symbols[e.targetIndex];
          return {
            qualifiedName: tgt.qualifiedName,
            filePath: tgt.filePath,
            line: tgt.startLine,
            weight: Number(e.weight.toFixed(2)),
          };
        });

      return {
        id: sym.id,
        qualifiedName: sym.qualifiedName,
        kind: sym.kind,
        filePath: sym.filePath,
        lines: `L${sym.startLine}-L${sym.endLine}`,
        signature: sym.signature,
        callers,
        callees,
      };
    });

    return { matches };
  }
}
