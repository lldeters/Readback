// @ts-check
// Generates the pinned ELK input graphs of the layout performance gate (ADR 018, P1-131) into
// webview/test/fixtures/perf/. The graphs are what the view builders hand to ELK: class cards with
// fixed ports per member row, a call DAG, a control flow with one terminal per exit, and a dense
// random port graph that is reported only. A seeded generator makes them reproducible; the
// committed files are the reference, so a change here shows up as a diff.
//   node scripts/gen-perf-graphs.mjs           write the corpora
//   node scripts/gen-perf-graphs.mjs --check   fail if a committed corpus differs
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(repoRoot, 'webview', 'test', 'fixtures', 'perf');

/** @typedef {import('elkjs/lib/elk-api').ElkNode} ElkNode */
/** @typedef {import('elkjs/lib/elk-api').ElkExtendedEdge} ElkExtendedEdge */
/** @typedef {import('elkjs/lib/elk-api').ElkPort} ElkPort */

/**
 * mulberry32: a small seeded PRNG, so the corpora do not depend on Math.random.
 * @param {number} seed
 */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {() => number} next @param {number} count */
const pick = (next, count) => Math.floor(next() * count);

const CARD_WIDTH = 240;
const HEADER_HEIGHT = 44;
const ROW_HEIGHT = 20;

/**
 * Class cards as WP20 builds them: one node per class with a fixed west and east port per member
 * row, so that edges dock at the row.
 * @param {() => number} next
 * @param {number} cards
 * @param {number} meanRows
 */
function classCards(next, cards, meanRows) {
  /** @type {ElkNode[]} */
  const children = [];
  /** @type {{ attributes: number[], methods: number[] }[]} */
  const members = [];
  for (let card = 0; card < cards; card++) {
    const rows = Math.max(4, Math.round(meanRows * (0.6 + 0.8 * next())));
    const attributes = Math.max(1, Math.round(rows * 0.35));
    /** @type {ElkPort[]} */
    const ports = [];
    for (let row = 0; row < rows; row++) {
      const y = HEADER_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
      ports.push(
        {
          id: `c${card}.r${row}.w`,
          x: -1,
          y,
          width: 1,
          height: 1,
          layoutOptions: { 'elk.port.side': 'WEST', 'elk.port.index': String(rows - row) },
        },
        {
          id: `c${card}.r${row}.e`,
          x: CARD_WIDTH,
          y,
          width: 1,
          height: 1,
          layoutOptions: { 'elk.port.side': 'EAST', 'elk.port.index': String(row) },
        },
      );
    }
    children.push({
      id: `c${card}`,
      width: CARD_WIDTH,
      height: HEADER_HEIGHT + rows * ROW_HEIGHT + 8,
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
      ports,
    });
    members.push({
      attributes: Array.from({ length: attributes }, (_, row) => row),
      methods: Array.from({ length: rows - attributes }, (_, index) => attributes + index),
    });
  }
  return { children, members };
}

/** A realistic class anatomy: calls and attribute accesses mostly within a card. */
function classAnatomy() {
  const next = random(14);
  const { children, members } = classCards(next, 30, 10);
  /** @type {ElkExtendedEdge[]} */
  const edges = [];
  const edge = (/** @type {string} */ source, /** @type {string} */ target) => {
    edges.push({ id: `e${edges.length}`, sources: [source], targets: [target] });
  };
  members.forEach(({ attributes, methods }, card) => {
    for (const method of methods) {
      // self.x() calls dock at the east side of both rows, attribute accesses at the west side.
      for (let call = pick(next, 3); call > 0 && methods.length > 1; call--) {
        const target = methods[pick(next, methods.length)] ?? method;
        if (target !== method) {
          edge(`c${card}.r${method}.e`, `c${card}.r${target}.e`);
        }
      }
      for (let access = 1 + pick(next, 2); access > 0; access--) {
        const attribute = attributes[pick(next, attributes.length)] ?? 0;
        edge(`c${card}.r${method}.w`, `c${card}.r${attribute}.w`);
      }
    }
  });
  // Inheritance from an earlier class, and overrides from a subclass method to a base method.
  for (let card = 1; card < members.length; card++) {
    if (next() >= 0.6) {
      continue;
    }
    const base = pick(next, card);
    edge(`c${card}`, `c${base}`);
    const own = members[card]?.methods ?? [];
    const inherited = members[base]?.methods ?? [];
    for (let override = 1 + pick(next, 2); override > 0; override--) {
      const method = own[pick(next, own.length)];
      const target = inherited[pick(next, inherited.length)];
      if (method !== undefined && target !== undefined) {
        edge(`c${card}.r${method}.e`, `c${base}.r${target}.e`);
      }
    }
  }
  return { id: 'root', children, edges };
}

