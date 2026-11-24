"""Module names, the import table, and names resolved to workspace symbols (spec 6.1.3, ADR 013).

Module names (P1-031) come from source roots, so that ids and import resolution agree:

- A workspace folder has two roots, ``<folder>/src`` and the folder itself. The deepest root that
  contains a file names it: ``src/shop/orders.py`` is ``shop.orders``, ``scripts/run.py`` is
  ``scripts.run``. Directories below a root need no ``__init__.py`` (PEP 420).
- A root that is itself a regular package (it has an ``__init__.py``) contributes its chain of
  packages, the names of the root and its parents as long as each has an ``__init__.py``: a folder
  ``mypkg`` with ``__init__.py`` names its ``core.py`` ``mypkg.core``, and a ``src/__init__.py``
  makes ``src`` an ordinary package.
- A file outside every root gets the chain of packages of its directory plus its stem, so a loose
  file is named by its stem.
- ``__init__.py`` names its package. Ids are unique per workspace folder only, so every index and
  cache key includes the folder.

Imports (P1-069): absolute and relative imports with ``__package__`` semantics, aliases, the
submodules a from-import names, re-export chains up to MAX_REEXPORT_DEPTH, and star imports
(inferred). Every binding records its scope and the flags typeOnly (under ``if TYPE_CHECKING:``),
deferred (inside a function), conditional (inside if, try or match outside functions), lazy
(PEP 810) and star.

Resolution (spec 6.1.3 steps 1 and 2, D05): a name is looked up in the lambdas and
comprehensions around it (symbols.scope_code()), its scope, the enclosing function scopes (class
scopes are skipped, as in Python), the module (definitions, imports, variables, star imports) and
the builtins. Results are certain; star imports and alternative imports in if/else or try/except
branches are inferred. Workspace modules come before the standard library, except for the
interpreter's builtin modules, and the standard library before workspace directories without
``__init__.py`` of its names (namespace portions lose to regular modules); everything else outside
the workspace is external and collapses into one node per top-level package. The engine never
imports any of it.
"""

from __future__ import annotations

import ast
import copy
import os
import sys
import unicodedata
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine.graph import (
    Confidence,
    ExternalGroup,
    FactConfidence,
    ImportFlag,
    UnresolvedArgs,
    UnresolvedProps,
    UnresolvedReasonCode,
)
from hearback_engine.python_analysis.symbols import (
    BUILTIN_NAMES,
    FUNCTION_TYPES,
    TRY_TYPES,
    Branch,
    InnerScope,
    ScopeNames,
    ScopeNode,
    Symbol,
    SymbolTable,
    attribute_id,
    blocks,
    dotted,
    dotted_id,
    enter,
    hides_class_scopes,
    inner_names,
    module_id,
    scope_names,
)

if TYPE_CHECKING:
    from hearback_engine.python_analysis.source import ParsedSource
    from hearback_engine.workspace import Workspace

# Re-export chains (from a import x, where a imports x from b, ...) are followed this deep.
MAX_REEXPORT_DEPTH: Final = 10
# Parent directories with an __init__.py that a package chain may span.
MAX_PACKAGE_CHAIN: Final = 64

STDLIB_MODULES: Final = frozenset(sys.stdlib_module_names)
# Compiled into the interpreter: they win over any workspace file of the same name.
BUILTIN_MODULES: Final = frozenset(sys.builtin_module_names)
# Names every module has without binding them.
MODULE_GLOBALS: Final = frozenset(
    {
        "__name__",
        "__file__",
        "__doc__",
        "__package__",
        "__spec__",
        "__loader__",
        "__builtins__",
        "__path__",
        "__cached__",
        "__annotations__",
        "__dict__",
    }
)

_SUFFIXES: Final = (".py", ".pyw", ".pyi")
_TYPE_ONLY: Final[frozenset[ImportFlag]] = frozenset({"typeOnly"})
_DEFERRED: Final[frozenset[ImportFlag]] = frozenset({"deferred"})
_CONDITIONAL: Final[frozenset[ImportFlag]] = frozenset({"conditional"})
_LAZY: Final[frozenset[ImportFlag]] = frozenset({"lazy"})
_STAR: Final[frozenset[ImportFlag]] = frozenset({"star"})
# Windows and macOS compare paths case-insensitively, like the host's pathKey().
_FOLD_CASE: Final = sys.platform in ("win32", "darwin")


# --- Module names -------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ModuleName:
    """The dotted name of a module, and whether it is a package's ``__init__.py``."""

    name: str
    is_package: bool = False

    @property
    def id(self) -> str:
        return module_id(self.name)

    @property
    def package(self) -> str:
        """``__package__``: the package itself for an ``__init__.py``, otherwise the package that
        contains the module; empty for a top-level module."""
        return self.name if self.is_package else self.name.rpartition(".")[0]


