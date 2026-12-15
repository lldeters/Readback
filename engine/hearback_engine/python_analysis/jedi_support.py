"""Resolution step 3 (spec 6.1.3, D08, ADR 015): ``obj.method()`` calls through Jedi, configured
so that it never imports or runs the code it reads.

Only python/callGraph uses it, and only for the ``obj.method()`` sites that steps 1 and 2 leave
open because the receiver's type is unknown: outgoing, the sites of the functions whose calls the
hops follow; incoming, the sites of the candidate callers whose method name is the target's
(prefiltered by the workspace index). The first such site of a request imports jedi, so a call
graph without one, with options.useJedi false or any other analysis loads neither jedi nor parso
(P1-028, P1-129).

The configuration (ADR 015):

- ``jedi.Script(text, path=file, project=jedi.Project(folder, sys_path=[standard library...,
  source roots], smart_sys_path=False, load_unsafe_extensions=False),
  environment=jedi.InterpreterEnvironment())``: Jedi runs in the engine's process without a
  subprocess, looks for modules only in the standard library and the folder's source roots (no
  site-packages, no parent folders), and never imports a compiled module from outside the
  engine's own sys.path. The text is the engine's (the host's text first); Jedi never reads the
  file itself. jedi.Interpreter and get_default_project() (which reads ``.jedi/project.json``)
  are never used. The folders that the analyzed code adds to ``sys.path`` (``sys.path.insert(0,
  ...)``), which Jedi would search too, are ignored (_configure()).
- jedi.settings: ``auto_import_modules = []``, so no module is imported instead of parsed;
  ``cache_directory = <storageDirectory>/jedi``, where parso keeps its pickles (the parse trees of
  the files Jedi read; without a storageDirectory Jedi does not run, rather than write to the
  user's home), a folder only its owner may read (private_folder());
  ``dynamic_params_for_other_modules = False``, so Jedi's search for the arguments of a parameter
  stays in its module instead of walking the workspace folder from disk.
- Every call into Jedi runs under ``warnings.catch_warnings()`` with warnings ignored, inside
  sandbox.files_guarded() with the request's sandbox.FileLimits (no FIFO or device can block it;
  it may open files only below the standard library, the vendored packages, its cache folder and
  the source roots, as spelled and with links resolved, never a file the host withholds, and no
  workspace file above the engine's size limit), and on Python 3.10 and 3.11 on the deep-stack
  thread of source.on_deep_stack(), because Jedi raises the recursion limit to 3,000. sysconfig
  computes its configuration and platform its uname(), which importing Jedi asks for, before the
  limits apply: on macOS sysconfig reads a system file, and on Windows platform tries the ``ver``
  command, which the sandbox refuses quietly (sandbox.settle_uname()).
- ``goto(line, column, follow_imports=True)`` on the method's name gives the definitions the call
  can reach, also for a method that a decorator wraps. A function or class in a file of the request
  maps to the engine's symbol of the same qualified name in the engine's version of that module
  (Jedi reads other files from disk, while the engine takes the host's texts first); one in the
  standard library (source or stub) is external, one in builtins is no call target. Anything else
  (a property, an attribute, a file outside the request) answers nothing.

The budget: BUDGET_MS of Jedi time per request (the import, the Scripts and the calls), with
Job.checkpoint() before every call. The sites after it is spent stay unexamined
(type-resolution-skipped), and the document gets one jedi-budget-exceeded. A single call that
runs past the rest of the budget plus GRACE_MS, or past a cancellation, is interrupted: parso's
tokenizer checks the clock and the request's cancellation every CHECK_TOKENS tokens, and so do
four functions of Jedi's inference on every call (_adapt()), since a module parso has pickled is
not tokenized again and the inference over a large literal in it can take seconds. An interrupted
call leaves its site unexamined like the budget, or ends the request with the cancellation. On any
exception the request continues without Jedi (a Script that raised once answers nothing
afterwards): the remaining sites stay unexamined and the document gets jedi-unavailable with the
exception. The first failure of an engine session also deletes ``<cache>/CPython-3XY-*``, so a
damaged or planted pickle cannot fail every later request.

Answers are kept per engine session, keyed by (folder, file, SHA-256 of the text, site), only when
Jedi found something, and reused while every workspace file that Jedi read in the request that
found them is unchanged on disk (size and mtime_ns): Jedi's answer depends on those files too.
Only one Script exists at a time, because parso's diff parser reuses trees between Scripts, and
parso's in-memory trees are dropped after each request (its pickles reload them in tens of
milliseconds).
"""

