// Mermaid export and "Copy as Mermaid" (WP25, P1-113, D13, D14, ADR 019): the visible graph as
// Mermaid text, a classDiagram for the class anatomy and a flowchart for the call graph, the
// control flow and the module graph; the state matrix has none. Mermaid parses labels, members
// and relation texts for syntax, Markdown, its own entity placeholders and directives, so every
// text from analyzed code goes through mermaidText() (the recipe verified against Mermaid 10.9.8,
// 11.17.2 and 12.4.1 in the WP25 research), and every id is generated (n0, n1, …, c0, c1, …),
// never a document id. The text starts with the diagram keyword and holds no comment, no front
// matter, no directive and no click, link or callback statement. Texts are in the display
// language, like the page's; ids and texts from analyzed code are never translated.
import * as l10n from '@vscode/l10n';
import type { ImportCycle, ViewKind } from '../../../src/shared/generated/graph';
import { HIDDEN_CHANGES_SYMBOL, changeSymbol, slotHiddenChanges } from '../components/ChangeMark';
import {
  cycleNumber,
  edgeKindText,
  flowEdgeLabel,
  hiddenMembersText,
  nodeKindText,
} from '../graph/aria';
import { changeOf, hasKind, propsOf } from '../graph/documentIndex';
import { moreNamesText } from '../graph/elk/buildModuleGraph';
import { languageServerFlag, languageServerFlagLabel } from '../graph/languageServer';
import { unresolvedReasonText } from '../l10n/unresolvedReasons';
import type {
  BoxModel,
  CardRow,
  EdgeModel,
  FlowShape,
  LayoutInput,
} from '../graph/elk/layoutModel';

/** Mermaid renderers refuse longer diagrams (maxTextSize, which a diagram cannot raise). */
export const MERMAID_MAX_TEXT_LENGTH = 50_000;
/** Mermaid's flowcharts refuse more edges (maxEdges, which a diagram cannot raise). */
export const MERMAID_MAX_EDGES = 500;

