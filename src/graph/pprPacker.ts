import path from 'node:path';
import {
  CodeSymbolNode,
  ParsedFileRecord,
  RankedSymbolAllocation,
} from '../types.js';
import { splitIdentifierAndCjkTokens } from '../utils/tokenizer.js';
import { computeSemanticVector, cosineSimilarity } from '../memory/embedder.js';

export interface DependencyEdge {
  fromId: string;
  toId: string;
  weight: number;
}

export interface SymbolGraph {
  symbols: CodeSymbolNode[];
  fileModuleDocs: Map<string, string>;
  fileMtimes: Map<string, number>;
  fileSymbolCounts: Map<string, number>;
  fileCrossEdgesCount: Map<string, number>;
  edges: DependencyEdge[];
  outgoing: Map<string, Array<{ targetIndex: number; weight: number }>>;
  incoming: Map<string, string[]>;
  /** Inverted lexical token -> symbol indices for O(1) PageRank seed lookup on 25k+ symbol repos */
  tokenPostings: Map<string, number[]>;
}

const UBIQUITOUS_MEMBER_NAMES = new Set([
  'toString',
  'hashCode',
  'equals',
  'to_dict',
  'from_dict',
  'to_json',
  'from_json',
  'model_dump',
  'clone',
  'close',
  'builder',
  'build',
  'of',
  'from',
  'valueOf',
  'values',
  'get',
  'set',
  'put',
  'add',
  'remove',
  'clear',
  'size',
  'isEmpty',
  'length',
  'getId',
  'setId',
  'getName',
  'setName',
  'getType',
  'setType',
  'getValue',
  'setValue',
  'id',
  'name',
  'type',
  'value',
  'path',
  'root',
  'config',
  'key',
  'data',
  'text',
  'content',
  'status',
  'result',
  'metadata',
  'init',
  'main',
  'run',
  'call',
  'apply',
  'accept',
  'test',
  'setUp',
  'tearDown',
  'beforeEach',
  'afterEach',
]);

/**
 * Detects broad architectural / execution-flow / pipeline overview queries
 * (e.g. "帮我梳理执行链路", "trace execution flow", "project architecture overview").
 */
const OVERVIEW_FLOW_QUERY_RE =
  /执行链路|调用链|主流程|整体流程|核心流程|全流程|架构|结构梳理|工作流|入口|怎么跑|如何运行|\b(?:pipeline|workflow|execution\s+flow|call\s+chain|architecture|overview|entrypoint|entry\s+point|main\s+flow|how\s+it\s+works)\b/i;

const TEST_QUERY_RE = /\b(?:tests?|vitest|jest|pytest|junit|mock|spec)\b|测试|单测/i;

const DRIVER_OR_STAGE_FILE_RE =
  /(?:^|\/)(?:\d{1,2}_[a-z0-9_-]+|(?:run|benchmark|eval|train|infer|pipeline)_[a-z0-9_-]+)\.[a-z]+$/i;
const ENTRYPOINT_FILE_RE =
  /(?:^|\/)(?:main|cli|app|server|index|pipeline|runner|workflow|orchestrator|engine|bootstrap|guard|[a-z0-9_]*_guard)\.[a-z]+$/i;
const ENTRYPOINT_SYMBOL_RE =
  /^(?:main|__main__|run|run_[a-z0-9_]+|execute|execute_[a-z0-9_]+|pipeline|orchestrate|train|infer|evaluate|start|bootstrap|cli)$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:\.|_)(?:test|spec)\.[a-z]+$|(?:^|\/)test_[a-z0-9_]+\.py$/i;
const LOW_SIGNAL_LEAF_FILE_RE =
  /(?:^|\/)(?:__init__|constants?|utils?|helpers?|common|exceptions?|errors?)\.[a-z]+$/i;

/**
 * Constructs a cross-file directed weighted symbol dependency graph G = (V, E)
 * with package-locality disambiguation for overloaded names and an inverted token index.
 */
