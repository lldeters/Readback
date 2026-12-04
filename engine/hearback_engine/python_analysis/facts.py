"""Facts about the code of a class: what its methods read, write, mutate and call through their
receiver, and where its attributes are assigned (P1-054, P1-060, P1-061, ADR 013).

The receiver is the first parameter of a method, whatever its name (self, cls, this); a nested
function sees the receiver of the method around it unless it binds the name itself. Accesses of
``<receiver>.<name>`` resolve along the class's C3 MRO (Resolver.receiver_member()), and so do
``super().<name>`` and ``super(Class, <receiver>).<name>``:

- writes: assignment, annotated assignment, the targets of for, with and tuple unpacking, and del;
- reads and writes: augmented assignment;
- mutates: an assignment to a subscript or an attribute of the attribute (``self.x[k] = v``,
  ``self.x.y = v``), del of one of its items, and a call of a known mutating method
  (``self.x.append(v)``). A mutation is never also a read. mutation_confidence() decides, once the
  attribute's type is known from its annotation or initializer, whether it is certain or inferred;
  a method that the known type does not mutate is a read.
- calls: a method called through the receiver, or a property whose accessor runs; the function a
  name or ``Class.method`` refers to; ``getattr(<receiver>, name)()`` as a dynamic call.

``getattr``, ``setattr``, ``delattr`` and ``hasattr`` with a computed name, ``vars(<receiver>)`` and
``<receiver>.__dict__`` are dynamic accesses of the receiver; with a string literal they read or
write that attribute. The engine never runs any of the code it looks at.
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine.graph import shorten
from hearback_engine.python_analysis.modules import Target, Unresolved
from hearback_engine.python_analysis.symbols import (
    COMPREHENSION_TYPES,
    FUNCTION_TYPES,
    LABEL_WINDOW,
    STATICMETHOD,
    FunctionNode,
    InnerScope,
    Symbol,
    dotted,
    expression_text,
    receiver,
    scope_code,
    source_offsets,
)

if TYPE_CHECKING:
    from hearback_engine.graph import Confidence, MutationKind
    from hearback_engine.python_analysis.modules import Module, Resolver
    from hearback_engine.python_analysis.positions import LineIndex

SiteKind = Literal["reads", "writes", "mutates", "calls"]
MethodKindName = Literal["instance", "class", "static"]

# The methods that make a class: their assignments through the receiver initialize attributes, and
# so do those of the methods they call through it (attribute-outside-init).
INITIALIZERS: Final = ("__init__", "__new__", "__post_init__", "__init_subclass__", "setUp")
# Methods Python treats as class or static methods without a decorator.
IMPLICIT_CLASS_METHODS: Final = frozenset({"__init_subclass__", "__class_getitem__"})
IMPLICIT_STATIC_METHODS: Final = frozenset({"__new__"})
CLASSMETHODS: Final = frozenset({"builtins.classmethod", "abc.abstractclassmethod"})
STATICMETHODS: Final = frozenset({STATICMETHOD, "abc.abstractstaticmethod"})

# Container types whose methods change them, by the names their annotations and constructors use.
_LIST_METHODS: Final = frozenset(
    {"append", "extend", "insert", "remove", "pop", "clear", "sort", "reverse"}
)
_DICT_METHODS: Final = frozenset({"update", "pop", "popitem", "clear", "setdefault"})
_SET_METHODS: Final = frozenset(
    {
        "add",
        "update",
        "discard",
        "remove",
        "pop",
        "clear",
        "difference_update",
        "intersection_update",
        "symmetric_difference_update",
    }
)
_DEQUE_METHODS: Final = _LIST_METHODS - {"sort"} | {"appendleft", "extendleft", "popleft", "rotate"}
_BYTEARRAY_METHODS: Final = _LIST_METHODS - {"sort"}
CONTAINER_METHODS: Final[dict[str, frozenset[str]]] = {
    "list": _LIST_METHODS,
    "dict": _DICT_METHODS,
    "set": _SET_METHODS,
    "deque": _DEQUE_METHODS,
    "bytearray": _BYTEARRAY_METHODS,
    "OrderedDict": _DICT_METHODS | {"move_to_end"},
    "Counter": _DICT_METHODS | {"subtract"},
}
# The container a name in an annotation or a constructor call stands for.
_CONTAINERS: Final[dict[str, str]] = {
    "list": "list",
    "List": "list",
    "MutableSequence": "list",
    "dict": "dict",
    "Dict": "dict",
    "MutableMapping": "dict",
    "defaultdict": "dict",
    "DefaultDict": "dict",
    "ChainMap": "dict",
    "OrderedDict": "OrderedDict",
    "Counter": "Counter",
    "set": "set",
    "Set": "set",
    "MutableSet": "set",
    "deque": "deque",
    "Deque": "deque",
    "bytearray": "bytearray",
}
# The containers that displays and comprehensions build.
_DISPLAYS: Final[tuple[tuple[tuple[type[ast.expr], ...], str], ...]] = (
    ((ast.Dict, ast.DictComp), "dict"),
    ((ast.List, ast.ListComp), "list"),
    ((ast.Set, ast.SetComp), "set"),
)
# Containers whose items can be assigned and deleted (self.x[k] = v, del self.x[k]).
_ITEM_ASSIGNMENT: Final = frozenset(
    {"list", "dict", "deque", "bytearray", "OrderedDict", "Counter"}
)
# Every method name that mutates one of the containers: on an attribute of unknown type, a call of
# one of them is an inferred mutation.
MUTATING_METHODS: Final = frozenset().union(*CONTAINER_METHODS.values())
# A type that is known but is none of the containers above (from an annotation or a call).
OTHER_TYPE: Final = "object"

# super(Class, instance)
_SUPER_ARGUMENTS: Final = 2
# Builtins that look attributes of their first argument up by name.
_LOOKUPS: Final = frozenset({"getattr", "setattr", "delattr", "hasattr"})


# --- Facts of one function ----------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Site:
    """One access or call: an edge of ``kind`` to ``target`` with ``node`` as its evidence."""

    kind: SiteKind
    target: Target
    node: ast.expr
    mutation: MutationKind | None = None
    # For mutation "method": the mutating method's name.
    method: str | None = None
    # For a mutation: the access of the attribute itself (``self.x`` in ``self.x[k] = v``), the
    # evidence of a read when the attribute's type has no such mutating method.
    subject: ast.expr | None = None


@dataclass
class FunctionFacts:
    """What one function does: a method, one accessor of a property, or a function nested in
    them. ``symbol`` is the method, the property or the nested function; ``node`` the function."""

    symbol: Symbol
    node: FunctionNode
    receiver: str | None
    sites: list[Site] = field(default_factory=list)
    builtin_calls: set[str] = field(default_factory=set)
    dynamic_self_access: bool = False
    uses_receiver: bool = False


@dataclass(frozen=True, slots=True)
class ClassContext:
    """A class whose code is analyzed, with the resolver of the request and the class's module."""

    resolver: Resolver
    module: Module
    cls: Symbol


