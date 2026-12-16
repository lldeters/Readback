# ADR 013: Python analysis model

- Status: Accepted
- Date: 2026-11-19

## Context

Phase 1 builds five Python views (spec 6.1) on one engine. They need the same building blocks:
positions in the editor's units, files read without hanging on hostile input, parsing that never
fails a request, a cache, and node ids that match between views and between the base and the
working version of a file.

- Spec 5.2: the engine only parses; it caches by (file path, content hash, engine version); long
  analyses can be cancelled; a syntax error keeps the last valid graph; syntax newer than the
  interpreter gets a clear message.
- Spec 5.3 and P1-030: ids are stable, for example `py:shop.orders.OrderService.place_order`, and
  do not depend on positions. Targets that cannot be resolved get explicit placeholder nodes.
- Spec 5.4: base and working version are matched by id; in a multi-root workspace every folder is
  handled separately.
- Spec 6.1.3 and D05: call targets are resolved in a fixed order, local scopes first.
- D22: a definition's range starts at its first decorator; its name is the navigation target.
- D04 and D21: requests are stateless, the host sends the file list (at most 5,000 files per
  folder) and the texts of dirty documents, and workspace-wide work runs in index batches. (The
  comparisons that an engine session keeps make compared views an exception since milestone 4:
  [ADR 016](016-change-detection.md) amends ADR 012 there.)

What CPython gives: `ast` columns are UTF-8 byte offsets, `SyntaxError` columns are 1-based code
points, and VS Code counts UTF-16 code units ([ADR 006](006-graph-schema.md)). `str.splitlines()`
splits at more characters than the tokenizer does. `__qualname__` contains `<locals>`. Since 3.8,
a definition's `lineno` points at `def` or `class`, not at its first decorator. The parser
normalizes identifiers (NFKC). `importlib` resolves relative imports from `__package__`.
`sys.stdlib_module_names` (3.10 and later) names the standard library.

A workspace can hold hostile files: a FIFO, `/dev/zero`, a symlink to either, or a Windows device
name would block or flood a naive reader (D15).

## Decision

### Positions

`python_analysis/positions.py` keeps a `LineIndex` per text. Lines end at CRLF, CR or LF only, as
in CPython's tokenizer and in VS Code; form feed, U+001C to U+001E, U+0085, U+2028 and U+2029 do
not end a line. A leading byte order mark is not part of the text, and positions count from the
character after it. The index converts the UTF-8 byte columns of `ast` (with an ASCII fast path)
and the code point columns of `SyntaxError`, `tokenize` and Jedi to zero-based UTF-16 positions,
and clamps positions outside the text to it.

### Reading files

`workspace.py` reads a file only after `os.stat()` reports a regular file (symlinks followed) of at
most 1 MiB. It opens the file read-only with `O_NONBLOCK`, `O_NOCTTY` and `O_BINARY` where the
platform has them, checks the open descriptor again with `os.fstat()`, reads at most 1 MiB + 1
bytes and decodes them in their PEP 263 encoding (`tokenize.detect_encoding`). Failures become
`file-too-large` (`size`, `limit`) or `file-unreadable` with a reason (`notRegular`, `notFound`,
`accessDenied`, `decodeFailed`, `readFailed`), with `Diagnostic.file` set. The 1 MiB limit applies
to the texts the host sends as well, measured in UTF-8 bytes. The engine never writes.

A request's `Workspace` takes the source file's text first, then the overlays of dirty documents,
then the disk. A null `SourceFile.text` marks a file deleted in the working tree. A dirty document
above the limit is withheld (`WorkspaceFiles.withheld`,
[ADR 012](012-contract-v2-and-analysis-requests.md)): it stays in `Workspace.paths` and loads as
`file-too-large` with the host's size, without opening the file, as a saved file above the limit
does. A view reports the problem of each other workspace file whose text it needed, once per file
with `Diagnostic.file`, and resolves the names that such a module may define as
`module-unavailable`.

### Parsing