def resolve_relative(package: str, level: int, name: str | None) -> str | None:
    """The absolute module of a relative import, as importlib resolves it; None when there is no
    parent package or the import goes beyond the top-level package."""
    if level == 0:
        return name
    if not package:
        return None
    bits = package.rsplit(".", level - 1)
    if len(bits) < level:
        return None
    return f"{bits[0]}.{name}" if name else bits[0]


def _fold(path: str) -> str:
    path = os.path.normcase(path)
    return path.lower() if _FOLD_CASE else path


@dataclass(frozen=True, slots=True)
class _Root:
    # Normalized, as the host spelled it.
    path: str

    def below(self, path: str) -> str | None:
        """``path`` relative to the root, or None when it lies outside."""
        prefix = self.path if self.path.endswith(os.sep) else self.path + os.sep
        if len(path) > len(prefix) and _fold(path[: len(prefix)]) == _fold(prefix):
            return path[len(prefix) :]
        return None


class SourceRoots:
    """The source roots of one workspace folder, deepest first: ``<folder>/src`` and the folder."""

    def __init__(self, root: str | None) -> None:
        self.root = root
        folder = None if root is None else os.path.normpath(root)
        # The exact strings the host sent, normalized but not resolved (no pathlib).
        src = None if folder is None else os.path.join(folder, "src")  # noqa: PTH118
        self._roots = () if folder is None or src is None else (_Root(src), _Root(folder))
        self._chains: dict[str, tuple[str, ...]] = {}

    def module_name(self, path: str) -> ModuleName:
        """The module that ``path`` holds."""
        return self.locate(path)[0]

    def locate(self, path: str) -> tuple[ModuleName, int]:
        """The module of ``path`` and the rank of the root that names it: 0 for src, 1 for the
        folder, 2 outside every root."""
        normal = os.path.normpath(path)
        for rank, root in enumerate(self._roots):
            rest = root.below(normal)
            if rest is not None:
                return _module_name([*self._chain(root.path), *Path(rest).parts]), rank
        directory, file = os.path.split(normal)
        return _module_name([*self._chain(directory), file]), len(self._roots)

    def _chain(self, directory: str) -> tuple[str, ...]:
        """The packages a directory is part of: its own name and those of its parents, as long
        as each directory has an ``__init__.py``."""
        cached = self._chains.get(directory)
        if cached is not None:
            return cached
        names: list[str] = []
        current = directory
        for _ in range(MAX_PACKAGE_CHAIN):
            parent, name = os.path.split(current)
            if not name or not Path(current, "__init__.py").is_file():
                break
            names.append(name)
            current = parent
        chain = tuple(reversed(names))
        self._chains[directory] = chain
        return chain


def _module_name(parts: list[str]) -> ModuleName:
    file = parts[-1]
    for suffix in _SUFFIXES:
        if file.lower().endswith(suffix) and len(file) > len(suffix):
            parts[-1] = file[: -len(suffix)]
            break
    # Python's parser normalizes identifiers (NFKC), so imports spell module names that way.
    names = [part if part.isascii() else unicodedata.normalize("NFKC", part) for part in parts]
    if len(names) > 1 and names[-1] == "__init__":
        return ModuleName(".".join(names[:-1]), is_package=True)
    return ModuleName(".".join(names))


