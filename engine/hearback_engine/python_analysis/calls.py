"""The calls in a function's code and what each one calls (spec 6.1.3 steps 1 and 2, ADR 014).

A function is a module-level function, a method, or a function nested in either; a method and the
functions nested in it see the method's receiver (``self``, ``cls``) unless they bind the name
themselves, and ``super()`` works in the method itself. The callee of each call is resolved with
the Resolver, through the receiver along the class's MRO where the call goes through it:

- workspace: a function or method of the workspace, or a workspace class, whose ``__init__``
  runs (``function``). A class that has no ``__init__`` of its own in the workspace runs
  object's or one from outside the workspace, which counts as named.
- named: a builtin, a name from the standard library or a third-party package, or a method that
  a class outside the workspace provides (external-base). The analysis does not look into them.
- unknown: anything else, such as a parameter, a variable, an attribute of unknown value, a name
  that nothing defines, or an expression (``handlers[key]()``, ``getattr(self, name)()``). Such a
  call may do anything (FunctionProps.sideEffectsComplete false).

A method called on a literal (``", ".join(parts)``) is named: its type is known.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine.python_analysis import facts
from hearback_engine.python_analysis.symbols import (
    COMPREHENSION_TYPES,
    FUNCTION_TYPES,
    FunctionNode,
    InnerScopes,
    Symbol,
    dotted,
    scope_code,
)

if TYPE_CHECKING:
    from hearback_engine.python_analysis.modules import Module, Resolver, Target

CalleeKind = Literal["workspace", "named", "unknown"]

# Expressions whose type is known from their syntax: their methods are named calls.
LITERALS: Final = (
    ast.Constant,
    ast.JoinedStr,
    ast.List,
    ast.Tuple,
    ast.Dict,
    ast.Set,
    *COMPREHENSION_TYPES,
)
_SUPER_ARGUMENTS: Final = 2


@dataclass(frozen=True, slots=True)
class Function:
    """A function whose code the analysis reads: ``node`` is the code of ``symbol`` in ``module``.
    ``cls`` is the class of the method it is or is nested in, ``receiver`` the receiver it sees,
    and ``method`` says that it is the method itself."""

    module: Module
    symbol: Symbol
    node: FunctionNode
    cls: Symbol | None = None
    receiver: str | None = None
    method: bool = False

    @property
    def id(self) -> str:
        return self.symbol.id


@dataclass(frozen=True, slots=True)
class CallSite:
    """One call in a function's code. ``target`` is what the callee expression resolves to (None
    when it is no name, attribute chain or receiver access); ``function`` is the workspace function
    that runs; ``receiver`` and ``method`` are set for ``<receiver>.<method>(...)``."""

    node: ast.Call
    inner: InnerScopes
    kind: CalleeKind
    target: Target | None = None
    function: Function | None = None
    receiver: ast.expr | None = None
    method: str | None = None

    @property
    def unknown_receiver(self) -> bool:
        """A method call whose receiver has a type the analysis does not know (an expression, or
        a name whose value is unknown), or whose method a class outside the workspace provides.
        Method-name rules match such calls (inferred)."""
        if self.method is None:
            return False
        if self.target is None:
            return not isinstance(self.receiver, LITERALS)
        return self.target.kind in ("value", "unresolved")


def function_of(module: Module, symbol: Symbol) -> Function | None:
    """The function of a function or method symbol (its implementation, not its overload stubs),
    with the receiver it sees; None for any other symbol."""
    node = symbol.node
    if symbol.kind not in ("function", "method") or not isinstance(node, FUNCTION_TYPES):
        return None
    if symbol.kind == "method" and symbol.parent is not None:
        return Function(module, symbol, node, symbol.parent, facts.receiver_of(symbol, node), True)
    # A function nested in a method sees the method's receiver unless a function on the way, or
    # the function itself, binds its name.
    chain = [symbol]
    owner = symbol.parent
    while owner is not None and owner.kind == "function":
        chain.append(owner)
        owner = owner.parent
    enclosing = chain[-1].enclosing
    if (
        owner is None
        or owner.kind not in ("method", "property")
        or owner.parent is None
        or not isinstance(enclosing, FUNCTION_TYPES)
    ):
        return Function(module, symbol, node)
    receiver = facts.receiver_of(owner, enclosing)
    if receiver is not None and any(
        isinstance(item.node, FUNCTION_TYPES) and module.names(item.node).local(receiver)
        for item in chain
    ):
        receiver = None
    return Function(module, symbol, node, owner.parent, receiver)


class Calls:
    """Resolves the calls of functions, keeping the results for the request."""

    def __init__(self, resolver: Resolver) -> None:
        self.resolver = resolver
        self._sites: dict[tuple[str, str], list[CallSite]] = {}

    def of(self, function: Function) -> list[CallSite]:
        """The calls in the code of ``function``, in source order, lambdas and comprehensions
        included, nested functions and classes excluded."""
        key = (function.module.file, function.id)
        found = self._sites.get(key)
        if found is None:
            found = self._sites[key] = [
                self.site(function, item, inner)
                for item, inner in scope_code(function.node)
                if isinstance(item, ast.Call)
            ]
        return found

    def site(self, function: Function, call: ast.Call, inner: InnerScopes) -> CallSite:
        """The call ``call`` in ``function`` with the inner scopes around it."""
        callee = call.func
        receiver: ast.expr | None = None
        method: str | None = None
        if isinstance(callee, ast.Attribute):
            receiver, method = callee.value, callee.attr
        target = self.resolve(function, callee, inner)
        if target is None:
            literal = receiver is not None and isinstance(receiver, LITERALS)
            kind: CalleeKind = "named" if literal else "unknown"
            return CallSite(call, inner, kind, None, None, receiver, method)
        kind, runs = self._callee(target)
        return CallSite(call, inner, kind, target, runs, receiver, method)

    def resolve(
        self, function: Function, expression: ast.expr, inner: InnerScopes
    ) -> Target | None:
        """What a name, an attribute chain, ``<receiver>.x`` or ``super().x`` in the code of
        ``function`` refers to; None for any other expression."""
        resolver, module = self.resolver, function.module
        name = dotted(expression)
        if name is not None:
            first, _, rest = name.partition(".")
            if rest and self._is_receiver(function, first, inner) and function.cls is not None:
                attribute, _, deeper = rest.partition(".")
                target = resolver.receiver_member(module, function.cls, attribute)
                for part in deeper.split(".") if deeper else ():
                    target = resolver.member(target, part)
                return target
            return resolver.resolve_dotted(
                module, function.symbol, name, node=function.node, inner=inner
            )
        if isinstance(expression, ast.Attribute) and isinstance(expression.value, ast.Call):
            after = self._super(function, expression.value, inner)
            if after is not None and function.cls is not None:
                return resolver.receiver_member(module, function.cls, expression.attr, after=after)
        return None

    def _is_receiver(self, function: Function, name: str, inner: InnerScopes) -> bool:
        """``name`` is the receiver that ``function`` sees at a place inside ``inner``."""
        receiver = function.receiver
        if receiver is None or name != receiver:
            return False
        return not any(receiver in function.module.inner_names(scope) for scope in inner)

    def _super(self, function: Function, call: ast.Call, inner: InnerScopes) -> Symbol | None:
        """The class after which ``super()`` or ``super(Class, <receiver>)`` looks members up."""
        if not isinstance(call.func, ast.Name) or call.keywords or function.cls is None:
            return None
        named = self.resolver.resolve_name(
            function.module, function.symbol, call.func.id, node=function.node, inner=inner
        )
        if named.kind != "builtin" or named.name != "builtins.super":
            return None
        if call.args:
            return self._explicit_super(function, call.args, inner)
        visible = function.receiver is not None and self._is_receiver(
            function, function.receiver, inner
        )
        return function.cls if function.method and visible else None

    def _explicit_super(
        self, function: Function, arguments: list[ast.expr], inner: InnerScopes
    ) -> Symbol | None:
        if len(arguments) != _SUPER_ARGUMENTS:
            return None
        first, second = arguments
        if not isinstance(second, ast.Name) or not self._is_receiver(function, second.id, inner):
            return None
        cls = self.resolve(function, first, inner)
        return cls.symbol if cls is not None and _is_class(cls) else None

    def _callee(self, target: Target) -> tuple[CalleeKind, Function | None]:
        """How a call of ``target`` is classified, and the workspace function that runs."""
        if target.kind in ("external", "builtin") or _outside(target):
            return "named", None
        symbol, module = target.symbol, target.module
        if target.kind == "symbol" and symbol is not None and module is not None:
            if symbol.kind == "class":
                return self._initializer(target)
            function = function_of(module, symbol)
            if function is not None:
                return "workspace", function
        return "unknown", None

    def _initializer(self, cls: Target) -> tuple[CalleeKind, Function | None]:
        """A call of a workspace class runs its ``__init__``: a workspace method, object's, or
        one that a class outside the workspace provides."""
        found = self.resolver.class_member(cls, "__init__")
        if found.kind == "symbol":
            return self._callee(found)
        return ("named" if found.kind == "builtin" or _outside(found) else "unknown"), None


def _outside(target: Target) -> bool:
    """A member that a class outside the workspace provides (external-base): outside code, as a
    name from a package is."""
    return target.reason is not None and target.reason.code == "external-base"


def _is_class(target: Target) -> bool:
    return target.kind == "symbol" and target.symbol is not None and target.symbol.kind == "class"
