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
(PEP 810) and star. Calls of ``importlib.import_module()`` and ``__import__()`` are dynamic imports
(ImportTable.dynamic, flag dynamic): a constant name gives its module, any other is computed at
run time. They bind no name, so name resolution never looks at them; the module graph draws them.

Resolution (spec 6.1.3 steps 1 and 2, D05): a name is looked up in the lambdas and
comprehensions around it (symbols.scope_code()), its scope, the enclosing function scopes (class
scopes are skipped, as in Python), the module (definitions, imports, variables, star imports) and
the builtins. Results are certain; star imports and alternative imports in if/else or try/except
branches are inferred. Workspace modules come before the standard library, except for the
interpreter's builtin modules, and the standard library before workspace directories without
``__init__.py`` of its names (namespace portions lose to regular modules); everything else outside
the workspace is external and collapses into one node per top-level package. The engine never
imports any of it.

Classes: the bases of a class resolve like names in the scope of its class statement, with the
bindings of that scope that come before the statement (Python binds the class's name after it
evaluates the bases, so ``class Base(Base)`` names the earlier Base), and its method resolution
order is C3 over them, as CPython computes it. Classes outside the workspace
and bases that cannot be resolved enter C3 with object as their only base. Duplicate bases, a cycle
and an inconsistent order end the MRO early with an English error like CPython's. A lookup along
the MRO (inherited_member(), receiver_member()) stops at the first class outside the workspace or
unresolved base it reaches: external-base, because that class may define the name.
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
from typing import TYPE_CHECKING, Final, Literal, cast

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
    InnerScopes,
    ScopeNames,
    ScopeNode,
    Symbol,
    SymbolTable,
    attribute_id,
    attribute_owner,
    binds_before,
    blocks,
    child_nodes,
    dotted,
    dotted_id,
    enter,
    expression_text,
    hides_class_scopes,
    inner_names,
    module_id,
    parent_map,
    scope_code,
    scope_names,
    unresolved_id,
)
from hearback_engine.workspace import FileProblem

if TYPE_CHECKING:
    from hearback_engine.graph import Diagnostic, ModuleUnavailableArgs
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
_DYNAMIC: Final[frozenset[ImportFlag]] = frozenset({"dynamic"})
# A module's text names one of these when it has a dynamic import.
_DYNAMIC_NAMES: Final = ("import_module", "__import__")
# The functions whose calls import a module by name (ImportTable.dynamic), as the imports name them.
DYNAMIC_IMPORTERS: Final = frozenset(
    {"importlib.import_module", "importlib.__import__", "builtins.__import__"}
)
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


def path_key(path: str) -> str:
    """``path`` normalized, and case-folded on Windows and macOS, as the host compares paths;
    links are not resolved."""
    return _fold(os.path.normpath(path))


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

    def search_path(self) -> list[str]:
        """The folders an import would search to find the modules as these roots name them,
        deepest root first: a root itself, or for a root inside a chain of packages the folder
        above the chain (``<folder>/..`` for a folder ``mypkg`` with an ``__init__.py``). Jedi's
        project gets them as its sys.path (jedi_support)."""
        found: dict[str, None] = {}
        for root in self._roots:
            base = root.path
            for _ in self._chain(root.path):
                base = os.path.dirname(base)  # noqa: PTH120 - the host's spelling, as in _chain()
            found[base] = None
        return list(found)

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


# Where an import of a module name leads (ModuleMap.locate()).
ModuleLocation = Literal["external", "module", "package", "missing", "portion"]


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

    def locate(self, module: str) -> ModuleLocation:
        """Where an import of the absolute name ``module`` leads, as at run time (ADR 013):

        - external: the interpreter's builtin modules, and every top-level name the workspace
          does not own (the standard library, third-party packages);
        - module: the workspace file that provides it (file());
        - package: a namespace package of the workspace (PEP 420);
        - missing: a module that a regular workspace package lacks (module-not-found);
        - portion: a module below a namespace package of the workspace that the workspace lacks,
          which a portion outside it may provide (an inferred external target).
        """
        if top_level(module) in BUILTIN_MODULES or not self.owns(module):
            return "external"
        if module in self._files:
            return "module"
        if self.namespace(module):
            return "package"
        return "missing" if self.regular(module) else "portion"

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


def relative_path(path: str, root: str | None) -> str:
    """``path`` relative to the workspace folder, with forward slashes."""
    try:
        relative = path if root is None else os.path.relpath(path, root)
    except ValueError:  # another drive on Windows
        relative = path
    return relative.replace(os.sep, "/")


