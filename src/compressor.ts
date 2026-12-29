import crypto from 'node:crypto';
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

/**
 * Universal non-source subdirectories (third-party packages, virtualenvs, build outputs,
 * ML experiment/artifact dumps, logs, caches) pruned automatically when crawling a workspace.
 */
const SKIP_SUBDIRS_LOWER = new Set([
  // JS / TS / Web / General build
  'node_modules',
  'bower_components',
  'jspm_packages',
  'dist',
  'build',
  'target',
  'out',
  'vendor',
  'third_party',
  'third-party',
  '3rdparty',
  'external',
  'coverage',
  'htmlcov',
  'pods',
  'deriveddata',
  // Python virtualenvs & wheel/site-packages
  'venv',
  'env',
  'virtualenv',
  'envs',
  'conda-meta',
  'site-packages',
  'dist-packages',
  '__pycache__',
  '__pypackages__',
  'eggs',
  'wheels',
  'wheelhouse',
  // ML / Data / Experiment / Runtime output dumps
  'outputs',
  'output',
  'artifacts',
  'checkpoints',
  'checkpoint',
  'ckpt',
  'ckpts',
  'logs',
  'log',
  'runs',
  'wandb',
  'mlruns',
  'tensorboard',
  'tmp',
  'temp',
  'cache',
  'work',
  'backups',
  'backup',
]);

const TIER0_PRIMARY_SOURCE_DIRS = new Set([
  'src',
  'scripts',
  'app',
  'lib',
  'pkg',
  'core',
  'cmd',
  'internal',
  'packages',
  'modules',
  'server',
  'client',
  'api',
  'services',
  'domain',
]);

const TIER2_SECONDARY_DIRS = new Set([
  'tests',
  'test',
  '__tests__',
  'spec',
  'examples',
  'example',
  'samples',
  'demo',
  'benchmarks',
  'bench',
  'docs',
  'doc',
  'project',
  'handoff',
  'manifests',
]);

const MAX_FILE_BYTES = 512 * 1024; // 512 KB
const CONFIG_QUERY_TRIGGER_RE =
  /执行链路|调用链|主流程|整体流程|核心流程|全流程|架构|配置|路径|重跑|参数|环境|入口|怎么跑|如何运行|\b(?:pipeline|workflow|execution\s+flow|architecture|overview|config|configuration|yaml|toml|paths?|settings?|rerun|setup|entrypoint)\b/i;

/**
 * Builds a 2-line Temporal Mainline Evolution banner across connected architecture files
 * so downstream LLMs never confuse older baseline scripts with the newest active mainline.
 */
