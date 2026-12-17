# ADR 018: ELK packaging, the layout worker and the graph size policy

- Status: Accepted
- Date: 2026-11-19

## Context

Spec section 5.5 asks for the elkjs layered layout in a Web Worker, and section 8 for a 300-node
layout under 2 seconds without blocking the UI. [ADR 008](008-webview.md) allows workers only from
`blob:` URLs and forbids loading anything inside them; [ADR 009](009-license-policy.md) makes elkjs
(`EPL-2.0 OR GPL-3.0-or-later`) the only license exception and requires it to ship unmodified,
separate from Hearback's code, with its license text, a source link and a notice the license gate
sees. The webview has no `retainContextWhenHidden`, so a hidden panel loses its page.

The research for the Phase 1 plan and the measurements of this work package found:

- `lib/elk.bundled.js` of elkjs 0.12.1 is a browserify bundle that defines the global `ELK` when it
  runs as a classic script. Without `workerUrl` or `workerFactory`, `new ELK()` lays out in the
  calling thread through elkjs's FakeWorker, so inside a worker the layout runs in that worker. The
  file contains no `eval`, `new Function`, `importScripts`, `fetch(` or `import(`.
- The constructor also installs ELK's own dispatcher as `self.onmessage` when it runs in a worker.
  Left in place, it answers ELK's own protocol and throws on a `null` message.
- Every object ELK returns carries `$H` identity hashes that differ per run; without them the output
  is byte-identical across runs.
- ELK does not recognize arrays from another JavaScript realm (seen when a Node `vm` context ran
  the blob), so a graph must come from the realm that runs ELK. Worker messages are structured
  clones made in the worker, so the real worker is not affected.
- ELK ignores unknown option ids and enum values without a warning. It reads a node option such as
  `layered.edgeRouting.selfLoopDistribution` only from the node itself, so on the root it changes
  nothing, and that option acts only on free ports: with `EQUALLY` on the root, or on cards with
  `FIXED_POS` ports, no layout changed. ELK's default layering is network simplex.
- In Chromium, the task that delivers a message begins before its handler can read the clock, and
  `requestAnimationFrame` callbacks run before the frame's style, layout and paint, in the same
  task. In the production page, a 148 ms rendering task and a 302 ms receiving task were missing
  from `layoutDone` until the report waited for the painted frame and counted overlapping tasks.
- Module 4 of `elk.bundled.js` is `dist/browser/index.cjs` of web-worker 1.4.1 (Apache-2.0), an
  exact devDependency of elkjs that is not installed; the file is byte-identical in web-worker
  1.5.0.
- Times (elkjs 0.12.1, 4-vCPU sandbox), in the worker after a warm-up, with the options below:
  - Node, median of five: class anatomy of 30 cards with 288 rows and 475 port edges 127 ms; a
    300-node call DAG 196 ms; a 301-node control flow with one terminal per exit 100 ms; 30 cards
    with 400 random row edges 4.7 s.
  - Chromium 153, production build: worker start (both downloads, ELK's construction, first
    answer) 146 ms; the 300-node call DAG laid out flat 293 ms and the control flow 187 ms, with no
    main-thread long task.
  - The plan's research: a module graph with nested package boxes took 4.4 s at 300 modules, one
    shared control-flow exit took 73 s at 1,000 nodes, NETWORK_SIMPLEX placement 3.1 to 3.9 s on
    300-node call graphs and control flows.
  - A warm-up layout (about 170 ms in Node) shortens the next 300-node layout by 100 to 160 ms. When
    a layout is already waiting, warming up first is slower than laying out at once.
- ELK recurses along chains. In a Chromium dedicated worker it throws a `RangeError` (maximum call
  stack size exceeded) on a chain of about 3,550 nodes, with the call-graph, control-flow and
  module-graph options alike, while the same chain closed into a cycle lays out at 8,000 nodes.
  Node's larger stack lays out 5,000-node chains, so the Node gate cannot see the limit. After the
  overflow, the same ELK lays out a 300-node graph normally.

## Decision

**Packaging.** `esbuild.mjs` copies `node_modules/elkjs/lib/elk.bundled.js` and `LICENSE.md` byte
for byte to `dist/webview/elkjs/` and describes both in `out/meta/elkjs.json`, in the metafile
format, which `scripts/notices.mjs` reads by default. `.vscodeignore` ships both files. The notices
script lists elkjs under its exception and, through `EMBEDDED_PACKAGES`, web-worker 1.4.1 with the
Apache-2.0 text from its tarball (SHA-256 of the text and of the embedded code are pinned in
`test/repo/notices.test.ts`). The embedded entry applies only to elkjs 0.12.2, and the gate checks
that the shipped file still contains the code, so an elkjs update fails until the entry is
reviewed. It was last reviewed for 0.12.2 (2026-12-17), whose `elk.bundled.js` differs from
0.12.1's only in browserify module 2, the compiled ELK; the shim in module 4 is unchanged.
Hearback's code imports only elkjs's types.

**The worker.** The page fetches `elkjs/elk.bundled.js` and `layout.worker.js` (both allowed by
`connect-src`) and starts one classic worker from
`Blob([elk, '\n;\n', worker], { type: 'text/javascript' })`; the URL is revoked after the first
answer. The worker constructs `new ELK({ algorithms: ['layered'] })` without `workerUrl` or
`workerFactory`, then sets `self.onmessage = null`. It serves `ping`, `warmUp` and `layout{id}` one
at a time, measures `layoutMs` around `elk.layout()`, and returns the result without `$H` and
without the input's `layoutOptions`. Without the elkjs part it answers every request with
`failed`. Content Security Policy violations inside the worker fire only on its global scope, where
the page's listener cannot see them (an `eval` in a blob worker under the webview's policy reached
only the worker's own listener), so the worker forwards each as a `cspViolation` notice, and the
page reports it to the host like its own.

**Lifecycle (`webview/src/layout/layoutClient.ts`).**

- The worker starts lazily with the first layout that the layout cache cannot answer, or early when
  the host sends `setBusy` while the engine analyses. An early start runs the warm-up.
- It stays alive between layouts and runs one job at a time.
- A newer layout supersedes a waiting one at once. A running layout cannot be interrupted: it
  finishes and its result is discarded.
- The worker is terminated and restarted only when a superseded layout has run for 750 ms, or when a
  layout reaches the 10 s timeout, which fails it. The restarted worker warms up unless a layout
  waits; that layout then goes first and warms it up.
- A warm-up that reaches the timeout stops its worker without a restart into the next warm-up; a
  layout that waited for it gets a new worker.
- A worker that crashes fails its layout; a waiting layout gets one new worker, a crash is not
  retried on its own. A start that fails and a warm-up that times out or crashes are reported once
  as `workerError`, and only the next layout tries again: `setBusy`, which the host sends with
  every indexing progress update, does not.

**Layout options (`webview/src/graph/elk/options.ts`).** Base: layered, orthogonal edges,
`spacing.nodeNode` 24, `layered.spacing.nodeNodeBetweenLayers` 48 and `BRANDES_KOEPF` node
placement; NETWORK_SIMPLEX node placement is never used, while layering keeps ELK's default, network
simplex, which the measured times include. Per view: class anatomy `UP`, call graph `RIGHT`, control
flow `DOWN` with `DEPTH_FIRST` cycle breaking, module graph `RIGHT`; class anatomy, state matrix,
call graph and control flow keep the input's model order (`NODES_AND_EDGES`), which the builders
make deterministic, in the default variant only (fix rounds of milestone 4, below; owner decision of
2026-12-06). No self-loop option is set: an edge between two rows of a class card runs between their
fixed ports. The fast variant (`layered.thoroughness` 1, greedy switch `OFF`) applies when an
estimate counts more than 100 boxes, 150 ports or 300 edges at any level of the hierarchy. Nested
package boxes use `INCLUDE_CHILDREN` with `ROOT` coordinates and are only built up to 100 boxes.
ELK does not support model-order strategies on a box laid out as part of its parent's hierarchy
(eclipse-elk/elk#1182), such as a model-order cycle breaker, `considerModelOrder.strategy` other
than `NONE` or `forceNodeModelOrder`. elkjs 0.12.2 refuses them there with an
`UnsupportedConfigurationException`, even on a box of one node; 0.12.1 failed on many of them with a
`TypeError`. The model order is set on the root only, never on a package box, whose one option is
`elk.padding`.
Tests check that every option id is one that `knownLayoutOptions()` lists for parents, since the
options sit on the root; that every enum value other than ELK's default changes a small layout,
which a value on the wrong option or a misspelled one would not; and that every enum value is a
string of the shipped `elk.bundled.js`, which also covers the defaults. The view builders of WP20
(`webview/src/graph/elk/build*.ts`) replaced the flat stand-in `buildGeneric.ts`; the graph model
they build on is described below.

**Size policy (D12).** `hearback.graph.maxNodes` (default 300) counts visible GraphDocument nodes,
member rows included. Above it the webview collapses groups, deepest and largest first, and keeps
the focused symbol's group open; the module graph also has a line budget (below). The module graph
is flat by default; control flow gets one
terminal per return and raise. The engine caps a result at 10 × maxNodes, at most 10,000 nodes, and
a control flow or a call graph at most 3,000 nodes (below), and sets `meta.truncated`. The
webview's graph model collapses (below).

ELK's stack limit is part of the size policy. Collapsing keeps the drawn boxes and rows of
documents with groups (classes, modules, packages) at maxNodes, the inherited rows of class cards
included, but a control flow and a flat call graph have few groups to collapse. The engine
therefore cuts these two views at min(10 × maxNodes, 3,000) nodes (`graph.node_cap()`, owner
decision of 2026-12-04), so that a chain of theirs stays near or below the roughly 3,550 boxes at
which a plain chain overflows ELK in a Chromium worker. The depth at which ELK overflows depends on
the shape, though: a control flow of `if` statements in a row overflowed at 2,903 boxes and
more, in network simplex layering, so a control flow at the cap can still overflow (measured in
the decisions step of milestone 4, below). The other views stay below the limit as long as
maxNodes does, which goes up to 5,000. The worker therefore answers a RangeError with the reason
`tooLarge`; the page shows a localized "too large to lay out" state that suggests a lower
`hearback.graph.maxNodes` (since the second fix round of milestone 4 only where that makes the
graph smaller, below), reports the error to the log, and keeps the worker. The VS Code gate
(WP27) lays out a document of the largest size, since only a real worker shows the limit: it
reports whether a control flow at the cap laid out, and requires the too-large state beyond the cap
([ADR 020](020-release-and-publishing.md), the performance step).

**The module graph's line budget**, decided by the owner on 2026-12-06 (D-M4-3, a refinement of
D12 that the plan records). The size policy counted boxes only, but ELK's time grows with the drawn
edges: at the default maxNodes of 300 a workspace of 500 modules (208 boxes, 2,232 edges) took
5.8 s, and 1,000 modules in packages of 50 were too large to lay out. Beside maxNodes, the module
graph therefore has a budget of `MODULE_GRAPH_LINE_BUDGET` (800) drawn lines
(`webview/src/graph/elk/options.ts`, next to `MAX_NESTED_BOXES`). After maxNodes has done its part,
`collapseGroups()` counts the lines as `derive.ts` draws them (an edge whose end lies in a
collapsed group ends at the group, and the edges of one kind between the same two boxes merge,
through the shared `drawnEnds()`), and while there are more than the budget it collapses one
package at a time: among the innermost open packages the policy may collapse (those without such a
package inside), the one that brings the most drawn lines, a line with an end inside it counting
once, ties in document order. It stops when the budget holds or nothing is left to collapse.
Innermost first keeps the policy's "deepest first": the package around them collapses only after
its subpackages, since it always brings at least as many lines. The user's choices win as for
maxNodes (a package the user expanded stays open, one the user collapsed counts as collapsed), and
the focused symbol's packages stay open. `GraphSize.lines` names the drawn lines, the budget and
the packages it collapsed; a graph whose budget collapsed a package shows the size banner "Showing
N of M nodes: packages with many imports are collapsed to draw at most 800 edges", localized. The
other views have no line budget.

