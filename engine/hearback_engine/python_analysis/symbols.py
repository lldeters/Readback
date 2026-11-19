"""Symbols: the definitions of a module, their stable ids and their ranges (spec 5.3, ADR 013).

Ids depend on names and nesting only, never on positions, so they stay equal after a reformat,
after reordering members and with lines inserted above (P1-030):

- ``py:<module>`` for a module and ``py:<module>.<qualname>`` for classes, functions, methods and
  properties. The qualname is ``__qualname__`` without ``<locals>``: a function nested in a method
  is ``py:shop.ids.Price.ranked.weight``.
- A name defined more than once in one scope: the last definition, the one that is live at run
  time, keeps the plain id; earlier ones get ``#1``, ``#2`` and so on in source order, together with
  a duplicate-definition diagnostic. Definitions inside if, try, with, for, while and match
  statements belong to the enclosing scope.
- ``@overload`` stubs fold into the implementation that follows them, and ``@property`` with its
  ``@<name>.setter``, ``.getter`` and ``.deleter`` into one property symbol.
- An attribute's id is ``<owner id>.<name>``, where the owner is the first class along the MRO
  that assigns it; when the owner also has a member of that name, the attribute's id ends in
  ``~attr``.
- ``unresolved:<source id>/<expression>`` for placeholders, ``e:<kind>:<source>-><target>`` for
  edges and ``<function id>@<path>`` for control-flow nodes.
- Lambdas and comprehensions are no symbols; what they do counts for the enclosing function.

Ranges (D22): a symbol's range runs from the ``@`` of its first decorator to the end of its last
statement, and its selection range covers its name: clicks select the name, cursor sync uses the
range, and the CodeLens sits on the range's first line. A folded symbol spans all its parts.
"""

from __future__ import annotations

import ast
import builtins
import copy
import hashlib
import re
import sys
from collections.abc import Callable, Collection, Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine.graph import (
    AccessorKind,
    Diagnostic,
    EdgeKind,
    Position,
    Range,
    Severity,
    position,
    text_range,
)

if TYPE_CHECKING:
    from hearback_engine.python_analysis.positions import LineIndex
    from hearback_engine.python_analysis.source import ParsedSource

SymbolKind = Literal["module", "class", "function", "method", "property"]
FunctionNode = ast.FunctionDef | ast.AsyncFunctionDef
DefinitionNode = ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef
# The nodes whose bodies are scopes with symbols of their own.
ScopeNode = ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef
# Where a definition sits inside its scope: the compound statements around it and the branch of
# each (body, orelse, handler0, case1, ...), outermost first.
Branch = tuple[tuple[ast.stmt, str], ...]
# Maps a decorator's dotted name as written to the name it refers to, through the module's
# imports: overload -> typing.overload, property -> builtins.property (ImportTable.canonical).
Canonical = Callable[[str], str]

