"""python/indexFiles: the workspace index of per-file summaries, and the reverse index of callers
that the call graph builds from it (P1-021, P1-022, P1-067, ADR 013).

A summary holds what a file defines (its functions, methods and classes with their ids), what it
imports (the bindings of its import statements and its dynamic imports, with their flags and the
range of the statement or call), the calls in the code of each function with their syntactic form
and the name they call: ``f`` for ``f()``, ``m`` for ``a.b.m()`` and ``super().m()``, and where the
text ends. It comes from the file's parse alone, without resolving any name, so it depends on
nothing but the file's text, its module name and the engine version, and stays valid while those
three do. The call graph's reverse index and the module graph read it.

Summaries live in memory only, at most INDEX_CAPACITY of them, keyed by (workspace folder, path)
with the SHA-256 of the text they were built from. For a file on disk the parse cache's
(size, mtime_ns) pre-check (SourceCache.unchanged_digest()) gives that digest after an
``os.stat()`` alone, so a second batch of unchanged files reads and hashes none of them; texts
from the host are hashed. A file that cannot be read has no summary in the cache and comes back
with its file-too-large or file-unreadable diagnostic each time; a file with a syntax error has a
summary without definitions and keeps its diagnostic.

python/indexFiles checks for cancellation before each file and keeps every summary as soon as it
is built, so a cancelled batch keeps the summaries it finished and Retry resumes from them
(IndexResult.reused).

Callers is the call graph's reverse index over the summaries of one request: the functions whose
code calls a name, and the names a function can be called by through the workspace's imports
(``from .orders import place_order as place``) and, for an ``__init__``, through its class and the
subclasses that inherit it. The call graph resolves only the calls of those candidates.
"""

from __future__ import annotations

import ast
import copy
import sys
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine import ENGINE_VERSION
from hearback_engine.cache import LruCache
from hearback_engine.graph import position, text_range
from hearback_engine.python_analysis import facts
from hearback_engine.python_analysis.modules import Module, ModuleName, SourceRoots
from hearback_engine.python_analysis.positions import strip_bom
from hearback_engine.python_analysis.source import text_digest
from hearback_engine.python_analysis.symbols import (
    FUNCTION_TYPES,
    dotted,
    expression_text,
    scope_code,
)
from hearback_engine.workspace import FileProblem

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.cache import SourceCache
    from hearback_engine.graph import Diagnostic, ImportFlag, IndexResult, Range
    from hearback_engine.protocol import IndexFilesParams
    from hearback_engine.python_analysis.positions import LineIndex
    from hearback_engine.python_analysis.source import ParsedSource
    from hearback_engine.workspace import Workspace

# Summaries kept at most: the 5,000 files of several workspace folders.
INDEX_CAPACITY: Final = 20_000

# How a call names its callee: f(), a.b.m() or super().m(), handlers[key](), make()(), or any
# other expression, such as a lambda.
CallForm = Literal["name", "attribute", "subscript", "call", "other"]
FunctionKind = Literal["function", "method"]
# A range in the summary's file: zero-based start line and UTF-16 character, end line and
# character.
Span = tuple[int, int, int, int]


@dataclass(frozen=True, slots=True)
class FunctionSummary:
    """A function or method: its id, name and kind, and the distinct calls in its code (form and
    called name, None for the forms without one), in the order of their first occurrence."""

    id: str
    name: str
    kind: FunctionKind
    calls: tuple[tuple[CallForm, str | None], ...]

    @property
    def names(self) -> Iterator[str]:
        """The names its calls call."""
        return (name for _, name in self.calls if name is not None)


@dataclass(frozen=True, slots=True)
class ClassSummary:
    """A class: its id and name, the last names of its bases as written (``Base`` for
    ``models.Base``), and whether its body defines ``__init__``."""

    id: str
    name: str
    bases: tuple[str, ...]
    initializer: bool


