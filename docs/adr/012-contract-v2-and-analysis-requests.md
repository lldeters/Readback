# ADR 012: Contract v2 and the analysis requests

- Status: Accepted, amended by [ADR 016](016-change-detection.md)
- Date: 2026-11-08

## Context

Phase 1 adds the Python analyses. Spec section 5.2 lists the core requests (their names may
change), section 5.3 makes `shared/graph-schema.json` the single source of truth, section 5.4 asks
for change status, ghost nodes and hunks, and the webview has to read typed props (P1-037) and
localize diagnostics by code (P1-036). The workspace-wide views cover up to 5,000 files per folder,
while `hearback.engine.timeoutMs` stays the single per-request timeout.

Version 1 of the contract ([ADR 005](005-engine-protocol.md), [ADR 006](006-graph-schema.md))
cannot grow compatibly: every object has `additionalProperties: false`, so a v1 reader rejects
every new field. Its `props` were a free-form bag, so nothing stopped the engine from sending, or
the webview from reading, an undocumented key.

Measured with json-schema-to-typescript 16.0.0, which `scripts/gen-schema-types.mjs` runs:

- A `$ref` from the protocol schema into the graph schema copies every graph type into
  `engineProtocol.ts`.
- An `allOf` next to `properties` turns the interface into an alias of a renamed copy
  (`type Node = Node1`).
- A `$ref` with any sibling keyword, even `description`, emits a duplicate type (`Range1`,
  `NodeProps1`).
- `minItems` emits tuple types such as `[string, ...string[]]`.
- `if`/`then`, `dependentSchemas` and `dependentRequired` are ignored, but an `anyOf` next to
  `properties` renames the interface like `allOf` does.

Ajv's strict mode, which `test/repo/schema.test.ts` uses, rejects a `required` inside an `anyOf`
alternative unless that alternative declares the property itself (`strictRequired`).

The engine handles one request at a time (ADR 005), and a deadline starts when the host calls
`request()`. A long workspace-wide request could therefore make queued requests time out and get a
healthy engine killed.

## Decision

**Versions.** `schemaVersion` 2 and `PROTOCOL_VERSION` 2, on both sides (`PROTOCOL_VERSION` and
`SCHEMA_VERSION` in `src/engine/protocol.ts` and `engine/hearback_engine/__init__.py`, `Literal[2]`
in the TypedDicts), bumped once for all of Phase 1. Later Phase 1 additions stay within v2,
because nothing ships before 0.1.0. `test/repo/versions.test.ts` pins both at 2, and the host's
handshake refuses an engine that reports another protocol or schema version (`protocolMismatch`).

**Where the contract lives.** Results are defined only in `graph-schema.json`: the root
`GraphDocument` and the `$defs` `ChangeSummary` and `IndexResult`, each with `schemaVersion` 2.
Params are defined only in `engine-protocol.schema.json`. Neither schema references the other, so
the generator stays unchanged; `TextPosition` repeats `Position` for that reason. Descriptions go
on a def or its parent, never next to a `$ref`, and arrays have no `minItems`. A rule that the
generator must not see, such as "position or symbol", sits in `dependentSchemas` under a required
property, and each `anyOf` alternative declares its property again (`true`) for `strictRequired`.

**Graph schema v2:**

- `GraphDocument.focus`: the id of the node the request focused on, one of `nodes`.
- `Node.parent`, `Edge.source`, `Edge.target`, `focus` and `Diagnostic.nodeId` name nodes of the
  same result. `parent` is set whenever the result contains the container.
- `Range.revision`: the positions refer to that Git revision's text. Ghost nodes and deleted
  evidence carry it; such ranges never take part in cursor sync.
- `Node.range` starts at the first decorator and covers the whole definition; `Node.selectionRange`
  covers its name and is the navigation target.
- `Node.changeDetail` (`ChangeDetail`): `formattingOnly`, `docstringOnly`, `importsReorderedOnly`,
  `membersReorderedOnly`, `changedDescendants` (a count) and `renamedFrom`.
- `ChangeStatus`: a node is modified if and only if the position-free AST of its own part differs.
  Edges are matched by id; an edge of both versions is modified when its confidence, its props or
  the number of its evidence ranges differ.
- `Diagnostic.code` is the enum `DiagnosticCode` (19 codes, from `syntax-error` to
  `files-capped`), with typed args (below). `git-unavailable`, `base-unavailable` and
  `files-capped` are the host's own codes: the engine never emits them, and the host adds them to
  its results. `Diagnostic.file` names the file of a diagnostic about a whole file, such as
  `file-too-large` in `IndexResult.diagnostics`.
