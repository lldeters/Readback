// Mermaid export (P1-100, P1-113, D14): golden files for the fixture retrying_client.py in every
// view that has a diagram, hostile labels that stay text, generated ids, and never a click, link,
// callback, comment, directive or front matter.
import { describe, expect, it } from 'vitest';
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
import { documentOf, edge, moduleGraphSnapshot, node } from '../graph/fixtures';

function fixture(document: unknown): GraphDocument {
  return structuredClone(document) as GraphDocument;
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
    await expect(diagram.text).toMatchFileSnapshot('./golden/module-graph-packages.mmd');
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