FUNCTION_TYPES: Final = (ast.FunctionDef, ast.AsyncFunctionDef)
DEFINITION_TYPES: Final = (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
COMPREHENSION_TYPES: Final = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

# The names of Python's builtins module, plus the six that the site module adds: the engine runs
# without site (-S), the analyzed programs normally run with it.
BUILTIN_NAMES: Final = frozenset(dir(builtins)) | frozenset(
    {"exit", "quit", "help", "copyright", "credits", "license"}
)

OVERLOAD_DECORATORS: Final = frozenset({"typing.overload", "typing_extensions.overload"})
PROPERTY_DECORATORS: Final = frozenset(
    {"builtins.property", "functools.cached_property", "abc.abstractproperty"}
)
STATICMETHOD: Final = "builtins.staticmethod"
_ACCESSORS: Final[dict[str, AccessorKind]] = {"getter": "get", "setter": "set", "deleter": "delete"}

# The longest expression an unresolved id spells out; longer ones end in a hash of the whole.
MAX_ID_EXPRESSION: Final = 200
# Lines above a decorator expression searched for its '@'; only a parenthesized decorator that
# starts on a later line than its '@' needs any.
_DECORATOR_LOOKBACK: Final = 20

if sys.version_info >= (3, 11):
    TRY_TYPES: Final = (ast.Try, ast.TryStar)
else:
    TRY_TYPES: Final = (ast.Try,)

# 'def' or 'class', optionally after 'async', and the blanks before the name (line continuations
# included, which the tokenizer allows there).
_BLANK: Final = r"(?:[ \t\f]|\\(?:\r\n|\r|\n))+"
_HEAD: Final = re.compile(rf"(?:async{_BLANK})?(?:def|class){_BLANK}")


# --- Ids ----------------------------------------------------------------------------------------


def module_id(module: str) -> str:
    """``py:<module>``, also for packages: py:shop."""
    return f"py:{module}"


def dotted_id(name: str) -> str:
    """``py:<dotted name>`` for targets outside the workspace: py:json, py:builtins.TimeoutError."""
    return f"py:{name}"


def unresolved_id(source: str, expression: str) -> str:
    """``unresolved:<source id>/<expression>``: one placeholder per source and expression.

    ``expression`` should come from expression_text(), which ignores formatting, so the id stays
    equal after a reformat. Very long expressions end in a hash of their full text.
    """
    if len(expression) > MAX_ID_EXPRESSION:
        digest = hashlib.sha256(expression.encode("utf-8", "surrogatepass")).hexdigest()[:12]
        expression = f"{expression[:MAX_ID_EXPRESSION]}...{digest}"
    return f"unresolved:{source}/{expression}"


def edge_id(kind: EdgeKind, source: str, target: str) -> str:
    """``e:<kind>:<source>-><target>``: one edge per kind, source and target, with every site in
    its evidence."""
    return f"e:{kind}:{source}->{target}"


def flow_id(function: str, path: str) -> str:
    """``<function id>@<path>`` for a control-flow node. The path names the node's place in the
    function's statement tree (entry, exit, body/0, ...), so it survives edits elsewhere."""
    return f"{function}@{path}"


def expression_text(expression: ast.expr, lines: LineIndex | None = None) -> str:
    """An expression's text without its formatting, for ids: ast.unparse() of it, which ignores
    blanks, line breaks, parentheses and the quote style. If unparsing fails (an expression nested
    too deeply), the source text with its whitespace collapsed."""
    try:
        return ast.unparse(expression)
    except (RecursionError, ValueError):
        if lines is None:
            return type(expression).__name__
        return " ".join(source_segment(lines, expression).split())


def source_segment(lines: LineIndex, node: ast.expr | ast.stmt) -> str:
    """The source text of an ast node, as written."""
    start = lines.offset(node.lineno, lines.codepoint_column(node.lineno, node.col_offset))
    end_lineno = node.lineno if node.end_lineno is None else node.end_lineno
    end_column = node.col_offset if node.end_col_offset is None else node.end_col_offset
    end = lines.offset(end_lineno, lines.codepoint_column(end_lineno, end_column))
    return lines.text[start:end]


def dotted(expression: ast.expr) -> str | None:
    """``a.b.c`` for a chain of names and attributes; None for any other expression."""
    parts: list[str] = []
    while isinstance(expression, ast.Attribute):
        parts.append(expression.attr)
        expression = expression.value
    if not isinstance(expression, ast.Name):
        return None
    parts.append(expression.id)
    return ".".join(reversed(parts))


def decorator_name(decorator: ast.expr) -> str | None:
    """The dotted name of a decorator without its call arguments: @lru_cache(1) -> lru_cache."""
    return dotted(decorator.func if isinstance(decorator, ast.Call) else decorator)


def builtins_only(name: str) -> str:
    """The canonical name of a decorator in a module without imports: builtins get their module."""
    return f"builtins.{name}" if name.partition(".")[0] in BUILTIN_NAMES else name


# --- Ranges -------------------------------------------------------------------------------------


def definition_range(file: str, lines: LineIndex, node: DefinitionNode) -> Range:
    """A definition from the '@' of its first decorator to the end of its last statement."""
    return text_range(file, definition_start(lines, node), _end(lines, node))


def definition_start(lines: LineIndex, node: DefinitionNode) -> Position:
    """Where a definition starts: the '@' of its first decorator, or its first keyword."""
    if not node.decorator_list:
        return lines.from_utf8(node.lineno, node.col_offset)
    first = node.decorator_list[0]
    lineno = first.lineno
    column = lines.codepoint_column(lineno, first.col_offset)
    # The '@' starts its line, and only blanks and parentheses separate it from the expression.
    for index in range(lineno - 1, max(lineno - 1 - _DECORATOR_LOOKBACK, -1), -1):
        text = lines.line(index)
        prefix = text[:column] if index == lineno - 1 else text
        stripped = prefix.lstrip(" \t\f")
        if stripped.startswith("@"):
            return lines.from_codepoint(index + 1, len(prefix) - len(stripped))
    return lines.from_codepoint(lineno, column)


def name_range(file: str, lines: LineIndex, node: DefinitionNode) -> Range:
    """The name of a definition as written; it may differ from ``node.name``, which the parser
    normalizes (NFKC), for example for a ligature."""
    text = lines.text
    offset = lines.offset(node.lineno, lines.codepoint_column(node.lineno, node.col_offset))
    head = _HEAD.match(text, offset)
    start = head.end() if head is not None else offset
    end = start
    if end < len(text) and text[end].isidentifier():
        end += 1
        while end < len(text) and f"a{text[end]}".isidentifier():
            end += 1
    return text_range(file, lines.from_offset(start), lines.from_offset(end))


def _end(lines: LineIndex, node: ast.stmt) -> Position:
    end_lineno = node.lineno if node.end_lineno is None else node.end_lineno
    end_column = node.col_offset if node.end_col_offset is None else node.end_col_offset
    return lines.from_utf8(end_lineno, end_column)


# --- Symbols ------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Part:
    """One definition folded into a symbol: an overload stub, a property accessor or the only one,
    with its own range (from its first decorator) and the range of its name."""

    node: DefinitionNode
    range: Range
    selection_range: Range


@dataclass(eq=False)
class Symbol:
    """One definition, or several folded into one (overloads, property accessors)."""

    id: str
    name: str
    # The dotted name inside the module, without <locals> and without #n.
    qualname: str
    kind: SymbolKind
    # The definition; for an overloaded function its implementation (or its last stub), for a
    # property the function decorated with @property.
    node: ScopeNode
    parent: Symbol | None
    # The node whose body holds the definition: the parent's node or, inside a property, one of
    # its accessors. None for the module.
    enclosing: ScopeNode | None
    range: Range
    selection_range: Range | None = None
    # 0 for the plain id; n for the n-th of several definitions of the name in its scope (#n).
    duplicate: int = 0
    # The canonical names of the decorators of ``node``: typing.overload, builtins.staticmethod.
    decorators: tuple[str, ...] = ()
    accessors: dict[AccessorKind, FunctionNode] = field(default_factory=dict)
    # The @overload stubs folded into ``node``, in source order.
    overloads: list[FunctionNode] = field(default_factory=list)
    children: list[Symbol] = field(default_factory=list)
    branch: Branch = ()
    # The definitions in ``nodes`` with their ranges; empty for the module.
    parts: tuple[Part, ...] = ()
    _assigned: frozenset[str] | None = field(default=None, repr=False)

    @property
    def shadowed(self) -> bool:
        """A later definition of the same name in the same scope gets the plain id."""
        return self.duplicate > 0

    @property
    def nodes(self) -> list[ScopeNode]:
        """Every definition folded into this symbol, in source order."""
        if self.kind == "property":
            parts = {id(node): node for node in (self.node, *self.accessors.values())}
            return sorted(parts.values(), key=_source_order)
        return [*self.overloads, self.node]

    def part_at(self, line: int, character: int) -> Part | None:
        """The part whose range contains a zero-based UTF-16 position: the accessor or the stub
        the position lies in."""
        point = (line, character)
        for part in self.parts:
            if _point(part.range["start"]) <= point <= _point(part.range["end"]):
                return part
        return None

    def child(self, name: str, *, enclosing: ScopeNode | None = None) -> Symbol | None:
        """The definition of ``name`` that is live at the end of this symbol's scope, or of the
        part ``enclosing`` of it (one accessor of a property)."""
        found = None
        for child in self.children:
            if child.name == name and (enclosing is None or child.enclosing is enclosing):
                found = child
        return found

    def walk(self) -> Iterator[Symbol]:
        """This symbol and every symbol nested in it, in source order."""
        stack = [self]
        while stack:
            symbol = stack.pop()
            yield symbol
            stack.extend(reversed(symbol.children))


class SymbolTable:
    """The symbols of one module, by id, with the duplicate-definition diagnostics."""

    def __init__(self, module: Symbol, diagnostics: Sequence[Diagnostic] = ()) -> None:
        self.module = module
        self._symbols = {symbol.id: symbol for symbol in module.walk()}
        self._diagnostics = list(diagnostics)

    @classmethod
    def build(
        cls, source: ParsedSource, module: str, *, canonical: Canonical = builtins_only
    ) -> SymbolTable:
        """The symbols of ``source``, the text of module ``module``; a file without a tree has
        only its module symbol."""
        return _Builder(source, module, canonical).table()

    def __iter__(self) -> Iterator[Symbol]:
        return iter(self._symbols.values())

    def __len__(self) -> int:
        return len(self._symbols)

    def get(self, symbol_id: str) -> Symbol | None:
        return self._symbols.get(symbol_id)

    def diagnostics(self) -> list[Diagnostic]:
        """New copies of the duplicate-definition diagnostics. Their nodeId names the earlier
        definition; a result that leaves that node out must drop the nodeId."""
        return copy.deepcopy(self._diagnostics)

    def innermost(
        self, line: int, character: int, *, kinds: Collection[SymbolKind] | None = None
    ) -> Symbol | None:
        """The innermost symbol whose range contains a zero-based UTF-16 position, among
        ``kinds`` if given: the one that starts last, and of those the shortest."""
        point = (line, character)
        best: Symbol | None = None
        best_key = ((0, 0), (0, 0))
        for symbol in self._symbols.values():
            if kinds is not None and symbol.kind not in kinds:
                continue
            start, end = _point(symbol.range["start"]), _point(symbol.range["end"])
            if not start <= point <= end:
                continue
            key = (start, (-end[0], -end[1]))
            if best is None or key > best_key:
                best, best_key = symbol, key
        return best


# --- Attributes ---------------------------------------------------------------------------------


def attribute_id(owner: Symbol, name: str) -> str:
    """The id of attribute ``name`` of class ``owner``: ``<owner id>.<name>``, with the suffix
    ``~attr`` when the class also has a member (method, property or class) of that name."""
    clash = any(child.name == name for child in owner.children)
    return f"{owner.id}.{name}~attr" if clash else f"{owner.id}.{name}"


def attribute_owner(
    mro: Iterable[Symbol],
    name: str,
    assigned: Callable[[Symbol], Collection[str]] | None = None,
) -> Symbol | None:
    """The class an attribute belongs to: the first class along ``mro`` that assigns it."""
    names = assigned_names if assigned is None else assigned
    return next((cls for cls in mro if cls.kind == "class" and name in names(cls)), None)


def assigned_names(cls: Symbol) -> frozenset[str]:
    """The attributes a class assigns: names bound in its body (``x = 1``, ``x: int``) and
    attributes assigned through the receiver of its methods (``self.x = ...``, ``cls.x = ...``)."""
    if cls._assigned is None:
        node = cls.node
        names = set(bound_names(node.body)) if isinstance(node, ast.ClassDef) else set()
        for member in cls.children:
            if member.kind in ("method", "property"):
                for function in member.nodes:
                    if isinstance(function, FUNCTION_TYPES):
                        names.update(_receiver_writes(member, function))
        cls._assigned = frozenset(names)
    return cls._assigned


def receiver(member: Symbol, function: FunctionNode) -> str | None:
    """The name of a method's receiver: its first positional parameter, whatever its name (self,
    cls, ...); None for static methods and for methods without positional parameters."""
    if STATICMETHOD in member.decorators:
        return None
    arguments = function.args
    first = (*arguments.posonlyargs, *arguments.args)
    return first[0].arg if first else None


def _receiver_writes(member: Symbol, function: FunctionNode) -> set[str]:
    name = receiver(member, function)
    found: set[str] = set()
    if name is None:
        return found
    stack: list[ast.AST] = list(function.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (*FUNCTION_TYPES, ast.Lambda)) and name in _parameters(node.args):
            continue  # a nested function with a receiver of its own
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.ctx, ast.Store)
            and isinstance(node.value, ast.Name)
            and node.value.id == name
        ):
            found.add(node.attr)
        stack.extend(ast.iter_child_nodes(node))
    return found