def strip_suffix(symbol: str, path: str, root: str | None) -> str:
    """``symbol`` without the ``~<path relative to root>`` that the ids of a file get when
    imports cannot reach it (ADR 013), so that every view accepts the ids of another."""
    suffix = f"~{relative_path(path, root)}"
    return symbol.removesuffix(suffix) if symbol.endswith(suffix) else symbol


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


@dataclass(frozen=True, slots=True)
class DynamicImport:
    """A call of ``importlib.import_module()`` or ``__import__()``, which imports a module by name
    at run time. Its flags are those an import statement in its place would have, plus dynamic;
    a call inside a lambda is deferred."""

    call: ast.Call
    scope: ScopeNode
    flags: frozenset[ImportFlag]
    # The name as written: the constant string, with the dots of an __import__() level in front;
    # None when the name, its package or its level is computed at run time.
    written: str | None
    # The absolute module of a constant name; None when it is computed, when a relative name has
    # no package to resolve against, or when it is no dotted name.
    module: str | None


class ImportTable:
    """The import bindings of one module, in source order, its static ``__all__`` and its dynamic
    imports."""

    def __init__(
        self,
        bindings: Sequence[ImportBinding] = (),
        all_names: Sequence[str] | None = None,
        dynamic: Sequence[DynamicImport] = (),
    ) -> None:
        self.bindings = tuple(bindings)
        # The names of a static __all__ (a list or tuple of strings, extended by +=, append or
        # extend); None when the module has none or computes it.
        self.all_names = None if all_names is None else tuple(all_names)
        # The calls of importlib.import_module() and __import__(), in source order.
        self.dynamic = tuple(dynamic)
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


def collect_imports(
    tree: ast.Module, module: ModuleName, *, text: str | None = None
) -> ImportTable:
    """The import bindings of a module, nested scopes included, and its dynamic imports.

    ``text`` is the module's source: when it names neither ``import_module`` nor ``__import__``,
    the module has no dynamic import, and the walk skips its expressions."""
    calls = text is None or any(name in text for name in _DYNAMIC_NAMES)
    collector = _ImportCollector(module, calls=calls)
    collector.collect(tree)
    table = ImportTable(collector.bindings, collector.all_names())
    if not collector.candidates:
        return table
    return ImportTable(table.bindings, table.all_names, collector.dynamic(table, tree))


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
    def __init__(self, module: ModuleName, *, calls: bool = True) -> None:
        self.module = module
        self.bindings: list[ImportBinding] = []
        self._all: list[str] | None = None
        self._all_dynamic = False
        # Whether to look at the calls in the module's expressions, and those found: the calls
        # with their scope and the flags an import statement in their place would have.
        self._calls = calls
        self.candidates: list[tuple[ast.Call, ScopeNode, frozenset[ImportFlag]]] = []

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
        if self._calls:
            self._scan(statement, where)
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

    def _scan(self, statement: ast.stmt, where: _Pending) -> None:
        """Keep the calls in the statement's own expressions, which may be dynamic imports; one
        inside a lambda runs later, if at all, as if in a function."""
        later = (where.flags - _CONDITIONAL) | _DEFERRED
        for call, in_lambda in _own_calls(statement):
            self.candidates.append((call, where.scope, later if in_lambda else where.flags))

    def dynamic(self, table: ImportTable, tree: ast.Module) -> list[DynamicImport]:
        """The candidates that call importlib.import_module() or __import__(), as the imports of
        their scope or of the module name the callee, in source order."""
        found: list[DynamicImport] = []
        for call, scope, flags in self.candidates:
            name = dotted(call.func)
            importer = None if name is None else _callee(table, scope, tree, name)
            if importer in DYNAMIC_IMPORTERS:
                entry = self._dynamic(call, scope, flags | _DYNAMIC, importer)
                if entry is not None:
                    found.append(entry)
        found.sort(key=lambda entry: (entry.call.lineno, entry.call.col_offset))
        return found

    def _dynamic(
        self, call: ast.Call, scope: ScopeNode, flags: frozenset[ImportFlag], importer: str | None
    ) -> DynamicImport | None:
        """The import of one call: ``import_module(name, package)`` or ``__import__(name, ...,
        level)``, as importlib resolves them. None for a call without a name or with an empty
        one, which imports nothing (a TypeError or a ValueError at run time)."""
        written: str | None = None
        module: str | None = None
        unpacked = any(isinstance(item, ast.Starred) for item in call.args) or any(
            keyword.arg is None for keyword in call.keywords
        )
        if not unpacked:
            name = _argument(call, 0, "name")
            if name is None:
                return None
            text = _string(name)
            if text is not None and importer == "importlib.import_module":
                written, module = self._import_module(call, text)
            elif text is not None:
                written, module = self._dunder_import(call, text)
        if written == "":
            return None
        return DynamicImport(call, scope, flags, written, module)

    def _import_module(self, call: ast.Call, text: str) -> tuple[str | None, str | None]:
        """What ``import_module(text, package)`` imports: the name as written and the absolute
        module; (None, None) when its package is computed."""
        level = len(text) - len(text.lstrip("."))
        if level == 0:
            return text, _module_name_or_none(text)
        anchor = _argument(call, 1, "package")
        package = _string(anchor)
        if isinstance(anchor, ast.Name) and anchor.id == "__package__":
            package = self.module.package
        elif package is None and not _is_none(anchor):
            return None, None
        relative = None if package is None else resolve_relative(package, level, text[level:])
        return text, _module_name_or_none(relative)

    def _dunder_import(self, call: ast.Call, text: str) -> tuple[str | None, str | None]:
        """What ``__import__(text, ..., level)`` imports, relative to the module's own package
        for a level above 0; (None, None) when the level is computed."""
        depth = _argument(call, 4, "level")
        level = 0 if depth is None else _level(depth)
        if level is None:
            return None, None
        if level == 0:
            return text, _module_name_or_none(text)
        relative = resolve_relative(self.module.package, level, text)
        return "." * level + text, _module_name_or_none(relative)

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