`python_analysis/source.py` runs `ast.parse()` under `warnings.catch_warnings()` and never raises
for bad input: a `SyntaxError`, a `ValueError` (a NUL character on 3.10, lone surrogates), a
`MemoryError`, a `RecursionError` and any other exception of the parser (3.11.17 raised
`SystemError` on one nesting of f-strings) become a problem with a UTF-16 range. It reports
`syntax-error` (`args.detail` is CPython's English message), or `base-syntax-error` with
`Range.revision` for a base version. `ast.parse()` builds only the tree (`compile()` with
`PyCF_ONLY_AST`); the engine never builds a code object and never imports or runs what it parses.

### Syntax newer than the interpreter

`python_analysis/syntax.py` explains a `SyntaxError` with a feature from a table for 3.11 to 3.15
when a token marker of that feature sits on the failing line or the line before it, or when the
message names the feature. The newest feature on the line wins. The result is `newer-syntax` with
`feature`, `requiredVersion` and `runningVersion` (`platform.python_version()`), and its range
points at the construct; plain syntax errors keep CPython's range. A base version with newer
syntax also gets `newer-syntax`, with `Range.revision`, because `base-syntax-error` cannot carry
the feature. `feature` is a code of the schema's enum `NewerSyntaxFeature`, which the host's and
the webview's tables localize like the diagnostic codes (D24); the English name with the PEP number
appears only in `Diagnostic.message`. The codes and names: `except-star` (except\* (PEP 654)),
`variadic-generics` (variadic generics (PEP 646)), `type-aliases` (type aliases (PEP 695)),
`type-parameters` (type parameters (PEP 695)), `f-string-syntax` (f-strings (PEP 701)),
`type-parameter-defaults` (type parameter defaults (PEP 696)), `except-without-parentheses`
(except without parentheses (PEP 758)), `template-strings` (template strings (PEP 750)),
`lazy-imports` (lazy imports (PEP 810)) and `comprehension-unpacking` (unpacking in comprehensions
(PEP 798)). The localized names keep Python's keywords and the PEP numbers. `syntax.FEATURES`
lists the features in the enum's order and a test compares their codes with the schema, so adding
one goes together with the schema, both tables and their German texts.

PEP 701 f-strings on 3.10 and 3.11 go through `python_analysis/fstrings.py`. When the message
starts with `f-string`, is `unterminated string literal` or is `f-string expression part cannot
include a backslash`, a regex-driven scanner re-lexes the file under the rules of 3.12. If the
file lexes cleanly and a replacement field in a literal that starts on or before the failing line
reuses the enclosing quote, contains a backslash or `#`, or spans lines, the result is
`newer-syntax` for PEP 701 at that place; otherwise it stays `syntax-error`.

### Parse cache

`cache.py` keeps parsed sources by (path, SHA-256 of the decoded text's UTF-8 form, engine version)
in a bounded LRU map: at most 64 sources and 4 Mi code points of text in total. Measured with
`tracemalloc`, an entry (the tree, the text and its line index) takes about 39 bytes per code point
of the text on Python 3.10 and 52 on 3.15 for the 1,000-line perf fixture, 17 to 23 and 23 to 34 for
standard library files, and 101 and 141 for 1,000 lines of dense arithmetic code. So the budget
bounds the entries near 160 MiB on 3.10 and 210 MiB on 3.15 for code like the fixture's, and at
about 400 and 560 MiB if every entry were dense arithmetic code. An engine process's RSS, which also
counts what the allocator holds beyond the live objects, grows by more: filled through control-flow
requests with 64 distinct texts of 2,000 lines like the fixture's (3.76 Mi code points), by 171 MiB
on 3.10 and 234 MiB on 3.15, about 180 and 250 MiB at the budget, and with 60 dense texts (3.95 Mi
code points) by 417 and 576 MiB, about 420 and 585 MiB at the budget. An overlay and the same text
on disk share one parse. For files on disk a (size, mtime_ns) signature, remembered for 20,000
files, skips unchanged files without reading or hashing them. A file changed less than 2 s before it
was read is read and hashed again on its next use, because a same-size edit within one timestamp
tick (2 s on FAT, 1 s on HFS+) would otherwise keep a stale parse; its parse is reused when the hash
matches. The signatures outlive the parses: `SourceCache.unchanged_digest()` gives the digest of an
unchanged file from its signature alone, after only an `os.stat()`, also when its parse has left the
map, and nothing when the cache knows no signature for the file or the file changed since. Nothing
is persisted.

### The analysis requests

`analysis.py` registers the analysis requests in the order of
[ADR 012](012-contract-v2-and-analysis-requests.md), each with a typed loader that imports its
module on the first request, so the engine starts without any analysis code. A handler checks the
params (-32602), runs the analysis with a `Job` and sets `meta.durationMs`; `Job.checkpoint()`
between files and functions ends a cancelled request with -32800.

### Symbols and ids

`python_analysis/symbols.py` builds the symbols of a module. Ids depend on names and nesting only:

- A module is `py:<module>`, a package `py:<package>`. Classes, functions, methods and
  properties are `py:<module>.<qualname>`, the qualname being `__qualname__` without `<locals>`
  (`py:shop.ids.Price.ranked.weight` for a function nested in a method). Definitions inside `if`,
  `try`, `with`, `for`, `while` and `match` belong to the enclosing scope. Lambdas and
  comprehensions are no symbols.
- A name defined more than once in one scope: the last definition, which is live at run time,
  keeps the plain id; earlier ones get `#1`, `#2` and so on in source order, and their children
  are named below them (`py:m.helper#1.inner`). Each earlier definition gets a
  `duplicate-definition` diagnostic (`args.name`, `nodeId`, the range of its name).
- `@overload` stubs fold into the implementation that follows them. `@property`,
  `@functools.cached_property` and `@abc.abstractproperty` fold with their `@<name>.setter`,
  `.getter` and `.deleter` into one property. Decorators are recognized through the module's
  imports, so `@t.overload` after `import typing as t` counts.
- An attribute is `<owner id>.<name>`, where the owner is the first class along the MRO that
  assigns it: in its body, or through the receiver of one of its methods (`self.x = ...`,
  `cls.x = ...`). When the owner also has a method, property or nested class of that name, the
  attribute's id ends in `~attr`.
- Two more suffixes follow an id, each after the ones before it. In every view, the ids of a file
  that imports cannot reach end in `~<path>`, its path relative to the workspace folder
  (`py:shop.helper~shop.py`, see the call graph below); a path ends in `.py`, `.pyw` or `.pyi`. In a
  compared document ([ADR 016](016-change-detection.md)), a deleted node of the base whose id the
  working version gives a node of another kind ends in `~<kind>`, its own kind as `NodeKind` names
  it: `py:utils~module` for a deleted module whose import now finds an external package,
  `py:utils~external` for the reverse, `py:a.A.size~attribute` for an attribute replaced by a
  property. A kind is never `attr` and never ends like a path, so a host that reads an id tells the
  three suffixes apart by their text.
- Placeholders are `unresolved:<source id>/<expression>`, one per source and expression. The
  expression is its `ast.unparse()` text, which ignores blanks, line breaks, parentheses and the
  quote style, so a reformat keeps the id; beyond 200 characters it is cut and ends in 12 hex
  digits of its SHA-256. The label and `UnresolvedProps.expression` keep the text as written.
- Edges are `e:<kind>:<source>-><target>`, one per kind and pair, with every site in `evidence`.
- Control-flow nodes are `<function id>@<path>`, the path naming the node's place in the function's
  statement tree, so it survives edits elsewhere; the control-flow analysis fixes its elements.
- Targets outside the workspace are `py:<dotted name>`: one node per top-level package for calls
  and imports (`py:json`, `py:os` for `os.path`), and one node per exception class
  (`py:builtins.TimeoutError`).

Ids are unique within one workspace folder only. Every index and cache key therefore includes the
folder, and the host keys panels and history by (folder, node id).

### Ranges

A symbol's `range` runs from the `@` of its first decorator to the end of its last statement; its
`selectionRange` covers its name as written (the parser's NFKC-normalized name can differ, for
example for a ligature or mathematical letters). Clicks select `selectionRange`, cursor sync uses
`range`, and the CodeLens sits on the first line of `range` (D22). A folded symbol spans all its
parts; its `selectionRange` is the name of the implementation (overloads) or of the `@property`
getter, and every part keeps its own ranges (`Symbol.parts`), for `PropertyAccessor.range` and for
finding the accessor at a position.

### Module names

`python_analysis/modules.py` names modules from source roots, so that ids and imports agree:

- A workspace folder has the roots `<folder>/src` and the folder itself; the deepest root that
  contains a file names it. `src/shop/orders.py` is `shop.orders` and `scripts/run.py` is
  `scripts.run`. Directories below a root need no `__init__.py` (PEP 420); a directory without
  one is a namespace package.
- A root that is itself a regular package contributes its package chain: the names of the root and
  of its parents as long as each has an `__init__.py`. A folder `mypkg` with an `__init__.py` names
  its `core.py` `mypkg.core`, and with a `src/__init__.py` the directory `src` is an ordinary
  package (`src.app`).
- A file outside every root gets the package chain of its directory plus its stem, so a loose file
  is named by its stem.
- `__init__.py` names its package. The suffixes `.py`, `.pyw` and `.pyi` are dropped, and each part
  is NFKC-normalized as the parser normalizes the names in import statements. Paths compare
  case-insensitively on Windows and macOS, like the host's path keys.
- The file set of a request is the host's file list plus the source file and the files it sent
  texts for, without the files it reported as deleted; the engine lists no directories itself.
  When two files claim one module, imports reach the one Python finds first: a package's
  `__init__.py` before a module, the file below `src/` before one at the folder root, then the
  path order.

### Imports

The import table of a module records every binding with its scope: absolute imports, relative
imports resolved from `__package__` exactly as `importlib` does, aliases, from-imports and star
imports, a static `__all__` (a list or tuple of strings, extended by `+=`, `append` or `extend`),
and the flags `typeOnly` (under `if TYPE_CHECKING:`), `deferred` (inside a function), `conditional`
(inside `if`, `try` or `match` outside functions; not in `finally`), `lazy` (PEP 810) and `star`.
A relative import without a parent package, or beyond the top-level package, cannot be resolved.

### Resolution order

Spec 6.1.3 exactly (D05). The engine never imports or runs any code it resolves.

1. **Local scopes, `self`, `cls` and `super()`: certain.** A name is looked up in its own scope,
   then in the enclosing function scopes (class scopes are visible only to the code directly in
   their body, as in Python; `global` and `nonlocal` are honored), then in the module. A
   parameter or local variable shadows a module-level definition and is a value of unknown type.
   Lambdas and comprehensions are scopes of their own although they are no symbols: their
   parameters and loop variables come first and are values, a comprehension's first iterable and
   a lambda's defaults are evaluated outside them, and code inside them does not see the class
   scope around them. `symbols.scope_code()` walks the code of a scope, with the lambdas and
   comprehensions around each node, which `Resolver.resolve_name()` takes as `inner`; the
   analyses find their call sites with it, so they cannot miss a scope. It counts a nested
   definition's decorators, defaults, bases and keywords for the enclosing scope, as Python
   evaluates them there, leaves out annotations, and lets the bases and keywords of a generic
   class see its type parameters (PEP 695). A base sees only the bindings of its class
   statement's scope that come before the statement, because Python evaluates the bases before
   it binds the class's name: `class Base(Base)` after `from b import Base` names `b.Base`.
   Receivers and `super()` resolve along the C3 MRO (`Resolver.mro()`, `receiver_member()`), and
   so does `Class.name` for a member the class inherits (`inherited_member()`).
2. **Workspace imports: certain.** Aliases, from-imports of names and of submodules, and
   re-export chains up to depth 10; `from p import x` takes a name that `p` binds first and the
   submodule `p.x` otherwise, as Python does. Imports under `TYPE_CHECKING` resolve certain. Star
   imports from workspace modules bind the names of their `__all__`, or their public names, and
   are inferred. Of a definition and an import of one name in one scope, the later one in source
   order wins. Alternative imports, whose last binding sits in a branch that may not run (an import
   in `try` with a fallback in `except ImportError`), resolve to the first one that names
   workspace code, otherwise to the first one that resolves, and are inferred. This holds in every
   scope, functions included, although the flag `conditional` marks such imports outside
   functions only; a branch under `if TYPE_CHECKING:` and a `finally` block count as running.
3. **Jedi, optional (`hearback.engine.useJedi`): inferred,** with `CallEdgeProps.resolvedBy`
   `jedi`, only for `obj.method()` sites that steps 1 and 2 leave open; its safe configuration,
   its budget and the sandbox rules it needs are in
   [ADR 015](015-jedi-and-sandbox-rules.md) (D08).
4. **The language-server comparison, as an explicit action: inferred,** with `resolvedBy`
   `languageServer`.

Modules are looked up as Python finds them: the interpreter's builtin modules
(`sys.builtin_module_names`) first, then workspace modules and regular packages, then the standard
library (`sys.stdlib_module_names`, group `stdlib`), then the workspace's namespace packages, and
everything else (group `thirdParty`); the standard library and everything else are external. A
workspace directory without `__init__.py` is a namespace portion, which loses to every regular
module of its name wherever it lies on the path (PEP 420), so a workspace `types/` directory does
not hide the standard library's `types`. A module that a regular workspace package lacks is
`module-not-found`. One that a namespace package of the workspace lacks is an inferred external
target, because a portion outside the workspace may provide it: a workspace `google/` directory
leaves `google.protobuf` to the installed package. Builtins (`print`, `TimeoutError`, and the
six names the `site` module adds) are no call targets; the views list them in
`FunctionProps.builtinCalls`. A name that a star import from outside the workspace may bind, and
nothing else binds, is an inferred external target. Anything else becomes an unresolved node with
`reason` and `props.reasonCode`, for example `undefined-name`, `module-not-found`, `local-value`,
`dynamic-call` or `type-resolution-off` when step 3 is off. An edge takes its confidence from its
target (`Target.edge_confidence`): `unresolved` when it leads to such a placeholder, a value of
unknown type included, otherwise the target's `certain` or `inferred`. `Target.confidence` says
only how sure the lookup is, which is `certain` for a parameter or a name that nothing defines too.

### The workspace index and cache

`python/indexFiles` (the call-graph package) fills per-file summaries of definitions, imports and
call sites, which the call graph and the module graph read:

- In memory only, like the parse cache: a restarted engine starts cold and the host's next batches
  fill it again. The summaries are never written to disk.
- Keyed by (workspace folder, path, SHA-256 of the text, engine version), with the parse cache's
  (size, mtime_ns) pre-check in front (`SourceCache.unchanged_digest()`), so unchanged files are
  neither read nor hashed again, also when the parse cache no longer holds their parses.
- At most 5,000 files per folder (`WorkspaceFiles.files`); the host sends them in batches of at
  most 250 files or 4 MiB (`WorkspaceBatch` allows 500), each within `hearback.engine.timeoutMs`.
  Summaries built before a cancellation stay in the cache, so Retry resumes from them
  (`IndexResult.reused`).
- The host decides the file set: the folder's `.py` files outside hidden directories and outside
  the directories of environments, dependencies, build output and caches (`.venv`,
  `site-packages`, `node_modules`, `__pycache__` and the like, and `build`, `dist`, `env` and
  `venv` unless they are regular packages), sorted, the first 5,000.
  The engine resolves imports only against that set, with the request's source file and overlays,
  so an excluded directory lies outside the workspace for the engine as well.

### Class anatomy

`python/classAnatomy` (`python_analysis/class_anatomy.py`) returns every class of the file, in
source order: a class with its attributes (in the order of their first assignment), then its
methods and properties, and the functions nested in a method as children of that method. A class
nested in a class has the outer class as parent; a class defined in a function has none. Workspace
classes of other files along the MROs follow as context cards (`ClassProps.context`) with only the
members and attributes that the file's classes use, override or show as inherited, then the
unresolved placeholders. It never imports Jedi.

- **Facts** (`facts.py`) come from one walk over a function's code. The receiver is the first
  parameter of an instance or class method, whatever its name; nested functions and lambdas see it
  unless they rebind it. Writes, reads plus writes and mutations follow the plan's access kinds;
  reading or assigning a property is a call of the property. A mutation is certain when the
  attribute's container type is known from its annotation or initializer and the operation
  changes that type, inferred when the type is unknown, and a read when the known type has no such
  mutating method (`list.update()`).
- **Edges** go only between nodes of the document: `inherits`, `overrides` (to the member it
  hides along the MRO), `calls`, `reads`, `writes` and `mutates`, one per kind, source and target,
  with the evidence of every site, the confidence of the surest site and the props of the first.
  Calls of module functions, the standard library and third-party code are not drawn (D05);
  builtins go into `FunctionProps.builtinCalls`. A receiver member that nothing assigns along the
  MRO is `never-assigned`, one that a base outside the workspace may define `external-base`,
  `getattr(self, name)()` a `dynamic-call`, and calling an attribute's value a `local-value`
  placeholder, without parent.
- **Attributes** take `class` scope when the class body assigns a value, a class method assigns
  them through its receiver or they are annotated `ClassVar`; a bare annotation in the class body
  (a dataclass field) and a receiver assignment make an instance attribute. An instance attribute
  is outside the initializers when the class body does not declare it and no initializer of the
  class or of a workspace class along its MRO, nor a method they call through the receiver
  (transitively), assigns it.
- **selfUnused** marks an instance method that does not use its receiver, except dunders, abstract
  methods, stubs (a docstring, `...`, `pass` or `raise NotImplementedError`) and methods whose name
  a base along the MRO defines or a base outside the workspace may define.
- **Components** (LCOM4-like, `metrics.components()`) join the methods and properties that use the
  receiver through the attributes they access and the members they call; initializers, static and
  class methods, members that do not use the receiver and members with dynamic self access stay
  out.
- **The state matrix** (`state_matrix.py`) has the class's methods and properties as rows and its
  own attributes, then the inherited attributes it accesses, as columns; a nested function counts
  for its method, an accessor for its property, and a mutation as W.
- **Metrics** count like radon (McCabe decisions, `elif` at the nesting of its `if`), `lines` from
  the first decorator to the end, `sloc` the lines with tokens, and the parameters without the
  receiver.
- **Focus:** the class or method that `symbol` names, a symbol inside a member focusing its class or
  method; else the innermost class or method at `position`; else none. An unknown symbol gets
  `symbol-not-found` and leaves the decision to the position.
- **Size:** `graph.truncate()` cuts the document at `graph.node_cap()` (10 × `maxNodes`, at most
  10,000; [ADR 018](018-elk-layout-and-size-policy.md)), keeping the focused card first and every
  node with its parents, and removes the cut ids from the matrices and components.

### Call graph

`python/callGraph` (`python_analysis/call_graph.py`) shows the callers and callees of one
function or method over `hops` levels across the workspace files. It is the only analysis
that imports Jedi, for resolution step 3 ([ADR 015](015-jedi-and-sandbox-rules.md)).

- **Focus:** the function or method that `symbol` names (a symbol inside one, such as a nested
  class, focuses it), else the innermost one at `position`. Without one the document is empty and
  carries `symbol-not-found`: with `args.symbol` for an unknown symbol, with a range at the
  position for a position outside every function.
- **outgoing** reads the calls of the focus and, hop by hop, of the workspace functions they lead
  to; the resolver parses the files they reach on demand. **incoming** asks the reverse index
  over the summaries of the workspace index (`workspace_index.Callers`) for the functions whose
  code calls a name the function can be called by (its name, the aliases imports give it, and for
  an `__init__` its class and the subclasses that inherit it), builds the summaries the index
  lacks, checking for cancellation before each file, and resolves only the calls of those
  candidates. **both** is the union. The functions of the last hop are leaves: their own calls
  are not drawn.
- **Targets:** a workspace function or method gets a `calls` edge to its node, a workspace class
  one to the `__init__` that runs (along its MRO), or to the class node when no workspace class
  defines one. A name from the standard library or a third-party package leads to the one node of
  its top-level package (`py:json`), whose `ExternalProps.names` lists the dotted names behind its
  edges. Builtins and the methods of literals have no edge; `FunctionProps.builtinCalls` lists the
  builtins called by name, as in the class anatomy. Every other call leads to an unresolved node
  for its expression: `getattr(...)()` is a `dynamic-call` for
  the whole call, `handlers[key]()` a `subscript-call`, a call of a parameter, a variable, an
  attribute's value or any other computed callee (`make()()`, a lambda) a `local-value`, and
  names that do not resolve keep their reason (`undefined-name`, `module-not-found`,
  `module-unavailable`, `never-assigned`, `external-base`).
- **Step 3:** with `useJedi` true (the default), `obj.method()` on a receiver of unknown type
  goes to Jedi, outgoing for the calls the hops follow and incoming for the calls of the
  candidate callers whose method name is the target's. Each definition Jedi finds is an
  inferred edge with `resolvedBy` `jedi`, and a workspace function among them is followed
  like any other. The call stays `unknown-receiver-type` when Jedi finds no target and
  `type-resolution-skipped` when it did not examine the call (budget spent, or Jedi failed);
  with `useJedi` false it is `type-resolution-off`.
- **Exceptions:** every function node carries the class anatomy's props (`function_props()`,
  without `selfUnused`, which needs the whole class) and draws `raises` edges for
  `FunctionProps.raises` and for the raises its handlers surely catch (`handled`), and `catches`
  edges, to the workspace class's node, an external node per class (`py:builtins.TimeoutError`,
  `ExternalProps.symbol`) or an unresolved node. An unresolved class that a callee raises points at
  the placeholder beside the function that raises it (the last id of `via`).