def _parameters(arguments: ast.arguments) -> set[str]:
    names = {a.arg for a in (*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs)}
    names.update(a.arg for a in (arguments.vararg, arguments.kwarg) if a is not None)
    return names


# --- Names bound in a scope ---------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ScopeNames:
    """The names a scope binds, as Python's compiler decides them, nested scopes excluded."""

    # Every name bound in the scope: parameters, assignment targets, imports, definitions, ...
    bound: frozenset[str]
    parameters: frozenset[str] = frozenset()
    # Declared with ``global`` or ``nonlocal``: bound in another scope.
    globals: frozenset[str] = frozenset()
    nonlocals: frozenset[str] = frozenset()

    def local(self, name: str) -> bool:
        """``name`` is a variable of this scope."""
        return name in self.bound and name not in self.globals and name not in self.nonlocals


def scope_names(node: ScopeNode | ast.Lambda) -> ScopeNames:
    """The names bound in the scope of ``node``: a module, class, function or lambda."""
    parameters: set[str] = set()
    if isinstance(node, (*FUNCTION_TYPES, ast.Lambda)):
        parameters = _parameters(node.args)
    parameters.update(_type_parameters(node))  # 3.12 and later: visible in the body
    body: Sequence[ast.AST] = [node.body] if isinstance(node, ast.Lambda) else node.body
    bound = set(parameters)
    declared_global: set[str] = set()
    declared_nonlocal: set[str] = set()
    stack: list[ast.AST] = list(body)
    while stack:
        item = stack.pop()
        if isinstance(item, DEFINITION_TYPES):
            bound.add(item.name)
        elif isinstance(item, ast.Global):
            declared_global.update(item.names)
        elif isinstance(item, ast.Nonlocal):
            declared_nonlocal.update(item.names)
        elif isinstance(item, COMPREHENSION_TYPES):
            bound.update(_walrus_targets(item))  # its loop variables are its own
        elif not isinstance(item, ast.Lambda):
            bound.update(_bound_by(item))
            stack.extend(ast.iter_child_nodes(item))
    return ScopeNames(
        frozenset(bound),
        frozenset(parameters),
        frozenset(declared_global),
        frozenset(declared_nonlocal),
    )


