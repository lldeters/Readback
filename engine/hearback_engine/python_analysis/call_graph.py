"""python/callGraph: the callers and callees of a function over k hops across the workspace files
(P1-019, P1-022, P1-034, P1-067 to P1-069, P1-072, P1-073, spec 6.1.3, ADR 013).

The focus is the function or method that params.symbol names (a symbol inside one, such as a
nested class, focuses it), else the innermost one at params.position; without one the document is
empty and carries symbol-not-found.

- outgoing: the calls in the focus's code and, hop by hop, in the code of the workspace functions
  they reach, up to ``hops`` levels. The resolver parses the files they lead to on demand.
- incoming: the functions whose code calls the focus, and hop by hop their callers. The reverse
  index over the summaries of the workspace index (workspace_index.Callers) names the candidates,
  whose calls are then resolved; files the index lacks are summarized on demand, cancellably.
- both: the union of the two.

Every call resolves with steps 1 and 2 of spec 6.1.3 (calls.py, modules.py): local scopes,
``self``, ``cls`` and ``super()``, and the workspace imports, certain or inferred. A call of a
workspace function or method gets an edge to its node, a call of a workspace class one to its
``__init__`` (or to the class when no workspace class along its MRO defines one), a call of a
name from the standard library or a third-party package one to the external node of its
top-level package (py:json, ExternalProps.names lists the dotted names behind its edges). Builtins
are no targets: FunctionProps.builtinCalls lists them. Every other call leads to an unresolved
node: ``getattr(...)()`` is a dynamic-call, ``handlers[key]()`` a subscript-call, and the call of a
variable, a parameter, an attribute's value or any other computed callee a local-value; names that
do not resolve keep their reason (undefined-name, module-not-found, module-unavailable,
never-assigned, external-base).

``obj.method()`` on a receiver of unknown type goes to step 3, Jedi (jedi_support.py), when
options.useJedi is true (the default): outgoing for the calls the hops follow, incoming for the
calls of the candidate callers whose method name is the target's. What Jedi finds is inferred with
CallEdgeProps.resolvedBy jedi (an edge that steps 1 and 2 also find keeps their confidence and no
resolvedBy); a workspace function it finds is followed like any other. Such a call stays
unresolved: type-resolution-off when useJedi is false, unknown-receiver-type when Jedi found no
target, and type-resolution-skipped when Jedi did not examine it because its budget was spent
(jedi-budget-exceeded) or it failed (jedi-unavailable).

Every function and method of the document carries the props of the class anatomy (signature,
parameters, metrics, side effects, exceptions, builtinCalls, dynamicSelfAccess; not selfUnused,
which needs the whole class) and draws ``raises`` and ``catches`` edges to the exception classes:
the workspace class's node, an external node per class (py:builtins.TimeoutError,
ExternalProps.symbol), or an unresolved node for a class that cannot be determined. A raise that a
handler of the same function surely catches has ExceptionEdgeProps.handled, a propagated one its
``via``.

Edges merge per kind, source and target, with the evidence of every site and the confidence of
the surest one. A node's parent is the node of the definition around it (the class of a method,
the function around a nested function) when the document has that node for its own sake, as
Node.parent requires; the call graph adds no container nodes. A function of a file that imports
cannot reach (ModuleMap.reachable(): ``shop.py`` next to ``shop/__init__.py``) shares its symbol id
with the file that imports do reach, so its node id gets the suffix ``~<path relative to the
workspace folder>``; params.symbol may carry it. Calls at module level and in class bodies are
not modeled, and neither are property accessors. The document is cut at graph.node_cap(), which
is at most 3,000 nodes for the call graph (meta.truncated, graph-truncated), keeping the focus;
nodes come in the order the hops find them, the exception classes last.
"""

from __future__ import annotations

import ast
from collections import deque
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Final, Literal