/** Random edges between rows of random cards: dense crossing ports, the hard case. */
function randomPorts() {
  const next = random(23);
  const { children, members } = classCards(next, 30, 10);
  /** @type {ElkExtendedEdge[]} */
  const edges = [];
  while (edges.length < 400) {
    const from = pick(next, members.length);
    const to = pick(next, members.length);
    const fromRows = (members[from]?.attributes.length ?? 0) + (members[from]?.methods.length ?? 0);
    const toRows = (members[to]?.attributes.length ?? 0) + (members[to]?.methods.length ?? 0);
    const side = next() < 0.5 ? 'w' : 'e';
    edges.push({
      id: `e${edges.length}`,
      sources: [`c${from}.r${pick(next, fromRows)}.${side}`],
      targets: [`c${to}.r${pick(next, toRows)}.${side}`],
    });
  }
  return { id: 'root', children, edges };
}

/** A call DAG: functions with label-sized boxes, calls only to later functions. */
function callDag() {
  const next = random(2);
  const functions = 300;
  /** @type {ElkNode[]} */
  const children = Array.from({ length: functions }, (_, index) => {
    const name = 6 + pick(next, 24);
    return { id: `f${index}`, width: 40 + name * 7, height: 36 };
  });
  /** @type {ElkExtendedEdge[]} */
  const edges = [];
  const seen = new Set();
  for (let index = 0; index < functions - 1; index++) {
    for (let call = pick(next, 4); call > 0; call--) {
      const target = Math.min(functions - 1, index + 1 + pick(next, 40));
      const key = `${index}>${target}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ id: `e${edges.length}`, sources: [`f${index}`], targets: [`f${target}`] });
      }
    }
  }
  return { id: 'root', children, edges };
}

/**
 * The control flow of one long function: blocks, if/else, loops with back edges, try/except and
 * early exits. Every return and raise gets its own terminal; one shared exit made ELK take 73 s
 * at 1,000 nodes.
 */
function controlFlow() {
  const next = random(3);
  const size = 300;
  /** @type {ElkNode[]} */
  const children = [];
  /** @type {ElkExtendedEdge[]} */
  const edges = [];
  const node = (/** @type {'statement' | 'decision' | 'terminal'} */ kind) => {
    const id = `n${children.length}`;
    const box =
      kind === 'decision'
        ? { width: 120, height: 56 }
        : kind === 'terminal'
          ? { width: 90, height: 32 }
          : { width: 140 + pick(next, 120), height: 32 };
    children.push({ id, ...box });
    return id;
  };
  const edge = (/** @type {string} */ source, /** @type {string} */ target) => {
    edges.push({ id: `e${edges.length}`, sources: [source], targets: [target] });
  };
  const room = () => children.length < size - 2;
  /** @param {string} from @param {number} budget @param {number} depth @returns {string} */
  const sequence = (from, budget, depth) => {
    let current = from;
    while (budget > 0 && room()) {
      const choice = next();
      if (depth < 6 && choice < 0.18 && budget > 6) {
        const decision = node('decision');
        edge(current, decision);
        const half = Math.floor((budget - 2) / 2);
        const left = sequence(decision, Math.max(1, Math.floor(half * next())), depth + 1);
        const right = sequence(decision, Math.max(1, Math.floor(half * next())), depth + 1);
        const join = node('statement');
        edge(left, join);
        edge(right, join);
        current = join;
        budget -= 4;
      } else if (depth < 6 && choice < 0.28 && budget > 6) {
        const head = node('decision');
        edge(current, head);
        const body = sequence(head, Math.max(1, Math.floor((budget / 3) * next())), depth + 1);
        edge(body, head);
        const after = node('statement');
        edge(head, after);
        current = after;
        budget -= 4;
      } else if (depth < 6 && choice < 0.34 && budget > 6) {
        const attempt = node('statement');
        edge(current, attempt);
        const body = sequence(attempt, Math.max(1, Math.floor((budget / 4) * next())), depth + 1);
        const handler = node('statement');
        edge(attempt, handler);
        const after = node('statement');
        edge(body, after);
        edge(handler, after);
        current = after;
        budget -= 4;
      } else if (choice < 0.37) {
        // An early return or raise: a decision with its own terminal.
        const decision = node('decision');
        edge(current, decision);
        edge(decision, node('terminal'));
        current = decision;
        budget -= 2;
      } else {
        const statement = node('statement');
        edge(current, statement);
        current = statement;
        budget -= 1;
      }
    }
    return current;
  };
  const entry = node('terminal');
  const last = sequence(entry, size, 0);
  edge(last, node('terminal'));
  return { id: 'root', children, edges };
}

/** @type {readonly { name: string, view: string, gate: boolean, description: string, build: () => ElkNode }[]} */
export const CORPORA = Object.freeze([
  {
    name: 'classAnatomy300',
    view: 'classAnatomy',
    gate: true,
    description:
      'Realistic class anatomy: 30 cards with about 300 member rows and fixed ports, at least 80 % of the edges within a card, plus inheritance and override edges.',
    build: classAnatomy,
  },
  {
    name: 'callDag300',
    view: 'callGraph',
    gate: true,
    description: 'Call graph: a DAG of 300 functions whose calls only go to later functions.',
    build: callDag,
  },
  {
    name: 'controlFlow300',
    view: 'controlFlow',
    gate: true,
    description:
      'Control flow of one function with about 300 nodes: branches, loops, handlers and one terminal per exit.',
    build: controlFlow,
  },
  {
    name: 'randomPorts300',
    view: 'classAnatomy',
    gate: false,
    description:
      'Report only: 30 cards with about 300 rows and 400 random edges between rows of any cards.',
    build: randomPorts,
  },
]);

/** @param {{ name: string, view: string, gate: boolean, description: string, build: () => ElkNode }} corpus */
async function render(corpus) {
  const file = path.join(OUTPUT, `${corpus.name}.json`);
  const document = {
    name: corpus.name,
    view: corpus.view,
    gate: corpus.gate,
    description: corpus.description,
    graph: corpus.build(),
  };
  const options = (await prettier.resolveConfig(file)) ?? {};
  const text = await prettier.format(JSON.stringify(document), { ...options, filepath: file });
  return { file, text };
}

async function main() {
  const check = process.argv.includes('--check');
  await mkdir(OUTPUT, { recursive: true });
  let stale = 0;
  for (const corpus of CORPORA) {
    const { file, text } = await render(corpus);
    const relative = path.relative(repoRoot, file);
    if (check) {
      const current = await readFile(file, 'utf8').catch(() => undefined);
      if (current !== text) {
        console.error(`${relative} is out of date. Run "node scripts/gen-perf-graphs.mjs".`);
        stale += 1;
      }
    } else {
      await writeFile(file, text, 'utf8');
      console.log(`Wrote ${relative} (${String(text.length)} bytes).`);
    }
  }
  process.exitCode = stale > 0 ? 1 : 0;
}

await main();
