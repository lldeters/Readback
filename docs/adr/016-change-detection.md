# ADR 016: Change detection: what counts as modified, the Git access and a base in every view

- Status: Accepted
- Date: 2026-12-04

## Context

Spec 5.4 asks every view for the change status of its nodes and edges (added, modified, deleted,
unchanged) against a base, HEAD or the merge base with the main branch, with ghost nodes for what
was deleted and the changed lines as hunks. It contradicts itself about "modified": once a node is
modified when its syntax tree differs, once when a hunk overlaps it. A reformatted method always
overlaps a hunk. The approved plan settles it with D06 (strict syntax trees, with flags that let
Phase 3 treat some changes as understood, spec 7.2) and the Git access with D07 (the Git
extension's API only, a read-only subset, Hearback never starts git). Contract v2
([ADR 012](012-contract-v2-and-analysis-requests.md)) carries the result: `ChangeStatus`,
`ChangeDetail`, `Range.revision` for positions in the base's text, `ChangeSummary` and `Hunk`,
`BaseVersion` and `FileBase`, `WorkspaceFiles.baseRevision`, `bases` and `omittedBases`,
`FlowNodeProps.removedLines`, `StateCell.change` and `diff/compare`.

Facts that shaped the decision, measured in milestones 2 and 4 (git 2.43, Python 3.10.20 and
3.15.0b4, VS Code's Git extension at release/1.105):

- `Repository.diffWith(ref)`, which the plan named for the merge base, runs
  `git diff --name-status <commit>` against the working tree. After files were touched without a
  change of content, git refreshes their stat information and rewrites `.git/index` under
  `index.lock`, also with `GIT_OPTIONAL_LOCKS=0` (`builtin/diff.c`, `refresh_index_quietly()`). The
  tree-to-tree `diffBetween(ref1, ref2)` (`git diff ref1...ref2`) never reads the working tree, and
  the state groups come from the Git extension's own `git status`, which runs with
  `GIT_OPTIONAL_LOCKS=0`. Reading the groups starts no process. `diffBetween` rejects on a missing
  object, for example in a shallow clone.
- The state groups and `diffBetween` describe a file differently: a file the commits deleted and
  the working tree created again is untracked in the groups and deleted in the diff, while against
  the merge base it is modified.
- `ast.dump(include_attributes=False)` gives the same verdicts on 3.10 and 3.15 for 28 tricky
  pairs, but its text differs between versions (3.13 leaves empty fields out, 3.15 also
  `ctx=Load()`), and `ast.compare()` exists only from 3.14. Black removes `u` prefixes and
  re-indents docstrings; both change the tree.
- `difflib.SequenceMatcher` with `autojunk=False` took 56 s on a 20,000-line file with repeated
  lines, the default 0.03 to 0.07 s with the same opcodes. `str.splitlines()` splits at more
  characters than the engine's positions (form feed, U+2028 and others).
- The matcher takes quadratic time when few long runs match: a reformat that changes every other
  line (Black's quote normalization) took 19 s for 20,000 lines in process, and 43 s for a
  708 KB file through the engine, without a point where a cancellation could stop it (review of
  milestone 4).
- Jedi reads the modules it follows from the working tree on disk, so it cannot answer for a base
  version ([ADR 015](015-jedi-and-sandbox-rules.md)).

## Decision

### What counts as modified (D06)

A symbol (module, class, function, method, property) is modified if and only if the position-free
syntax tree of its own part differs between the base and the working text. Its own part is its
definition, every part of a folded symbol included (overload stubs, property accessors), with each
nested definition replaced by a placeholder that names it, in order: a container counts only its
own statements. Identical lines and hunks play no part in the verdict. The engine compares SHA-256
digests of an iterative walk over the trees' fields without their attributes, which says what
`ast.dump(include_attributes=False)` says without its version-dependent spelling and without
recursion; digests are kept only within one request, apart from those of base texts (`BaseModules`,
"The engine's speed-up" below).

Change details (`ChangeDetail`); when the trees differ, the docstring, the imports and the members
are tried in this order, and the first that explains the difference alone sets its flag:

- `formattingOnly`: the trees are equal but the symbol's own lines differ (formatting, comments,
  blank lines); the symbol stays unchanged.
- `docstringOnly`: only the docstring differs; modified.
- `importsReorderedOnly`: a module whose import statements stay where they were but import in
  another order (statements, or the names of one statement); modified.
- `membersReorderedOnly`: a class or module whose nested definitions only changed their order;
  modified, its members are not.
- `changedDescendants`: the number of nested definitions, at any depth, that are added, modified
  or deleted.
- `renamedFrom`: an added symbol whose own part without its name equals that of a deleted symbol
  of the same kind and parent (the parent's own rename followed); the deleted symbol gets no ghost,
  and the renamed symbol's nested definitions and attributes follow it.

### Ghosts, renamed files and hunks

- A symbol that only the base has comes back as a ghost: status deleted, its ranges (and every
  range in its props) positions in the base revision's text (`Range.revision`), in the file as the
  base named it. A renamed file maps the module prefix of the base's ids to the working module
  (`py:old.f` compares with `py:new.f`).
- When one version of a file has no syntax tree (a syntax error, newer syntax, an unreadable file),
  its symbols get no status, as a file in `omittedBases`; a base that does not parse is a
  `base-syntax-error` (or `newer-syntax`) with the revision on its range.
- Hunks come from difflib over the lines of both texts, split at CRLF, CR and LF as the positions
  are and compared without their line breaks, so a change of line endings alone is no change. The
  common start and end are stripped first, and the matcher keeps its junk heuristic.
  When the lengths of the rest multiply to more than `MATCH_LIMIT` (10⁶), it is anchored first,
  as patience diff does (`changes.opcodes()`): the lines that occur exactly once on each side, in
  a longest run whose positions increase on both, are equal, and the matcher compares each gap
  between two anchors, with a cancellation check before each; a gap whose lengths still multiply
  to more than `MATCH_LIMIT` is one change. The control flow aligns its pieces of code the same
  way.

### diff/compare

`diff/compare` returns the outline of one file: the module, its classes, functions, methods and
properties in source order, each ghost after the definitions of its parent. Without a base it is
the outline alone (the spec's `python/analyzeFile`); with one, every node has its status and
details, and the summary has the hunks and `baseRevision`.

### A base in every view

`params.base` gives the base version of the request's file, `WorkspaceFiles.baseRevision`,
`bases` and `omittedBases` that of the folder; every other file is the same in both versions. A
view builds its document of both versions the same way and merges them
(`python_analysis/changes.py`, `Versions`):

- A symbol node takes the D06 status of its symbol. Every other node (an attribute, a placeholder,
  an external package, an exception class) is added, unchanged or modified as the base document's
  node of the same id is missing, equal or different, its positions left out and the ids it names
  mapped into the working namespace.
- A node that only the base document has comes back as a ghost when its symbol or file was deleted;
  one whose symbol still exists joins the document only as the end of a deleted edge or as a
  container on the chain of parents of a ghost or of such an end, with its status and its own ranges
  in the working text (`Versions.working_place()`), as every node of the working version has them;
  its props stay the base document's. Ghosts' ranges, the ranges in props copied from the base
  document and the evidence of deleted edges are positions in the base revision.
- Edges compare by id. An edge only one document has is added or deleted when the other version's
  analysis looked at its source's code; otherwise it has its source's status. An edge with an end
  whose file's changes are unknown has no status.
- A file in `omittedBases` and a file one of whose versions has no syntax tree are the same in both
  versions' analyses (the working text stands in for the base), so the calls and imports into them
  compare as they are, and their nodes have no status. The result carries `changes-partial` for
  omitted bases.
- `meta.baseRevision` is set whenever the request compared, also when nothing changed.
- What a comparison of a changed file yields is kept between requests (`ComparisonCache`, at most
  5,000 files per engine session), keyed by the folder, both paths, the SHA-256 of both texts and
  both module names, without syntax trees: the file's comparison (its statuses, details, renames
  and the ids and details of its ghosts), its status as a whole, the base version's summary and
  the problems of its base text. Two equal texts are unchanged without being parsed. A request of
  the module graph or the call graph compares files anew only during its first
  `COMPARE_BUDGET_MS` (15 s, half the host's default timeout), and in any case during
  `COMPARE_SHARE_MS` (2 s) from the first changed file it takes that no request of the engine
  session took before. The request decides once per changed file, when it first needs the
  file's comparison, base summary or base module: a file whose comparison is not kept is left
  uncompared once both have passed, like a file in `omittedBases` (no status, its working
  version standing in for the base, counted in `changes-partial`); every other file the request
  takes whole, and the session remembers that a request took it. Repeated requests compare the
  files left uncompared: each takes at least one file that no earlier request took, and a
  request that finds no such file compares every file it needs. The request's own file
  (`params.source`) is always compared.
- `params.symbol` is looked up in the working text, then in the base (ADR 012): a ghost symbol
  gets the same views, focused on its ghost.

Per view:

- **Class anatomy:** the anatomy of both versions. A context card draws only the attributes the
  file uses, so both versions' cards draw the attributes either version draws. `StateCell.change`
  compares the cells by row and column: unchanged, modified (another access) or added; a cell only
  the base fills comes back deleted with the base's access, its row and column joined to the
  matrix.
- **Call graph:** the call graph of the base version around the same function, or around the
  ghost. Each graph then takes the hops the other took from a function both versions have and gets
  a node for each of the other's functions, so that every edge's status rests on a look at its
  source's code in both versions. Jedi is asked about working code only: a call of the base
  version takes the answer for the same call in the same function of the working version, and a
  call only the base has stays `type-resolution-skipped`.
- **Control flow:** the flowchart of both versions of the function. The pieces of code its nodes
  draw (the statements of a block node, a compound statement's header, a handler, a case, a jump)
  align as position-free digests with difflib. A node is unchanged when all its pieces align with
  equal ones, added when none has a counterpart, and modified otherwise; the entry compares the
  function's header. A node whose pieces all align with equal ones is modified all the same when
  one of them comes from a base node that another block holds and both blocks exist in both
  versions (owner decision of 2026-12-16, "A statement moved across the end of a block" below), an
  `else` block wherever its statement exists (owner decision of 2026-12-17).
  Deleted statements leave no node: the node after them gets `removedLines`, the number of base
  lines they had (the exit when they ended the function). An edge is added unless the base has a
  flow between the counterparts of its ends, and modified when that flow says something else (its
  branch, its confidence), the quoted text aside. A flow of the base that no working edge stands
  for comes back deleted when both its ends still exist: between the last working node that
  corresponds to its source and the first that corresponds to its target, unless the working
  version has a flow there (a removed `break` leaves its flow to the `return` after the loop
  deleted). A flow from or to a node whose code was deleted leaves with that code. A ghost
  function's flowchart is drawn from the base, deleted throughout; an added function's is added
  throughout.
- **Module graph:** the module graph of both versions. A module node takes the status of its
  whole file: added, deleted as a ghost, modified when a symbol of it changed, unchanged otherwise
  (with `formattingOnly` when its text changed). Import edges compare by id, their flags and
  whether and in which kind of cycle they are, not the cycle's index, which numbers the cycles of
  one version; an import only the base has is deleted when the working version read its module's
  imports, carries no `ImportEdgeProps.cycle` (it is in no cycle of the working version), and
  brings back the module it led to. A renamed file's module compares under its new name. A
  `base-syntax-error` is reported for every file whose imports either version read, so a deleted
  file whose base does not parse reports it too.

### Git access (D07)

The Git extension is acquired lazily, without `extensionDependencies`, and only
`src/changes/gitAccess.ts` touches it, through a read-only subset of its API: `show`,
`getObjectDetails` (since the integration of milestone 4, below), `getMergeBase`, `getConfig`
(read only), `diffBetween(ref1, ref2)`, the state groups (`indexChanges`, `workingTreeChanges`,
`untrackedChanges`, `mergeChanges`), `getRepository` and `toGitUri`. `getBranchBase` (it writes
`.git/config`), `setConfig`, `fetch`, `hashObject`, `status()`, `state.refs` and `diffWith` are
never called, and Hearback starts no git process.

The owner decided on 2026-12-03 to replace the plan's `diffWith(mergeBase)` with the lock-free
`diffBetween(mergeBase, HEAD)` plus the repository's state groups:

- Base HEAD reads the state groups (`diffWithHEAD` would compare with the index).
- Base mergeBase composes the commits' changes, `diffBetween(mergeBase, <HEAD commit>)`, with the
  same state groups, path by path and following renames. A file the commits added is added, and
  gone when the working tree deleted it. A file the commits renamed keeps their base path through a
  later edit, rename or deletion. A file the commits deleted or renamed away and the working tree
  created again is modified. Everything the working tree leaves alone keeps the commits' change.
- HEAD and the groups are read together before the first `await`, and the commit diff is that of
  the HEAD commit the groups belong to. It is cached per merge base and HEAD commit, so a status
  event costs no git process.
- The base chain for the main branch is the setting `hearback.diff.mainBranch`, the key
  `branch.<HEAD>.vscode-merge-base` (read only; VS Code's history provider writes it), then
  `origin/HEAD`, `origin/main`, `origin/master`, `main` and `master`; the first that has a merge
  base wins.
- Base texts come from `Repository.show` and are cached by revision and path; the working text
  comes from the document, and the engine computes the hunks.

### Refinements of the approved plan

Confirmed by the owner on 2026-12-06:

- **D07 details.** `diffBetween` gets the HEAD commit's SHA rather than the name `HEAD`, so that
  the commit diff and the groups describe the same HEAD. When it rejects, the tracker logs a
  warning and keeps its last snapshot, and the next change of the repository tries again; no
  `base-unavailable` is reported for it.
- **WP13 (milestone 2).** The merge base is resolved once per HEAD commit, branch and settings,
  and Refresh resolves it again. Lookups answer from the last snapshot and wait at most
  `LOOKUP_WAIT_MS` (1 s) for Git's first answer, then answer `pending`, so the views ask again on
  `ChangeTracker.onDidChange`. Files of nested repositories without a base (or not opened by the
  Git extension) go to `omittedBases`, and a single-file lookup there answers `notOpened`. Under
  mergeBase the base text decides what a conflicted file is, because the merge or rebase in
  progress may have another base. Bases are read `PARALLEL_READS` (8) at a time in a fixed order
  within the 16 MiB budget; once a text does not fit, the rest go to `omittedBases` unread; lookup,
  base reads and comparison take a cancellation token.
- **The digests** stand for `ast.dump(include_attributes=False)`, which the plan names: the same
  verdicts, without the version-dependent text and without recursion.
- **Line endings:** a change of CRLF to LF alone gives no hunk and no `formattingOnly`.
- **One flag at a time:** the details are tried in the order docstring, imports, members; a
  symbol whose trees differ in more than one way has none. `importsReorderedOnly` needs the import
  statements at the same places; `membersReorderedOnly` applies to modules as well as classes.
  `changedDescendants` counts at any depth.
- **Renames** follow the parent's rename, so the members and attributes of a renamed class follow
  it, and need the same kind as well as the same parent.
- **A file without a tree on one side** gets no status, like an omitted file, and the working text
  stands in for the base in the other files' analyses; the plan does not say.
- **Statuses of nodes that are not symbols** (attributes, placeholders, external packages,
  exception classes) come from comparing the two documents by id, and an edge's status from both
  analyses having looked at its source; edges into files with unknown changes have none. The plan
  says only that edges are compared by id.
- **Context cards and hops:** both versions' context cards draw the same attributes, and both call
  graphs take each other's hops, so that a status never comes from one version's search alone.
- **Jedi on the base version:** a base call takes the working call's answer; one only the base has
  is `type-resolution-skipped`.
- **Control flow:** the plan's "align statements with difflib" aligns the pieces of code of every
  node (headers, handlers and cases included); deleted statements become `removedLines` on the
  node after them rather than nodes of their own; edges ignore the quoted text (an exception type, a
  pattern), which formatting changes; a ghost function is drawn deleted from the base.
- **Module graph:** a module is modified when any symbol of its file is (its own part or a
  descendant), unchanged with `formattingOnly` when only its text changed; a deleted import brings
  back the module it led to.
- **Ghosts' props** have their ranges in the base revision and the ids they name mapped, not only
  the node's own ranges.

### Refinements of the review of milestone 4

Confirmed by the owner on 2026-12-06:

- **Anchored hunks.** The plan says "Hunks come from difflib". Above `MATCH_LIMIT` the lines that
  occur once on each side anchor the comparison first, and a gap that is still too large is one
  hunk; 20,000 lines with every other one changed take 0.08 s instead of 19 s. Below the limit
  the hunks are difflib's, as before.
- **Comparisons kept between requests and a budget for new ones.** This amends
  [ADR 012](012-contract-v2-and-analysis-requests.md) (D04, "requests are stateless"): the result of
  a compared module or call graph depends on the comparisons the engine session kept and the files
  its earlier requests took. The plan keeps no state for the comparison. Without it, a module
  graph of 500 changed files of 7 KB took 33 s on every request (the source cache holds 64 parsed
  files), and 2,000 files passed the host's timeout on every refresh, so the host killed the
  engine each time. With the session's records, the same module graph answers in 0.03 to 0.4 s
  once compared; the first requests compare anew for at most 15 s each and report the rest as
  `changes-partial` (the plan's code for bases the host left out), so 500 such files need three
  requests. A call graph still loads the base version of every candidate caller's module per
  request, about twice the plain view's cost.
- **Every request makes progress past the budget.** The review of the fix round found that the
  working call graph, which no cache keeps, could use up the 15 s before the first comparison: an
  incoming call graph over a common method name in 1,000 files of 7 KB takes 27 s cold and 17 s
  warm without a base. Then no request ever compared a file, not even the focus's, and every
  refresh reported `changes-partial`. Now the request's own file is compared whatever the budget,
  and the budget is spent only when both `COMPARE_BUDGET_MS` since the request started and
  `COMPARE_SHARE_MS` since its share started have passed. The share starts at the first changed
  file without a kept comparison that the request takes and that no request of the engine
  session took before (`FileRecord.taken`). So every request that reaches such a file takes at
  least one, also when its own work used up the budget; it compares the files it takes whose
  comparison it needs, and the comparisons it finishes are kept also when the host cancels it at
  its timeout. Once the session has taken every changed file a request reaches, no share starts,
  that request compares every file it needs, and repeated requests end without
  `changes-partial`. With every file changed, that call graph compared all of them in six
  requests. Each changed file is decided once per request, when the request first needs
  anything of its base version (before, a file whose summary the request had used could still be
  left uncompared for its comparison, and a base module loaded before the decision kept the base
  text). The cost: with its focus compared, such a request builds the base version's call graph
  as well, as every compared call graph does, and took 30 to 37 s instead of 17 s, beyond the
  host's default timeout of 30 s (before, it answered in 17 s with no change information). The
  budget bounds only the comparing of files, not the base version's view. Decided by the owner on
  2026-12-06: a compared call graph whose plain view takes more than about half of
  `hearback.engine.timeoutMs` may pass the timeout; this is accepted for 0.1.0, users of such
  workspaces raise `hearback.engine.timeoutMs`, and WP27 makes the base version's view cheaper.
  The integration of milestone 4 corrected the first version of this rule, which started the
  share at the first file a request took without a kept comparison. A changed file that the base
  view only loads and never compares (a re-exporting `pkg/__init__.py`, a candidate caller that
  does not call the focus) then had no kept comparison in any request, started the share at the
  same point each time, and the files after it were never compared: an outgoing call graph from
  a function that calls 800 functions in changed files, behind a changed re-exporting package,
  kept 434 of its 801 functions modified and the rest without status in every request; with the
  correction it had 472, 640, 769 and 801 in successive requests, then no `changes-partial`
  (measured by the review with the real budget and share). The trade-off: a request that
  reaches no file the session never took starts no share, so it takes every file it reaches and
  compares anew, without a limit, those that earlier requests took without comparing them.
- **Copies under `diff.renames=copies`** are a logged limit of D07's `diffBetween`, read through
  the allowed `getConfig`; the review asked for `changes-partial`, which needs a way in the
  contract to say that unknown files may have changed (see Consequences). Decided by the owner on
  2026-12-06: a copied file shows no change; this stays a logged limit for 0.1.0 that the README
  documents (WP28), without a contract change.
- **The end of a deleted edge** that still exists has its ranges in the working text, not the
  base revision's (`Range.revision` stays on ghosts and base-only evidence, as the schema says);
  its props remain the base document's view of it, with their ranges in the base revision.
- **Cycles of deleted import edges:** a deleted edge carries no `ImportEdgeProps.cycle`, and the
  cycle's index plays no part when edges compare; its kind does.
- **Base syntax errors in the module graph** come from the files either version read, so that a
  deleted file whose base does not parse is reported.
- **Deleted flows in the control flow.** The plan compares edges by id; a flowchart's ids are
  paths that follow the code, so a flow of the base comes back deleted between the working nodes
  that correspond to its ends (the last for its source, the first for its target), when both
  still exist and no working edge stands for it. Before, only a ghost function had deleted edges.
- **One id, two kinds of node.** The integration review of milestone 4 found that a deleted
  module that another file still imports vanished from the compared module graph: the import now
  finds an external package with the same id (`py:utils`), the merge took the two for one node,
  and the external was `modified`, its import `unchanged`, the module's own imports gone, and with
  package boxes the external framed the deleted package's modules. Nodes of the two versions with
  one id but different kinds are different nodes now: the working node is compared as if the base
  lacked it (an external or a namespace package is added; a module takes its file's status), and
  the base node comes back under its id with the suffix `~<kind>` (`py:utils~module`,
  `py:utils~external`), which no `~<path>` suffix of ADR 013 ends with, as a ghost with its edges
  and as the parent of its ghost members. So the import of the deleted module is deleted and the
  import of the external is added. The same holds for a new module that takes an external
  package's name, for a package whose `__init__.py` was deleted (a namespace package now) and for
  an attribute replaced by a property of its name (`py:a.A.size~attribute`). The rule's limit: a
  pair is kept apart only when the base node is deleted, so a node kept apart is always a ghost
  with the base's ranges. A symbol whose kind changed but that its file still has, a method that
  became a property or a function replaced by a class of its name, is one symbol that the change
  detection finds `modified`, as `diff/compare` has it, so it stays one node and the calls to it
  compare as one edge; a first version of this rule had kept it apart too, which drew such a
  member twice and split its calls into an added and a deleted edge.
- **The container of a ghost.** A node that still exists joined a compared document only as the end
  of a deleted edge, so a ghost whose container the working document does not draw lost its parent:
  in the class anatomy, which draws no functions, the deleted method of a class replaced by a
  function of its name was a box of its own beside the file's cards. Such a container now joins as
  well, with its symbol's status and its working range (the class `py:m.Helper`, `modified`, at
  `def Helper()`, holding the ghost `py:m.Helper.run`), as `diff/compare` lists the method under
  `py:m.Helper`. It is not kept apart as a deleted class: its symbol still exists, so by the rule
  above it stays one node, and the call graph, which draws the new function, nests the ghost method
  in the function's node, as `diff/compare` does. The containers of a node that joins as the end of
  a deleted edge join the same way: when a class stopped inheriting from `Y`, whose base class `X`
  assigns the attribute `a` that the class read, the read's end `py:b.X.a` still exists (see the
  next bullet), and the card `py:b.X` holds it instead of leaving it a box of its own, although no
  deleted edge leads to that card: the working version never looks at `Y`'s inheritance from `X`.
- **The attributes of a card the working version no longer draws.** A context card draws only the
  attributes the file uses, so whether an attribute that the working document lacks still exists
  is for its class in the working version to say. When the working version drew no card at all (a
  class that stopped inheriting from the card's class), the merge took the attribute for one of a
  file class, which draws every attribute it has, and drew it deleted although its file was
  unchanged and still assigned it. The base document's card now stands in: its class in the
  working version, found in its file's working path (a renamed file too), still assigns the
  attribute, so it is the unchanged end of the deleted read, and only the inheritance and the read
  are deleted.
- **Changes first at the cap.** `graph.truncate()` kept the focus's nodes and then document
  order, and the merge appends the ghosts, so a compared document cut at its safety cap
  (10 × `maxNodes`) lost its deleted nodes first, and only `graph-truncated` was reported: 620
  modules and 60 deleted files at `maxNodes` 50 kept 500 unchanged modules, and a class of 560
  methods lost its three deleted ones. A compared call graph and module graph now keep the
  focus, then every added, modified and deleted node in document order (with its parents), then
  the rest as before; among edges of the same rank the changed ones go first. A compared class
  anatomy keeps the focus, then the changes on the focus's card (the nodes whose chain of parents
  reaches the focus's class, its ghost members among them), then the rest of the card in the
  order a document without a base keeps it, then the file's other changes and the rest: a first
  version put every change of the file before the card, so a file with more added methods in
  another class than the cap leaves room for showed none of the focused class's unchanged
  members (an unchanged class of 300 methods beside a new one of 600 kept 0 of its own at
  `maxNodes` 50, and keeps all 300 now). Only more changes than the cap are cut. The control flow
  keeps its entry and exits first, as before.
- **`renamedFrom` in the document's namespace.** In a class anatomy or call graph, the ids of a
  file that imports cannot reach carry its `~<path>` suffix (ADR 013), and now so does the old id
  that `ChangeDetail.renamedFrom` names (a rename stays in its file); `diff/compare`, whose ids
  have no suffix, names the plain id. The page's change note drops the suffix before it takes the
  name, which before read "renamed from py" for such an id.
- **A base that needs a newer Python** stays `newer-syntax` with its args, because selecting a
  newer interpreter is the remedy, and carries the revision on its range like
  `base-syntax-error`; but its text, the engine's message and the host's and the page's
  localized texts, speaks of the base version ("The base version uses type aliases (PEP 695),
  which needs Python 3.12; the engine runs Python 3.10.20, so its changes cannot be shown"). Before,
  it read "This file uses …", over a working file that parses and is drawn. The schema's text of
  `newer-syntax` says so; `base-syntax-error` keeps its meaning, a base that does not parse.
- **An unchanged source in the single-file requests.** `python/controlFlow` and `diff/compare`
  take only `params.base`; their workspace is a `WorkspaceRoot` without `baseRevision`. For a
  source that Git reports as unchanged (`ChangeTracker.baseFor()` answers `unchanged` with the
  revision and no text), the host (WP16) sends `base: {revision, text}` with the text it sends as
  `source.text`, or the saved text: two equal texts are unchanged without a second parse, and the
  document carries `meta.baseRevision`. Without it, the control flow of that file had no
  statuses and no base revision while its class anatomy and call graph, compared through
  `WorkspaceFiles.baseRevision`, had both, so the changes-only filter and the legend behaved
  differently between the views of one panel. The contract does not change.
- **The size of a base before its text.** `readBases()` estimated a base's size from the working
  tree, so a deleted or renamed file was always read through `Repository.show()`, which runs
  `git show --textconv` and buffers the whole blob in the extension host, and only then compared
  with the engine's 1 MiB limit; a text too large to decode failed and was read again on every
  comparison. Now such a file asks `getObjectDetails(revision, path)` (`git ls-tree -l`, read
  only) for its blob's size first, also in a single-file lookup, and an oversized blob is
  remembered unread. A read that failed is not repeated for `FAILED_READ_MS` (30 s). The allowed
  API of WP13 and D07 gains `getObjectDetails`.

### The entry of a renamed function

Decided by the owner on 2026-12-15 (D-M5-1, the shown function deleted or renamed; the panel's
side is in [ADR 017](017-host-integration.md), History): a control flow's entry node carries
`ChangeDetail.renamedFrom` when the comparison paired its function with a base function of
another name, as the function's node does in the call graph and the class anatomy.

How the engine carries it out, confirmed by the owner on 2026-12-15: the pairing follows the
rename rules above, the parent's rename included. The value is the base id of the function in the
working namespace (a renamed file's module prefix mapped), not an id with `@entry`, so the page's
change note reads "renamed from <name>". The entry keeps its own status: modified when its header
names the new name, unchanged for a method that only its class's rename moved. A function renamed
back to its base name is the base's own again and carries none; an unrelated function new at a
deleted one's place is added without one. The schema's text of `renamedFrom` says so
([ADR 012](012-contract-v2-and-analysis-requests.md)); tests in `engine/tests/test_changes.py`.

### The engine's speed-up (milestone 7)

Confirmed by the owner on 2026-12-16:

- **Base modules kept between requests.** While the user edits a file, its base does not change, so
  the engine keeps the module of each base text with the digests and own lines of its symbols
  between requests (`BaseModules`, an LRU map of at most 32 modules and 1 Mi code points of base
  text), keyed by everything they depend on: the folder, the base path, the module name, the SHA-256
  of the base text and the engine version. A request with a new working text builds and digests only
  that text. Whatever the engine keeps of a working text (its parse in the parse cache, its summary
  in the workspace index, Jedi's answers for its calls, a compared view's `FileRecord`) is keyed by
  or checked against the text's SHA-256, so every edit misses it and is parsed, built and digested
  anew; `BaseModules` keeps only what it derives from base texts. Only base texts with a syntax tree
  are kept, and an entry is stored only once its module is complete; its digests fill on demand,
  each once it is complete, so a cancelled request leaves no partial entry. An entry holds the
  base's parse with its module, digests and own lines. Measured with `tracemalloc` after
  `diff/compare` requests, that is 52 bytes per code point of the text on 3.10 and 64 on 3.15 for
  the 1,000-line perf fixture, 20 to 32 and 26 to 39 for standard library files, and 106 and 145 for
  1,000 lines of dense arithmetic code; the module, digests and lines add 3 to 13 bytes to the
  parse. A full map thus holds about 52 MiB on 3.10 and 64 MiB on 3.15 of code like the fixture's,
  and about 106 and 145 MiB of dense arithmetic code, beside the parse cache. In a real engine
  process, 32 dense bases of 32,700 code points each, compared with small working texts, raised the
  RSS by 103 MiB on 3.10 and 151 MiB on 3.15. Compared with edited copies of themselves, whose
  parses the parse cache holds under its own budget, they raised it by 202 and 299 MiB, of which
  about 178 and 264 MiB stayed once the parse cache had let the working texts go: the map's own 103
  and 151 MiB, and about 75 and 113 MiB that the allocator keeps for later requests. The budget is
  1 Mi code points rather than the 2 Mi it started with, at which a full map of code like the
  fixture's would take more than 100 MiB, and of dense code about 210 to 290 MiB. The parse cache
  shares an entry's parse while it keeps the same text; once it has let the text go, the next
  request parses it again and both hold a parse of it. Unlike the comparisons kept between requests
  (refinements of the review of milestone 4), the map changes no result: a request's result equals
  that of an engine session that never saw the base (`test_changes.py`). With this block, D06's
  paragraph above says that the digests of base texts outlive a request.

### A None in a list of the tree

A gap of the digests, closed on 2026-12-16 before the first release. From the first `diff/compare`
(WP10) until then, the walks behind the digests of a symbol's own part (`own_digest()`) and of the
control flow's headers and statements (`node_digest()`) took None for "no docstring to leave out"
and so left out every None in a list of the syntax tree: `kw_defaults` holds one for each
keyword-only parameter without a default, a dict's `keys` one for each `**`. An edit that only
moved such a None, as from `def f(*, a=1, b)` to `def f(*, a, b=1)` or from `{**a, 'k': b}` to
`{'k': a, **b}`, compared as unchanged with `formattingOnly` in `diff/compare` and every compared
view, and the control flow drew its node unchanged, although D06 counts it as modified. The walks
now mark "nothing to leave out" with a sentinel of their own and write a None in a list like any
other value, as `ast.dump(include_attributes=False)` does; a None outside a list (a bare `return`,
`except:`, a slice without a bound) was always written. The fix brings the code in line with D06
and changes no decision. No snapshot or shared example changed, as no fixture holds such a None.
`test_a_none_in_a_list_of_the_tree_is_part_of_the_digest` in `engine/tests/test_changes.py` covers
both examples in `diff/compare` and in the control flow.

### A statement moved across the end of a block

Decided by the owner on 2026-12-16, before the first release: the narrow form of option (a) below.
On 2026-12-17, also before the first release, the owner closed the limit that this form left for
`else` blocks: an `else` block exists wherever its statement does ("`else` blocks" below).

- **The limit.** From WP10 until 2026-12-16, the control flow's rules above compared the pieces of
  code a node draws and the flows between counterparts, not the block that holds a node. A statement
  moved across the end of a block could then be drawn with every node and edge unchanged, while
  `diff/compare` marked the function modified:
  - At the end of a `with` block (`async with` too), the moved statement keeps its pieces and its
    flows, as the block's end leads on to it either way. That holds for a `return`, `raise`,
    `break` or `continue`, a compound statement (a nested `with` too) and a simple statement after
    a compound one, moved into the `with` block before it or out of it: a `return b()` moved into
    `with m:` now runs while the context manager is held, and a `return` or `break` there is
    skipped when the manager swallows an exception. The flowchart draws a `with` block's
    statements after its node, not inside it, so both versions also look alike.
  - At the end of a `finally` block, a `return`, or a `break` or `continue` of the loop around
    it, discards an exception on its way through the block (from the `try` body, a handler or the
    `else` block), whether the `try` has handlers or not. The base's flow from the block to the
    exceptional exit is lost, but a deleted flow is drawn only between nodes that still exist,
    and the exceptional exit appears only when an edge reaches it, so the move showed only when
    something else in the function still reached the exceptional exit.
  - Found while implementing the rule: a simple statement moved into the block before it (an
    `if`, a loop, a `with` or a `finally` block), where it joins the block's last run of simple
    statements while the statements after it stay outside. The run's node takes the counterpart
    of its first statement, and the flows join the same nodes as before.
  - Found after the rule was first written: a statement moved out of an `else` block that holds an
    `if` besides it, so that the `if` is left alone in the block and turns into an `elif`, or moved
    into an `else` block that holds an `elif` alone, which turns the `elif` into an `if` beside it.
    The rule's first form put an `elif` in no block, so that `else` block held no statement in one
    of the versions, and such a move was drawn unchanged unless it changed an edge.
- **The options** were (a) to mark an aligned node modified when the block that holds it differs
  from its base node's, for every node or only where both blocks exist in both versions; (b) to
  draw the exceptional exit deleted when a deleted flow of the base reaches it and no edge of the
  working version does, which shows the `finally` cases only; (c) to keep the limit.
- **The rule** (`_Alignment.moved()` in `python_analysis/control_flow.py`): a node whose pieces
  all align with equal ones is modified when one of its pieces comes from a base node that
  another block holds, and both blocks exist in both versions. Every piece counts, not only the
  node's first, for the run of simple statements above.
- **The block that holds a node** is the statement list it sits in, named by the node that opens the
  list and by the list's name (`_block()`): the function and `body` for the function's own
  statements; a compound statement (`if`, `elif`, a loop, `with`, `try`) and `body` or `orelse` (its
  `else` block) for the statements of its blocks; a handler, a case or a `finally` node for the
  statements of its own block. An `elif` is, as Python parses it, the only statement of the `else`
  block of the link before it. So `body/2/orelse/1` sits in the `orelse` of the statement `body/2`,
  `body/3/handler1/0` in the block of the handler `body/3/handler1`, `body/2/elif1/body/0` in the
  `body` of the `elif` `body/2/elif1`, and `body/2/elif2` in the `orelse` of `body/2/elif1`. The
  entry, the exits and the handler, case and `finally` nodes sit in no block; the other rules cover
  them. A block node of the flowchart, a run of simple statements, sits in the block of its
  statements.
- **The same block** in both versions: a working block and a base block are the same when the base
  block's opener is the counterpart of the working block's opener (the function's counterpart is
  the function) and their names agree. An opener's counterpart follows the alignment of its
  header, so a handler, case or `elif` inserted before others shifts their indexes but not the
  blocks that hold their statements.
- **Both blocks exist in both versions** when the working block's opener has a counterpart that
  opens a block of that name in the base, and the base block's opener corresponds to a working node
  that opens a block of that name. A statement opens each of its blocks that holds statements, and
  its `else` block also when it holds none (below). Code wrapped in a new block, or taken out of a
  removed one, fails this test and stays drawn as before: unchanged, beside the added or deleted
  compound node, its edges and the removed lines that show the change.
- **`else` blocks** (owner decision of 2026-12-17, `_blocks()`): an `else` block has no node of its
  own, so no added or deleted node could show an `else:` that only one version writes. A version's
  blocks therefore include the `else` block (`orelse`) of each of its `if`, `elif`, `for`,
  `async for`, `while` and `try` statements (`try*` too, and a `try` without handlers, which Python
  gives an `else` block only together with a handler), whether the block holds statements or not.
  The `else` blocks of a working statement and its counterpart thus exist in both versions exactly
  when both are such statements, also where difflib pairs a header with a removed one of another of
  these kinds (a `while` in place of a `for`). A `with` or `match` statement, a handler, a case and
  a simple statement have none, so code taken out of the `else` block of an `if` that a `with`
  replaced, or put into the `else` block of an `if` that took a simple statement's place, stays
  unchanged beside the modified header; the `else` block of a new or removed statement is new or
  removed with it. In an `elif` chain every link is such a statement: the k-th `elif` sits in the
  `else` block of the link before it, which exists wherever that link does, so an `elif` turned into
  an `if` beside it leaves that block and an `if` joined into an `elif` enters it, after the first
  link as after several, while its own blocks and the links after it keep theirs. A loop's `else`
  block runs when the loop is exhausted (`loopElse`, never after a `break`) and a `try`'s when its
  body ends without an exception, outside the handlers: code moved between such a block and the code
  after the statement changes edges where the flows differ (a loop's `loopDone` turns into
  `loopElse`, a `break` or the end of a handler leads elsewhere) and keeps them where they agree
  (after handlers that never end normally in a `try` without a `finally` block, or after a
  `while True` loop without a `break`, whose `else` block never runs); the moved nodes show either
  way. In a `try` with a `finally` block the moved statements pass that block, as below for a `try`
  body, so difflib inserts and deletes them or the block.
- **What the rule may mark.** It looks at blocks, not at what a run does, so a move that changes
  nothing a run does shows as well: a `continue` moved into the `with` block that ends a loop body,
  a `return` moved into the `else` block of a loop without a `break`, code moved into or out of an
  `else:` that only one version writes, after a jump. A move between two blocks of the same compound
  statement (from an `if` body to its `else` block) shows by the moved node too. Where difflib pairs
  a statement with an equal one of another block (one of two equal statements deleted in one block
  while the other stays in another), the one that stays can show as modified; the edges compare by
  the same pairs. Where difflib pairs equal headers one level off, as it can when the new or removed
  statement opens the body of a statement with the same header (a new `try` at the start of a `try`
  body), that statement is drawn added, or its line removed, instead of the new or removed one, and
  no code beside the wrapped code is marked, as that statement has no counterpart; code that the
  new statement's `else` block holds, or that the removed one's held, shows as modified, as that
  block counts as the `else` block of the statement around it. Whether difflib does so depends on
  the code around them: a statement before the statements around the new or removed one can
  prevent it. Where that statement opens in turn the body of another one with that header and
  difflib pairs them alike (nested `try` statements, nested `while True` loops, nested `if`, `for`
  or `with` statements), the outermost of them is drawn added, or its line removed, and the code
  that stays in each of them but the outermost, after the statement it holds in its body and in its
  `else` block, shows as modified, as does code taken out of the removed statement where it joins a
  run of simple statements with that code. Where difflib pairs a compound statement's header with a
  removed one of another kind at the same place (a `with` replaced by an `if`), the new compound
  node is modified, not added, and its blocks count as the removed one's, so code taken out of it or
  wrapped into it shows as modified. Statements moved into a `try` body or its `else` block past its
  handlers or its `finally` block, or out of them, trade places with the pieces they pass, and
  difflib keeps the longer of the two runs, on a tie the one that comes first in the base. Where it
  keeps the moved statements (three past a handler or a `finally` block of one statement), it
  inserts and deletes the handlers or the `finally` block instead, and the moved statements show as
  modified.
- **What stays as before:** code wrapped in a new block or taken out of a removed one, the `else`
  block of a new or removed statement included (apart from equal headers paired one level off,
  above), reformatted code (among it an `elif` written as an `else` block that holds an `if` alone,
  which Python parses alike), every function compared with itself, and a statement moved into a
  `try` body or its `else` block past its handlers or its `finally` block, or out of them, where
  difflib keeps those in place (as it does for one simple statement): the order of the pieces
  changes, so the statement is inserted at its new place, as a node of its own or into the run it
  joins, and deleted at its old place.
- **The limit of `else` blocks, closed on 2026-12-17.** With the decision of 2026-12-16 alone, an
  `else` block existed only where it held statements: one added to or removed from an `if`, an
  `elif`, a loop or a `try` that both versions have was a new or removed block, so the statements
  moved into or out of it were not marked, and no added or deleted node showed it either. An `elif`
  turned into an `if` beside it, or an `if` joined into an `elif`, removes or adds such a block, the
  `else` block that holds the `elif`. Where the moved statements kept their pieces and their flows,
  the flowchart drew every node and edge unchanged while `diff/compare` marked the function
  modified. They kept them after an `if` and the `elif`s before the moved code when none of their
  bodies ends normally (a `return`, `raise`, `break` or `continue` on every path, also of a nested
  statement such as a `with` block or a nested `if` that returns on both branches, or an endless
  loop), as in the refactor of an unnecessary `else` or `elif` after a jump (ruff's RET505), after
  the handlers of a `try` without a `finally` block when none of them ends normally, and after an
  endless `while` loop (`while True`) without a `break`, whose `else` block never runs; unless a
  moved statement joined or left a run of simple statements after the statement, which added an
  edge. Elsewhere edges or nodes showed the move: the end of a body or a handler, or a `break`,
  leads elsewhere, a loop's `loopDone` turns into `loopElse`, and in a `try` with a `finally` block
  the moved statements pass that block, so difflib inserts and deletes them or the block. The
  options of 2026-12-17 were to keep the limit for 0.1.0, or to count an `else` block as existing in
  both versions wherever its statement exists in both. The owner chose the second, with the rule
  above; in those cases the moved statements are now modified, and no case of the limit remains.
- **Tests.** No snapshot or shared example changed with either decision, as no fixture moves a
  statement between blocks or adds or removes an `else` block. `engine/tests/test_changes.py` covers
  each case above on 3.10 and 3.15: the moves
  (`test_a_statement_moved_across_the_end_of_a_block_is_modified`), wrapping and unwrapping
  (`test_code_wrapped_in_a_new_block_or_taken_out_of_a_removed_one_stays_as_before`,
  `test_code_wrapped_in_a_new_statement_or_taken_out_of_a_removed_one_is_not_marked`), `else` blocks
  added and removed after a jump, by an `elif` turned into an `if` and back among them
  (`test_code_moved_into_or_out_of_an_else_block_after_a_jump_is_modified`,
  `test_code_moved_into_or_out_of_the_else_block_of_a_try_star_is_modified` from 3.11 on) and
  elsewhere (`test_code_moved_into_or_out_of_an_else_block_shows_by_its_node_and_its_edges`,
  `test_an_elif_split_into_an_if_or_joined_from_one_shows_by_its_node_and_its_edges`), the
  statements that have an `else` block
  (`test_an_else_block_exists_where_both_versions_have_a_statement_that_may_have_one`), moves past
  the handlers or the `finally` block of a `try`, one statement and three
  (`test_a_statement_moved_past_the_handlers_of_a_try_is_inserted_and_deleted`,
  `test_statements_moved_into_the_else_block_of_a_try_pass_its_finally_block`), equal statements of
  two blocks (`test_a_statement_paired_with_an_equal_one_of_another_block_can_show_as_modified`),
  equal headers paired one level off, nested and around one statement
  (`test_equal_headers_paired_one_level_off_can_mark_the_code_beside_wrapped_code`,
  `test_equal_headers_paired_one_level_off_depend_on_the_code_around_them`), replaced headers
  (`test_a_compound_header_replaced_by_one_of_another_kind_keeps_its_blocks`), shifted handlers,
  cases and `elif`s (`test_a_handler_case_or_elif_inserted_before_others_moves_no_statement`),
  reformatted blocks, `else` blocks and `elif` chains (`test_reformatted_blocks_stay_unchanged`) and
  every flowchart compared with itself (`test_every_flowchart_compared_with_itself_is_unchanged`).

## Consequences

- Reformatting (P1-042) leaves every symbol unchanged, with `formattingOnly` where its own lines
  changed; a docstring edit is modified with `docstringOnly`; and an added or removed call is an
  added or deleted edge in the class anatomy and the call graph (P1-045). `diff/compare` and every
  view report the scenario of P1-157 (edit `_send`, delete `_log_retry`, reformat `get`) and never
  an attribution (P1-047); `test/changes/scenario.test.ts` shows it end to end (WP26).
- Black-style reformatting that removes `u` prefixes or re-indents a docstring is modified
  (`docstringOnly` for the docstring), because the trees differ.
- A compared view builds both versions, so it costs about twice as much as the plain view on its
  first comparison; the workspace index keeps the working version's summaries, and the session
  keeps the base version's summaries, the comparisons of changed files and `diff/compare`'s
  modules and digests of base texts (`BaseModules`). A large change set shows `changes-partial` on
  the first requests until the engine has compared every file.
- A call that moves to another line of the same function keeps its edge, which compares as
  unchanged; the move shows in the hunks and in the function's own status.
- The Git extension's `show()` runs the repository's configured textconv drivers
  (`git show --textconv`); that is the Git extension's process in a trusted workspace, and Git is
  unavailable in Restricted Mode.
- With `git.untrackedChanges` set to `hidden`, untracked files are in no group and show no change;
  above `git.statusLimit` the groups are incomplete. Neither is detected in 0.1.0.
- With `diff.renames` set to `copies` (or `copy`), git reports a file copied on the branch as C,
  which `diffBetween` filters out (`--diff-filter=ADMR`): the copy is in neither the commits'
  changes nor the state groups and shows no change against the merge base, which lacks it. The
  tracker reads `diff.renames` with `getConfig` once per merge base and HEAD commit and logs a
  warning (`hidesCopies()`); `getConfig` reads the repository's own configuration only (`git
config --local`), so a global setting goes unnoticed. The views show no `changes-partial` for
  it, because the contract has no way to say "unknown files"; the owner decided on 2026-12-06 to
  keep this a logged limit for 0.1.0, documented in the README (WP28).
- None of Hearback's calls writes `.git/index` any more: the 'changes' label touches a file
  without changing it and checks that a snapshot against the merge base leaves `.git/index` alone
  (`test/changes/mergeBase.test.ts`), and the end-to-end no-writes proof (WP26,
  `test/changes/noWrites.test.ts`, P1-010) includes it under HEAD and under the merge base.

## Alternatives considered

- **Apply spec 7.2's ledger rule to the views** (docstring-only edits and reordered imports or
  members stay unchanged): kept as flags for Phase 3 instead (D06).
- **Modified when a hunk overlaps and the tree differs, or hunk overlap alone:** reformatting would
  mark every overlapping symbol, against spec 5.4.
- **Comparing `ast.dump` strings, or `ast.compare()`:** the strings differ between Python versions,
  and `ast.compare()` needs 3.14.
- **`diffWith(mergeBase)`**, as the plan had it: it rewrites `.git/index`. **Parsing `git diff`
  output:** Hearback would start git itself and see only files on disk. **`extensionDependencies`
  on `vscode.git`:** it would disable Hearback in Restricted Mode.
- **`base-unavailable` when `diffBetween` fails:** a transient failure would replace the last good
  snapshot by an error; the log names it, and the next change tries again.
- **Asking Jedi about the base version's code:** Jedi reads the working tree from disk, so its
  answers would describe the wrong version.
- **Comparing each view's document only with the base document, without the exchange of hops and
  context attributes:** an attribute that the file starts to use, or a call reached only by the
  other version's hops, would count as added or deleted.
- **Ghost nodes for deleted statements in the control flow:** they would need positions in a graph
  whose ids are paths in the working function; `removedLines` marks the place instead.