from hearback_engine import graph
from hearback_engine.python_analysis import facts, metrics
from hearback_engine.python_analysis.calls import LITERALS, Function, function_of
from hearback_engine.python_analysis.class_anatomy import function_props
from hearback_engine.python_analysis.facts import ClassContext
from hearback_engine.python_analysis.modules import (
    Resolver,
    Target,
    Unresolved,
    external_group,
    relative_path,
    top_level,
)
from hearback_engine.python_analysis.side_effects import Effects, rule_set
from hearback_engine.python_analysis.symbols import edge_id, expression_text, unresolved_id
from hearback_engine.python_analysis.workspace_index import Callers

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        CallEdgeProps,
        Confidence,
        Diagnostic,
        Edge,
        EdgeKind,
        ExceptionEdgeProps,
        ExceptionInfo,
        ExternalProps,
        GraphDocument,
        Node,
        Range,
        ReceiverArgs,
    )
    from hearback_engine.protocol import CallDirection, CallGraphParams
    from hearback_engine.python_analysis.calls import CallSite
    from hearback_engine.python_analysis.exceptions import ExceptionClass, FunctionExceptions
    from hearback_engine.python_analysis.jedi_support import Answer, JediRequest, JediTarget
    from hearback_engine.python_analysis.modules import Module
    from hearback_engine.python_analysis.side_effects import RuleSet
    from hearback_engine.python_analysis.symbols import Symbol
    from hearback_engine.workspace import Workspace

_RANK: Final[dict[Confidence, int]] = {"unresolved": 0, "inferred": 1, "certain": 2}
# The reasons of an obj.method() call on a receiver of unknown type.
ReceiverCode = Literal["type-resolution-off", "unknown-receiver-type", "type-resolution-skipped"]
_SUBSCRIPT_CALL: Final = Unresolved(
    "subscript-call", {}, "The target is the result of a subscript."
)
_GETATTR_CALL: Final = Unresolved(
    "dynamic-call", {"function": "getattr"}, "The target is looked up at run time with getattr."
)


def analyze(params: CallGraphParams, job: Job) -> GraphDocument:
    """The call graph around the function at params.symbol or params.position."""
    source = params["source"]
    workspace = params["workspace"]
    files = job.workspace(
        source=source,
        root=workspace["root"],
        files=workspace["files"],
        overlays=workspace.get("overlays", ()),
        withheld=workspace.get("withheld", ()),
    )
    resolver = Resolver.of(files)
    document = graph.empty_document("callGraph")
    module = resolver.module_at(source["file"])
    if module is None:  # deleted in the working tree
        document["meta"] = job.meta()
        return document
    options = params.get("options", {})
    rules = rule_set(options.get("sideEffectRules"))
    cap = graph.node_cap(options.get("maxNodes"), "callGraph")
    jedi = _jedi(job, files, resolver) if options.get("useJedi", True) else None
    builder = _CallGraph(resolver, files, job, rules, jedi=jedi, cap=cap)
    focus, diagnostics = _focus(module, params, builder.tag(module))
    focus_id = None
    try:
        if focus is not None:
            focus_id = builder.build(focus, params["hops"], params["direction"])
            document["focus"] = focus_id
    finally:
        if jedi is not None:
            jedi.close()
    document["nodes"] = builder.nodes_in_order()
    document["edges"] = [draft.edge() for draft in builder.edges.values()]
    document["diagnostics"] = [
        *builder.source_diagnostics(module),
        *builder.file_diagnostics(module.file),
        *rules.diagnostics(),
        *([] if jedi is None else jedi.diagnostics()),
        *diagnostics,
    ]
    document["meta"] = job.meta()
    graph.truncate(
        document,
        cap,
        keep=[] if focus_id is None else [focus_id],
        edge_limit=graph.EDGE_FACTOR * cap,
    )
    return document


def _jedi(job: Job, workspace: Workspace, resolver: Resolver) -> JediRequest:
    """Step 3 for this request (jedi_support.py); Jedi itself loads with the first site."""
    from hearback_engine.python_analysis.jedi_support import (  # noqa: PLC0415 - P1-028
        JediRequest,
    )

    return JediRequest(
        job.session.jedi,
        job,
        root=workspace.root or "",
        files=workspace.paths,
        search_path=resolver.modules.roots.search_path(),
        storage=job.session.settings.storage_directory,
    )


# --- The focus ----------------------------------------------------------------------------------