from __future__ import annotations

import ast
import functools
import logging
import os
import platform
import shutil
import sys
import sysconfig
import time
import warnings
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Literal, TypeVar

from hearback_engine import graph, runtime_info, sandbox
from hearback_engine.cache import LruCache
from hearback_engine.python_analysis.modules import path_key
from hearback_engine.python_analysis.source import on_deep_stack
from hearback_engine.workspace import MAX_FILE_BYTES

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import Diagnostic
    from hearback_engine.python_analysis.modules import Module

log = logging.getLogger("hearback.jedi")

T = TypeVar("T")

# Jedi's time per request, in milliseconds (D08).
BUDGET_MS: Final = 1500
# How long a call may run past the rest of the budget before it is interrupted, in milliseconds.
GRACE_MS: Final = 250
# parso's tokenizer checks the deadline and the cancellation after this many tokens.
CHECK_TOKENS: Final = 512
# Answers kept per engine session.
ANSWER_CAPACITY: Final = 5_000
# Definitions kept per site: alternatives such as x = A() if c else B() give one each.
MAX_TARGETS: Final = 8
# The folder below storageDirectory that holds parso's pickles.
CACHE_FOLDER: Final = "jedi"
# The kinds of definition a call can reach (jedi.api.classes.Name.type).
CALLABLE_TYPES: Final = frozenset({"function", "class"})
# Python 3.10 and 3.11 recurse in C for Python calls; Jedi raises the recursion limit to 3,000.
_DEEP_STACK: Final = sys.version_info < (3, 12)
# The folders of site-packages, which never belong to the standard library.
_PACKAGE_FOLDERS: Final = frozenset({"site-packages", "dist-packages"})

JediTargetKind = Literal["workspace", "external", "builtin"]


@dataclass(frozen=True, slots=True, order=True)
class JediTarget:
    """A definition a call can reach.

    - workspace: ``name`` is its qualified name in its module (``Client.get``), ``file`` the file
      as the request names it.
    - external: ``name`` is its full dotted name in the standard library
      (``json.decoder.JSONDecoder.decode``).
    - builtin: ``name`` is its full dotted name in builtins (``builtins.list.append``); builtins are
      no call targets.
    """

    kind: JediTargetKind
    name: str
    file: str | None = None


Answer = tuple[JediTarget, ...]
# (size, mtime_ns), None for a file that os.stat() cannot see.
Signature = tuple[int, int] | None
# (folder, file key, SHA-256 of the text, line, code point column, search path)
_Key = tuple[str, str, str, int, int, tuple[str, ...]]


@dataclass(frozen=True, slots=True)
class _Stored:
    """An answer, and the workspace files Jedi had read when it found it, with their signatures."""

    answer: Answer
    reads: tuple[tuple[str, Signature], ...]


class JediState:
    """What one engine session keeps for Jedi (analysis.Session.jedi): the answers, and whether
    the first failure already cleaned the cache folder."""

    def __init__(self) -> None:
        self.answers: LruCache[_Key, _Stored] = LruCache(ANSWER_CAPACITY)
        self.cleaned = False


class _Unavailable(Exception):
    """Jedi cannot run for this request."""


class _Interrupted(BaseException):
    """Raised inside Jedi when its call ran out of time or the request was cancelled; a
    BaseException, so that Jedi's own ``except Exception`` handlers let it pass."""

    def __init__(self, *, cancelled: bool) -> None:
        super().__init__("cancelled" if cancelled else "out of time")
        self.cancelled = cancelled


class _Watch:
    """The deadline and the cancellation of the Jedi call in progress, which the tokenizer checks
    (_watched()); None between calls. The engine serves one request at a time."""

    def __init__(self) -> None:
        self.deadline: float | None = None
        self.clock: Callable[[], float] = time.perf_counter
        self.cancelled: Callable[[], bool] = lambda: False

    def check(self) -> None:
        deadline = self.deadline
        if deadline is None:
            return
        if self.cancelled():
            raise _Interrupted(cancelled=True)
        if self.clock() > deadline:
            raise _Interrupted(cancelled=False)


_WATCH: Final = _Watch()


