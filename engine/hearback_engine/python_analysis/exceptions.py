"""Exceptions of functions (P1-087, P1-149, P1-150, ADR 014): what a function raises, what its
handlers catch, and what may leave it.

- Raises: each ``raise`` statement names a class: ``raise C(...)`` and ``raise C`` name ``C``; a
  bare ``raise`` and ``raise e`` in a handler ``except C as e`` re-raise the handler's classes.
  Any other expression, such as ``raise make_error()`` or ``raise error``, is a class computed at
  run time (computed-class), and so is a name from outside the workspace whose last part starts
  with a lower-case letter, which is taken for a function. A raise is certain, or inferred when
  the resolution of its class is.
- Surely caught: a raise or a call in the body of a ``try`` whose handlers surely catch the class
  stays in the function (``handled``). The first handler that matches decides; one that re-raises
  (``raise`` or ``raise e`` anywhere in its body) lets it through to the enclosing ``try``. A
  handler surely matches when it names BaseException (or is bare), when Python's own classes are
  subclasses (issubclass on the builtins), when the class's method resolution order in the
  workspace (Resolver.mro()) contains the handler's class, or when both name the same class from
  outside the workspace. It surely does not match when the hierarchy is known and lacks the
  handler's class; a class from outside the workspace has unknown bases and may be an alias of
  one of Python's own (socket.timeout is TimeoutError), so it maybe matches any other class.
  Inferred resolutions only maybe match. Python's own classes are those of the interpreter that
  runs the engine, as for the Resolver.
- Catches: the classes each handler names; a bare ``except`` catches BaseException.
- Propagation: an exception that a workspace function called by F may raise leaves F too, unless
  the call is surely caught there: inferred, with ``via`` the shortest chain of called functions
  (callee first) down to the function that raises it, and the calls in F as evidence. The sets
  are the least fixed point over the call graph that the requested function reaches, so the
  result does not depend on the order of the requests. A function's own raise of a class wins
  over the same class propagated to it.
- Complete: a function whose code, or the code of a workspace function it reaches, calls
  something unknown (calls.py) may raise more and may have more side effects than the analysis
  sees (FunctionProps.sideEffectsComplete false). Calls of builtins and of names from outside
  the workspace count as known; their exceptions are not modeled.

Not modeled: implicit exceptions (``d[k]``, ``int(s)``), ``assert``, ``contextlib.suppress``, a
``finally`` that returns, exceptions of property accessors and of code outside the workspace. The
analysis follows at most MAX_FUNCTIONS functions per request; the functions beyond count as
unknown.
"""

from __future__ import annotations

import ast
import builtins
from collections import deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final

from hearback_engine import graph
from hearback_engine.python_analysis.facts import written
from hearback_engine.python_analysis.modules import COMPUTED_CLASS
from hearback_engine.python_analysis.symbols import (
    FUNCTION_TYPES,
    TRY_TYPES,
    dotted_id,
    expression_text,
    scope_code,
)

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import ExceptionInfo, FactConfidence, Range
    from hearback_engine.python_analysis.calls import Calls, CallSite, Function
    from hearback_engine.python_analysis.modules import Module, Target, Unresolved
    from hearback_engine.python_analysis.positions import LineIndex
    from hearback_engine.python_analysis.symbols import InnerScopes, Symbol

MAX_FUNCTIONS: Final = 2000
# A function by (file, id).
FunctionKey = tuple[str, str]
# The length of the keyword "except", for the evidence of a bare handler.
_EXCEPT: Final = len("except")


@dataclass(frozen=True, slots=True)
class ExceptionClass:
    """An exception class as a raise or a handler names it: ``text`` as written, ``key`` to tell
    classes apart (the target, or the expression of an unresolved class), and what it is: one of
    Python's own (``builtin``), a workspace class (``module``, ``symbol``), a class outside the
    workspace (``outside``, its dotted name), or unresolved (``reason``)."""

    text: str
    key: str
    confidence: FactConfidence
    target: str | None = None
    builtin: type[BaseException] | None = None
    module: Module | None = None
    symbol: Symbol | None = None
    outside: str | None = None
    reason: Unresolved | None = None

    def info(self, evidence: list[Range], confidence: FactConfidence) -> ExceptionInfo:
        found: ExceptionInfo = {"type": self.text, "confidence": confidence}
        if self.target is not None:
            found["target"] = self.target
        found["evidence"] = sorted(evidence, key=_start)
        return found