def _focus(
    module: Module, params: CallGraphParams, tag: str | None
) -> tuple[Function | None, list[Diagnostic]]:
    """The function that params.symbol names or contains, else the innermost one at
    params.position; symbol-not-found for each that finds none. ``tag`` is the suffix of the
    source file's ids, which params.symbol may carry."""
    diagnostics: list[Diagnostic] = []
    symbol_id = params.get("symbol")
    if symbol_id is not None:
        plain = symbol_id
        if tag is not None and symbol_id.endswith(f"~{tag}"):
            plain = symbol_id.removesuffix(f"~{tag}")
        found = _enclosing_function(module, module.symbols.get(plain))
        if found is not None:
            return found, diagnostics
        diagnostics.append(
            {
                "severity": "warning",
                "code": "symbol-not-found",
                "message": f"The symbol {symbol_id} was not found.",
                "args": {"symbol": symbol_id},
            }
        )
    where = params.get("position")
    if where is not None:
        inner = module.symbols.innermost(
            where["line"], where["character"], kinds=("function", "method")
        )
        found = _enclosing_function(module, inner)
        if found is not None:
            return found, diagnostics
        point = graph.position(where["line"], where["character"])
        diagnostics.append(
            {
                "severity": "warning",
                "code": "symbol-not-found",
                "message": "There is no function or method at the position.",
                "args": {},
                "range": graph.text_range(module.file, point, point),
            }
        )
    return None, diagnostics


def _enclosing_function(module: Module, symbol: Symbol | None) -> Function | None:
    while symbol is not None:
        if symbol.kind in ("function", "method"):
            found = function_of(module, symbol)
            if found is not None:
                return found
        symbol = symbol.parent
    return None


# --- Building the graph -------------------------------------------------------------------------


@dataclass
class _EdgeDraft:
    kind: EdgeKind
    source: str
    target: str
    confidence: Confidence
    evidence: dict[tuple[int, int, int, int], Range] = field(default_factory=dict)
    props: ExceptionEdgeProps | None = None
    # Which steps found the edge's sites: Jedi (step 3) or steps 1 and 2.
    by_jedi: bool = False
    by_steps: bool = False

    def edge(self) -> Edge:
        edge: Edge = {
            "id": edge_id(self.kind, self.source, self.target),
            "kind": self.kind,
            "source": self.source,
            "target": self.target,
            "confidence": self.confidence,
        }
        if self.evidence:
            edge["evidence"] = [self.evidence[key] for key in sorted(self.evidence)]
        if self.props is not None:
            edge["props"] = self.props
        elif self.by_jedi and not self.by_steps:
            props: CallEdgeProps = {"resolvedBy": "jedi"}
            edge["props"] = props
        return edge