def _own_calls(statement: ast.stmt) -> Iterator[tuple[ast.Call, bool]]:
    """The calls in the expressions of ``statement`` itself, outside its nested blocks (the
    collector visits those on their own), with whether each sits inside a lambda. The walk keeps
    its own stack, as deeply nested expressions would exceed the recursion limit."""
    stack: list[tuple[ast.AST, bool]] = [(child, False) for child in child_nodes(statement)]
    while stack:
        node, in_lambda = stack.pop()
        if isinstance(node, ast.stmt):
            continue
        if isinstance(node, ast.Call):
            yield node, in_lambda
        inner = in_lambda or isinstance(node, ast.Lambda)
        stack.extend((child, inner) for child in child_nodes(node))


def _callee(table: ImportTable, scope: ScopeNode, tree: ast.Module, name: str) -> str | None:
    """The dotted name that the callee ``name`` refers to through the last import of its first
    name in the call's scope, else in the module; ``builtins.<name>`` for a builtin that no import
    binds; None for anything else."""
    first, dot, rest = name.partition(".")
    for where in dict.fromkeys((scope, tree)):
        bindings = table.named(where, first)
        if bindings:
            binding = bindings[-1]
            if binding.bound is not None:
                return f"{binding.bound}{dot}{rest}"
            if binding.module is not None and binding.member is not None:
                return f"{binding.module}.{binding.member}{dot}{rest}"
            return None
    return f"builtins.{name}" if first in BUILTIN_NAMES else None


def _argument(call: ast.Call, index: int, keyword: str) -> ast.expr | None:
    """The argument at position ``index`` or with the name ``keyword``, if the call passes it."""
    if index < len(call.args):
        return call.args[index]
    return next((item.value for item in call.keywords if item.arg == keyword), None)


def _level(value: ast.expr) -> int | None:
    """A constant level of ``__import__()``; None for any other expression."""
    if isinstance(value, ast.Constant) and type(value.value) is int and value.value >= 0:
        return value.value
    return None


def _is_none(value: ast.expr | None) -> bool:
    return value is None or (isinstance(value, ast.Constant) and value.value is None)


def _module_name_or_none(name: str | None) -> str | None:
    """``name`` when it is a dotted name that an import could name, otherwise None."""
    if name is None or not all(part.isidentifier() for part in name.split(".")):
        return None
    return name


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
        self.imports = (
            collect_imports(tree, name, text=source.text) if tree is not None else ImportTable()
        )
        self.symbols = SymbolTable.build(source, name.name, canonical=self.imports.canonical)
        self._names: dict[int, ScopeNames] = {}
        self._inner: dict[int, frozenset[str]] = {}
        self._code: dict[int, tuple[list[ast.AST], list[InnerScopes]]] = {}
        self._parents: dict[int, dict[int, ast.AST]] = {}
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

    def code(self, node: ScopeNode) -> Iterator[tuple[ast.AST, InnerScopes]]:
        """symbols.scope_code() of ``node``, one of this module's scopes, kept with the module:
        the facts, calls, side effects and exceptions of a function each go through its code.
        The module keeps the nodes and their inner scopes in two lists, whose inner scopes are
        mostly one shared tuple, rather than a pair for each node, which the garbage collector
        would have to look at until the request ends."""
        found = self._code.get(id(node))
        if found is None:
            nodes: list[ast.AST] = []
            inners: list[InnerScopes] = []
            for item, inner in scope_code(node):
                nodes.append(item)
                inners.append(inner)
            found = self._code[id(node)] = (nodes, inners)
        return zip(*found, strict=True)

    def parents(self, node: ast.AST) -> dict[int, ast.AST]:
        """The parent of every node below ``node``, one of this module's nodes, by the node's
        id() (symbols.parent_map()), kept with the module. Callers must not change it."""
        found = self._parents.get(id(node))
        if found is None:
            found = self._parents[id(node)] = parent_map(node)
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