class JediRequest:
    """Jedi for one call-graph request. close() must follow, also after a cancellation."""

    def __init__(  # noqa: PLR0913 - the parts of one request
        self,
        state: JediState,
        job: Job,
        *,
        root: str,
        files: Iterable[str],
        search_path: Sequence[str],
        storage: str | None,
        withheld: Iterable[str] = (),
        budget_ms: int | None = None,
        clock: Callable[[], float] = time.perf_counter,
    ) -> None:
        """``withheld`` are the request's files whose text the host withholds; ``budget_ms``
        defaults to BUDGET_MS."""
        self._state = state
        self._job = job
        self._root = root
        self._files = {path_key(file): file for file in files}
        self._search_path = tuple(search_path)
        self._storage = storage
        self._withheld = tuple(withheld)
        self._limits: sandbox.FileLimits | None = None
        self.budget_ms = BUDGET_MS if budget_ms is None else budget_ms
        self._clock = clock
        self._spent = 0.0
        # Jedi itself, once the first site imported it, and the configuration of this request.
        self._jedi: Any = None
        self._project: Any = None
        self._environment: Any = None
        # The one Script: (file, digest, Script).
        self._script: tuple[str, str, Any] | None = None
        self._failure: str | None = None
        # The answers of this request, and those Jedi found in it (stored by close()).
        self._answers: dict[_Key, Answer] = {}
        self._new: dict[_Key, Answer] = {}
        # The sites left unexamined because the budget was spent.
        self._budget_skipped: set[_Key] = set()
        self._signatures: dict[str, Signature] = {}

    # -- the call graph's side ------------------------------------------------------------------

    def resolve(self, module: Module, callee: ast.Attribute) -> Answer | None:
        """The definitions the call of ``callee`` (``<receiver>.<method>`` in the text of
        ``module``) can reach: empty when Jedi found none, None when the site stays unexamined
        because the budget is spent or Jedi failed."""
        place = _place(module, callee)
        if place is None:  # no position Jedi could take: nothing to find
            return ()
        line, column = place
        key: _Key = (
            path_key(self._root),
            path_key(module.file),
            module.source.digest,
            line,
            column,
            self._search_path,
        )
        known = self._known(key)
        if known is not None:
            return known
        if self._failure is None:
            self._job.checkpoint()
            if self._spent * 1000 < self.budget_ms:
                return self._examine(key, module, line, column)
            self._budget_skipped.add(key)
        return None

    def diagnostics(self) -> list[Diagnostic]:
        """jedi-unavailable after a failure, jedi-budget-exceeded when sites stayed unexamined
        because the budget was spent."""
        found: list[Diagnostic] = []
        if self._failure is not None:
            detail = self._failure
            found.append(
                {
                    "severity": "warning",
                    "code": "jedi-unavailable",
                    "message": f"Jedi failed, so the call graph is built without it: {detail}",
                    "args": {"detail": detail},
                }
            )
        if self._budget_skipped:
            skipped = len(self._budget_skipped)
            found.append(
                {
                    "severity": "warning",
                    "code": "jedi-budget-exceeded",
                    "message": (
                        f"Jedi's time budget of {self.budget_ms} ms ran out; call sites left "
                        f"unresolved: {skipped}."
                    ),
                    "args": {"budgetMs": self.budget_ms, "skipped": skipped},
                }
            )
        return found

    @property
    def spent_ms(self) -> float:
        """Jedi's time in this request so far, in milliseconds."""
        return self._spent * 1000

    def close(self) -> None:
        """Keep the answers Jedi found, with the files it read, and drop Jedi's trees."""
        self._script = None
        if self._jedi is None:
            return
        if self._failure is None and self._new:
            reads = self._reads()
            for key, answer in self._new.items():
                self._state.answers.put(key, _Stored(answer, reads))
        self._new.clear()
        _drop_trees()

    # -- Jedi -----------------------------------------------------------------------------------

    def _known(self, key: _Key) -> Answer | None:
        """The answer of this request or of an earlier one whose files are unchanged."""
        found = self._answers.get(key)
        if found is None:
            stored = self._state.answers.get(key)
            if stored is not None and self._unchanged(stored.reads):
                found = self._answers[key] = stored.answer
        return found

    def _examine(self, key: _Key, module: Module, line: int, column: int) -> Answer | None:
        """Ask Jedi; None after a failure or when the call ran out of time."""
        try:
            answer = self._goto(module, line, column)
        except _Interrupted as interruption:
            # Jedi may have changed parso's trees halfway: start afresh with the next Script.
            self._script = None
            _drop_trees()
            if interruption.cancelled:
                self._job.checkpoint()
            self._budget_skipped.add(key)
            log.info("Jedi ran out of time at %s:%d:%d.", module.file, line, column)
            return None
        except Exception as error:  # noqa: BLE001 - any failure of Jedi ends its use here
            self._fail(error)
            return None
        self._answers[key] = answer
        if answer:
            self._new[key] = answer
        return answer

    def _goto(self, module: Module, line: int, column: int) -> Answer:
        self._configure()
        script = self._script_of(module)
        return self._call(lambda: self._answer(script.goto(line, column, follow_imports=True)))

    def _configure(self) -> None:
        """Import and configure Jedi on the request's first site."""
        if self._jedi is not None:
            return
        storage = self._storage
        if storage is None or not os.path.isabs(storage):  # noqa: PTH117 - the host's string
            msg = "the engine has no storage directory for Jedi's cache"
            raise _Unavailable(msg)
        cache = os.path.join(storage, CACHE_FOLDER)  # noqa: PTH118
        private_folder(cache)
        stable_folders = [*standard_library(), str(runtime_info.VENDOR_DIR), cache]
        self._limits = sandbox.FileLimits.of(
            folders=[*stable_folders, *self._search_path],
            unlimited=stable_folders,
            max_bytes=MAX_FILE_BYTES,
            refused=self._withheld,
        )
        _settle_standard_library()
        jedi = self._call(_import_jedi)
        jedi.settings.auto_import_modules = []
        jedi.settings.cache_directory = cache
        jedi.settings.dynamic_params_for_other_modules = False
        sys_path = [*standard_library(), *self._search_path]
        self._project = jedi.Project(
            self._root, sys_path=sys_path, smart_sys_path=False, load_unsafe_extensions=False
        )
        self._environment = jedi.InterpreterEnvironment()
        self._jedi = jedi

    def _script_of(self, module: Module) -> Any:
        """The Script of ``module``'s text, replacing the one of another file."""
        source = module.source
        current = self._script
        if current is not None and current[0] == module.file and current[1] == source.digest:
            return current[2]
        self._script = None
        script = self._call(
            lambda: self._jedi.Script(
                source.text,
                path=module.file,
                project=self._project,
                environment=self._environment,
            )
        )
        self._script = (module.file, source.digest, script)
        return script

    def _call(self, action: Callable[[], T]) -> T:
        """``action`` with Jedi's guards, on the deep-stack thread where needed, counted against
        the budget, and interrupted once it runs GRACE_MS past the rest of the budget or the
        request is cancelled."""
        started = self._clock()
        remaining = max(self.budget_ms / 1000 - self._spent, 0.0)
        _WATCH.clock = self._clock
        _WATCH.cancelled = lambda: self._job.context.cancelled
        _WATCH.deadline = started + remaining + GRACE_MS / 1000
        limits = self._limits

        def guarded() -> T:
            return _guarded(action, limits)

        try:
            return on_deep_stack(guarded) if _DEEP_STACK else guarded()
        finally:
            _WATCH.deadline = None
            self._spent += self._clock() - started

    def _answer(self, names: Iterable[Any]) -> Answer:
        found = {target for name in names if (target := self._target(name)) is not None}
        return tuple(sorted(found)[:MAX_TARGETS])

    def _target(self, name: Any) -> JediTarget | None:
        """What a definition that goto() found is for the call graph."""
        full, module_name = name.full_name, name.module_name
        if name.type not in CALLABLE_TYPES or not isinstance(full, str) or not full:
            return None
        path = name.module_path
        if path is not None:
            file = self._files.get(path_key(str(path)))
            if file is not None:
                prefix = f"{module_name}."
                if not module_name or not full.startswith(prefix):
                    return None
                return JediTarget("workspace", full[len(prefix) :], file)
            if not stable(str(path)):  # a file outside the request: not part of the workspace
                return None
        if full.startswith("builtins."):
            return JediTarget("builtin", full)
        return JediTarget("external", full)

    def _fail(self, error: Exception) -> None:
        """Continue without Jedi; the session's first failure cleans the cache folder."""
        text = str(error) if isinstance(error, _Unavailable) else f"{type(error).__name__}: {error}"
        self._failure = graph.shorten(text, graph.MAX_REASON)
        self._script = None
        log.warning("Jedi failed, the call graph continues without it: %s", self._failure)
        if isinstance(error, _Unavailable):
            return
        _drop_trees()
        if not self._state.cleaned and self._storage is not None:
            self._state.cleaned = True
            clean_cache(Path(self._storage, CACHE_FOLDER))

    # -- answers of earlier requests ------------------------------------------------------------

    def _unchanged(self, reads: Iterable[tuple[str, Signature]]) -> bool:
        return all(self._signature(path) == signature for path, signature in reads)

    def _signature(self, path: str) -> Signature:
        if path not in self._signatures:
            self._signatures[path] = signature(path)
        return self._signatures[path]

    def _reads(self) -> tuple[tuple[str, Signature], ...]:
        """The files outside the interpreter that Jedi read in this request (parso's trees), with
        their signatures now."""
        from parso import cache  # noqa: PLC0415 - imported with jedi

        paths = {str(path) for trees in cache.parser_cache.values() for path in trees if path}
        return tuple(sorted((path, signature(path)) for path in paths if not stable(path)))