_BASE_EXCEPTION: Final = ExceptionClass(
    "BaseException",
    dotted_id("builtins.BaseException"),
    "certain",
    dotted_id("builtins.BaseException"),
    builtin=BaseException,
)


@dataclass(frozen=True, slots=True)
class _Raise:
    cls: ExceptionClass
    node: ast.Raise


@dataclass(frozen=True, slots=True)
class _Handler:
    node: ast.ExceptHandler
    classes: tuple[ExceptionClass, ...]
    # The handler's body re-raises what it caught.
    reraises: bool


@dataclass
class _Facts:
    """What one function's own code raises, handles and catches, and its calls."""

    function: Function
    parents: dict[int, ast.AST]
    sites: list[CallSite]
    handlers: dict[int, list[_Handler]] = field(default_factory=dict)
    own: list[_Raise] = field(default_factory=list)
    handled: list[_Raise] = field(default_factory=list)
    catches: list[tuple[ExceptionClass, Range]] = field(default_factory=list)
    # A call of something unknown.
    unknown: bool = False

    @property
    def own_keys(self) -> set[str]:
        return {found.cls.key for found in self.own}


@dataclass
class FunctionExceptions:
    """The exceptions of one function: FunctionProps.raises and catches, the raises its handlers
    surely catch (ExceptionEdgeProps.handled), whether the analysis sees everything, the reasons
    of the classes without a target, by their type as written, and the classes of all of them by
    their key (class_of())."""

    raises: list[ExceptionInfo]
    handled: list[ExceptionInfo]
    catches: list[ExceptionInfo]
    complete: bool
    unresolved: dict[str, Unresolved]
    # Not compared: the classes point at the modules of one request.
    classes: dict[str, ExceptionClass] = field(default_factory=dict, compare=False, repr=False)

    def class_of(self, info: ExceptionInfo) -> ExceptionClass | None:
        """The class of one of the infos: by its target, or by its type as written when it has
        none (an unresolved class)."""
        target = info.get("target")
        if target is not None:
            return self.classes.get(target)
        return next(
            (c for c in self.classes.values() if c.reason is not None and c.text == info["type"]),
            None,
        )