def function_facts(
    context: ClassContext,
    symbol: Symbol,
    node: FunctionNode,
    receiver_name: str | None,
    *,
    method: bool,
) -> FunctionFacts:
    """The facts of ``node``, the code of ``symbol`` in the class of ``context``.

    ``receiver_name`` is the receiver visible in the code: the method's first parameter, or for a
    nested function the receiver of the method around it. ``method`` says that ``node`` is the
    method itself, where a zero-argument ``super()`` works.
    """
    return _Collector(context, symbol, node, receiver_name, method=method).run()


def dynamic_call(function: str, expression: str) -> Target:
    """A call whose target ``function`` (getattr) looks up at run time."""
    text = f"The target is looked up at run time with {function}."
    return Target(
        "unresolved", expression, reason=Unresolved("dynamic-call", {"function": function}, text)
    )


def attribute_call(name: str) -> Target:
    """A call of the value of an attribute, ``self.callback()``: a value of unknown type."""
    text = f"{name} is a variable of unknown value."
    return Target("unresolved", name, reason=Unresolved("local-value", {"name": name}, text))


class _Collector:
    def __init__(
        self,
        context: ClassContext,
        symbol: Symbol,
        node: FunctionNode,
        receiver_name: str | None,
        *,
        method: bool,
    ) -> None:
        self.resolver = context.resolver
        self.module = context.module
        self.cls = context.cls
        self.symbol = symbol
        self.node = node
        self.receiver = receiver_name
        self.method = method
        self.parents = _parents(node)
        self.facts = FunctionFacts(symbol, node, receiver_name)

    def run(self) -> FunctionFacts:
        for item, inner in scope_code(self.node):
            visible = self._visible(inner)
            if isinstance(item, ast.Name):
                if visible and item.id == self.receiver and isinstance(item.ctx, ast.Load):
                    self.facts.uses_receiver = True
            elif isinstance(item, ast.Attribute):
                self._attribute(item, inner, visible=visible)
            elif isinstance(item, ast.Call):
                self._call(item, inner, visible=visible)
        return self.facts

    def _visible(self, inner: tuple[InnerScope, ...]) -> bool:
        """The receiver is in scope: no lambda or comprehension around rebinds its name."""
        name = self.receiver
        return name is not None and not any(name in self.module.inner_names(s) for s in inner)

    def _is_receiver(self, expression: ast.expr, *, visible: bool) -> bool:
        return visible and isinstance(expression, ast.Name) and expression.id == self.receiver

    # -- attributes -------------------------------------------------------------------------

    def _attribute(
        self, node: ast.Attribute, inner: tuple[InnerScope, ...], *, visible: bool
    ) -> None:
        value = node.value
        if self._is_receiver(value, visible=visible):
            if node.attr == "__dict__":
                self.facts.dynamic_self_access = True
                return
            target = self.resolver.receiver_member(self.module, self.cls, node.attr)
            self._use(node, target, through_receiver=True)
            return
        if isinstance(value, ast.Call):
            after = self._super(value, inner, visible=visible)
            if after is not None:
                target = self.resolver.receiver_member(
                    self.module, self.cls, node.attr, after=after
                )
                self._use(node, target, through_receiver=True)
            return
        name = dotted(value)
        if name is None or (visible and name.partition(".")[0] == self.receiver):
            return
        owner = self.resolver.resolve_dotted(
            self.module, self.symbol, name, node=self.node, inner=inner
        )
        if owner.kind == "symbol" and owner.symbol is not None and owner.symbol.kind == "class":
            self._use(node, self.resolver.class_member(owner, node.attr), through_receiver=False)

    def _super(
        self, call: ast.Call, inner: tuple[InnerScope, ...], *, visible: bool
    ) -> Symbol | None:
        """The class after which ``super()`` or ``super(Class, <receiver>)`` looks members up."""
        if not isinstance(call.func, ast.Name) or call.keywords:
            return None
        target = self.resolver.resolve_name(
            self.module, self.symbol, call.func.id, node=self.node, inner=inner
        )
        if target.kind != "builtin" or target.name != "builtins.super":
            return None
        if not call.args:
            return self.cls if self.method and visible else None
        if len(call.args) != _SUPER_ARGUMENTS or not self._is_receiver(
            call.args[1], visible=visible
        ):
            return None
        named = self.resolver.resolve_expression(
            self.module, self.symbol, call.args[0], node=self.node, inner=inner
        )
        if named is not None and named.symbol is not None and named.symbol.kind == "class":
            return named.symbol
        return None

    def _use(self, node: ast.Attribute, target: Target, *, through_receiver: bool) -> None:
        """Record how ``node``, which refers to ``target``, is used."""
        parent = self.parents.get(id(node))
        if isinstance(parent, ast.Call) and parent.func is node:
            self._called(parent, target, through_receiver=through_receiver)
            return
        sites = self.facts.sites
        if target.kind == "symbol":
            if target.symbol is not None and target.symbol.kind == "property":
                sites.append(Site("calls", target, node))  # its getter, setter or deleter runs
            return
        if target.kind != "attribute" and not (target.kind == "unresolved" and through_receiver):
            return
        context = node.ctx
        if isinstance(context, (ast.Store, ast.Del)):
            if _declared(node, parent):
                return  # self.conn: Connection assigns nothing
            if target.kind == "attribute":
                if isinstance(parent, ast.AugAssign) and parent.target is node:
                    sites.append(Site("reads", target, node))
                sites.append(Site("writes", target, node))
            return
        mutation = _mutation(node, self.parents)
        if mutation is None:
            sites.append(Site("reads", target, node))
        else:
            kind, method, evidence = mutation
            sites.append(Site("mutates", target, evidence, kind, method, subject=node))

    def _called(self, call: ast.Call, target: Target, *, through_receiver: bool) -> None:
        sites = self.facts.sites
        found = target.symbol
        if target.kind == "symbol" and found is not None:
            if found.kind in ("method", "function", "property"):
                sites.append(Site("calls", target, call))
        elif target.kind == "attribute":
            sites.append(Site("reads", target, call.func))
            text = written(self.module.source.lines, call.func)
            sites.append(Site("calls", attribute_call(text), call))
        elif target.kind == "unresolved" and through_receiver:
            sites.append(Site("calls", target, call))

    # -- calls ------------------------------------------------------------------------------

    def _call(self, call: ast.Call, inner: tuple[InnerScope, ...], *, visible: bool) -> None:
        function = call.func
        if isinstance(function, ast.Call):
            name = self._lookup(function, inner, visible=visible)
            if name is not None and not _literal_name(function):
                text = written(self.module.source.lines, call)
                self.facts.sites.append(Site("calls", dynamic_call(name, text), call))
            return
        if not isinstance(function, ast.Name) or self._is_receiver(function, visible=visible):
            return
        target = self.resolver.resolve_name(
            self.module, self.symbol, function.id, node=self.node, inner=inner
        )
        if target.kind == "builtin":
            name = target.name.partition(".")[2]
            self.facts.builtin_calls.add(name)
            if name == "super" and not call.args and self.method and visible:
                self.facts.uses_receiver = True
            elif call.args and self._is_receiver(call.args[0], visible=visible):
                self._dynamic(call, name)
        elif target.kind == "symbol" and target.symbol is not None:
            if target.symbol.kind in ("method", "function", "property"):
                self.facts.sites.append(Site("calls", target, call))

    def _lookup(
        self, call: ast.Call, inner: tuple[InnerScope, ...], *, visible: bool
    ) -> str | None:
        """``getattr`` when ``call`` is ``getattr(<receiver>, name)``."""
        function = call.func
        if not isinstance(function, ast.Name) or not call.args:
            return None
        if not self._is_receiver(call.args[0], visible=visible):
            return None
        target = self.resolver.resolve_name(
            self.module, self.symbol, function.id, node=self.node, inner=inner
        )
        return "getattr" if target.kind == "builtin" and target.name == "builtins.getattr" else None

    def _dynamic(self, call: ast.Call, name: str) -> None:
        """A builtin applied to the receiver: getattr(self, name), vars(self), ..."""
        if name == "vars":
            self.facts.dynamic_self_access = True
            return
        if name not in _LOOKUPS:
            return
        attribute = _literal_name(call)
        if attribute is None:
            self.facts.dynamic_self_access = True
            return
        target = self.resolver.receiver_member(self.module, self.cls, attribute)
        if target.kind == "attribute":
            kind: SiteKind = "reads" if name in ("getattr", "hasattr") else "writes"
            self.facts.sites.append(Site(kind, target, call))


