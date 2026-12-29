import { splitIdentifierAndCjkTokens } from '../utils/tokenizer.js';

export const EMBEDDING_DIM = 384;

/**
 * Bilingual Software Architecture Concept Synsets:
 * Bridges cross-lingual & cross-terminology semantic gaps (e.g. "数据库选型" <-> "PostgreSQL / MySQL")
 * completely offline in < 0.2ms without requiring an external cloud embedding API.
 */
const CONCEPT_SYNSETS: Array<{ conceptId: string; triggers: RegExp }> = [
  {
    conceptId: '__concept_database__',
    triggers: /\b(?:db|database|sql|mysql|postgres|postgresql|sqlite|mongodb|mariadb|tidb|datasource|jdbc)\b|数据库|数据表|存储引擎/i,
  },
  {
    conceptId: '__concept_foreign_key__',
    triggers: /\b(?:foreign[_-\s]?key|fk|referential|cascade)\b|外键|物理外键|级联/i,
  },
  {
    conceptId: '__concept_cache__',
    triggers: /\b(?:cache|caching|redis|memcached|caffeine|lru|ttl)\b|缓存|过期时间/i,
  },
  {
    conceptId: '__concept_auth__',
    triggers: /\b(?:auth|authentication|authorization|jwt|oauth|oauth2|token|session|rbac|sso)\b|鉴权|认证|登录|权限|令牌/i,
  },
  {
    conceptId: '__concept_error_handling__',
    triggers: /\b(?:error|exception|throw|catch|fallback|retry|circuit[_-\s]?breaker)\b|异常|报错|错误处理|重试|熔断/i,
  },
  {
    conceptId: '__concept_timeout__',
    triggers: /\b(?:timeout|deadline|latency|slow|sla)\b|超时|延迟|慢查询/i,
  },
  {
    conceptId: '__concept_frontend_style__',
    triggers: /\b(?:css|tailwind|tailwindcss|scss|styled|theme|ui|shadcn)\b|样式|前端|主题|组件库/i,
  },
  {
    conceptId: '__concept_agent_tool__',
    triggers: /\b(?:agent|react|tool|tool[_-\s]?call|mcp|skill|prompt|llm|model)\b|智能体|大模型|工具调用|提示词/i,
  },
  {
    conceptId: '__concept_java_runtime__',
    triggers: /\b(?:java|jdk|jvm|spring|springboot|maven|gradle)\b/i,
  },
  {
    conceptId: '__concept_package_mgr__',
    triggers: /\b(?:npm|pnpm|yarn|bun|cargo|pip|uv)\b|包管理|依赖安装/i,
  },
  {
    conceptId: '__concept_pipeline_flow__',
    triggers: /\b(?:pipeline|workflow|orchestrator|stage|runner|main|entrypoint|execute|step)\b|执行链路|调用链|主流程|流程|入口|管线|调度/i,
  },
  {
    conceptId: '__concept_ml_train_infer__',
    triggers: /\b(?:train|trainer|corrector|calibrator|infer|inference|decode|ocr|engine|evaluate|corpus)\b|训练|推理|校准|纠错|识别|评估|语料/i,
  },
];

// Fast 32-bit FNV-1a with two independent seeds for Signed Random Projection (Weinberger et al. Feature Hashing)
function fnv1a(str: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function accumulateFeature(vec: Float32Array, feature: string, weight: number): void {
  const hIdx = fnv1a(feature, 0x811c9dc5) % EMBEDDING_DIM;
  const sign = (fnv1a(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
  vec[hIdx] += sign * weight;
}

/**
 * Computes a deterministic 384-dim L2-normalized dense semantic feature vector
 * combining word/identifier subtokens, word bigrams, character n-grams, and bilingual architecture concept synsets.
 */
export function computeSemanticVector(text: string): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIM);
  if (!text || !text.trim()) return vec;

  const tokens = splitIdentifierAndCjkTokens(text);

  // 1. Subtoken unigrams & bigrams
  for (let i = 0; i < tokens.length; i++) {
    accumulateFeature(vec, `w:${tokens[i]}`, 2.2);
    if (i + 1 < tokens.length) {
      accumulateFeature(vec, `bg:${tokens[i]}_${tokens[i + 1]}`, 1.5);
    }
  }

  // 2. Character 3-grams & 4-grams over normalized text (captures morphological stems & fuzzy matches)
  const compact = text.toLowerCase().replace(/\s+/g, ' ').trim();
  for (let i = 0; i <= compact.length - 3; i++) {
    accumulateFeature(vec, `c3:${compact.slice(i, i + 3)}`, 0.75);
    if (i <= compact.length - 4) {
      accumulateFeature(vec, `c4:${compact.slice(i, i + 4)}`, 0.65);
    }
  }

  // 3. Bilingual Architectural Concept Expansion
  for (const syn of CONCEPT_SYNSETS) {
    if (syn.triggers.test(text)) {
      accumulateFeature(vec, syn.conceptId, 3.4);
    }
  }

  // L2 Normalize to unit sphere
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 1e-9) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      vec[i] *= invNorm;
    }
  }

  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

export function vectorToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