export function buildSymbolDependencyGraph(files: ParsedFileRecord[]): SymbolGraph {
  const symbols: CodeSymbolNode[] = [];
  const fileModuleDocs = new Map<string, string>();
  const fileMtimes = new Map<string, number>();
  const fileSymbolCounts = new Map<string, number>();
  const fileCrossEdgesCount = new Map<string, number>();
  const fileImportedSets = new Map<string, Set<string>>();

  for (const f of files) {
    if (f.moduleDoc) {
      fileModuleDocs.set(f.relPath, f.moduleDoc);
    }
    fileMtimes.set(f.relPath, f.mtimeMs);
    fileSymbolCounts.set(f.relPath, Math.max(1, f.symbols.length));
    fileCrossEdgesCount.set(f.relPath, 0);
    fileImportedSets.set(f.relPath, new Set(f.importedTokens ?? []));
    for (const s of f.symbols) {
      symbols.push(s);
    }
  }

  const symbolDirs = symbols.map((s) => path.posix.dirname(s.filePath));
  const symbolFileStems = symbols.map((s) =>
    path.posix.basename(s.filePath, path.posix.extname(s.filePath))
  );
  const nameToIndices = new Map<string, number[]>();
  const fileLocalNames = new Map<string, Set<string>>();
  const tokenPostings = new Map<string, number[]>();

  symbols.forEach((sym, idx) => {
    if (sym.name.length >= 2) {
      const list = nameToIndices.get(sym.name);
      if (list) list.push(idx);
      else nameToIndices.set(sym.name, [idx]);

      let fSet = fileLocalNames.get(sym.filePath);
      if (!fSet) {
        fSet = new Set<string>();
        fileLocalNames.set(sym.filePath, fSet);
      }
      fSet.add(sym.name);
    }

    const modDoc = fileModuleDocs.get(sym.filePath) ?? '';
    const toks = splitIdentifierAndCjkTokens(
      `${sym.qualifiedName} ${sym.filePath} ${modDoc} ${sym.signature}`
    );
    for (const t of toks) {
      const pList = tokenPostings.get(t);
      if (pList) pList.push(idx);
      else tokenPostings.set(t, [idx]);
    }
  });

  const edges: DependencyEdge[] = [];
  const outgoing = new Map<string, Array<{ targetIndex: number; weight: number }>>();
  const reverseCoupling = new Map<number, Array<{ callerIndex: number; weight: number }>>();
  const incoming = new Map<string, string[]>();

  symbols.forEach((sym, srcIdx) => {
    const outList: Array<{ targetIndex: number; weight: number }> = [];
    const seenTargets = new Set<number>();
    const srcDir = symbolDirs[srcIdx];
    const localDefinedInFile = fileLocalNames.get(sym.filePath);

    for (const refName of sym.references) {
      const allTargets = nameToIndices.get(refName);
      if (!allTargets) continue;

      const isUbiquitous = UBIQUITOUS_MEMBER_NAMES.has(refName);
      const isShadowedLocally = localDefinedInFile?.has(refName) ?? false;
      let candidateTargets = allTargets;

      // Lexical scoping invariant: if `refName` is defined locally in the same file (or is ubiquitous),
      // resolve within the same file instead of linking to unrelated sibling scripts with same helper name!
      if (isUbiquitous || isShadowedLocally) {
        candidateTargets = allTargets.filter(
          (idx) => symbols[idx].filePath === sym.filePath
        );
      } else if (allTargets.length > 12) {
        candidateTargets = allTargets.filter(
          (idx) =>
            symbols[idx].filePath === sym.filePath || symbolDirs[idx] === srcDir
        );
      }

      if (candidateTargets.length === 0) continue;

      const ambiguityPenalty = 1 / Math.sqrt(candidateTargets.length);
      const inSignature = sym.signature.includes(refName);
      const srcImports = fileImportedSets.get(sym.filePath);

      for (const tgtIdx of candidateTargets) {
        if (tgtIdx === srcIdx || seenTargets.has(tgtIdx)) continue;

        const tgt = symbols[tgtIdx];
        const isCrossFile = tgt.filePath !== sym.filePath;

        // Compiler Import-Scope Gate for cross-file edges (Case-Sensitive on Symbol/Class Names!):
        if (isCrossFile) {
          const sharesJavaOrGoPackage =
            (sym.language === 'java' || sym.language === 'go') &&
            symbolDirs[tgtIdx] === srcDir;

          if (!sharesJavaOrGoPackage && srcImports) {
            const tgtStem = symbolFileStems[tgtIdx];
            const importedDirectly = srcImports.has(refName);
            const importedParent =
              tgt.parentName !== undefined && srcImports.has(tgt.parentName);
            const importedModuleStem =
              tgtStem.length >= 3 &&
              tgtStem !== 'index' &&
              tgtStem !== '__init__' &&
              tgtStem !== 'utils' &&
              tgtStem !== 'common' &&
              tgtStem !== 'config' &&
              srcImports.has(tgtStem);

            if (!importedDirectly && !importedParent && !importedModuleStem) {
              continue;
            }
          }
        }

        seenTargets.add(tgtIdx);
        // Cross-file architectural calls carry significantly higher structural signal
        // than intra-file local helper calls (which otherwise trap PageRank inside isolated multi-helper scripts)
        const localityFactor = isCrossFile
          ? symbolDirs[tgtIdx] === srcDir
            ? 1.65
            : 1.45
          : 0.45;
        const baseWeight = inSignature ? 2.6 : 1.5;
        const weight = baseWeight * localityFactor * ambiguityPenalty;

        outList.push({ targetIndex: tgtIdx, weight });
        edges.push({ fromId: sym.id, toId: tgt.id, weight });

        if (isCrossFile) {
          fileCrossEdgesCount.set(
            sym.filePath,
            (fileCrossEdgesCount.get(sym.filePath) ?? 0) + 1
          );
          fileCrossEdgesCount.set(
            tgt.filePath,
            (fileCrossEdgesCount.get(tgt.filePath) ?? 0) + 1
          );
          const rev = reverseCoupling.get(tgtIdx);
          const revEdge = { callerIndex: srcIdx, weight: weight * 0.42 };
          if (rev) rev.push(revEdge);
          else reverseCoupling.set(tgtIdx, [revEdge]);
        }

        const inc = incoming.get(tgt.id);
        if (inc) inc.push(sym.id);
        else incoming.set(tgt.id, [sym.id]);
      }
    }

    if (sym.parentName) {
      const parentCands = (nameToIndices.get(sym.parentName) ?? []).filter(
        (idx) => symbols[idx].filePath === sym.filePath && idx !== srcIdx
      );
      for (const pIdx of parentCands) {
        if (!seenTargets.has(pIdx)) {
          seenTargets.add(pIdx);
          outList.push({ targetIndex: pIdx, weight: 1.8 });
          edges.push({ fromId: sym.id, toId: symbols[pIdx].id, weight: 1.8 });
        }
      }
    }

    outgoing.set(sym.id, outList);
  });

  // Merge cross-file reverse coupling edges into `outgoing` transition list for PageRank flow conservation
  symbols.forEach((sym, idx) => {
    const revList = reverseCoupling.get(idx);
    if (!revList || revList.length === 0) return;
    const outList = outgoing.get(sym.id) ?? [];
    const existing = new Set(outList.map((e) => e.targetIndex));
    for (const rEdge of revList) {
      if (!existing.has(rEdge.callerIndex)) {
        existing.add(rEdge.callerIndex);
        outList.push({ targetIndex: rEdge.callerIndex, weight: rEdge.weight });
      }
    }
    outgoing.set(sym.id, outList);
  });

  return {
    symbols,
    fileModuleDocs,
    fileMtimes,
    fileSymbolCounts,
    fileCrossEdgesCount,
    edges,
    outgoing,
    incoming,
    tokenPostings,
  };
}