def _unavailable(module: str, name: str) -> Target:
    """``name`` looked up in the workspace module ``module``, whose text the engine could not read
    or parse: it may define the name, so the lookup is inferred, not a certain undefined-name."""
    text = f"The module {module} could not be read or parsed, so {name} cannot be resolved."
    found = unresolved("module-unavailable", {"module": module, "name": name}, text, name)
    return replace(found, name=f"{module}.{name}", confidence="inferred")


def _value(name: str) -> Target:
    text = f"{name} is a variable of unknown value."
    return Target("value", name, reason=Unresolved("local-value", {"name": name}, text))


# --- Classes ------------------------------------------------------------------------------------

# What every class inherits from object: a lookup that reaches object finds these names.
OBJECT_ATTRIBUTES: Final = frozenset(dir(object))
COMPUTED_CLASS: Final = Unresolved(
    "computed-class", {}, "The class depends on a value computed at run time."
)
ClassRefKind = Literal["workspace", "external", "unresolved"]


@dataclass(frozen=True, slots=True)
class ClassRef:
    """A class in the bases or the method resolution order of a class: a workspace class
    (``symbol``, ``module``), a class outside the workspace (``group``), or a base that cannot be
    resolved (``reason``).

    ``id`` is the node id: the class's own id, ``py:<dotted name>`` (py:builtins.object), or the
    id of the unresolved node ``unresolved:<class id>/<expression>``, which ClassProps.mro lists
    and the class's inherits edge targets.
    """

    id: str
    # The dotted name (shop.models.Base, builtins.object, abc.ABC), or the expression of a base
    # that cannot be resolved.
    name: str
    symbol: Symbol | None = None
    module: Module | None = None
    group: ExternalGroup | None = None
    reason: Unresolved | None = None
    confidence: FactConfidence = "certain"

    @property
    def kind(self) -> ClassRefKind:
        if self.symbol is not None:
            return "workspace"
        return "unresolved" if self.reason is not None else "external"

    @property
    def short_name(self) -> str:
        """The name CPython prints for the class: ``Base``, ``ABC``, or the base expression."""
        if self.symbol is not None:
            return self.symbol.name
        return self.name if self.reason is not None else self.name.rpartition(".")[2]


OBJECT: Final = ClassRef(dotted_id("builtins.object"), "builtins.object", group="stdlib")


@dataclass(frozen=True, slots=True)
class Base:
    """One base of a class statement: its expression and the class it names."""

    expression: ast.expr
    ref: ClassRef


@dataclass(frozen=True, slots=True)
class Mro:
    """The method resolution order of a class (C3), starting with the class itself. ``error`` is
    set when no consistent order exists; the order then ends where the error stopped it."""

    classes: tuple[ClassRef, ...]
    error: str | None = None

    @property
    def workspace(self) -> list[Symbol]:
        """The workspace classes of the order, in order."""
        return [ref.symbol for ref in self.classes if ref.symbol is not None]


def _external_base(ref: ClassRef, name: str) -> Target:
    """``name`` looked up in a base class that the workspace does not define. A base from a
    workspace module without a text is not outside the workspace: its module is unavailable."""
    if ref.reason is not None and ref.reason.code == "module-unavailable":
        args = cast("ModuleUnavailableArgs", ref.reason.args)
        return _unavailable(args["module"], name)
    text = f"The lookup of {name} reached the base class {ref.name} outside the workspace."
    return unresolved("external-base", {"base": ref.name, "name": name}, text, name)


def never_assigned(name: str) -> Target:
    """``self.<name>`` that no class along the MRO defines or assigns."""
    text = f"The attribute {name} is never assigned in the class hierarchy."
    return unresolved("never-assigned", {"attribute": name}, text, name)


def mangled(name: str) -> bool:
    """``__name`` without trailing underscores, which Python mangles to ``_<Class>__name`` inside a
    class body, so that only the class itself sees it."""
    return name.startswith("__") and not name.endswith("__")