class ModuleMap:
    """The workspace modules of one request: which file provides which module.

    The file set is the host's file list plus the files it sent texts for, without deleted files
    (Workspace.paths). When two files claim one module, imports reach the one Python finds
    first: a package's ``__init__.py`` before a module, the deeper root first, then path order.
    reachable() tells the files that imports never reach, whose ids are not their own.
    """

    def __init__(self, roots: SourceRoots, files: Iterable[str]) -> None:
        self.roots = roots
        self._names: dict[str, ModuleName] = {}
        self._files: dict[str, str] = {}
        self._packages: set[str] = set()
        ranked: list[tuple[bool, int, str, ModuleName]] = []
        for path in dict.fromkeys(files):
            name, rank = roots.locate(path)
            self._names[path] = name
            ranked.append((not name.is_package, rank, path, name))
        for _, _, path, name in sorted(ranked, key=lambda entry: entry[:3]):
            self._files.setdefault(name.name, path)
            parts = name.name.split(".")
            self._packages.update(".".join(parts[:end]) for end in range(1, len(parts)))
            if name.is_package:
                self._packages.add(name.name)
        # Top-level names the workspace provides. Directories without __init__.py are namespace
        # portions, which lose to every regular module of their name wherever it lies on the
        # path (PEP 420), so a standard library module of the name takes them over.
        self._tops = {name for name in self._files if "." not in name}
        self._tops.update(
            top
            for top in (top_level(name) for name in self._packages)
            if top not in STDLIB_MODULES and top not in BUILTIN_MODULES
        )

    @classmethod
    def of(cls, workspace: Workspace) -> ModuleMap:
        return cls(SourceRoots(workspace.root), workspace.paths)

    def __contains__(self, module: object) -> bool:
        return module in self._files

    def __iter__(self) -> Iterator[str]:
        """The workspace modules, sorted."""
        return iter(sorted(self._files))

    def name_of(self, path: str) -> ModuleName:
        """The module that ``path`` holds, also for a file outside the map."""
        name = self._names.get(path)
        if name is None:
            name = self._names[path] = self.roots.module_name(path)
        return name

    def file(self, module: str) -> str | None:
        """The file that provides ``module``."""
        return self._files.get(module)

    def is_package(self, module: str) -> bool:
        """``module`` is a regular package or a namespace package of the workspace."""
        return module in self._packages

    def namespace(self, module: str) -> bool:
        """``module`` is a namespace package (PEP 420): a directory without ``__init__.py``."""
        return module in self._packages and module not in self._files

    def owns(self, module: str) -> bool:
        """The workspace provides the top-level package of ``module``: a module or regular
        package of that name, or namespace directories that no standard library module of the
        name takes over."""
        return top_level(module) in self._tops

    def regular(self, module: str) -> bool:
        """The top-level package of ``module`` is a module or regular package of the workspace,
        so nothing outside the workspace adds submodules to it."""
        return top_level(module) in self._files

    def reachable(self, path: str) -> bool:
        """Imports reach the module in ``path``: it is the file that provides its module (a
        package's ``__init__.py`` wins over a module of its name), no builtin module of the
        interpreter takes its top-level name, and no standard library module takes over the
        namespace directories above it.

        A file that imports cannot reach shares its ids with the file or the external node that
        they reach: ``shop.py`` next to ``shop/__init__.py`` has the ids of the package, and
        ``sys.py`` is ``py:sys`` like the builtin module. The call graph and the module graph
        merge such nodes or tell them apart (ADR 013)."""
        name = self.name_of(path).name
        return (
            self._files.get(name) == path
            and self.owns(name)
            and top_level(name) not in BUILTIN_MODULES
        )


def top_level(module: str) -> str:
    return module.partition(".")[0]


def external_group(module: str) -> ExternalGroup:
    """stdlib for the standard library (sys.stdlib_module_names, sys.builtin_module_names),
    otherwise thirdParty."""
    top = top_level(module)
    return "stdlib" if top in STDLIB_MODULES or top in BUILTIN_MODULES else "thirdParty"


# --- Imports ------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ImportBinding:
    """A name that an import statement binds."""

    # The local name; "*" for a star import.
    name: str
    # The absolute module the statement imports, or imports from (from-imports); None when a
    # relative import has no parent package or goes beyond the top-level package.
    module: str | None
    # From-imports: the imported name ("*" for a star import). None for import statements.
    member: str | None
    # Import statements: the module the name refers to, a for "import a.b", a.b for
    # "import a.b as m". None for from-imports.
    bound: str | None
    # The module as written: os.path, .sub, ..
    written: str
    scope: ScopeNode
    statement: ast.Import | ast.ImportFrom
    flags: frozenset[ImportFlag]
    branch: Branch
    # Position among the module's import bindings, in source order.
    index: int
    # In a block of its scope that runs on some paths only: a branch of an if or match
    # statement, or a block of a try statement but its finally block (not under
    # TYPE_CHECKING). Like the flag conditional, but in every scope, functions included.
    guarded: bool = False

    @property
    def conditional(self) -> bool:
        return "conditional" in self.flags


class ImportTable:
    """The import bindings of one module, in source order, and its static ``__all__``."""

    def __init__(
        self, bindings: Sequence[ImportBinding] = (), all_names: Sequence[str] | None = None
    ) -> None:
        self.bindings = tuple(bindings)
        # The names of a static __all__ (a list or tuple of strings, extended by +=, append or
        # extend); None when the module has none or computes it.
        self.all_names = None if all_names is None else tuple(all_names)
        self._named: dict[tuple[int, str], list[ImportBinding]] = {}
        self._stars: dict[int, list[ImportBinding]] = {}
        for binding in self.bindings:
            if binding.name == "*":
                self._stars.setdefault(id(binding.scope), []).append(binding)
            else:
                self._named.setdefault((id(binding.scope), binding.name), []).append(binding)

    def named(self, scope: ScopeNode, name: str) -> list[ImportBinding]:
        """The bindings of ``name`` in ``scope``, in source order."""
        return self._named.get((id(scope), name), [])

    def stars(self, scope: ScopeNode) -> list[ImportBinding]:
        """The star imports of ``scope``, in source order."""
        return self._stars.get(id(scope), [])

    def canonical(self, name: str) -> str:
        """A dotted name through the module-level imports: with ``from typing import overload``,
        overload becomes typing.overload; builtins get their module (builtins.property)."""
        first, dot, rest = name.partition(".")
        for binding in self.bindings:
            if binding.name != first or not isinstance(binding.scope, ast.Module):
                continue
            if binding.bound is not None:
                return f"{binding.bound}{dot}{rest}"
            if binding.module is not None and binding.member is not None:
                return f"{binding.module}.{binding.member}{dot}{rest}"
        return f"builtins.{name}" if first in BUILTIN_NAMES else name