class _CallGraph:
    def __init__(  # noqa: PLR0913 - the parts of one request
        self,
        resolver: Resolver,
        workspace: Workspace,
        job: Job,
        rules: RuleSet,
        *,
        jedi: JediRequest | None,
        cap: int,
    ) -> None:
        self.resolver = resolver
        self.workspace = workspace
        self.job = job
        self.effects = Effects(resolver, rules, job)
        self.calls = self.effects.calls
        # Step 3, None when options.useJedi is false.
        self.jedi = jedi
        self.cap = cap
        self.nodes: dict[str, Node] = {}
        self.edges: dict[str, _EdgeDraft] = {}
        # The function and method nodes, whose props and exceptions come last.
        self.functions: dict[str, Function] = {}
        # The definition behind each function, method and class node, for the parents.
        self._symbols: dict[str, tuple[Module, Symbol]] = {}
        self._names: dict[str, set[str]] = {}
        self._tags: dict[str, str | None] = {}
        self._code_lines: dict[str, frozenset[int]] = {}
        # The problems of the files the incoming search could not look into.
        self._unread: list[Diagnostic] = []

    # -- the document -----------------------------------------------------------------------

    def build(self, focus: Function, hops: int, direction: CallDirection) -> str:
        """Collect the nodes and edges around ``focus``; return the focus's node id."""
        focus_id = self._function_node(focus)
        if direction in ("outgoing", "both"):
            self._outgoing(focus, hops)
        if direction in ("incoming", "both"):
            self._incoming(focus, hops)
        self._finish()
        return focus_id

    def nodes_in_order(self) -> list[Node]:
        """The nodes in the order the hops found them; the exception classes, which _finish()
        adds, come last. A node gets its parent here, once the document has all its nodes."""
        for node_id, names in self._names.items():
            props: ExternalProps = self.nodes[node_id]["props"]  # type: ignore[assignment]
            props["names"] = sorted(names)
        for node_id, (module, symbol) in self._symbols.items():
            owner = symbol.parent
            if owner is None or owner.kind not in ("class", "function", "method"):
                continue
            parent = self._symbol_id(module, owner)
            if parent in self._symbols and self._symbols[parent][1] is owner:
                self.nodes[node_id]["parent"] = parent
        return list(self.nodes.values())

    def source_diagnostics(self, module: Module) -> list[Diagnostic]:
        """The problems of the source file: its parse, and duplicate definitions, which name
        their node when the document has it."""
        found = module.source.diagnostics()
        for diagnostic in module.symbols.diagnostics():
            node_id = diagnostic.get("nodeId")
            symbol = None if node_id is None else module.symbols.get(node_id)
            tagged = None if symbol is None else self._symbol_id(module, symbol)
            if tagged in self._symbols:
                diagnostic["nodeId"] = tagged
            else:
                diagnostic.pop("nodeId", None)
            found.append(diagnostic)
        return found

    def file_diagnostics(self, source: str) -> list[Diagnostic]:
        """file-too-large or file-unreadable, once per file and sorted by path, for each other
        workspace file that the graph needed without a text: a module whose names it resolved, or
        a file that the incoming search could not look into for callers. A source without a text
        reports its own problem and has no function to search callers for."""
        found: dict[str, Diagnostic] = {}
        for diagnostic in (*self.resolver.file_problems(besides=source), *self._unread):
            found.setdefault(diagnostic.get("file", ""), diagnostic)
        return [found[path] for path in sorted(found)]

    def tag(self, module: Module) -> str | None:
        """The suffix of the ids of ``module``'s nodes: its path relative to the workspace
        folder when imports cannot reach it, otherwise None."""
        file = module.file
        if file not in self._tags:
            reachable = self.resolver.modules.reachable(file)
            self._tags[file] = None if reachable else relative_path(file, self.workspace.root)
        return self._tags[file]

    def _full(self) -> bool:
        """The document reached the cap: stop following calls, truncate() cuts the rest."""
        return len(self.nodes) > self.cap

    # -- outgoing ---------------------------------------------------------------------------

    def _outgoing(self, focus: Function, hops: int) -> None:
        seen = {_key(focus)}
        queue: deque[tuple[Function, int]] = deque([(focus, 0)])
        while queue and not self._full():
            function, depth = queue.popleft()
            self.job.checkpoint()
            source = self._function_node(function)
            for site in self.calls.of(function):
                for callee in self._call(function, source, site):
                    if depth + 1 < hops and _key(callee) not in seen:
                        seen.add(_key(callee))
                        queue.append((callee, depth + 1))

    def _call(self, function: Function, source: str, site: CallSite) -> list[Function]:
        """The edges of one call; the workspace functions they lead to."""
        target = site.target
        evidence = function.module.source.lines.range(function.module.file, site.node)
        if site.function is not None:
            node_id = self._function_node(site.function)
            self._edge("calls", source, node_id, self._confidence(site), evidence)
            return [site.function]
        if target is not None:
            if target.kind == "builtin":
                return []  # FunctionProps.builtinCalls
            if target.kind == "external":
                node_id = self._package_node(target)
                self._edge("calls", source, node_id, target.confidence, evidence)
                return []
            cls, module = target.symbol, target.module
            if target.kind == "symbol" and cls is not None and cls.kind == "class" and module:
                # A class that no workspace class along its MRO gives an __init__.
                node_id = self._class_node(module, cls)
                self._edge("calls", source, node_id, target.confidence, evidence)
                return []
        found = self._reason(function, site)
        if found is not None:
            reason, expression = found
            if self.jedi is not None and _needs_types(reason):
                return self._typed_call(function, source, reason, expression, evidence)
            node_id = self._placeholder(function, source, reason, expression)
            self._edge("calls", source, node_id, "unresolved", evidence)
        return []

    def _typed_call(
        self,
        function: Function,
        source: str,
        reason: Unresolved,
        expression: ast.expr,
        evidence: Range,
    ) -> list[Function]:
        """``obj.method()`` on a receiver of unknown type with step 3: the edges to what Jedi
        found, or a placeholder that says why there is none."""
        answer: Answer | None = ()
        if self.jedi is not None and isinstance(expression, ast.Attribute):
            answer = self.jedi.resolve(function.module, expression)
        reached = None if answer is None else self._jedi_edges(source, answer, evidence)
        if reached is not None:
            return reached
        code: ReceiverCode = (
            "type-resolution-skipped" if answer is None else "unknown-receiver-type"
        )
        node_id = self._placeholder(function, source, _receiver(code, reason), expression)
        self._edge("calls", source, node_id, "unresolved", evidence)
        return []

    def _jedi_edges(self, source: str, answer: Answer, evidence: Range) -> list[Function] | None:
        """The inferred edges to what Jedi found (resolvedBy jedi), and the workspace functions
        among it; None when nothing it found is drawn or a builtin."""
        reached: list[Function] = []
        drawn = False
        for found in answer:
            if found.kind == "builtin":
                drawn = True  # no call target, as a builtin called by name
                continue
            node = self._jedi_node(found)
            if node is None:
                continue
            node_id, function = node
            self._edge("calls", source, node_id, "inferred", evidence, jedi=True)
            drawn = True
            if function is not None:
                reached.append(function)
        return reached if drawn else None

    def _jedi_node(self, found: JediTarget) -> tuple[str, Function | None] | None:
        """The node of a definition Jedi found, and its workspace function if it is one: a function
        or method of the engine's module with that qualified name, the __init__ of a class (or the
        class when no workspace class gives one), or the package node of a name outside the
        workspace. None when the engine's module has no such definition."""
        if found.kind == "external":
            target = Target("external", found.name, group=external_group(found.name))
            return self._package_node(target), None
        module = None if found.file is None else self.resolver.module_at(found.file)
        symbol = None if module is None else module.symbols.get(f"{module.id}.{found.name}")
        if module is None or symbol is None:
            return None
        if symbol.kind in ("function", "method"):
            function = function_of(module, symbol)
            return None if function is None else (self._function_node(function), function)
        if symbol.kind != "class":
            return None
        cls = Target("symbol", f"{module.name.name}.{symbol.qualname}", symbol.id, symbol=symbol)
        initializer = self.resolver.class_member(replace(cls, module=module), "__init__")
        if initializer.kind == "symbol" and initializer.symbol and initializer.module:
            function = function_of(initializer.module, initializer.symbol)
            if function is not None:
                return self._function_node(function), function
        return self._class_node(module, symbol), None

    def _confidence(self, site: CallSite) -> Confidence:
        """A call of a workspace class is as sure as the lookup of its __init__."""
        target = site.target
        if target is None:  # pragma: no cover - a workspace function always has a target
            return "certain"
        if target.kind == "symbol" and target.symbol is not None and target.symbol.kind == "class":
            return self.resolver.class_member(target, "__init__").confidence
        return target.confidence

    def _reason(self, function: Function, site: CallSite) -> tuple[Unresolved, ast.expr] | None:
        """Why a call has no target, and the expression its placeholder stands for; None for a
        method of a literal, whose type is known."""
        target, callee = site.target, site.node.func
        if target is None:
            return self._computed(function, site)
        if target.kind == "unresolved" and target.reason is not None:
            return target.reason, callee
        if target.kind == "value" and isinstance(callee, ast.Attribute):
            receiver = self.calls.resolve(function, callee.value, site.inner)
            if receiver is None or receiver.kind in ("value", "attribute", "unresolved"):
                return self._receiver_reason(function, callee), callee
        return _local_value(facts.written(function.module.source.lines, callee)), callee

    def _computed(self, function: Function, site: CallSite) -> tuple[Unresolved, ast.expr] | None:
        """A callee that is no name or attribute chain: ``handlers[key]``, ``getattr(...)``,
        ``make()``, ``obj().method``, a lambda."""
        call = site.node
        callee = call.func
        if isinstance(callee, ast.Subscript):
            return _SUBSCRIPT_CALL, callee
        if isinstance(callee, ast.Call) and self._is_getattr(function, callee, site):
            return _GETATTR_CALL, call  # the placeholder stands for the whole call
        if isinstance(callee, ast.Attribute):
            if isinstance(callee.value, LITERALS):
                return None
            return self._receiver_reason(function, callee), callee
        return _local_value(facts.written(function.module.source.lines, callee)), callee

    def _is_getattr(self, function: Function, call: ast.Call, site: CallSite) -> bool:
        """``call`` is ``getattr(...)``, the builtin."""
        if not isinstance(call.func, ast.Name):
            return False
        found = self.calls.resolve(function, call.func, site.inner)
        return found is not None and found.kind == "builtin" and found.name == "builtins.getattr"

    @staticmethod
    def _receiver_reason(function: Function, callee: ast.Attribute) -> Unresolved:
        """``obj.method()`` whose receiver has a type steps 1 and 2 do not know: the reason
        without step 3, which _call() replaces with step 3's outcome when useJedi is true."""
        receiver = facts.written(function.module.source.lines, callee.value)
        return _receiver("type-resolution-off", {"receiver": receiver, "method": callee.attr})

    # -- incoming ---------------------------------------------------------------------------

    def _incoming(self, focus: Function, hops: int) -> None:
        callers = self._callers()
        seen = {_key(focus)}
        frontier = [focus]
        for _ in range(hops):
            found: list[Function] = []
            for target in frontier:
                target_id = self._function_node(target)
                for path, function_id in callers.candidates(self._names_of(callers, target)):
                    if self._full():
                        return
                    self.job.checkpoint()
                    caller = self._function_at(path, function_id)
                    if caller is None:  # pragma: no cover - the summary has the module's text
                        continue
                    sites = [
                        site
                        for site in self.calls.of(caller)
                        if site.function is not None and _key(site.function) == _key(target)
                    ]
                    typed = self._typed_calls(caller, target)
                    if not sites and not typed:
                        continue
                    caller_id = self._function_node(caller)
                    lines = caller.module.source.lines
                    for site in sites:
                        evidence = lines.range(caller.module.file, site.node)
                        self._edge("calls", caller_id, target_id, self._confidence(site), evidence)
                    for site in typed:
                        evidence = lines.range(caller.module.file, site.node)
                        self._edge("calls", caller_id, target_id, "inferred", evidence, jedi=True)
                    if _key(caller) not in seen:
                        seen.add(_key(caller))
                        found.append(caller)
            frontier = found

    def _typed_calls(self, caller: Function, target: Function) -> list[CallSite]:
        """The ``obj.<name>()`` calls of ``caller`` whose receiver's type steps 1 and 2 do not
        know and that Jedi finds to reach ``target`` (step 3); none when useJedi is false."""
        if self.jedi is None:
            return []
        found: list[CallSite] = []
        for site in self.calls.of(caller):
            if site.method != target.symbol.name or site.function is not None:
                continue
            reason = self._reason(caller, site)
            if reason is None or not _needs_types(reason[0]):
                continue
            callee = reason[1]
            if not isinstance(callee, ast.Attribute):  # pragma: no cover - always one here
                continue
            answer = self.jedi.resolve(caller.module, callee)
            if answer and any(self._reaches(found_target, target) for found_target in answer):
                found.append(site)
        return found

    @staticmethod
    def _reaches(found: JediTarget, target: Function) -> bool:
        module = target.module
        return (
            found.kind == "workspace"
            and found.file == module.file
            and f"{module.id}.{found.name}" == target.symbol.id
        )

    def _callers(self) -> Callers:
        """The reverse index over the summaries of the request's files; the workspace index
        builds the missing ones, checking for cancellation before each file. The files without
        a text keep their problem for file_diagnostics()."""
        workspace, modules, index = self.workspace, self.resolver.modules, self.job.index
        summaries = []
        for path in self.job.each(workspace.paths):
            found = index.lookup(workspace.root, path, workspace, modules.name_of(path))
            if found.summary is not None:
                summaries.append(found.summary)
                if not found.summary.digest:  # no text: too large or unreadable
                    self._unread.extend(found.summary.diagnostics())
        return Callers(summaries)

    @staticmethod
    def _names_of(callers: Callers, target: Function) -> set[str]:
        symbol = target.symbol
        owner = symbol.parent
        if symbol.kind == "method" and symbol.name == "__init__" and owner is not None:
            return callers.names(symbol.name, owner.name)
        return callers.names(symbol.name)

    def _function_at(self, path: str, function_id: str) -> Function | None:
        module = self.resolver.module_at(path)
        symbol = None if module is None else module.symbols.get(function_id)
        return None if module is None or symbol is None else function_of(module, symbol)

    # -- props and exceptions ---------------------------------------------------------------

    def _finish(self) -> None:
        for node_id, function in list(self.functions.items()):
            self.job.checkpoint()
            module, symbol = function.module, function.symbol
            effects = self.effects.of(module, symbol)
            props = function_props(
                module,
                symbol,
                method=symbol.kind == "method",
                code_lines=self._lines_of(module),
                effects=effects,
            )
            props["builtinCalls"] = self._builtin_calls(function)
            props["dynamicSelfAccess"] = self._dynamic_self_access(function)
            self.nodes[node_id]["props"] = props
            if effects is not None:
                self._exceptions(function, node_id, effects.exceptions)

    def _lines_of(self, module: Module) -> frozenset[int]:
        found = self._code_lines.get(module.file)
        if found is None:
            found = self._code_lines[module.file] = metrics.code_lines(module.source.lines)
        return found

    def _builtin_calls(self, function: Function) -> list[str]:
        """The builtins the function calls by name, as the class anatomy lists them."""
        return sorted(
            {
                site.target.name.partition(".")[2]
                for site in self.calls.of(function)
                if isinstance(site.node.func, ast.Name)
                and site.target is not None
                and site.target.kind == "builtin"
            }
        )

    def _dynamic_self_access(self, function: Function) -> bool:
        cls, receiver = function.cls, function.receiver
        if cls is None or receiver is None:
            return False
        context = ClassContext(self.resolver, function.module, cls)
        found = facts.function_facts(
            context, function.symbol, function.node, receiver, method=function.method
        )
        return found.dynamic_self_access

    def _exceptions(self, function: Function, source: str, found: FunctionExceptions) -> None:
        """The raises edges (handled ones included) and the catches edges of a function."""
        groups: list[tuple[EdgeKind, list[ExceptionInfo], bool]] = [
            ("raises", found.raises, False),
            ("raises", found.handled, True),
            ("catches", found.catches, False),
        ]
        for kind, infos, handled in groups:
            for info in infos:
                cls = found.class_of(info)
                if cls is None:  # pragma: no cover - every info has its class
                    continue
                via = info.get("via")
                target = self._exception_node(via[-1] if via else source, cls)
                draft = self._edge(kind, source, target, info["confidence"], None)
                props: ExceptionEdgeProps = {}
                if via:
                    props["via"] = list(via)
                if handled:
                    props["handled"] = True
                if props and draft.props is None:
                    draft.props = props
                for where in info.get("evidence", ()):
                    draft.evidence.setdefault(_range_key(where), where)

    def _exception_node(self, raiser: str, cls: ExceptionClass) -> str:
        """The node of an exception class: the workspace class's, an external node of its own,
        or an unresolved node beside the function that raises it."""
        if cls.symbol is not None and cls.module is not None:
            return self._class_node(cls.module, cls.symbol)
        if cls.reason is not None:
            node_id = unresolved_id(raiser, cls.key.removeprefix("?"))
            if node_id not in self.nodes:
                props = cls.reason.props(cls.text)
                self.nodes[node_id] = graph.unresolved_node(
                    node_id, cls.text, cls.reason.text, props
                )
            return node_id
        node_id = cls.target or cls.key
        if node_id not in self.nodes:
            symbol = cls.outside or node_id.removeprefix("py:")
            builtin = cls.builtin is not None
            external: ExternalProps = {
                "group": "stdlib" if builtin else external_group(symbol),
                "package": top_level(symbol),
                "symbol": symbol,
            }
            label = symbol.rpartition(".")[2] if builtin else symbol
            self.nodes[node_id] = {
                "id": node_id,
                "kind": "external",
                "label": label,
                "props": external,
            }
        return node_id

    # -- nodes and edges --------------------------------------------------------------------

    def _function_node(self, function: Function) -> str:
        symbol = function.symbol
        node_id = self._symbol_id(function.module, symbol)
        if node_id not in self.nodes:
            node: Node = {
                "id": node_id,
                "kind": "method" if symbol.kind == "method" else "function",
                "label": symbol.qualname,
                "range": symbol.range,
            }
            if symbol.selection_range is not None:
                node["selectionRange"] = symbol.selection_range
            self.nodes[node_id] = node
            self.functions[node_id] = function
            self._symbols[node_id] = (function.module, symbol)
        return node_id

    def _class_node(self, module: Module, cls: Symbol) -> str:
        node_id = self._symbol_id(module, cls)
        if node_id not in self.nodes:
            node: Node = {"id": node_id, "kind": "class", "label": cls.qualname, "range": cls.range}
            if cls.selection_range is not None:
                node["selectionRange"] = cls.selection_range
            self.nodes[node_id] = node
            self._symbols[node_id] = (module, cls)
        return node_id

    def _package_node(self, target: Target) -> str:
        """The one node of the top-level package of a name outside the workspace."""
        package = top_level(target.name)
        node_id = target.id or f"py:{package}"
        if node_id not in self.nodes:
            props: ExternalProps = {
                "group": target.group or external_group(target.name),
                "package": package,
            }
            self.nodes[node_id] = {"id": node_id, "kind": "external", "label": package}
            self.nodes[node_id]["props"] = props
        self._names.setdefault(node_id, set()).add(target.name)
        return node_id

    def _placeholder(
        self, function: Function, source: str, reason: Unresolved, expression: ast.expr
    ) -> str:
        lines = function.module.source.lines
        label = facts.written(lines, expression)
        node_id = unresolved_id(source, expression_text(expression, lines))
        if node_id not in self.nodes:
            self.nodes[node_id] = graph.unresolved_node(
                node_id, label, reason.text, reason.props(label)
            )
        return node_id

    def _edge(  # noqa: PLR0913 - the parts of one site
        self,
        kind: EdgeKind,
        source: str,
        target: str,
        confidence: Confidence,
        evidence: Range | None,
        *,
        jedi: bool = False,
    ) -> _EdgeDraft:
        """The edge of ``kind`` between two nodes, as sure as its surest site; ``jedi`` marks a
        site that step 3 found."""
        key = edge_id(kind, source, target)
        draft = self.edges.get(key)
        if draft is None:
            draft = self.edges[key] = _EdgeDraft(kind, source, target, confidence)
        elif _RANK[confidence] > _RANK[draft.confidence]:
            draft.confidence = confidence
        if jedi:
            draft.by_jedi = True
        else:
            draft.by_steps = True
        if evidence is not None:
            draft.evidence.setdefault(_range_key(evidence), evidence)
        return draft

    def _symbol_id(self, module: Module, symbol: Symbol) -> str:
        """The symbol's id, with ``~<path>`` for a file that imports cannot reach."""
        tag = self.tag(module)
        return symbol.id if tag is None else f"{symbol.id}~{tag}"