def bound_names(body: Iterable[ast.stmt]) -> Iterator[str]:
    """The names a block binds, nested blocks included, definitions and nested scopes excluded."""
    stack: list[ast.AST] = list(body)
    while stack:
        item = stack.pop()
        if isinstance(item, (*DEFINITION_TYPES, ast.Lambda, ast.Global, ast.Nonlocal)):
            continue
        if isinstance(item, COMPREHENSION_TYPES):
            yield from _walrus_targets(item)
        else:
            yield from _bound_by(item)
            stack.extend(ast.iter_child_nodes(item))


def _bound_by(item: ast.AST) -> Iterator[str]:
    if isinstance(item, ast.Name) and isinstance(item.ctx, (ast.Store, ast.Del)):
        yield item.id
    elif isinstance(item, (ast.Import, ast.ImportFrom)):
        for alias in item.names:
            if alias.name != "*":
                yield alias.asname or alias.name.partition(".")[0]
    elif isinstance(item, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and item.name:
        yield item.name
    elif isinstance(item, ast.MatchMapping) and item.rest:
        yield item.rest


def _walrus_targets(comprehension: ast.expr) -> Iterator[str]:
    """Assignment expressions inside a comprehension bind in the enclosing scope (PEP 572)."""
    for node in ast.walk(comprehension):
        if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            yield node.target.id


def _type_parameters(node: ast.AST) -> Iterator[str]:
    for parameter in getattr(node, "type_params", ()):
        name = getattr(parameter, "name", None)
        if isinstance(name, str):
            yield name


# --- Alternatives -------------------------------------------------------------------------------


def exclusive(first: Branch, second: Branch) -> bool:
    """The two places never both run: different branches of one if or match statement, or of one
    try statement where one of them is a handler and the other the try body, its else or another
    handler. A loop's body and its else, or anything and a finally, can both run."""
    for (statement, key), (other, other_key) in zip(first, second, strict=False):
        if statement is not other:
            return False
        if key != other_key:
            return _alternatives(statement, key, other_key)
    return False


def _alternatives(statement: ast.stmt, key: str, other: str) -> bool:
    if isinstance(statement, (ast.If, ast.Match)):
        return True
    if isinstance(statement, TRY_TYPES):
        handlers = [k for k in (key, other) if k.startswith("handler")]
        rest = {key, other}.difference(handlers)
        return len(handlers) == len({key, other}) or (
            len(handlers) == 1 and rest <= {"body", "orelse"}
        )
    return False


# --- Building the table -------------------------------------------------------------------------


class _Builder:
    def __init__(self, source: ParsedSource, module: str, canonical: Canonical) -> None:
        self.file = source.file
        self.lines = source.lines
        self.tree = source.tree
        self.module = module
        self.canonical = canonical
        self.diagnostics: list[Diagnostic] = []

    def table(self) -> SymbolTable:
        tree = self.tree if self.tree is not None else ast.Module(body=[], type_ignores=[])
        root = Symbol(
            id=module_id(self.module),
            name=self.module.rpartition(".")[2],
            qualname="",
            kind="module",
            node=tree,
            parent=None,
            enclosing=None,
            range=text_range(self.file, position(0, 0), self.lines.end()),
        )
        self._scope(root, [tree])
        return SymbolTable(root, self.diagnostics)

    def _scope(self, parent: Symbol, scopes: Sequence[ScopeNode]) -> None:
        """The symbols defined in ``scopes``: the parent's node, or each accessor of a property,
        which share one namespace of ids."""
        in_class = parent.kind == "class"
        groups: dict[str, list[Symbol]] = {}
        for enclosing in scopes:
            for node, branch in _definitions(enclosing.body):
                same = groups.get(node.name)
                if same and isinstance(node, FUNCTION_TYPES) and self._fold(same[-1], node):
                    continue
                symbol = self._symbol(parent, enclosing, node, branch, in_class=in_class)
                groups.setdefault(node.name, []).append(symbol)
                parent.children.append(symbol)
        for name, symbols in groups.items():
            plain = f"{parent.id}.{name}"
            for index, symbol in enumerate(symbols, start=1):
                symbol.duplicate = 0 if index == len(symbols) else index
                symbol.id = f"{plain}#{index}" if symbol.duplicate else plain
        for symbol in parent.children:
            symbol.parts = tuple(
                Part(
                    node,
                    definition_range(self.file, self.lines, node),
                    name_range(self.file, self.lines, node),
                )
                for node in symbol.nodes
                if isinstance(node, DEFINITION_TYPES)
            )
            start = min((part.range["start"] for part in symbol.parts), key=_point)
            end = max((part.range["end"] for part in symbol.parts), key=_point)
            symbol.range = text_range(self.file, start, end)
            symbol.selection_range = next(
                part.selection_range for part in symbol.parts if part.node is symbol.node
            )
        for symbols in groups.values():
            for enclosing in scopes:  # a property's accessors are separate functions
                self._duplicates([s for s in symbols if s.enclosing is enclosing])
        for symbol in parent.children:
            self._scope(symbol, symbol.nodes)

    def _symbol(
        self,
        parent: Symbol,
        enclosing: ScopeNode,
        node: DefinitionNode,
        branch: Branch,
        *,
        in_class: bool,
    ) -> Symbol:
        decorators = self._decorators(node)
        kind: SymbolKind
        if isinstance(node, ast.ClassDef):
            kind = "class"
        elif in_class:
            kind = "property" if PROPERTY_DECORATORS.intersection(decorators) else "method"
        else:
            kind = "function"
        symbol = Symbol(
            id="",
            name=node.name,
            qualname=f"{parent.qualname}.{node.name}" if parent.qualname else node.name,
            kind=kind,
            node=node,
            parent=parent,
            enclosing=enclosing,
            range=parent.range,  # replaced once all definitions of the scope are known
            decorators=decorators,
            branch=branch,
        )
        if kind == "property" and isinstance(node, FUNCTION_TYPES):
            symbol.accessors["get"] = node
        return symbol

    def _fold(self, live: Symbol, node: FunctionNode) -> bool:
        """Fold ``node`` into ``live``, the latest definition of its name: a property accessor, or
        the next overload stub or the implementation after the stubs."""
        if live.kind == "property":
            for decorator in node.decorator_list:
                owner, _, accessor = (decorator_name(decorator) or "").rpartition(".")
                if owner == node.name and accessor in _ACCESSORS:
                    live.accessors[_ACCESSORS[accessor]] = node
                    return True
            return False
        current = live.node
        if (
            live.kind in ("function", "method")
            and isinstance(current, FUNCTION_TYPES)
            and OVERLOAD_DECORATORS.intersection(live.decorators)
        ):
            live.overloads.append(current)
            live.node = node
            live.decorators = self._decorators(node)
            return True
        return False

    def _decorators(self, node: DefinitionNode) -> tuple[str, ...]:
        names = (decorator_name(decorator) for decorator in node.decorator_list)
        return tuple(self.canonical(name) for name in names if name is not None)

    def _duplicates(self, symbols: list[Symbol]) -> None:
        """duplicate-definition for each definition that a later one of the same function or
        class body replaces. Alternatives in exclusive branches (if/else, try/except, match) and
        the throwaway name _ get the severity information instead of warning."""
        for index, symbol in enumerate(symbols[:-1]):
            later = symbols[index + 1 :]
            alternative = all(exclusive(symbol.branch, other.branch) for other in later)
            severity: Severity = "information" if alternative or symbol.name == "_" else "warning"
            self.diagnostics.append(
                {
                    "severity": severity,
                    "code": "duplicate-definition",
                    "message": f"{symbol.name} is defined more than once in this scope.",
                    "args": {"name": symbol.name},
                    "range": symbol.selection_range or symbol.range,
                    "nodeId": symbol.id,
                }
            )


def _definitions(body: Sequence[ast.stmt]) -> Iterator[tuple[DefinitionNode, Branch]]:
    """The definitions of one scope in source order, inside compound statements too, with the
    branch each one sits in; nested scopes are left to their own symbols."""
    stack: list[tuple[Sequence[ast.stmt], int, Branch]] = [(body, 0, ())]
    while stack:
        block, index, branch = stack.pop()
        if index >= len(block):
            continue
        statement = block[index]
        stack.append((block, index + 1, branch))
        if isinstance(statement, DEFINITION_TYPES):
            yield statement, branch
            continue
        for key, inner in reversed(list(_blocks(statement))):
            stack.append((inner, 0, (*branch, (statement, key))))


def _blocks(statement: ast.stmt) -> Iterator[tuple[str, list[ast.stmt]]]:
    if isinstance(statement, (ast.If, ast.For, ast.AsyncFor, ast.While)):
        yield "body", statement.body
        yield "orelse", statement.orelse
    elif isinstance(statement, (ast.With, ast.AsyncWith)):
        yield "body", statement.body
    elif isinstance(statement, TRY_TYPES):
        yield "body", statement.body
        for index, handler in enumerate(statement.handlers):
            yield f"handler{index}", handler.body
        yield "orelse", statement.orelse
        yield "finalbody", statement.finalbody
    elif isinstance(statement, ast.Match):
        for index, case in enumerate(statement.cases):
            yield f"case{index}", case.body


def _point(where: Position) -> tuple[int, int]:
    return where["line"], where["character"]


def _source_order(node: ScopeNode) -> tuple[int, int]:
    return getattr(node, "lineno", 0), getattr(node, "col_offset", 0)