# --- Helpers ------------------------------------------------------------------------------------


def _settle_standard_library() -> None:
    """Let the standard library compute what importing Jedi asks it for, before the file limits
    apply. jedi.api.keywords imports pydoc, whose class Doc asks sysconfig for the standard
    library's folder; sysconfig's first call computes its configuration and keeps it, and on macOS
    it reads the system's version from /System/Library/CoreServices/SystemVersion.plist for that
    (_osx_support). Under the limits that file lies outside the folders Jedi may read: the refusal
    would be logged, and the session would keep a configuration without the version, as for a Mac
    OS X 10.3 without universal builds.

    parso.cache and jedi.settings ask platform.system() when they are imported, and platform keeps
    its uname(). On Windows, Python 3.10 and 3.11 (and later versions when WMI fails) try the ver
    command for the system's version: the sandbox refuses it, and sandbox.settle_uname() keeps the
    expected refusal out of the warnings."""
    sysconfig.get_config_vars()
    sandbox.settle_uname()


def _import_jedi() -> Any:
    import jedi  # noqa: PLC0415 - loaded by the first site that needs it (P1-028)

    _adapt(jedi)
    return jedi


def _adapt(jedi: Any) -> None:
    """Jedi's changes for the engine, made once: parso's tokenizer and Jedi's inference check
    _WATCH, and the folders that the analyzed code adds to sys.path are ignored. Jedi would
    otherwise search them (they can be any folder the user can read) and keep the parse trees of
    what it found there in its cache, whatever smart_sys_path says (jedi.inference.imports reads
    them through jedi.inference.sys_path.check_sys_path_modifications on every import).

    The inference needs checks of its own: once parso has pickled a module, a goto() on a receiver
    whose type comes from a large literal there (ITEMS = [A(), ...] with 40,000 entries) spends
    seconds in infer_node(), tree_name_to_values(), the name filters and LazyTreeValue.infer()
    without tokenizing anything. Jedi's own code calls these through their module or class at
    run time (most imports of them are local), so replacing the attributes reaches it."""
    import parso.grammar  # noqa: PLC0415 - imported with jedi
    from jedi.inference import filters, lazy_value, syntax_tree, sys_path  # noqa: PLC0415

    sys_path.check_sys_path_modifications = _no_sys_path_modifications
    grammar: Any = parso.grammar
    if not getattr(grammar.tokenize_lines, "hearback_watched", False):
        grammar.tokenize_lines = _watched(grammar.tokenize_lines)
    inference: tuple[tuple[Any, str], ...] = (
        (syntax_tree, "infer_node"),
        (syntax_tree, "tree_name_to_values"),
        (filters._AbstractUsedNamesFilter, "_filter"),
        (lazy_value.LazyTreeValue, "infer"),
    )
    for owner, name in inference:
        function = getattr(owner, name)
        if not getattr(function, "hearback_watched", False):
            setattr(owner, name, _checked(function))