class Exceptions:
    """The exceptions of the functions of one request, kept for the request."""

    def __init__(self, calls: Calls, job: Job | None = None, *, limit: int = MAX_FUNCTIONS):
        self.calls = calls
        self.job = job
        self.limit = limit
        # Keyed by (file, id): files that imports cannot reach may share ids (ADR 013).
        self._facts: dict[FunctionKey, _Facts] = {}
        self._reach: dict[FunctionKey, dict[str, ExceptionClass]] = {}
        self._complete: dict[FunctionKey, bool] = {}
        self._caught: dict[tuple[str, str, int, str, str], bool] = {}

    def of(self, function: Function) -> FunctionExceptions:
        """The exceptions of ``function``."""
        self._solve(function)
        found = self._facts_of(function)
        reach = self._reach[_key(function)]
        own: dict[str, list[_Raise]] = {}
        for raised in found.own:
            own.setdefault(raised.cls.key, []).append(raised)
        raises = [self._own(function, entries) for entries in own.values()]
        raises += [self._propagated(found, k, cls) for k, cls in reach.items() if k not in own]
        handled = self._handled(found, set(reach))
        catches: dict[str, tuple[ExceptionClass, list[Range]]] = {}
        for cls, where in found.catches:
            catches.setdefault(cls.key, (cls, []))[1].append(where)
        classes = [
            *reach.values(),
            *(cls for cls, _ in found.catches),
            *(raised.cls for raised in found.handled),
            *self._caught_classes(found, set(reach)),
        ]
        return FunctionExceptions(
            raises=_ordered(raises),
            handled=_ordered(handled),
            catches=_ordered([cls.info(where, cls.confidence) for cls, where in catches.values()]),
            complete=self._complete[_key(function)],
            unresolved={cls.text: cls.reason for cls in classes if cls.reason is not None},
            classes={cls.key: cls for cls in classes},
        )

    # -- the fixed point --------------------------------------------------------------------

    def _solve(self, function: Function) -> None:
        """The least fixed point for the functions that ``function`` reaches and that are not
        solved yet, in the order of their ids, so that it does not depend on the request."""
        if _key(function) in self._reach:
            return
        order: list[Function] = []
        seen: set[FunctionKey] = set()
        stack = [function]
        while stack and len(order) < self.limit:
            current = stack.pop()
            if _key(current) in seen or _key(current) in self._reach:
                continue
            seen.add(_key(current))
            order.append(current)
            stack.extend(
                site.function
                for site in reversed(self._facts_of(current).sites)
                if site.function is not None
            )
        order.sort(key=lambda item: (item.id, item.module.file))
        reach = {_key(f): {r.cls.key: r.cls for r in self._facts_of(f).own} for f in order}
        complete = {_key(f): not self._facts_of(f).unknown for f in order}
        # A worklist: a function is stepped again only when one of its callees changed, so a long
        # call chain costs its length, not its length times the number of rounds it takes.
        callers: dict[FunctionKey, list[Function]] = {}
        for current in order:
            for site in self._facts_of(current).sites:
                if site.function is not None and _key(site.function) in reach:
                    callers.setdefault(_key(site.function), []).append(current)
        pending = deque(order)
        queued = {_key(f) for f in order}
        while pending:
            if self.job is not None:
                self.job.checkpoint()
            current = pending.popleft()
            queued.discard(_key(current))
            if not self._step(current, reach, complete):
                continue
            for caller in callers.get(_key(current), ()):
                if _key(caller) not in queued:
                    queued.add(_key(caller))
                    pending.append(caller)
        self._reach.update(reach)
        self._complete.update(complete)

    def _step(
        self,
        function: Function,
        reach: dict[FunctionKey, dict[str, ExceptionClass]],
        complete: dict[FunctionKey, bool],
    ) -> bool:
        """Add what the callees of ``function`` let through; True when anything changed."""
        changed = False
        own = _key(function)
        found = reach[own]
        for site in self._facts_of(function).sites:
            callee = site.function
            if callee is None:
                continue
            other = _key(callee)
            # A function beyond the limit is neither in reach nor solved: unknown.
            known = other in reach or other in self._reach
            for key, cls in reach.get(other, self._reach.get(other, {})).items():
                if key not in found and not self._surely_caught(function, site.node, cls):
                    found[key] = cls
                    changed = True
            callee_complete = complete.get(other, self._complete.get(other, False))
            if complete[own] and not (known and callee_complete):
                complete[own] = False
                changed = True
        return changed

    def _reach_of(self, function: Function) -> dict[str, ExceptionClass]:
        return self._reach.get(_key(function), {})

    # -- results ----------------------------------------------------------------------------

    def _own(self, function: Function, entries: list[_Raise]) -> ExceptionInfo:
        """One class that the function raises itself; the first raise names it as written."""
        certain = any(entry.cls.confidence == "certain" for entry in entries)
        evidence = [_range(function, entry.node) for entry in entries]
        return entries[0].cls.info(evidence, "certain" if certain else "inferred")

    def _propagated(self, found: _Facts, key: str, cls: ExceptionClass) -> ExceptionInfo:
        function = found.function
        sites = self._passing(found, key, cls, caught=False)
        info = cls.info([_range(function, site.node) for site in sites], "inferred")
        info["via"] = self._via(function, key, cls)
        return info

    def _handled(self, found: _Facts, raised: set[str]) -> list[ExceptionInfo]:
        """The own raises and the exceptions of callees that handlers surely catch, unless the
        function raises the class all the same."""
        function = found.function
        evidence: dict[str, list[Range]] = {}
        result: dict[str, ExceptionInfo] = {}
        for entry in found.handled:
            key = entry.cls.key
            if key in raised:
                continue
            info = result.setdefault(key, entry.cls.info([], entry.cls.confidence))
            evidence.setdefault(key, []).append(_range(function, entry.node))
            if entry.cls.confidence == "certain":
                info["confidence"] = "certain"
        for site in found.sites:
            callee = site.function
            if callee is None:
                continue
            for key, cls in self._reach_of(callee).items():
                if key in raised or not self._surely_caught(function, site.node, cls):
                    continue
                if key not in result:
                    result[key] = cls.info([], "inferred")
                    result[key]["via"] = [callee.id, *self._via(callee, key, cls)]
                evidence.setdefault(key, []).append(_range(function, site.node))
        for key, info in result.items():
            info["evidence"] = sorted(evidence[key], key=_start)
        return list(result.values())

    def _caught_classes(self, found: _Facts, raised: set[str]) -> list[ExceptionClass]:
        """The classes of callees that handlers of ``found``'s function surely catch."""
        return [
            cls
            for site in found.sites
            if site.function is not None
            for key, cls in self._reach_of(site.function).items()
            if key not in raised and self._surely_caught(found.function, site.node, cls)
        ]

    def _passing(
        self, found: _Facts, key: str, cls: ExceptionClass, *, caught: bool
    ) -> list[CallSite]:
        """The calls in ``found``'s function through which ``key`` comes, surely caught or not."""
        return [
            site
            for site in found.sites
            if site.function is not None
            and key in self._reach_of(site.function)
            and self._surely_caught(found.function, site.node, cls) == caught
        ]

    def _via(self, function: Function, key: str, cls: ExceptionClass) -> list[str]:
        """The shortest chain of called functions, callee first, from ``function`` to one that
        raises ``key`` itself; calls in source order break ties."""
        queue: deque[tuple[Function, list[str]]] = deque([(function, [])])
        seen = {_key(function)}
        while queue:
            current, path = queue.popleft()
            found = self._facts_of(current)
            if path and key in found.own_keys:
                return path
            for site in self._passing(found, key, cls, caught=False):
                callee = site.function
                if callee is not None and _key(callee) not in seen:
                    seen.add(_key(callee))
                    queue.append((callee, [*path, callee.id]))
        return []  # pragma: no cover - whatever a function reaches, some function raises

    # -- one function -----------------------------------------------------------------------

    def _facts_of(self, function: Function) -> _Facts:
        found = self._facts.get(_key(function))
        if found is None:
            if self.job is not None:
                self.job.checkpoint()
            sites = self.calls.of(function)
            found = _Facts(function, _parents(function.node), sites)
            found.unknown = any(site.kind == "unknown" for site in sites)
            self._facts[_key(function)] = found
            self._collect(found)
        return found

    def _collect(self, found: _Facts) -> None:
        function = found.function
        lines, file = function.module.source.lines, function.module.file
        for item, inner in scope_code(function.node):
            if isinstance(item, ast.ExceptHandler):
                for cls, expression in self._handler_classes(function, item):
                    where = (
                        _keyword_range(lines, file, item)
                        if expression is None
                        else lines.range(file, expression)
                    )
                    found.catches.append((cls, where))
            elif isinstance(item, ast.Raise):
                for cls in self._raised(found, item, inner):
                    raised = _Raise(cls, item)
                    if self._surely_caught(function, item, cls):
                        found.handled.append(raised)
                    else:
                        found.own.append(raised)

    def _raised(self, found: _Facts, node: ast.Raise, inner: InnerScopes) -> list[ExceptionClass]:
        """The classes a raise statement raises."""
        exception = node.exc
        handler = _reraised(found.parents, node, found.function.node)
        if handler is not None:
            return list(self._handlers(found, handler).classes)
        if exception is None:
            return []  # outside a handler: it re-raises what a caller handles
        function = found.function
        if isinstance(exception, ast.Call):
            named = self._class(function, exception.func, inner)
            if named.reason is not COMPUTED_CLASS:
                return [named]
            text = written(function.module.source.lines, exception)
            return [_unresolved(text, expression_text(exception), COMPUTED_CLASS)]
        return [self._class(function, exception, inner)]

    def _handlers(self, found: _Facts, handler: ast.ExceptHandler) -> _Handler:
        """A handler with its classes."""
        statement = found.parents.get(id(handler))
        if isinstance(statement, TRY_TYPES):
            for item in self._try_handlers(found, statement):
                if item.node is handler:
                    return item
        return _Handler(handler, (), reraises=True)  # pragma: no cover - a handler has a try

    def _try_handlers(self, found: _Facts, statement: ast.stmt) -> list[_Handler]:
        """The handlers of a try statement with their classes, kept per statement."""
        handlers = found.handlers.get(id(statement))
        if handlers is None:
            handlers = found.handlers[id(statement)] = [
                _Handler(
                    item,
                    tuple(cls for cls, _ in self._handler_classes(found.function, item)),
                    _reraises(item),
                )
                for item in getattr(statement, "handlers", ())
            ]
        return handlers

    def _handler_classes(
        self, function: Function, handler: ast.ExceptHandler
    ) -> list[tuple[ExceptionClass, ast.expr | None]]:
        """The classes a handler names, each with its expression (None for a bare handler)."""
        kind = handler.type
        if kind is None:
            return [(_BASE_EXCEPTION, None)]
        parts = kind.elts if isinstance(kind, ast.Tuple) else [kind]
        return [(self._class(function, part, ()), part) for part in parts]

    def _class(
        self, function: Function, expression: ast.expr, inner: InnerScopes
    ) -> ExceptionClass:
        """The exception class an expression names."""
        text = written(function.module.source.lines, expression)
        key = expression_text(expression)
        target = self.calls.resolve(function, expression, inner)
        if target is None:
            return _unresolved(text, key, COMPUTED_CLASS)
        return _resolved(text, key, target)

    # -- handlers ---------------------------------------------------------------------------

    def _surely_caught(self, function: Function, node: ast.AST, cls: ExceptionClass) -> bool:
        """A handler around ``node`` in ``function`` surely catches ``cls`` and keeps it."""
        cache = (*_key(function), id(node), cls.key, cls.confidence)
        known = self._caught.get(cache)
        if known is None:
            known = self._caught[cache] = self._search(self._facts_of(function), node, cls)
        return known

    def _search(self, found: _Facts, node: ast.AST, cls: ExceptionClass) -> bool:
        parents = found.parents
        child, parent = node, parents.get(id(node))
        while parent is not None and parent is not found.function.node:
            if isinstance(parent, ast.Lambda):
                return False  # the lambda may run anywhere
            if (
                isinstance(parent, TRY_TYPES)
                and any(child is item for item in parent.body)
                and self._keeps(self._try_handlers(found, parent), cls)
            ):
                return True
            child, parent = parent, parents.get(id(parent))
        return False

    def _keeps(self, handlers: list[_Handler], cls: ExceptionClass) -> bool:
        """The handlers of one try statement surely catch ``cls`` and do not re-raise it. The
        first handler that matches decides; one that may match and re-raises may let it out."""
        for handler in handlers:
            verdicts = [self._matches(cls, named) for named in handler.classes]
            if True in verdicts:
                return not handler.reraises
            if None in verdicts and handler.reraises:
                return False
        return False

    def _matches(self, cls: ExceptionClass, handler: ExceptionClass) -> bool | None:
        """Whether ``except <handler>`` catches ``cls``: True surely, False surely not, None
        maybe."""
        if handler.builtin is BaseException and handler.confidence == "certain":
            return True
        if cls.reason is not None or handler.reason is not None:
            return None
        if cls.confidence != "certain" or handler.confidence != "certain":
            return None
        return self._subclass(cls, handler)

    def _subclass(self, cls: ExceptionClass, handler: ExceptionClass) -> bool | None:
        """Whether ``cls`` is ``handler`` or a subclass of it."""
        if cls.builtin is not None:
            if handler.builtin is not None:
                return issubclass(cls.builtin, handler.builtin)
            # Python's own classes derive from no workspace class, but a name from outside may
            # be an alias of one of them.
            return False if handler.symbol is not None else None
        if cls.outside is not None:
            if cls.outside == handler.outside:
                return True
            return False if handler.symbol is not None else None
        if cls.symbol is None or cls.module is None:
            return None  # pragma: no cover - a class is builtin, outside, workspace or reason
        return self._in_mro(cls.module, cls.symbol, handler)

    def _in_mro(self, module: Module, symbol: Symbol, handler: ExceptionClass) -> bool | None:
        order = self.calls.resolver.mro(module, symbol)
        known = order.error is None
        for ref in order.classes:
            if ref.symbol is not None:
                if handler.symbol is ref.symbol:
                    return ref.confidence == "certain" or None
                continue
            if ref.reason is not None or not _is_python_name(ref.name):
                if handler.outside is not None and ref.name == handler.outside:
                    return ref.confidence == "certain" or None
                known = False  # a class outside the workspace whose bases are unknown
                continue
            builtin = _builtin_class(ref.name)
            if (
                builtin is not None
                and handler.builtin is not None
                and issubclass(builtin, handler.builtin)
            ):
                return ref.confidence == "certain" or None
        return False if known and handler.outside is None else None


