# ADR 014: Side-effect rules and exceptions

- Status: Accepted
- Date: 2026-12-03

## Context

Spec 6.1.3 and the approved plan's WP05 (P1-084 to P1-087, P1-149 to P1-152) ask for the side
effects of every function, with category, confidence, evidence and the id of the rule that found
them, and for the exceptions it raises, catches and may let through from its callees. Contract v2
([ADR 012](012-contract-v2-and-analysis-requests.md)) already has the fields:
`FunctionProps.sideEffects`, `sideEffectsComplete`, `raises` and `catches`, `SideEffect`,
`ExceptionInfo` and the diagnostic `rules-file-invalid`.

- Users extend the rules with a file (`hearback.sideEffects.rulesFile`). The host reads it and
  sends its path and text as `RulesSource` in `AnalysisOptions.sideEffectRules` (WP12); the
  engine never reads it itself.
- The plan fixes JSON as the format, because Python 3.10 has no `tomllib`, and asks for an editor
  schema through `contributes.jsonValidation`.
- The engine runs with the standard library and the vendored pure wheels only (ADR 007).
  `jsonschema` is a development dependency; its runtime dependencies include the compiled
  `rpds-py`, so it cannot be vendored.
- The UI localizes the ids of the built-in rules (WP20) and the diagnostics (`diagnosticText.ts`);
  the engine's own texts are English.

## Decision

### The rules format

`shared/side-effect-rules.schema.json` (JSON Schema 2020-12) is the format's single source; the
manifest maps `hearback-rules.json` and `*.hearback-rules.json` to it through `jsonValidation`, and
`.vscodeignore` ships it together with the engine's JSON files.

- The top level is `{version: 1, rules: [...], disable?: [...]}` plus an optional `$schema` string
  for editors, which the engine ignores. Nothing else is allowed.
- A rule has `id`, `category` (the ten categories of the contract), `description` (1 to 500
  characters, the fallback text that the UI shows for user rules) and `calls`, `methods` or both.
  `receiverNames` needs `methods`; `confidence` (`certain` or `inferred`) caps the confidence of
  its matches.