Measured (synthetic graphs in the engine's shape, `webview/test/graph/moduleGraphs.ts`, 8 imports
of workspace modules and 3 of the standard library per module): 500 modules in 5 packages leave
8 boxes and 35 lines (all five packages collapsed, two by the budget), and the time to the first
view in Chromium (development build, the review harness) fell from 5.9 to 6.1 s (layout 4.8 s) to
0.38 to 0.40 s (layout 0.12 to 0.13 s); 1,000 modules in packages of 50 leave 23 boxes and 440
lines and show after 1.3 to 1.5 s (layout 0.69 to 0.79 s, longest task about 0.26 s), where they
ran into the layout timeout before. `npm run test:perf` gates both (`denseModules500`,
`denseModules1000`, medians about 20 ms and 0.44 s in Node). The budget bounds the time to about
the gate, not below it: just below the budget, 200 modules without packages and 799 lines took
1.6 to 1.7 s in Node and 1.8 to 2.0 s in Chromium (first view 2.4 to 2.6 s), 700 lines 0.7 to
1.2 s and 600 lines 0.6 to 0.7 s; `moduleLines800` reports that case without gating it. Limits:
modules without packages cannot be collapsed (500 of them with 5,460 lines took 35 s in Node, past
the layout timeout), and neither can the lines between collapsed packages (40 packages of
50 densely connected modules still draw 1,680 lines, 4 s in Node); a package the user expands can
bring the lines above the budget again.

Confirmed by the owner on 2026-12-15: the way the budget is carried out (among the innermost open
packages the one that brings the most drawn lines, ties in document order, `GraphSize.lines` and the
size banner), and the budget itself, which stays at about 800 lines (D-M4-3 unchanged) rather than
going down to about 650. Graphs just under the budget (a flat graph of about 200 modules) take 1.6
to 2.0 s to lay out against the 1.3 s of P1-131, 700 lines 0.7 to 1.2 s and 600 lines 0.6 to 0.7 s,
while the rule's results for the dense corpora take 0.12 to 0.79 s. So graphs near the budget are
only reported (`moduleLines800`), the layout gate checks the rule's results, and flat graphs without
packages, which the budget cannot fold, stay a known limit.

**Graph model (`webview/src/graph/`, WP20).** Pure functions from the document and the UI state
to the laid-out React Flow graph. `documentIndex.ts` checks and indexes the engine's output and is
the only place that reads `props` (`propsOf()`, typed by kind; an ESLint rule bans `.props`
elsewhere in the webview). `derive.ts` applies, in this order, the filters (private, dunder, edge
kinds, lowest confidence), the changed-nodes filter with k hops, the focus mode with k hops and the
collapsing of large graphs (`collapse.ts`), then reroutes edges into collapsed groups and merges
parallel ones. `search.ts` ranks label matches. `elk/buildLayoutInput.ts` picks the view builder:

- Class anatomy (and the state matrix): one card per class with a `FIXED_POS` west and east port
  per member row, as in the perf corpus; attribute accesses dock west, calls and overrides east,
  inheritance at the card.
- Call graph: one box per node, flat; the SQL and dbt views use the same flat builder with their
  own options until Phase 2.
- Control flow: one box per node in the shape of its kind; edges from a return or raise to an exit
  stay out, and an exit that only they reach is not drawn, so every return and raise is its own
  terminal.
- Module graph: flat; nested package boxes are a builder option that applies only up to 100 boxes.

Box sizes come from an injected measure function: an `OffscreenCanvas` in the fonts of
`theme.css` in the page, a deterministic estimate in tests. `toReactFlow.ts` places the laid-out
boxes as typed React Flow nodes whose handle ids are the port ids (each port is a source and a
target handle) and carries ELK's routes on the edges; `aria.ts` gives nodes and edges localized
aria labels. The layout controller derives the graph with the panel target's node as the anchor,
lays out the result, and lays out again on `refresh()` and on a `settings` message.

**Webview protocol v2 (`src/shared/webviewProtocol.ts`).** Every message is closed: the guards
reject unknown types, unknown keys and oversized values.

- Host to page: `setGraph{document, target, compare, settings}` with the target
  `{root, nodeId?}`, null exactly when the document is null, the base `{base, revision}` or null
  and the settings `{maxNodes, defaultHops}`;
  `setBusy{busy, progress?}` (also prewarms the worker); `setBanner{banner}` (the host's failure
  banner: kind, retry, selectInterpreter);
  `highlight{nodeId}` (null clears it), `focusNode{nodeId}`, `settings{settings}`, `focusSearch`,
  `exportDone{format, outcome}`, `languageServer{comparison}` (the result of the language-server
  comparison, WP24) and `test{action}`, honored only with `testMode`; its actions are
  `clickNode{nodeId, focusEditor}`, which does what a click does, since WP23 `setFilters` and
  `setViewport` (see the WP23 block below), and since WP25 `export{format}`.