def _literal_name(call: ast.Call) -> str | None:
    """The attribute name of ``getattr(obj, "name")`` when it is a string literal."""
    name = next(iter(call.args[1:2]), None)
    return name.value if isinstance(name, ast.Constant) and isinstance(name.value, str) else None


def _parents(root: ast.AST) -> dict[int, ast.AST]:
    parents: dict[int, ast.AST] = {}
    stack = [root]
    while stack:
        node = stack.pop()
        for child in ast.iter_child_nodes(node):
            parents[id(child)] = node
            stack.append(child)
    return parents


def _mutation(
    node: ast.Attribute, parents: dict[int, ast.AST]
) -> tuple[MutationKind, str | None, ast.expr] | None:
    """How a loaded ``<receiver>.<name>`` is mutated: the kind, the mutating method, and the
    expression that mutates it; None for a read."""
    link = parents.get(id(node))
    if not isinstance(link, (ast.Subscript, ast.Attribute)) or link.value is not node:
        return None
    top: ast.Subscript | ast.Attribute = link
    while True:
        above = parents.get(id(top))
        if not isinstance(above, (ast.Subscript, ast.Attribute)) or above.value is not top:
            break
        top = above
    if isinstance(top.ctx, ast.Del):
        return "delete", None, top
    if isinstance(top.ctx, ast.Store):
        if _declared(top, parents.get(id(top))):
            return None  # self.items[0]: int stores nothing: a read of self.items
        return ("subscript" if isinstance(link, ast.Subscript) else "attribute"), None, top
    call = parents.get(id(link))
    if isinstance(link, ast.Attribute) and isinstance(call, ast.Call) and call.func is link:
        return ("method", link.attr, call) if link.attr in MUTATING_METHODS else None
    return None