def _no_sys_path_modifications(_module_context: object) -> list[str]:
    return []


def _watched(tokenize_lines: Callable[..., Iterator[T]]) -> Callable[..., Iterator[T]]:
    """parso's tokenizer, checking _WATCH every CHECK_TOKENS tokens while a call is watched."""

    @functools.wraps(tokenize_lines)
    def watched(*args: Any, **kwargs: Any) -> Iterator[T]:
        tokens = tokenize_lines(*args, **kwargs)
        if _WATCH.deadline is None:
            yield from tokens
            return
        count = 0
        for token in tokens:
            count += 1
            if count >= CHECK_TOKENS:
                count = 0
                _WATCH.check()
            yield token

    watched.hearback_watched = True  # type: ignore[attr-defined]
    return watched


def _checked(function: Callable[..., T]) -> Callable[..., T]:
    """A function of Jedi's inference that checks _WATCH before each call while a call is
    watched: one read of the deadline outside calls, and the clock and the cancellation inside."""

    @functools.wraps(function)
    def checked(*args: Any, **kwargs: Any) -> T:
        if _WATCH.deadline is not None:
            _WATCH.check()
        return function(*args, **kwargs)

    checked.hearback_watched = True  # type: ignore[attr-defined]
    return checked


def _guarded(action: Callable[[], T], limits: sandbox.FileLimits | None = None) -> T:
    with sandbox.files_guarded(limits), warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return action()