def collect_imports(tree: ast.Module, module: ModuleName) -> ImportTable:
    """The import bindings of a module, nested scopes included."""
    collector = _ImportCollector(module)
    collector.collect(tree)
    return ImportTable(collector.bindings, collector.all_names())


@dataclass(frozen=True, slots=True)
class _Pending:
    """Statements still to visit: ``body`` from ``index`` on, and what holds for their imports."""

    body: Sequence[ast.stmt]
    index: int
    scope: ScopeNode
    flags: frozenset[ImportFlag]
    branch: Branch
    in_function: bool
    guarded: bool = False


class _ImportCollector:
    def __init__(self, module: ModuleName) -> None:
        self.module = module
        self.bindings: list[ImportBinding] = []
        self._all: list[str] | None = None
        self._all_dynamic = False

    def all_names(self) -> list[str] | None:
        return None if self._all_dynamic else self._all

    def collect(self, tree: ast.Module) -> None:
        """Visit every statement in source order. The walk keeps its own stack: an elif chain
        nests each If node in the orelse of the one before, without the indentation limit that
        bounds every other nesting, and a recursive walk would exceed the recursion limit."""
        stack = [_Pending(tree.body, 0, tree, frozenset(), None, in_function=False)]
        while stack:
            pending = stack.pop()
            if pending.index >= len(pending.body):
                continue
            statement = pending.body[pending.index]
            if pending.index + 1 < len(pending.body):
                stack.append(replace(pending, index=pending.index + 1))
            stack.extend(reversed(self._visit(statement, pending)))

    def _visit(self, statement: ast.stmt, where: _Pending) -> list[_Pending]:
        """Record what ``statement`` imports or adds to ``__all__``; returns the blocks nested in
        it, in source order."""
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            self.imports(statement, where)
            return []
        if isinstance(statement, FUNCTION_TYPES):
            flags = (where.flags - _CONDITIONAL) | _DEFERRED
            return [_Pending(statement.body, 0, statement, flags, None, in_function=True)]
        if isinstance(statement, ast.ClassDef):
            return [_Pending(statement.body, 0, statement, where.flags, None, where.in_function)]
        if isinstance(where.scope, ast.Module):
            self.dunder_all(statement)
        nested: list[_Pending] = []
        for index, key, body, flags, guarded in _branches(statement, where):
            branch = enter(where.branch, statement, key, index)
            nested.append(
                replace(where, body=body, index=0, flags=flags, branch=branch, guarded=guarded)
            )
        return nested

    def imports(self, statement: ast.Import | ast.ImportFrom, where: _Pending) -> None:
        flags = where.flags
        if getattr(statement, "is_lazy", 0):  # PEP 810, Python 3.15 and later
            flags = flags | _LAZY

        def add(name: str, module: str | None, member: str | None, bound: str | None) -> None:
            binding = ImportBinding(
                name=name,
                module=module,
                member=member,
                bound=bound,
                written=written,
                scope=where.scope,
                statement=statement,
                flags=flags | _STAR if name == "*" else flags,
                branch=where.branch,
                index=len(self.bindings),
                guarded=where.guarded,
            )
            self.bindings.append(binding)

        if isinstance(statement, ast.Import):
            for alias in statement.names:
                written = alias.name
                top = top_level(alias.name)
                add(alias.asname or top, alias.name, None, alias.name if alias.asname else top)
            return
        written = "." * statement.level + (statement.module or "")
        absolute = resolve_relative(self.module.package, statement.level, statement.module)
        for alias in statement.names:
            star = alias.name == "*"
            add("*" if star else alias.asname or alias.name, absolute, alias.name, None)

    def dunder_all(self, statement: ast.stmt) -> None:
        """Follow a static ``__all__``: assigned a list or tuple of strings, then extended."""
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            if any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets):
                names = _strings(statement.value)
                self._all = names
                self._all_dynamic = self._all_dynamic or names is None
        elif (
            isinstance(statement, ast.AugAssign)
            and isinstance(statement.target, ast.Name)
            and statement.target.id == "__all__"
        ):
            self._extend(_strings(statement.value) if isinstance(statement.op, ast.Add) else None)
        elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
            call = statement.value
            method = dotted(call.func)
            if method is None or not method.startswith("__all__."):
                return
            argument = call.args[0] if len(call.args) == 1 and not call.keywords else None
            if method == "__all__.append":
                value = _string(argument)
                self._extend(None if value is None else [value])
            elif method == "__all__.extend":
                self._extend(_strings(argument))
            else:
                self._all_dynamic = True

    def _extend(self, names: list[str] | None) -> None:
        if names is None or self._all is None:
            self._all_dynamic = True
        else:
            self._all.extend(names)


