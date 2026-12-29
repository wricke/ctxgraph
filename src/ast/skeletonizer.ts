import { CodeSymbolNode, ParsedFileRecord, SupportedLanguage } from '../types.js';

function commentPrefix(lang: SupportedLanguage): string {
  return lang === 'python' ? '#' : '//';
}

function indentBlock(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text
    .split('\n')
    .map((line) => (line.trim().length > 0 ? `${pad}${line}` : ''))
    .join('\n');
}

/**
 * Formats a single symbol in dehydrated AST skeleton mode:
 * preserves docstrings, annotations, modifiers, parameter types, and return types,
 * while collapsing implementation statements into a 1-line syntactic placeholder.
 */
export function formatSymbolSkeleton(sym: CodeSymbolNode, indentSpaces = 0): string {
  const hiddenLines = Math.max(0, sym.endLine - sym.startLine);
  const sig = sym.signature.trim();
  const profileSuffix = sym.bodyProfile ? ` | ${sym.bodyProfile}` : '';

  if (sym.language === 'python') {
    const cleanSig = sig.endsWith(':') ? sig : `${sig}:`;
    const bodyPad = ' '.repeat(indentSpaces + 4);
    const header = indentSpaces > 0 ? indentBlock(cleanSig, indentSpaces) : cleanSig;
    if (hiddenLines <= 1 && sym.bodyStartIndex === undefined) {
      return header;
    }
    return `${header}\n${bodyPad}...  # [AST skeleton: ${Math.max(1, hiddenLines)}L${profileSuffix}]`;
  }

  // Type aliases or interface method signatures without an implementation block
  if (sym.bodyStartIndex === undefined) {
    const clean = sig.endsWith(';') || sig.endsWith('}') ? sig : `${sig};`;
    return indentSpaces > 0 ? indentBlock(clean, indentSpaces) : clean;
  }

  const cleanSig = sig.replace(/\{\s*$/, '').trim();
  const rendered =
    hiddenLines > 0
      ? `${cleanSig} { /* [AST skeleton: ${hiddenLines}L${profileSuffix}] */ }`
      : `${cleanSig} {}`;

  return indentSpaces > 0 ? indentBlock(rendered, indentSpaces) : rendered;
}

/**
 * Renders a compressed, syntactically clean view of a source file given per-symbol
 * fidelity allocations (`full` verbatim implementation vs `skeleton` signature contract).
 */
export function renderCompressedFile(
  file: ParsedFileRecord,
  allocations: Map<string, 'full' | 'skeleton'>
): string {
  const cmt = commentPrefix(file.language);
  const lines: string[] = [];
  const modDate =
    file.mtimeMs && file.mtimeMs > 946684800000
      ? ` | modified: ${new Date(file.mtimeMs).toISOString().slice(0, 10)}`
      : '';

  lines.push(`${cmt} === File: ${file.relPath} (${file.language}${modDate}) ===`);
  if (file.moduleDoc) {
    lines.push(`${cmt} [Module]: ${file.moduleDoc}`);
  }
  if (file.importsSummary) {
    lines.push(`${cmt} ${file.importsSummary}`);
  }

  // Partition symbols into top-level symbols vs child members grouped by parentName
  const childrenByParent = new Map<string, CodeSymbolNode[]>();
  const topLevelSymbols: CodeSymbolNode[] = [];

  for (const sym of file.symbols) {
    if (sym.parentName) {
      const list = childrenByParent.get(sym.parentName);
      if (list) list.push(sym);
      else childrenByParent.set(sym.parentName, [sym]);
    } else {
      topLevelSymbols.push(sym);
    }
  }

  topLevelSymbols.sort((a, b) => a.startIndex - b.startIndex);
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.startIndex - b.startIndex);
  }

  const handledParentNames = new Set<string>();
  const omittedTopNames: string[] = [];

  for (const sym of topLevelSymbols) {
    const children = childrenByParent.get(sym.name);

    // Case 1: Container symbol (class / interface / struct / trait / impl) that owns child symbols
    if (children && children.length > 0) {
      handledParentNames.add(sym.name);
      const selectedChildren = children.filter((c) => allocations.has(c.id));
      const selfAllocation = allocations.get(sym.id);

      if (!selfAllocation && selectedChildren.length === 0) {
        omittedTopNames.push(sym.name);
        continue;
      }

      lines.push('');
      lines.push(`${cmt} [L${sym.startLine}-L${sym.endLine}] ${sym.kind} ${sym.name}`);

      if (file.language === 'python') {
        const cleanHeader = sym.signature.trim().endsWith(':')
          ? sym.signature.trim()
          : `${sym.signature.trim()}:`;
        lines.push(cleanHeader);

        if (selectedChildren.length === 0) {
          lines.push(
            `    ...  # [${children.length} members collapsed: ${children
              .slice(0, 6)
              .map((c) => c.name)
              .join(', ')}${children.length > 6 ? ', ...' : ''}]`
          );
        } else {
          for (const child of selectedChildren) {
            const childFidelity = allocations.get(child.id)!;
            lines.push(`    # [L${child.startLine}-L${child.endLine}] [${childFidelity.toUpperCase()}]`);
            if (childFidelity === 'full') {
              const rawSlice = file.source.slice(child.startIndex, child.endIndex).replace(/^\n+|\s+$/g, '');
              // Preserve existing Python indentation if present, otherwise indent 4 spaces
              const firstLineIndent = rawSlice.match(/^[ \t]*/)?.[0] ?? '';
              lines.push(firstLineIndent.length >= 2 ? rawSlice : indentBlock(rawSlice, 4));
            } else {
              lines.push(formatSymbolSkeleton(child, 4));
            }
          }

          const omittedChildren = children.filter((c) => !allocations.has(c.id));
          if (omittedChildren.length > 0) {
            const preview = omittedChildren
              .slice(0, 6)
              .map((c) => c.name)
              .join(', ');
            lines.push(
              `    # ... [${omittedChildren.length} unrelated members omitted: ${preview}${
                omittedChildren.length > 6 ? ', ...' : ''
              }]`
            );
          }
        }
      } else {
        // C-brace family (Java, TypeScript, TSX, JavaScript, Go, Rust)
        const cleanHeader = sym.signature.replace(/\{\s*$/, '').trim();
        lines.push(`${cleanHeader} {`);

        if (selectedChildren.length === 0) {
          lines.push(
            `  // ... [${children.length} members collapsed: ${children
              .slice(0, 6)
              .map((c) => c.name)
              .join(', ')}${children.length > 6 ? ', ...' : ''}]`
          );
        } else {
          for (let i = 0; i < selectedChildren.length; i++) {
            const child = selectedChildren[i];
            const childFidelity = allocations.get(child.id)!;
            if (i > 0) lines.push('');
            lines.push(`  // [L${child.startLine}-L${child.endLine}] [${childFidelity.toUpperCase()}]`);
            if (childFidelity === 'full') {
              const rawSlice = file.source.slice(child.startIndex, child.endIndex).trim();
              lines.push(indentBlock(rawSlice, 2));
            } else {
              lines.push(formatSymbolSkeleton(child, 2));
            }
          }

          const omittedChildren = children.filter((c) => !allocations.has(c.id));
          if (omittedChildren.length > 0) {
            const preview = omittedChildren
              .slice(0, 6)
              .map((c) => c.name)
              .join(', ');
            lines.push(
              `  // ... [${omittedChildren.length} unrelated members omitted: ${preview}${
                omittedChildren.length > 6 ? ', ...' : ''
              }]`
            );
          }
        }

        lines.push('}');
      }
      continue;
    }

    // Case 2: Standalone top-level symbol (function, interface without extracted child nodes, type, struct, enum)
    const fidelity = allocations.get(sym.id);
    if (!fidelity) {
      omittedTopNames.push(sym.name);
      continue;
    }

    lines.push('');
    lines.push(`${cmt} [L${sym.startLine}-L${sym.endLine}] [${fidelity.toUpperCase()}]`);
    if (fidelity === 'full') {
      lines.push(file.source.slice(sym.startIndex, sym.endIndex).trim());
    } else {
      lines.push(formatSymbolSkeleton(sym, 0));
    }
  }

  // Case 3: Orphan child symbols (e.g. Rust `impl Foo` methods or Go receiver methods `func (c *Cfg) Run()`
  // where `Foo` struct was defined in a different file!)
  for (const [parentName, children] of childrenByParent.entries()) {
    if (handledParentNames.has(parentName)) continue;
    const selectedOrphans = children.filter((c) => allocations.has(c.id));
    for (const child of selectedOrphans) {
      const fidelity = allocations.get(child.id)!;
      lines.push('');
      lines.push(
        `${cmt} [L${child.startLine}-L${child.endLine}] [${fidelity.toUpperCase()}] (${parentName})`
      );
      if (fidelity === 'full') {
        lines.push(file.source.slice(child.startIndex, child.endIndex).trim());
      } else {
        lines.push(formatSymbolSkeleton(child, 0));
      }
    }
  }

  if (omittedTopNames.length > 0) {
    const preview = omittedTopNames.slice(0, 6).join(', ');
    lines.push('');
    lines.push(
      `${cmt} ... [${omittedTopNames.length} unrelated top-level symbols omitted: ${preview}${
        omittedTopNames.length > 6 ? ', ...' : ''
      }]`
    );
  }

  return lines.join('\n') + '\n';
}

/**
 * Renders an entire single file as an AST skeleton (~75%-90% token reduction),
 * optionally keeping specific named symbols in full verbatim detail.
 */
export function renderFullFileSkeleton(
  file: ParsedFileRecord,
  keepFullSymbolNames: string[] = []
): string {
  const keepSet = new Set(keepFullSymbolNames.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const allocations = new Map<string, 'full' | 'skeleton'>();

  for (const sym of file.symbols) {
    const shouldKeepFull =
      keepSet.has(sym.name.toLowerCase()) ||
      keepSet.has(sym.qualifiedName.toLowerCase());
    allocations.set(sym.id, shouldKeepFull ? 'full' : 'skeleton');
  }

  return renderCompressedFile(file, allocations);
}
