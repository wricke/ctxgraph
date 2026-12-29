import path from 'node:path';
import { createRequire } from 'node:module';
import Parser from 'web-tree-sitter';
import {
  CodeSymbolNode,
  ParsedFileRecord,
  SupportedLanguage,
  SymbolKind,
} from '../types.js';
import { estimateTokens } from '../utils/tokenizer.js';
import { formatSymbolSkeleton } from './skeletonizer.js';

type SyntaxNode = Parser.SyntaxNode;

const EXTENSION_TO_LANG: Record<string, SupportedLanguage> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'tsx',
  '.java': 'java',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
};

export function detectLanguageFromPath(filePath: string): SupportedLanguage | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.min.js') || lower.endsWith('.bundle.js')) return null;
  const ext = path.extname(lower);
  return EXTENSION_TO_LANG[ext] ?? null;
}

const IGNORED_REF_NAMES = new Set([
  // Common primitives & built-ins across Java / TS / Python / Go / Rust
  'this',
  'super',
  'self',
  'cls',
  'null',
  'nil',
  'None',
  'true',
  'false',
  'True',
  'False',
  'undefined',
  'void',
  'int',
  'long',
  'double',
  'float',
  'boolean',
  'bool',
  'byte',
  'char',
  'short',
  'str',
  'string',
  'String',
  'number',
  'bigint',
  'symbol',
  'any',
  'unknown',
  'never',
  'object',
  'Object',
  'Promise',
  'Array',
  'Map',
  'Set',
  'List',
  'Dict',
  'Optional',
  'Result',
  'Option',
  'Vec',
  'Box',
  'Arc',
  'Rc',
  'error',
  'Error',
  'Exception',
  'RuntimeException',
  'console',
  'System',
  'Math',
  'JSON',
  'Date',
  'u8',
  'u16',
  'u32',
  'u64',
  'usize',
  'i8',
  'i16',
  'i32',
  'i64',
  'isize',
  'f32',
  'f64',
  'int32',
  'int64',
  'uint32',
  'uint64',
  'float32',
  'float64',
  'override',
  'Override',
  'Deprecated',
  'SuppressWarnings',
  'Autowired',
  'Slf4j',
  'Data',
  'Getter',
  'Setter',
  'Builder',
]);

let initPromise: Promise<string> | null = null;
const languageCache = new Map<SupportedLanguage, Promise<Parser.Language>>();
const parserCache = new Map<SupportedLanguage, Parser>();

async function ensureTreeSitterInitialized(): Promise<string> {
  if (!initPromise) {
    initPromise = (async () => {
      await Parser.init();
      const req = createRequire(import.meta.url);
      const wasmsPkgPath = req.resolve('tree-sitter-wasms/package.json');
      return path.join(path.dirname(wasmsPkgPath), 'out');
    })();
  }
  return initPromise;
}

async function getParserForLanguage(lang: SupportedLanguage): Promise<Parser> {
  const existingParser = parserCache.get(lang);
  if (existingParser) return existingParser;

  const wasmsOutDir = await ensureTreeSitterInitialized();
  let langPromise = languageCache.get(lang);
  if (!langPromise) {
    const wasmFile = path.join(wasmsOutDir, `tree-sitter-${lang}.wasm`);
    langPromise = Parser.Language.load(wasmFile);
    languageCache.set(lang, langPromise);
  }

  const loadedLanguage = await langPromise;
  const cachedAgain = parserCache.get(lang);
  if (cachedAgain) return cachedAgain;

  const parser = new Parser();
  parser.setLanguage(loadedLanguage);
  parserCache.set(lang, parser);
  return parser;
}

const COMMENT_NODE_TYPES = new Set(['comment', 'block_comment', 'line_comment']);

/**
 * Captures an immediately preceding Javadoc / JSDoc / doc comment (if within 2 lines above `node`),
 * compacting long multi-line docblocks to their essential 2 summary lines so signatures stay dense.
 */
