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
import itertools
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


@dataclass(frozen=True, slots=True, eq=False)
class Block:
    """One block of a compound statement: ``key`` names it (body, orelse, handler0, finalbody,
    case1, ...), ``index`` is its place among the statement's blocks in source order (blocks()),
    and ``parent`` is the block around the statement, None in the scope's own body."""

    statement: ast.stmt
    key: str
    index: int
    parent: Block | None
    # 1 for a block of a statement in the scope's own body, one more for each block around it.
    depth: int


# Where a definition or an import sits inside its scope: the innermost block around it, None in
# the scope's own body. Each block links to the one around it, so the places in a long elif chain
# share their outer blocks instead of each holding a copy of the whole path.
Branch = Block | None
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
# At most this many code points of an expression's or a statement's source are read for its text:
# every level of a chain such as a()()()... is an expression of its own, and reading or unparsing
# each of them in full would cost the square of the chain's length.
LABEL_WINDOW: Final = 4096
# A chain of names and attributes with more parts is no dotted name (dotted()): resolving one
# chain resolves every prefix of it, which would cost the square of its length.
MAX_DOTTED_PARTS: Final = 64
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
    too deeply), the source text with its whitespace collapsed.

    With ``lines``, an expression whose source is longer than MAX_ID_EXPRESSION code points is not
    unparsed but spelled from its source with the whitespace collapsed: every level of a chain such
    as ``a()()()...`` is an expression of its own, and unparsing each of them would cost the square
    of the chain's length. Above twice that length, only the start of the source is spelled out,
    followed by ``...`` and a hash of its length and of both ends.
    """
    if lines is not None:
        start, end = source_offsets(lines, expression)
        if end - start > MAX_ID_EXPRESSION:
            window = 2 * MAX_ID_EXPRESSION
            if end - start <= window:
                return " ".join(lines.text[start:end].split())
            head, tail = lines.text[start : start + window], lines.text[end - window : end]
            sample = f"{end - start}\0{head}\0{tail}".encode("utf-8", "surrogatepass")
            return f"{' '.join(head.split())}...{hashlib.sha256(sample).hexdigest()[:12]}"
    try:
        return ast.unparse(expression)
    except (RecursionError, ValueError):
        if lines is None:
            return type(expression).__name__
        return " ".join(source_segment(lines, expression).split())


def source_segment(lines: LineIndex, node: ast.expr | ast.stmt) -> str:
    """The source text of an ast node, as written."""
    start, end = source_offsets(lines, node)
    return lines.text[start:end]


def source_offsets(lines: LineIndex, node: ast.expr | ast.stmt) -> tuple[int, int]:
    """Where the source text of an ast node starts and ends in ``lines.text``."""
    start = lines.offset(node.lineno, lines.codepoint_column(node.lineno, node.col_offset))
    end_lineno = node.lineno if node.end_lineno is None else node.end_lineno
    end_column = node.col_offset if node.end_col_offset is None else node.end_col_offset
    return start, lines.offset(end_lineno, lines.codepoint_column(end_lineno, end_column))


def dotted(expression: ast.expr) -> str | None:
    """``a.b.c`` for a chain of names and attributes; None for any other expression and for a
    chain of more than MAX_DOTTED_PARTS parts."""
    parts: list[str] = []
    while isinstance(expression, ast.Attribute):
        if len(parts) == MAX_DOTTED_PARTS - 1:
            return None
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
    branch: Branch = None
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
                names.update(receiver_writes(member))
        cls._assigned = frozenset(names)
    return cls._assigned


def receiver_writes(member: Symbol) -> frozenset[str]:
    """The attributes a method or property assigns through its receiver, in any of its parts."""
    names: set[str] = set()
    for function in member.nodes:
        if isinstance(function, FUNCTION_TYPES):
            names.update(_receiver_writes(member, function))
    return frozenset(names)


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
        stack.extend(child_nodes(node))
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
            if isinstance(item, _BINDERS):
                bound.update(_bound_by(item))
            stack.extend(child_nodes(item))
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
            if isinstance(item, _BINDERS):
                yield from _bound_by(item)
            stack.extend(child_nodes(item))


def binds_before(node: ScopeNode, name: str, before: tuple[int, int]) -> bool:
    """Code of the scope of ``node`` that starts before ``before`` (line, column) binds ``name``
    other than by a definition: an assignment or deletion, a loop, with, except or match target,
    an assignment expression or an import. Nested scopes are left out, as in scope_names()."""
    stack: list[ast.AST] = list(node.body)
    while stack:
        item = stack.pop()
        if isinstance(item, (*DEFINITION_TYPES, ast.Lambda)):
            continue
        if isinstance(item, COMPREHENSION_TYPES):
            names = set(_walrus_targets(item))
        else:
            names = set(_bound_by(item))
            stack.extend(child_nodes(item))
        start = (getattr(item, "lineno", 0), getattr(item, "col_offset", 0))
        if name in names and start < before:
            return True
    return False


# The only nodes that _bound_by() finds names in.
_BINDERS: Final = (
    ast.Name,
    ast.Import,
    ast.ImportFrom,
    ast.ExceptHandler,
    ast.MatchAs,
    ast.MatchStar,
    ast.MatchMapping,
)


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
    """Assignment expressions inside a comprehension bind in the enclosing scope (PEP 572), but
    not those inside a lambda in it, which bind in the lambda."""
    stack: list[ast.AST] = [comprehension]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            yield node.target.id
        stack.extend(child for child in child_nodes(node) if not isinstance(child, ast.Lambda))


def _type_parameters(node: ast.AST) -> Iterator[str]:
    for parameter in getattr(node, "type_params", ()):
        name = getattr(parameter, "name", None)
        if isinstance(name, str):
            yield name


# --- Lambdas and comprehensions -----------------------------------------------------------------

# The scopes inside a symbol's code that are no symbols: a lambda, a comprehension, and the type
# parameter scope of a generic class (PEP 695), in which its bases and keywords are evaluated.
InnerScope = (
    ast.Lambda | ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp | ast.ClassDef
)
# The inner scopes around a place in a scope's code, outermost first.
InnerScopes = tuple[InnerScope, ...]


def inner_names(scope: InnerScope) -> frozenset[str]:
    """The names an inner scope binds: a lambda's parameters and the assignment expressions in
    its body, a comprehension's loop variables, a generic class's type parameters."""
    if isinstance(scope, ast.Lambda):
        return scope_names(scope).bound
    if isinstance(scope, ast.ClassDef):
        return frozenset(_type_parameters(scope))
    return frozenset(
        target.id
        for generator in scope.generators
        for target in ast.walk(generator.target)
        if isinstance(target, ast.Name)
    )


def hides_class_scopes(inner: Sequence[InnerScope]) -> bool:
    """Code inside a lambda or a comprehension does not see the class scope around it, as code in
    a method does not; a type parameter scope does (PEP 695)."""
    return any(not isinstance(scope, ast.ClassDef) for scope in inner)


def scope_code(node: ScopeNode) -> Iterator[tuple[ast.AST, InnerScopes]]:
    """Every node of the code that runs in the scope of ``node``, in source order, with the inner
    scopes around it, which Resolver.resolve_name() takes as ``inner``.

    As Python evaluates it: a comprehension's first iterable and a lambda's defaults run outside
    them. A nested function or class counts with what runs where it is defined (decorators,
    defaults, and a class's bases and keywords, which see its type parameters), not with its
    body, which is a scope of its own. Annotations and the bounds of type parameters are left
    out, so that the code is the same for every Python version: from 3.14 on, Python evaluates
    annotations only on demand (PEP 649), ``from __future__ import annotations`` keeps them as
    strings (PEP 563), a function body never evaluates those of its variables, and the bounds
    are evaluated lazily (PEP 695). Before 3.14, the annotations of a definition and of module
    and class variables run where they stand; they are left out all the same.
    """
    stack: list[tuple[ast.AST, InnerScopes]] = [(item, ()) for item in reversed(node.body)]
    while stack:
        item, inner = stack.pop()
        yield item, inner
        stack.extend(reversed(_code_parts(item, inner)))


def child_nodes(node: ast.AST) -> list[ast.AST]:
    """The child nodes of ``node`` in field order: list(ast.iter_child_nodes(node)) without the two
    generators behind it, for the walks that visit every node of a scope."""
    found: list[ast.AST] = []
    for key in node._fields:
        value = getattr(node, key, None)
        if isinstance(value, ast.AST):
            found.append(value)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, ast.AST):
                    found.append(item)
    return found


def parent_map(root: ast.AST) -> dict[int, ast.AST]:
    """The parent of every node below ``root``, by the node's id()."""
    parents: dict[int, ast.AST] = {}
    stack = [root]
    while stack:
        node = stack.pop()
        for child in child_nodes(node):
            parents[id(child)] = node
            stack.append(child)
    return parents


def _code_parts(item: ast.AST, inner: InnerScopes) -> list[tuple[ast.AST, InnerScopes]]:
    """The parts of ``item`` that run in the same scope, each with the inner scopes around it."""
    if isinstance(item, FUNCTION_TYPES):
        return [(part, inner) for part in (*item.decorator_list, *_defaults(item.args))]
    if isinstance(item, ast.ClassDef):
        header = (*inner, item) if getattr(item, "type_params", None) else inner
        return [
            *((decorator, inner) for decorator in item.decorator_list),
            *((base, header) for base in item.bases),
            *((keyword.value, header) for keyword in item.keywords),
        ]
    if isinstance(item, ast.Lambda):
        return [*((part, inner) for part in _defaults(item.args)), (item.body, (*inner, item))]
    if isinstance(item, COMPREHENSION_TYPES):
        own = (*inner, item)
        elements = (item.key, item.value) if isinstance(item, ast.DictComp) else (item.elt,)
        parts: list[tuple[ast.AST, InnerScopes]] = [
            (element, own)
            for element in elements
            if element is not None  # 3.15: {**d for d in ds} has no value
        ]
        for index, generator in enumerate(item.generators):
            # The first iterable is evaluated in the enclosing scope and passed in.
            parts += [(generator.target, own), (generator.iter, own if index else inner)]
            parts += [(condition, own) for condition in generator.ifs]
        return parts
    if isinstance(item, ast.AnnAssign):
        return [(part, inner) for part in (item.target, item.value) if part is not None]
    return [(child, inner) for child in child_nodes(item)]


def _defaults(arguments: ast.arguments) -> list[ast.expr]:
    return [*arguments.defaults, *(value for value in arguments.kw_defaults if value is not None)]


# --- Alternatives -------------------------------------------------------------------------------


def blocks(statement: ast.stmt) -> Iterator[tuple[str, list[ast.stmt]]]:
    """The blocks of a compound statement in source order, each with its key; Block.index counts
    them."""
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


def enter(branch: Branch, statement: ast.stmt, key: str, index: int) -> Block:
    """The block ``key`` of ``statement``, the ``index``-th of blocks(statement), inside
    ``branch``."""
    return Block(statement, key, index, branch, 1 if branch is None else branch.depth + 1)


def exclusive(first: Branch, second: Branch) -> bool:
    """The two places never both run: different branches of one if or match statement, or of one
    try statement where one of them is a handler and the other the try body, its else or another
    handler. A loop's body and its else, or anything and a finally, can both run. Places from
    different walks of one tree compare by their statements."""
    for block, other in zip(_path(first), _path(second), strict=False):
        if block.statement is not other.statement:
            return False
        if block.index != other.index:
            low, high = sorted((block.index, other.index))
            return high in _later_alternatives(block.statement, low)
    return False


def _path(branch: Branch) -> list[Block]:
    """The blocks from the scope's own body down to ``branch``, outermost first."""
    path: list[Block] = []
    while branch is not None:
        path.append(branch)
        branch = branch.parent
    path.reverse()
    return path


def _later_alternatives(statement: ast.stmt, index: int) -> range:
    """The blocks of ``statement`` after its block ``index`` that never run together with that
    one: the later branches of an if or match statement; for a try statement the handlers after
    its body, and the later handlers and the else block after a handler."""
    if isinstance(statement, ast.If):
        return range(index + 1, 2)
    if isinstance(statement, ast.Match):
        return range(index + 1, len(statement.cases))
    if isinstance(statement, TRY_TYPES):
        handlers = len(statement.handlers)
        if index == 0:
            return range(1, handlers + 1)
        if index <= handlers:
            return range(index + 1, handlers + 2)
    return range(0)


def alternatives_to_later(places: Sequence[Branch]) -> list[bool]:
    """For each of ``places`` (from one walk of a scope, in source order), whether it is
    exclusive() with every later one.

    In linear time: it counts the places inside the later blocks that exclude a block, for each
    block around a place, instead of comparing every pair, which costs n**3 / 6 steps for the n
    branches of an elif chain.
    """
    own: dict[Block, int] = {}
    order: list[Block] = []  # every block around a place, each once
    seen: set[Block] = set()
    for branch in places:
        if branch is not None:
            own[branch] = own.get(branch, 0) + 1
        block = branch
        while block is not None and block not in seen:
            seen.add(block)
            order.append(block)
            block = block.parent
    order.sort(key=lambda block: block.depth)
    inside = dict(own)  # the places in a block, nested blocks included
    for block in reversed(order):
        if block.parent is not None:
            inside[block.parent] = inside.get(block.parent, 0) + inside.get(block, 0)
    # Per statement, the places in its blocks by block index, then as prefix sums.
    counts: dict[int, list[int]] = {}
    for block in order:
        known = counts.get(id(block.statement))
        if known is None:
            known = counts[id(block.statement)] = [0] * sum(1 for _ in blocks(block.statement))
        known[block.index] = inside.get(block, 0)
    sums = {key: [0, *itertools.accumulate(known)] for key, known in counts.items()}
    # The later places that exclude a place in a block: those in the later blocks that exclude
    # the block, and those that exclude the blocks around it.
    excluding: dict[Block, int] = {}
    for block in order:  # outer blocks first
        span = _later_alternatives(block.statement, block.index)
        total = sums[id(block.statement)]
        outer = 0 if block.parent is None else excluding[block.parent]
        excluding[block] = outer + (total[span.stop] - total[span.start] if span else 0)
    last = len(places) - 1
    return [
        (0 if branch is None else excluding[branch]) == last - position
        for position, branch in enumerate(places)
    ]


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
            if len(symbols) == 1:  # nothing defined twice
                continue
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
        alternatives = alternatives_to_later([symbol.branch for symbol in symbols])
        for symbol, alternative in zip(symbols[:-1], alternatives, strict=False):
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
    stack: list[tuple[Sequence[ast.stmt], int, Branch]] = [(body, 0, None)]
    while stack:
        statements, index, branch = stack.pop()
        if index >= len(statements):
            continue
        statement = statements[index]
        if index + 1 < len(statements):
            stack.append((statements, index + 1, branch))
        if isinstance(statement, DEFINITION_TYPES):
            yield statement, branch
            continue
        nested = [
            (inner, 0, enter(branch, statement, key, position))
            for position, (key, inner) in enumerate(blocks(statement))
        ]
        stack.extend(reversed(nested))


def _point(where: Position) -> tuple[int, int]:
    return where["line"], where["character"]


def _source_order(node: ScopeNode) -> tuple[int, int]:
    return getattr(node, "lineno", 0), getattr(node, "col_offset", 0)
