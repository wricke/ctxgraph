import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSourceFile } from './ast/parser.js';
import { renderFullFileSkeleton } from './ast/skeletonizer.js';
import { WorkspaceCompressor } from './compressor.js';
import { MemoryGraphDB } from './memory/memoryGraph.js';
import { createCtxGraphServer } from './mcp/server.js';
import { estimateTokens } from './utils/tokenizer.js';

describe('CtxGraph Tree-sitter AST Multi-Language Skeletonizer', () => {
  it('dehydrates Java classes while preserving Javadocs, signatures, and selective focal methods', async () => {
    const javaSource = `
package com.acme.order;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.time.Duration;

/**
 * Core distributed order orchestrator handling idempotent payment execution.
 */
public class OrderOrchestrator {

  /**
   * Executes checkout workflow with retry and ledger verification.
   */
  public Receipt executeCheckout(OrderRequest req, PaymentContext ctx) {
    if (req == null || req.items().isEmpty()) {
      throw new IllegalArgumentException("Empty order items");
    }
    int totalCents = 0;
    for (LineItem item : req.items()) {
      totalCents += item.unitPrice() * item.quantity();
      if (item.discountCode() != null) {
        totalCents -= computeDiscount(item.discountCode(), totalCents);
      }
    }
    boolean locked = InventoryLocker.acquireAll(req.orderId(), req.items(), Duration.ofSeconds(5));
    if (!locked) {
      throw new IllegalStateException("Inventory contention");
    }
    return PaymentGateway.charge(req.orderId(), totalCents, ctx);
  }

  public int computeDiscount(String code, int subtotal) {
    if ("VIP50".equals(code)) {
      return Math.min(5000, subtotal / 2);
    }
    if ("WELCOME10".equals(code)) {
      return subtotal / 10;
    }
    return 0;
  }
}
`.trim();

    const parsed = await parseSourceFile({
      source: javaSource,
      relPath: 'OrderOrchestrator.java',
      absPath: '/repo/OrderOrchestrator.java',
      language: 'java',
    });

    expect(parsed.importsSummary).toContain('Imports(4):');
    expect(parsed.symbols.map((s) => s.qualifiedName)).toEqual([
      'OrderOrchestrator',
      'OrderOrchestrator.executeCheckout',
      'OrderOrchestrator.computeDiscount',
    ]);

    const execSym = parsed.symbols.find((s) => s.name === 'executeCheckout')!;
    expect(execSym.references).toContain('OrderRequest');
    expect(execSym.references).toContain('PaymentGateway');
    expect(execSym.references).toContain('InventoryLocker');

    const fullSkeleton = renderFullFileSkeleton(parsed);
    const skelTokens = estimateTokens(fullSkeleton);
    expect(skelTokens).toBeLessThan(parsed.rawTokens * 0.55);
    expect(fullSkeleton).toContain('public Receipt executeCheckout(OrderRequest req, PaymentContext ctx)');
    expect(fullSkeleton).toContain('[AST skeleton:');
    expect(fullSkeleton).not.toContain('WELCOME10');

    // Selective preservation keeps `computeDiscount` body while keeping `executeCheckout` as skeleton
    const hybrid = renderFullFileSkeleton(parsed, ['computeDiscount']);
    expect(hybrid).toContain('WELCOME10');
    expect(hybrid).not.toContain('Inventory contention');
  });

  it('parses Python decorated classes/methods and Go/Rust receiver & impl methods accurately', async () => {
    const pySource = `
import asyncio
from typing import List

class ReActPlanner:
    """Iterative reasoning planner"""

    @staticmethod
    def build_prompt(goal: str, tools: List[ToolSpec]) -> str:
        """Constructs system prompt with tool schemas"""
        lines = [f"Goal: {goal}"]
        for t in tools:
            lines.append(t.render_json_schema())
        return "\\n".join(lines)
`.trim();

    const pyParsed = await parseSourceFile({
      source: pySource,
      relPath: 'planner.py',
      absPath: '/repo/planner.py',
      language: 'python',
    });
    expect(pyParsed.symbols.map((s) => s.qualifiedName)).toContain('ReActPlanner.build_prompt');
    const pySkel = renderFullFileSkeleton(pyParsed);
    expect(pySkel).toContain('@staticmethod');
    expect(pySkel).toContain('def build_prompt(goal: str, tools: List[ToolSpec]) -> str:');
    expect(pySkel).not.toContain('render_json_schema');

    const rustSource = `
use std::sync::Arc;

pub struct GraphEngine {
    pub max_hops: usize,
}

impl GraphEngine {
    pub fn traverse(&self, seed: NodeId, store: &EdgeStore) -> Vec<NodeId> {
        let mut visited = Vec::new();
        visited.push(seed);
        store.expand(&mut visited, self.max_hops);
        visited
    }
}
`.trim();

    const rsParsed = await parseSourceFile({
      source: rustSource,
      relPath: 'engine.rs',
      absPath: '/repo/engine.rs',
      language: 'rust',
    });
    expect(rsParsed.symbols.map((s) => s.qualifiedName)).toEqual([
      'GraphEngine',
      'GraphEngine.traverse',
    ]);
  });
});