@dataclass(frozen=True, slots=True)
class ImportSummary:
    """A name an import statement binds (modules.ImportBinding without its syntax tree)."""

    name: str
    module: str | None
    member: str | None
    bound: str | None
    written: str
    flags: tuple[ImportFlag, ...]
    # The zero-based line of the statement.
    line: int
    # The range of the statement.
    span: Span = (0, 0, 0, 0)


@dataclass(frozen=True, slots=True)
class DynamicSummary:
    """A dynamic import (modules.DynamicImport without its syntax tree): a call of
    importlib.import_module() or __import__()."""

    # The constant name as written; None when the name is computed at run time.
    written: str | None
    # The absolute module of a constant name, None when there is none (DynamicImport.module).
    module: str | None
    flags: tuple[ImportFlag, ...]
    # The range of the call.
    span: Span
    # The call as written (facts.written()) and without its formatting (expression_text()), the
    # label and the id of the placeholder of a computed name.
    text: str
    key: str

    @property
    def computed(self) -> bool:
        return self.written is None


@dataclass(frozen=True, slots=True, eq=False)
class FileSummary:
    """What the workspace index keeps of one file."""

    file: str
    module: ModuleName
    # The SHA-256 of the text the summary was built from; empty for a file without a text.
    digest: str
    engine_version: str
    functions: tuple[FunctionSummary, ...] = ()
    classes: tuple[ClassSummary, ...] = ()
    imports: tuple[ImportSummary, ...] = ()
    dynamic: tuple[DynamicSummary, ...] = ()
    problems: tuple[Diagnostic, ...] = ()
    # Where the text ends (LineIndex.end()): line and UTF-16 character; (0, 0) without a text.
    end: tuple[int, int] = (0, 0)

    def diagnostics(self) -> list[Diagnostic]:
        """New copies of the file's diagnostics: why it could not be read or parsed."""
        return copy.deepcopy(list(self.problems))

    def range(self, span: Span | None = None) -> Range:
        """A range in the file: ``span``, or the whole text."""
        start_line, start_character, end_line, end_character = span or (0, 0, *self.end)
        return text_range(
            self.file,
            position(start_line, start_character),
            position(end_line, end_character),
        )


@dataclass
class IndexStats:
    """What the index did, for the tests: summaries built and summaries reused."""

    parsed: int = 0
    reused: int = 0


@dataclass(frozen=True, slots=True)
class Lookup:
    """A summary and how the index got it: ``parsed`` when it was built for this request,
    ``reused`` when the cached one was still valid. A file that cannot be read is neither; a
    file deleted in the working tree has no summary."""

    summary: FileSummary | None
    parsed: bool = False
    reused: bool = False


def summarize(module: Module, *, engine_version: str = ENGINE_VERSION) -> FileSummary:
    """The summary of a parsed module."""
    source = module.source
    functions: list[FunctionSummary] = []
    classes: list[ClassSummary] = []
    for symbol in module.symbols:
        node = symbol.node
        if symbol.kind in ("function", "method") and isinstance(node, FUNCTION_TYPES):
            kind: FunctionKind = "method" if symbol.kind == "method" else "function"
            functions.append(FunctionSummary(symbol.id, _name(symbol.name), kind, _calls(node)))
        elif symbol.kind == "class" and isinstance(node, ast.ClassDef):
            bases = tuple(
                dict.fromkeys(_name(name.rpartition(".")[2]) for name in _base_names(node))
            )
            initializer = symbol.child("__init__") is not None
            classes.append(ClassSummary(symbol.id, _name(symbol.name), bases, initializer))
    lines = source.lines
    spans: dict[int, Span] = {}
    imports: list[ImportSummary] = []
    for binding in module.imports.bindings:
        statement = binding.statement
        span = spans.get(id(statement))
        if span is None:
            span = spans[id(statement)] = _span(lines, source.file, statement)
        imports.append(
            ImportSummary(
                binding.name,
                binding.module,
                binding.member,
                binding.bound,
                binding.written,
                tuple(sorted(binding.flags)),
                statement.lineno - 1,
                span,
            )
        )
    dynamic = tuple(
        DynamicSummary(
            entry.written,
            entry.module,
            tuple(sorted(entry.flags)),
            _span(lines, source.file, entry.call),
            facts.written(lines, entry.call),
            expression_text(entry.call, lines),
        )
        for entry in module.imports.dynamic
    )
    end = lines.end()
    return FileSummary(
        file=source.file,
        module=module.name,
        digest=source.digest,
        engine_version=engine_version,
        functions=tuple(functions),
        classes=tuple(classes),
        imports=tuple(imports),
        dynamic=dynamic,
        problems=tuple(source.diagnostics()),
        end=(end["line"], end["character"]),
    )


