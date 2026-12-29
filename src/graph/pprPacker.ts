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
  edges: DependencyEdge[];
  outgoing: Map<string, Array<{ targetIndex: number; weight: number }>>;
  incoming: Map<string, string[]>;
  /** Inverted lexical token -> symbol indices for O(1) PageRank seed lookup on 25k+ symbol repos */
  tokenPostings: Map<string, number[]>;
}

/**
 * Ubiquitous OOP/builder boilerplate method names that appear on hundreds of unrelated classes.
 * Linking these globally across unrelated packages creates false hub noise in PageRank;
 * we restrict them to same-file references only.
 */
const UBIQUITOUS_MEMBER_NAMES = new Set([
  'toString',
  'hashCode',
  'equals',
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
 * Constructs a cross-file directed weighted symbol dependency graph G = (V, E)
 * with package-locality disambiguation for overloaded names and an inverted token index.
 */
export function buildSymbolDependencyGraph(files: ParsedFileRecord[]): SymbolGraph {
  const symbols: CodeSymbolNode[] = [];
  for (const f of files) {
    for (const s of f.symbols) {
      symbols.push(s);
    }
  }

  const symbolDirs = symbols.map((s) => path.posix.dirname(s.filePath));
  const nameToIndices = new Map<string, number[]>();
  const tokenPostings = new Map<string, number[]>();

  symbols.forEach((sym, idx) => {
    if (sym.name.length >= 2) {
      const list = nameToIndices.get(sym.name);
      if (list) list.push(idx);
      else nameToIndices.set(sym.name, [idx]);
    }

    // Build inverted index over symbol qualified name + file path + signature
    const toks = splitIdentifierAndCjkTokens(
      `${sym.qualifiedName} ${sym.filePath} ${sym.signature}`
    );
    for (const t of toks) {
      const pList = tokenPostings.get(t);
      if (pList) pList.push(idx);
      else tokenPostings.set(t, [idx]);
    }
  });

  const edges: DependencyEdge[] = [];
  const outgoing = new Map<string, Array<{ targetIndex: number; weight: number }>>();
  const incoming = new Map<string, string[]>();

  symbols.forEach((sym, srcIdx) => {
    const outList: Array<{ targetIndex: number; weight: number }> = [];
    const seenTargets = new Set<number>();
    const srcDir = symbolDirs[srcIdx];

    for (const refName of sym.references) {
      const allTargets = nameToIndices.get(refName);
      if (!allTargets) continue;

      const isUbiquitous = UBIQUITOUS_MEMBER_NAMES.has(refName);
      let candidateTargets = allTargets;

      if (isUbiquitous) {
        // Only link ubiquitous boilerplate names within the exact same file
        candidateTargets = allTargets.filter(
          (idx) => symbols[idx].filePath === sym.filePath
        );
      } else if (allTargets.length > 12) {
        // High-overload name across large monorepo: only link within same file or same package/directory
        // (never link to arbitrary alphabetical cross-package collisions!)
        candidateTargets = allTargets.filter(
          (idx) =>
            symbols[idx].filePath === sym.filePath || symbolDirs[idx] === srcDir
        );
      }

      if (candidateTargets.length === 0) continue;

      const ambiguityPenalty = 1 / Math.sqrt(candidateTargets.length);
      const inSignature = sym.signature.includes(refName);

      for (const tgtIdx of candidateTargets) {
        if (tgtIdx === srcIdx || seenTargets.has(tgtIdx)) continue;
        seenTargets.add(tgtIdx);

        const tgt = symbols[tgtIdx];
        const sameFileBoost =
          tgt.filePath === sym.filePath
            ? 1.45
            : symbolDirs[tgtIdx] === srcDir
            ? 1.15
            : 1.0;
        const baseWeight = inSignature ? 2.6 : 1.5;
        const weight = baseWeight * sameFileBoost * ambiguityPenalty;

        outList.push({ targetIndex: tgtIdx, weight });
        edges.push({ fromId: sym.id, toId: tgt.id, weight });

        const inc = incoming.get(tgt.id);
        if (inc) inc.push(sym.id);
        else incoming.set(tgt.id, [sym.id]);
      }
    }

    // Structural child -> enclosing parent link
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

  return { symbols, edges, outgoing, incoming, tokenPostings };
}

/**
 * Computes query-seeded Personalized PageRank (alpha = 0.85, 22 power iterations)
 * with inverted-index fast seed scoring and probability-conserving dangling-node redistribution,
 * then solves a two-tier (`full` implementation vs `skeleton` contract) token-budget allocation.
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
  const entrySet = new Set(
    (options.entryFiles ?? []).map((f) => f.replace(/\\/g, '/').toLowerCase())
  );

  // 1. Fast Seed Scoring via Inverted Token Postings + Top-Candidate Semantic Reranking
  const rawSeeds = new Float64Array(N);
  rawSeeds.fill(1e-5);

  const candidateIndices = new Set<number>();

  for (const qt of queryTokens) {
    const postings = graph.tokenPostings.get(qt);
    if (!postings) continue;
    // IDF weighting: rare domain identifiers carry much stronger teleportation signal than common words
    const idf = Math.log(1 + N / (1 + postings.length));
    for (let k = 0; k < postings.length; k++) {
      const idx = postings[k];
      const sym = graph.symbols[idx];
      const nameHitBoost = sym.name.toLowerCase().includes(qt) ? 3.2 : 1.0;
      rawSeeds[idx] += idf * nameHitBoost * 1.8;
      candidateIndices.add(idx);
    }
  }

  if (entrySet.size > 0) {
    for (let i = 0; i < N; i++) {
      const normFile = graph.symbols[i].filePath.replace(/\\/g, '/').toLowerCase();
      if (
        entrySet.has(normFile) ||
        Array.from(entrySet).some((ef) => normFile.endsWith(ef))
      ) {
        rawSeeds[i] += 12.0;
        candidateIndices.add(i);
      }
    }
  }

  // Apply 384-dim semantic vector cosine boost on top 400 lexical candidates (or all symbols if N <= 600)
  const semanticPool =
    N <= 600
      ? Array.from({ length: N }, (_, i) => i)
      : Array.from(candidateIndices)
          .sort((a, b) => rawSeeds[b] - rawSeeds[a])
          .slice(0, 400);

  for (const idx of semanticPool) {
    const sym = graph.symbols[idx];
    const symVec = computeSemanticVector(`${sym.qualifiedName} ${sym.signature}`);
    const vecSim = Math.max(0, cosineSimilarity(queryVec, symVec));
    rawSeeds[idx] += vecSim * 3.0;
  }

  let seedSum = 0;
  for (let i = 0; i < N; i++) seedSum += rawSeeds[i];

  const p = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    p[i] = rawSeeds[i] / seedSum;
  }

  // Precompute row-stochastic outgoing transition arrays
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

  // Pass B: Upgrade top focal leaf symbols from `skeleton` -> `full` implementation body
  const focalRanked = Array.from(selectedMap.keys())
    .filter((idx) => {
      const sym = graph.symbols[idx];
      return !containerWithChildren.has(`${sym.filePath}::${sym.name}`);
    })
    .sort((a, b) => r[b] * 0.7 + p[b] * 0.3 - (r[a] * 0.7 + p[a] * 0.3));

  const tailIndices = Array.from(selectedMap.keys()).reverse();
  const maxFullShare = Math.round(tokenBudget * 0.62);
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