/**
 * Computes Structural Architectural Spine Prior for symbols:
 * Identifies both named active drivers (`run_*`, `benchmark_*`) and numbered stages (`01_*`),
 * entrypoint/guard modules, and cross-file orchestrators, modulated by workspace-relative temporal
 * recency (`mtime`) on connected files so active mainlines naturally outrank older legacy baselines.
 */
function computeArchitecturalSpinePrior(
  graph: SymbolGraph,
  idx: number,
  queryAsksForTests: boolean,
  repoHasCrossFileEdges: boolean,
  mtimeWindow?: { minMs: number; spanMs: number }
): number {
  const sym = graph.symbols[idx];
  const fp = sym.filePath;

  let prior = 0.25;

  if (DRIVER_OR_STAGE_FILE_RE.test(fp)) {
    prior += 4.8;
  } else if (ENTRYPOINT_FILE_RE.test(fp)) {
    prior += 4.4;
  } else if (/^(?:src|app|core|pkg|cmd|internal)\//i.test(fp)) {
    prior += 1.9;
  } else if (/^(?:scripts|handoff)\//i.test(fp)) {
    prior += 1.0;
  }

  if (ENTRYPOINT_SYMBOL_RE.test(sym.name)) {
    prior += 3.2;
  }

  const fileCrossDeg = graph.fileCrossEdgesCount.get(fp) ?? 0;
  const outDeg = (graph.outgoing.get(sym.id) ?? []).length;
  const inDeg = (graph.incoming.get(sym.id) ?? []).length;
  prior += Math.min(8, outDeg) * 0.55 + Math.min(8, inDeg) * 0.5;

  const symCountInFile = graph.fileSymbolCounts.get(fp) ?? 1;
  prior /= Math.pow(symCountInFile, 0.45);

  if (repoHasCrossFileEdges && fileCrossDeg === 0) {
    prior *= 0.12;
  } else if (mtimeWindow && mtimeWindow.spanMs > 86_400_000) {
    // Smooth temporal recency boost ONLY for connected architecture/driver files
    // so active mainlines (e.g. latest `run_*` / `benchmark_*` drivers) outrank older baselines!
    const fileMtime = graph.fileMtimes.get(fp) ?? mtimeWindow.minMs;
    const recencyNorm = Math.max(
      0,
      Math.min(1, (fileMtime - mtimeWindow.minMs) / mtimeWindow.spanMs)
    );
    const recencyScale = DRIVER_OR_STAGE_FILE_RE.test(fp) ? 1.35 : 0.75;
    prior *= 1 + recencyScale * recencyNorm;
  }

  if (!queryAsksForTests && TEST_FILE_RE.test(fp)) {
    prior *= 0.15;
  } else if (LOW_SIGNAL_LEAF_FILE_RE.test(fp) && inDeg <= 1) {
    prior *= 0.45;
  }

  return prior;
}