# --- Helpers ------------------------------------------------------------------------------------


def _key(function: Function) -> tuple[str, str]:
    return function.module.file, function.id


def _needs_types(reason: Unresolved) -> bool:
    """The call is ``obj.method()`` on a receiver of unknown type (_receiver_reason())."""
    return reason.code == "type-resolution-off"


def _receiver(code: ReceiverCode, reason: Unresolved | ReceiverArgs) -> Unresolved:
    """The reason of an ``obj.method()`` call that stays unresolved, with ``reason``'s args."""
    args: ReceiverArgs = reason.args if isinstance(reason, Unresolved) else reason  # type: ignore[assignment]
    receiver, method = args["receiver"], args["method"]
    texts: dict[ReceiverCode, str] = {
        "type-resolution-off": (
            f"{receiver}.{method}() needs type-aware resolution, which is turned off "
            "(hearback.engine.useJedi)."
        ),
        "unknown-receiver-type": (
            f"The type of {receiver} is unknown, so {method}() cannot be resolved."
        ),
        "type-resolution-skipped": (
            f"Type-aware resolution did not examine {receiver}.{method}()."
        ),
    }
    return Unresolved(code, {"receiver": receiver, "method": method}, texts[code])


def _local_value(name: str) -> Unresolved:
    return Unresolved("local-value", {"name": name}, f"{name} is a variable of unknown value.")


def _range_key(where: Range) -> tuple[int, int, int, int]:
    start, end = where["start"], where["end"]
    return start["line"], start["character"], end["line"], end["character"]