- `calls` holds dotted names as the Resolver writes them (`builtins.print`, `requests.post`, a
  workspace function's `module.qualname`); `x.*` matches every name below `x`. `methods` and
  `receiverNames` hold ASCII identifiers. Rule ids are letters, digits, `_`, `.` and `-`, start
  with a letter or digit and have at most 100 characters.
- The built-in rules live in `python_analysis/side_effects.default.json` (25 rules, in category
  order). Three side effects that no call names are found by detectors in code, which have ids
  like rules and can be disabled the same way: `global-state.global-assignment`,
  `global-state.module-mutation` and `argument-mutation.parameter`.
  `engine/tests/snapshots/rules/builtin-rule-ids.json` lists all 28 ids, sorted; the texts of the
  webview and the host must cover it.

### Reading a rules file

- `validate()` in `side_effects.py` checks the schema by hand, and `test_rules_schema.py` holds it
  to `jsonschema` on every keyword, on mutations of valid files and on the edges of each pattern.
  Patterns follow ECMA-262, as editors apply them: `$` does not match before a final newline.
- The text is parsed as strict JSON: a leading byte order mark is ignored, `NaN` and `Infinity`
  are rejected, integers longer than 64 digits become floats, and too deep nesting is a problem of
  the file, not of the engine.
- Two rules that the schema cannot state: rule ids are unique and differ from the built-in ids
  (`duplicateRule`), and `disable` names built-in ids only (`unknownRule`).
- A file with any problem is ignored as a whole, its `disable` list included: the built-in rules
  apply, and the document gets one `rules-file-invalid` (warning, no node) whose `reason`
  (`invalidJson`, `schemaViolation`, `duplicateRule`, `unknownRule`) the UI localizes. `detail`
  says in English where the problem is (line and column, or the zero-based index and key, such as
  `rules[2].methods[0]`) and never quotes the file's contents; `rule` is the zero-based index of
  the rule at fault.
- The rules in force for a text are kept per path and text (the last four), so a burst of requests
  reads a file once.
- In Restricted Mode only the user's own setting names a rules file: the manifest lists
  `hearback.sideEffects.rulesFile` in `capabilities.untrustedWorkspaces.restrictedConfigurations`
  (owner decision of 2026-12-04, "The rules file in Restricted Mode" below).

### Matching

`calls.py` resolves the calls of a function: module-level functions, methods and functions nested
in either, with the receiver that a method and its nested functions see. A callee is a workspace
function (a function, a method through the receiver along the MRO or `super()`, or a class, whose
`__init__` runs), named (a builtin, a name from the standard library or a package, a method that a
base outside the workspace provides, a method of a literal) or unknown (a parameter, a value, an
expression, a name that nothing defines).

- `calls` rules match the full name that a callee resolves to, with the confidence of the
  resolution: certain, or inferred for alternative imports. Assigning or deleting an item of a
  resolved name is a call of its `__setitem__` or `__delitem__` (`os.environ["X"] = v`).
- `methods` rules match `<receiver>.<method>(...)` when the receiver's type is unknown, always as
  inferred, and only receivers whose last name as written (`logger` in `self.logger`) is in
  `receiverNames` when the rule has it. A `methods` rule never matches a method of a workspace
  class.
- The detectors: an assignment to a name declared `global` (certain); a change of module-level
  state, that is of a module-level variable, of an attribute of a module, or of a module- or
  class-level class or function (assigning or deleting an item or attribute certain, a mutating
  method such as `append` inferred); a change of a parameter's object other than the receiver
  (assigning or deleting an item or attribute certain, a mutating method certain when the
  annotation names a container that the method changes, inferred otherwise or when the function
  rebinds the parameter).
- Side effects are a function's own, without `via`: those of its callees are on their nodes. Each
  rule and detail (`print`, `self.session.request`, `os.environ`) gives one `SideEffect` with every
  place as evidence, certain when one match is.

### Exceptions

`exceptions.py` derives the exceptions from the same calls.

- A `raise` names a class: `raise C(...)` and `raise C` name `C`; a bare `raise` and `raise e` in
  `except C as e` re-raise the handler's classes. Any other expression, and a name from outside the
  workspace whose last part starts with a lower-case letter, is `computed-class`; a name that
  nothing defines keeps its reason (`undefined-name`).
- A handler surely catches a class when it names `BaseException` or is bare, when `issubclass()`
  says so for Python's own classes, when the class's MRO contains the handler's class, or when both
  name the same class from outside the workspace. It surely does not when the hierarchy is known
  and lacks the handler's class; a class from outside has unknown bases and may be an alias of one
  of Python's (`socket.timeout`), so it maybe matches. The first handler that matches decides, and
  one that re-raises lets the class through.
- `raises` holds the own raises that no handler surely catches, and the classes that workspace
  callees let through, inferred, with `via` (the shortest chain of called functions, callee first)
  and the calls as evidence. The sets are the least fixed point over the call graph that the
  function reaches, computed in the order of the ids, so the result does not depend on the order of
  the requests. An own raise of a class wins over the same class propagated.
- `catches` holds the classes that the handlers name, with the class names or the `except`
  keyword of a bare handler as evidence.
- `sideEffectsComplete` is false when the function, or a workspace function it reaches, calls
  something unknown: it may then raise more and do more than the analysis sees ("may raise
  more"). Builtins and names from outside the workspace count as known; the rules cover their side
  effects, and their exceptions are not modeled.
- The analysis follows at most 2,000 functions per request; the functions beyond count as unknown.
- `FunctionExceptions.handled` (the raises that a handler surely catches) and `unresolved` (the
  reasons of the classes without a target) are for the call graph's `raises` edges and
  placeholders (WP06).
- Not modeled: implicit exceptions (`d[k]`, `int(s)`), `assert`, `contextlib.suppress`, a `finally`
  that returns, property accessors and code outside the workspace.

### Where the facts appear

The class anatomy puts the four props on every method and nested function, those of context cards
included; properties have accessors instead and get none. The request's rules apply, and a rules
file that cannot be used adds its diagnostic to the document. `side_effects.Effects` keeps the
calls and the fixed point for the request.

### Refinements of the approved plan

Confirmed by the owner on 2026-12-04:

- `RulesFileInvalidArgs.reason` with the closed enum `RulesFileInvalidReason`, so that the UI can
  localize why a file was rejected (a contract change,
  [ADR 012](012-contract-v2-and-analysis-requests.md)).
- A file with any problem is ignored as a whole, its `disable` list included, and a `disable` entry
  that names no built-in rule is such a problem. The plan says only that the built-in rules still
  apply.
- The optional `$schema` key, so that editors find the schema without the file name pattern.
- The rule index in `rules-file-invalid` is zero-based, as JSON paths count.
- The detectors are code with rule ids, because global assignments and changes of module state or
  parameters are no calls that a rule could name; their ids can be disabled like rules.
- `x.*` in `calls`, so that a rule can cover a package's functions without listing them.
- The category `write` covers `write()` and `writelines()` on an object of unknown type; `file`
  covers reading as well (`open()`, `Path.read_text()`); `output` includes `input()` and
  `getpass()`, which talk to the terminal; reading the environment is no side effect.
- An own raise or a handler class whose resolution is inferred (an alternative import) is
  inferred, as a side effect of an inferred name is; the plan calls own raises certain.
- `sideEffectsComplete` is transitive over workspace callees, and a call of the receiver itself
  (`cls()`, `self()`) is unknown, because a subclass may run.
- `calls.py` is a module beyond the plan's files, shared by the side effects, the exceptions and
  later the call graph; `modules.COMPUTED_CLASS` became public for it.
- Python's own classes are those of the interpreter that runs the engine, as for the Resolver:
  under Python 3.10 `ExceptionGroup` is `undefined-name`.
- `test/repo/manifest.test.ts` compiles the schema with Ajv's `strictRequired` off, because Ajv's
  strict mode rejects `required` inside `anyOf`, which the schema uses for "calls, methods or
  both".

### The rules file in Restricted Mode

Decided by the owner on 2026-12-04. The plan (D15) left `hearback.sideEffects.rulesFile`
unrestricted, because the host reads the file only as data and never echoes it. The setting has
resource scope, though, so in Restricted Mode a repository's `.vscode/settings.json` could still
name a file of the repository, and that file can disable built-in rules and so hide side effects
of the untrusted code. The setting therefore joins
`capabilities.untrustedWorkspaces.restrictedConfigurations`, next to `hearback.engine.pythonPath`
and `hearback.engine.useJedi`:

- In an untrusted workspace VS Code leaves the workspace and folder values of a restricted setting
  out of `workspace.getConfiguration(...).get()` and `inspect()`, so only the user's own setting
  applies; in a trusted workspace nothing changes. The analysis client reads the setting through
  `get()` for the request's folder (`vscodeSettings` in `src/engine/analysis/editorAdapters.ts`),
  as it reads `hearback.engine.useJedi`, and needs no code of its own.
- The setting's description says that workspace settings of untrusted workspaces are ignored, as
  the descriptions of the other two restricted settings do, and the manifest's description of the
  limited support in untrusted workspaces names all three.
- `test/repo/manifest.test.ts` pins the list. `test/untrusted/restricted.test.ts` shows in
  Restricted Mode that the rules file which the workspace settings name is not read (the host
  reads an empty setting and sends the built-in rules only), and that a rules file from the
  user's own settings outside the workspace still is.

**Relative paths and files inside the workspace**, decided by the owner on 2026-12-06 (D-M4-7).
The decision of 2026-12-04 says which setting applies, not where its path may point: a relative
path in the user's own setting still resolved against the untrusted workspace folder, and an
absolute one could name a file inside it, so the repository controlled the file and could turn
off built-in rules and hide side effects. `hearback.engine.pythonPath` already rejects candidates
inside the workspace even from the user's settings. In Restricted Mode the host therefore ignores
a rules file whose setting is a relative path, or whose path lies inside a workspace folder:

- `isRestrictedRulesFile()` in `src/engine/analysis/rulesFile.ts` decides it. Links are resolved
  on both sides, as for interpreters (`liesInsideWorkspace()`): the file's real path (through its
  folder's real path when the file does not exist) and the folders' real paths count besides the
  paths as given, with the platform's case rules (`isInsideAny()`), so a link outside the
  workspace to a file inside it is ignored, and a link inside the workspace to a file outside is
  not. A relative path is ignored even without a folder.
- `RulesFileReader.read(setting, folder, restriction)` takes the untrusted workspace folders; the
  analysis client reads them per request through its port `rulesRestriction`
  (`vscodeRulesRestriction()` in `editorAdapters.ts`: undefined while `workspace.isTrusted`), so
  a workspace that becomes trusted reads the file on the next request. An ignored file is never
  opened.
- The notice is the existing host diagnostic `rules-file-invalid` with the new host problem
  `restricted` ("In Restricted Mode, a rules file inside the workspace or given as a relative path
  is ignored.", localized): the log gets it as a warning, the panel's banners show it with the
  other host diagnostics (WP16), and nothing pops up. The built-in rules still apply.
- Trusted workspaces keep resolving relative paths against the folder and reading files inside
  it. The setting's description and the manifest's description of the limited support in
  untrusted workspaces say so. A rules file per repository that the user set up on purpose
  applies again once the user trusts the folder.
- `rulesFile.test.ts` covers the decision (relative paths, files inside, links both ways, several
  folders, Windows case rules) and that nothing is read; `analysisClient.test.ts` the port and the
  diagnostic; `test/untrusted/restricted.test.ts` a relative path and an absolute path inside the
  folder in the user's own setting, in a real untrusted workspace.

The way the host carries it out (links resolved on both sides, the host problem `restricted` and
its notice) was confirmed by the owner on 2026-12-15.

## Consequences

- One rules format serves the engine, the editor's validation and the UI; adding a built-in rule
  changes `builtin-rule-ids.json`, and `test/repo/l10nCodes.test.ts` then asks for its texts on
  both sides.
- A broken rules file never silently disables built-in rules, and its diagnostic names the place
  without exposing the file's contents.
- The call graph (WP06) builds its `raises` and `catches` edges and their placeholders from
  `FunctionExceptions`, with the same results as the class anatomy's props.
- Results that depend on unknown calls say so (`sideEffectsComplete`); exceptions of the standard
  library and of packages stay out until a later phase models them.
- Many functions call a method of a value of unknown type, so `sideEffectsComplete` is often
  false.

## Alternatives considered

- TOML or YAML: not readable with Python 3.10's standard library without a new dependency.
- Vendoring `jsonschema`: its dependencies include a compiled wheel (ADR 007 vendors pure wheels
  only); the hand-written validator and its comparison test cost less.
- Applying the valid parts of a broken file: a partly applied file can switch off built-in rules
  the user did not mean to lose, and the result would depend on where the error sits.
- Side effects of callees with `via`, as for exceptions: the contract's `SideEffect` has no `via`,
  and the call graph shows the callees with their own side effects.
- Counting builtins and names from packages as unknown callees: nearly every function would be
  incomplete, and the rules already name the ones with side effects.