def _drop_trees() -> None:
    """Forget parso's in-memory trees, if parso is loaded; its pickles stay."""
    cache = sys.modules.get("parso.cache")
    if cache is not None:
        cache.parser_cache.clear()


def _place(module: Module, callee: ast.Attribute) -> tuple[int, int] | None:
    """Jedi's position of the method name in ``callee``: its 1-based line and the code point
    column of its last character, None when the text holds no name character there."""
    line, end = callee.end_lineno, callee.end_col_offset
    if line is None or end is None:
        return None
    lines = module.source.lines
    column = lines.codepoint_column(line, end) - 1
    text = lines.line(line - 1)
    if not 0 <= column < len(text) or not f"a{text[column]}".isidentifier():
        return None
    return line, column


def signature(path: str) -> Signature:
    """(size, mtime_ns) of ``path``, None when os.stat() fails."""
    try:
        status = os.stat(path)  # noqa: PTH116 - the path as parso keeps it
    except (OSError, ValueError):
        return None
    return status.st_size, status.st_mtime_ns


def standard_library() -> list[str]:
    """The entries of sys.path that hold the standard library: those below the interpreter's base
    prefixes, without site-packages and without the engine's own folders."""
    bases = {_normal(sys.base_prefix), _normal(sys.base_exec_prefix)}
    own = {_normal(str(runtime_info.ENGINE_DIR)), _normal(str(runtime_info.VENDOR_DIR))}
    found: list[str] = []
    for entry in sys.path:
        if not isinstance(entry, str) or not entry:
            continue
        normal = _normal(entry)
        if normal in own or _PACKAGE_FOLDERS & {part.lower() for part in Path(normal).parts}:
            continue
        if any(normal == base or normal.startswith(base + os.sep) for base in bases):
            found.append(entry)
    return found


def stable(path: str) -> bool:
    """``path`` belongs to the interpreter's standard library or to the vendored packages (Jedi's
    typeshed stubs): files that do not change while the engine runs."""
    return _normal(path).startswith(_stable_prefixes())


@functools.cache
def _stable_prefixes() -> tuple[str, ...]:
    """The folders of stable(), once sys.path is final (the first request)."""
    roots = [*standard_library(), str(runtime_info.VENDOR_DIR)]
    return tuple(_normal(root) + os.sep for root in roots)


def _normal(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))  # noqa: PTH100 - links are not resolved


def private_folder(folder: str) -> None:
    """Create ``folder`` (Jedi's cache) readable by its owner only, and make an existing one so:
    parso's pickles hold the text of every file Jedi parsed, and the umask would let other users
    of a shared machine read them. On Windows the mode sets only the read-only flag."""
    path = Path(folder)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)


def clean_cache(folder: Path) -> None:
    """Delete the pickles of this interpreter's version below ``folder`` (``CPython-310-33``),
    without following links; failures are logged and ignored."""
    tag = f"{platform.python_implementation()}-{sys.version_info[0]}{sys.version_info[1]}-"
    try:
        entries = [entry for entry in folder.iterdir() if entry.name.startswith(tag)]
    except OSError as error:
        log.info("Jedi's cache %s could not be listed: %s", folder, error)
        return
    for entry in entries:
        try:
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        except OSError as error:
            log.info("Jedi's cache entry %s could not be deleted: %s", entry, error)
        else:
            log.info("Deleted Jedi's cache entry %s.", entry)