def _key(function: Function) -> FunctionKey:
    return function.module.file, function.id


def _range(function: Function, node: ast.AST) -> Range:
    return function.module.source.lines.range(function.module.file, node)  # type: ignore[arg-type]


def _resolved(text: str, key: str, target: Target) -> ExceptionClass:
    """The exception class that ``target`` is, or a computed one."""
    confidence = target.confidence
    if target.kind == "builtin":
        builtin = _builtin_class(target.name)
        if builtin is not None:
            identifier = dotted_id(target.name)
            return ExceptionClass(text, identifier, confidence, identifier, builtin=builtin)
    symbol = target.symbol
    if target.kind == "symbol" and symbol is not None and symbol.kind == "class":
        return ExceptionClass(
            text, symbol.id, confidence, symbol.id, module=target.module, symbol=symbol
        )
    if target.kind == "external" and target.name.rpartition(".")[2][:1].isupper():
        identifier = dotted_id(target.name)
        return ExceptionClass(text, identifier, confidence, identifier, outside=target.name)
    if target.kind == "unresolved" and target.reason is not None:
        return _unresolved(text, key, target.reason)
    return _unresolved(text, key, COMPUTED_CLASS)


def _unresolved(text: str, key: str, reason: Unresolved) -> ExceptionClass:
    return ExceptionClass(text, f"?{key}", "certain", reason=reason)