def _branches(
    statement: ast.stmt, where: _Pending
) -> Iterator[tuple[int, str, list[ast.stmt], frozenset[ImportFlag], bool]]:
    """The blocks of a compound statement (symbols.blocks()) with their index, the flags of the
    imports in them, and whether they run on some paths only (ImportBinding.guarded)."""
    flags = where.flags
    conditional = flags if where.in_function else flags | _CONDITIONAL
    typed = isinstance(statement, ast.If) and _type_checking(statement.test)
    for index, (key, body) in enumerate(blocks(statement)):
        if typed and key == "body":
            yield index, key, body, flags | _TYPE_ONLY, where.guarded
        elif _guarded(statement, key):
            yield index, key, body, conditional, True
        else:
            yield index, key, body, flags, where.guarded


def _guarded(statement: ast.stmt, key: str) -> bool:
    """The block runs on some paths through its statement only: a branch of an if or match
    statement, or a block of a try statement other than its finally block."""
    if isinstance(statement, TRY_TYPES):
        return key != "finalbody"
    return isinstance(statement, (ast.If, ast.Match))


def _string(value: ast.expr | None) -> str | None:
    if isinstance(value, ast.Constant) and isinstance(value.value, str):
        return value.value
    return None


def _strings(value: ast.expr | None) -> list[str] | None:
    if not isinstance(value, (ast.List, ast.Tuple)):
        return None
    names = [_string(element) for element in value.elts]
    return None if None in names else [name for name in names if name is not None]


def _type_checking(test: ast.expr) -> bool:
    """``if TYPE_CHECKING:`` or ``if typing.TYPE_CHECKING:`` (any module prefix)."""
    name = dotted(test)
    return name is not None and name.rpartition(".")[2] == "TYPE_CHECKING"


# --- Modules ------------------------------------------------------------------------------------


class Module:
    """One analyzed file: its module name, parse, symbols and imports."""

    def __init__(self, name: ModuleName, source: ParsedSource, *, root: str | None = None) -> None:
        self.name = name
        self.source = source
        # The workspace folder; ids are unique only within it.
        self.root = root
        tree = source.tree
        self.imports = collect_imports(tree, name) if tree is not None else ImportTable()
        self.symbols = SymbolTable.build(source, name.name, canonical=self.imports.canonical)
        self._names: dict[int, ScopeNames] = {}
        self._inner: dict[int, frozenset[str]] = {}
        self._exports: frozenset[str] | None = None

    @property
    def id(self) -> str:
        return self.name.id

    @property
    def file(self) -> str:
        return self.source.file

    @property
    def tree(self) -> ScopeNode:
        return self.symbols.module.node

    def names(self, node: ScopeNode) -> ScopeNames:
        """The names bound in the scope of ``node``, one of this module's scopes."""
        found = self._names.get(id(node))
        if found is None:
            found = self._names[id(node)] = scope_names(node)
        return found

    def inner_names(self, scope: InnerScope) -> frozenset[str]:
        """The names bound in ``scope``, a lambda, comprehension or generic class of this module
        (symbols.inner_names())."""
        found = self._inner.get(id(scope))
        if found is None:
            found = self._inner[id(scope)] = inner_names(scope)
        return found

    def exports(self) -> frozenset[str]:
        """The names a star import of this module binds: its static ``__all__``, otherwise every
        module-level name that does not start with an underscore."""
        if self._exports is None:
            names = self.imports.all_names
            if names is None:
                names = tuple(n for n in self.names(self.tree).bound if not n.startswith("_"))
            self._exports = frozenset(names)
        return self._exports


# --- Resolution ---------------------------------------------------------------------------------

TargetKind = Literal[
    "symbol", "attribute", "module", "package", "external", "builtin", "value", "unresolved"
]
# Targets in the workspace; the others lie outside it, are unknown values, or unresolved.
WORKSPACE_KINDS: Final = frozenset({"symbol", "attribute", "module", "package"})
RESOLVED_KINDS: Final = WORKSPACE_KINDS | {"external", "builtin"}


@dataclass(frozen=True, slots=True)
class Unresolved:
    """Why a name has no target: the reason code, its args and the English fallback text."""

    code: UnresolvedReasonCode
    args: UnresolvedArgs
    text: str

    def props(self, expression: str | None = None) -> UnresolvedProps:
        """UnresolvedProps for a placeholder node."""
        props: UnresolvedProps = {"reasonCode": self.code, "args": copy.copy(self.args)}
        if expression is not None:
            props["expression"] = expression
        return props