- **Ids:** a file that imports cannot reach (`ModuleMap.reachable()`) shares its symbol ids with
  the file they reach, so the ids of its nodes get the suffix `~<path>`, the path relative to the
  workspace folder (`py:shop.helper~shop.py`); `symbol` may carry the suffix of the source file.
  Ids in props (`ExceptionInfo.target`, `via`) stay symbol ids.
- **Parents:** a node's parent is the node of the definition around it (the class of a method, the
  function around a nested function) when the document has that node for its own sake; the call
  graph adds no container nodes.
- **Order and size:** nodes come in the order the hops find them, the exception classes last.
  `graph.truncate()` cuts the document at `graph.node_cap()`, keeping the focus, and the hops stop
  once the document exceeds the cap.
- **Diagnostics:** those of the source file's parse and its duplicate definitions (with `nodeId`
  when the document has the node); after them one `file-too-large` or `file-unreadable` with
  `Diagnostic.file` for each other workspace file whose text the graph needed (ADR 012, "The reason
  `module-unavailable`"); then `rules-file-invalid`, `jedi-unavailable`,
  `jedi-budget-exceeded`, `symbol-not-found` and `graph-truncated`.

### Module graph

`python/moduleGraph` (`python_analysis/module_graph.py`) shows the import dependencies of a
workspace folder (P1-081 to P1-083). It reads the imports from the summaries of the workspace
index, which the host's index batches usually built; the summaries it lacks are built on demand,
with a check for cancellation before each file, so a cancelled request answers -32800 after at most
one file (P1-022). It never resolves a name and never imports Jedi.

- **Nodes:** a module node (`py:<module>`, the whole file as its range) for each file of the scopes
  (`scopes`, else the whole folder) and the focus file; a package's `__init__.py` has
  `ModuleProps.packageInit`. Each module sits in the node of its package: the `__init__.py` of a
  regular package, or a package node with `PackageProps.namespace` for a directory without one. The
  targets of the imports join them: workspace modules outside the scopes, whose own imports are
  not drawn; one external node per top-level package outside the workspace (`py:json`, `py:os` for
  `os.path`, group `stdlib` or `thirdParty`) whose `ExternalProps.names` lists the dotted names
  behind its edges; and placeholders.
- **Edges:** one `imports` edge per importing module and target, with the range of every statement
  or call behind it as evidence. `import a.b.c` imports `a.b.c`; `from m import x` imports the
  submodule `m.x` when the workspace has it, and always below a namespace package, otherwise `m`.
  `ImportEdgeProps.flags` keeps the flags that every statement behind the edge has, and the edge is
  as sure as its surest statement: certain for an import statement that reaches its module,
  inferred for a dynamic import with a constant name (`importlib.import_module()`, `__import__()`)
  and for a module that a portion outside the workspace may provide. A relative import without a
  parent package and a module that a regular workspace package lacks lead to a `module-not-found`
  placeholder, a computed name to a `computed-import` placeholder.
- **Cycles:** iterative Tarjan over the modules whose imports the graph draws. A hard cycle is a
  strongly connected component of the import-time edges (neither `typeOnly`, `deferred` nor
  `lazy`); a soft cycle is a component of all edges that is no hard cycle. Each edge inside a cycle
  carries `ImportEdgeProps.cycle`, and each cycle gives one `import-cycle` diagnostic.
- **Ids, problems and size:** a file that imports cannot reach gets the suffix `~<path>`, as in the
  call graph. Files without a text and files that do not parse are module nodes without edges,
  with their problem as a diagnostic that names their node. `graph.truncate()` cuts the document at
  `graph.node_cap()` (10 × `maxNodes`, at most 10,000) and the edge budget, keeping the focus.

### Refinements of the approved plan

Confirmed by the owner on 2026-12-03:

- Package chains for roots that are packages, and `src/` with an `__init__.py` as an ordinary
  package; NFKC-normalized module names; the precedence when two files claim one module; builtin
  modules before workspace files of the same name, workspace files before other standard library
  modules, and the standard library before workspace directories without `__init__.py`, as at run
  time; a module that a namespace package of the workspace lacks as an inferred external target.
- Relative imports follow `importlib` strictly, so a top-level module's `from . import x` is
  `module-not-found` with the module as written (`.`).
- The resolution details of step 2 above: name before submodule in from-imports, the later of a
  definition and an import, alternative imports (in every scope) and external star imports as
  inferred targets, `TYPE_CHECKING` imports as certain. `conditional` also covers `match` cases,
  beyond the `if` and `try` of the schema's description.
- Step 1 treats lambdas and comprehensions as the scopes they are at run time and leaves
  annotations out of the code it resolves, on every Python version (`symbols.scope_code()`).
- `duplicate-definition` has the severity `warning`, and `information` for alternatives in
  exclusive branches (`if`/`else`, `try`/`except`, `match` cases) and for the throwaway name `_`
  (for example `functools.singledispatch` registrations). Definitions in different accessors of
  one property share the property's namespace of ids but get no diagnostic.
- The ranges of folded symbols and their parts, `cached_property` and `abstractproperty` as
  properties, decorators recognized through import aliases, and `~attr` only for members of the
  same class.
- The formatting-independent expression in unresolved ids, with its 200-character cut.
- The foundations of the plan's package for positions, parsing, newer syntax, reading and caching
  came without a record of their own; this record takes over their refinements: the 2 s guard and
  the bounds of the cache, the 1 MiB limit for the host's texts, every parser exception as a syntax
  error, `newer-syntax` with `Range.revision` for base versions, ranges that point at the newer
  construct, the feature codes, and the PEP 701 scanner's rule that the form sits in a literal that
  starts on or before the failing line. The scanner replaces the plan's prototype, which loops
  forever on non-ASCII identifiers; a newline in the format spec of a single-quoted f-string stays
  a syntax error, because 3.13 rejects it again. Three token markers differ from the plan's
  description: `lazy from __future__` is no marker (3.15 rejects it), the PEP 646 subscript marker
  also covers starred items after a comma, and the starred-annotation marker counts only in a
  def's parameter list.
- The integration of milestone 2 replaced the feature names as keys with the codes of
  `NewerSyntaxFeature` ([ADR 012](012-contract-v2-and-analysis-requests.md)): the schema closes the
  set, both sides check it, and rewording an English name no longer changes the contract.

Class anatomy (milestone 3), confirmed by the owner on 2026-12-04:

- `engine/tests/fixtures/python/retrying_client.py` was reconstructed from the plan's facts P1-134
  to P1-156 and the shared examples, because spec 11.1 is not in the repository; every fact holds
  with zero-based lines. The fixture ends with a newline, so its module range ends at line 40,
  character 0; the fixture package (WP11) regenerates the change-summary example, whose module
  range ends with its last class, from the snapshots.
- selfUnused also leaves out methods whose name a base outside the workspace may define, beyond
  the plan's overrides of workspace bases: the engine cannot see whether they override.
- Components leave out every member that does not use the receiver, not only self-unused ones (an
  override that ignores self would otherwise be a part of its own); constructors are the
  initializers of attribute-outside-init.
- `attribute-outside-init` counts the initializers and class bodies of every workspace class
  along the MRO: an attribute that a base's `__init__` assigns or a base's body declares is not
  outside init in a subclass that assigns it again in another method, as pylint's
  attribute-defined-outside-init counts the parents.
- A bare class-body annotation is an instance attribute (PEP 526, dataclass fields), although the
  schema's `AttributeScope` described `class` as declared in the class body; an annotation with a
  value is a class attribute with a default, as `max_retries` in the fixture. The integration of
  milestone 3 corrected the schema's description to this rule.
- An annotation without a value through the receiver (`self.conn: Connection` in a method)
  declares the attribute and assigns nothing, as at run time: no `writes` edge, no entry in
  `AttributeProps.assignments`, no matrix cell, and no assignment in an initializer for
  `attribute-outside-init`, which an attribute that is only declared never gets. A subscript
  target without a value (`self.items[0]: int`) reads the attribute.
- Focus: a symbol of an attribute or a nested function focuses its class or method, a position
  outside every class focuses nothing without a diagnostic, and an unknown symbol gets
  `symbol-not-found` (warning) while the position still decides.
- Context cards show only what the file's classes use, override or inherit, and carry no matrix
  and no components. Bases outside the workspace get no node and no `inherits` edge; they appear in
  `bases` and `mro` only.
- Reading or assigning a property is a `calls` edge to the property node, a mutation through a
  method that the known type lacks a read, and edges of one kind between two nodes merge.
- Severities: `mro-conflict` error, `self-unused` and `attribute-outside-init` information,
  `symbol-not-found` and `graph-truncated` warning.
- A base resolves to the binding that is live before its class statement when that statement's
  scope binds its first name, not to the last binding in source order as other names do:
  `class Base(Base)` after `from b import Base` inherits from `b.Base`, a redefinition
  `class A(A)` from the `A` before it (`#1`), and a base defined only after the class is
  `undefined-name` (`local-value` after an assignment), as at run time. A cycle of bases
  therefore needs modules that import each other.
- `sideEffects`, `sideEffectsComplete`, `raises` and `catches` are on every method and nested
  function of the document, context cards included, and not on properties
  ([ADR 014](014-side-effect-rules.md)). `base` and the ghost symbols are the change detection's
  (WP10, [ADR 016](016-change-detection.md)).

Call graph and workspace index (milestone 3), confirmed by the owner on 2026-12-04:

- A summary keeps, per function, its distinct calls as (form, called name) in the order of their
  first occurrence, not every call site with its position: the reverse index only narrows the
  candidates, whose calls the call graph then resolves from the parse. A summary is valid for its
  text's digest, its module name and the engine version, because adding an `__init__.py` above a
  file renames its module and changes its ids. A file that cannot be read has no summary, and one
  with a syntax error a summary without definitions that keeps its diagnostic.
- The functions of the last hop are leaves, and the edges among the nodes of one hop are drawn
  only where a function of an earlier hop makes the call, so the graph shows exactly the hops it
  followed.
- A call of a workspace class without a workspace `__init__` leads to the class node, also when
  the class is an exception (`raise Failure(...)`), because it runs no workspace code but shows
  what the function builds.
- A call of a computed callee other than a subscript or `getattr`, such as `make()()` or a lambda,
  and of an attribute's value is `local-value` with the callee's text as `name`, as the class
  anatomy names attribute values. `cls()` in a class method is a `local-value` too: step 1 resolves
  receivers only in attribute access.
- With `useJedi` true (the default) a call that needs type-aware resolution was
  `unknown-receiver-type` until step 3 arrived with WP07; the block "Call graph with Jedi"
  below describes it since.
- Module-level code, class bodies and property accessors are not part of the call graph: their
  calls have no source node, a symbol of a class or property finds no function, and a property
  read is no call here.
- The `~<path>` suffix for files that imports cannot reach, the parents of nodes whose container
  is in the document for its own sake, an external exception node labelled with its short name
  for Python's own classes and its dotted name otherwise, and function nodes labelled with their
  qualified name (`Client._send`).
- `base`, `workspace.baseRevision`, `bases`, `omittedBases` and the ghost symbols of a deleted
  function are the change detection's (WP10, [ADR 016](016-change-detection.md)).

Control flow (milestone 3, WP08), confirmed by the owner on 2026-12-04:

- Path grammar of the node ids (`<function id>@<path>`): `body/<i>`, `<stmt>/body/<i>`,
  `/orelse/<i>`, `/handler<k>` and `/handler<k>/<i>`, `/finalbody` and `/finalbody/<i>`, `/case<k>`
  and `/case<k>/<i>`. An `elif` chain is flattened to `<if path>/elif<k>` (with `/elif<k>/body/<i>`
  and the last `/elif<k>/orelse/<i>`), so ids grow linearly and long chains need no recursion. A
  block takes the path of its first statement; the synthetic nodes are `entry`, `exit` and
  `exception`. The paths keep the AST indices, so the function's docstring, which is no node, makes
  the first block `body/1`.
- Labels: a compound node shows its header from the keyword to the colon, without the colon (`for
attempt in range(self.retries)`, `except TimeoutError as error`, `case {"speed": speed} if
speed > 10`); `try` and `finally` show their keyword; a block shows its first statement plus
  ` (+N)`; a nested `def` or `class` shows only its header and the entry the `def` header. Comments
  are removed and line breaks joined, at most 120 code points (`…` when longer), of which only the
  first 4,096 of a statement are read. The exit labels are English (`exit`, `exceptional exit`); the
  webview localizes them by kind and `props.exceptional`. On Python 3.12 and later, the label of a
  statement with a nested f-string that reuses its quote (PEP 701) can join lines inside the
  string; ids, ranges and edges do not depend on it.
- The exceptional exit exists only when an edge reaches it. Implicit exceptions (calls, attribute
  and item access, operators, imports, iteration, context managers, risky conditions, subjects and
  guards) are drawn only to the handlers that may catch them and into finally blocks; only raise
  statements and finally resumes (`then raise`) reach the exceptional exit. When no node of a try
  body reaches a handler, the try node gets an exception edge to it. The plain exit always exists,
  also for a function that always raises.
- One flow edge per (source, target) pair: shared pairs keep normal flow before back,
  `finallyThen` and exception; two `finallyThen` flows join their texts in the order return,
  break, continue, raise; the merged edge is exceptional or back only if both flows were. `back`
  is set only on the hop that reaches the loop header.
- Exception matching by known ancestry: builtins and module-level classes bound once whose bases
  resolve by name are known; imported names, local classes, unresolved tuple members and aliases
  give "may"; a class whose bases do not all resolve to an exception builtin turns a non-match into
  "may"; a bare `raise` re-raises the caught class or a subclass; a handler for `BaseException` and
  a bare `except` always catch. Edge texts: the raised type for raise statements, the handler's
  type text for implicit exceptions.
- A `with` block whose body may raise gets an exceptional edge to the code after it: always for
  known suppressors (`contextlib.suppress`, `suppress`, `pytest.raises`, `raises`,
  `self.assertRaises`, `self.assertRaisesRegex`), and for any other manager a weak edge that is
  drawn only when it is the only way to keep the code after it reachable.
- `earlyExit` marks a return or raise that is not in tail position of the function, and a break or
  continue that is not in tail position of its loop body. Tail position runs through the last
  statement of if, else, with, case, handler, finally and loop-else blocks; a try body counts only
  when the try has no else block, and a loop body is never the function's tail.
- Lookup: the symbol wins over the position; a property by id draws its getter, by position the
  accessor around the position; an overloaded function draws its implementation.
  `symbol-not-found` (warning) carries `{symbol}` when the request named a symbol, otherwise no
  args and a range at the requested position. `focus` is the entry node.
- The entry and the block ranges of a decorated definition start at its first decorator (D22).
  Case edges carry the pattern up to the end of the header, without the guard's body.
- Size: the node cap keeps the entry, the first statement nodes in source order and the exits; an
  exceptional exit that no kept edge reaches goes. The edge budget (4 × the node cap) stops the
  build at the nodes built so far; the handler fallback edges of a try are drawn right after its
  body, before the handlers, so that the cut keeps them ([ADR 012](012-contract-v2-and-analysis-requests.md),
  "The edge budget").
- The retry shape of P1-153 to P1-155 is tested on the package's own fixture
  (`Gateway._request_with_retry` in `cfg_cases.py`); the test on `retrying_client.py` belongs to
  the fixture package (WP11). `params.base` is the change detection's (WP10,
  [ADR 016](016-change-detection.md)).

