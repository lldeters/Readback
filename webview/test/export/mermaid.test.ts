// Mermaid export (P1-100, P1-113, D14): golden files for the fixture retrying_client.py in every
// view that has a diagram and for compared documents, hostile labels and signatures that stay
// text, generated ids, and never a click, link, callback, comment, directive or front matter; the
// change symbols, the hidden-changes dot, line styles, cycle kinds and notes the page draws.
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import callGraph from '../../../engine/tests/snapshots/test_fixture_retrying_client/call_graph-get-both-2.json';
import classAnatomy from '../../../engine/tests/snapshots/test_fixture_retrying_client/class_anatomy.json';
import controlFlow from '../../../engine/tests/snapshots/test_fixture_retrying_client/control_flow-_request_with_retry.json';
import moduleGraph from '../../../engine/tests/snapshots/test_fixture_retrying_client/module_graph.json';
import {
  MERMAID_MAX_EDGES,
  MERMAID_MAX_TEXT_LENGTH,
  exceedsMermaidLimits,
  hasMermaid,
  mermaidMember,
  mermaidText,
  splitSignature,
  toMermaid,
  type MermaidDiagram,
} from '../../src/export/mermaid';
import { laidOut, type AnatomyState } from '../anatomy';
import {
  anatomyCasesDocument,
  callGraphSnapshot,
  controlFlowDocument,
  documentOf,
  edge,
  id,
  languageServerDocument,
  moduleGraphSnapshot,
  node,
} from '../graph/fixtures';
import { changed, comparedAnatomy } from './compared';

afterEach(() => {
  l10n.config({ contents: {} });
});

function fixture(document: unknown): GraphDocument {
  return structuredClone(document) as GraphDocument;
}

/** The lines of a diagram, without their indentation. */
function linesOf(diagram: MermaidDiagram): string[] {
  return diagram.text.split('\n').map((line) => line.trim());
}

async function diagramOf(
  document: GraphDocument,
  state: AnatomyState = {},
): Promise<MermaidDiagram> {
  const snapshot = await laidOut(document, { anchor: document.focus, ...state });
  const diagram = toMermaid(snapshot.input, document.view);
  if (diagram === undefined) {
    throw new Error(`no diagram for ${document.view}`);
  }
  return diagram;
}