- Page to host: `ready`, `workerReady{roundTripMs}`, `workerError{message}`, `cspViolation`,
  `error`, `openNode{nodeId, focusEditor}`, `requestView{view, nodeId?, hops?}` (one of the five
  Python views, 1 to 10 hops), `navigate{direction}` (back or forward), `retry`,
  `selectInterpreter`, `openDiagnostic{index}` (into the shown document's diagnostics),
  `exportFile{format, suggestedName, data}` (text up to 32 Mi UTF-16 code units, PNG bytes as a
  `Uint8Array` up to 64 MiB; the name is a file name without a directory part, so no `/`, `\`,
  control characters, `.` or `..`, and the host still makes it valid on its platform), `copyText`
  (up to 1 Mi code units), `compareWithLanguageServer`, `openDiff{nodeId}` (the details pane's
  comparison of a ghost with the working tree, WP17),
  `layoutDone{layoutMs, cached, firstViewMs?, longTasks?}` and, in test mode only, `viewState`
  (WP23), which reports the saved view state, and `banners` (the banners the page shows, for
  P1-025; WP16). The page sends node ids only. Texts stay capped at 2,000 characters.
  [ADR 017](017-host-integration.md) describes the messages of WP17, WP24 and the test hooks.
- `layoutDone` reports every layout, also one from the cache (`cached`, `layoutMs` 0), once the
  frame that shows it has been drawn. Animation frame callbacks run before that frame's style,
  layout and paint, in the same task, so the report waits for the next animation frame and then for
  one more task. `firstViewMs` belongs to the first graph of a page: from the start of the handler
  that receives the document to that point, the worker start included. `longTasks` lists at most
  100 main-thread long tasks (Long Tasks API) that ended after the document arrived: the task that
  received it, which began before its handler read the clock, and the frame's rendering count.
- Boot data adds `elkUri` and `testMode`, and the page a localized `<title>`. The Content Security
  Policy stays exactly as in ADR 008.
- The panel records `layoutDone` for the tests, and `hearback._test.showDocument` (registered only
  in ExtensionMode.Test) shows a GraphDocument without the engine. The hook reveals a hidden panel,
  whose page VS Code has destroyed; the panel counts as not ready while hidden, and its count of
  layouts goes on across reloads of the page, so that a test can always wait for the next one.

**View state (`webview/src/state/viewState.ts`).** The page keeps the view, the target key (root,
node id), filters, hops, focus, collapse choices and viewport, plus a cache of finished layouts, in
`setState`, at most every 500 ms: a change of the view state as soon as that interval allows, a new
layout when the page is idle as well (fix round of milestone 4, below); a page that is hidden also
tries to save at once (`pagehide`, `visibilitychange`), which does not reach VS Code 1.149. A layout
is cached under a hash of its ELK input including the options, and the whole cache stays under 512
KB of JSON: the least recently used layouts go first, and one that alone is larger is not cached.
Adding a layout serializes it and every kept layout once: rejecting a 1.9 MB layout (5,000 nodes)
next to 45 cached ones took 308 ms while shorter and shorter lists were tried, and takes 23 ms this
way (Vitest). The page keeps the cache as a string and serializes it only after a layout, so a
viewport change does not serialize the layouts again in the page. VS Code's `setState` still runs
`JSON.stringify` on the whole state with every call and posts the text to the workbench
(`pre/index.html` of VS Code 1.105), so every save copies the cache string with its quotes escaped:
with three 300-node layouts cached (419,000 characters), a save stringifies 496,000 characters, 1.2
ms in Node, at most every 500 ms. If the measurements in VS Code of the toolbar package (WP23) show
a cost, the cache leaves the viewport saves, for example to the host or to a less frequent save. For
another target the focus, collapse choices and viewport start over, while filters and hops stay. The
hops are stored only once the user chooses a number; until then the views follow
`hearback.graph.defaultHops` from the latest `setGraph` or `settings` message (`hopsOf`), so that a
change of the setting applies at once (P1-123) without overriding a choice. A reloaded page lays out
from the cache without starting the worker.

**Performance gate.** A Vitest project `perf` (`npm run test:perf`) lays out pinned corpora (four
at first; the blocks below add more) plus the label placement gates
from `scripts/gen-perf-graphs.mjs` through the worker's request loop with real ELK and the shipped
options: the class anatomy, the call DAG and the control flow must have a median in-worker
`layoutMs` of at most 1.3 s after a warm-up (five runs, up to three rounds), on Linux; other systems
report. The random port graph is reported only. `test:unit` and `test:coverage` name their projects,
so the gate never runs in the unit job.

**This record amends ADR 008:** the worker is started from two fetched files joined into one blob
and stays alive instead of running a one-time check; Phase 0's worker check at page start is gone,
so an empty panel starts no worker; the boot data gains `elkUri` and `testMode`; and the page uses
`getState` and `setState`.

**Refinements of the approved plan**, confirmed by the owner on 2026-12-03:

- The plan's file list for this package leaves out `src/views/graphPanelState.ts`. It changes,
  because its message switch covers every page message: it records `layoutDone` and accepts the
  other new requests without acting on them until the panel controller exists.
- `layoutDone` gains `cached`, so that a test can tell a worker layout from a cached one.
- A restarted worker warms up only when no layout waits (measured above); the plan says "restarted
  (with a warm-up)" without that condition.
- A warm-up that reaches the 10 s timeout is not restarted: restarting it with a warm-up, as the
  plan's rule reads, would restart a worker that never finishes one every 10 s, each time fetching
  1.6 MB and constructing ELK again.
- The worker also drops the input's `layoutOptions` from results, which keeps transfers and the
  cache small; the page has the input.
- The per-view and nested options live in `options.ts` next to the base and the fast variant, so the
  gate measures the options the view builders will use.
- The plan names most new messages without fields; this record fixes them. `setBanner` carries the
  failure banner of the host's analysis client.
- The layout pipeline outside React (`graphLayoutController.ts`, which bootstrap assembles) and the
  long-task recorder (`longTasks.ts`) are new modules; the React rules of the lint setup forbid
  setting state in effects and reading refs while rendering.
- The check of the enum values' spelling sits in `test/repo/workerBundle.test.ts`, which can read
  files; the webview project cannot read files outside the workspace root in every checkout.
- The plan's "NETWORK_SIMPLEX is never used" (D12) refers to node placement, which the research
  measured. ELK's default layering is network simplex as well; it stays, and the measured times
  include it.
- The plan gives the class anatomy "self-loops EQUALLY distributed" next to `FIXED_POS` row ports
  (WP20). ELK reads `selfLoopDistribution` only from the node itself and applies it only to free
  ports, so the value on the root changed no layout; it is left out, and the builders need no
  self-loop option for cards with fixed ports.
- The report-only corpus runs once per round instead of five times (about 5 s each).
- The plan writes the layout cache "only after a layout, the viewport separately". The page does,
  but VS Code's `setState` serializes the whole state with every call, so a viewport save copies
  the cache string as well (measured above); the cache stays in `setState` unless WP23 measures a
  cost in VS Code.

**Refinements of the graph model (WP20)**, confirmed by the owner on 2026-12-04:

- The filters never hide the anchor (the panel target's node, else `GraphDocument.focus`), the
  node of the focus mode, or their containers, and the size policy keeps their groups open. A
  lowest confidence above `unresolved` also hides the unresolved placeholder nodes. The
  changed-nodes filter applies only to a compared document (a base revision or a change status);
  otherwise it is ignored.
- The focus mode starts from the focused node and its descendants, so a focused class keeps its
  members.
- Collapsing: a group is a visible node with visible children or inherited rows. Groups collapse by
  depth (deepest first), then by the number of visible nodes and inherited rows below them (largest
  first), then in document order, until at most maxNodes nodes and rows are drawn. The user's
  choices win: a group the user collapsed stays collapsed below the limit, one the user expanded
  never collapses automatically. The warning shows whenever more than maxNodes nodes are visible,
  also when collapsing cannot get below the limit.
- An edge into a collapsed group ends at the group, an edge inside one disappears (a genuine
  self-loop stays), and edges of one kind between the same two drawn nodes merge into one with the
  surest confidence, the change status they share (else `modified`) and an id that starts with `#`.
- Search matches labels, and qualified names (the containers' labels joined with dots) when the
  query contains a dot; matches rank exact, exact ignoring case, prefix, word start (after a
  non-alphanumeric character or at a camelCase boundary), substring, then shorter text, then
  document order; at most 50. Case is ignored code point by code point, and a match's offsets
  refer to the label itself, also where lowercasing changes its length (İ).
- Class cards list their members in sections: class attributes, instance attributes, inherited
  members, properties, then the method groups in the schema's `MethodGroup` order (public,
  private, dunder, static, class, abstract). Inherited members are the visible members of the
  document's classes along the MRO that the class does not define itself (the first class along
  the MRO wins), plus attributes whose `owner` is another class; an inherited row only refers to
  the base's member, whose edges dock at the base's own card. Inherited rows are member rows
  without a node of their own, so the size policy counts them for their card (`inherited.ts`,
  computed in `derive.ts` for the two views with cards): they add to the total and to the number
  of hidden members of a collapsed card, and collapsing the card hides them. Collapsing the base
  does not: the subclass still lists what it inherits, so its card does not change with another
  card's state, and the count stays a plain sum per card. A function nested in a method follows
  it, indented; a nested class gets a card of its own. A collapsed card shows its header and one
  summary row and has no ports. Heights: title 28, bases and decorators 20 each, section title 20,
  row 20 (WP21), bottom padding 8; widths 160 to 480 (360 until the owner's decision of
  2026-12-04, below).
- An edge from a row to itself (a recursive method) stays out of ELK, which routes a loop on one
  fixed port as a point; the view draws it at the handle.
- Control flow: back edges (`FlowEdgeProps.back`) reach ELK reversed, as the schema asks, and
  `toReactFlow()` turns their route around again. A `with` node is drawn as a box before its body,
  not as an enclosing box: nested layouts need `INCLUDE_CHILDREN`, which the measurements above
  rule out for large graphs. The owner accepted this for 0.1.0 on 2026-12-04, and the plan's
  acceptance criterion P1-077 now reads "a with statement is drawn as a box before its body"
  (the engine still makes the `with` node the parent of its body). Branch labels stay out of ELK
  (no label dummies, as in the gate's corpus); the view places them.
- The module graph's nested boxes are a builder option without a control until the toolbar
  (WP23). An external package lists at most 20 of its names once the user expands it.
- The flat builder draws a class or module of the call graph as a box of its own, like any other
  node; a collapsed group is a summary box with the number of nodes it hides.
- `buildGeneric.ts`, which the plan of WP14 lists as the flat fallback, is removed rather than kept
  next to `buildFlat()`, which serves the same views from the derived graph.
- The page measures with an `OffscreenCanvas`: jsdom has no 2D canvas and reports one as not
  implemented, and the page needs no canvas element. VS Code changes its font variables in place
  on the root element when `editor.fontFamily` or `editor.fontSize` change, so the page watches
  that element's style attribute, reads the fonts again and, when they changed, forgets the
  measured widths and lays the shown graph out again.
- The layout snapshots of the controller carry the derived graph and the render models, and the
  page handles the `settings` message by laying out again, so that maxNodes and defaultHops apply
  at once (P1-123).
- The webview's table of the built-in side-effect rule ids (`webview/src/l10n/sideEffectRules.ts`)
  followed once WP05 wrote `builtin-rule-ids.json`: the integration of milestone 3 added it with
  English and German texts, `test/repo/l10nCodes.test.ts` compares it with that file, and a
  side-effect badge without a detail shows the rule's text. The host's table
  (`src/views/sideEffectRuleText.ts`) followed in the decisions step of milestone 4 with the same
  wording, which the same test compares; nothing on the host shows side effects before the
  sidebar (WP19).

**Refinements of the class anatomy view (WP21)**, confirmed by the owner on 2026-12-04:

- A row is as wide as what it shows. `webview/src/graph/cardContent.ts` holds the row contents (a
  method's signature, as P1-058 asks, or an attribute's annotation and default; the assignment
  places or the class an inherited member comes from; the badges) and the card geometry, and both
  the builder and `ClassCard` use it. The flat 72 px of room beside a row's text becomes 40 px
  (padding, change slot, icon) plus the measured note and badges; the header gets 40 px plus the
  context marker and the change notes. Rows longer than the 480 px maximum (`CARD_MAX_WIDTH`) end
  in an ellipsis and show their full text as a tooltip. `theme.test.ts` checks that the CSS sizes
  equal the constants. The maximum was 360 px; the owner raised it to 480 px on 2026-12-04, because
  360 px cut four rows of the RetryingClient fixture (480 px cuts two in Chromium). Flat boxes and
  control-flow boxes keep their 360 px.
- Cards have two handles of their own without an id, listed first: a source on the top border and a
  target on the bottom border, for edges that end at a card (inheritance, edges into a collapsed
  card). React Flow takes the first handle of the right type when an edge names none and reports
  error 008 without one. Plain and summary boxes have a target on the left and a source on the
  right.
- Frames are outlines drawn inwards, which take no room, so the 1 × 1 px row handles just outside
  the left border and on the right one sit exactly on ELK's ports.
- Ghosts are dashed with '−', as the plan asks, so the modified status moves from dashed to dotted;
  added stays solid. Cards and boxes show the status as a 2 px outline, rows as a stripe on the
  left, matrix cells and headers as an inner outline, each with the symbol and the status's name
  for screen readers. Change details show as a short note ("docstring only") beside the symbol.
- Assignment places show the editor's one-based lines (`__init__:11` for the contract's line 10),
  at most three, then a count.
- Every function row shows its complexity as a number with an icon, also at 1. Badges use neutral
  colors only, the same for complexity and side effects (P1-088); side effects show one badge per
  category, dashed when all of its effects are inferred.
- The class anatomy page (`ClassAnatomyView`) has a toggle per edge kind (the six of the class
  anatomy, then any other kind of the document), which changes `filters.hiddenEdgeKinds` and lays
  the graph out again through `GraphLayoutController.updateViewState`, and a details pane with
  the MRO and the state matrix of one class: the one the view was opened for, or the one picked in
  the pane or clicked on the canvas. The state matrix view is the same page with the matrix first.
  Below 600 px the pane moves under the canvas. WP23's toolbar may take the toggles over.
- `App.tsx` and `GraphCanvas.tsx` render the laid-out graph for the two class anatomy views; the
  other views keep the empty canvas until WP22. The canvas keeps the last layout on screen while
  the next one is computed, fits a new graph with room for the panels and zooms out to 0.1. First
  versions of `FunctionNode`, `SummaryNode` and `ElkEdge` draw the unresolved targets, collapsed
  groups and edges of the class anatomy; WP22 extends them. Expanding a collapsed card or box sets
  its collapse choice to false; so does the '+N' badge of a method row whose nested functions are
  collapsed, which is a button for that reason.
- The MRO marks the class itself, classes of other files, classes outside the workspace and
  unresolved bases, and explains `mroError` with the localized `mro-conflict` text. The plan's
  self-unused marker of the state matrix is the `self` badge in the method's row header.
- `test/integration/views.test.ts` shows the engine's snapshots through
  `hearback._test.showDocument`; Hearback: Show Class Anatomy comes with WP16.

**Refinements of the integration of milestone 3**, confirmed by the owner on 2026-12-04:

- WP20 changed the confirmed sentence of the size policy above: before, it said that the view
  builders keep laid-out chains below ELK's stack limit; WP20 said that a control flow and a flat
  call graph have few groups to collapse, so a chain beyond the limit still ends in the
  `tooLarge` state. Above a maxNodes of about 350 the engine's cap (10 × maxNodes) allowed chains
  longer than the roughly 3,550 nodes that overflow ELK in a Chromium worker. The owner decided on
  2026-12-04 to cap these two views in the engine at min(10 × maxNodes, 3,000) nodes, with
  `graph-truncated`, rather than to cap maxNodes for them or to keep the state and only document
  it; the size policy above now states the resulting limits.
- The class anatomy draws one placeholder per member and expression (`self.tk` is never assigned,
  once for each of 177 methods of tkinter), without a parent, so the size policy could not hide
  them: tkinter kept 353 to 380 boxes beside 42 collapsed cards, far above maxNodes, and took 3.4
  to 5.1 s to lay out. In the two views with class cards, a parentless placeholder that only the
  members of one card reach now belongs to that card for the size policy (`derive.ts`,
  `collapse.ts`): it counts like a child of the card, and collapsing the card hides it and adds it
  to the card's hidden count. While the card is open it stays a box of its own. tkinter now shows
  at most maxNodes nodes and lays out in about 0.3 s.
- Control flow (`buildControlFlow.ts`): WP08 draws an implicit exception edge from every node that
  may raise to every handler and finally block that may catch it. Those long edges across many
  layers made ELK take 1.5 s for a retry loop with ten branches, gave up after 30 s for 25 in the
  real webview, and a nest of 98 statements ran for minutes. The builder gives ELK one edge per
  try node and handler or finally block instead; the edge model keeps every document edge it
  stands for, so the label and the details still show them, and a raise statement keeps its own
  edge. The try node is the handler's or finally block's id without `/handler<k>` or `/finalbody`
  (the path grammar of ADR 013). The retry loop with 25 branches now takes about 0.1 s and 98
  nested statements about 0.6 s.
- Control flow: the rule "one terminal per exit" extends from returns and raises to every edge
  into an exit: an exit that several edges reach (the `finallyThen` edges of many finally blocks
  into the exceptional exit, the ends of many branches into the plain exit) gets a copy of itself,
  a box with an id of its own (`<exit id>#2`, …), for each further edge. One shared exceptional
  exit made a chain of 150 try statements take 110 s; it now takes about 0.35 s.
- `python/classAnatomy` always answers with `view` `classAnatomy`; the state matrix has no
  analysis of its own. For the panel view `stateMatrix` the host passes the class anatomy document
  with `view` set to `stateMatrix` (`ViewKind`: which visualization the document feeds), and the
  page, which decides everything from `GraphDocument.view`, shows the matrix first. This is the
  host's only change to the engine's output. The panel controller (WP16) does it; until then only
  `test/integration/views.test.ts` does.
- A function nested in a property's accessor follows the property's row, indented, as one nested
  in a method follows the method's; before, it was a box outside the card, with a call edge from
  the property's row to it.
- The MRO panel cannot tell a workspace class that the engine's cut left out from a class outside
  the workspace: neither has a node. In a cut document (`meta.truncated`), such an entry other than
  a builtin says "outside the workspace, or left out of the cut-off graph"; the engine keeps the
  classes of the focused class's MRO, so its own list is exact.
- The engine also cuts every document at 4 × its node cap in edges, keeping the edges at the focus
  first, and lists at most 100 classes in `ClassProps.mro`
  ([ADR 012](012-contract-v2-and-analysis-requests.md), "The edge budget"): documents below the node
  cap held up to 59,200 edges and 55 MiB, which made messages of many MiB, main-thread stalls in the
  page and layouts that ran into the timeout.
- Bidirectional control characters (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069)
  in a string literal or a comment reordered how a label reads (Trojan Source, CVE-2021-42574): a
  condition could look like a comparison followed by a comment. `DocumentIndex` hands every text
  on with each of them as a visible escape (`⟨U+202E⟩`), as VS Code's editor highlights them: node
  labels, reasons and the texts in props and edge props, but not ids, which the page sends back to
  the host; diagnostic texts and names taken from ids get the same escape (`escapeBidi()` in
  `text.ts`). Labels also isolate their direction (`unicode-bidi: isolate`), so a right-to-left
  identifier does not reorder the text around it. Measuring and drawing use the escaped text.
- Search: a label that already starts with its container's qualified name (the call graph labels
  functions with theirs, `Service.nested.inner`) replaces it in the qualified name instead of
  repeating it, so the exact dotted name ranks as exact.