def _span(lines: LineIndex, file: str, node: ast.stmt | ast.expr) -> Span:
    where = lines.range(file, node)
    start, end = where["start"], where["end"]
    return start["line"], start["character"], end["line"], end["character"]


def _calls(node: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[tuple[CallForm, str | None], ...]:
    """The distinct calls in the code of a function, as calls.Calls.of() finds them: lambdas and
    comprehensions included, nested functions and classes excluded."""
    found: dict[tuple[CallForm, str | None], None] = {}
    for item, _ in scope_code(node):
        if isinstance(item, ast.Call):
            found[_form(item.func)] = None
    return tuple(found)


def _form(callee: ast.expr) -> tuple[CallForm, str | None]:
    if isinstance(callee, ast.Name):
        return "name", _name(callee.id)
    if isinstance(callee, ast.Attribute):
        return "attribute", _name(callee.attr)
    if isinstance(callee, ast.Subscript):
        return "subscript", None
    if isinstance(callee, ast.Call):
        return "call", None
    return "other", None


def _base_names(node: ast.ClassDef) -> Iterator[str]:
    for base in node.bases:
        named = base.value if isinstance(base, ast.Subscript) else base
        name = dotted(named)
        if name is not None:
            yield name


def _name(name: str) -> str:
    """Names repeat across thousands of summaries; one string per name keeps them small."""
    return sys.intern(name)


def _unreadable(source: ParsedSource, name: ModuleName, engine_version: str) -> FileSummary:
    return FileSummary(source.file, name, "", engine_version, problems=tuple(source.diagnostics()))


class WorkspaceIndex:
    """The summaries of the workspace files, shared by all requests of the engine."""

    def __init__(
        self,
        sources: SourceCache,
        *,
        capacity: int = INDEX_CAPACITY,
        engine_version: str = ENGINE_VERSION,
    ) -> None:
        self.sources = sources
        self.engine_version = engine_version
        self._summaries: LruCache[tuple[str | None, str], FileSummary] = LruCache(capacity)
        self.stats = IndexStats()

    def __len__(self) -> int:
        return len(self._summaries)

    def lookup(self, root: str | None, path: str, workspace: Workspace, name: ModuleName) -> Lookup:
        """The summary of ``path`` in the folder ``root`` with the module name ``name``: the
        cached one while it is valid, else one built now from the request's text (the host's
        text first, then the file on disk)."""
        if workspace.deleted(path):
            return Lookup(None)
        key = (root, path)
        cached = self._summaries.get(key)
        digest = None if workspace.withheld(path) else self._digest(path, workspace)
        if cached is not None and digest is not None and self._valid(cached, digest, name):
            self.stats.reused += 1
            return Lookup(cached, reused=True)
        source = workspace.load(path)
        if source is None or isinstance(source.problem, FileProblem):
            # Withheld, too large or unreadable: nothing to keep.
            self._summaries.pop(key)
            unreadable = None if source is None else _unreadable(source, name, self.engine_version)
            return Lookup(unreadable)
        if cached is not None and self._valid(cached, source.digest, name):
            # Read again (the pre-check could not vouch for the file), but unchanged.
            self.stats.reused += 1
            return Lookup(cached, reused=True)
        summary = summarize(Module(name, source, root=root), engine_version=self.engine_version)
        self._summaries.put(key, summary)
        self.stats.parsed += 1
        return Lookup(summary, parsed=True)

    def _digest(self, path: str, workspace: Workspace) -> str | None:
        """The digest of the request's text of ``path`` when it is known without reading the
        file: the host's text, hashed, or the parse cache's digest of an unchanged file."""
        text = workspace.text(path)
        if text is None:
            return self.sources.unchanged_digest(path)
        return text_digest(strip_bom(text))

    def _valid(self, summary: FileSummary, digest: str, name: ModuleName) -> bool:
        return (
            summary.digest == digest
            and summary.module == name
            and summary.engine_version == self.engine_version
        )


def analyze(params: IndexFilesParams, job: Job) -> IndexResult:
    """Summarize one batch of workspace files (python/indexFiles)."""
    batch = params["workspace"]
    root = batch["root"]
    files = list(dict.fromkeys(batch["files"]))
    workspace = job.workspace(root=root, files=files, overlays=batch.get("overlays", ()))
    roots = SourceRoots(root)
    index = job.index
    parsed = reused = 0
    diagnostics: list[Diagnostic] = []
    for path in job.each(files):
        found = index.lookup(root, path, workspace, roots.module_name(path))
        parsed += found.parsed
        reused += found.reused
        if found.summary is not None:
            diagnostics.extend(found.summary.diagnostics())
    return {
        "schemaVersion": 2,
        "root": root,
        "files": len(files),
        "parsed": parsed,
        "reused": reused,
        "diagnostics": diagnostics,
        "meta": job.meta(),
    }


# --- The reverse index --------------------------------------------------------------------------


class Callers:
    """The callers of one request: which functions call which names, over the summaries of the
    request's files."""

    def __init__(self, summaries: Iterable[FileSummary]) -> None:
        self._calls: dict[str, list[tuple[str, str]]] = {}
        # Imported name -> the other local names it is bound to (from m import f as g: f -> g).
        self._aliases: dict[str, set[str]] = {}
        # Base name -> the classes that name it as a base and inherit __init__.
        self._heirs: dict[str, set[str]] = {}
        for summary in summaries:
            for function in summary.functions:
                for name in dict.fromkeys(function.names):
                    self._calls.setdefault(name, []).append((summary.file, function.id))
            for binding in summary.imports:
                imported = binding.member or _last(binding.bound or binding.module)
                if imported is not None and imported not in ("*", binding.name):
                    self._aliases.setdefault(imported, set()).add(binding.name)
            for cls in summary.classes:
                if not cls.initializer:
                    for base in cls.bases:
                        self._heirs.setdefault(base, set()).add(cls.name)

    def names(self, function: str, cls: str | None = None) -> set[str]:
        """The names a call of ``function`` can spell: its name and the aliases imports give it;
        for the ``__init__`` of class ``cls`` also the names of the class and of the subclasses
        that inherit that ``__init__``, and their aliases."""
        classes = set() if cls is None else {cls}
        names = {function, *classes}
        pending = list(names)
        while pending:
            name = pending.pop()
            heirs = self._heirs.get(name, set()) if name in classes else set()
            for other in (*self._aliases.get(name, ()), *heirs):
                if name in classes:
                    classes.add(other)
                if other not in names:
                    names.add(other)
                    pending.append(other)
        return names

    def candidates(self, names: Iterable[str]) -> list[tuple[str, str]]:
        """The (path, function id) of every function whose code calls one of ``names``, sorted."""
        found: set[tuple[str, str]] = set()
        for name in names:
            found.update(self._calls.get(name, ()))
        return sorted(found)


def _last(name: str | None) -> str | None:
    return None if name is None else name.rpartition(".")[2]