/** Decodes the #<n>; entities of a label back to text. */
function decoded(text: string): string {
  return text
    .replace(/#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/\u200B/g, '');
}

/** Asserts what no export may contain. */
function inert(diagram: MermaidDiagram): void {
  const lines = diagram.text.split('\n');
  expect(lines[0]).toMatch(/^(classDiagram|flowchart (LR|TD))$/);
  expect(diagram.text.endsWith('\n')).toBe(true);
  expect(diagram.text).not.toContain('%%');
  expect(diagram.text).not.toMatch(/^---/m);
  for (const line of lines.slice(1)) {
    expect(line, line).not.toMatch(/^\s*(click|link|callback|style|classDef|linkStyle)\b/);
    // Statements start with a generated id; members and nested boxes are indented further.
    expect(line, line).toMatch(
      /^($| {2}(class c\d+\["|[cn]\d+[ [({]|subgraph n\d+\["|end$|\}$)| {4,}\S)/,
    );
  }
}

describe('golden Mermaid files of the fixture', () => {
  it('writes the class anatomy as a class diagram', async () => {
    const diagram = await diagramOf(fixture(classAnatomy));
    inert(diagram);
    expect(diagram.kind).toBe('classDiagram');
    await expect(diagram.text).toMatchFileSnapshot('./golden/class-anatomy.mmd');
  });

  it('writes the call graph as a flowchart', async () => {
    const diagram = await diagramOf(fixture(callGraph));
    inert(diagram);
    expect(diagram.kind).toBe('flowchart');
    await expect(diagram.text).toMatchFileSnapshot('./golden/call-graph.mmd');
  });

  it('writes the control flow as a flowchart from top to bottom', async () => {
    const diagram = await diagramOf(fixture(controlFlow));
    inert(diagram);
    expect(diagram.text.startsWith('flowchart TD\n')).toBe(true);
    await expect(diagram.text).toMatchFileSnapshot('./golden/control-flow.mmd');
  });

  it('writes the module graph as a flowchart', async () => {
    const diagram = await diagramOf(fixture(moduleGraph));
    inert(diagram);
    await expect(diagram.text).toMatchFileSnapshot('./golden/module-graph.mmd');
  });

  it('writes package boxes as subgraphs and cycles as labels', async () => {
    const diagram = await diagramOf(moduleGraphSnapshot('workspace'), {
      anchor: 'py:app',
      layout: { nested: true },
    });
    inert(diagram);
    expect(diagram.text).toMatch(/^ {2}subgraph n\d+\["ring"\]$/m);
    expect(diagram.text).toContain('|"#8635; 1"|');
    // The soft cycle shop.audit ↔ shop.orders, which the page draws with dashed rails.
    expect(diagram.text).toContain('|"#8635; 2 #40;deferred or type-only#41;"|');
    expect(diagram.text).not.toContain('|"#8635; 1 #40;');
    await expect(diagram.text).toMatchFileSnapshot('./golden/module-graph-packages.mmd');
  });

  it('writes a compared class anatomy with change symbols', async () => {
    const diagram = await diagramOf(comparedAnatomy());
    inert(diagram);
    const lines = linesOf(diagram);
    expect(lines).toContain('class c0["#126; BaseClient #183; formatting only"] {');
    expect(lines).toContain('#43; get(self, url#58; str) bytes');
    expect(lines).toContain('#126; #95;send(self, method#58; str, url#58; str) bytes');
    expect(lines).toContain('#8722; #95;log_retry(self, attempt#58; int) None');
    expect(lines).toContain('c0 <|-- c1 : #43;');
    // One dependency per class pair, kind, change status and line style.
    expect(lines).toContain('c1 --> c0 : Reads');
    expect(lines).toContain('c1 --> c0 : #8722; Reads');
    expect(lines).toContain('c1 --> c0 : Calls');
    expect(lines).toContain('c1 ..> c0 : Calls');
    await expect(diagram.text).toMatchFileSnapshot('./golden/class-anatomy-compared.mmd');
  });

  it("flags the language server's disagreements on a compared call graph's edges (WP24)", async () => {
    const diagram = await diagramOf(languageServerDocument());
    inert(diagram);
    const lines = linesOf(diagram);
    // A call only the language server reports, and one it does not report, as the page flags
    // them; a confirmed or resolved call and Jedi's call carry no flag, as on the page.
    const only = lines.filter((line) => line.includes('|"language server only"|'));
    const notReported = lines.filter((line) => line.includes('|"not in language server"|'));
    expect(only).toHaveLength(1);
    expect(only[0]).toMatch(/^n\d+ -\.->\|"language server only"\| n\d+$/);
    expect(notReported).toHaveLength(1);
    expect(notReported[0]).toMatch(/^n\d+ -->\|"not in language server"\| n\d+$/);
    await expect(diagram.text).toMatchFileSnapshot('./golden/call-graph-compared.mmd');
    l10n.config({ contents: german });
    const translated = await diagramOf(languageServerDocument());
    expect(translated.text).not.toContain('language server only');
    expect(translated.text).not.toContain('not in language server');
  });

  it('writes the compared module graph with change symbols, flat and nested', async () => {
    const flat = await diagramOf(moduleGraphSnapshot('shopDeleted'), { anchor: 'py:app' });
    inert(flat);
    expect(flat.text).toMatch(/^ {2}n\d+\["#43; shop"\]$/m);
    expect(flat.text).toMatch(/^ {2}n\d+\["#8722; shop\.orders"\]$/m);
    expect(flat.text).toMatch(/-->\|"#8722;"\| n\d+$/m);
    await expect(flat.text).toMatchFileSnapshot('./golden/module-graph-compared.mmd');
    const nested = await diagramOf(moduleGraphSnapshot('shopDeleted'), {
      anchor: 'py:app',
      layout: { nested: true },
    });
    inert(nested);
    expect(nested.text).toMatch(/^ {2}subgraph n\d+\["#8722; shop"\]$/m);
    await expect(nested.text).toMatchFileSnapshot('./golden/module-graph-compared-packages.mmd');
  });
});

describe('what the page draws besides labels', () => {
  it('marks collapsed groups that hide changes with the dot (D-M4-8)', async () => {
    // A collapsed class card: its summary row.
    const card = await diagramOf(
      changed(fixture(classAnatomy), {
        [id('BaseClient.session')]: 'added',
        [id('BaseClient.__init__')]: 'added',
      }),
      { anchor: id('RetryingClient'), collapsed: { [id('BaseClient')]: true } },
    );
    expect(linesOf(card)).toContain('#8226; 2 hidden members');
    // A collapsed method: its row, in the place of the change symbol.
    const outer = 'py:anatomy_cases.Outer';
    const method = await diagramOf(
      changed(anatomyCasesDocument(), { [`${outer}.run.helper`]: 'modified' }),
      { anchor: outer, collapsed: { [`${outer}.run`]: true } },
    );
    expect(linesOf(method)).toContain('#8226; run(self) int');
    // A summary box, unless its own change symbol takes the place.
    const summary = await diagramOf(
      changed(moduleGraphSnapshot('workspace'), { 'py:ring.a': 'modified' }),
      { anchor: 'py:app', collapsed: { 'py:ring': true } },
    );
    expect(summary.text).toMatch(/^ {2}n\d+\["#8226; ring \+3"\]$/m);
    const own = await diagramOf(moduleGraphSnapshot('shopDeleted'), {
      anchor: 'py:app',
      collapsed: { 'py:shop~module': true },
    });
    expect(own.text).toMatch(/^ {2}n\d+\["#8722; shop \+4"\]$/m);
    expect(own.text).not.toContain('#8226;');
  });

  it('draws certain class dependencies solid and the others dotted', async () => {
    const nodes = [
      node('py:m.A', 'class'),
      node('py:m.A.f', 'method', { parent: 'py:m.A' }),
      node('py:m.B', 'class'),
      node('py:m.B.g', 'method', { parent: 'py:m.B' }),
      node('py:m.B.h', 'method', { parent: 'py:m.B' }),
      node('py:m.C', 'class'),
    ];
    const edges = [
      edge('calls', 'py:m.A.f', 'py:m.B.g', { confidence: 'inferred' }),
      edge('calls', 'py:m.A.f', 'py:m.B.h'),
      edge('inherits', 'py:m.B', 'py:m.A'),
      edge('inherits', 'py:m.C', 'py:m.A', { confidence: 'unresolved' }),
    ];
    const diagram = await diagramOf({
      ...documentOf(nodes, edges, 'classAnatomy'),
      focus: 'py:m.A',
    });
    inert(diagram);
    const lines = linesOf(diagram);
    expect(lines).toContain('c0 --> c1 : Calls');
    expect(lines).toContain('c0 ..> c1 : Calls');
    expect(lines).toContain('c0 <|-- c1');
    expect(lines).toContain('c0 <|.. c2');
  });

  it('keeps the texts the page draws below labels', async () => {
    // An expanded external package's names.
    const modules = await diagramOf(moduleGraphSnapshot('workspace'), {
      anchor: 'py:app',
      collapsed: { 'py:os': false, 'py:typing': false },
    });
    inert(modules);
    expect(modules.text).toMatch(/^ {2}n\d+\["os #183; os\.path"\]$/m);
    expect(modules.text).toMatch(/^ {2}n\d+\["typing #183; typing\.TYPE_CHECKING"\]$/m);
    expect(modules.text).toMatch(/^ {2}n\d+\["json"\]$/m);
    // An unresolved target's reason and a control flow's removed lines.
    const calls = await diagramOf(callGraphSnapshot('placeOrder'), { hops: 2 });
    inert(calls);
    const post = linesOf(calls).find((line) => line.includes('client.post'));
    expect(decoded(post ?? '')).toMatch(/client\.post · .*hearback\.engine\.useJedi/);
    const flow = controlFlowDocument();
    const removed = await diagramOf({
      ...flow,
      nodes: flow.nodes.map((item) =>
        item.label.startsWith('self._log_retry')
          ? { ...item, change: 'modified', props: { statements: 1, removedLines: 3 } }
          : item,
      ),
    });
    inert(removed);
    expect(removed.text).toMatch(
      /^ {2}n\d+\["#126; self\.#95;log_retry#40;attempt#41; #183; 3 lines removed"\]$/m,
    );
  });

  it('annotates the boxes of a class diagram that are no classes', async () => {
    const nodes = [
      node('py:m.C', 'class'),
      node('py:m.C.run', 'method', { parent: 'py:m.C' }),
      node('py:m.helper', 'function'),
    ];
    const diagram = await diagramOf({
      ...documentOf(nodes, [edge('calls', 'py:m.C.run', 'py:m.helper')], 'classAnatomy'),
      focus: 'py:m.C',
    });
    inert(diagram);
    expect(diagram.text).toContain('  class c1["helper"] {\n    <<Function>>\n  }\n');
    // The fixture's unresolved getattr call.
    const anatomy = await diagramOf(fixture(classAnatomy));
    expect(anatomy.text).toMatch(
      /^ {2}class c\d+\["getattr[^"]*"\] \{\n {4}<<Unresolved target>>$/m,
    );
  });

  it('writes inherited methods in the method syntax, with the class that defines them', async () => {
    const diagram = await diagramOf(anatomyCasesDocument(), {
      anchor: 'py:anatomy_cases.Square',
    });
    inert(diagram);
    const lines = linesOf(diagram);
    expect(lines).toContain('unit() str #40;Shape#41;');
    expect(lines).toContain('create(cls) #34;Shape#34; #40;Shape#41;');
    expect(lines).toContain('build(cls) #40;Shape#41;');
    // The base's own rows read the same, without the class.
    expect(lines).toContain('unit() str');
  });

  it('writes its texts in the display language', async () => {
    l10n.config({ contents: german });
    const anatomy = await diagramOf(comparedAnatomy());
    expect(linesOf(anatomy)).toContain('c1 --> c0 : #8722; Lesezugriffe');
    const modules = await diagramOf(moduleGraphSnapshot('workspace'), { anchor: 'py:app' });
    expect(modules.text).toContain('|"#8635; 2 #40;verzögerte oder reine Typimporte#41;"|');
  });
});

describe('hostile labels', () => {
  const HOSTILE = [
    '__init__(self) -> None',
    '"quoted" \'single\'',
    '#35; &amp; &lt;b&gt;',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'end',
    'click n0 href "javascript:alert(1)"',
    '%%{init: {"securityLevel": "loose"}}%%',
    'a]b[c(d)e{f}g|h',
    '`md` **bold** *it*',
    'x --> y; z',
    'ﬂ°lt¶ß forged',
    'List~int~ static$ abstract*',
    '+public -private',
    '⟨U+202E⟩ ünïcödé 😀',
    'a\\b\nnext',
    '',
  ];

  it('stay text in flowchart labels and edge labels', async () => {
    const nodes = HOSTILE.map((label, position) =>
      node(`py:m.f${String(position)}`, 'function', { label }),
    );
    const edges = nodes.slice(1).map((target) => edge('raises', 'py:m.f0', target.id));
    const diagram = await diagramOf({ ...documentOf(nodes, edges), focus: 'py:m.f0' });
    inert(diagram);
    const labels = [...diagram.text.matchAll(/^ {2}n\d+\["([^"]*)"\]$/gm)].map((match) =>
      decoded(match[1] ?? ''),
    );
    for (const label of HOSTILE) {
      expect(labels, JSON.stringify(label)).toContain(label === '' ? ' ' : label);
    }
    // Edge labels are quoted and encoded too.
    expect(diagram.text).toMatch(/-->\|"Raises"\| n\d+$/m);
  });

  it('stay text in class labels and members', async () => {
    const classes = HOSTILE.map((label, position) =>
      node(`py:m.C${String(position)}`, 'class', { label }),
    );
    const members = HOSTILE.map((label, position) =>
      node(`py:m.C0.a${String(position)}`, 'attribute', {
        label: label === '' ? 'x' : label,
        parent: 'py:m.C0',
      }),
    );
    const document: GraphDocument = {
      ...documentOf(
        [...classes, ...members],
        [edge('inherits', 'py:m.C1', 'py:m.C0')],
        'classAnatomy',
      ),
      focus: 'py:m.C0',
    };
    const diagram = await diagramOf(document, {
      filters: { showPrivate: true, showDunder: true },
    });
    inert(diagram);
    const labels = [...diagram.text.matchAll(/^ {2}class c\d+\["([^"]*)"\]/gm)].map((match) =>
      decoded(match[1] ?? ''),
    );
    for (const label of HOSTILE) {
      expect(labels, JSON.stringify(label)).toContain(label === '' ? ' ' : label);
    }
    // Members are lines inside the braces, never with a raw brace, quote or line break.
    const body = /\{\n([\s\S]*?)\n {2}\}/.exec(diagram.text)?.[1] ?? '';
    for (const line of body.split('\n')) {
      // Besides the #<n>; entities, nothing that could be syntax or Markdown.
      expect(line.replace(/#\d+;/g, '')).toMatch(/^ {4}[^{}"<>`*~$%:;|\\#]+$/);
    }
    expect(diagram.text).toMatch(/^ {2}c\d+ <\|-- c\d+$/m);
  });

  it('stay text in method names, parameters and return annotations', async () => {
    // Methods are the one place where the export writes Mermaid syntax (literal parentheses) next
    // to text from analyzed code.
    const methods = HOSTILE.map((text, position) =>
      node(`py:m.C0.m${String(position)}`, 'method', {
        label: text === '' ? 'x' : text,
        parent: 'py:m.C0',
        props: { signature: `(self, x=${JSON.stringify(text)}, *a) -> ${text}` },
      }),
    );
    const document: GraphDocument = {
      ...documentOf([node('py:m.C0', 'class'), ...methods], [], 'classAnatomy'),
      focus: 'py:m.C0',
    };
    const diagram = await diagramOf(document, {
      filters: { showPrivate: true, showDunder: true },
    });
    inert(diagram);
    const body = /\{\n([\s\S]*?)\n {2}\}/.exec(diagram.text)?.[1] ?? '';
    const lines = body.split('\n');
    expect(lines).toHaveLength(HOSTILE.length);
    const found = new Map<string, { parameters: string; returns: string }>();
    for (const line of lines) {
      // Besides the #<n>; entities, the parentheses are the only syntax in a method line.
      expect(line.replace(/#\d+;/g, ''), line).toMatch(
        /^ {4}[^(){}"<>`*~$%:;|\\]*\([^(){}"<>`]*\)( [^(){}"<>`]*)?$/,
      );
      const parts = /^ {4}(.*)\((.*)\)(?: (.*))?$/.exec(line);
      found.set(decoded(parts?.[1] ?? ''), {
        parameters: decoded(parts?.[2] ?? ''),
        returns: decoded(parts?.[3] ?? ''),
      });
    }
    for (const text of HOSTILE) {
      expect(found.get(text === '' ? 'x' : text), JSON.stringify(text)).toEqual({
        parameters: `self, x=${JSON.stringify(text)}, *a`,
        returns: text.trim(),
      });
    }
  });
});

describe('mermaidText', () => {
  it('encodes syntax, Markdown and directives and keeps words', () => {
    expect(mermaidText('__init__')).toBe('#95;#95;init#95;#95;');
    expect(mermaidText('max_retries: int = 3')).toBe('max_retries#58; int = 3');
    expect(mermaidText('"x" <y>')).toBe('#34;x#34; #60;y#62;');
    expect(mermaidText('%%{init}%%')).toBe('#37;#37;#123;init#125;#37;#37;');
    expect(mermaidText('end')).toBe('end');
    expect(mermaidText('a*b')).toBe('a#42;b');
    expect(mermaidText('+x-y')).toBe('#43;x-y');
    expect(mermaidText('😀')).toBe('#128512;');
  });

  it('breaks Mermaid’s own placeholders', () => {
    expect(mermaidText('ﬂ°lt¶ß')).toBe('#64258;#8203;#176;lt#182;#8203;#223;');
  });

  it('never gives an empty label', () => {
    expect(mermaidText('')).toBe('#32;');
    expect(mermaidText('', '')).toBe('');
  });
});

describe('mermaidMember', () => {
  it('encodes the first letter of a member that reads as a statement', () => {
    expect(mermaidMember('click n0 href x')).toBe('#99;lick n0 href x');
    expect(mermaidMember('End')).toBe('#69;nd');
    expect(mermaidMember('endpoint')).toBe('endpoint');
    expect(mermaidMember('__init__')).toBe('#95;#95;init#95;#95;');
  });
});

describe('splitSignature', () => {
  it('splits the parameters from the return annotation', () => {
    expect(splitSignature('(self, url: str) -> bytes')).toEqual({
      parameters: 'self, url: str',
      returns: 'bytes',
    });
    expect(splitSignature('()')).toEqual({ parameters: '', returns: '' });
  });

  it('keeps brackets and quoted parentheses inside the parameters', () => {
    expect(splitSignature('(x: dict[str, int] = {}, y: str = ")") -> tuple[int, ...]')).toEqual({
      parameters: 'x: dict[str, int] = {}, y: str = ")"',
      returns: 'tuple[int, ...]',
    });
  });

  it('gives undefined for another shape', () => {
    expect(splitSignature('x')).toBeUndefined();
    expect(splitSignature('(unclosed')).toBeUndefined();
  });
});

describe('views and limits', () => {
  it('has no diagram for the state matrix', async () => {
    expect(hasMermaid('stateMatrix')).toBe(false);
    const document = { ...fixture(classAnatomy), view: 'stateMatrix' as const };
    const snapshot = await laidOut(document, { anchor: document.focus });
    expect(toMermaid(snapshot.input, 'stateMatrix')).toBeUndefined();
  });

  it('tells when renderers would refuse a diagram', () => {
    const small: MermaidDiagram = { text: 'flowchart LR\n', kind: 'flowchart', edges: 1 };
    expect(exceedsMermaidLimits(small)).toBe(false);
    expect(exceedsMermaidLimits({ ...small, edges: MERMAID_MAX_EDGES + 1 })).toBe(true);
    expect(
      exceedsMermaidLimits({ ...small, kind: 'classDiagram', edges: MERMAID_MAX_EDGES + 1 }),
    ).toBe(false);
    expect(exceedsMermaidLimits({ ...small, text: 'x'.repeat(MERMAID_MAX_TEXT_LENGTH + 1) })).toBe(
      true,
    );
  });
});