def _declared(target: ast.expr, parent: ast.AST | None) -> bool:
    """``target`` is the target of an annotation without a value, which Python evaluates up to
    the last attribute or subscript but does not assign (PEP 526)."""
    return isinstance(parent, ast.AnnAssign) and parent.target is target and parent.value is None


# --- Types of attributes ------------------------------------------------------------------------


def known_type(annotation: ast.expr | None, value: ast.expr | None) -> str | None:
    """What an attribute holds, from its annotation or else its initializer: one of the containers
    of CONTAINER_METHODS, OTHER_TYPE for any other type, or None when unknown."""
    if annotation is not None:
        named = annotation.value if isinstance(annotation, ast.Subscript) else annotation
        name = dotted(named)
        return None if name is None else _CONTAINERS.get(name.rpartition(".")[2], OTHER_TYPE)
    for types, container in _DISPLAYS:
        if isinstance(value, types):
            return container
    if isinstance(value, ast.Call):
        name = dotted(value.func)
        return OTHER_TYPE if name is None else _CONTAINERS.get(name.rpartition(".")[2], OTHER_TYPE)
    return None


def mutation_confidence(
    container: str | None, mutation: MutationKind, method: str | None
) -> Confidence | None:
    """How sure a mutation of an attribute is, given its known type (known_type()): certain when
    the type is known and the operation changes it, inferred when the type is unknown, and None
    when the known type has no such mutating method (the call only reads)."""
    if container is None:
        return "inferred"
    if mutation == "method":
        methods = CONTAINER_METHODS.get(container)
        if methods is None:
            return "inferred"
        return "certain" if method in methods else None
    if mutation in ("subscript", "delete"):
        return "certain" if container in _ITEM_ASSIGNMENT else "inferred"
    return "inferred" if container in CONTAINER_METHODS else "certain"


