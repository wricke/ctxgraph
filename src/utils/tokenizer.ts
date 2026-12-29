const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * High-speed BPE token count estimator calibrated against `cl100k_base` / `o200k_base`
 * across source code (Java, TS, Python, Rust), punctuation, and CJK text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let punctCount = 0;
  let asciiAlnumRuns = 0;
  let inAlnum = false;
  let currentRunLen = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      if (inAlnum) {
        asciiAlnumRuns += Math.ceil(currentRunLen / 4.2);
        inAlnum = false;
        currentRunLen = 0;
      }
      cjkCount++;
    } else if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95
    ) {
      inAlnum = true;
      currentRunLen++;
    } else {
      if (inAlnum) {
        asciiAlnumRuns += Math.ceil(currentRunLen / 4.2);
        inAlnum = false;
        currentRunLen = 0;
      }
      if (code !== 32 && code !== 9 && code !== 13) {
        punctCount++;
      }
    }
  }
  if (inAlnum) {
    asciiAlnumRuns += Math.ceil(currentRunLen / 4.2);
  }

  // Average ~1.35 BPE tokens per CJK char, ~0.62 per punctuation/newline cluster, plus identifier subwords
  return Math.max(1, Math.round(asciiAlnumRuns + cjkCount * 1.35 + punctCount * 0.58));
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'are',
  'was',
  'were',
  'have',
  'has',
  'had',
  'not',
  'but',
  'what',
  'when',
  'where',
  'how',
  'why',
  'can',
  'will',
  'should',
  'would',
  'could',
  'public',
  'private',
  'protected',
  'static',
  'final',
  'const',
  'let',
  'var',
  'void',
  'return',
  'class',
  'interface',
  'function',
  'import',
  'export',
]);

/**
 * Splits CamelCase, PascalCase, snake_case, and CJK phrases into normalized search tokens
 * (including CJK unigrams + bigrams) so SQLite FTS5 BM25 & PageRank seeding work across English + Chinese + Code!
 */
export function splitIdentifierAndCjkTokens(input: string): string[] {
  if (!input) return [];
  const tokens: string[] = [];

  // 1. Extract ASCII identifiers and split camelCase / acronyms (`ReActAgent` -> `re`, `act`, `agent`, `reactagent`)
  const asciiMatches = input.match(/[A-Za-z0-9_]+/g) ?? [];
  for (const raw of asciiMatches) {
    const lowerWhole = raw.toLowerCase().replace(/^_+|_+$/g, '');
    if (lowerWhole.length >= 2 && !STOP_WORDS.has(lowerWhole)) {
      tokens.push(lowerWhole);
    }
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[_\s]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2 && !STOP_WORDS.has(s));

    for (const p of parts) {
      if (p !== lowerWhole) tokens.push(p);
    }
  }

  // 2. Extract contiguous CJK spans -> emit unigrams + bigrams (`物理外键` -> `物理`, `理外`, `外键`, `物`, `理`, `外`, `键`)
  const cjkSpans = input.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const span of cjkSpans) {
    for (let i = 0; i < span.length; i++) {
      if (CJK_RE.test(span[i])) {
        tokens.push(span[i]);
      }
      if (i + 1 < span.length) {
        tokens.push(span.slice(i, i + 2));
      }
    }
  }

  return Array.from(new Set(tokens));
}

export function buildFts5IndexString(input: string): string {
  return splitIdentifierAndCjkTokens(input).join(' ');
}

export function buildFts5MatchQuery(query: string): string {
  const toks = splitIdentifierAndCjkTokens(query)
    .map((t) => t.replace(/[^a-z0-9\u4e00-\u9fff_]/gi, ''))
    .filter((t) => t.length >= 1)
    .slice(0, 24);
  if (toks.length === 0) return '';
  return toks.map((t) => `"${t}"`).join(' OR ');
}