- The layout gate (`npm run test:perf`) also lays out two documents in the shape of WP08's output
  through the real builder, a retry loop with 25 branches and a chain of 60 try statements, since
  a pinned ELK graph cannot show what the builder makes of the engine's edges.

**Refinements of the owner's decisions of 2026-12-04** (the decisions step of milestone 4),
confirmed by the owner on 2026-12-06:

- `graph.node_cap(max_nodes, view)` takes the view. `graph.MAX_CHAIN_VIEW_NODES` (3,000) and
  `graph.CHAIN_VIEWS` (`callGraph`, `controlFlow`) hold the decision; the class anatomy and the
  module graph keep 10 × maxNodes, at most 10,000, because their groups collapse. The edge budget
  stays 4 × the node cap, so 12,000 edges for these two views.
- The descriptions of `hearback.graph.maxNodes`, `AnalysisOptions.maxNodes`, `Meta.truncated` and
  `GraphTruncatedArgs.limit` name the 3,000-node cap; the schemas change in their text only
  ([ADR 012](012-contract-v2-and-analysis-requests.md)).
- The cap does not keep every control flow within ELK's stack in a Chromium worker. Measured with
  Chromium 153 (Playwright) on the engine's output, laid out through the real builder and the
  shipped worker after its warm-up: a function of `if` statements in a row laid out at up to 2,853
  boxes in 3 of 3 runs, but overflowed at 2,903 boxes in 3 of 3 runs, at 2,953 in 2 of 3, and cut
  at 3,000 nodes in every run. The overflow is in ELK's network simplex layering, a recursive walk
  along its spanning tree, and how deep it gets varies with how far the worker's code is
  optimized. A chain of 700 try statements cut at 3,000 nodes (3,498 boxes with the exit copies)
  laid out in 1.5 s. Such functions are rare, the page shows the "too large to lay out" state for
  them, and a cap of about 2,500 nodes would keep them within the limit. Decided by the owner on
  2026-12-06: the cap stays at 3,000 nodes, and such functions show the `tooLarge` state with the
  `hearback.graph.maxNodes` remedy, a known limit that the README documents (WP28).