function extractLeadingDocComment(node: SyntaxNode): string {
  const targetNode =
    node.parent &&
    (node.parent.type === 'export_statement' || node.parent.type === 'decorated_definition')
      ? node.parent
      : node;

  const prev = targetNode.previousNamedSibling;
  if (!prev || !COMMENT_NODE_TYPES.has(prev.type)) return '';

  const lineGap = targetNode.startPosition.row - prev.endPosition.row;
  if (lineGap > 2) return '';

  const raw = prev.text.trim();
  // Ignore file-top license / copyright banners
  if (/copyright|licensed under|apache license|mit license|spdx-license/i.test(raw)) {
    return '';
  }

  const rawLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length <= 3) {
    return rawLines.join('\n');
  }

  // Condense verbose 15-line Javadocs to first meaningful description lines
  const meaningful = rawLines
    .map((l) => l.replace(/^\/\*\*?|\*\/$/g, '').replace(/^\*\s?/, '').trim())
    .filter((l) => l.length > 0 && !l.startsWith('@param') && !l.startsWith('@return'));

  if (meaningful.length === 0) return '';
  const summary = meaningful.slice(0, 2).join(' ');
  return `/** ${summary.slice(0, 180)}${summary.length > 180 ? '...' : ''} */`;
}

const REF_IDENTIFIER_TYPES = [
  'identifier',
  'type_identifier',
  'field_identifier',
  'property_identifier',
];

const LOOP_NODE_TYPES = [
  'for_statement',
  'for_in_statement',
  'enhanced_for_statement',
  'while_statement',
  'for_expression',
  'loop_expression',
];

const CALL_NODE_TYPES = [
  'call',
  'call_expression',
  'method_invocation',
];

const TRIVIAL_CALL_NAMES = new Set([
  'print',
  'println',
  'printf',
  'len',
  'str',
  'int',
  'float',
  'bool',
  'list',
  'dict',
  'set',
  'tuple',
  'range',
  'enumerate',
  'zip',
  'min',
  'max',
  'sum',
  'abs',
  'round',
  'append',
  'extend',
  'get',
  'items',
  'keys',
  'values',
  'join',
  'split',
  'strip',
  'replace',
  'format',
  'push',
  'pop',
  'map',
  'filter',
  'reduce',
  'forEach',
  'slice',
  'log',
  'info',
  'debug',
  'warn',
  'error',
  'Path',
  'isinstance',
  'getattr',
  'setattr',
  'hasattr',
  'super',
]);

/**
 * Statically extracts a compact ~8-12 token execution profile from a collapsible AST body:
 * surfaces compute/IO side-effect classes (GPU/DL, CPU/num, subproc, net/HTTP, DB/SQL, file-IO),
 * loop counts, and key internal domain calls so skeletonized functions never hide cost/side-effects.
 */