def _c3_merge(sequences: Sequence[Sequence[ClassRef]]) -> tuple[list[ClassRef], str | None]:
    """C3's merge of the bases' orders and the list of bases; on a conflict, what was merged so far
    and CPython's message. Linear in the length of the sequences times their number: each
    sequence keeps the index of its head, and ``tails`` counts where each class still waits
    behind a head."""
    pending = [sequence for sequence in sequences if sequence]
    starts = [0] * len(pending)
    tails: dict[str, int] = {}
    for sequence in pending:
        for ref in sequence[1:]:
            tails[ref.id] = tails.get(ref.id, 0) + 1
    merged: list[ClassRef] = []
    while True:
        heads = [
            (index, sequence[starts[index]])
            for index, sequence in enumerate(pending)
            if starts[index] < len(sequence)
        ]
        if not heads:
            return merged, None
        candidate = next((ref for _, ref in heads if not tails.get(ref.id)), None)
        if candidate is None:
            names = ", ".join(dict.fromkeys(ref.short_name for _, ref in heads))
            return merged, (
                f"Cannot create a consistent method resolution order (MRO) for bases {names}"
            )
        merged.append(candidate)
        for index, ref in heads:
            if ref.id == candidate.id:
                starts[index] += 1
                if starts[index] < len(pending[index]):
                    tails[pending[index][starts[index]].id] -= 1