**Refinements of the call graph and control flow views (WP22, first half)**, confirmed by the owner
on 2026-12-06:

- `App.tsx` shows the call graph (`CallGraphView`) and the control flow (`ControlFlowView`) on pages
  of their own, beside the class anatomy; the module graph follows with the second half of WP22,
  the SQL views with Phase 2, and keep the empty canvas until then. The pages share
  `views/graphView.ts`: the props, the last layout that stays on screen while the next one is
  computed, and the expand action of summary boxes. The plan's file list of WP22 leaves out
  `App.tsx`, `theme.css`, `graph/aria.ts`, `graph/toReactFlow.ts`, the two builders, the icons and
  the l10n bundles, which change as well; `graph/edgeLabels.ts` and `views/graphView.ts` are new.
- ElkEdge keeps ELK's own end points. The plan has them "snapped to the handles", but the boxes sit
  exactly where ELK placed them, so its start and end points already lie on their borders, spread
  along a side where several edges meet it, while snapping them to a box's one handle (at the
  middle of a side) would bend the route; only the rows of class cards have a handle per port, and
  there the two coincide by construction.
- The change status of an edge keeps its color and wider stroke and gains a line style: a band of
  6 px beside the line, in the change color at 35 % opacity (60 % in high contrast), solid for
  added, dotted for modified and dashed for deleted, the line styles of the box frames. The line
  itself keeps the dash pattern of its confidence, so neither hides the other. Each change status
  has an arrowhead marker of its own in its color; the markers do not use `context-stroke`, which
  the webview's oldest Chromium (138, VS Code 1.105) was not checked for.
- Exception edges of the control flow (`elk-edge--exceptional`) are dashed in the pattern of
  inferred edges; the engine marks every one of them inferred anyway.
- Branch labels: `toReactFlow()` places every label of a layout (`placeLabels()` in
  `graph/edgeLabels.ts`) on its route, 20 px after the start (halfway along a shorter route), and
  moves a label in steps of 8 px along its route while it would overlap one placed before it, as
  long as it stays clear of the arrowhead; where no place is clear it keeps the first one (three
  parallel edges of 48 px, the layer spacing, can still overlap). The labels placed so far are
  indexed in a uniform grid of 160 x 16 px cells (the widest label by its height), so a step tests
  only the labels in the cells it touches, with the same placements (since the integration of
  milestone 4: before, every step tested every label placed before it, and the 1,401 labels of a
  match of 1,400 cases took about 7 s on the main thread; `labelIndex.test.ts` compares the
  placements with that algorithm, and `npm run test:perf` gates 1,401 labels fanning out from one
  point at 100 ms and 1,401 labels down one trunk at 500 ms). Labels that leave one box down a
  shared trunk still step past those placed before them, so their steps grow with the square of
  their number (about 150 ms in Node for 1,401). Widths are estimated from the UI font, which errs
  on the wide side. The labels are HTML in React Flow's `EdgeLabelRenderer`, positioned through
  the CSSOM (no change to the Content Security Policy), at most 160 px wide with an ellipsis and
  the full text as their tooltip, and hidden from screen readers, since the edge's aria label
  already names the branch.
- Plain, summary and control-flow boxes get their two handles as `node.handles` (`boxHandles()`),
  like the cards: React Flow draws an edge only between handles it knows, which otherwise come from
  measuring the DOM after the first render. Plain and summary boxes take edges on the left and give
  them on the right, control-flow boxes take them at the top and give them at the bottom.
- Control-flow shapes (`FlowNode`): a decision (condition, match, case) is a hexagon with pointed
  ends of half its height, drawn in SVG behind its text; a loop a box with rounded corners and a
  loop icon; entry, exits, returns, raises, breaks and continues are terminals with round ends;
  handlers and finally blocks boxes with a shield icon; everything else, `with` included (owner
  decision of 2026-12-04), a plain box. The room the builder gives each shape beside its text
  (`FLOW_SHAPE_SIZES`) is the padding and icon of `theme.css`, which `theme.test.ts` checks.
- The exits show their localized name ("Exit", "Exceptional exit") in the UI font instead of the
  engine's English label, in the box and as its whole aria label; the builder measures that text.
- A compared control flow: the box of a changed node grows by the change symbol's slot, a
  decision shows its status on the hexagon (2 px, dotted for modified, dashed for deleted), and
  `FlowNodeProps.removedLines` shows as a note ("2 lines removed") in the box and its aria label.
  An unreachable node is drawn in the muted text color.
- Call graph: an unresolved target shows its localized reason below its label (P1-073), wrapped at
  spaces by the builder into at most three 18 px lines of the UI font (`callGraphBox()`), the last
  one ending in an ellipsis; its box grows by those lines and stays at most 360 px wide. The plan
  asks this of the call graph, so the class anatomy's unresolved placeholders keep their reason in
  the tooltip and the aria label. External packages get a package icon and list the names behind
  them in their tooltip; exception classes outside the workspace get the class icon. Expanding
  external packages stays with the module graph (second half of WP22).
- The hop control ("Call levels", 1 to 10) is one control for the view's k: the user's choice is
  `ViewState.hops`, which is also the k of the focus mode and of the changed-nodes filter, and the
  page asks the host for the call graph of the panel target (else of `GraphDocument.focus`) with
  that k (`requestView{view: 'callGraph', nodeId, hops}`). `Meta` carries no hops, so the control
  shows `hopsOf(state, settings)`, which `DerivedGraph.hops` now carries; the panel controller
  (WP16) has to request the call graph with the same rule. Until then the host logs `requestView`
  and does not act on it.
- "Compare with language server" is a button that sends `compareWithLanguageServer`; the host
  answers it with WP24.

**Refinements of the module graph view (WP22, second half)**, confirmed by the owner on 2026-12-06:

- `App.tsx` shows the module graph on a page of its own (`ModuleGraphView`); only the SQL views
  keep the empty canvas until Phase 2. Its boxes are `ModuleNode`: a module shows a page icon, the
  `__init__.py` of a package a folder, a namespace package a dashed folder, an external package an
  archive box. Their aria labels add "the package's `__init__.py`", "namespace package" and an
  external package's group ("standard library", "third party"), which its tooltip shows too.
  Unresolved imports (`module-not-found`, `computed-import`) are plain boxes that show their
  localized reason below the label, wrapped like the call graph's (`callGraphBox()`): the plan
  asks this of the call graph, but a placeholder such as `importlib.import_module(f"...")` says
  nothing without it, and the module graph has few of them.
- External packages are collapsed, one box each (P1-083). A disclosure button after the label
  (a chevron with `aria-expanded`) lists the names behind the package's edges, at most 20 and then
  a localized "N more", and hides them again: expanding sets the package's collapse choice to
  false, hiding it to true (the new `collapse` of the graph actions, beside `expand`). The plan
  names expanding only. The builder leaves 20 px for the button in the title line
  (`TOGGLE_WIDTH`) and measures the "N more" note; a package without names has no button. The call
  graph's external packages keep their names in the tooltip, since the plan asks for expanding in
  the module graph only.
- The cycle marker (P1-082) is a symbol and a line style. The line style is a double line: the
  edge runs between two rails, a stroke of 7 px (10 px in high contrast) whose middle 4 px (5 px)
  the canvas color covers, in the color of the cycle's diagnostic, the warning color for a hard
  cycle and the information color for a soft one, solid for a hard cycle and dashed for a soft
  one. The line between the rails keeps the dash pattern of its confidence, and the change band
  lies over the rails, so neither hides the other; the rails stop where the arrowhead begins. The
  symbol is a mark near the middle of the route: a cycle icon and the cycle's number
  (`ImportCycle.index` + 1), with the tooltip "Import cycle N" and hidden from screen readers, since
  the edge's aria label ends in "part of import cycle N" (or "... through deferred or type-only
  imports"). The marks are placed together with the branch labels (`placeLabelsInOrder()`, which
  starts a mark at the middle of its route and moves it back and forth); where the only places
  would cover marks with the same number, as for the two edges of a two-module cycle between
  adjacent boxes, one mark stands for both. An edge that stands for several imports (into a
  collapsed package) shows a hard cycle before a soft one, else the first.