Integration of milestone 3, confirmed by the owner on 2026-12-04:

- Python 3.10 and 3.11 build the tree recursively in C without a depth check, so a long chain of
  operators, attributes, calls or subscripts (150,000 `+` in 300 KB) overflowed the stack and
  killed the engine, also for a request about another file that only reads it. On those versions
  `source.parse()` runs `ast.parse()` on a thread with a 255 MiB stack (on POSIX reserved address
  space, committed only as far as a parse reaches; Windows accepts only sizes below 256 MiB),
  which holds the deepest chain a file within the 1 MiB limit can have. Such a file then has a tree on 3.10 and 3.11, while 3.12 and later report
  the depth as `syntax-error`; where the platform cannot start such a thread, the engine parses on
  the calling thread as before.
- Every level of a chain such as `a()()()...` is an expression of its own, so texts copied in full
  made a 60 KB file a result of 655 MiB. Text that an analysis copies from the source (labels,
  signatures, annotations, defaults, bases, decorators, side-effect details, and the label,
  `expression` and args of a placeholder) is at most 120 code points and ends in `…` when cut, as
  control-flow labels already were; only the first 4,096 code points of the source are read for
  it. A placeholder's English `reason` is at most 400 code points.
- The formatting-independent expression in unresolved ids (confirmed above) applies to expressions
  whose source is at most 200 code points, the length the id spells out: a longer one is spelled
  from its source with the whitespace collapsed, and one above 400 code points by its start, `...`
  and a hash of its length and both ends. Unparsing every level of a chain cost the square of its
  length; such an id now changes with the quote style or the parentheses of a long expression.