class Resolver:
    """Resolves names to targets across the workspace modules of one request (spec 6.1.3 steps
    1 and 2). It loads the modules it needs through ``load`` and keeps them for the request.

    Class members: member() looks into the class's own body, inherited_member() along the rest of
    its MRO; receiver_member() resolves ``self.x``, ``cls.x`` and ``super().x``.
    """

    def __init__(self, modules: ModuleMap, load: Callable[[str], ParsedSource | None]) -> None:
        self.modules = modules
        self._load = load
        self._loaded: dict[str, Module | None] = {}
        self._globals: dict[tuple[str, str], Target | None] = {}
        self._active: set[tuple[str, str]] = set()
        # Lookups cut short by a cycle or by the depth limit; their results are not kept.
        self._cuts = 0
        self._bases: dict[tuple[str, str], tuple[Base, ...]] = {}
        self._mros: dict[tuple[str, str], Mro] = {}
        # The classes whose MRO is being computed, innermost last, and those found in a cycle.
        self._linearizing: list[tuple[str, str]] = []
        self._cyclic: set[tuple[str, str]] = set()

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

    def file_problems(self, *, besides: str | None = None) -> list[Diagnostic]:
        """file-too-large or file-unreadable for each workspace file that the request loaded
        without a text, withheld documents included, sorted by path; ``besides`` (the request's
        source file, which reports its own problems) is left out."""
        found: list[Diagnostic] = []
        for path in sorted(self._loaded):
            module = self._loaded[path]
            if path == besides or module is None:
                continue
            if isinstance(module.source.problem, FileProblem):
                found.extend(module.source.diagnostics())
        return found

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
        location = self.modules.locate(name)
        if location == "external":
            return Target("external", name, id=dotted_id(top), group=external_group(name))
        if location == "module":
            loaded = self.module(name)
            if loaded is not None:
                return Target("module", name, id=module_id(name), module=loaded)
            # A loader that has no text of the file (the map holds no deleted file).
            location = "missing" if self.modules.regular(name) else "portion"
        if location == "package":
            return Target("package", name, id=module_id(name))
        if location == "missing":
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
        """A member that the class ``target`` inherits: the first class after it along its MRO
        that defines ``attribute`` in its body, as ``Class.attribute`` finds it. None when no
        class defines it; external-base when the lookup reaches a class outside the workspace
        or a base that cannot be resolved first."""
        cls, module = target.symbol, target.module
        if cls is None or module is None or cls.kind != "class":
            return None
        mro = self.mro(module, cls)
        found = self._type_lookup(mro, attribute, 1)
        return None if found is None else found.weaker(target.confidence)

    # -- classes ----------------------------------------------------------------------------

    def class_ref(self, module: Module, cls: Symbol) -> ClassRef:
        """The workspace class ``cls`` of ``module`` as a ClassRef."""
        return ClassRef(cls.id, f"{module.name.name}.{cls.qualname}", symbol=cls, module=module)

    def bases(self, module: Module, cls: Symbol) -> tuple[Base, ...]:
        """The bases of the class ``cls`` in the order written, resolved in the scope of its class
        statement (a generic class's bases see its type parameters). ``Base[T]`` names ``Base``;
        a starred base or any other expression is computed at run time."""
        key = (module.file, cls.id)
        found = self._bases.get(key)
        if found is None:
            node = cls.node
            expressions = node.bases if isinstance(node, ast.ClassDef) else []
            found = self._bases[key] = tuple(
                Base(expression, self._base(module, cls, expression)) for expression in expressions
            )
        return found

    def mro(self, module: Module, cls: Symbol) -> Mro:
        """The method resolution order of the class ``cls`` (C3).

        The MROs of the workspace bases come first, depth first along an explicit stack, so an
        inheritance chain of any length never reaches the recursion limit."""
        key = (module.file, cls.id)
        found = self._mros.get(key)
        if found is not None:
            return found
        if key in self._linearizing:
            # A cycle: every class from the first visit of this one on is part of it.
            self._cyclic.update(self._linearizing[self._linearizing.index(key) :])
            return Mro((self.class_ref(module, cls),), f"The bases of {cls.name} form a cycle")
        depth = len(self._linearizing)
        path = [(module, cls)]
        self._linearizing.append(key)
        try:
            while path:
                current, symbol = path[-1]
                base = self._pending_base(current, symbol)
                if base is not None:
                    path.append(base)
                    self._linearizing.append((base[0].file, base[1].id))
                    continue
                self._mros[(current.file, symbol.id)] = self._linearized(current, symbol)
                path.pop()
                self._linearizing.pop()
        finally:
            del self._linearizing[depth:]
        return self._mros[key]

    def _pending_base(self, module: Module, cls: Symbol) -> tuple[Module, Symbol] | None:
        """A workspace base of ``cls`` whose MRO is still unknown and that is not part of a
        cycle through the classes being linearized; such a cycle marks its classes."""
        for base in self.bases(module, cls):
            ref = base.ref
            if ref.symbol is None or ref.module is None:
                continue
            key = (ref.module.file, ref.symbol.id)
            if key in self._mros:
                continue
            if key in self._linearizing:
                self._cyclic.update(self._linearizing[self._linearizing.index(key) :])
                continue
            return ref.module, ref.symbol
        return None

    def _linearized(self, module: Module, cls: Symbol) -> Mro:
        """The MRO of ``cls`` once the MROs of its workspace bases are known."""
        own = self.class_ref(module, cls)
        if (module.file, cls.id) in self._cyclic:
            return Mro((own,), f"The bases of {cls.name} form a cycle")
        return self._linearize(module, cls, own)

    def receiver_member(
        self, module: Module, cls: Symbol, name: str, *, after: Symbol | None = None
    ) -> Target:
        """``self.<name>`` or ``cls.<name>`` in a method of the class ``cls``, or with ``after``
        ``super().<name>``, which looks only at the classes after ``after`` along the MRO.

        As at run time: a property (a data descriptor) of the first class that defines the name
        wins; otherwise an attribute that a class along the MRO assigns through the receiver
        (super() does not see those), whose owner is the first class that assigns it; otherwise
        the first definition in a class body. A name that Python mangles (``__x``) belongs to
        ``cls`` alone. The lookup ends at a class outside the workspace or an unresolved base
        (external-base); a name that no class defines or assigns is never-assigned.
        """
        mro = self.mro(module, cls)
        start = 0
        if after is not None:
            ids = [ref.id for ref in mro.classes]
            start = ids.index(after.id) + 1 if after.id in ids else len(ids)
        classes = mro.classes
        if mangled(name):
            classes = classes[:1] if start == 0 else ()
        found = self._type_lookup(Mro(classes, mro.error), name, start)
        if found is not None and found.kind == "symbol" and _is_property(found.symbol):
            return found
        if start == 0:
            owner = attribute_owner(Mro(classes).workspace, name)
            if owner is not None:
                return self._attribute(self._module_of(classes, owner), owner, name)
        return never_assigned(name) if found is None else found

    def _type_lookup(self, mro: Mro, name: str, start: int) -> Target | None:
        """The first definition of ``name`` in a class body along ``mro`` from index ``start``:
        a member, a class attribute (whose owner follows the whole MRO), or what object has.
        External-base when a class outside the workspace or an unresolved base comes first."""
        for ref in mro.classes[start:]:
            if ref.symbol is not None and ref.module is not None:
                member = ref.symbol.child(name)
                if member is not None:
                    return self._symbol(ref.module, member).weaker(ref.confidence)
                node = ref.symbol.node
                if isinstance(node, ast.ClassDef) and ref.module.names(node).local(name):
                    owner = attribute_owner(mro.workspace, name) or ref.symbol
                    module = self._module_of(mro.classes, owner)
                    return self._attribute(module, owner, name).weaker(ref.confidence)
                continue
            if ref.id == OBJECT.id:
                if name in OBJECT_ATTRIBUTES:
                    return Target("builtin", f"builtins.object.{name}", id=OBJECT.id)
                return None
            return _external_base(ref, name)
        return None

    @staticmethod
    def _module_of(classes: Sequence[ClassRef], cls: Symbol) -> Module:
        return next(ref.module for ref in classes if ref.symbol is cls and ref.module is not None)

    def _base(self, module: Module, cls: Symbol, expression: ast.expr) -> ClassRef:
        node, scope = cls.node, cls.parent
        text = expression_text(expression, module.source.lines)
        named = expression.value if isinstance(expression, ast.Subscript) else expression
        target = None
        if scope is not None and not isinstance(expression, ast.Starred):
            inner: tuple[InnerScope, ...] = ()
            if isinstance(node, ast.ClassDef) and getattr(node, "type_params", None):
                inner = (node,)
            target = self._before_class(module, cls, named, inner)
            if target is None:
                target = self.resolve_expression(
                    module, scope, named, node=cls.enclosing, inner=inner
                )
        if target is not None:
            found, origin = target.symbol, target.module
            if target.kind == "symbol" and found is not None and found.kind == "class" and origin:
                return replace(self.class_ref(origin, found), confidence=target.confidence)
            if target.kind in ("builtin", "external"):
                return ClassRef(
                    dotted_id(target.name),
                    target.name,
                    group=target.group or "stdlib",
                    confidence=target.confidence,
                )
        reason = COMPUTED_CLASS
        if target is not None and target.kind in ("unresolved", "value") and target.reason:
            reason = target.reason
        return ClassRef(unresolved_id(cls.id, text), text, reason=reason)

    def _before_class(
        self, module: Module, cls: Symbol, expression: ast.expr, inner: Sequence[InnerScope]
    ) -> Target | None:
        """A base ``expression`` (a name or ``a.b``) whose first name the scope of the class
        statement binds, as the statement evaluates it: Python evaluates the bases before it
        binds the class's name, so the binding that is live before the statement counts, not the
        last one in source order. ``from b import Base`` then ``class Base(Base)`` names b.Base,
        and ``class A`` then ``class A(A)`` the first A (#1). None for other expressions and for
        names that scope does not bind, which resolve as usual."""
        name = dotted(expression)
        if name is None:
            return None
        first, *rest = name.split(".")
        if any(first in module.inner_names(scope) for scope in inner):
            return None  # a type parameter of a generic class
        target = self._live_before(module, cls, first)
        if target is None:
            return None
        for attribute in rest:
            target = self.member(target, attribute)
        return target

    def _live_before(self, module: Module, cls: Symbol, name: str) -> Target | None:
        """``name`` just before the class statement of ``cls``, when the statement's scope binds
        it. Without a binding before the statement, a function's local is undefined (unbound at
        run time); module and class bodies go on to the module's names and the builtins."""
        scope, node = cls.parent, cls.enclosing
        if scope is None or node is None or not module.names(node).local(name):
            return None
        before = _start(cls.node)
        if scope.kind == "module":
            found = self._find_global(module, name, 0, before=before)
        else:
            found = self._binding(module, scope, node, name, 0, before=before)
            if found is None and binds_before(node, name, before):
                found = self._attribute(module, scope, name) if scope.kind == "class" else None
                found = found or _value(name)
        if found is not None:
            return found
        if scope.kind not in ("module", "class"):
            return _undefined(name)
        if scope.kind == "class":
            found = self._global(module, name, 0)
            if found is not None:
                return found
        if name in BUILTIN_NAMES:
            return Target("builtin", f"builtins.{name}", id=dotted_id(f"builtins.{name}"))
        before_stars = before if scope.kind == "module" else None
        return self._external_star(module, name, before=before_stars) or _undefined(name)

    def _linearize(self, module: Module, cls: Symbol, own: ClassRef) -> Mro:
        refs = [base.ref for base in self.bases(module, cls)]
        if not refs:
            return Mro((own, OBJECT))
        seen: set[str] = set()
        for ref in refs:
            if ref.id in seen:
                return Mro((own,), f"duplicate base class {ref.short_name}")
            seen.add(ref.id)
        sequences: list[list[ClassRef]] = []
        for ref in refs:
            if ref.symbol is not None and ref.module is not None:
                classes = self.mro(ref.module, ref.symbol).classes
            elif ref.id == OBJECT.id:
                classes = (OBJECT,)
            else:
                classes = (ref, OBJECT)
            if ref.confidence == "inferred":  # a base that is only inferred, and its bases
                classes = tuple(replace(c, confidence="inferred") for c in classes)
            sequences.append(list(classes))
        if len(sequences) == 1:  # one base: C3 merges its order and [base] into its order
            return Mro((own, *sequences[0]))
        merged, error = _c3_merge([*sequences, refs])
        # A class reached through a certain base is certain, whatever path C3 took it from.
        certain = {c.id for sequence in sequences for c in sequence if c.confidence == "certain"}
        merged = [
            replace(c, confidence="certain") if c.confidence != "certain" and c.id in certain else c
            for c in merged
        ]
        return Mro((own, *merged), error)

    # -- helpers ----------------------------------------------------------------------------

    def _local(self, module: Module, symbol: Symbol, node: ScopeNode, name: str) -> Target:
        """``name``, bound in the function or class scope ``node`` of ``symbol``."""
        found = self._binding(module, symbol, node, name, 0)
        if found is not None:
            return found
        if symbol.kind == "class":
            return self._attribute(module, symbol, name)
        return _value(name)

    def _binding(  # noqa: PLR0913 - before narrows the lookup to one position
        self,
        module: Module,
        symbol: Symbol,
        node: ScopeNode,
        name: str,
        depth: int,
        *,
        before: tuple[int, int] | None = None,
    ) -> Target | None:
        """A definition or an import of ``name`` in the scope ``node``, whichever comes last in
        source order; with ``before`` (line, column), the last one that starts before it.
        Alternative imports, whose last one sits in a branch that may not run
        (ImportBinding.guarded, in any scope), resolve to the first one that names workspace
        code, otherwise to the first one that resolves, and are inferred."""
        definition = symbol.child(name, enclosing=node)
        imports = module.imports.named(node, name)
        if before is not None:
            definition = _child_before(symbol, node, name, before)
            imports = [binding for binding in imports if _start(binding.statement) < before]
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
        otherwise its submodule. A module without a text (too large, unreadable, or not
        parsed) may bind any name: its submodule is only inferred, and any other name is
        module-unavailable."""
        unread = False
        if base.kind == "module" and base.module is not None:
            found = self._global(base.module, name, depth)
            if found is not None:
                return found.weaker(base.confidence)
            unread = base.module.source.tree is None
        elif base.kind != "package":
            return self.member(base, name)
        submodule = f"{base.name}.{name}"
        if base.kind == "package" or submodule in self.modules or self.modules.namespace(submodule):
            return self.resolve_module(submodule).weaker("inferred" if unread else base.confidence)
        if unread:
            return _unavailable(base.name, name)
        return _undefined(name, base.name)

    def _global(self, module: Module, name: str, depth: int) -> Target | None:
        """``name`` in the namespace of ``module``: its definitions, imports and variables, and
        the names its star imports bind from workspace modules; None if it binds no such name."""
        # By file: a file that imports cannot reach shares its module name with the one they
        # reach (shop.py next to shop/__init__.py), but not its names.
        key = (module.file, name)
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

    def _find_global(
        self, module: Module, name: str, depth: int, *, before: tuple[int, int] | None = None
    ) -> Target | None:
        """``name`` in the namespace of ``module``; with ``before`` (line, column), as the code
        at that position sees it: only bindings that start before it count (never cached)."""
        tree = module.tree
        found = self._binding(module, module.symbols.module, tree, name, depth, before=before)
        if found is not None:
            return found
        if before is None:
            bound = module.names(tree).local(name)
        else:
            bound = binds_before(tree, name, before)
        if bound or name in MODULE_GLOBALS:
            return _value(f"{module.name.name}.{name}")
        for star in reversed(module.imports.stars(tree)):
            if star.module is None or not self.modules.owns(star.module):
                continue
            if before is not None and _start(star.statement) >= before:
                continue
            source = self.module(star.module)
            if source is not None and name in source.exports():
                inner = self._global(source, name, depth + 1)
                if inner is not None:
                    return inner.weaker("inferred")
        return None

    def _external_star(
        self, module: Module, name: str, *, before: tuple[int, int] | None = None
    ) -> Target | None:
        """A name that a star import from outside the workspace, or from a workspace module
        without a text, may bind (inferred); the last such import (before ``before``, when
        given) wins. Builtins come first, because the exported names are unknown."""
        for star in reversed(module.imports.stars(module.tree)):
            if before is not None and _start(star.statement) >= before:
                continue
            if star.module is not None:
                target = self.resolve_module(star.module, written=star.written)
                if target.kind == "external":
                    return self.member(target, name).weaker("inferred")
                if target.module is not None and target.module.source.tree is None:
                    return _unavailable(target.name, name)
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


def _is_property(symbol: Symbol | None) -> bool:
    return symbol is not None and symbol.kind == "property"


def _type_parameters(node: ScopeNode) -> set[str]:
    return {getattr(p, "name", "") for p in getattr(node, "type_params", ())}


def _child_before(
    symbol: Symbol, node: ScopeNode, name: str, before: tuple[int, int]
) -> Symbol | None:
    """The last definition of ``name`` in the part ``node`` of ``symbol`` that starts before
    ``before``."""
    found = None
    for child in symbol.children:
        if child.name == name and child.enclosing is node and _start(child.node) < before:
            found = child
    return found


def _start(node: ast.stmt | ScopeNode) -> tuple[int, int]:
    """Where a statement starts, decorators included."""
    decorators = getattr(node, "decorator_list", None)
    first = decorators[0] if decorators else node
    return getattr(first, "lineno", 0), getattr(first, "col_offset", 0)