- The legend of the marker was a list in the top-left corner until WP23, whose legend took the
  entries over (`CycleLegendEntry` in `Legend.tsx`; the corner list is gone), for the kinds of cycle
  among the drawn edges, hard before soft ("Import cycle", "Import cycle through deferred or
  type-only imports"), each with a sample drawn with the edges' own classes. The corner list's
  entries sat in one line where they fit, inside the room the fitted view left above the graph.
- The flags of an import (`ImportEdgeProps.flags`) join the edge's aria label ("only for type
  checking", "inside a function", "conditional", "lazy", "star import", "dynamic"); an edge that
  stands for several imports names the flags they all share. They are not drawn: the details pane
  (WP23) can show them.
- A summary box says what expanding shows: the modules of a package, the statements of a block of
  the control flow, the members of anything else ("Show the members of with lock" became "Show the
  statements of with lock").
- Nested package boxes were a builder option without a control (`LayoutInputOptions.nested`, up to
  100 boxes) until WP23 added the toolbar's "Package boxes" control. A package that contains boxes
  is a frame with its name in the room `PACKAGE_PADDING` leaves on top, without fill. React Flow
  raises the edges of boxes inside a frame above the edge labels (`zIndexMode` basic), so where
  frames exist the labels go up to the same level (`.react-flow:has(.module-box--container)`); a
  flat graph keeps React Flow's order.
- `toReactFlow()` gives every node its laid-out size as `measured` too. React Flow takes a
  controlled node's size from `measured` only, and its ResizeObserver reports only boxes whose size
  changed, so after a new layout (expanding a package, a class card, another k) the view was fitted
  to the boxes that changed size and zoomed in on them. This applies to every view.
- `test/integration/views.test.ts` lays out the module graph snapshots, a compared copy, and every
  panel view on the fixture `retrying_client.py` (since the merge with WP11 the control flow too,
  from the fixture's own snapshot of `RetryingClient._request_with_retry`; before, it took
  `Gateway._request_with_retry` of `cfg_cases.py`), in the real webview with zero CSP violations.
  The documents are the engine's snapshots shown through `hearback._test.showDocument`; showing the
  views through the engine follows with WP16's commands.

**Refinements of the interaction layer (WP23)**, confirmed by the owner on 2026-12-06:

- Files beyond the plan's list for WP23: the hidden `hearback.focusGraphSearch` command and the
  test hook in `src/views/graphPanel.ts` and `graphPanelState.ts`; the test-only messages in
  `src/shared/webviewProtocol.ts`; and in the webview `state/viewState.ts`,
  `layout/graphLayoutController.ts`, `testHooks.ts`, `theme.css`, the views, `graph/derive.ts`,
  `graph/inherited.ts`, `graph/aria.ts`, `graph/toReactFlow.ts`, `ClassCard.tsx`,
  `CycleLegend.tsx` and the l10n bundles.
- Selection: the plan names `useNodesState`, which seeds its state once and would need every new
  layout passed through `setNodes` during render. The canvas keeps its nodes controlled by props
  instead: the page holds the selection (a node id, also of a card's row), and the canvas gives
  each laid-out node `selected`, its `tabIndex` and a localized `aria-roledescription` (React
  Flow's "node" and "edge" are English, P1-116) through `domAttributes`, copying only the nodes
  whose decoration changed. React Flow never changes the selection by itself either way.
  `nodesFocusable` is on and `edgesFocusable` off, as planned.
- Keyboard (P1-115): React Flow's own keyboard handling is off (`disableKeyboardA11y`: it selects on
  Enter, and unselects and blurs on Escape), and so are its selection, pan and delete keys and its
  focus autopan. One box is in the tab order: the selected one, else the one the view was opened
  for, else the first. The plan's "arrow keys to neighbors" move to the nearest box in the key's
  direction (beyond the focused box's edge, and into and out of package boxes, since the fix rounds,
  below), with the distance across the direction counted twice, rather than to graph neighbors, so
  they work the same in every view and over collapsed groups; Home and End go to the first and the
  last box. Enter opens the node in the editor and leaves the focus in the graph, Shift+Enter moves
  the focus to the editor, Space selects, Escape leaves the focus mode. A click selects and opens
  without moving the focus, a double-click opens and moves it (zooming on double-click is off). A
  box that is not entirely in view is centered first, without animation under reduced motion
  (`vscode-reduce-motion` or the media query). Above 300 boxes (`onlyRenderVisibleElements`) the
  focus waits up to 30 frames for the box to be rendered; the fix rounds (below) keep such a graph
  in the tab order. In the repository, P1-115's "Tab reaches a node" is proven by the roving tab
  index in jsdom (`webview/test/Keyboard.test.tsx`: exactly one box has `tabIndex` 0, and the keys
  move it); jsdom does not move the focus on Tab, so real Tab presses are checked only outside the
  repository (the Chromium check of the High Contrast bullet below). WP26 covers it end to end.
- Search (P1-104): the APG combobox with `aria-activedescendant` and a list of at most 20 matches;
  the canvas highlights all of them, and the list marks the matched part, as text. Enter moves to
  the active match, or the first: the groups that hide it expand, the view centers it and the
  keyboard focus moves to its box. A match hidden by a filter or the focus mode is announced
  instead. Escape closes the list; a second one clears the search and returns the focus to the
  canvas. '/' outside fields and Ctrl+F (Cmd+F) inside the page focus the field as well. VS Code
  forwards every key of the page to the workbench, so Ctrl+F inside the page also runs
  `hearback.focusGraphSearch`; focusing is idempotent.
- Keybinding (D14): the when clause is the plan's, with another reason. VS Code's webview Find
  binding (`contrib/webviewPanel/browser/webviewCommands.ts`, release/1.105) excludes only
  `editorFocus` and needs `webviewFindWidgetEnabled`, which this panel never sets. The guards are
  needed because `activeWebviewPanelId` stays set while the focus is in the sidebar, the panel, the
  auxiliary bar or a terminal, and extension keybindings outrank the built-in ones. The command
  reveals the panel with the focus (`reveal(undefined, false)`) and posts `focusSearch`, at once or
  once a hidden panel's new page is ready.
- Toolbar (D14): back and forward (`navigate`); the view switcher (`requestView` for the node the
  view was opened for, with the shown k for the call graph); the search; the filter menu; the focus
  mode, which starts from the selected node, with a hop control shown while the focus mode or the
  changes filter applies (the call graph keeps the k control of WP22); "Package boxes" in the module
  graph (the nested builder option, up to 100 boxes); and a toggle of the details pane. The class
  anatomy keeps its edge-kind toggles beside the filter menu's.
- Filters (P1-105, P1-106, P1-109): one menu with private and dunder members, the document's edge
  kinds, the lowest confidence ("All edges", "Certain and inferred edges", "Certain edges only")
  and the changes with their neighbors within k hops, which only a compared document offers. The
  button shows how many filters differ from the defaults.
- Details pane, beside the canvas (under it below 600 px): the selected node, else the one the view
  was opened for, with its kind, change, signature, a "Show in editor" button, its side effects in
  their rules' localized texts with the engine's detail, the exceptions it raises and catches, "May
  raise more" when `sideEffectsComplete` is false, its diagnostics, its drawn members (a collapsed
  one expands from there) and its edges as buttons that move to the other end, with the import
  flags of the module graph. The class views add the MRO and the state matrix, which move here
  from WP21's pane. The legend (P1-108) closes the pane: the kinds of the drawn nodes and edges, the
  confidences and the exception edges, the change statuses and the kinds of import cycle, each only
  when the graph shows it, with samples in the graph's own classes (the kinds of edges without one
  since the fix round, below). It replaces WP22's cycle legend in the module graph's corner.
- Banners (spec 5.5): the host's failure banner (`setBanner`, announced as an alert unless the
  analysis was cancelled) with Retry or Restart Engine and Select Interpreter…; the indexing
  progress (`setBusy.progress`); the size warning, which counts members in the card views; and the
  document's diagnostics that concern the whole view, at most three and then "Show N more messages"
  (the D-M5-1 notice `symbol-replaced` is not counted and always shows, since the integration
  review of milestone 6, [ADR 017](017-host-integration.md)):
  a syntax error with "Go to the Error" (`openDiagnostic`), newer syntax with Select Interpreter…,
  a syntax error in the base, Git or the base unavailable, partial changes, a cut graph (with the
  edge budget), capped, too large or unreadable files, a missing symbol, Jedi unavailable or over
  its budget and an invalid rules file. The diagnostics of single nodes show in the details pane
  (as banners when the document lacks the node, since the fix round, below).
- P1-025 on the page's side: the engine answers a file it cannot parse with a document without
  nodes that carries the syntax error. When such a document (no nodes, `syntax-error` or
  `newer-syntax`) arrives for the view and target the page shows, the page keeps the last graph and
  shows the banner over it; the first document of a target shows it over the empty canvas.
- Viewport (P1-117): saved with the view state when a move ends, and restored by a new page for
  its first graph. A new layout is fitted into the view only when what it was laid out for changes
  (`fitKey`: target, view, anchor, filters, hops, focus, collapse choices, package boxes, maxNodes),
  so a new analysis of the same target keeps the viewport. The view state gains `nested` (package
  boxes) and `showDetails`; changing the viewport or the details pane lays nothing out again.
- The `setState` cost in VS Code, which this record left to WP23: with a temporary timer around
  `setState` in the page, in VS Code 1.149 (stable) under xvfb, saves of 173,000 to 520,000
  characters (one to three cached layouts) took 1.1 to 3.2 ms, at most every 500 ms. The layout
  cache stays in `setState`.
- The save at hiding does not reach VS Code: hidden behind an editor right after a change, the new
  page (VS Code 1.149) had neither the filters nor the viewport of that change. A change made
  within 1.5 s before the panel is hidden (the 500 ms interval and the 1 s idle timeout) is
  therefore lost; `viewState.test.ts` waits 3 s before hiding. Saving changes of the view state
  sooner than the layout cache would narrow that window; the fix round (below) does so.