/** Characters kept as they are; everything else becomes a decimal entity #<code point>;. */
const KEPT = /^[\p{L}\p{N} .,\-+/'!?@=^]$/u;
/** Letters and digits, between which an underscore stays (Markdown needs it at word boundaries). */
const WORD = /^[\p{L}\p{N}]$/u;
/** The characters of Mermaid's own entity placeholders (ﬂ°°<n>¶ß and ﬂ°<name>¶ß). */
const PLACEHOLDER = 'ﬂ°¶ß';

/**
 * Text for a quoted Mermaid label, a class member or a relation label: letters, digits and a few
 * harmless characters stay, anything that could be syntax, Markdown or a directive becomes an
 * entity, an underscore only at a word boundary (so __init__ shows as is and not as bold "init"),
 * a leading + or - too (a class member's visibility), and Mermaid's placeholders are broken with a
 * zero-width space, since they cannot be escaped. Empty text becomes `empty`, by default a space,
 * because an empty label is a parse error.
 */
export function mermaidText(text: string, empty = '#32;'): string {
  const chars = Array.from(text.replace(/ﬂ(?=°)/gu, 'ﬂ\u200B').replace(/¶(?=ß)/gu, '¶\u200B'));
  let out = '';
  for (const [position, char] of chars.entries()) {
    if (char === '_') {
      const inside = WORD.test(chars[position - 1] ?? '') && WORD.test(chars[position + 1] ?? '');
      out += inside ? '_' : '#95;';
    } else if (
      KEPT.test(char) &&
      !PLACEHOLDER.includes(char) &&
      !(position === 0 && (char === '+' || char === '-'))
    ) {
      out += char;
    } else {
      out += `#${String(char.codePointAt(0))};`;
    }
  }
  return out === '' ? empty : out;
}

/** Words that start a statement of a class diagram (and the flowchart's end). */
const STATEMENT = new RegExp(
  `^(${[
    'click',
    'link',
    'callback',
    'style',
    'classDef',
    'cssClass',
    'class',
    'note',
    'direction',
    'namespace',
    'end',
    'accTitle',
    'accDescr',
  ].join('|')})\\b`,
  'iu',
);

/**
 * Text for a line of a class's members: mermaidText(), and a first letter as an entity where the
 * line would read as a statement. Inside the braces Mermaid reads every line as a member, so this
 * is only a second guard, for other parsers and for readers of the file.
 */
export function mermaidMember(text: string): string {
  const encoded = mermaidText(text);
  if (!STATEMENT.test(encoded)) {
    return encoded;
  }
  const [first = ''] = Array.from(encoded);
  return `#${String(first.codePointAt(0))};${encoded.slice(first.length)}`;
}

/** The label of a node with its change symbol, which a Mermaid diagram shows instead of colors. */
function marked(text: string, change: string | undefined): string {
  const symbol = changeSymbol(change);
  return symbol === undefined ? text : `${symbol} ${text}`;
}

/**
 * A text with what the page draws in its change symbol's slot: the change symbol, else the dot of
 * a collapsed group that hides changes (D-M4-8, slotHiddenChanges()).
 */
function slotted(text: string, change: string | undefined, changedInside?: number): string {
  return slotHiddenChanges(change, changedInside) === undefined
    ? marked(text, change)
    : `${HIDDEN_CHANGES_SYMBOL} ${text}`;
}

/** A label with the notes the page draws beside or below it, after a separator. */
function withNote(label: string, note: string | undefined): string {
  return note === undefined || note === '' ? label : `${label} · ${note}`;
}

/** The names an expanded external package shows below its title, and how many more it has. */
function namesNote(names: readonly string[] | undefined, more: number | undefined): string {
  const shown = [...(names ?? [])];
  if (more !== undefined && more > 0) {
    shown.push(moreNamesText(more));
  }
  return shown.join(', ');
}

export interface MermaidDiagram {
  readonly text: string;
  readonly kind: 'classDiagram' | 'flowchart';
  /** The number of edges, which flowchart renderers limit to MERMAID_MAX_EDGES. */
  readonly edges: number;
}

/** Whether a view has a Mermaid export: every graph view, not the state matrix. */
export function hasMermaid(view: ViewKind): boolean {
  return (
    view === 'classAnatomy' ||
    view === 'callGraph' ||
    view === 'controlFlow' ||
    view === 'moduleGraph'
  );
}

/** Whether renderers will refuse the diagram: too long, or a flowchart with too many edges. */
export function exceedsMermaidLimits(diagram: MermaidDiagram): boolean {
  return (
    diagram.text.length > MERMAID_MAX_TEXT_LENGTH ||
    (diagram.kind === 'flowchart' && diagram.edges > MERMAID_MAX_EDGES)
  );
}

/** Generated ids in the order of the boxes. */
function idsOf(boxes: readonly BoxModel[], prefix: string): Map<string, string> {
  return new Map(boxes.map((box, position) => [box.id, `${prefix}${String(position)}`]));
}

// ---------------------------------------------------------------------------------------------
// Class diagram

/**
 * A signature as the engine writes it, '(self, url: str) -> Response', split into the parameters
 * and the return annotation; undefined when it does not have that shape.
 */
export function splitSignature(
  signature: string,
): { readonly parameters: string; readonly returns: string } | undefined {
  if (!signature.startsWith('(')) {
    return undefined;
  }
  let depth = 0;
  let quote: string | undefined;
  for (let position = 0; position < signature.length; position++) {
    const char = signature[position];
    if (quote !== undefined) {
      if (char === '\\') {
        position++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(' || char === '[' || char === '{') {
      depth++;
    } else if (char === ')' || char === ']' || char === '}') {
      depth--;
      if (depth === 0) {
        const rest = signature.slice(position + 1).trim();
        return {
          parameters: signature.slice(1, position),
          returns: rest.startsWith('->') ? rest.slice(2).trim() : rest,
        };
      }
    }
  }
  return undefined;
}

/**
 * A member line of a class: methods in Mermaid's method syntax (inherited ones too, with the class
 * that defines them after the return annotation), the rest as text. The change symbol, or the dot
 * of a collapsed method that hides changes, comes first. A collapsed method's number of hidden
 * nested functions (+N) is left out: after the parentheses it would read as the return type.
 */
function memberLine(row: CardRow): string {
  const { content, node } = row;
  // An inherited row stands for the base's member, whose own row shows how it changed.
  const change = row.inheritedFrom === undefined ? changeOf(node) : undefined;
  const from = content.inheritedFrom === undefined ? '' : ` (${content.inheritedFrom})`;
  if (hasKind(node, 'function', 'method')) {
    const signature = propsOf(node)?.signature;
    const parts = typeof signature === 'string' ? splitSignature(signature) : undefined;
    if (parts !== undefined) {
      const after = `${parts.returns}${from}`.trim();
      const returns = after === '' ? '' : ` ${mermaidText(after)}`;
      const name = mermaidMember(slotted(content.name, change, row.changedInside));
      return `${name}(${mermaidText(parts.parameters, '')})${returns}`;
    }
  }
  const text = `${content.name}${content.detail}`;
  return mermaidMember(slotted(`${text}${from}`, change, row.changedInside));
}

/** The kinds of line a class diagram draws: solid where certain, dotted otherwise. */
function classRelation(kind: string, certain: boolean): string {
  if (kind === 'inherits') {
    return certain ? '<|--' : '<|..';
  }
  return certain ? '-->' : '..>';
}

function classDiagram(input: LayoutInput): MermaidDiagram {
  const ids = idsOf(input.boxes, 'c');
  const lines = ['classDiagram'];
  for (const box of input.boxes) {
    const id = ids.get(box.id) ?? '';
    const change = changeOf(box.node);
    const members: string[] = [];
    let label: string;
    if (box.type === 'classCard') {
      // The notes on how the class changed, which the page shows in its title line.
      label = mermaidText(withNote(marked(box.node.label, change), box.notes.join(', ')));
      if (box.collapsed === undefined) {
        for (const section of box.sections) {
          members.push(...section.rows.map(memberLine));
        }
      } else {
        // The summary row shows the dot of the changes it hides, as the page's card does.
        const hidden = hiddenMembersText(box.collapsed);
        members.push(
          mermaidMember(
            box.changedInside === undefined ? hidden : `${HIDDEN_CHANGES_SYMBOL} ${hidden}`,
          ),
        );
      }
    } else {
      // Functions, unresolved targets and summary boxes are no classes: their kind shows as an
      // annotation (a stereotype), which Mermaid draws above the name.
      label = mermaidText(
        slotted(box.node.label, change, box.type === 'summary' ? box.changedInside : undefined),
      );
      if (!hasKind(box.node, 'class')) {
        members.push(`<<${mermaidText(nodeKindText(box.node.kind))}>>`);
      }
      if (box.type === 'summary') {
        members.push(mermaidMember(hiddenMembersText(box.hidden)));
      }
    }
    if (members.length === 0) {
      lines.push(`  class ${id}["${label}"]`);
    } else {
      lines.push(`  class ${id}["${label}"] {`, ...members.map((member) => `    ${member}`), '  }');
    }
  }
  // Inheritance between classes; other edges between different classes as one dependency per
  // pair, kind, change status and line style, since a class diagram cannot connect members. Edges
  // within a class are left out. Lines are solid where certain and dotted where inferred or
  // unresolved, as in the flowcharts.
  const seen = new Set<string>();
  let edges = 0;
  for (const model of input.edges) {
    const source = ids.get(model.source);
    const target = ids.get(model.target);
    if (source === undefined || target === undefined || source === target) {
      continue;
    }
    const { kind, change, confidence } = model.edge;
    const symbol = changeSymbol(change);
    const relation = classRelation(kind, confidence === 'certain');
    if (kind === 'inherits') {
      const label = symbol === undefined ? '' : ` : ${mermaidText(symbol)}`;
      lines.push(`  ${target} ${relation} ${source}${label}`);
      edges++;
      continue;
    }
    const key = `${source} ${target} ${kind} ${symbol ?? ''} ${relation}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    lines.push(
      `  ${source} ${relation} ${target} : ${mermaidText(marked(edgeKindText(kind), change))}`,
    );
    edges++;
  }
  return { text: `${lines.join('\n')}\n`, kind: 'classDiagram', edges };
}

// ---------------------------------------------------------------------------------------------
// Flowcharts

/** The node shapes of the control flow, in Mermaid's syntax around the quoted label. */
const FLOW_SHAPES: Readonly<Record<FlowShape, readonly [string, string]>> = {
  decision: ['{{', '}}'],
  loop: ['(', ')'],
  terminal: ['([', '])'],
  handler: ['[[', ']]'],
  block: ['[', ']'],
};

/**
 * The label of a flowchart node: what the box shows, with its change symbol or the dot of the
 * changes a collapsed group hides, and the notes the page draws below it (an unresolved target's
 * reason, the control flow's removed lines, an expanded external package's names) after a
 * separator.
 */
function nodeLabel(box: BoxModel): string {
  const change = changeOf(box.node);
  switch (box.type) {
    case 'flow':
      return withNote(marked(box.text, change), box.removed);
    case 'summary':
      return slotted(`${box.node.label} +${String(box.hidden)}`, change, box.changedInside);
    case 'classCard':
      return box.collapsed === undefined
        ? marked(box.node.label, change)
        : slotted(`${box.node.label} +${String(box.collapsed)}`, change, box.changedInside);
    case 'module':
      return withNote(marked(box.node.label, change), namesNote(box.names, box.moreNames));
    case 'function': {
      const label = marked(box.node.label, change);
      return box.reason !== undefined && hasKind(box.node, 'unresolved')
        ? withNote(label, unresolvedReasonText(box.node))
        : label;
    }
  }
}

function nodeLine(box: BoxModel, id: string): string {
  const [open, close] = box.type === 'flow' ? FLOW_SHAPES[box.shape] : FLOW_SHAPES.block;
  return `${id}${open}"${mermaidText(nodeLabel(box))}"${close}`;
}

/** The edge kind a view draws without a label: its own. */
const MAIN_EDGE_KIND: Partial<Record<ViewKind, string>> = {
  callGraph: 'calls',
  controlFlow: 'flow',
  moduleGraph: 'imports',
};

/**
 * The label of an edge of an import cycle: the cycle's number, and for a cycle through deferred or
 * type-only imports (which the page draws with dashed rails) a note that says so.
 */
function cycleLabel(cycle: ImportCycle): string {
  const number = cycleNumber(cycle);
  return cycle.kind === 'soft'
    ? `↻ ${l10n.t('{number} (deferred or type-only)', { number })}`
    : `↻ ${number}`;
}

function edgeLabel(model: EdgeModel, view: ViewKind): string | undefined {
  const parts: string[] = [];
  const symbol = changeSymbol(model.edge.change);
  if (symbol !== undefined) {
    parts.push(symbol);
  }
  if (model.edge.kind !== MAIN_EDGE_KIND[view]) {
    parts.push(edgeKindText(model.edge.kind));
  }
  if (model.branch !== undefined || model.text !== undefined) {
    parts.push(flowEdgeLabel(model.branch, model.text));
  } else {
    // A call on which the language-server comparison disagrees (WP24), flagged as on the page.
    const flag = languageServerFlag(model.edge.edges);
    if (flag !== undefined) {
      parts.push(languageServerFlagLabel(flag));
    }
  }
  if (model.cycle !== undefined) {
    parts.push(cycleLabel(model.cycle));
  }
  const text = parts.filter((part) => part !== '').join(' ');
  return text === '' ? undefined : text;
}

function flowchart(input: LayoutInput, view: ViewKind): MermaidDiagram {
  const ids = idsOf(input.boxes, 'n');
  const lines = [view === 'controlFlow' ? 'flowchart TD' : 'flowchart LR'];
  // Package boxes that contain others are subgraphs, with their members inside.
  const children = new Map<string | undefined, BoxModel[]>();
  for (const box of input.boxes) {
    const list = children.get(box.parent) ?? [];
    list.push(box);
    children.set(box.parent, list);
  }
  const emit = (parent: string | undefined, depth: number): void => {
    const indent = '  '.repeat(depth);
    for (const box of children.get(parent) ?? []) {
      const id = ids.get(box.id) ?? '';
      if (box.type === 'module' && box.container) {
        lines.push(`${indent}subgraph ${id}["${mermaidText(nodeLabel(box))}"]`);
        emit(box.id, depth + 1);
        lines.push(`${indent}end`);
      } else {
        lines.push(`${indent}${nodeLine(box, id)}`);
      }
    }
  };
  emit(undefined, 1);
  let edges = 0;
  for (const model of input.edges) {
    const source = ids.get(model.source);
    const target = ids.get(model.target);
    if (source === undefined || target === undefined) {
      continue;
    }
    const dotted = model.edge.confidence !== 'certain' || model.exceptional === true;
    const arrow = dotted ? '-.->' : '-->';
    const label = edgeLabel(model, view);
    lines.push(
      label === undefined
        ? `  ${source} ${arrow} ${target}`
        : `  ${source} ${arrow}|"${mermaidText(label)}"| ${target}`,
    );
    edges++;
  }
  return { text: `${lines.join('\n')}\n`, kind: 'flowchart', edges };
}

/**
 * The Mermaid text of the visible graph of a view, from its layout input (the boxes and edges the
 * view draws), or undefined for a view without one (the state matrix).
 */
export function toMermaid(input: LayoutInput, view: ViewKind): MermaidDiagram | undefined {
  if (!hasMermaid(view)) {
    return undefined;
  }
  return view === 'classAnatomy' ? classDiagram(input) : flowchart(input, view);
}