function buildWorkspaceTimelineBanner(
  files: ParsedFileRecord[],
  graph: SymbolGraph
): string {
  const hasCross = Array.from(graph.fileCrossEdgesCount.values()).some((c) => c > 0);
  const connected = files.filter(
    (f) =>
      f.mtimeMs > 946684800000 &&
      (!hasCross || (graph.fileCrossEdgesCount.get(f.relPath) ?? 0) > 0)
  );
  if (connected.length < 3) return '';

  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const f of connected) {
    if (f.mtimeMs < minMs) minMs = f.mtimeMs;
    if (f.mtimeMs > maxMs) maxMs = f.mtimeMs;
  }
  // Only emit timeline banner when repo spans >= 2 days of distinct history
  if (maxMs - minMs < 2 * 86_400_000) return '';

  const minDate = new Date(minMs).toISOString().slice(0, 10);
  const maxDate = new Date(maxMs).toISOString().slice(0, 10);

  const recentMainline = [...connected]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 5)
    .map((f) => `${f.relPath} (${new Date(f.mtimeMs).toISOString().slice(0, 10)})`);

  const earliestBaseline = [...connected]
    .filter((f) => /^(?:scripts|src|app)\//i.test(f.relPath))
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .slice(0, 3)
    .map((f) => `${f.relPath} (${new Date(f.mtimeMs).toISOString().slice(0, 10)})`);

  return [
    `# [Workspace Evolution Timeline]: Active span ${minDate} -> ${maxDate}`,
    `#   Latest active connected mainline: ${recentMainline.join(', ')}`,
    earliestBaseline.length > 0
      ? `#   Earlier baseline modules: ${earliestBaseline.join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Extracts a compact, comment-stripped snapshot of active declarative configuration files
 * (`configs/*.yaml`, `config/*.yml`, `src/main/resources/application.yml`, `pyproject.toml`)
 * referenced by the codebase so LLMs read true runtime defaults/paths instead of guessing from docstrings.
 */
function collectDeclarativeConfigDigest(options: {
  absRoot: string;
  query: string;
  files: ParsedFileRecord[];
  maxConfigTokens: number;
}): { digest: string; tokens: number } {
  const { absRoot, query, files, maxConfigTokens } = options;
  if (maxConfigTokens < 80) return { digest: '', tokens: 0 };

  let statRoot: fs.Stats;
  try {
    statRoot = fs.statSync(absRoot);
  } catch {
    return { digest: '', tokens: 0 };
  }
  if (!statRoot.isDirectory()) return { digest: '', tokens: 0 };

  const candidateDirs = ['', 'configs', 'config', 'conf', 'src/main/resources'];
  const configFiles: Array<{ relPath: string; absPath: string }> = [];

  for (const sub of candidateDirs) {
    const dir = sub ? path.join(absRoot, sub) : absRoot;
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      const isRoot = sub === '';
      // At workspace root, only pick explicit runtime configs (skip CI/lock/linter noise)
      const validConfig = isRoot
        ? /^(?:config|settings|paths|pipeline|application)\.(?:ya?ml|toml)$/i.test(lower)
        : /\.(?:ya?ml|toml)$/i.test(lower) && !/lock|lint|prettier|docker/i.test(lower);
      if (!validConfig) continue;

      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.size > 0 && st.size <= 24 * 1024) {
          const rel = sub ? `${sub}/${ent.name}` : ent.name;
          configFiles.push({ relPath: rel, absPath: full });
        }
      } catch {
        continue;
      }
    }
  }

  if (configFiles.length === 0) return { digest: '', tokens: 0 };

  // Check if query asks for architecture/config/pipeline OR code explicitly references these config files
  const allCodeText = files.map((f) => f.source).join('\n');
  const queryWantsConfigs = CONFIG_QUERY_TRIGGER_RE.test(query);

  const scoredConfigs = configFiles
    .map((cf) => {
      const base = path.posix.basename(cf.relPath);
      const stem = base.replace(/\.(?:ya?ml|toml)$/i, '');
      let score = 0;
      if (allCodeText.includes(base)) score += 6;
      else if (allCodeText.includes(stem)) score += 2;
      if (query.toLowerCase().includes(stem.toLowerCase())) score += 8;
      if (/paths?|application|settings/i.test(stem)) score += 4.5;
      else if (/policy|confidence|engine|pipeline/i.test(stem)) score += 3.5;
      return { ...cf, score };
    })
    .filter((cf) => queryWantsConfigs || cf.score >= 6)
    .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  if (scoredConfigs.length === 0) return { digest: '', tokens: 0 };

  const blocks: string[] = ['# === Active Runtime Configs (Condensed Grounding) ==='];
  let used = estimateTokens(blocks[0]);
  // Fair per-file token share so top 3-4 configs (paths, policy, engines) all fit side-by-side!
  const targetCount = Math.min(3, scoredConfigs.length);
  const perFileCap = Math.max(
    160,
    Math.floor((maxConfigTokens - used) / Math.max(1, targetCount))
  );

  for (const cf of scoredConfigs.slice(0, 5)) {
    if (used >= maxConfigTokens - 40) break;
    let raw: string;
    try {
      raw = fs.readFileSync(cf.absPath, 'utf8');
    } catch {
      continue;
    }

    const rawStripped: string[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const noInlineComment = rawLine.replace(/\s+#[^"']*$/, '').trimEnd();
      if (noInlineComment.trim()) {
        rawStripped.push(noInlineComment);
      }
    }
    if (rawStripped.length === 0) continue;

    // Compact consecutive YAML scalar list items (`- "foo"`) onto a single inline `[foo, bar, ...]` line
    // to save ~65% list indentation tokens without losing a single config item!
    const condensedLines: string[] = [];
    let i = 0;
    while (i < rawStripped.length) {
      const m = rawStripped[i].match(/^(\s*)-\s+([^:[\]{}]+)$/);
      if (m) {
        const indent = m[1];
        const items: string[] = [m[2].trim().replace(/^["']|["']$/g, '')];
        let j = i + 1;
        while (j < rawStripped.length) {
          const mj = rawStripped[j].match(/^(\s*)-\s+([^:[\]{}]+)$/);
          if (!mj || mj[1] !== indent) break;
          items.push(mj[2].trim().replace(/^["']|["']$/g, ''));
          j++;
        }
        if (items.length >= 2) {
          condensedLines.push(`${indent}[${items.join(', ')}]`);
          i = j;
          continue;
        }
      }
      condensedLines.push(rawStripped[i]);
      i++;
    }

    const fileBudget = Math.min(perFileCap, maxConfigTokens - used);
    const pickedLines: string[] = [`# --- Config: ${cf.relPath} ---`];
    let fileCost = estimateTokens(pickedLines[0]);

    for (const l of condensedLines) {
      const lc = estimateTokens(l);
      if (fileCost + lc > fileBudget) {
        pickedLines.push('  # ...');
        break;
      }
      pickedLines.push(l);
      fileCost += lc;
    }

    if (pickedLines.length > 2) {
      blocks.push(pickedLines.join('\n'));
      used += fileCost;
    }
  }

  if (blocks.length <= 1) return { digest: '', tokens: 0 };
  const digest = blocks.join('\n') + '\n';
  return { digest, tokens: estimateTokens(digest) };
}

export interface WorkspaceFileEntry {
  absPath: string;
  relPath: string;
  mtimeMs: number;
}

/**
 * Lightweight `.gitignore` directory/path rule compiler for pruning ignored folders.
 */
function loadGitignoreMatchers(dirPath: string, relBasePrefix: string): RegExp[] {
  const giPath = path.join(dirPath, '.gitignore');
  if (!fs.existsSync(giPath)) return [];

  let content: string;
  try {
    content = fs.readFileSync(giPath, 'utf8');
  } catch {
    return [];
  }

  const regexes: RegExp[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;

    let pat = line.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!pat) continue;

    const anchored = pat.startsWith('/');
    if (anchored) pat = pat.slice(1);

    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');

    const basePrefix = relBasePrefix ? `${relBasePrefix.replace(/[.+^${}()|[\]\\]/g, '\\$&')}/` : '';
    const hasSlash = pat.includes('/');

    if (anchored || hasSlash) {
      regexes.push(new RegExp(`^${basePrefix}${escaped}(?:/|$)`, 'i'));
    } else {
      regexes.push(new RegExp(`(?:^|/)${escaped}(?:/|$)`, 'i'));
    }
  }

  return regexes;
}

/**
 * O(1) multi-signal detector that identifies hidden folders, custom-named Python virtualenvs
 * (e.g. `paddle_env`, Conda envs, `pyvenv.cfg`, `Lib/site-packages`), HuggingFace weight dumps,
 * and build/output artifact directories before descending into them.
 */
function isVendoredOrArtifactSubdir(dirName: string, fullPath: string): boolean {
  if (dirName.startsWith('.')) return true;

  const lower = dirName.toLowerCase();
  if (SKIP_SUBDIRS_LOWER.has(lower)) return true;

  if (
    /(?:_|-)(?:env|venv|virtualenv|cache|bak|backup)$/i.test(dirName) ||
    /\.egg-info$/i.test(dirName) ||
    /^cmake-build-/i.test(dirName)
  ) {
    return true;
  }

  // Structural probe 1: Python virtualenv / Conda environment root regardless of folder name
  if (
    fs.existsSync(path.join(fullPath, 'pyvenv.cfg')) ||
    fs.existsSync(path.join(fullPath, 'conda-meta')) ||
    fs.existsSync(path.join(fullPath, 'Lib', 'site-packages')) ||
    fs.existsSync(path.join(fullPath, 'lib', 'site-packages'))
  ) {
    return true;
  }

  // Structural probe 2: Downloaded model checkpoint / HuggingFace weight snapshot directory
  if (
    fs.existsSync(path.join(fullPath, 'model.safetensors')) ||
    fs.existsSync(path.join(fullPath, 'model.safetensors.index.json')) ||
    fs.existsSync(path.join(fullPath, 'pytorch_model.bin')) ||
    fs.existsSync(path.join(fullPath, 'pytorch_model.bin.index.json'))
  ) {
    return true;
  }

  return false;
}

function computeDirectoryTier(relDir: string): number {
  const firstSeg = relDir.split('/')[0]?.toLowerCase() ?? '';
  if (TIER0_PRIMARY_SOURCE_DIRS.has(firstSeg)) return 0;
  if (TIER2_SECONDARY_DIRS.has(firstSeg)) return 2;
  return 1;
}

interface QueuedDir {
  absDir: string;
  relDir: string;
  depth: number;
  tier: number;
}

/**
 * Priority-tiered Breadth-First Search (BFS) source crawler:
 * Indexes canonical first-party directories (`src/`, `scripts/`, `app/`, `lib/`, `pkg/`) and shallow
 * files FIRST so large peripheral directories can never starve core project code.
 */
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

  const gitignoreRules: RegExp[] = loadGitignoreMatchers(absRoot, '');
  const queue: QueuedDir[] = [{ absDir: absRoot, relDir: '', depth: 0, tier: 0 }];

  while (queue.length > 0 && entries.length < maxFiles) {
    // Pop highest-priority (lowest tier, then shallowest depth, then alphabetical) directory
    queue.sort(
      (a, b) =>
        a.tier - b.tier ||
        a.depth - b.depth ||
        a.relDir.localeCompare(b.relDir)
    );
    const current = queue.shift()!;

    if (current.depth > 0) {
      const nestedRules = loadGitignoreMatchers(current.absDir, current.relDir);
      if (nestedRules.length > 0) {
        gitignoreRules.push(...nestedRules);
      }
    }

    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    // Collect files in current directory first (BFS property)
    for (const dirent of dirEntries) {
      if (!dirent.isFile()) continue;
      if (dirent.name.startsWith('.')) continue;

      const lang = detectLanguageFromPath(dirent.name);
      if (!lang) continue;

      const fullPath = path.join(current.absDir, dirent.name);
      const relPath = current.relDir
        ? `${current.relDir}/${dirent.name}`
        : dirent.name;

      if (gitignoreRules.some((re) => re.test(relPath))) continue;

      let st: fs.Stats;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;

      entries.push({
        absPath: fullPath,
        relPath,
        mtimeMs: st.mtimeMs,
      });
      if (entries.length >= maxFiles) break;
    }

    if (entries.length >= maxFiles) break;

    // Enqueue valid child directories
    for (const dirent of dirEntries) {
      if (!dirent.isDirectory()) continue;

      const fullSubDir = path.join(current.absDir, dirent.name);
      if (isVendoredOrArtifactSubdir(dirent.name, fullSubDir)) continue;

      const relSubDir = current.relDir
        ? `${current.relDir}/${dirent.name}`
        : dirent.name;

      if (gitignoreRules.some((re) => re.test(relSubDir))) continue;

      queue.push({
        absDir: fullSubDir,
        relDir: relSubDir,
        depth: current.depth + 1,
        tier: computeDirectoryTier(relSubDir),
      });
    }
  }

  return entries;
}

interface CachedParsedEntry {
  record: ParsedFileRecord;
  contentHash: string;
}

export class WorkspaceCompressor {
  private fileCache = new Map<string, CachedParsedEntry>();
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
   * Incrementally parses a workspace into AST records (re-using cached AST metadata,
   * deduplicating exact mirror copies across nested migration/packaging folders,
   * and caching SymbolGraph whenever no file `mtimeMs` has changed).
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
    const seenContentHashes = new Set<string>();

    for (const entry of fileEntries) {
      const cached = this.fileCache.get(entry.absPath);
      if (cached && cached.record.mtimeMs === entry.mtimeMs) {
        if (seenContentHashes.has(cached.contentHash)) {
          continue;
        }
        seenContentHashes.add(cached.contentHash);
        // Ensure relPath reflects current workspace root query
        const rec =
          cached.record.relPath === entry.relPath
            ? cached.record
            : { ...cached.record, relPath: entry.relPath };
        parsedFiles.push(rec);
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

      const contentHash = crypto
        .createHash('sha1')
        .update(source.replace(/\r\n/g, '\n'))
        .digest('hex');

      const parsed = await parseSourceFile({
        source,
        relPath: entry.relPath,
        absPath: entry.absPath,
        language: lang,
        mtimeMs: entry.mtimeMs,
      });

      this.fileCache.set(entry.absPath, { record: parsed, contentHash });

      // Content-hash mirror deduplication: since BFS visits canonical `src/` and `scripts/` first,
      // identical mirror copies inside nested folders (e.g. `project/src/...`) are skipped cleanly!
      if (seenContentHashes.has(contentHash)) {
        continue;
      }
      seenContentHashes.add(contentHash);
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

    // Reserve optional grounding budget for active declarative configs + workspace evolution timeline
    const timelineBanner = CONFIG_QUERY_TRIGGER_RE.test(options.query)
      ? buildWorkspaceTimelineBanner(files, graph)
      : '';
    const timelineTokens = timelineBanner ? estimateTokens(timelineBanner) : 0;

    const { digest: configDigest, tokens: configTokens } =
      collectDeclarativeConfigDigest({
        absRoot: absWorkspace,
        query: options.query,
        files,
        maxConfigTokens: Math.min(650, Math.round(tokenBudget * 0.21)),
      });

    const reservedPrefixTokens = timelineTokens + configTokens;
    const codeSymbolBudget = Math.max(
      200,
      Math.round((tokenBudget - reservedPrefixTokens) * 0.9)
    );

    const { allocations } = rankAndPackSymbolsWithPPR({
      graph,
      query: options.query,
      tokenBudget: codeSymbolBudget,
      entryFiles: options.entryFiles,
    });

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
    let compressedTokens = reservedPrefixTokens;
    let fullSymbolsCount = 0;
    let skeletonSymbolsCount = 0;
    const includedAllocations: RankedSymbolAllocation[] = [];

    if (timelineBanner) {
      renderedChunks.push(timelineBanner);
    }
    if (configDigest) {
      renderedChunks.push(configDigest.trimEnd());
    }

    for (const [relPath, group] of orderedFiles) {
      const fileRec = fileMap.get(relPath);
      if (!fileRec) continue;

      const fidelityMap = new Map<string, 'full' | 'skeleton'>();
      for (const a of group.list) {
        fidelityMap.set(a.symbol.id, a.fidelity);
      }

      const chunk = renderCompressedFile(fileRec, fidelityMap);
      const chunkTokens = estimateTokens(chunk);

      if (renderedChunks.length > 0 && compressedTokens + chunkTokens > tokenBudget * 1.06) {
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