@dataclass(frozen=True, slots=True)
class Target:
    """What a name or a dotted expression refers to.

    - symbol: a workspace class, function, method or property (``symbol``, ``module``).
    - attribute: a class attribute of a workspace class; ``symbol`` is the class.
    - module, package: a workspace module (``module``), or a namespace package (PEP 420).
    - external: the standard library or a third-party package. ``id`` names the one node of its
      top-level package (py:json); ``name`` is the full dotted name (json.dumps).
    - builtin: a builtin such as print or TimeoutError, named builtins.<name>.
    - value: a variable or parameter whose value is unknown, or an attribute of one.
    - unresolved: ``reason`` says why.

    ``confidence`` says how sure the lookup is, so it is certain for a parameter or a name that
    nothing defines too. An edge to the target takes ``edge_confidence`` instead.
    """

    kind: TargetKind
    # The absolute dotted name: shop.orders.OrderService, json.dumps, builtins.print; for a local
    # value the variable's name.
    name: str
    id: str | None = None
    confidence: FactConfidence = "certain"
    symbol: Symbol | None = None
    module: Module | None = None
    group: ExternalGroup | None = None
    reason: Unresolved | None = None

    @property
    def resolved(self) -> bool:
        return self.kind in RESOLVED_KINDS

    @property
    def edge_confidence(self) -> Confidence:
        """Edge.confidence for an edge to this target: unresolved for a value of unknown type and
        for an unresolved name, whose edges lead to placeholder nodes (spec 5.3), otherwise
        ``confidence``."""
        return self.confidence if self.resolved else "unresolved"

    def weaker(self, confidence: FactConfidence) -> Target:
        """This target with the weaker of its confidence and ``confidence``."""
        if confidence == "inferred" and self.confidence == "certain":
            return replace(self, confidence="inferred")
        return self


def unresolved(code: UnresolvedReasonCode, args: UnresolvedArgs, text: str, name: str) -> Target:
    return Target("unresolved", name, reason=Unresolved(code, args, text))


def _undefined(name: str, module: str | None = None) -> Target:
    if module is None:
        text = f"No scope, import or builtin defines {name}."
        return unresolved("undefined-name", {"name": name}, text, name)
    text = f"Module {module} does not define {name}."
    return unresolved("undefined-name", {"name": name, "module": module}, text, f"{module}.{name}")


def _not_found(written: str) -> Target:
    text = f"No workspace file provides the module {written}."
    return unresolved("module-not-found", {"module": written}, text, written)


def _value(name: str) -> Target:
    text = f"{name} is a variable of unknown value."
    return Target("value", name, reason=Unresolved("local-value", {"name": name}, text))