- A chain of names and attributes with more than 64 parts is no dotted name: it resolves like any
  other expression whose value is unknown. Resolving such a chain resolved every prefix of it,
  which cost the square of its length (12 s for 4,000 parts in one function).
- The `~<path>` suffix of the call graph's ids (above) applies to the class anatomy too: the
  nodes of a file that imports cannot reach (its classes, members, attributes and nested
  functions, and the placeholders and ids in props that name them) carry it, so `shop.py` that
  subclasses the package's `Cart` gets a card `py:shop.Cart~shop.py` beside the context card
  `py:shop.Cart` instead of a class that inherits from itself. Context cards come from the files
  that imports reach and never carry it. A control flow draws one function, so its ids keep the
  plain symbol id. Every analysis accepts a `symbol` with the source file's suffix, and the class
  anatomy and the call graph also accept the plain id of the source file's symbol.
- A deleted source file (`source.text` null without a base) gives an empty control flow without a
  diagnostic, as the class anatomy and the call graph do, instead of `symbol-not-found`.
- When the class anatomy is cut at the cap, it keeps first the focus, its class, the class's
  methods and properties with their nested functions in source order, the classes of its MRO, and
  then its attributes, the most used first; before, it kept the card in its own order, attributes
  first, so a class with 600 attributes kept none of its methods, edges or matrix rows, and a base
  that the cut left out looked like a class outside the workspace in the MRO.