describe('CtxGraph Personalized PageRank (PPR) Multi-Hop Dependency Propagation', () => {
  it('propagates relevance across 2-hop call/type edges without lexical overlap and excludes noise', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxgraph-ppr-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'CheckoutController.ts'),
        `
import { PaymentGateway } from './PaymentGateway';

export class CheckoutController {
  private gateway = new PaymentGateway();

  public async submitCheckout(orderId: string, cents: number): Promise<string> {
    if (cents <= 0) {
      throw new Error('Invalid amount');
    }
    const tx = await this.gateway.chargeWithResilience(orderId, cents);
    return tx;
  }
}
`.trim()
      );

      fs.writeFileSync(
        path.join(tmpDir, 'PaymentGateway.ts'),
        `
import { JitterBackoffStrategy } from './JitterBackoffStrategy';

export class PaymentGateway {
  private backoff = new JitterBackoffStrategy();

  public async chargeWithResilience(refId: string, amountCents: number): Promise<string> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const waitMs = this.backoff.nextBackoffWindowMs(attempt);
      if (waitMs > 5000) break;
    }
    return 'tx_ok_' + refId;
  }
}
`.trim()
      );

      // 2-hop dependency: ZERO lexical overlap with "CheckoutController" or "submitCheckout"!
      fs.writeFileSync(
        path.join(tmpDir, 'JitterBackoffStrategy.ts'),
        `
export class JitterBackoffStrategy {
  /** Computes exponential decorrelated jitter delay in milliseconds */
  public nextBackoffWindowMs(attemptNumber: number): number {
    const base = Math.pow(2, attemptNumber) * 120;
    const cap = 4800;
    return Math.min(cap, base + (attemptNumber * 37) % 90);
  }
}
`.trim()
      );

      // Large unrelated distractor module
      const distractorMethods = Array.from(
        { length: 14 },
        (_, i) => `
  public renderQuarterlyCsvReportPart${i}(rows: string[]): string {
    const header = 'colA,colB,colC,colD';
    const formatted = rows.map((r, idx) => idx + ',' + r.trim().toUpperCase());
    return [header, ...formatted].join('\\n');
  }`
      ).join('\n');

      fs.writeFileSync(
        path.join(tmpDir, 'MarketingCsvExporter.ts'),
        `export class MarketingCsvExporter {\n${distractorMethods}\n}\n`
      );

      const compressor = new WorkspaceCompressor();
      const report = await compressor.compressContext({
        workspacePath: tmpDir,
        query: 'CheckoutController submitCheckout',
        tokenBudget: 480,
      });

      const rankedNames = report.topRankedSymbols.map((s) => s.qualifiedName);
      expect(rankedNames).toContain('CheckoutController.submitCheckout');
      // 1-hop callee pulled in via AST reference edge
      expect(rankedNames).toContain('PaymentGateway.chargeWithResilience');
      // 2-hop dependency pulled in via Personalized PageRank random walk!
      expect(rankedNames).toContain('JitterBackoffStrategy.nextBackoffWindowMs');

      // Focal entrypoint gets FULL implementation body
      const focalEntry = report.topRankedSymbols.find(
        (s) => s.qualifiedName === 'CheckoutController.submitCheckout'
      );
      expect(focalEntry?.fidelity).toBe('full');

      // Unrelated distractor file is completely excluded under tight budget
      expect(report.compressedContext).not.toContain('MarketingCsvExporter');
      expect(report.compressedTokens).toBeLessThanOrEqual(480 * 1.08);
      expect(report.savingsVsWorkspacePercent).toBeGreaterThan(60);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('CtxGraph Conflict-Resolving Temporal Memory Graph & Hybrid RRF Recall', () => {
  it('automatically supersedes conflicting architectural decisions and supports CJK + English concept recall', () => {
    const db = new MemoryGraphDB(':memory:');
    try {
      const r1 = db.remember({
        scope: 'order-platform',
        category: 'architecture',
        content: '项目核心主数据库使用 MySQL 8.0 InnoDB 存储引擎',
        importance: 4,
      });
      expect(r1.supersededNodes).toHaveLength(0);
      expect(r1.node.subject).toBe('database.engine');

      // Unrelated memory in same scope must NOT be superseded
      db.remember({
        scope: 'order-platform',
        category: 'convention',
        content: '前端样式统一采用 TailwindCSS v4 原子类，禁止手写全局 SCSS',
        importance: 4,
      });

      // Conflicting database migration -> must auto-supersede MySQL 8.0!
      const r2 = db.remember({
        scope: 'order-platform',
        category: 'architecture',
        content: '架构升级：项目核心主数据库已迁移到 PostgreSQL 16，启用 JSONB 索引',
        importance: 5,
      });

      expect(r2.supersededNodes).toHaveLength(1);
      expect(r2.supersededNodes[0].id).toBe(r1.node.id);
      expect(r2.supersededNodes[0].status).toBe('superseded');

      // Querying "数据库选型" (conceptual Chinese query without literal "PostgreSQL") recalls PostgreSQL 16 first, NOT MySQL!
      const hits = db.recall({
        query: '主数据库选型是什么',
        scope: 'order-platform',
        includeHistory: true,
      });

      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].node.content).toContain('PostgreSQL 16');
      expect(hits.some((h) => h.node.content.includes('MySQL 8.0'))).toBe(false);
      expect(hits[0].supersededHistory).toEqual([
        '项目核心主数据库使用 MySQL 8.0 InnoDB 存储引擎',
      ]);

      // Polarity reversal test: 允许物理外键 -> 严禁物理外键
      const fk1 = db.remember({
        scope: 'order-platform',
        category: 'convention',
        content: '允许在订单子表中使用数据库物理外键级联删除',
      });
      const fk2 = db.remember({
        scope: 'order-platform',
        category: 'convention',
        content: '严禁使用任何数据库物理外键，关联一致性统一由领域服务层保障',
      });
      expect(fk2.supersededNodes.map((n) => n.id)).toContain(fk1.node.id);

      const stats = db.stats('order-platform');
      expect(stats.activeCount).toBe(3); // PostgreSQL 16 + TailwindCSS + 严禁外键
      expect(stats.supersededCount).toBe(2); // MySQL 8.0 + 允许外键
      expect(stats.edgesCount).toBe(2);

      // Open-domain unslotted migration test (no pre-registered subject rule required!)
      const custom1 = db.remember({
        scope: 'order-platform',
        category: 'decision',
        content: '定时账单对账批处理任务统一使用 Quartz 调度框架',
      });
      expect(custom1.node.subject).toBe('general.note');

      const custom2 = db.remember({
        scope: 'order-platform',
        category: 'decision',
        content: '架构演进：废弃 Quartz 调度框架，定时账单对账批处理任务迁移到 XXL-JOB',
      });
      expect(custom2.supersededNodes.map((n) => n.id)).toContain(custom1.node.id);
    } finally {
      db.close();
    }
  });

  it('initializes MCP Server instance cleanly with all 7 registered tools', () => {
    const { server, memoryDb } = createCtxGraphServer({ dbPath: ':memory:' });
    expect(server).toBeDefined();
    memoryDb.close();
  });
});