function extractAstBodyProfile(bodyNode: SyntaxNode | null, selfName: string): string | undefined {
  if (!bodyNode) return undefined;
  const text = bodyNode.text;
  if (text.length < 24) return undefined;

  const tags: string[] = [];
  const hasGpuDl =
    /\b(?:torch|cuda|safetensors|peft|lora|qlora|vllm|transformers|AutoModel|AutoProcessor|Qwen2_5_VL|backward|optimizer\.step|no_grad|inference_mode|generate)\b/.test(
      text
    );
  if (hasGpuDl) {
    tags.push('GPU/DL');
  } else if (/\b(?:np\.|numpy|scipy|linalg|sklearn|irls|isotonic|fista)\b/i.test(text)) {
    tags.push('CPU/num');
  }

  if (/\b(?:subprocess|Popen|execSync|execFile|spawn|ProcessBuilder|Command::new)\b/.test(text)) {
    tags.push('subproc');
  }
  if (/\b(?:fetch|axios|httpx|requests\.|aiohttp|HttpClient|grpc|WebSocket)\b/.test(text)) {
    tags.push('net/HTTP');
  }
  if (/\b(?:SELECT\s+\S+\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET)\b/.test(text) || /\b(?:sqlite|DatabaseSync|jdbc|prisma|sqlalchemy)\b/i.test(text)) {
    tags.push('DB/SQL');
  }
  if (
    /\b(?:read_jsonl|write_jsonl|open\(|readFileSync|writeFileSync|json\.load|json\.dump|yaml\.safe_load|parquet|read_csv|to_csv)\b/.test(
      text
    )
  ) {
    tags.push('file-IO');
  }
  if (
    /\b(?:ThreadPoolExecutor|ProcessPoolExecutor|asyncio\.gather|Promise\.all|CompletableFuture|tokio::spawn)\b/.test(
      text
    )
  ) {
    tags.push('parallel');
  }

  const loops = bodyNode.descendantsOfType(LOOP_NODE_TYPES).length;
  if (loops > 0) {
    tags.push(`loops:${loops}`);
  }

  const callNodes = bodyNode.descendantsOfType(CALL_NODE_TYPES);
  const keyCalls: string[] = [];
  const seenCalls = new Set<string>();

  for (let i = 0; i < callNodes.length && keyCalls.length < 4; i++) {
    const fnNode =
      callNodes[i].childForFieldName('function') ??
      callNodes[i].childForFieldName('name') ??
      callNodes[i].firstNamedChild;
    if (!fnNode) continue;
    const rawFn = fnNode.text.trim();
    // Extract trailing method/function identifier (`self.engine.run_batch` -> `run_batch`)
    const leaf = rawFn.split(/[.::]/).pop()?.trim() ?? '';
    if (
      leaf.length >= 3 &&
      leaf !== selfName &&
      !TRIVIAL_CALL_NAMES.has(leaf) &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(leaf) &&
      !seenCalls.has(leaf)
    ) {
      seenCalls.add(leaf);
      keyCalls.push(leaf);
    }
  }

  const parts: string[] = [];
  if (tags.length > 0) parts.push(tags.join(','));
  if (keyCalls.length > 0) parts.push(`calls: ${keyCalls.join(', ')}`);
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

function extractOutgoingReferences(node: SyntaxNode, selfName: string): string[] {
  const descendants = node.descendantsOfType(REF_IDENTIFIER_TYPES);
  const refs = new Set<string>();

  for (let i = 0; i < descendants.length; i++) {
    const name = descendants[i].text;
    if (
      name.length >= 2 &&
      name !== selfName &&
      !IGNORED_REF_NAMES.has(name) &&
      !/^[A-Z0-9_]{1,2}$/.test(name)
    ) {
      refs.add(name);
      if (refs.size >= 64) break;
    }
  }

  return Array.from(refs);
}

const IMPORT_NODE_TYPES = new Set([
  'import_declaration',
  'import_statement',
  'import_from_statement',
  'use_declaration',
]);

function extractImportsSummary(
  root: SyntaxNode,
  source: string
): {
  summary: string;
  importedTokens: string[];
  span?: { startIndex: number; endIndex: number };
} {
  const importNodes: SyntaxNode[] = [];
  for (const child of root.namedChildren) {
    if (IMPORT_NODE_TYPES.has(child.type)) {
      importNodes.push(child);
    }
  }

  if (importNodes.length === 0) {
    return { summary: '', importedTokens: [] };
  }

  const importedTokenSet = new Set<string>();
  for (const imp of importNodes) {
    const rawImp = source.slice(imp.startIndex, imp.endIndex);
    const words = rawImp.match(/[A-Za-z0-9_]+/g) ?? [];
    for (const w of words) {
      if (
        w.length >= 2 &&
        w !== 'import' &&
        w !== 'from' &&
        w !== 'use' &&
        w !== 'as' &&
        w !== 'static' &&
        w !== 'type' &&
        w !== 'pathlib' &&
        w !== 'Path' &&
        w !== 'typing'
      ) {
        // Preserve exact case for symbol matching (`Path` != `path`), plus module stem token
        importedTokenSet.add(w);
      }
    }
  }

  const startIndex = importNodes[0].startIndex;
  const endIndex = importNodes[importNodes.length - 1].endIndex;
  const targets: string[] = [];

  for (const imp of importNodes.slice(0, 8)) {
    const compact = source
      .slice(imp.startIndex, imp.endIndex)
      .replace(/\s+/g, ' ')
      .replace(/;$/, '')
      .trim();
    // Extract concise leaf identifier or module basename to minimize token overhead
    const leafMatch =
      compact.match(/\{([^}]+)\}/)?.[1]?.trim() ||
      compact.match(/([A-Za-z0-9_*]+)\s*['"]?$/)?.[1] ||
      compact;
    const shortTarget = leafMatch.length > 24 ? `${leafMatch.slice(0, 22)}..` : leafMatch;
    targets.push(shortTarget);
  }

  const more = importNodes.length > 6 ? `, +${importNodes.length - 6}` : '';
  const summary = `[Imports(${importNodes.length}): ${targets
    .slice(0, 6)
    .join(', ')}${more}]`;

  return {
    summary,
    importedTokens: Array.from(importedTokenSet),
    span: { startIndex, endIndex },
  };
}

function normalizeHeaderSignature(headerSlice: string, docComment: string): string {
  const cleanHeader = headerSlice
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();

  return docComment ? `${docComment}\n${cleanHeader}` : cleanHeader;
}

function extractFirstLinePythonDocstring(bodyNode: SyntaxNode | null): string {
  if (!bodyNode) return '';
  const firstStmt = bodyNode.firstNamedChild;
  if (!firstStmt || firstStmt.type !== 'expression_statement') return '';
  const strNode = firstStmt.firstNamedChild;
  if (!strNode || strNode.type !== 'string') return '';
  const raw = strNode.text
    .replace(/^("""|'''|"|')|("""|'''|"|')$/g, '')
    .trim()
    .split(/\r?\n/)[0]
    ?.trim();
  return raw ? `# Doc: ${raw.slice(0, 140)}` : '';
}

function extractModuleDocSummary(
  root: SyntaxNode,
  language: SupportedLanguage
): string | undefined {
  if (language === 'python') {
    const firstNamed = root.namedChildren.find((c) => c.type !== 'comment');
    if (firstNamed && firstNamed.type === 'expression_statement') {
      const strNode = firstNamed.firstNamedChild;
      if (strNode && strNode.type === 'string') {
        const line = strNode.text
          .replace(/^[rRuUbBfF]*("""|'''|"|')|("""|'''|"|')$/g, '')
          .trim()
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (line && !/copyright|license/i.test(line)) {
          return line.length > 140 ? `${line.slice(0, 137)}...` : line;
        }
      }
    }
  }
  const firstChild = root.firstNamedChild;
  if (firstChild && COMMENT_NODE_TYPES.has(firstChild.type) && firstChild.startPosition.row <= 2) {
    const raw = firstChild.text.trim();
    if (!/copyright|licensed under|apache license|mit license|spdx-license/i.test(raw)) {
      const firstLine = raw
        .split(/\r?\n/)
        .map((l) => l.replace(/^(\/\*\*?|\*\/|\*|\/\/|#)\s?/, '').trim())
        .find((l) => l.length > 4);
      if (firstLine) {
        return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
      }
    }
  }
  return undefined;
}

interface RawExtractedSymbol {
  kind: SymbolKind;
  name: string;
  parentName?: string;
  outerNode: SyntaxNode;
  bodyNode: SyntaxNode | null;
  docComment: string;
}

function collectSymbolsFromAst(
  root: SyntaxNode,
  language: SupportedLanguage
): RawExtractedSymbol[] {
  const results: RawExtractedSymbol[] = [];

  const pushSymbol = (item: RawExtractedSymbol) => {
    if (!item.name || item.name.length === 0) return;
    results.push(item);
  };

  // Unwrap `export_statement` (TS/JS) or `decorated_definition` (Python)
  const unwrapOuter = (node: SyntaxNode): { outer: SyntaxNode; inner: SyntaxNode } => {
    if (node.type === 'export_statement') {
      const decl =
        node.childForFieldName('declaration') ??
        node.namedChildren.find((c) => !COMMENT_NODE_TYPES.has(c.type) && c.type !== 'decorator');
      if (decl) return { outer: node, inner: decl };
    }
    if (node.type === 'decorated_definition') {
      const def = node.childForFieldName('definition');
      if (def) return { outer: node, inner: def };
    }
    return { outer: node, inner: node };
  };

  const visitContainerMembers = (
    bodyNode: SyntaxNode | null,
    parentName: string
  ) => {
    if (!bodyNode) return;
    for (const rawMember of bodyNode.namedChildren) {
      const { outer, inner } = unwrapOuter(rawMember);
      const t = inner.type;

      // Methods & constructors across Java, TS/JS, Python, Rust
      if (
        t === 'method_declaration' ||
        t === 'constructor_declaration' ||
        t === 'compact_constructor_declaration' ||
        t === 'method_definition' ||
        t === 'abstract_method_signature' ||
        t === 'function_definition' ||
        t === 'function_item' ||
        t === 'function_signature_item'
      ) {
        const nameNode = inner.childForFieldName('name');
        const mBody = inner.childForFieldName('body');
        const pyDoc = language === 'python' ? extractFirstLinePythonDocstring(mBody) : '';
        const doc = extractLeadingDocComment(outer) || pyDoc;
        if (nameNode) {
          pushSymbol({
            kind: 'method',
            name: nameNode.text,
            parentName,
            outerNode: outer,
            bodyNode: mBody,
            docComment: doc,
          });
        }
      } else if (t === 'public_field_definition' || t === 'field_definition') {
        // Class arrow-function methods in TS/React: `handleClick = async (e: Event) => { ... }`
        const val = inner.childForFieldName('value');
        const nameNode = inner.childForFieldName('name');
        if (val && (val.type === 'arrow_function' || val.type === 'function_expression') && nameNode) {
          pushSymbol({
            kind: 'method',
            name: nameNode.text,
            parentName,
            outerNode: outer,
            bodyNode: val.childForFieldName('body'),
            docComment: extractLeadingDocComment(outer),
          });
        }
      } else if (
        t === 'class_declaration' ||
        t === 'interface_declaration' ||
        t === 'enum_declaration' ||
        t === 'record_declaration'
      ) {
        // Nested inner classes/interfaces (very common in Java builders & DTOs!)
        const nameNode = inner.childForFieldName('name');
        const nestedBody = inner.childForFieldName('body');
        if (nameNode) {
          const kind: SymbolKind =
            t === 'interface_declaration'
              ? 'interface'
              : t === 'enum_declaration'
              ? 'enum'
              : 'class';
          pushSymbol({
            kind,
            name: nameNode.text,
            parentName,
            outerNode: outer,
            bodyNode: nestedBody,
            docComment: extractLeadingDocComment(outer),
          });
        }
      }
    }
  };

  for (const rawTop of root.namedChildren) {
    const { outer, inner } = unwrapOuter(rawTop);
    const t = inner.type;

    // 1. Classes / Interfaces / Enums / Records / Python classes / Rust structs & traits
    if (
      t === 'class_declaration' ||
      t === 'record_declaration' ||
      t === 'class_definition' ||
      t === 'interface_declaration' ||
      t === 'annotation_type_declaration' ||
      t === 'enum_declaration' ||
      t === 'struct_item' ||
      t === 'enum_item' ||
      t === 'trait_item'
    ) {
      const nameNode = inner.childForFieldName('name');
      const bodyNode = inner.childForFieldName('body');
      if (!nameNode) continue;

      const kind: SymbolKind =
        t === 'interface_declaration' || t === 'annotation_type_declaration'
          ? 'interface'
          : t === 'enum_declaration' || t === 'enum_item'
          ? 'enum'
          : t === 'struct_item'
          ? 'struct'
          : t === 'trait_item'
          ? 'trait'
          : 'class';

      const pyDoc = language === 'python' ? extractFirstLinePythonDocstring(bodyNode) : '';
      const doc = extractLeadingDocComment(outer) || pyDoc;

      pushSymbol({
        kind,
        name: nameNode.text,
        outerNode: outer,
        bodyNode,
        docComment: doc,
      });

      // Extract child methods inside classes / interfaces / traits
      if (
        kind === 'class' ||
        kind === 'interface' ||
        kind === 'trait' ||
        (language === 'java' && kind === 'enum')
      ) {
        visitContainerMembers(bodyNode, nameNode.text);
      }
      continue;
    }

    // 2. Rust `impl Foo` or `impl Trait for Foo` blocks -> extract methods under `Foo`
    if (t === 'impl_item') {
      const typeNode = inner.childForFieldName('type');
      const bodyNode = inner.childForFieldName('body');
      const targetName = typeNode
        ? typeNode.text.replace(/<.*$/, '').trim()
        : 'Impl';
      visitContainerMembers(bodyNode, targetName);
      continue;
    }

    // 3. Top-level functions (TS/JS, Python, Go, Rust)
    if (
      t === 'function_declaration' ||
      t === 'function_definition' ||
      t === 'function_item'
    ) {
      const nameNode = inner.childForFieldName('name');
      const bodyNode = inner.childForFieldName('body');
      if (nameNode) {
        const pyDoc = language === 'python' ? extractFirstLinePythonDocstring(bodyNode) : '';
        pushSymbol({
          kind: 'function',
          name: nameNode.text,
          outerNode: outer,
          bodyNode,
          docComment: extractLeadingDocComment(outer) || pyDoc,
        });
      }
      continue;
    }

    // 4. Go receiver methods: `func (s *Server) Start(ctx Context) error { ... }`
    if (t === 'method_declaration' && language === 'go') {
      const nameNode = inner.childForFieldName('name');
      const recvNode = inner.childForFieldName('receiver');
      const bodyNode = inner.childForFieldName('body');
      let recvTypeName: string | undefined;
      if (recvNode) {
        const typeIds = recvNode.descendantsOfType('type_identifier');
        if (typeIds.length > 0) recvTypeName = typeIds[typeIds.length - 1].text;
      }
      if (nameNode) {
        pushSymbol({
          kind: 'method',
          name: nameNode.text,
          parentName: recvTypeName,
          outerNode: outer,
          bodyNode,
          docComment: extractLeadingDocComment(outer),
        });
      }
      continue;
    }

    // 5. Go `type Foo struct / interface` declarations
    if (t === 'type_declaration' && language === 'go') {
      const specs = inner.descendantsOfType('type_spec');
      for (const spec of specs) {
        const nameNode = spec.childForFieldName('name');
        const typeVal = spec.childForFieldName('type');
        if (!nameNode) continue;
        const kind: SymbolKind =
          typeVal?.type === 'interface_type'
            ? 'interface'
            : typeVal?.type === 'struct_type'
            ? 'struct'
            : 'type';
        pushSymbol({
          kind,
          name: nameNode.text,
          outerNode: outer,
          bodyNode: null, // keep struct/interface field definitions visible in signature
          docComment: extractLeadingDocComment(outer),
        });
      }
      continue;
    }

    // 6. TypeScript / Rust type aliases (`export type Foo = ...`, `pub type Result<T> = ...`)
    if (t === 'type_alias_declaration' || t === 'type_item') {
      const nameNode = inner.childForFieldName('name');
      if (nameNode) {
        pushSymbol({
          kind: 'type',
          name: nameNode.text,
          outerNode: outer,
          bodyNode: null,
          docComment: extractLeadingDocComment(outer),
        });
      }
      continue;
    }

    // 7. Top-level TS/JS `const Foo = (...) => { ... }` (React components, hooks, handlers)
    if (t === 'lexical_declaration' || t === 'variable_declaration') {
      for (const decl of inner.namedChildren) {
        if (decl.type !== 'variable_declarator') continue;
        const nameNode = decl.childForFieldName('name');
        const valNode = decl.childForFieldName('value');
        if (
          nameNode &&
          nameNode.type === 'identifier' &&
          valNode &&
          (valNode.type === 'arrow_function' || valNode.type === 'function_expression')
        ) {
          pushSymbol({
            kind: 'function',
            name: nameNode.text,
            outerNode: outer,
            bodyNode: valNode.childForFieldName('body'),
            docComment: extractLeadingDocComment(outer),
          });
        }
      }
    }
    // 8. Top-level Python `UPPER_SNAKE_CASE = ...` architectural guard/constant assignments
    if (language === 'python' && t === 'expression_statement') {
      const assign = inner.firstNamedChild;
      if (assign && assign.type === 'assignment') {
        const left = assign.childForFieldName('left');
        if (
          left &&
          left.type === 'identifier' &&
          /^[A-Z][A-Z0-9_]{2,}$/.test(left.text) &&
          outer.endPosition.row - outer.startPosition.row <= 10
        ) {
          pushSymbol({
            kind: 'type',
            name: left.text,
            outerNode: outer,
            bodyNode: null,
            docComment: extractLeadingDocComment(outer),
          });
          continue;
        }
      }
    }

    // 9. Python top-level `if __name__ == "__main__":` entrypoint block (for scripts without `def main`)
    if (
      language === 'python' &&
      t === 'if_statement' &&
      !results.some((r) => r.name === 'main')
    ) {
      const cond = inner.childForFieldName('condition');
      const cons = inner.childForFieldName('consequence');
      if (cond && cond.text.includes('__name__') && cond.text.includes('__main__')) {
        pushSymbol({
          kind: 'function',
          name: '__main__',
          outerNode: outer,
          bodyNode: cons,
          docComment: '',
        });
      }
    }
  }

  return results;
}

/**
 * Parses a source file into an AST-backed `ParsedFileRecord` containing exact symbol boundaries,
 * doc-enriched signatures, outgoing dependency identifiers, and full vs skeleton BPE token costs.
 */
export async function parseSourceFile(options: {
  source: string;
  relPath: string;
  absPath: string;
  language: SupportedLanguage;
  mtimeMs?: number;
}): Promise<ParsedFileRecord> {
  const { source, relPath, absPath, language } = options;
  const mtimeMs = options.mtimeMs ?? Date.now();
  const parser = await getParserForLanguage(language);
  const tree = parser.parse(source);

  try {
    const root = tree.rootNode;
    const moduleDoc = extractModuleDocSummary(root, language);
    const {
      summary: importsSummary,
      importedTokens,
      span: importSpan,
    } = extractImportsSummary(root, source);
    const rawExtracted = collectSymbolsFromAst(root, language);
    const symbols: CodeSymbolNode[] = [];

    for (const item of rawExtracted) {
      const startIndex = item.outerNode.startIndex;
      const endIndex = item.outerNode.endIndex;
      const startLine = item.outerNode.startPosition.row + 1;
      const endLine = item.outerNode.endPosition.row + 1;

      const qualifiedName = item.parentName
        ? `${item.parentName}.${item.name}`
        : item.name;

      // Determine collapsible body range vs signature slice
      let bodyStartIndex: number | undefined;
      let bodyEndIndex: number | undefined;
      let headerSlice: string;

      // Keep small interfaces / structs / type aliases intact as signatures unless huge
      const keepWholeDeclarationAsSignature =
        !item.bodyNode ||
        ((item.kind === 'type' || item.kind === 'struct') &&
          endLine - startLine <= 18);

      if (keepWholeDeclarationAsSignature || !item.bodyNode) {
        headerSlice = source.slice(startIndex, endIndex);
      } else {
        bodyStartIndex = item.bodyNode.startIndex;
        bodyEndIndex = item.bodyNode.endIndex;
        headerSlice = source.slice(startIndex, bodyStartIndex);
      }

      const signature = normalizeHeaderSignature(headerSlice, item.docComment);
      const bodyProfile =
        bodyStartIndex !== undefined && (item.kind === 'function' || item.kind === 'method')
          ? extractAstBodyProfile(item.bodyNode, item.name)
          : undefined;
      const references = extractOutgoingReferences(item.outerNode, item.name);
      const fullSource = source.slice(startIndex, endIndex);
      const tokenCostFull = estimateTokens(fullSource);

      const sym: CodeSymbolNode = {
        id: `${relPath}#${qualifiedName}:${startLine}`,
        filePath: relPath,
        language,
        kind: item.kind,
        name: item.name,
        qualifiedName,
        parentName: item.parentName,
        startLine,
        endLine,
        startIndex,
        endIndex,
        bodyStartIndex,
        bodyEndIndex,
        signature,
        bodyProfile,
        references,
        tokenCostFull,
        tokenCostSkeleton: 0,
      };

      sym.tokenCostSkeleton = Math.min(
        tokenCostFull,
        estimateTokens(formatSymbolSkeleton(sym, 0))
      );
      symbols.push(sym);
    }

    return {
      relPath,
      absPath,
      language,
      mtimeMs,
      source,
      rawTokens: estimateTokens(source),
      moduleDoc,
      importsSummary,
      importedTokens,
      importSpan,
      symbols,
    };
  } finally {
    tree.delete();
  }
}
