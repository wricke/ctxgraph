import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};
import {
  MemoryCategory,
  MemoryNode,
  MemoryStatus,
  RecallHit,
  RememberInput,
  RememberResult,
} from '../types.js';
import { buildFts5IndexString, buildFts5MatchQuery } from '../utils/tokenizer.js';
import {
  blobToVector,
  computeSemanticVector,
  cosineSimilarity,
  vectorToBlob,
} from './embedder.js';

const SUPERSEDE_SIGNAL_RE =
  /(?:改为|换成|迁移到|迁移至|升级到|升级为|替换为|切换为|切换到|废弃|弃用|不再使用|不再|取消|禁止|严禁|统一走|统一用|migrated?\s+to|switch(?:ed)?\s+to|upgraded?\s+to|replaced?\s+(?:with|by)|deprecated?|no\s+longer|instead\s+of|forbid|ban(?:ned)?|must\s+not)/i;

const POLARITY_NEGATIVE_RE =
  /(?:严禁|禁止|不得|不要|不准|弃用|废弃|禁用|forbid|ban(?:ned)?|never|must\s+not|do\s+not|don't|disallow|disable)/i;

const POLARITY_POSITIVE_RE =
  /(?:允许|启用|开启|推荐使用|默认使用|allow(?:ed)?|enable(?:d)?|permit(?:ted)?)/i;

const SUBJECT_INFERENCE_RULES: Array<{ subject: string; pattern: RegExp }> = [
  { subject: 'database.foreign_keys', pattern: /外键|foreign[_-\s]?key/i },
  {
    subject: 'database.engine',
    pattern: /\b(?:mysql|postgresql|postgres|sqlite|mongodb|mariadb|tidb|oracle)\b|数据库选型|主数据库/i,
  },
  { subject: 'cache.engine', pattern: /\b(?:redis|memcached|caffeine)\b|缓存引擎|分布式缓存/i },
  { subject: 'runtime.java_version', pattern: /\b(?:java|jdk)\s*\d+\b/i },
  { subject: 'runtime.node_version', pattern: /\bnode(?:\.js)?\s*v?\d+\b/i },
  { subject: 'error.exception_handling', pattern: /异常处理|exception|错误处理/i },
  { subject: 'frontend.styling', pattern: /\b(?:tailwind|tailwindcss|scss|less|css\s*modules|styled-components)\b|前端样式/i },
  { subject: 'package.manager', pattern: /\b(?:pnpm|npm|yarn|bun|maven|gradle|uv|poetry)\b|包管理/i },
  { subject: 'auth.strategy', pattern: /\b(?:jwt|oauth2?|session|sso|passkey)\b|鉴权方案|认证方式/i },
  {
    subject: 'rpc.protocol',
    pattern: /\b(?:grpc|protobuf|thrift|dubbo|graphql|websocket|restful)\b|服务间调用|通信协议/i,
  },
];

export function inferCanonicalSubject(content: string, explicitSubject?: string): string {
  if (explicitSubject && explicitSubject.trim()) {
    return explicitSubject.trim().toLowerCase().replace(/\s+/g, '.');
  }
  for (const rule of SUBJECT_INFERENCE_RULES) {
    if (rule.pattern.test(content)) {
      return rule.subject;
    }
  }
  return 'general.note';
}

// Category-specific temporal decay constant lambda (per day):
// Architectural rules & conventions decay near-zero; transient bugfix notes decay faster.
const CATEGORY_DECAY_LAMBDA: Record<MemoryCategory, number> = {
  architecture: 0.0008,
  convention: 0.0008,
  preference: 0.0012,
  decision: 0.002,
  bugfix: 0.012,
};

interface RawMemoryRow {
  id: string;
  scope: string;
  category: MemoryCategory;
  subject: string;
  predicate: string;
  object_value: string;
  content: string;
  search_tokens: string;
  importance: number;
  embedding: Uint8Array;
  status: MemoryStatus;
  superseded_by: string | null;
  access_count: number;
  created_at: number;
  updated_at: number;
}

function rowToNode(r: RawMemoryRow): MemoryNode {
  return {
    id: r.id,
    scope: r.scope,
    category: r.category,
    subject: r.subject,
    predicate: r.predicate,
    objectValue: r.object_value,
    content: r.content,
    importance: r.importance,
    status: r.status,
    supersededBy: r.superseded_by,
    accessCount: r.access_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class MemoryGraphDB {
  private db: DatabaseSyncType;

  constructor(dbFilePath: string) {
    if (dbFilePath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
    }
    this.db = new DatabaseSync(dbFilePath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global',
        category TEXT NOT NULL DEFAULT 'decision',
        subject TEXT NOT NULL DEFAULT 'general.note',
        predicate TEXT NOT NULL DEFAULT 'states',
        object_value TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        search_tokens TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 3,
        embedding BLOB NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, status);
      CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(scope, subject, status);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        scope UNINDEXED,
        search_tokens,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS memory_edges (
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, target_id, relation)
      );
    `);
  }

  /**
   * Stores a durable memory fact, automatically detecting and superseding conflicting
   * older decisions on the same architectural slot so the AI never receives contradictory state.
   */
  public remember(input: RememberInput): RememberResult {
    const now = Date.now();
    const scope = (input.scope?.trim() || 'global').toLowerCase();
    const category: MemoryCategory = input.category ?? 'decision';
    const content = input.content.trim();
    const subject = inferCanonicalSubject(content, input.subject);
    const predicate = (input.predicate?.trim() || 'states').toLowerCase();
    const objectValue = input.objectValue?.trim() || '';
    const importance = Math.max(1, Math.min(5, Math.round(input.importance ?? 3)));

    const newVec = computeSemanticVector(`${subject} ${objectValue} ${content}`);
    const searchTokens = buildFts5IndexString(`${subject} ${predicate} ${objectValue} ${content}`);

    // Deduplicate exact identical active fact in same scope
    const existingExact = this.db
      .prepare(
        `SELECT * FROM memories WHERE scope = ? AND status = 'active' AND content = ? LIMIT 1`
      )
      .get(scope, content) as unknown as RawMemoryRow | undefined;

    if (existingExact) {
      this.db
        .prepare(`UPDATE memories SET updated_at = ?, importance = MAX(importance, ?) WHERE id = ?`)
        .run(now, importance, existingExact.id);
      return {
        node: { ...rowToNode(existingExact), updatedAt: now },
        supersededNodes: [],
      };
    }

    // Inspect active memories in same scope for conflict / superseding
    const activeCandidates = this.db
      .prepare(`SELECT * FROM memories WHERE scope = ? AND status = 'active'`)
      .all(scope) as unknown as RawMemoryRow[];

    const toSupersede: RawMemoryRow[] = [];
    const hasExplicitSupersedeCue = SUPERSEDE_SIGNAL_RE.test(content);
    const newIsNeg = POLARITY_NEGATIVE_RE.test(content);
    const newIsPos = POLARITY_POSITIVE_RE.test(content);
    const newTokenSet = new Set(searchTokens.split(' ').filter(Boolean));

    for (const cand of activeCandidates) {
      const candVec = blobToVector(cand.embedding);
      const sim = cosineSimilarity(newVec, candVec);

      // Asymmetric containment ratio: how much of the old fact's vocabulary is referenced in the new migration statement
      const candTokens = cand.search_tokens.split(' ').filter((t) => t.length >= 2);
      let sharedCount = 0;
      for (const ct of candTokens) {
        if (newTokenSet.has(ct)) sharedCount++;
      }
      const oldCoverage = candTokens.length > 0 ? sharedCount / candTokens.length : 0;

      // Condition A: Specific singleton architectural subject slot match (non-generic)
      const sameSpecificSlot =
        subject !== 'general.note' && cand.subject === subject;

      // Condition B: Polarity flip on same subject or high similarity (`允许外键` -> `严禁外键`)
      const candIsNeg = POLARITY_NEGATIVE_RE.test(cand.content);
      const candIsPos = POLARITY_POSITIVE_RE.test(cand.content);
      const polarityFlip =
        (newIsNeg && candIsPos) || (newIsPos && candIsNeg);

      if (sameSpecificSlot) {
        if (
          hasExplicitSupersedeCue ||
          polarityFlip ||
          (objectValue &&
            cand.object_value &&
            objectValue.toLowerCase() !== cand.object_value.toLowerCase()) ||
          cand.content !== content
        ) {
          toSupersede.push(cand);
          continue;
        }
      }

      // Condition C: Open-domain semantic + asymmetric lexical coverage match when explicit migration/polarity reversal is stated
      if (
        (hasExplicitSupersedeCue || polarityFlip) &&
        (sim >= 0.45 || (oldCoverage >= 0.45 && sim >= 0.25))
      ) {
        toSupersede.push(cand);
      }
    }

    const newId = `mem_${crypto.randomBytes(6).toString('hex')}`;

    this.db
      .prepare(
        `INSERT INTO memories (
          id, scope, category, subject, predicate, object_value, content,
          search_tokens, importance, embedding, status, superseded_by,
          access_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, 0, ?, ?)`
      )
      .run(
        newId,
        scope,
        category,
        subject,
        predicate,
        objectValue,
        content,
        searchTokens,
        importance,
        vectorToBlob(newVec),
        now,
        now
      );

    this.db
      .prepare(`INSERT INTO memories_fts (id, scope, search_tokens) VALUES (?, ?, ?)`)
      .run(newId, scope, searchTokens);

    const markSupersededStmt = this.db.prepare(
      `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
    );
    const deleteFtsStmt = this.db.prepare(`DELETE FROM memories_fts WHERE id = ?`);
    const insertEdgeStmt = this.db.prepare(
      `INSERT OR REPLACE INTO memory_edges (source_id, target_id, relation, weight, created_at) VALUES (?, ?, 'supersedes', 1.0, ?)`
    );

    const supersededNodes: MemoryNode[] = [];
    for (const oldRow of toSupersede) {
      markSupersededStmt.run(newId, now, oldRow.id);
      deleteFtsStmt.run(oldRow.id);
      insertEdgeStmt.run(newId, oldRow.id, now);
      supersededNodes.push({
        ...rowToNode(oldRow),
        status: 'superseded',
        supersededBy: newId,
        updatedAt: now,
      });
    }

    const createdNode: MemoryNode = {
      id: newId,
      scope,
      category,
      subject,
      predicate,
      objectValue,
      content,
      importance,
      status: 'active',
      supersededBy: null,
      accessCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    return { node: createdNode, supersededNodes };
  }

  /**
   * Hybrid Reciprocal Rank Fusion (FTS5 BM25 + 384-dim Dense Semantic Vector)
   * weighted by Importance and Category-Aware Ebbinghaus Temporal Decay.
   */
  public recall(options: {
    query: string;
    scope?: string;
    limit?: number;
    includeHistory?: boolean;
  }): RecallHit[] {
    const limit = Math.max(1, Math.min(30, options.limit ?? 8));
    const targetScope = options.scope?.trim().toLowerCase();
    const now = Date.now();

    // 1. Lexical FTS5 BM25 Ranking
    const ftsQuery = buildFts5MatchQuery(options.query);
    const bm25RankMap = new Map<string, number>();

    if (ftsQuery) {
      const ftsRows = (
        targetScope
          ? this.db
              .prepare(
                `SELECT id, bm25(memories_fts) AS score FROM memories_fts
                 WHERE memories_fts MATCH ? AND (scope = ? OR scope = 'global')
                 ORDER BY score ASC LIMIT 50`
              )
              .all(ftsQuery, targetScope)
          : this.db
              .prepare(
                `SELECT id, bm25(memories_fts) AS score FROM memories_fts
                 WHERE memories_fts MATCH ?
                 ORDER BY score ASC LIMIT 50`
              )
              .all(ftsQuery)
      ) as Array<{ id: string; score: number }>;

      ftsRows.forEach((row, idx) => {
        bm25RankMap.set(row.id, idx + 1);
      });
    }

    // 2. Dense Semantic Vector Ranking over active memories
    const activeRows = (
      targetScope
        ? this.db
            .prepare(
              `SELECT * FROM memories WHERE status = 'active' AND (scope = ? OR scope = 'global')`
            )
            .all(targetScope)
        : this.db.prepare(`SELECT * FROM memories WHERE status = 'active'`).all()
    ) as unknown as RawMemoryRow[];

    if (activeRows.length === 0) return [];

    const queryVec = computeSemanticVector(options.query);
    const vecScored = activeRows
      .map((row) => ({
        row,
        sim: cosineSimilarity(queryVec, blobToVector(row.embedding)),
      }))
      .sort((a, b) => b.sim - a.sim);

    const vecRankMap = new Map<string, { rank: number; sim: number }>();
    vecScored.forEach((item, idx) => {
      vecRankMap.set(item.row.id, { rank: idx + 1, sim: item.sim });
    });

    // 3. Reciprocal Rank Fusion (k = 60) + Importance + Temporal Decay
    const K = 60;
    const hits: RecallHit[] = [];

    for (const row of activeRows) {
      const bm25Rank = bm25RankMap.get(row.id) ?? null;
      const vecInfo = vecRankMap.get(row.id)!;

      // Filter completely unrelated items (neither BM25 hit nor positive semantic similarity)
      if (bm25Rank === null && vecInfo.sim < 0.14) continue;

      const rrfLexical = bm25Rank !== null ? 1.15 / (K + bm25Rank) : 0;
      const rrfSemantic = vecInfo.sim > 0.08 ? (1.0 / (K + vecInfo.rank)) * (0.6 + vecInfo.sim) : 0;
      const baseRrf = rrfLexical + rrfSemantic;

      const ageDays = Math.max(0, (now - row.updated_at) / 86_400_000);
      const lambda = CATEGORY_DECAY_LAMBDA[row.category] ?? 0.002;
      const decayFactor = Math.exp(-lambda * ageDays);
      const importanceFactor = 1 + 0.12 * (row.importance - 1);
      const accessBoost = 1 + 0.03 * Math.log1p(row.access_count);

      const finalScore = baseRrf * importanceFactor * decayFactor * accessBoost;

      let supersededHistory: string[] | undefined;
      if (options.includeHistory) {
        const oldRows = this.db
          .prepare(
            `SELECT m.content FROM memory_edges e
             JOIN memories m ON m.id = e.target_id
             WHERE e.source_id = ? AND e.relation = 'supersedes'
             ORDER BY m.updated_at DESC`
          )
          .all(row.id) as Array<{ content: string }>;
        if (oldRows.length > 0) {
          supersededHistory = oldRows.map((o) => o.content);
        }
      }

      hits.push({
        node: rowToNode(row),
        rrfScore: Number(finalScore.toFixed(6)),
        bm25Rank,
        vectorSimilarity: Number(vecInfo.sim.toFixed(4)),
        supersededHistory,
      });
    }

    hits.sort((a, b) => b.rrfScore - a.rrfScore);
    const topHits = hits.slice(0, limit);

    // Bump access count for recalled memories
    const bumpStmt = this.db.prepare(
      `UPDATE memories SET access_count = access_count + 1 WHERE id = ?`
    );
    for (const h of topHits) {
      bumpStmt.run(h.node.id);
    }

    return topHits;
  }

  public forget(id: string): boolean {
    const res = this.db
      .prepare(`UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?`)
      .run(Date.now(), id);
    this.db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  public stats(scope?: string): {
    activeCount: number;
    supersededCount: number;
    archivedCount: number;
    edgesCount: number;
  } {
    const rows = (
      scope
        ? this.db
            .prepare(`SELECT status, COUNT(*) as cnt FROM memories WHERE scope = ? GROUP BY status`)
            .all(scope.toLowerCase())
        : this.db.prepare(`SELECT status, COUNT(*) as cnt FROM memories GROUP BY status`).all()
    ) as Array<{ status: string; cnt: number }>;

    let activeCount = 0;
    let supersededCount = 0;
    let archivedCount = 0;
    for (const r of rows) {
      if (r.status === 'active') activeCount = Number(r.cnt);
      else if (r.status === 'superseded') supersededCount = Number(r.cnt);
      else if (r.status === 'archived') archivedCount = Number(r.cnt);
    }

    const edgeRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM memory_edges`)
      .get() as { cnt: number };

    return {
      activeCount,
      supersededCount,
      archivedCount,
      edgesCount: Number(edgeRow?.cnt ?? 0),
    };
  }

  public close(): void {
    this.db.close();
  }
}