# --- Methods ------------------------------------------------------------------------------------


def method_kind(member: Symbol) -> MethodKindName:
    """How a method binds its first parameter; the outer decorator wins if several apply."""
    for decorator in member.decorators:
        if decorator in CLASSMETHODS:
            return "class"
        if decorator in STATICMETHODS:
            return "static"
    if member.name in IMPLICIT_CLASS_METHODS:
        return "class"
    if member.name in IMPLICIT_STATIC_METHODS:
        return "static"
    return "instance"


def receiver_of(member: Symbol, function: FunctionNode) -> str | None:
    """The receiver of a method or property accessor; None for static methods."""
    if method_kind(member) == "static" and member.name not in IMPLICIT_STATIC_METHODS:
        return None
    return receiver(member, function)


def receiver_calls(function: FunctionNode, name: str | None) -> Iterator[str]:
    """The names a function calls through its receiver ``name`` (``self.<name>(...)``), nested
    functions that do not rebind it included."""
    if name is None:
        return
    stack: list[ast.AST] = list(function.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (*FUNCTION_TYPES, ast.Lambda)) and name in _parameter_names(node.args):
            continue
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == name
        ):
            yield node.func.attr
        stack.extend(ast.iter_child_nodes(node))


def _parameter_names(arguments: ast.arguments) -> set[str]:
    names = {a.arg for a in (*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs)}
    names.update(a.arg for a in (arguments.vararg, arguments.kwarg) if a is not None)
    return names


# --- Attribute assignments ----------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Assignment:
    """One place that binds an attribute: in the class body (``member`` None) or through the
    receiver of a method or property (``member``), possibly inside a nested function
    (``function``)."""

    target: ast.expr
    statement: ast.stmt
    member: Symbol | None = None
    function: Symbol | None = None
    annotation: ast.expr | None = None
    value: ast.expr | None = None
    # Bound on the class itself: in the class body or through the receiver of a class method.
    class_level: bool = True
    # An annotation without a value, in the class body or through the receiver
    # (``self.conn: Connection``): declared, not assigned.
    declaration: bool = False

    @property
    def start(self) -> tuple[int, int]:
        return self.target.lineno, self.target.col_offset


