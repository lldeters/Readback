# ADR 015: Jedi as resolution step 3, its safe configuration and the sandbox rules

- Status: Accepted
- Date: 2026-12-04

## Context

Spec 6.1.3 resolves calls in four steps; step 3 is Jedi, optional, for `obj.method()` calls whose
receiver's type steps 1 and 2 do not know ([ADR 013](013-python-analysis-model.md), D05). The
approved plan (D08, owner approval of 2026-11-08) turns it on by default
(`hearback.engine.useJedi`, restricted in untrusted workspaces), limits it to the call graph with a
time budget per request, and asks for a configuration that can never import or run workspace code,
plus three audit rules that ADR 003's hook lacks.

Jedi 0.20.1 and parso 0.8.7 are vendored ([ADR 007](007-vendoring.md)) and run in the engine's
process with `jedi.InterpreterEnvironment()` (ADR 003). Probes against the vendored sources on
Python 3.10 and 3.15 found these ways in which Jedi could run, read or write what it must not:

- `load_unsafe_extensions=True` imports compiled workspace modules: a native module reaches
  `dlopen`, and a sourceless `.pyc` runs. The default `False` keeps Jedi from importing anything
  outside the engine's own `sys.path`, and a project file cannot turn it on since Jedi 0.20.
- `get_default_project()` reads `.jedi/project.json` from the workspace, and `jedi.Interpreter`
  evaluates live objects; `auto_import_modules` (default `['gi']`) imports a module instead of
  parsing it.
- parso keeps its parse trees as pickles in `jedi.settings.cache_directory`, by default
  `~/.cache/jedi`. A pickle is loaded with `pickle.load()` when its mtime is not older than the
  source's, so a planted pickle runs any callable it names. The pickles of the engine's files hold
  only `parso.cache._NodeCacheItem` and 32 classes of `parso.python.tree`.
- Jedi opens the modules it follows and the stub candidates beside them (`client.pyi`) with a
  plain blocking `open()`: a FIFO of that name blocks the engine forever, without a point where a
  cancellation could stop it, and a link to `/dev/zero` would be read forever.
- The search for a parameter's arguments in other modules (`dynamic_params_for_other_modules`)
  walks the project folder from disk, hidden folders included, and reads up to 400 files that are
  not in the host's file set and ignore its unsaved texts.
- `infer()` on a method that a decorator wraps returns the wrapper's result: on
  `@functools.lru_cache` it took about a second to answer `NoneType`. `goto(..., follow_imports=True)`
  answered `Client.cached` in under a millisecond, and the same definitions as `infer()` for the
  other calls.
- Jedi's columns are code points; ast's are UTF-8 bytes (`größe.get()` resolves only with the
  code point column).
- Jedi raises the recursion limit to 3,000 while it runs, which on Python 3.10 and 3.11 can
  exhaust the main thread's C stack (the reason why `source.parse()` runs on a thread with a larger
  stack there).
- Measured cost (4-vCPU sandbox, 3.10 and 3.15): importing Jedi takes 70 to 160 ms; the first
  call of a Script 40 to 320 ms, or 0.5 to 0.85 s when it first reaches the standard library with
  a cold parso cache; later calls 0.2 to 30 ms.
- Measured in the review of milestone 4: parso parses about 0.1 to 0.15 MB per second, and Jedi
  reads every module it follows whatever its size. One `goto()` into a module of 0.9 MB, within
  the engine's limit, took 6 to 8.5 s; one of 8.4 MB, which the host withholds, 52 s and 2.4 GB,
  in which time a cancellation went unanswered; and as long as the parse never finishes, no
  pickle is written, so every request repeats it. A profile function (`sys.setprofile`) that
  checks a deadline made the same call four times slower (35 million events); a check in parso's
  tokenizer every 512 tokens costs nothing measurable and stops the call within milliseconds.
- Jedi also searches the folders that the analyzed code adds to `sys.path`
  (`sys.path.insert(0, ...)`, `jedi.inference.sys_path.check_sys_path_modifications()`, on every
  import, whatever `smart_sys_path` says), so a workspace could make it read and pickle files
  from any folder the user can read.