- `UnresolvedReasonCode` (13 codes, `type-resolution-skipped`, `undefined-name`,
  `module-not-found` and `computed-class` among them). An unresolved node requires `reason`, the
  English fallback, and `props.reasonCode`.
- `ChangeSummary` (`file`, `module`, `baseRevision`, `symbols`, `hunks`, `diagnostics`, `meta`),
  `Hunk` and `LineSpan` (zero-based `start`, `count`), and `IndexResult` (`root`, `files`,
  `parsed`, `reused`, `diagnostics`, `meta`).
- `Meta.truncated` means that the engine reached its safety cap: 10 × `hearback.graph.maxNodes`, at
  most 10,000 nodes (3,000 for a control flow or a call graph, see "The node cap of control flows
  and call graphs" below). The webview collapses graphs above `maxNodes` itself.
  `Meta.baseRevision` is set whenever the request compared, also when nothing changed.

**Typed props.** Every props def is closed (`additionalProperties: false`):

- Node props: `PackageProps`, `ModuleProps`, `ClassProps`, `FunctionProps` (functions and
  methods), `AttributeProps`, `PropertyProps`, `FlowNodeProps` (the 15 control-flow kinds),
  `ExternalProps`, `UnresolvedProps`.
- Edge props: `CallEdgeProps`, `AccessEdgeProps` (reads, writes and mutates), `ImportEdgeProps`,
  `ExceptionEdgeProps` (raises and catches), `FlowEdgeProps`.
- Shared parts: `SideEffect`, `Metrics`, `ExceptionInfo`, `Parameter`, `StateMatrix` and
  `StateCell`, `AttributeAssignment`, `PropertyAccessor`, `ImportCycle`, plus an enum def for
  every closed value set.
- `NoProps` for kinds without props of their own in this version: `parameter`, `variable`, the
  SQL and dbt kinds until Phase 2, and the edges `inherits`, `overrides`, `depends_on`, `lineage`
  and `joins`.
- `NodePropsByKind` and `EdgePropsByKind` map every `NodeKind` and `EdgeKind` value to its def.
  They are type-level mappings that are never sent: the webview's `propsOf(node)` returns
  `NodePropsByKind[node.kind]`.
- The schema binds each kind to exactly that def: `Node` and `Edge` carry
  `dependentSchemas.kind` with one `if`/`then` rule per def. The rule applies to every node and
  edge, because `kind` is required. A plain `allOf` would rename the generated interfaces.
- `Node.props` and `Edge.props` reference the unions `NodeProps` and `EdgeProps` (`anyOf` of the
  defs). In TypeScript, reading a key that not every member has fails to typecheck, which leaves
  `propsOf()` as the only way in.
- Props are required where their def has required keys: attribute (`scope`), external (`group`,
  `package`) and unresolved nodes (`reasonCode`).
- External targets: calls and imports collapse into one node per top-level package (`py:<package>`,
  `py:os` for `os.path`), whose `ExternalProps.names` lists the dotted names behind its edges, so
  the views can show it collapsed and expand it (spec 6.1.5). An exception class outside the
  workspace gets a node of its own (`py:<symbol>`, `ExternalProps.symbol`).
- Exceptions: `python/callGraph` draws `raises` and `catches` edges from a function to the
  exception class: its class node in the workspace, an external exception node, or an unresolved
  node (`computed-class`, `undefined-name`). `FunctionProps.raises` (without the raises that a
  handler surely catches, `ExceptionEdgeProps.handled`) and `catches` carry the same facts in every
  view, and `ExceptionInfo.target` is the class's symbol id. The class anatomy draws no `raises` or
  `catches` edges, because cards draw only edges within the class hierarchy (D05).
- `ClassProps.mro` names workspace classes by node id, classes outside the workspace by symbol id
  (`py:builtins.object`) and unresolved bases by the id of their unresolved node, which the
  `inherits` edge targets. Classes outside the workspace and unresolved bases enter C3 with
  `object` as their only base, and the side panel marks both (P1-062).
- `StateCell.change` shows what changed in the state matrix; a cell that only the base fills comes
  back deleted, with the base's access. `SideEffect.description` is the matching rule's text, the
  fallback for rules from `hearback.sideEffects.rulesFile`. `CallEdgeProps.languageServer`
  (`confirmed`, `notReported`, `resolved`) records how the language-server comparison judged an
  edge the engine found; edges only the language server reports have `resolvedBy`
  `languageServer`.
- `engine/tests/test_schema_conformance.py` checks that the mappings cover every kind, that the
  bindings and the unions name exactly the mapped defs, that a binding requires props or args
  exactly where the def has required keys, and that the TypedDicts match.

**Typed args.** `DiagnosticArgsByCode` and `UnresolvedArgsByCode` map every `DiagnosticCode` and
`UnresolvedReasonCode` to a closed args def, for example `newer-syntax` to `NewerSyntaxArgs`
(`feature`, a `NewerSyntaxFeature`, `requiredVersion`, `runningVersion`), `file-unreadable` to
`FileUnreadableArgs` (`reason`, an `UnreadableReason`), `git-unavailable` to `GitUnavailableArgs`
(`reason`, a `GitUnavailableReason`), `base-unavailable` to `BaseUnavailableArgs` (`reason`, a
`BaseUnavailableReason`, and the value that reason takes), `files-capped` to `FilesCappedArgs`
(`root`, `limit`, `total`, `searchLimited`) and `dynamic-call` to `DynamicCallArgs` (`function`),
with `NoArgs` for codes without args. `Diagnostic` and `UnresolvedProps` bind `args` to that def
exactly as props are bound, through `dependentSchemas` on `code` and `reasonCode`, and require
`args` where the def has required keys. The unions `DiagnosticArgs` and `UnresolvedArgs` type the
fields, and the localization tables of host and webview can type their templates by the mappings,
so a renamed argument fails validation and the typecheck instead of showing a raw placeholder.

**Protocol v2.** `InitializeParams.storageDirectory` is an absolute directory owned by Hearback
(the extension's global storage, `engine/`), where the engine keeps Jedi's cache. The params defs
are `TextPosition`, `SourceFile` (`text` is null for a file deleted in the working tree),
`BaseVersion` (`text` is null for a file the base lacks), `FileOverlay`, `FileBase`, `RulesSource`,
`AnalysisOptions` (`useJedi`, `maxNodes` 50–5,000, `sideEffectRules`), `WorkspaceRoot`,
`WorkspaceFiles` (at most 5,000 files) and `WorkspaceBatch` (at most 500), and the six request
params:

| Request               | Params               | Result                               |
| --------------------- | -------------------- | ------------------------------------ |
| `python/classAnatomy` | `ClassAnatomyParams` | `GraphDocument`, state matrix inside |
| `python/callGraph`    | `CallGraphParams`    | `GraphDocument`                      |
| `python/controlFlow`  | `ControlFlowParams`  | `GraphDocument`                      |
| `python/moduleGraph`  | `ModuleGraphParams`  | `GraphDocument`                      |
| `python/indexFiles`   | `IndexFilesParams`   | `IndexResult`                        |
| `diff/compare`        | `DiffCompareParams`  | `ChangeSummary`                      |

- Requests are stateless. The host sends the file list and the text of dirty documents; the engine
  reads every other file itself with its safe reader. ([ADR 016](016-change-detection.md) amends
  this: the comparisons an engine session keeps decide which changed files a compared module or
  call graph compares within its time budget.) `python/classAnatomy`, which reads base
  classes in other files, takes `WorkspaceFiles` like `python/callGraph`; `python/controlFlow` and
  `diff/compare` need only the `WorkspaceRoot`. For the source file, `source.text` and `base` take
  precedence over its entries in `workspace.overlays` and `workspace.bases`.
- `python/classAnatomy`, `python/callGraph` and `python/controlFlow` take an optional `symbol` id
  that wins over `position`; the latter two need one of them. The engine looks the id up in the
  working text, then in the base, so a ghost symbol (P1-095) gets the same views, with deleted nodes
  and revision ranges.
- Comparison: `base` compares the source file, and `WorkspaceFiles.baseRevision` the folder: a file
  with a `FileBase` gets its status from it, a file in `omittedBases` (changed, but its base was
  left out, for example beyond the host's 16 MiB limit) gets none and the result carries
  `changes-partial`, and every other file is unchanged. `dependentRequired` ties `bases` and
  `omittedBases` to `baseRevision`. A `FileBase` whose file is not in `files`, or a `SourceFile`
  with null text and a base, is a deleted file whose nodes come back as ghosts.
- `diff/compare` without a base returns the outline of the file, which covers the spec's
  `python/analyzeFile`.
- Analysis problems are diagnostics in the result, never JSON-RPC errors. Besides the lifecycle
  errors of [ADR 005](005-engine-protocol.md) (-32002 before `engine/initialize`, -32600 after
  `engine/shutdown`, and -32601 for a method the engine does not implement yet, which matters
  while Phase 1 adds the requests package by package), an analysis request fails only with invalid
  params (-32602), cancellation (-32800) or an internal error (-32603). The engine sends no
  notifications to the host in 0.1.0.

**Method order.** `Methods` in `src/engine/protocol.ts`, `Method` in
`engine/hearback_engine/protocol.py` and `MethodTable.names()` list `engine/initialize`,
`engine/ping`, `engine/shutdown`, `python/classAnatomy`, `python/callGraph`, `python/controlFlow`,
`python/moduleGraph`, `python/indexFiles` and `diff/compare`, then the notifications `engine/exit`
and `engine/setLogLevel`. The package that implements a request adds, in one commit, its `Methods`
entry on both sides, its handler, its entry in `test_server.ENGINE_METHODS`, its `RequestType` in
`src/engine/analysis/requests.ts` and its name in `shared/examples/initialize-result.json`, so
`test_protocol_sync.py` stays green after every commit.

**Scheduling and the workspace index.** A vscode-free host scheduler keeps at most one analysis
request in flight. It runs foreground work before background work, coalesces requests per key and
drops superseded ones before sending, and lets foreground work cancel in-flight background work.
It calls `EngineConnection.request` only at dispatch, so every deadline starts when the request is
sent. Workspace-wide work runs through `python/indexFiles` batches of at most 250 files or 4 MiB,
which the schema bounds at 500 files. Each request fits `hearback.engine.timeoutMs`, foreground
requests interleave, and Retry resumes from the engine's cached summaries (`IndexResult.reused`).

**Python side.** A TypedDict for every def; the functional syntax where a key is a keyword or
contains a dash (`NodePropsByKind`, `DiagnosticArgsByCode`, `UnresolvedArgsByCode`, and
`FunctionProps` because of `async`). Hand-written validators in
`engine/hearback_engine/validation.py` check every params def, the rules in `dependentSchemas` and
`dependentRequired` included. `test_validation.py` runs them side by side with the schema on a
complete example of each def and on every single mutation of it.

**Refinements of the approved plan**, confirmed by the owner on 2026-12-03:

- The plan names most props fields; this record fixes their types. Examples: `components` as lists
  of member ids, `matrix` as rows, columns and non-empty cells, `assignments` with the assigning
  method and range, `accessors` with kind, signature and range, and `cycle` as index and kind.
- The plan gives no fields for `ModuleProps`, `PackageProps` and `FlowNodeProps`. They take what
  the work packages describe: `packageInit`, `namespace` (PEP 420), and the exceptional exit,
  merged statements, unreachable code, early exits and removed base lines.
- `ExceptionEdgeProps.handled` marks a raise that a handler of the same function surely catches.
- Added: the binding of each kind to its props def through `dependentSchemas`, the unions
  `NodeProps` and `EdgeProps`, `NoProps`, the enum defs, and the requirement of `props.reasonCode`
  for unresolved nodes. `FileBase` holds a `BaseVersion`.
- `shared/examples/graph-class-anatomy.json` gets the three corrections of the plan: the unresolved
  call starts at `call_by_name`, the self-unused diagnostic sits on `_log_retry`, and the class
  range spans 5:0–39:36. It also moves to the module name `retrying_client`, the planned id
  formats (`py:<module>.<qualname>`, `unresolved:<source>/<expression>`,
  `e:<kind>:<source>-><target>`) and typed props. The new `change-summary.json` shows a
  docstring-only edit, an added and a deleted method, and a formatting-only edit. The fixture
  package regenerates both examples from the engine snapshots.

**Refinements after the review of WP01**, made before any later package builds on this record and
confirmed by the owner on 2026-12-03:

- `python/classAnatomy` takes `WorkspaceFiles` instead of the plan's `WorkspaceRoot`, because D04
  has the host send the file list and the dirty documents, and class anatomy reads base classes in
  other files (context cards, P1-055).
- `python/callGraph` and `python/controlFlow` take `position` or `symbol`, where the plan requires
  a position: a deleted function has none in the working text, and D23 opens Control Flow for
  functions.
- `SourceFile.text` may be null, so that single-file requests can show a deleted file (P1-049).
- `WorkspaceFiles.baseRevision` and `omittedBases`, because `bases` alone cannot say that a request
  compares when no file changed, nor which changed files lost their base (P1-035, WP12).
- Exceptions get nodes, the plan's one external node per top-level package gets `names` to expand
  into (P1-083, WP22), and the MRO names unresolved bases; P1-149 and P1-150 need the first, which
  `ExternalProps` could not express.
- Typed args per code replace the free-form `MessageArgs` (P1-036), with `Diagnostic.file`, four
  more reason codes, `StateCell.change`, `SideEffect.description` and
  `CallEdgeProps.languageServer` (P1-046, D24, P1-071), and props required for attribute and
  external nodes.
- Not added now: localized texts for `LanguageServerCheck`, the new reason codes and the args. They
  come with the tables that use them (WP12, WP20, WP24), because `npm run l10n:export` extracts
  only strings that code uses.

**Refinements of D21 from the review of WP12**, confirmed by the owner on 2026-12-03:

- The scheduler requeues preempted background work only when it ended with its cancellation. A
  preempted job that timed out (the engine was killed) or crashed the engine settles with that
  error, so background work never restarts or kills the engine on its own.
- A request's `prepare(token)` step, which gathers the folder's files and bases, runs outside the
  engine slot. A newer request of the same key supersedes it together with the queued or in-flight
  request, and cancelling the request or its owner cancels its token.
- The payload budgets (16 MiB of overlays, 16 MiB of bases) count texts as JSON strings with their
  escapes. A text above the engine's 1 MiB limit is never sent or charged: a dirty document is
  withheld (`WorkspaceFiles.withheld`, below), a base is omitted (`changes-partial`). The client
  refuses params above 48 MiB of JSON before sending them, as an `engineError` with
  `failure.tooLarge`, because a message above the engine's 64 MiB limit stops the engine.
- The file set skips `build`, `dist`, `env` and `venv` only when they are not regular packages
  (without an `__init__.py`). `findFiles` gets `FIND_EXCLUDE` as a string, which keeps
  `files.exclude`, and a search that reaches its limit of 100,000 results marks the set
  `searchLimited`.
- Path keys fold case on macOS and Windows and are NFC on macOS: Git reports precomposed names,
  while the editor keeps the form a file was created in.
- Problems with `hearback.sideEffects.rulesFile` are a closed set of reasons (`RulesFileProblem`),
  which the host localizes as the detail of `rules-file-invalid`; the English text stays for the
  log and the fallback.

**Refinements from the integration of milestone 2**, made before the first release carries
contract v2 and confirmed by the owner on 2026-12-03. The two host-only codes take the
`DiagnosticCode` enum from the 17 codes of the approved plan to 19:

- `NewerSyntaxArgs.feature` is a code of the enum `NewerSyntaxFeature` (`except-star`,
  `variadic-generics`, `type-aliases`, `type-parameters`, `f-string-syntax`,
  `type-parameter-defaults`, `except-without-parentheses`, `template-strings`, `lazy-imports`,
  `comprehension-unpacking`) instead of the English name with the PEP number, which stays in
  `Diagnostic.message` ([ADR 013](013-python-analysis-model.md)). The host's `diagnosticText.ts`
  localizes it; the webview's table follows with its other tables.
- Two more host-only codes, so that every state the host reports is a localizable diagnostic:
  `base-unavailable` (`BaseUnavailableReason`: `noCommit`, `invalidMainBranch`,
  `mainBranchNotFound`, `noMainBranch`) and `files-capped` (a folder with more Python files than
  the host analyzes, or one whose file search stopped at its own limit, `searchLimited`, so that it
  may have more). `BaseUnavailableArgs` stays one flat def, because the generated types ignore
  conditionals; its `dependentSchemas.reason` requires the value of each reason (`value`,
  `mainBranch`, `candidates`) and rejects the others. The host shortens the values before they go
  into the args (`shownValue()`), so no reader has to. The texts of `base-unavailable` replace the
  Changes tree's own texts in `src/changes/changeText.ts`, which now uses the diagnostic tables.

**Withheld documents**, decided after the integration of milestone 2 and confirmed by the owner on
2026-12-03. Until then a dirty document above the engine's 1 MiB limit left `files`, and with it
the module map that the engine builds from `Workspace.paths`
([ADR 013](013-python-analysis-model.md)), while a saved file above the limit stayed a workspace
module and got the engine's `file-too-large`. An import of such a dirty module resolved as if its
file did not exist: at the top level to an external node, inside a regular package to
`module-not-found`. Both cases now behave the same, which amends "the engine reads every other file
itself" above:

- `WorkspaceFiles.withheld` (at most 5,000) lists the dirty documents among `files` whose text the
  host withholds because it is larger than the engine reads, each a closed `WithheldFile` with
  `file` and `size`, the text's size in UTF-8 bytes (at least 1). A withheld file must be in
  `files` and must not have an overlay; the engine's validator rejects other params with -32602 and
  a detail that names the entry, a rule the schema cannot state. For the source file,
  `source.text` takes precedence over `withheld`, as it does over the overlays.
- The engine keeps a withheld file in `Workspace.paths`, so `ModuleMap` keeps its module and an
  import of it resolves to the workspace file. Loading it gives the problem of a saved file above
  the limit, `file-too-large` with the host's size, without opening the file or reading its saved
  version, so every view reports it wherever it reports that problem for a saved file.
- The host's `workspaceFiles()` keeps such a document in `files`, lists it in `withheld`, sends no
  overlay for it and moves its base, if the comparison has one, to `omittedBases`: the engine
  cannot compare a text it does not have, so the file gets no change status and the result carries
  `changes-partial`. The host no longer reports its own `file-too-large` for it. Index batches
  (`WorkspaceBatch`) have no `withheld`: the workspace indexer still leaves such a document out of
  its batches with a host `file-too-large`, because the index keeps per-file summaries and builds
  no module map.
- `python/controlFlow` and `diff/compare` take a `WorkspaceRoot` without `files`, so they cannot
  withhold their source document (added by the engine's fix round of milestone 3, confirmed by the
  owner on 2026-12-04): without `source.text` the engine would analyze the saved version, and the
  host never sends a text above the limit. For a dirty source above `ENGINE_FILE_LIMIT` the host
  sends neither request and reports `fileTooLargeDiagnostic()` itself, as the workspace indexer does
  for its batches.
- Not taken: accepting the difference and pinning it with a test of the module graph.

**The reasons of `rules-file-invalid`**, added by the side-effect package (milestone 3) and
confirmed by the owner on 2026-12-04. The engine's `args.detail` is English, so the UI could not
localize why it rejected the rules file. `RulesFileInvalidArgs.reason` (optional) names the problem
with the file's contents from the closed enum `RulesFileInvalidReason`: `invalidJson`,
`schemaViolation` (with `rule` when one rule is at fault), `duplicateRule` (with `rule`) and
`unknownRule` (`disable` names no built-in rule; [ADR 014](014-side-effect-rules.md)). The engine
sets it on every `rules-file-invalid` it reports, and `detail` keeps the English text that says
where in the file the problem lies, for the log and as the fallback. The host's own problems with
reading the file (`RulesFileProblem`: `notFound`, `notRegular`, `tooLarge`, `notUtf8`,
`accessDenied`, `needsFolder`, `readFailed`) keep their localized `detail` and no `reason`; the two
sets are disjoint, so a reason always names one problem (`test/repo/l10nCodes.test.ts`). The host's
`diagnosticText.ts` shows the localized reason in place of the detail; the webview's table follows
with its other tables.

**The reason `module-unavailable`**, added by the engine's fix round of milestone 3 and confirmed by
the owner on 2026-12-04. A workspace module that the engine has no syntax tree for (a withheld
document, a file above the limit, an unreadable file or one with a syntax error) used to define
nothing: a name imported from it became `undefined-name` ("does not define"), a claim the engine
cannot make, and a base class from it an `external-base`, although the module is part of the
workspace. `module-unavailable` (`ModuleUnavailableArgs`: `module`, the module's dotted name, and
`name`, the name looked up) now marks every lookup that such a module may answer: a name imported
from it, a member of a class from it, and a name that only a star import of it may bind. The target
is inferred, because the module may define the name. A submodule of a package whose `__init__.py`
has no tree still resolves to its own file, inferred, because the package may bind the name itself.
The views also report why: the class anatomy and the call graph add, after the source file's own
diagnostics, one `file-too-large` or `file-unreadable` with `Diagnostic.file` for each other
workspace file whose text they needed, sorted by path, as "every view reports it" under "Withheld
documents" requires: a module whose names they resolved and, in the call graph, each file that the
search for callers could not look into. A syntax error in another module stays a problem of that
module's own views. The host's `diagnosticText.ts` localizes the reason; the webview's table follows
with its other tables.

**The edge budget**, added by the integration of milestone 3 and confirmed by the owner on
2026-12-04. WP08 stopped building a control flow once its edges exceeded 4 × the node cap (exception
edges fan out from every node that may raise to every handler) and marked it truncated, a case that
`Meta.truncated` (above) and `graph-truncated` did not define: the diagnostic claimed a cut at the
number of nodes built so far, far below the configured cap, as if that were the setting. The class
anatomy and the call graph had no edge limit at all: below the node cap a document held up to 59,200
edges (55 MiB). `graph.truncate()` now cuts every document at `graph.EDGE_FACTOR` (4) × its node cap
in edges as well: the control flow stops building there, the class anatomy and the call graph keep
all their nodes and the edges at their focus first (the class anatomy then its card's), then the
others in document order. `Meta.truncated` and `graph-truncated` cover that budget, and
`GraphTruncatedArgs` gained the optional `edges`, the budget, set only when the edges and not the
nodes reached their limit; `limit` stays the node cap. Host and webview say "The graph was cut off
at {edges} edges, before it reached {limit} nodes." `ClassProps.mro` lists at most 100 classes
(`maxItems`): every class lists its whole order, so a deep hierarchy made the props grow with the
square of its depth (38 MiB of 55 for 2,000 classes). `schemaVersion` stays 2, as for the other
additions of milestone 3 before the release.

**The node cap of control flows and call graphs**, decided by the owner on 2026-12-04
([ADR 018](018-elk-layout-and-size-policy.md), size policy). The webview lays these two views out
with few groups to collapse, and ELK overflows its stack on long chains, so the engine cuts them at
min(10 × `maxNodes`, 3,000) nodes instead of 10,000, with `meta.truncated` and `graph-truncated`
as before. The descriptions of `AnalysisOptions.maxNodes`, `Meta.truncated` and
`GraphTruncatedArgs.limit` say so; the schemas change in their text only, and `schemaVersion`
stays 2.

**The texts of the module graph's contract**, refined by the module graph package (milestone 4,
WP09), confirmed by the owner on 2026-12-06. The engine's module graph
([ADR 013](013-python-analysis-model.md), "Module graph") does more than five descriptions said,
so they now say it; the schemas change in their text only, and `schemaVersion` stays 2:

- `ExternalProps`: a module below a namespace package of the workspace that the workspace lacks
  gets the node of the first part of its name outside the workspace (`py:google.protobuf`, with
  `package` `google`) inside the namespace package's node, because the namespace package holds the
  id `py:google`.
- `ImportFlag`: `dynamic` covers `__import__()` as well as `importlib.import_module()`, and a
  computed name too, whose edge leads to a `computed-import` placeholder; with a constant name the
  edge is inferred when the name resolves to a module, and unresolved, to a `module-not-found`
  placeholder, when it does not (fix round of milestone 4). `ImportEdgeProps.flags` counts the
  dynamic imports behind an edge with its import statements.
- `ImportCycleArgs.modules` (fix round of milestone 4): a closed walk from the cycle's first module
  back to it, in which a module occurs more than once when the cycle is no simple ring
  (`a → b → a → c → a`), cut with `…` before the way back at 400 code points; the text said "the
  first repeated at the end" only.
- `ModuleGraphParams.scopes` may name files as well as folders, and an empty list means the whole
  folder; `focusFile` is read also when it lies outside the scopes.

**`changes-partial` for files left uncompared**, refined by the fix round of milestone 4
([ADR 016](016-change-detection.md), "Comparisons kept between requests and a budget for new
ones"), confirmed by the owner on 2026-12-06: `ChangesPartialArgs.files` also counts the
changed files that the engine left uncompared because its time for comparing files anew in the
request was spent. Repeated requests of the same engine session compare them: each takes on at
least one changed file that no earlier request took on, and a request that finds no such file
compares every file it needs (ADR 016, "Every request makes progress past the budget"; the
promise "a later request compares them" was corrected by the integration of milestone 4). The
schema changes in its text only, and `schemaVersion` stays 2.

**`newer-syntax` of a base version**, refined by the integration of milestone 4
([ADR 016](016-change-detection.md), "A base that needs a newer Python"), confirmed by the owner
on 2026-12-06: with `range.revision` set, the code reports that the base version uses syntax newer
than the engine's interpreter, so its changes cannot be computed while the working file parses;
host and webview word it as the base's problem. The schema changes in its text only, and
`schemaVersion` stays 2.

**The shared examples from the fixture's snapshots**, refined by the fixture package (milestone 4,
WP11), confirmed by the owner on 2026-12-06. The contract itself does not change:

- Three examples are engine results for `retrying_client.py`, made by
  `engine/tests/test_fixture_retrying_client.py`: `graph-class-anatomy.json` is the class anatomy
  focused on `get`, the new `graph-control-flow.json` the control flow of `_request_with_retry`,
  and `change-summary.json` the result of `diff/compare`. `pytest --snapshot-update` writes them
  next to the snapshots, and `npm run snapshots:update` runs that and then formats them with
  Prettier. The engine test and `test/repo/examples.test.ts` compare each example with its
  snapshot. The examples spell the fixtures folder `/workspace/` and carry the engine's version and
  a `durationMs` of 0; the comparison maps these back to the snapshot's placeholders.
  `initialize-result.json` stays hand-written.
- `change-summary.json` comes from the P1-157 scenario: `_send` edited, `_log_retry` deleted and
  `get` reformatted, compared with the fixture as the base. The plan snapshots the reformat pair as
  well, but that pair leaves every symbol unchanged with `formattingOnly`. The scenario shows a
  modified method, a deleted one as a ghost whose ranges carry the base revision, a
  formatting-only edit and `changedDescendants`. The docstring-only edit and the added method of
  the hand-written example are gone; `test_changes.py` covers both.
- `graph-class-anatomy.json` keeps the three corrections above. It grows from 6 nodes and 2 edges
  to the whole result, 15 nodes and 16 edges, and loses the change statuses and the base revision
  of the hand-written version, because the class anatomy without a base has none. `test_changes.py`
  covers the compared views (P1-045).

**The shown function deleted or renamed**, decided by the owner on 2026-12-15 (D-M5-1; the
panel's rule is in [ADR 017](017-host-integration.md), History): the control flow's entry node
gives `ChangeDetail.renamedFrom` like the call graph's and the class anatomy's nodes, and the panel
shows a visible, localized notice when it shows another function at the lost one's position.

How the contract carries it out, to be reported to the owner for confirmation: two changes of the
unreleased contract, made in place; `schemaVersion` stays 2.

- `ChangeDetail.renamedFrom` also appears on a control flow's entry node, whatever the entry's own
  status (modified, or unchanged for a method that only its class's rename moved), and names the
  base id of the renamed function, as the function's node in the call graph and the class anatomy
  does ([ADR 016](016-change-detection.md), "The entry of a renamed function"). The schema changes
  in its text only.
- A fourth host code, `symbol-replaced` (`SymbolReplacedArgs`: `symbol`, the id of the symbol the
  view showed, and `shown`, the id of the one it shows instead; both required): the notice the
  panel shows when it takes a function at the lost one's position that the engine does not
  confirm as the same one renamed. The engine never emits it; its `DiagnosticCode` literal and
  `TypedDict` mirror the schema like those of the other host codes. Host and page word it from the
  args (`"{symbol}" was not found; showing "{shown}", which is now at its place.`, with German),
  naming each symbol by its dotted name without `py:` and without a `~` suffix (`symbolName()` in
  `src/shared/text.ts`); the page shows it as a warning banner.

## Consequences

- Engine, host and webview share one closed contract. An undocumented props key fails schema
  validation in the engine's snapshot tests, and reading one fails the webview's typecheck.
- Adding a props key, a diagnostic code, a reason code or an argument is a schema change: edit the
  schema, regenerate the types, update the TypedDicts and the localization tables of webview and
  host.
- The SQL and dbt kinds accept no props until Phase 2 defines them.
- A v2 host refuses a v1 engine and the reverse, and an engine with another graph schema version;
  the mismatch message names both versions.
- The bindings repeat the mappings of `NodePropsByKind`, `EdgePropsByKind`, `DiagnosticArgsByCode`
  and `UnresolvedArgsByCode` inside the schema; the conformance tests keep both in step.
- Every Changes tree item, ghosts included, can open its view by id, without a position.

## Alternatives considered

- **A `$ref` from the protocol schema to the graph schema**, with post-processing of the generated
  types: copies every graph type into `engineProtocol.ts`.
- **Staying on v1 with optional fields:** `additionalProperties: false` makes v1 readers reject
  them anyway.
- **A free-form props bag checked by tests only:** the webview could still read undocumented keys.
- **One `Node` variant per kind with `oneOf`:** ADR 006 avoids exclusive alternatives, and every
  consumer would have to narrow 37 node types.
- **The bindings in an `allOf` next to `properties`, or as a chain of nested `if`/`then`/`else`:**
  the first renames the generated interfaces, the second nests ten levels deep.
- **A separate `python/analyzeFile`:** `diff/compare` without a base returns the same outline.
- **A stateful workspace sync:** the host would have to mirror the engine's file state.
- **One long request with `$/progress` notifications, or a higher timeout floor for workspace-wide
  requests:** both bypass `hearback.engine.timeoutMs` and block foreground requests.
- **Child external nodes per submodule or called function, collapsed into their package:** precise
  edges after expanding, but more nodes; `names` keeps the one node per package that D05 and WP09
  describe.
- **Exception edges in the class anatomy as well:** cards draw only edges within the class
  hierarchy (D05), so the class anatomy keeps the facts in `FunctionProps`.
- **`position` or `symbol` as an `anyOf` next to `properties`:** renames the generated interface,
  as `allOf` does. **No Control Flow for ghost functions:** P1-095 asks for the matching view of
  every ghost symbol.
- **A capped `overlays` list on `WorkspaceRoot` for class anatomy:** dirty documents, but no file
  list (D04) and no change status for context cards.
- **Free-form args whose names the enum descriptions list:** nothing would fail when a name changes.