def class_assignments(cls: Symbol) -> dict[str, list[Assignment]]:
    """The places that bind each attribute of the class ``cls``, in source order."""
    found: dict[str, list[Assignment]] = {}
    node = cls.node
    if isinstance(node, ast.ClassDef):
        for name, assignment in _body_assignments(node.body):
            found.setdefault(name, []).append(assignment)
    for member in cls.children:
        if member.kind not in ("method", "property"):
            continue
        functions = {id(child.node): child for child in member.walk() if child is not member}
        class_level = method_kind(member) != "instance"
        for function in member.nodes:
            if not isinstance(function, FUNCTION_TYPES):
                continue
            receiver_name = receiver_of(member, function)
            if receiver_name is None:
                continue
            for attribute, assignment in _receiver_assignments(
                function, receiver_name, member, functions, class_level=class_level
            ):
                found.setdefault(attribute, []).append(assignment)
    for assignments in found.values():
        assignments.sort(key=lambda assignment: assignment.start)
    return found


def _body_assignments(body: list[ast.stmt]) -> Iterator[tuple[str, Assignment]]:
    stack: list[tuple[ast.AST, ast.stmt | None]] = [(item, None) for item in reversed(body)]
    while stack:
        item, statement = stack.pop()
        # Definitions are members, and comprehensions bind their names in a scope of their own.
        if isinstance(item, (ast.ClassDef, *FUNCTION_TYPES, ast.Lambda, *COMPREHENSION_TYPES)):
            continue
        if isinstance(item, ast.stmt):
            statement = item
        if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Store) and statement:
            yield item.id, _assignment(item, statement)
        children = list(ast.iter_child_nodes(item))
        stack.extend((child, statement) for child in reversed(children))


def _receiver_assignments(
    function: FunctionNode,
    name: str,
    member: Symbol,
    functions: dict[int, Symbol],
    *,
    class_level: bool,
) -> Iterator[tuple[str, Assignment]]:
    stack: list[tuple[ast.AST, ast.stmt | None, Symbol]] = [
        (item, None, member) for item in reversed(function.body)
    ]
    while stack:
        item, statement, owner = stack.pop()
        if isinstance(item, (*FUNCTION_TYPES, ast.Lambda)):
            if name in _parameter_names(item.args):
                continue
            owner = functions.get(id(item), owner)
        if isinstance(item, ast.stmt):
            statement = item
        if (
            isinstance(item, ast.Attribute)
            and isinstance(item.ctx, ast.Store)
            and isinstance(item.value, ast.Name)
            and item.value.id == name
            and statement is not None
        ):
            yield (
                item.attr,
                _assignment(
                    item, statement, member=member, function=owner, class_level=class_level
                ),
            )
        children = list(ast.iter_child_nodes(item))
        stack.extend((child, statement, owner) for child in reversed(children))


def _assignment(
    target: ast.expr,
    statement: ast.stmt,
    *,
    member: Symbol | None = None,
    function: Symbol | None = None,
    class_level: bool = True,
) -> Assignment:
    annotation = value = None
    declaration = False
    if isinstance(statement, ast.AnnAssign) and statement.target is target:
        annotation, value = statement.annotation, statement.value
        declaration = value is None
    elif isinstance(statement, ast.Assign) and any(t is target for t in statement.targets):
        value = statement.value
    return Assignment(
        target,
        statement,
        member,
        function,
        annotation,
        value,
        class_level=class_level,
        declaration=declaration,
    )


def assignment_range_node(assignment: Assignment) -> ast.stmt | ast.expr:
    """What AttributeAssignment.range covers: the assignment statement, or the target of a for,
    with or other binding."""
    statement = assignment.statement
    if isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        return statement
    return assignment.target


# --- Text ---------------------------------------------------------------------------------------


def written(lines: LineIndex, node: ast.expr | ast.stmt) -> str:
    """An expression as written, for labels, signatures and reasons: at most MAX_LABEL code points
    (graph.shorten()), of which only the first LABEL_WINDOW of the source are read. One that spans
    lines comes without its formatting (expression_text()), so that the text stays on one line;
    one that is longer than LABEL_WINDOW with its whitespace collapsed."""
    start, end = source_offsets(lines, node)
    cut = end - start > LABEL_WINDOW
    text = lines.text[start : start + LABEL_WINDOW] if cut else lines.text[start:end]
    if "\n" in text or "\r" in text:
        if isinstance(node, ast.expr) and not cut:
            text = expression_text(node, lines)
        else:
            text = " ".join(text.split())
    return shorten(text, cut=cut)