Module graph (milestone 4, WP09), confirmed by the owner on 2026-12-06:

- The summaries of the workspace index did not hold what the module graph needs, so they gained
  the range of each import statement (the evidence), the dynamic imports and where the text ends
  (the module node's range). The import table finds the dynamic imports: calls of
  `importlib.import_module()` and also of `__import__()`, whose callee the imports of the call's
  scope or of the module name; the walk over a module's expressions runs only when its text names
  `import_module` or `__import__`. A constant name resolves as importlib does (a relative name
  against a constant `package`, `__package__` or the `level`), and a call inside a lambda is
  deferred. A dynamic import with a computed name keeps the flag `dynamic` on its edge to the
  `computed-import` placeholder.
- `from m import x` imports the submodule `m.x` when the workspace has it and `m` otherwise, as
  grimp (the engine of import-linter) counts it, without asking whether `m` binds a name `x`: the
  summaries keep no module-level names, and reading `m` would cost the parse that the index
  avoids. `import a.b.c` draws an edge to `a.b.c` only, not to the packages it imports first.
- The future statements (`from __future__ import ...`) draw no edge: they are directives to the
  compiler (PEP 236), and every module that has one would point at the same node.
- An import that resolves to no module gets a placeholder as spec 5.3 asks, `module-not-found`
  with the module as written, beyond the plan's `computed-import`.
- A module below a namespace package of the workspace that the workspace lacks (`google.protobuf`
  beside a workspace `google/` directory) would take the id `py:google` of the namespace package,
  so it gets the node `py:google.protobuf` (the first part of its name outside the workspace)
  inside the namespace package's node, with `package` `google`; the schema's `ExternalProps` text
  says so ([ADR 012](012-contract-v2-and-analysis-requests.md)). A namespace directory that the
  standard library takes over, or a package with a builtin module's name, gets no package node,
  and the files below it (which carry the `~<path>` suffix) have no parent.
- Containers: the packages around every module node are nodes too, also when they lie outside the
  scopes, so that `parent` is always set; such a package's `__init__.py` is a module node whose
  own imports are not drawn.
- Scopes may name files as well as folders (a multi-select in the Explorer), an empty list means
  the whole folder, and the focus file is read also when it lies outside the scopes; a focus file
  outside the request's files gives no focus and no diagnostic.
- Cycles are found among the modules whose imports the graph draws, so a scope can hide a cycle
  that runs through a module outside it. An edge between two modules of one hard cycle belongs to
  it, whatever its own flags; any other edge inside a soft cycle belongs to that. A module that
  imports itself is a cycle of one. The cycles are numbered by their first module in document
  order, a hard one before a soft one. `ImportCycleArgs.modules` is a closed walk from the cycle's
  first module, each time to the nearest module not yet visited, and back: the cycle itself when
  it is a simple one, otherwise a walk that passes some modules twice (`a → b → a → c → a`), cut
  with `…` before the way back at 400 code points. Severities: hard `warning`, soft `information`.
- The problems of every module the graph reads (`file-too-large`, `file-unreadable`,
  `syntax-error`, `newer-syntax`) are diagnostics with the module's `nodeId`: the module graph is
  the view of all of them. Modules outside the scopes report nothing, because their text is not
  needed.
- Order: the workspace nodes by module name (the file that imports reach before the one they do
  not), then the external nodes by id, then the placeholders; the edges by importing module, in
  source order.
- `workspace.baseRevision`, `bases` and `omittedBases` are the change detection's (WP10,
  [ADR 016](016-change-detection.md)).