- Live regions: one polite status for the layout ("N nodes and M edges shown") and one for
  announcements (the number of matches, the focus mode turned on or off, a hidden match).
- A layout that reaches the 10 s timeout gives the `tooLarge` state, which suggests a lower
  `hearback.graph.maxNodes` (since the second fix round only where that makes the graph smaller,
  below), when its graph is above the fast variant's limits or the engine cut the
  document (`meta.truncated`); other timeouts stay generic failures.
- Inherited rows are listed only for the open cards that are drawn; the size policy counts the
  others without making row objects.
- Test hooks (D19): in test mode only, the page reports its filters and viewport (the viewport its
  canvas shows, since the fix round, below) after it loaded and after every change (`viewState`,
  page to host), the panel keeps them in `GraphPanelState.viewState`, and
  `hearback._test.webviewAction` (registered only in ExtensionMode.Test) takes `setFilters` and
  `setViewport` besides `clickNode`. `test/integration/viewState.test.ts` sets both, hides the panel
  behind an editor and finds both again in the new page.
- High contrast and forced colors (P1-044, P1-098): forced colors (Windows High Contrast) force the
  colors of HTML but not the strokes and fills of SVG, so edges, arrowheads, rails, flow shapes and
  legend samples take `CanvasText` and `Canvas`, changed edges included. Forced colors also drop
  every `box-shadow`, so the selected box gets a 2 px `Highlight` outline and the focused one a
  2 px ring outside it; pressed toolbar buttons and the active search option keep `Highlight`. In
  VS Code's High Contrast themes a node's focus ring is 2 px, and a deleted edge keeps full
  opacity. An automated check in Chromium 158 (Playwright, enforced CSP, stub host) lays out the
  four views in Dark and Light High Contrast (the body classes with the themes' colors) and under
  forced colors over both and over a dark theme. It asserts at least 3:1 for frames, edges,
  arrowheads, rails, legend samples, focus rings and selection outlines, and 4.5:1 for text (3:1
  for the change symbols; disabled buttons are exempt), distinct dash patterns, a cue besides
  color for every change, and a 2 px focus ring that real Tab presses reach. It found the gaps
  above. Decided by the owner on 2026-12-06 (D-M4-9): the check is part of the repository as
  `scripts/a11y-check.mjs` (`npm run check:a11y` after `npm run build`; `HEARBACK_CHROMIUM` names
  the browser, screenshots go to `--shots <dir>` or a new temporary folder, exit code 1 on a
  failed check), the owner extended the approved use of the dev dependency playwright-core 1.64.1
  from README screenshots to it, and WP27 runs it in a Linux CI job. It replicates the webview's
  Content Security Policy rather than changing it. The manual check in VS Code's two High Contrast
  themes stays with the owner.

**Refinements of the webview fix rounds of milestone 4**, confirmed by the owner on 2026-12-06 (the
second round corrected the first bullet and added to the tab order and the arrow keys):

- ELK's model order (`NODES_AND_EDGES`) applies in the default variant only (at most 100 boxes,
  150 ports and 300 edges, where a layer has at most 100 boxes), in every view that sets it: the
  call graph since the first round, the class anatomy, the state matrix and the control flow since
  the second. In the fast variant it made a wide layer, or edges that span many layers, take
  seconds. In Node, through the real builders, with the model order against without it:
  - 150, 300 and 600 callers of one function: 0.9 s, 4.1 s and 31 s, against 0.1 to 0.3 s;
  - an if/elif chain of 100, 150 and 300 branches (203, 303 and 603 boxes): 3.8 s, 16.6 s and
    about 250 s, against 0.5 s, 1.0 s and 4.3 to 5.3 s;
  - a match statement of 300, 600 and 1,400 cases (605, 1,205 and 2,805 boxes): 1.7 to 2.0 s, 9 to
    10 s and 144 s, against 0.25 s, 0.7 s and 2.4 s;
  - 150 and 300 subclasses of one class: 1.1 to 1.5 s and 7.2 s, against 0.1 and 0.2 s.

  ELK's other model-order settings were as slow (`PREFER_NODES`, `PREFER_EDGES` and
  `forceNodeModelOrder`: 16.7 to 18.1 s for the chain of 150 branches, 8.9 to 9.5 s for 600
  cases). In Chromium, on the real page, every star of more than about 450 callers and the chain
  of 150 branches ended in the `tooLarge` state, and 600 cases took 7.4 s. Without the model order
  in the fast variant, Chromium lays out the chains of 100, 150 and 300 branches in 0.8 s, 1.25 s
  and 3.9 s, 300, 600 and 1,400 cases in 0.55 s, 0.9 s and 2.8 s, 150 and 300 subclasses in
  0.4 s, and 2,999 callers (the engine's cap) in 2.8 s. In the default variant the model order
  stays cheap: a chain of 48 branches (99 boxes), the longest there, takes about 0.4 s. The perf
  gate (P1-131) gains `callerStar600`, `elifChain150`, `match300`, `subclasses150` and
  `subclasses300`, built through the real builders from documents in the engine's shape (the
  chain, the cases and the classes compared with the engine's own output); their medians are
  about 0.2 s, 1.0 to 1.1 s, 0.2 s, 0.1 s and 0.2 s. `subclasses300` guards the class anatomy,
  since 150 subclasses took only 1.0 to 1.5 s with the model order. In the fast variant the order
  of the boxes within a layer follows ELK's crossing minimization instead of the source order, so
  in a large class anatomy or control flow the subclasses, the cases or the branches need not
  stand in the order of the code (the branch labels still name them). Decided by the owner on
  2026-12-06: ELK keeps the code order only in the default variant, up to 100 boxes, in every
  view, and larger graphs use crossing minimization; this refines D12, which the plan amends.

- The fast variant does not make every engine result one that ELK can lay out, the premise of
  D-M3-1. An if/elif chain costs time that grows with the square of its length, because the edges
  from its blocks to the statement after it span the chain's layers: 600 branches (1,203 boxes, far
  below the control flow's cap of 3,000 nodes) took 17 to 18.5 s in Node and reached the 10 s
  timeout in Chromium. The `tooLarge` state therefore suggests a lower `hearback.graph.maxNodes`
  only where that makes the graph smaller: when the document has more nodes or edges than the engine
  keeps at the lowest setting (500 nodes and 2,000 edges at maxNodes 50; the engine's caps as
  `webview/src/layout/engineCaps.ts` states them, which `test/repo/limits.test.ts` compares with
  `_CAP_FACTOR`, `EDGE_FACTOR`, `MAX_RESULT_NODES`, `MAX_CHAIN_VIEW_NODES` and `CHAIN_VIEWS` in the
  engine's `graph.py` since the integration of milestone 4), or when the size policy closes more
  groups at that setting (the page derives and builds the graph again with maxNodes 50 and compares
  the boxes, ports and edges). Otherwise it says only that the graph is too large. The chain of 600
  branches gets the suggestion: at maxNodes 50 the engine keeps 500 nodes, which lay out in about
  3 s. Decided by the owner on 2026-12-06: the control flow's cap stays at 3,000 nodes, and extreme
  functions (long `if`/`elif` chains, very long sequences of plain `if` statements) show the
  `tooLarge` state with the `hearback.graph.maxNodes` remedy, a known limit that the README
  documents (WP28); a lower cap would also have cut large control flows that lay out well (1,400
  cases in 2.8 s). The layout is not all the page waits for: the time to the first view of a match
  of 1,400 cases was 9.4 to 10.7 s in Chromium (development build), most of it one task of 6.8 to
  7.6 s on the main thread that placed the branch labels, each of which tested every label placed
  before it at every step. Since the integration of milestone 4 the placed labels are indexed in a
  grid ("Branch labels" above), and the first view takes 3.1 to 3.5 s (layout 2.0 to 2.3 s), with
  the longest task on the main thread at about 0.6 s, mostly React rendering the 2,805 boxes
  (placing the labels takes about 0.14 s of it); 600 cases take 1.3 to 1.7 s to the first view, with
  tasks of at most 0.35 s (before: 2.2 to 2.3 s and 0.8 to 1.0 s). A short freeze of about 0.6 s
  remains at 1,400 cases.
- The control flow's merged edge for the implicit exceptions of a try body takes the merged change
  status of the edges it stands for, by the generic merge's rule (P1-046): an added `except` clause
  has an added edge into it.
- Diagnostics: one of a node-level code (`self-unused`, `attribute-outside-init`, `mro-conflict`,
  `duplicate-definition`, `import-cycle`) shows as a banner when it names no node of the shown
  document, such as the module graph's import cycles (with their module walk) or a duplicate
  definition whose node a result left out; a broken document's diagnostics are all banners. A
  banner about a file (`Diagnostic.file`, else `range.file`) other than the file of the node the
  view was opened for starts with that file's path relative to the workspace folder
  (`ViewTarget.root`; Windows paths compare without case), bidi controls escaped ("pkg/a.py: …").
  `file-too-large` groups its byte counts in the page's language (`<html lang>`, VS Code's display
  language). "Show N more messages" applies to the document it was chosen for. Since the
  integration of milestone 4 the host's `diagnosticMessage()` (`src/views/diagnosticText.ts`,
  `vscode.env.language`) formats them the same way, through the helpers both share in
  `src/shared/text.ts`, for the tree messages and notifications that WP16 and WP19 add.