- `sys.stdlib_module_names` names the standard library modules of every platform: `winreg` and
  `msvcrt` on POSIX, `pwd` and `grp` on Windows, although the platform lacks them.

## Decision

### Where Jedi runs

Only `python/callGraph` uses Jedi (`python_analysis/jedi_support.py`), and only for the
`obj.method()` calls on a receiver of unknown type (`type-resolution-off` without step 3):

- outgoing, the calls of the functions whose calls the hops follow; a workspace function that Jedi
  finds is followed like any other;
- incoming, the calls of the candidate callers whose method name is the target's (the workspace
  index prefilters the candidates by the names they call).

The first such call of a request imports Jedi. A call graph without one, a call graph with
`useJedi` false and every other analysis load neither jedi nor parso (P1-028, P1-129).

### The configuration

```python
jedi.settings.auto_import_modules = []
jedi.settings.cache_directory = os.path.join(storage_directory, "jedi")
jedi.settings.dynamic_params_for_other_modules = False
project = jedi.Project(
    root, sys_path=[*standard_library, *source_roots], smart_sys_path=False,
    load_unsafe_extensions=False,
)
script = jedi.Script(text, path=file, project=project, environment=jedi.InterpreterEnvironment())
script.goto(line, codepoint_column, follow_imports=True)
```

- `standard_library` is the part of `sys.path` below the interpreter's base prefixes without
  site-packages and without the engine's folders; under `-I -S` that is the standard library and
  `lib-dynload`. No site-packages in 0.1.0.
- `source_roots` are the folders from which imports reach the modules as ADR 013 names them:
  `<folder>/src` and the folder, or for a root inside a chain of regular packages the folder above
  the chain (`SourceRoots.search_path()`).
- `text` is the engine's text of the file (the host's text first), so Jedi never reads the file it
  analyzes; it reads the other modules from disk.
- The folders that the analyzed code adds to `sys.path` are ignored:
  `jedi.inference.sys_path.check_sys_path_modifications` answers nothing (set when Jedi is
  imported).
- `jedi.Interpreter` and `get_default_project()` are never used; a test checks the module's names.
- Without `InitializeParams.storageDirectory`, or with a relative one, Jedi does not run
  (`jedi-unavailable`): it would write its pickles to the user's home.
- Every call into Jedi runs under `warnings.catch_warnings()` with warnings ignored, inside
  `sandbox.files_guarded()` with the request's `sandbox.FileLimits` (rule 4 below), and on
  Python 3.10 and 3.11 on the 255 MiB-stack thread of `source.on_deep_stack()`.
- Before Jedi is imported, `sysconfig.get_config_vars()` runs outside those limits. Importing
  Jedi imports `pydoc`, which asks `sysconfig` for the standard library's folder, and
  `sysconfig`'s first call reads macOS's version from
  `/System/Library/CoreServices/SystemVersion.plist` and keeps its configuration for the
  process; under the limits the read would be refused and logged, and the configuration would
  lack the version. The limits stay as they are.
- Then `sandbox.settle_uname()` computes `platform.uname()`, which `platform` keeps for the
  process and which importing Jedi asks for (`parso.cache` and `jedi.settings` choose their
  default cache folders by `platform.system()`). On Windows, Python 3.10 and 3.11, and later
  versions when WMI fails, run the `ver` command through a shell for the system's version, in
  three spellings; the hook refuses each like every process, and `platform` takes the version
  from `sys.getwindowsversion()` and answers `Windows`. These refusals are expected and logged at
  debug level only (see the sandbox rules), so a session that uses Jedi logs no warning for them.

### What an answer becomes

`goto()` on the last character of the method's name (its code point column) gives the
definitions the call can reach. Each becomes one inferred `calls` edge with
`CallEdgeProps.resolvedBy` `jedi`, up to eight per call:

- a function or method in a file of the request: the engine's symbol of the same qualified name
  in the engine's version of that module, so that a definition only the saved file has is no
  target; a class: the `__init__` that runs along its MRO, or the class node, as in step 2;