- Measured on a generated workspace of 5,000 modules (4-vCPU sandbox): cold 9 to 15 s (the index
  batches do this work before), warm 0.3 to 1.6 s; a cancel on 2,000 files answers in 3 to 12 ms.
  Those modules were tiny. The integration review measured realistic ones (about 5.5 KB with 30
  functions each): cold about 11 ms per module, 8.6 s for 1,010 files, 18 s for 2,020 and 56 s for
  4,949, about twice the host's default `engine.timeoutMs` of 30 s; warm 1.6, 2.3 and 4.2 s. Most
  of the cold time is the summary's call part (`workspace_index` via `scope_code`, 5.3 of 14 s
  under the profiler for 1,010 files), which the module graph does not use, and the parse. A
  module graph cancelled at its timeout keeps the summaries it built, so a second request answers
  (21 s for 4,949 files). The host therefore runs the folder's `python/indexFiles` batches before
  `python/moduleGraph` (WP16, as the plan's risk "Large workspaces" foresees); a cheaper summary
  path for the module graph is a performance task for WP27's cold report.

Call graph with Jedi (milestone 4, WP07), confirmed by the owner on 2026-12-06; the
configuration and the sandbox rules are in [ADR 015](015-jedi-and-sandbox-rules.md):

- Step 3 asks Jedi with `goto(follow_imports=True)` at the code point column of the method
  name's last character. Each definition it finds is one inferred edge, up to eight per call
  (`x = A() if c else B(); x.run()` draws both), and the hops follow the workspace functions
  among them; incoming, every candidate caller's call whose method name is the target's is
  asked, and the caller is drawn when one of the definitions is the target.
- A definition maps to the engine's symbol of its qualified name in the engine's version of
  its module, so the host's text decides: a method that only the saved file has is no
  target. A class leads to the `__init__` that runs, or to the class, as in step 2; a
  definition in the standard library to its package's external node, with Jedi's full name
  (`json.decoder.JSONDecoder.decode`) in `ExternalProps.names`; one in `builtins` gives no
  edge and no placeholder, as a builtin called by name. Attributes, properties and files
  outside the request's file set give nothing, and the call stays `unknown-receiver-type`.
- `CallEdgeProps.resolvedBy` `jedi` marks an edge that only step 3 found; an edge that steps
  1 and 2 also find keeps their confidence and no `resolvedBy`.
- A call that Jedi did not examine is `type-resolution-skipped`, beside one
  `jedi-budget-exceeded` or `jedi-unavailable` (both warnings) after `rules-file-invalid`.
- Jedi's search path comes from `SourceRoots.search_path()`: `<folder>/src` and the folder,
  or for a root inside a chain of regular packages the folder above the chain, so that Jedi
  names modules as this record does.
- `source.on_deep_stack()` is the parse thread of Python 3.10 and 3.11, generalized: Jedi
  runs on it as well.

Integration of milestone 4, confirmed by the owner on 2026-12-06:

- The id of a ghost kept apart from a working node of another kind takes the suffix `~<kind>`
  (Symbols and ids above, ADR 016's "One id, two kinds of node"); the plan's id scheme has no such
  form. WP16's `requestView` and WP17's `openNode` take such an id like any other: it names a
  ghost, whose range lies in the base revision.
- A source without a syntax tree (`syntax-error`, `newer-syntax`, `file-too-large`,
  `file-unreadable`) focuses nothing in the class anatomy and the call graph and reports only its
  own problem, as the control flow already did. Before, both added `symbol-not-found`, so the page,
  which keeps the last graph over a broken file (P1-025), showed "The symbol … was not found" over
  the graph of that very symbol.

The engine's speed-up (milestone 7), to be reported to the owner for confirmation:

- Beside the parse cache, `diff/compare` keeps the modules and digests of base texts between
  requests (`BaseModules`, [ADR 016](016-change-detection.md), "The engine's speed-up": at most 32
  modules and 1 Mi code points of base text, about 52 MiB on 3.10 and 64 MiB on 3.15 when full of
  code like the perf fixture's). A request builds its own working modules, and keeps the walk of
  each function's code (`Module.code()`) and its map of parents (`Module.parents()`) only for
  itself, so that the facts, calls, side effects and exceptions of a function share them.

## Consequences

- Ids survive reformatting, reordering and inserted lines, so the change detection can match nodes
  by id, and a docstring or formatting edit changes no id.
- The host's definition scanner (CodeLens, Quick Picks) has to fold and anchor definitions the way
  this record describes; its tests compare it with the engine's symbols.
- The host's scanner differs from the engine in two known cases (WP15, milestone 3, confirmed by the
  owner on 2026-12-04): a relative import that the engine cannot resolve (in a top-level module, or
  beyond the top-level package) still binds its names in the scanner, so `@property` or `@overload`
  imported that way gives a method instead of a property, and an overload is not folded; and a file
  with a syntax error still yields the scanner's definitions (by design, for CodeLenses), where the
  engine has none.
- The host's scanner (WP15, milestone 3, confirmed by the owner on 2026-12-04) gives more than the
  plan's kind, qualified name, anchor line and name position: the name, the engine's local id (with
  `#n`), the full range and the full selection range, and `definitionAt()`, which mirrors
  `SymbolTable.innermost()` for "the function at the cursor". It opens strings at most 150 deep, the
  deepest that Python accepts, and sets no size limit of its own: its callers (WP16, WP18) decide
  which texts to scan and how much of a qualified name to show.
- A broken or unreadable file still yields its module node and a diagnostic, never an internal
  error.
- Known limits: a function or class in a package's `__init__.py` with the name of a submodule
  shares its id with that submodule; only a top-level `src/` is a root, so a monorepo with several
  `src` folders needs one workspace folder per project; a file outside every workspace folder
  resolves no imports of its neighbors; the names in a folder that is itself part of a package
  depend on the `__init__.py` files above the folder.
- A file that imports cannot reach shares its ids: `shop.py` next to `shop/__init__.py` has the
  ids of the package, and a workspace module named like one of the interpreter's builtin modules
  has the id of the external node that its imports reach (`sys.py` is `py:sys`; which modules are
  builtin depends on the build, on Windows `math.py` and `zlib.py` among them).
  `ModuleMap.reachable()` names such files, and the call graph and the module graph merge their
  nodes or tell them apart. The fixtures avoid them, and the names of the standard library and
  the builtin modules too, which a test checks.
- The standard library and builtin names come from the running interpreter, so a module or builtin
  that exists only in some versions (`tomllib`, `ExceptionGroup`) is classified per version; the
  snapshot fixtures avoid them.

## Alternatives considered

- **Position-based ids (`file:line`):** every inserted line would change every id below it.
- **Python's `__qualname__` with `<locals>`:** longer ids that say nothing more, and the spec's
  example has none.
- **Ordinals for every duplicate, the first one plain:** the definition that is live at run time
  would change its id whenever an earlier duplicate is removed.
- **Ranges that start at `def`:** the host's scanner and the engine would disagree for every
  decorated definition (D22).
- **Module names from `__init__.py` chains only (mypy without explicit package bases):** a
  src-layout file would need a configured base, and namespace packages would lose their names.
- **Scanning the workspace in the engine:** the host already knows the folder's files and the dirty
  documents (D04); a second walk would disagree with the host's exclusions.
- **`symtable` for scopes:** it parses the text a second time and raises for code that `ast.parse`
  accepts; the scope rules the resolver needs are a small walk over the tree.
- **Importing modules to find their names:** spec 5.2 forbids running any user code.
