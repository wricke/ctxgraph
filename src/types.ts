export type SupportedLanguage =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'java'
  | 'python'
  | 'go'
  | 'rust';

export type SymbolKind =
  | 'class'
  | 'interface'
  | 'enum'
  | 'struct'
  | 'trait'
  | 'function'
  | 'method'
  | 'type';

export interface CodeSymbolNode {
  /** Globally unique ID within workspace: `${relPath}#${qualifiedName}:${startLine}` */
  id: string;
  filePath: string;
  language: SupportedLanguage;
  kind: SymbolKind;
  name: string;
  qualifiedName: string;
  parentName?: string;
  startLine: number;
  endLine: number;
  startIndex: number;
  endIndex: number;
  /** Byte/char offsets of the collapsible body block (`{ ... }` or Python suite) if collapsible */
  bodyStartIndex?: number;
  bodyEndIndex?: number;
  /** Clean declaration signature (+ brief leading doc comment if present) */
  signature: string;
  /** Compact static AST telemetry of the hidden body (compute/IO tags, loop count, key calls) */
  bodyProfile?: string;
  /** Outgoing identifier/type names referenced inside this symbol */
  references: string[];
  tokenCostFull: number;
  tokenCostSkeleton: number;
}

export interface ParsedFileRecord {
  relPath: string;
  absPath: string;
  language: SupportedLanguage;
  mtimeMs: number;
  source: string;
  rawTokens: number;
  /** Brief top-of-file module docstring summary if present */
  moduleDoc?: string;
  importsSummary: string;
  /** Lowercased identifier & module tokens explicitly imported by this file (for cross-file scope resolution) */
  importedTokens?: string[];
  importSpan?: { startIndex: number; endIndex: number };
  symbols: CodeSymbolNode[];
}

export type SymbolFidelity = 'full' | 'skeleton' | 'omit';

export interface RankedSymbolAllocation {
  symbol: CodeSymbolNode;
  pprScore: number;
  seedScore: number;
  fidelity: Exclude<SymbolFidelity, 'omit'>;
  allocatedTokens: number;
}

export interface CompressionReport {
  workspacePath: string;
  query: string;
  filesScanned: number;
  totalSymbols: number;
  totalDependencyEdges: number;
  rawWorkspaceTokens: number;
  touchedFilesRawTokens: number;
  compressedTokens: number;
  tokenBudget: number;
  savingsVsWorkspacePercent: number;
  savingsVsTouchedFilesPercent: number;
  fullSymbolsCount: number;
  skeletonSymbolsCount: number;
  elapsedMs: number;
  topRankedSymbols: Array<{
    qualifiedName: string;
    filePath: string;
    fidelity: 'full' | 'skeleton';
    pprScore: number;
  }>;
  compressedContext: string;
}

export type MemoryCategory =
  | 'architecture'
  | 'convention'
  | 'decision'
  | 'bugfix'
  | 'preference';

export type MemoryStatus = 'active' | 'superseded' | 'archived';

export interface MemoryNode {
  id: string;
  scope: string;
  category: MemoryCategory;
  subject: string;
  predicate: string;
  objectValue: string;
  content: string;
  importance: number;
  status: MemoryStatus;
  supersededBy: string | null;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface RememberInput {
  content: string;
  category?: MemoryCategory;
  scope?: string;
  subject?: string;
  predicate?: string;
  objectValue?: string;
  importance?: number;
}

export interface RememberResult {
  node: MemoryNode;
  supersededNodes: MemoryNode[];
}

export interface RecallHit {
  node: MemoryNode;
  rrfScore: number;
  bm25Rank: number | null;
  vectorSimilarity: number;
  supersededHistory?: string[];
}