- Tab order (P1-115): the buttons inside boxes (an external package's names, a summary's count, a
  collapsed card's members, the +N badges) leave the tab order (`tabindex="-1"`) and stay
  clickable; the details pane lists the names and offers the same expand button. Above 300 boxes,
  while the box in the tab order lies outside the view and React Flow does not render it, a
  stand-in ("Graph canvas") takes its place in the tab order and, when focused, moves to that box,
  centering it, and hands the focus on to it; without it Tab skipped the graph. Since the second
  round the stand-in asks for the focus only (`focusBox`), as Tab onto a rendered box does, and
  selects nothing; and the canvas hands the focus on only while it is still where the request came
  from (`FocusRequest.from`) or nowhere (the stand-in leaves the page once its box is rendered).
  With motion the centering takes 200 ms, and a user who pressed Tab again in that time landed on
  "Zoom in" and was then pulled back onto the graph, which also changed the selection and the
  details pane. The check applies to every focus request (arrow keys, search, details pane).
- Arrow keys: a box counts in the key's direction only when it lies wholly beyond the focused box's
  edge (1 px of tolerance), measured edge to edge; without one the focus stays. Measured between
  centers, Left and Right moved within a column of boxes of different widths, and Left from the
  last column of a call graph never reached the caller. Since the second round two exceptions
  apply to package boxes, which enclose their modules, so that with the edge rule alone no key
  entered a package box or left a module for it: a box that the focused box encloses counts when
  its center lies ahead of the focused box's center, measured between the centers; and where no
  box lies ahead, the key moves to the box around the focused one. A box that encloses the focused
  box counts in every direction, measured from the focused box's edge to its own edge in the key's
  direction, since the integration of milestone 4: measured between the centers as well, it beat
  the sibling straight ahead inside the package (12.5 px against 42 px), and in the nested module
  graph of `ws_modgraph` no module of `shop` reached `shop.orders`. Now a sibling ahead wins and a
  module at the package box's edge moves out to the box, also where a box beyond the edge lies
  straight ahead; the package box's own keys enter its modules where a module's center lies ahead
  and leave it otherwise. Checked in Chromium on `ws_modgraph`: every box stays reachable (21 of
  21), and every box of each package reaches every other one without leaving the package (the
  page test in `Keyboard.test.tsx` checks the same in jsdom); the price is fewer ways out of a
  package (`shop` is left from `py:shop` and `shop.orders` only).
- The viewport keeper waits for React Flow's pan and zoom instance and repeats its step (the saved
  viewport or the fit) for a new instance: in React's StrictMode, which the development bundle
  uses (F5, the integration tests), the instance was replaced and a cached layout on a new canvas
  sat at the origin at zoom 1 while the page reported the saved viewport. The test-mode
  `viewState` report names the viewport the canvas shows instead of the saved copy, so
  `viewState.test.ts` fails when the canvas does not restore it (checked with the old keeper).
- The view's builder names the nodes it leaves out (`LayoutInput.omitted`: the control flow's
  exits that only returns and raises reach). The live region's count, the legend and the search
  skip them, and a move to one is announced ("Exit is not drawn in this view."). A drawn exit is
  listed in the search under its localized name.
- The legend lists the kinds of edges without a sample line, with the note that edges of every
  kind are drawn alike and the details pane names the kind of each edge: the canvas styles edges
  by confidence and change only, as the plan says, and the identical samples suggested more.
- Text contrast in the default themes (measured in Chromium with Light Modern and Dark Modern
  colors): the muted details of a search-matched card row, the kind of the active search option,
  the numbers of the cycle marks (in the warning and information colors) and the card badges fell
  below 4.5:1 (3.1:1 to 4.4:1). They take the text colors (`--vscode-editor-foreground`,
  `--vscode-foreground`); the cycle mark keeps its color in the outline and the icon. The change
  symbols stay at 3:1 or more, as graphical symbols.
- View state (P1-117): a change of the view state (filters, hops, focus, collapse choices, viewport,
  package boxes, details pane) is saved as soon as the 500 ms interval allows, without waiting for
  idle time; only a new layout waits for idle time as well. This changes the accepted save rule of
  this record ("at most every 500 ms and when idle; a page that is hidden saves at once"), whose
  save at hiding does not reach VS Code 1.149, so a change made within about 1.5 s before hiding was
  lost. Every save stringifies the cache string as well, 1.1 to 3.2 ms in VS Code 1.149 for the
  largest caches, at most every 500 ms while the user changes the view. Decided by the owner on
  2026-12-06: the page keeps saving changes of the view state as soon as the 500 ms interval allows.
  `viewState.test.ts` waits 1 s before hiding instead of 3 s; in this environment the webview's idle
  callbacks run promptly, so the unit tests of the store guard the rule.
- "Package boxes" is disabled and not pressed above 100 boxes, where the builder keeps the module
  graph flat, and its tooltip says so.
- The integration tests of compared documents are named for what they check (they lay out without
  errors); the change markers are checked by the unit tests. P1-025's integration part ("types an
  error and sees the banner") needs the commands that drive the engine into the panel and follows
  with WP16; the page's side is covered by `Banner.test.tsx`.

**Refinements of the integration of milestone 4**, confirmed by the owner on 2026-12-06:

- **Changes inside a collapsed group (P1-046).** A group's own status counts only its own
  statements (D06), so a class whose method changed is unchanged, and once the size policy or the
  user collapsed its card the view drew no change mark and the aria label said only "Class Point,
  1 hidden node". `deriveGraph()` now counts, for every drawn collapsed group, the added, modified
  and deleted nodes it hides (`DerivedGraph.changedInside`). A collapsed class card, a collapsed
  method row and a summary box (a package, a class or function of the call graph, a block of the
  control flow) whose own status shows no symbol put a dot `•` in the color of a modification in
  the change symbol's slot (a collapsed card in its summary row), with "N hidden changes" as its
  tooltip and for screen readers, and the group's aria label ends in "N hidden changes". The slot
  exists already, so the boxes keep their size and layout. The size policy itself is unchanged:
  groups that hide changes may still collapse. The integration's verification found that a first
  version put a `~` there, the symbol of a modification of the group itself, and that the legend
  did not explain it: an unchanged collapsed class read as modified, and a graph whose every
  change was hidden had no change entry in its legend. The dot is VS Code's own mark of a folder
  that contains changed files, and the legend lists "Changes inside a collapsed group" with it
  whenever a drawn group shows it (`legendContent()` reads the layout input's boxes). Decided by
  the owner on 2026-12-06: the dot `•` with "N hidden changes", as implemented, rather than a `~`
  with another frame or a plain `~`.

**Refinements of the CI fixes of milestone 6**, confirmed by the owner on 2026-12-15:

- **The search's focus request.** `hearback.focusGraphSearch` reveals the panel with the focus and
  posts `focusSearch` at once; the two travel separately, so the page can focus its field before
  the reveal focuses the webview. That focus (VS Code's `WebviewElement`, 1.105 to 1.151) first
  focuses the webview's host frame (`this.element.contentWindow.focus()`), which in Chromium clears
  the focused element of the page's frame inside it, and 50 ms later the `focus` message has the
  host frame focus the page's window without an element (`activeFrame.contentWindow.focus()` in
  `pre/index.html`). The field lost the focus to the page's body in about one of ten tries on Linux
  and failed the keyboard test on macOS. The page therefore holds each request of the field for 2 s
  (`webview/src/focusHold.ts`, for the command, '/' and Ctrl+F alike): when its window regains the
  focus, or the focus falls back to its body while the window keeps it, and nothing else has the
  focus, it focuses the field again, at most three times. It lets go as soon as anything else in
  the page takes the focus or the user clicks in the page, so it never overrides the user, and it
  never focuses or selects the field again while the field still has the focus, so a query typed
  meanwhile stays as it is. The keyboard integration test presses keys only once the field has kept
  the focus for 400 ms, past the moment in which the reveal can take it.

## Consequences

- elkjs ships as published, its license and the code it embeds are listed, and a new elkjs version
  needs a review of `EMBEDDED_PACKAGES` before the gate passes.
- The page reaches the first layout without a worker start when the engine is busy first, and a
  shown-again panel without any layout. A layout that runs away costs at most 10 s and a restart.
- Superseded layouts keep running for up to 750 ms; the worker never runs two layouts at once.
- Messages, view state and layout cache are validated like untrusted input on every side.
- Dense random port graphs stay slow (seconds) even with the fast variant; the collapsing of large
  graphs, not the options, has to keep them small.

## Alternatives considered

- **Run elk-worker.min.js as the worker and speak ELK's message protocol from the page:** no own
  protocol for warm-up, timing and validation, and the page would depend on ELK's internal one.
- **Bundle elkjs into the worker with esbuild:** contradicts ADR 009, and minification strips the
  EPL headers.
- **Terminate the worker on every superseded layout:** a 0.15 to 0.34 s restart plus a cold first
  layout each time.
- **Always warm up a restarted worker:** delays the waiting layout by the warm-up.
- **Switch to the fast variant by box count only:** misses dense port graphs (30 cards, 600 ports).
- **NETWORK_SIMPLEX placement:** 5 to 7 times slower on 300-node call graphs and control flows.
- **Persist the layout cache as objects:** the reason given first, that every viewport save would
  serialize them again, holds for the string as well, since VS Code's `setState` stringifies the
  whole state: for the three layouts above, objects took 1.29 ms and 419,000 characters, the
  string 1.23 ms and 496,000. The string stays; whether the cache leaves the viewport saves is
  WP23's decision with the measurements in VS Code.
- **retainContextWhenHidden:** keeps every hidden page in memory (ADR 008).