- a definition in the standard library (source or stub): the external node of its top-level
  package, with Jedi's full name in `ExternalProps.names`;
- a definition in `builtins`: no edge and no placeholder, as a builtin called by name;
- anything else (an attribute or property, a parameter, a file outside the request): nothing.

An edge that steps 1 and 2 also find keeps their confidence and has no `resolvedBy`. A call that
Jedi finds nothing for is `unknown-receiver-type`, one it did not examine
`type-resolution-skipped`.

### Budget and failures

- 1,500 ms of Jedi time per request (`BUDGET_MS`): the import, the Scripts and the calls count,
  the rest of the request does not. `Job.checkpoint()` runs before every call. Once the budget is
  spent, the remaining calls stay `type-resolution-skipped`, and the document gets one
  `jedi-budget-exceeded` (warning) with the budget and the number of calls left out.
- A call in progress is interrupted once it runs `GRACE_MS` (250 ms) past the rest of the budget,
  or when the request is cancelled: parso's tokenizer (`parso.grammar.tokenize_lines`, wrapped
  when Jedi is imported) checks the clock and the cancellation every `CHECK_TOKENS` (512) tokens,
  and four functions of Jedi's inference (`infer_node()`, `tree_name_to_values()`,
  `_AbstractUsedNamesFilter._filter()` and `LazyTreeValue.infer()`, wrapped the same way) check
  them on every call, and the check raises a private `BaseException`, which Jedi's
  `except Exception` handlers let pass. Parsing is where a cold call spends its seconds, but a
  module that parso has pickled is not tokenized again, and the inference over a large literal in
  it (`ITEMS = [A(), ...]` with 40,000 entries) took 3 to 5 s per call before it was watched. An
  interrupted
  call leaves its site `type-resolution-skipped` and counted in `jedi-budget-exceeded`, without
  `jedi-unavailable` and without cleaning the cache; a cancelled one ends the request with -32800.
  The Script and parso's in-memory trees are dropped, because the diff parser may have stopped
  halfway.
- Any exception from Jedi ends its use for the request: the remaining calls stay
  `type-resolution-skipped`, and the document gets one `jedi-unavailable` (warning) with the
  exception as `detail`. The first failure of an engine session also deletes
  `<storageDirectory>/jedi/CPython-3XY-*` (the pickles of the running Python), without following
  links, so that a damaged or planted pickle cannot fail every later request.

This record amends [ADR 005](005-engine-protocol.md): a long Jedi call is interrupted through
these checks; only a long sqlglot call still needs the process to be killed.

### Answers kept between requests