def _builtin_class(name: str) -> type[BaseException] | None:
    """Python's own exception class that ``builtins.<name>`` names in this interpreter."""
    found = getattr(builtins, name.rpartition(".")[2], None)
    return found if isinstance(found, type) and issubclass(found, BaseException) else None


def _is_python_name(name: str) -> bool:
    """``builtins.<name>``: one of Python's own classes, such as builtins.object."""
    return name.rpartition(".")[0] == "builtins"


def _reraised(
    parents: dict[int, ast.AST], node: ast.Raise, function: ast.AST
) -> ast.ExceptHandler | None:
    """The handler whose exception ``node`` re-raises: the innermost handler around a bare
    ``raise``, or the one that binds the name of ``raise <name>``."""
    exception = node.exc
    if exception is not None and not isinstance(exception, ast.Name):
        return None
    parent = parents.get(id(node))
    while parent is not None and parent is not function:
        named = exception is None or (
            isinstance(exception, ast.Name) and getattr(parent, "name", None) == exception.id
        )
        if isinstance(parent, ast.ExceptHandler) and named:
            return parent
        parent = parents.get(id(parent))
    return None


def _reraises(handler: ast.ExceptHandler) -> bool:
    """The handler's body contains ``raise`` or ``raise <its name>``, outside nested functions,
    classes and handlers (whose bare raise re-raises their own exception)."""
    stack: list[ast.AST] = list(handler.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (*FUNCTION_TYPES, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(node, ast.Raise):
            exception = node.exc
            if exception is None or (
                isinstance(exception, ast.Name) and exception.id == handler.name
            ):
                return True
        if isinstance(node, ast.ExceptHandler):
            stack.extend(
                item
                for item in ast.walk(node)
                if isinstance(item, ast.Raise)
                and isinstance(item.exc, ast.Name)
                and item.exc.id == handler.name
            )
            continue
        stack.extend(ast.iter_child_nodes(node))
    return False


def _parents(root: ast.AST) -> dict[int, ast.AST]:
    parents: dict[int, ast.AST] = {}
    stack = [root]
    while stack:
        node = stack.pop()
        for child in ast.iter_child_nodes(node):
            parents[id(child)] = node
            stack.append(child)
    return parents


def _keyword_range(lines: LineIndex, file: str, handler: ast.ExceptHandler) -> Range:
    """The keyword of a bare ``except:``."""
    start = lines.from_utf8(handler.lineno, handler.col_offset)
    end = lines.from_utf8(handler.lineno, handler.col_offset + _EXCEPT)
    return graph.text_range(file, start, end)


def _start(where: Range) -> tuple[int, int]:
    return where["start"]["line"], where["start"]["character"]


def _ordered(found: list[ExceptionInfo]) -> list[ExceptionInfo]:
    """By the first evidence, then by type."""

    def place(info: ExceptionInfo) -> tuple[int, int, str]:
        evidence = info.get("evidence") or []
        first = _start(evidence[0]) if evidence else (0, 0)
        return (*first, info["type"])

    return sorted(found, key=place)