/**
 * Computes query-seeded Personalized PageRank (alpha = 0.85, 22 power iterations)
 * with architectural spine seeding for overview/pipeline queries and probability-conserving
 * dangling-node redistribution, then solves a two-tier (`full` vs `skeleton`) token-budget allocation.
 */
export function rankAndPackSymbolsWithPPR(options: {
  graph: SymbolGraph;
  query: string;
  tokenBudget: number;
  entryFiles?: string[];
  damping?: number;
  iterations?: number;
}): {
  allocations: RankedSymbolAllocation[];
  pprScores: Map<string, number>;
} {
  const { graph, query, tokenBudget } = options;
  const N = graph.symbols.length;
  if (N === 0) {
    return { allocations: [], pprScores: new Map() };
  }

  const alpha = options.damping ?? 0.85;
  const iterations = options.iterations ?? 22;
  const queryTokens = splitIdentifierAndCjkTokens(query);
  const queryVec = computeSemanticVector(query);
  const isOverviewQuery = OVERVIEW_FLOW_QUERY_RE.test(query);
  const queryAsksForTests = TEST_QUERY_RE.test(query);
  const entrySet = new Set(
    (options.entryFiles ?? []).map((f) => f.replace(/\\/g, '/').toLowerCase())
  );

  // 1. Seed Scoring: Lexical IDF Postings + Architectural Spine Prior + Semantic Vector Boost
  const rawSeeds = new Float64Array(N);
  const candidateIndices = new Set<number>();

  for (const qt of queryTokens) {
    const postings = graph.tokenPostings.get(qt);
    if (!postings) continue;
    const idf = Math.log(1 + N / (1 + postings.length));
    for (let k = 0; k < postings.length; k++) {
      const idx = postings[k];
      const sym = graph.symbols[idx];
      const nameHitBoost = sym.name.toLowerCase().includes(qt) ? 3.2 : 1.0;
      rawSeeds[idx] += idf * nameHitBoost * 1.8;
      candidateIndices.add(idx);
    }
  }

  // Adaptive Structural Spine Prior:
  // Full strength when user asks an execution-flow/architecture overview query OR has sparse lexical matches;
  // gentle tie-breaker (0.08x) when user targets specific symbol names.
  const repoHasCrossFileEdges = Array.from(graph.fileCrossEdgesCount.values()).some(
    (cnt) => cnt > 0
  );

  // Compute temporal window across connected source files so active mainline evolution is honored
  let minConnMs = Infinity;
  let maxConnMs = -Infinity;
  for (const [fp, mtime] of graph.fileMtimes.entries()) {
    if (!repoHasCrossFileEdges || (graph.fileCrossEdgesCount.get(fp) ?? 0) > 0) {
      if (mtime > 946684800000) {
        if (mtime < minConnMs) minConnMs = mtime;
        if (mtime > maxConnMs) maxConnMs = mtime;
      }
    }
  }
  const mtimeWindow =
    maxConnMs > minConnMs
      ? { minMs: minConnMs, spanMs: maxConnMs - minConnMs }
      : undefined;

  const sparseLexicalMatch = candidateIndices.size < Math.min(5, Math.ceil(N * 0.02));
  const spineWeight = isOverviewQuery ? 2.8 : sparseLexicalMatch ? 1.8 : 0.08;

  for (let i = 0; i < N; i++) {
    const fp = graph.symbols[i].filePath;
    const spine = computeArchitecturalSpinePrior(
      graph,
      i,
      queryAsksForTests,
      repoHasCrossFileEdges,
      mtimeWindow
    );
    // During overview queries, dampen accidental Chinese doc/comment word hits inside isolated non-connected scripts
    if (
      isOverviewQuery &&
      repoHasCrossFileEdges &&
      (graph.fileCrossEdgesCount.get(fp) ?? 0) === 0
    ) {
      rawSeeds[i] *= 0.15;
    }
    rawSeeds[i] += spine * spineWeight + 1e-5;
    if (!queryAsksForTests && TEST_FILE_RE.test(fp)) {
      rawSeeds[i] *= 0.25;
    }
  }

  if (entrySet.size > 0) {
    for (let i = 0; i < N; i++) {
      const normFile = graph.symbols[i].filePath.replace(/\\/g, '/').toLowerCase();
      if (
        entrySet.has(normFile) ||
        Array.from(entrySet).some((ef) => normFile.endsWith(ef))
      ) {
        rawSeeds[i] += 14.0;
        candidateIndices.add(i);
      }
    }
  }

  const semanticPool =
    N <= 600
      ? Array.from({ length: N }, (_, i) => i)
      : Array.from({ length: N }, (_, i) => i)
          .sort((a, b) => rawSeeds[b] - rawSeeds[a])
          .slice(0, 450);

  for (const idx of semanticPool) {
    const sym = graph.symbols[idx];
    const modDoc = graph.fileModuleDocs.get(sym.filePath) ?? '';
    const symVec = computeSemanticVector(`${sym.qualifiedName} ${modDoc} ${sym.signature}`);
    const vecSim = Math.max(0, cosineSimilarity(queryVec, symVec));
    rawSeeds[idx] += vecSim * 3.2;
  }

  let seedSum = 0;
  for (let i = 0; i < N; i++) seedSum += rawSeeds[i];

  const p = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    p[i] = rawSeeds[i] / seedSum;
  }

  const outEdges: Array<Array<{ targetIndex: number; prob: number }>> = new Array(N);
  const isDangling = new Uint8Array(N);

  for (let i = 0; i < N; i++) {
    const list = graph.outgoing.get(graph.symbols[i].id) ?? [];
    let totalW = 0;
    for (let k = 0; k < list.length; k++) totalW += list[k].weight;

    if (totalW <= 0) {
      isDangling[i] = 1;
      outEdges[i] = [];
    } else {
      outEdges[i] = list.map((e) => ({
        targetIndex: e.targetIndex,
        prob: e.weight / totalW,
      }));
    }
  }

  // 2. Power Iteration: r^(t+1) = (1 - alpha)*p + alpha*(W^T * r^(t) + danglingMass * p)
  let r = new Float64Array(p);
  let nextR = new Float64Array(N);

  for (let iter = 0; iter < iterations; iter++) {
    let danglingMass = 0;
    for (let i = 0; i < N; i++) {
      if (isDangling[i]) danglingMass += r[i];
    }

    const baseTeleportScale = 1 - alpha + alpha * danglingMass;
    for (let i = 0; i < N; i++) {
      nextR[i] = baseTeleportScale * p[i];
    }

    for (let i = 0; i < N; i++) {
      if (isDangling[i]) continue;
      const mass = alpha * r[i];
      if (mass < 1e-11) continue;
      const edgesFromI = outEdges[i];
      for (let k = 0; k < edgesFromI.length; k++) {
        const e = edgesFromI[k];
        nextR[e.targetIndex] += mass * e.prob;
      }
    }

    const tmp = r;
    r = nextR;
    nextR = tmp;
  }

  const pprScores = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    pprScores.set(graph.symbols[i].id, r[i]);
  }

  // 3. Two-Tier Budgeted Context Allocation
  const rankedIndices = Array.from({ length: N }, (_, i) => i).sort((a, b) => {
    const utilA = r[a] / Math.pow(Math.max(8, graph.symbols[a].tokenCostSkeleton), 0.35);
    const utilB = r[b] / Math.pow(Math.max(8, graph.symbols[b].tokenCostSkeleton), 0.35);
    return utilB - utilA;
  });

  const containerWithChildren = new Set<string>();
  for (const s of graph.symbols) {
    if (s.parentName) {
      containerWithChildren.add(`${s.filePath}::${s.parentName}`);
    }
  }

  const selectedMap = new Map<number, RankedSymbolAllocation>();
  let usedTokens = 0;

  // Pass A: Pack high-PPR architectural skeletons up to budget
  for (const idx of rankedIndices) {
    const sym = graph.symbols[idx];
    const skelCost = sym.tokenCostSkeleton;
    if (usedTokens + skelCost > tokenBudget) {
      if (usedTokens > tokenBudget * 0.92) break;
      continue;
    }

    selectedMap.set(idx, {
      symbol: sym,
      pprScore: r[idx],
      seedScore: p[idx],
      fidelity: 'skeleton',
      allocatedTokens: skelCost,
    });
    usedTokens += skelCost;
  }

  // Pass B: Upgrade focal leaf symbols from `skeleton` -> `full` implementation body.
  // For overview/execution-flow queries, cap per-symbol upgrade size so no single giant script
  // monopolizes the budget and starves multi-stage pipeline visibility!
  const focalRanked = Array.from(selectedMap.keys())
    .filter((idx) => {
      const sym = graph.symbols[idx];
      return !containerWithChildren.has(`${sym.filePath}::${sym.name}`);
    })
    .sort((a, b) => r[b] * 0.7 + p[b] * 0.3 - (r[a] * 0.7 + p[a] * 0.3));

  const tailIndices = Array.from(selectedMap.keys()).reverse();
  const maxFullShare = Math.round(tokenBudget * (isOverviewQuery ? 0.48 : 0.62));
  const maxSingleSymbolDelta = Math.round(
    tokenBudget * (isOverviewQuery ? 0.2 : 0.48)
  );
  let fullUpgradeTokens = 0;

  for (const focalIdx of focalRanked) {
    const alloc = selectedMap.get(focalIdx);
    if (!alloc) continue;
    const sym = alloc.symbol;
    const delta = Math.max(0, sym.tokenCostFull - sym.tokenCostSkeleton);
    if (delta === 0) {
      alloc.fidelity = 'full';
      continue;
    }
    if (delta > maxSingleSymbolDelta) continue;
    if (fullUpgradeTokens + delta > maxFullShare) continue;

    while (usedTokens + delta > tokenBudget && tailIndices.length > 0) {
      const evictIdx = tailIndices.shift()!;
      if (evictIdx === focalIdx) continue;
      const candidateEvict = selectedMap.get(evictIdx);
      if (
        candidateEvict &&
        candidateEvict.fidelity === 'skeleton' &&
        candidateEvict.pprScore < r[focalIdx] * 0.45
      ) {
        usedTokens -= candidateEvict.allocatedTokens;
        selectedMap.delete(evictIdx);
      }
    }

    if (usedTokens + delta <= tokenBudget) {
      alloc.fidelity = 'full';
      alloc.allocatedTokens = sym.tokenCostFull;
      usedTokens += delta;
      fullUpgradeTokens += delta;
    }
  }

  const allocations = Array.from(selectedMap.values()).sort(
    (a, b) => b.pprScore - a.pprScore
  );

  return { allocations, pprScores };
}