An answer with at least one definition is kept per engine session (at most 5,000), keyed by
(folder, file, SHA-256 of the text, line and column of the call, source roots). It is reused while
every file outside the interpreter that Jedi read in the request that found it (the paths of
parso's in-memory trees) has the same size and mtime_ns: Jedi's answer depends on those files too.
Answers without a definition are not kept. Only one Script exists at a time, because parso's diff
parser reuses the trees of a path between Scripts, and parso's in-memory trees are dropped after
each request; its pickles reload them in about 40 ms.

### The sandbox rules

**This record amends [ADR 003](003-engine-sandbox.md):** the audit hook refuses more than
processes, sockets and `ctypes`. `sandbox.install()` builds `Rules` from `sys.path` as it finds it: `engine/`, `engine/vendor/` and
the standard library (run_engine.py puts the first two there, `-S` leaves out site-packages). The
hook keeps refusing processes, sockets and `ctypes`, and applies four rules:

1. **`pickle.find_class`:** only a class defined in `parso.cache` or `parso.python.tree` (the
   module is loaded and the name is a class whose `__module__` is that module); `builtins.exec`,
   a function or module that the tree module imports, and dotted names are refused.
2. **`import`:** while `sys.path` holds an entry that is not one of the trusted ones (Jedi swaps
   `sys.path` while it searches or imports modules), only modules whose top-level name is a
   standard library module that this interpreter has may be imported: one that
   `importlib.machinery.PathFinder` finds in the trusted folders, a built-in one or one already
   loaded, computed once by `install()` before the hook is added (`available_stdlib()`, about
   3 ms). This keeps `traceback`'s lazy `_colorize` import on 3.15 working, while a name of
   another platform (`winreg` on POSIX) gets no exemption. An import whose file name (the second
   event of an extension module, which carries no `sys.path`) lies outside the trusted folders is
   always refused.
3. **`exec`:** a code object whose `co_filename` is an absolute path outside the trusted folders
   never runs. Pseudo names (`<string>`, `<frozen os>`) and relative names pass. A sourceless
   `.pyc` keeps the file name it was compiled with and can claim to be the standard library, so
   rule 2 is the second line against it, and `load_unsafe_extensions=False` the first.
4. **`open`, while `files_guarded()` is active** (around every call into Jedi): a FIFO, a socket
   or a block device, and a character device opened as a file object, are refused. With the
   request's `FileLimits`, a file opened as a file object is also refused when it lies outside
   the folders Jedi may read (the standard library, `engine/vendor/`, the cache folder and the
   request's source roots; an entry itself counts, such as `python310.zip`), when the host
   withholds it, and when it is larger than the engine's own limit (`MAX_FILE_BYTES`, 1 MiB)
   outside the standard library, `engine/vendor/` and the cache folder. Jedi takes such a refusal
   for a module or stub that does not exist. Descriptors that C code opens with mode `None` pass
   (`os.urandom()` opens `/dev/urandom` on some builds); Jedi and parso open files as file
   objects only. A path must lie below the folders both as spelled and with its links resolved
   (`sandbox.real_path()`, against the folders' resolved paths, so a workspace below a linked
   folder keeps working), and a link to a withheld file is withheld too. `os.stat()` and
   resolving links raise no audit event, so the hook may call them; a path it cannot check is
   left to `open()`.

A refusal raises `PermissionError` and logs one line with the module, file or path (for a link
out of the folders also the path it resolves to), never the environment; of each value longer
than 120 characters the line shows the first 40 and the last 77 characters, so that it stays
bounded and still names the file (`sandbox.shown()`). The line is a warning,
with one exception: while `sandbox.settle_uname()` runs `platform.uname()` before Jedi is
imported, a process start on its thread is refused as always but logged at debug level, as the
expected refusal of `platform`'s version probe. A socket or `ctypes` in that call, a process on
another thread and every process start at any other time keep their warning, and
`settle_uname()` never runs before the hook is installed, where the command would really start.
Jedi turns some refusals into "nothing found" (a module it cannot load, a stub it cannot open) and
passes others out of `goto()`, which ends its use for the request.

The rules are tested in-process (the rule functions, and `SandboxHook` objects that are never
installed), and end to end in fresh processes with the real hook: the traps of the plan written
into a temporary workspace (`gi/__init__.py`, `.jedi/project.json`, `sitecustomize.py`,
`usercustomize.py`, a `.pth` file, `conftest.py` with a pytest plugin, `pytest.py`, sourceless
`.pyc` files that claim to be `json`, one of them named like a standard library module the
platform lacks (`winreg.pyc`, `pwd.pyc` on Windows), a native module copied from the interpreter,
a planted pickle, and on POSIX FIFOs named `client.pyi` and `aaa.py`) leave no marker; with
`load_unsafe_extensions` forced on, the import rules still refuse the native module and both
`.pyc` files; a module above the size limit and a withheld one are refused while Jedi runs; on
POSIX a workspace module that links to a file outside the folders, or to `/proc/self/environ`, is
refused and never pickled, and the cache folder has mode 0700; two engines with one storage
directory run every analysis without a refusal, and the second loads parso's pickles without
writing or deleting one; and an engine whose `platform` takes Windows' way to the `ver` command
logs those refusals at debug level only, before the file limits apply. The tests that assert a
refusal's line put their files below a folder whose path is longer than 120 characters, as below
macOS's temporary folder, and expect the path as `sandbox.shown()` shortens it.

### Refinements of the approved plan

To be reported to the owner for confirmation:

- **`goto(follow_imports=True)`.** The plan names `jedi.Script` but no method; `goto` answers
  decorated methods correctly and fast, where `infer` does not. It stops at an attribute that holds
  a callable (`self.handler = handler; obj.handler()`), which stays `unknown-receiver-type`.
- **`dynamic_params_for_other_modules = False`.** Beyond the plan's settings: Jedi's search for
  arguments stays in the module, so it never reads files outside the request's file set or the
  host's texts. `def untyped(u): u.get()` resolves only through callers in its own module.
- **The `open` rule** is a fourth rule beyond the plan's three. Without it, a FIFO named like a
  stub hangs the engine, which the plan's risk list asks the bounded readers to prevent.
- **The pickle rule** checks the class, not only the module: the plan's allowlist of two modules
  would also admit the functions and modules they import.
- **The import rule** also refuses an extension module whose file lies outside the trusted folders,
  because that event carries no `sys.path`; on Python 3.10, `importlib.import_module()` raises no
  `import` event at all, so the `exec` rule and `load_unsafe_extensions=False` cover that path.
- **The `exec` rule** judges absolute file names only; pseudo names and relative names pass, and a
  forged `.pyc` name passes it (rule 2 refuses its import).
- **The cache of answers** is keyed by (folder, file, SHA-256, site, source roots) as the plan
  says, and in addition checked against the files Jedi read, because Jedi reads other modules from
  disk; answers without a definition are not kept.
- **The cleaning after a failure** happens once per engine session, for any exception as the plan
  says, refusals and `RecursionError` included; parso's in-memory trees are dropped with it.
- **No storage directory, no Jedi:** `jedi-unavailable` instead of Jedi's default cache in the
  user's home.
- **The deep-stack thread** on Python 3.10 and 3.11, as for parsing.
- **One edge per definition**, up to eight, for calls with alternatives
  (`x = A() if c else B(); x.run()`); builtins give no edge; definitions outside the request's
  files, attributes and properties give none.
- **The budget counts Jedi's time**, not the request's; both diagnostics have the severity
  warning, and `jedi-budget-exceeded` counts each call left out once.
- **`resolvedBy` only on edges that steps 1 and 2 do not find**; an edge found both ways keeps
  their confidence.
- **Only one Script at a time and no parse trees between requests**, so that parso's diff parser
  never changes a tree that another Script holds, and memory stays bounded.

### Refinements of the review of milestone 4

To be reported to the owner for confirmation:

- **Interrupting a call.** The plan's budget is checked between calls; a call that runs past the
  rest of the budget by `GRACE_MS` (250 ms), or past a cancellation, is now interrupted through
  parso's tokenizer and, since the integration of milestone 4, through four functions of Jedi's
  inference, and its site counts as left out by the budget. Jedi's time per request is thus at
  most about `BUDGET_MS` + `GRACE_MS`. The integration review found the tokenizer alone
  insufficient: with a 200 KB module pickled, one `goto()` ran 3.3 to 5.3 s against a 1.75 s
  deadline and a cancellation waited 1.5 to 3.6 s; with the inference checks the call ends at
  the deadline and a cancellation is answered in milliseconds.
- **The `open` rule's limits.** While Jedi runs, it may open files only below the standard
  library, the vendored packages, its cache folder and the source roots, never a withheld file,
  and no file above 1 MiB outside the first three. The plan's rules name no limits on what Jedi
  reads; the engine cannot use a module above its limit anyway.
- **No `sys.path` modifications.** Jedi ignores the folders the analyzed code adds to
  `sys.path`; the plan's search path is the standard library and the source roots only.
- **Links and the cache folder** (integration of milestone 4). The `open` rule resolved no links,
  because the engine's own reader follows them; but the engine keeps a text in memory, while
  parso pickles the text of every file Jedi parses into the cache folder, with the default umask
  (0644 files, a 0755 folder). The review found that a workspace file linking to a credentials
  file elsewhere, or to `/proc/self/environ` (an empty regular file to `stat()`, which holds the
  engine's environment), passed the folder and size checks and landed in a pickle in plain text,
  also in Restricted Mode once a call graph was opened. Now a path must lie below the folders
  with its links resolved as well, and `<storageDirectory>/jedi` is created with mode 0700 (an
  existing one is set to it; on Windows the mode sets only the read-only flag).
- **The import rule's exemption** covers the standard library modules this interpreter has, not
  every name of `sys.stdlib_module_names`; the plan says "stdlib module names stay exempt".

### Refinements of the CI fixes of milestone 4

To be reported to the owner for confirmation:

- **`platform`'s version probe is refused quietly.** ADR 003 lets a library that tries to start a
  process fail loudly, with a warning in the log. On Windows with Python 3.10 and 3.11, importing
  Jedi made `platform.uname()` try the `ver` command three times (`ver`, `command /c ver`,
  `cmd /c ver`), so every engine session that used Jedi logged three warnings about a probe that
  is harmless and refused anyway. The engine now computes `platform.uname()` itself before
  importing Jedi (`sandbox.settle_uname()`); the hook still refuses the command, and logs the
  refusal at debug level instead of as a warning, but only for process events, only on the thread
  of that call and only while it runs. `platform`'s answer is the one it gives whenever the
  command fails: system `Windows`, the version from `sys.getwindowsversion()`.

## Consequences

- With the default `useJedi` true, `c = Client(); c.get()` resolves to `Client.get` (P1-070);
  with false it stays `type-resolution-off`.
- A cold first request that reaches the standard library can spend most of the budget on one call;
  later requests reuse the pickles and the kept answers. On slow machines `jedi-budget-exceeded`
  is expected for large call graphs.
- Jedi reads other workspace modules from disk, so an unsaved change in another file reaches step
  3 only through the engine's version of the target module (a removed method is no target, a new
  one is not found).
- The standard library comes first on Jedi's search path, as the plan fixes, so a workspace module
  that shadows a standard library name is invisible to Jedi, while steps 1 and 2 prefer it
  (ADR 013).
- parso's pickles hold the parse trees, and so the text, of the workspace files Jedi read, in the
  extension's global storage (`engine/jedi`, readable by the user only). parso deletes pickles not
  used for 30 days.
- The audit hook stays defense in depth (ADR 003): native code can bypass it, and the real
  guarantee is the configuration, which never imports or runs workspace code.

## Alternatives considered

- **`infer()` instead of `goto()`:** follows assignments, but answers decorated methods with their
  wrapper's result type and is up to a thousand times slower on them.
- **Jedi in a subprocess:** ADR 003 forbids processes; the engine stays a single process.
- **Jedi's dynamic parameter search across modules:** resolves more untyped parameters, but reads
  files outside the request from disk and costs time against the budget.
- **An allowlist of modules for the pickle rule, as the plan wrote it:** admits whatever the two
  modules import.
- **Leaving large files to Jedi:** Jedi crops files at 10 MB only after reading them, and one
  call into a large module took up to 52 s; a refused file is a missing module for Jedi, so its
  use goes on for the other calls.
- **A profile function or `sys.monitoring` as the deadline:** `sys.setprofile` made Jedi four
  times slower; `sys.monitoring` exists only from Python 3.12. The tokenizer covers parsing on
  every version at no measurable cost.
- **Replacing `platform._syscmd_ver` while `platform.uname()` runs, or seeding
  `platform._uname_cache`** (instead of the quiet refusal): both are private names, the cache has
  no public setter (`platform.invalidate_caches()`, public since Python 3.14, only clears it),
  and the replacement would miss any other probe a later version makes; CPython's main branch
  already changed when `_syscmd_ver()` runs.
- **Computing the system's name and version from `sys.getwindowsversion()` ourselves:** would
  copy `platform`'s tables of Windows releases, which differ between Python 3.10 and 3.15, and
  would still need the private cache for `parso` and `jedi` to see the answer.
- **Computing `platform.uname()` before the hook is installed:** would start `cmd /c ver` as a
  real process.
- **A light type inference of our own before Jedi:** custom code next to a maintained library and
  a deviation from spec 6.1.3 (the plan's open question, not in 0.1.0).