class Resolver:
    """Resolves names to targets across the workspace modules of one request (spec 6.1.3 steps
    1 and 2). It loads the modules it needs through ``load`` and keeps them for the request.

    Class members: member() looks into the class's own body; inherited_member() is the hook for
    the lookup along the MRO, which the class anatomy adds (WP04), and finds nothing here.
    """

    def __init__(self, modules: ModuleMap, load: Callable[[str], ParsedSource | None]) -> None:
        self.modules = modules
        self._load = load
        self._loaded: dict[str, Module | None] = {}
        self._globals: dict[tuple[str, str], Target | None] = {}
        self._active: set[tuple[str, str]] = set()
        # Lookups cut short by a cycle or by the depth limit; their results are not kept.
        self._cuts = 0

    @classmethod
    def of(cls, workspace: Workspace) -> Resolver:
        """A resolver over the files of a request (Workspace.paths), the host's texts first."""
        return cls(ModuleMap.of(workspace), workspace.load)

    # -- modules ----------------------------------------------------------------------------

    def module_at(self, path: str) -> Module | None:
        """The module in ``path``; None for a file the host reported as deleted."""
        if path not in self._loaded:
            source = self._load(path)
            name = self.modules.name_of(path)
            root = self.modules.roots.root
            self._loaded[path] = None if source is None else Module(name, source, root=root)
        return self._loaded[path]

    def module(self, name: str) -> Module | None:
        """The workspace module ``name``, loaded."""
        path = self.modules.file(name)
        return None if path is None else self.module_at(path)

    def resolve_module(self, name: str, *, written: str | None = None) -> Target:
        """The target of an absolute module name; ``written`` is how the import spells it.

        As at run time: the interpreter's builtin modules first, then the workspace, whose
        namespace directories lose to a standard library module of their name (owns()). A module
        that a regular workspace package lacks is not found; one below a namespace package may
        come from a portion outside the workspace, so it is an inferred external target.
        """
        top = top_level(name)
        if top in BUILTIN_MODULES or not self.modules.owns(name):
            return Target("external", name, id=dotted_id(top), group=external_group(name))
        loaded = self.module(name)
        if loaded is not None:
            return Target("module", name, id=module_id(name), module=loaded)
        if self.modules.namespace(name):
            return Target("package", name, id=module_id(name))
        if self.modules.regular(name):
            return _not_found(written or name)
        return Target(
            "external", name, id=dotted_id(top), confidence="inferred", group=external_group(name)
        )

    # -- names ------------------------------------------------------------------------------

    def resolve_expression(
        self,
        module: Module,
        scope: Symbol,
        expression: ast.expr,
        *,
        node: ScopeNode | None = None,
        inner: Sequence[InnerScope] = (),
    ) -> Target | None:
        """The target of a name or a chain of attributes (``a.b.c``) evaluated in ``scope``;
        None for any other expression."""
        name = dotted(expression)
        if name is None:
            return None
        return self.resolve_dotted(module, scope, name, node=node, inner=inner)

    def resolve_dotted(
        self,
        module: Module,
        scope: Symbol,
        name: str,
        *,
        node: ScopeNode | None = None,
        inner: Sequence[InnerScope] = (),
    ) -> Target:
        """The target of a dotted name (``m.f``, ``pkg.mod.Class.method``) used in ``scope``."""
        first, *rest = name.split(".")
        target = self.resolve_name(module, scope, first, node=node, inner=inner)
        for attribute in rest:
            target = self.member(target, attribute)
        return target

    def resolve_name(
        self,
        module: Module,
        scope: Symbol,
        name: str,
        *,
        node: ScopeNode | None = None,
        inner: Sequence[InnerScope] = (),
    ) -> Target:
        """The target of ``name`` used in ``scope``, a symbol of ``module``.

        ``node`` is the part of a folded symbol the name is used in, such as one accessor of a
        property (by default the symbol's node). ``inner`` are the lambdas and comprehensions
        between that node and the use, outermost first, as symbols.scope_code() gives them: their
        names come first, as values. A class scope is visible only to the code directly in its
        body, so not inside a lambda or a comprehension there either.
        """
        for scope_node in reversed(inner):
            if name in module.inner_names(scope_node):
                return _value(name)
        symbol: Symbol | None = scope
        current: ScopeNode | None = scope.node if node is None else node
        first = not hides_class_scopes(inner)
        while symbol is not None and current is not None and symbol.kind != "module":
            if symbol.kind != "class" or first:
                names = module.names(current)
                if name in names.globals:
                    break
                if names.local(name):
                    return self._local(module, symbol, current, name)
            elif name in _type_parameters(symbol.node):
                return _value(name)
            first = False
            current = symbol.enclosing
            symbol = symbol.parent
        found = self._global(module, name, 0)
        if found is not None:
            return found
        if name in BUILTIN_NAMES:
            return Target("builtin", f"builtins.{name}", id=dotted_id(f"builtins.{name}"))
        return self._external_star(module, name) or _undefined(name)

    def member(self, target: Target, attribute: str) -> Target:
        """The target of ``<target>.<attribute>``."""
        kind = target.kind
        if kind in ("module", "package"):
            return self._module_member(target, attribute, 0)
        if kind in ("external", "builtin"):
            return replace(target, name=f"{target.name}.{attribute}")
        if kind == "symbol" and target.symbol is not None and target.symbol.kind == "class":
            return self.class_member(target, attribute)
        if kind == "unresolved":
            return target
        return _value(f"{target.name}.{attribute}")

    def class_member(self, target: Target, attribute: str) -> Target:
        """A member of a workspace class: a definition or a class attribute in its own body, or
        what inherited_member() finds."""
        cls, module = target.symbol, target.module
        if cls is None or module is None:
            return _undefined(attribute)
        member = cls.child(attribute)
        if member is not None:
            return self._symbol(module, member).weaker(target.confidence)
        if isinstance(cls.node, ast.ClassDef) and module.names(cls.node).local(attribute):
            return self._attribute(module, cls, attribute).weaker(target.confidence)
        inherited = self.inherited_member(target, attribute)
        if inherited is not None:
            return inherited
        text = f"Class {cls.qualname} does not define {attribute}."
        return unresolved("undefined-name", {"name": attribute}, text, f"{target.name}.{attribute}")

    def inherited_member(self, target: Target, attribute: str) -> Target | None:
        """A member that the class ``target`` inherits; the lookup along the MRO comes with the
        class anatomy (WP04)."""
        del target, attribute
        return None

    # -- helpers ----------------------------------------------------------------------------

    def _local(self, module: Module, symbol: Symbol, node: ScopeNode, name: str) -> Target:
        """``name``, bound in the function or class scope ``node`` of ``symbol``."""
        found = self._binding(module, symbol, node, name, 0)
        if found is not None:
            return found
        if symbol.kind == "class":
            return self._attribute(module, symbol, name)
        return _value(name)

    def _binding(
        self, module: Module, symbol: Symbol, node: ScopeNode, name: str, depth: int
    ) -> Target | None:
        """A definition or an import of ``name`` in the scope ``node``, whichever comes last in
        source order. Alternative imports, whose last one sits in a branch that may not run
        (ImportBinding.guarded, in any scope), resolve to the first one that names workspace
        code, otherwise to the first one that resolves, and are inferred."""
        definition = symbol.child(name, enclosing=node)
        imports = module.imports.named(node, name)
        if definition is not None and (
            not imports or _start(definition.node) > _start(imports[-1].statement)
        ):
            return self._symbol(module, definition)
        if not imports:
            return None
        last = imports[-1]
        if not last.guarded:
            return self._import(last, depth)
        candidates = [self._import(binding, depth) for binding in imports]
        resolved = next((t for t in candidates if t.resolved), candidates[0])
        chosen = next((t for t in candidates if t.kind in WORKSPACE_KINDS), resolved)
        return chosen.weaker("inferred")

    def _import(self, binding: ImportBinding, depth: int) -> Target:
        if binding.module is None:
            return _not_found(binding.written)
        if binding.member is None:
            return self.resolve_module(binding.bound or binding.module, written=binding.written)
        base = self.resolve_module(binding.module, written=binding.written)
        return self._module_member(base, binding.member, depth + 1)

    def _module_member(self, base: Target, name: str, depth: int) -> Target:
        """``<module>.<name>``, as ``from module import name`` finds it: a name the module binds,
        otherwise its submodule."""
        if base.kind == "module" and base.module is not None:
            found = self._global(base.module, name, depth)
            if found is not None:
                return found.weaker(base.confidence)
        elif base.kind != "package":
            return self.member(base, name)
        submodule = f"{base.name}.{name}"
        if base.kind == "package" or submodule in self.modules or self.modules.namespace(submodule):
            return self.resolve_module(submodule).weaker(base.confidence)
        return _undefined(name, base.name)

    def _global(self, module: Module, name: str, depth: int) -> Target | None:
        """``name`` in the namespace of ``module``: its definitions, imports and variables, and
        the names its star imports bind from workspace modules; None if it binds no such name."""
        key = (module.name.name, name)
        if key in self._globals:
            return self._globals[key]
        if depth > MAX_REEXPORT_DEPTH or key in self._active:
            self._cuts += 1  # a re-export chain too long, or a cycle: not found along this path
            return _undefined(name, module.name.name) if depth > MAX_REEXPORT_DEPTH else None
        self._active.add(key)
        cuts = self._cuts
        try:
            found = self._find_global(module, name, depth)
        finally:
            self._active.discard(key)
        if cuts == self._cuts:  # complete: not cut short by a cycle or the depth limit
            self._globals[key] = found
        return found

    def _find_global(self, module: Module, name: str, depth: int) -> Target | None:
        tree = module.tree
        found = self._binding(module, module.symbols.module, tree, name, depth)
        if found is not None:
            return found
        if module.names(tree).local(name) or name in MODULE_GLOBALS:
            return _value(f"{module.name.name}.{name}")
        for star in reversed(module.imports.stars(tree)):
            if star.module is None or not self.modules.owns(star.module):
                continue
            source = self.module(star.module)
            if source is not None and name in source.exports():
                inner = self._global(source, name, depth + 1)
                if inner is not None:
                    return inner.weaker("inferred")
        return None

    def _external_star(self, module: Module, name: str) -> Target | None:
        """A name that a star import from outside the workspace may bind (inferred); the last
        such import wins. Builtins come first, because the exported names are unknown."""
        for star in reversed(module.imports.stars(module.tree)):
            if star.module is not None:
                target = self.resolve_module(star.module, written=star.written)
                if target.kind == "external":
                    return self.member(target, name).weaker("inferred")
        return None

    def _symbol(self, module: Module, symbol: Symbol) -> Target:
        return Target(
            "symbol",
            f"{module.name.name}.{symbol.qualname}",
            id=symbol.id,
            symbol=symbol,
            module=module,
        )

    def _attribute(self, module: Module, cls: Symbol, name: str) -> Target:
        return Target(
            "attribute",
            f"{module.name.name}.{cls.qualname}.{name}",
            id=attribute_id(cls, name),
            symbol=cls,
            module=module,
        )


def _type_parameters(node: ScopeNode) -> set[str]:
    return {getattr(p, "name", "") for p in getattr(node, "type_params", ())}


def _start(node: ast.stmt | ScopeNode) -> tuple[int, int]:
    """Where a statement starts, decorators included."""
    decorators = getattr(node, "decorator_list", None)
    first = decorators[0] if decorators else node
    return getattr(first, "lineno", 0), getattr(first, "col_offset", 0)
