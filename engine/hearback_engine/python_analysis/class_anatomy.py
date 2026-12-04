"""python/classAnatomy: every class of a file with its members, attributes, state edges, method
resolution order, state matrix, parts and metrics (P1-052 to P1-066, P1-088, ADR 013).

The document holds, in this order:

- for each class of the file, in source order: the class, its attributes in the order of their
  first assignment, and its methods and properties in source order, each followed by the
  functions nested in it. A class nested in a class has that class as its parent, a nested
  function the function around it.
- context cards: the workspace classes of other files along the classes' MROs (ClassProps.context),
  with only the members and attributes that the file's classes use, override or inherit into
  their state matrix.
- placeholders for unresolved bases and for unresolved receiver accesses and calls.

Edges: inherits (to workspace bases and to unresolved ones; a class outside the workspace appears
only in ClassProps.bases and mro), overrides, and calls, reads, writes and mutates from the
methods, properties and nested functions to the nodes of the document (facts.py). Calls of
functions and classes outside the document, of the standard library and of third-party code are
not drawn; builtins are listed in FunctionProps.builtinCalls.

Every method and nested function, those of context cards included, carries its side effects and
exceptions (FunctionProps.sideEffects, sideEffectsComplete, raises and catches; side_effects.py,
ADR 014) under the rules of options.sideEffectRules; a rules file that cannot be used adds a
rules-file-invalid diagnostic and leaves the built-in rules in force.

The analysis never imports Jedi, whatever options.useJedi says (P1-028). A comparison with a base
version (params.base, workspace.bases) is the change detection's (WP10).
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final

from hearback_engine import graph
from hearback_engine.python_analysis import facts, metrics
from hearback_engine.python_analysis.facts import (
    INITIALIZERS,
    Assignment,
    ClassContext,
    FunctionFacts,
    Site,
    SiteKind,
)
from hearback_engine.python_analysis.modules import Mro, Resolver, Target, mangled
from hearback_engine.python_analysis.side_effects import (
    Effects,
    FunctionEffects,
    RuleSet,
    rule_set,
)
from hearback_engine.python_analysis.state_matrix import AccessKind, state_matrix
from hearback_engine.python_analysis.symbols import (
    FUNCTION_TYPES,
    FunctionNode,
    Symbol,
    SymbolKind,
    attribute_id,
    dotted,
    edge_id,
    expression_text,
    unresolved_id,
)

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        AccessEdgeProps,
        AccessorKind,
        AttributeAssignment,
        AttributeProps,
        AttributeScope,
        ClassProps,
        Confidence,
        Diagnostic,
        Edge,
        EdgeKind,
        FunctionProps,
        GraphDocument,
        MethodGroup,
        Node,
        Parameter,
        ParameterKind,
        PropertyAccessor,
        PropertyProps,
        Range,
        Visibility,
    )
    from hearback_engine.protocol import ClassAnatomyParams
    from hearback_engine.python_analysis.modules import Module
    from hearback_engine.python_analysis.positions import LineIndex

ABSTRACT_DECORATORS: Final = frozenset(
    {"abc.abstractmethod", "abc.abstractclassmethod", "abc.abstractstaticmethod"}
)
_FOCUS_KINDS: Final[frozenset[SymbolKind]] = frozenset({"class", "method", "property", "function"})
# The nodes a focus lands on: ClassAnatomyParams focuses a class or a method.
_FOCUS_NODES: Final = frozenset({"class", "method", "property"})
_ACCESSOR_ORDER: Final[tuple[AccessorKind, ...]] = ("get", "set", "delete")
_RANK: Final[dict[Confidence, int]] = {"unresolved": 0, "inferred": 1, "certain": 2}
_NOT_IMPLEMENTED: Final = frozenset({"NotImplementedError", "builtins.NotImplementedError"})


def analyze(params: ClassAnatomyParams, job: Job) -> GraphDocument:
    """The class anatomy of ``params.source``, focused on params.symbol or params.position."""
    source = params["source"]
    workspace = params.get("workspace")
    files = job.workspace(
        source=source,
        root=None if workspace is None else workspace["root"],
        files=() if workspace is None else workspace["files"],
        overlays=() if workspace is None else workspace.get("overlays", ()),
        withheld=() if workspace is None else workspace.get("withheld", ()),
    )
    resolver = Resolver.of(files)
    module = resolver.module_at(source["file"])
    if module is None:  # deleted in the working tree
        document = graph.empty_document("classAnatomy")
        document["meta"] = job.meta()
        return document
    options = params.get("options", {})
    anatomy = _Anatomy(resolver, module, job, rule_set(options.get("sideEffectRules")))
    document = anatomy.build()
    _focus(document, module, params)
    document["meta"] = job.meta()
    cap = graph.node_cap(options.get("maxNodes"))
    removed = graph.truncate(document, cap, keep=anatomy.group_of(document.get("focus")))
    if removed:
        _drop_ids(document, removed)
    return document


# --- Building the document ----------------------------------------------------------------------


@dataclass
class _Member:
    """A method or property of a class with the facts of its code: the method or each accessor,
    then the functions nested in it."""

    symbol: Symbol
    functions: list[FunctionFacts] = field(default_factory=list)
    # The props of a method's node.
    props: FunctionProps | None = None

    @property
    def uses_receiver(self) -> bool:
        return any(function.uses_receiver for function in self.functions)

    @property
    def dynamic_self_access(self) -> bool:
        return any(function.dynamic_self_access for function in self.functions)


@dataclass
class _Class:
    """A class of the document: one of the file, or a context card from another file."""

    symbol: Symbol
    module: Module
    # The method resolution order ("mro" would shadow type.mro(), which dataclasses take for a
    # default).
    order: Mro
    context: bool
    node: Node
    props: ClassProps
    # The ids of the nodes of the class's card: the class, its attributes and members.
    group: list[str] = field(default_factory=list)
    # The class's own attribute nodes by name, in the order of their first assignment.
    attributes: dict[str, str] = field(default_factory=dict)
    members: list[_Member] = field(default_factory=list)
    # The attributes that no initializer assigns (attribute-outside-init).
    outside: list[str] = field(default_factory=list)


@dataclass
class _EdgeDraft:
    kind: EdgeKind
    source: str
    target: str
    confidence: Confidence
    evidence: list[Range] = field(default_factory=list)
    props: AccessEdgeProps | None = None


class _Anatomy:
    def __init__(self, resolver: Resolver, module: Module, job: Job, rules: RuleSet) -> None:
        self.resolver = resolver
        self.module = module
        self.job = job
        self.rules = rules
        self.effects = Effects(resolver, rules, job)
        self.nodes: dict[str, Node] = {}
        self.placeholders: list[str] = []
        self.edges: dict[str, _EdgeDraft] = {}
        self.diagnostics: list[Diagnostic] = []
        self.classes: dict[str, _Class] = {}
        self._assignments: dict[int, dict[str, list[Assignment]]] = {}
        self._code_lines: dict[str, frozenset[int]] = {}
        self._initializers: dict[int, set[int]] = {}
        # (row, attribute, kind) per class id, for the state matrix.
        self._accesses: dict[str, list[tuple[str, str, AccessKind]]] = {}

    # -- the document -----------------------------------------------------------------------

    def build(self) -> GraphDocument:
        module = self.module
        file_classes = [symbol for symbol in module.symbols if symbol.kind == "class"]
        for cls in self.job.each(file_classes):
            self._file_class(cls)
        for cls in file_classes:
            for ref in self.resolver.mro(module, cls).classes:
                if ref.symbol is not None and ref.module is not None and ref.module is not module:
                    self._context_class(ref.module, ref.symbol)
        for info in list(self.classes.values()):
            self._inherits(info)
            if info.context:
                continue
            for member in self.job.each(info.members):
                self._overrides(info, member)
                for function in member.functions:
                    self._sites(info, function)
        for info in list(self.classes.values()):
            if not info.context:
                self._finish(info)
        document = graph.empty_document("classAnatomy")
        document["nodes"] = [*self._ordered_nodes()]
        document["edges"] = [_edge(draft) for draft in self.edges.values()]
        document["diagnostics"] = [
            *self._source_diagnostics(),
            *self.resolver.file_problems(besides=module.file),
            *self.rules.diagnostics(),
            *self.diagnostics,
        ]
        return document

    def group_of(self, node_id: str | None) -> list[str]:
        """The focus and the card around it, which a truncated document keeps first."""
        if node_id is None:
            return []
        for info in self.classes.values():
            if node_id in info.group:
                return [node_id, *info.group]
        return [node_id]

    def _ordered_nodes(self) -> Iterator[Node]:
        for info in sorted(self.classes.values(), key=lambda info: info.context):
            group = info.group
            if info.context:
                first = group[:1]
                rest = sorted(group[1:], key=lambda node_id: self._place(self.nodes[node_id]))
                group = [*first, *rest]
            for node_id in group:
                yield self.nodes[node_id]
        for node_id in self.placeholders:
            yield self.nodes[node_id]

    @staticmethod
    def _place(node: Node) -> tuple[bool, int, int]:
        """Attributes first, then members, each in source order."""
        start = node["range"]["start"] if "range" in node else {"line": 0, "character": 0}
        return node["kind"] != "attribute", start["line"], start["character"]

    def _source_diagnostics(self) -> list[Diagnostic]:
        found = self.module.source.diagnostics()
        for diagnostic in self.module.symbols.diagnostics():
            if diagnostic.get("nodeId") not in self.nodes:
                diagnostic.pop("nodeId", None)
            found.append(diagnostic)
        return found

    # -- classes ----------------------------------------------------------------------------

    def _add(self, info: _Class | None, node: Node) -> str:
        node_id = node["id"]
        if node_id not in self.nodes:
            self.nodes[node_id] = node
            if info is not None:
                info.group.append(node_id)
        return node_id

    def _class_node(self, module: Module, cls: Symbol, mro: Mro, *, context: bool) -> _Class:
        lines = module.source.lines
        node_ast = cls.node
        bases = node_ast.bases if isinstance(node_ast, ast.ClassDef) else []
        decorators = node_ast.decorator_list if isinstance(node_ast, ast.ClassDef) else []
        props: ClassProps = {
            "bases": [facts.written(lines, base) for base in bases],
            "decorators": [facts.written(lines, decorator) for decorator in decorators],
            "mro": [ref.id for ref in mro.classes],
        }
        if mro.error is not None:
            props["mroError"] = mro.error
        if context:
            props["context"] = True
        node: Node = {"id": cls.id, "kind": "class", "label": cls.name, "range": cls.range}
        if cls.selection_range is not None:
            node["selectionRange"] = cls.selection_range
        parent = cls.parent
        if (
            not context
            and parent is not None
            and parent.kind == "class"
            and parent.id in self.nodes
        ):
            node["parent"] = parent.id
        node["props"] = props
        info = _Class(cls, module, mro, context, node, props)
        self.classes[cls.id] = info
        self._add(info, node)
        return info

    def _file_class(self, cls: Symbol) -> None:
        module = self.module
        info = self._class_node(module, cls, self.resolver.mro(module, cls), context=False)
        for name in self._attribute_names(module, cls):
            node, props = self._attribute_node(module, cls, name)
            info.attributes[name] = self._add(info, node)
            if props.get("outsideInit"):
                info.outside.append(name)
        context = ClassContext(self.resolver, module, cls)
        for symbol in cls.children:
            if symbol.kind in ("method", "property"):
                info.members.append(self._member(info, context, symbol))

    def _member(self, info: _Class, context: ClassContext, symbol: Symbol) -> _Member:
        """The node of a method or property, the nodes of the functions nested in it, and the
        facts of all their code."""
        module = self.module
        node, props = self._member_node(module, symbol, info.symbol.id)
        self._add(info, node)
        member = _Member(symbol, props=props)
        for function in self._code_of(symbol):
            receiver = facts.receiver_of(symbol, function)
            found = facts.function_facts(context, symbol, function, receiver, method=True)
            member.functions.append(found)
            if props is not None:
                _add_facts(props, found)
        for nested, parent, receiver in self._nested_functions(symbol):
            nested_node, nested_props = self._function_node(module, nested, parent.id)
            self._add(info, nested_node)
            found = facts.function_facts(context, nested, _function(nested), receiver, method=False)
            member.functions.append(found)
            _add_facts(nested_props, found)
        return member

    def _context_class(self, module: Module, cls: Symbol) -> None:
        if cls.id not in self.classes:
            self._class_node(module, cls, self.resolver.mro(module, cls), context=True)

    def _attribute_names(self, module: Module, cls: Symbol) -> list[str]:
        """The attributes the class owns, in the order of their first assignment; a name that a
        property takes (its setter runs) has none."""
        assignments = self._assignments_of(cls)
        names = sorted(assignments, key=lambda name: assignments[name][0].start)
        return [name for name in names if not self._property(module, cls, name)]

    def _property(self, module: Module, cls: Symbol, name: str) -> bool:
        found = self.resolver.receiver_member(module, cls, name)
        return (
            found.kind == "symbol" and found.symbol is not None and found.symbol.kind == "property"
        )

    def _assignments_of(self, cls: Symbol) -> dict[str, list[Assignment]]:
        found = self._assignments.get(id(cls))
        if found is None:
            found = self._assignments[id(cls)] = facts.class_assignments(cls)
        return found

    def _code_of(self, member: Symbol) -> list[FunctionNode]:
        """The code of a method (its implementation, not its overload stubs) or of each accessor
        of a property."""
        if member.kind == "property":
            return [node for node in member.nodes if isinstance(node, FUNCTION_TYPES)]
        return [member.node] if isinstance(member.node, FUNCTION_TYPES) else []

    def _nested_functions(self, member: Symbol) -> Iterator[tuple[Symbol, Symbol, str | None]]:
        """The functions nested in a method or property, outermost first, each with its parent
        and the receiver it sees: the method's, unless it or a function around it binds the
        name itself."""
        stack: list[tuple[Symbol, Symbol, str | None]] = []
        for child in reversed(member.children):
            if child.kind == "function" and isinstance(child.enclosing, FUNCTION_TYPES):
                receiver = facts.receiver_of(member, child.enclosing)
                stack.append((child, member, receiver))
        while stack:
            symbol, parent, receiver = stack.pop()
            node = _function(symbol)
            if receiver is not None and self.module.names(node).local(receiver):
                receiver = None
            yield symbol, parent, receiver
            stack.extend(
                (child, symbol, receiver)
                for child in reversed(symbol.children)
                if child.kind == "function"
            )

    # -- nodes ------------------------------------------------------------------------------

    def _member_node(
        self, module: Module, member: Symbol, parent: str
    ) -> tuple[Node, FunctionProps | None]:
        """The node of a method or property; for a method also its props."""
        node = _symbol_node(member, parent)
        if member.kind == "property":
            accessors: PropertyProps = {"accessors": self._accessors(module, member)}
            node["props"] = accessors
            return node, None
        props = self._function_props(module, member, method=True)
        node["props"] = props
        return node, props

    def _function_node(
        self, module: Module, function: Symbol, parent: str
    ) -> tuple[Node, FunctionProps]:
        node = _symbol_node(function, parent)
        props = self._function_props(module, function, method=False)
        node["props"] = props
        return node, props

    def _accessors(self, module: Module, member: Symbol) -> list[PropertyAccessor]:
        parts = {id(part.node): part for part in member.parts}
        found: list[PropertyAccessor] = []
        for kind in _ACCESSOR_ORDER:
            function = member.accessors.get(kind)
            if function is None:
                continue
            accessor: PropertyAccessor = {
                "kind": kind,
                "signature": signature(module.source.lines, function),
            }
            part = parts.get(id(function))
            if part is not None:
                accessor["range"] = part.range
            found.append(accessor)
        return found

    def _function_props(self, module: Module, symbol: Symbol, *, method: bool) -> FunctionProps:
        return function_props(
            module,
            symbol,
            method=method,
            code_lines=self._lines_of(module),
            effects=self.effects.of(module, symbol),
        )

    def _lines_of(self, module: Module) -> frozenset[int]:
        found = self._code_lines.get(module.file)
        if found is None:
            found = self._code_lines[module.file] = metrics.code_lines(module.source.lines)
        return found

    def _attribute_node(
        self, module: Module, cls: Symbol, name: str
    ) -> tuple[Node, AttributeProps]:
        """The node of an attribute, at its first assignment, and its props."""
        lines = module.source.lines
        places = self._assignments_of(cls)[name]
        first = places[0]
        props = self._attribute_props(module, cls, name, places)
        node: Node = {
            "id": attribute_id(cls, name),
            "kind": "attribute",
            "label": name,
            "parent": cls.id,
            "range": lines.range(module.file, first.target),
            "selectionRange": _name_range(module.file, lines, first.target),
            "props": props,
        }
        return node, props

    def _attribute_props(
        self, module: Module, cls: Symbol, name: str, places: list[Assignment]
    ) -> AttributeProps:
        lines = module.source.lines
        annotation = next((p.annotation for p in places if p.annotation is not None), None)
        class_level = any(p.class_level and not p.declaration for p in places)
        scope: AttributeScope = "class" if class_level or _class_var(annotation) else "instance"
        props: AttributeProps = {"scope": scope}
        if annotation is not None:
            props["annotation"] = facts.written(lines, annotation)
        default = next((p.value for p in places if p.member is None and p.value is not None), None)
        if default is not None:
            props["default"] = facts.written(lines, default)
        assignments: list[AttributeAssignment] = []
        for place in places:
            if place.declaration:
                continue
            assignment: AttributeAssignment = {
                "range": lines.range(module.file, facts.assignment_range_node(place))
            }
            function = place.function or place.member
            if function is not None:
                assignment["method"] = function.id
            assignments.append(assignment)
        props["assignments"] = assignments
        if scope == "instance":
            props["outsideInit"] = self._outside_init(module, cls, name, places)
        props["owner"] = cls.id
        return props

    # -- attribute-outside-init -------------------------------------------------------------

    def _outside_init(
        self, module: Module, cls: Symbol, name: str, places: list[Assignment]
    ) -> bool:
        """The class assigns the attribute, but no initializer assigns it, nor does a class body
        declare it, along the workspace classes of the MRO: an attribute that a base's
        ``__init__`` sets is not first assigned outside the initializers of a subclass that
        assigns it again elsewhere. A declaration in a method (``self.conn: Connection``)
        assigns nothing and counts for neither."""
        if all(place.declaration for place in places):
            return False
        initializers = self._initializers_of(module, cls)
        for owner in self.resolver.mro(module, cls).workspace:
            found = places if owner is cls else self._assignments_of(owner).get(name, [])
            if any(_initializes(place, initializers) for place in found):
                return False
        return True

    def _initializers_of(self, module: Module, cls: Symbol) -> set[int]:
        """The methods that initialize instances of ``cls``: the INITIALIZERS of every workspace
        class along its MRO, and the methods they call through their receiver, transitively."""
        found = self._initializers.get(id(cls))
        if found is not None:
            return found
        pending = [
            member
            for owner in self.resolver.mro(module, cls).workspace
            for name in INITIALIZERS
            if (member := owner.child(name)) is not None and member.kind == "method"
        ]
        found = set()
        while pending:
            member = pending.pop()
            if id(member) in found:
                continue
            found.add(id(member))
            for function in self._code_of(member):
                receiver = facts.receiver_of(member, function)
                for name in facts.receiver_calls(function, receiver):
                    target = self.resolver.receiver_member(module, cls, name)
                    called = target.symbol
                    if target.kind == "symbol" and called is not None and called.kind == "method":
                        pending.append(called)
        self._initializers[id(cls)] = found
        return found

    # -- edges ------------------------------------------------------------------------------

    def _edge(self, edge: _EdgeDraft, evidence: Range | None) -> None:
        """Add ``edge`` with one site, or the site to the edge of its kind and endpoints: the
        edge is as sure as its surest site, and its first site gives its props."""
        key = edge_id(edge.kind, edge.source, edge.target)
        draft = self.edges.setdefault(key, edge)
        if _RANK[edge.confidence] > _RANK[draft.confidence]:
            draft.confidence = edge.confidence
        if evidence is not None:
            draft.evidence.append(evidence)

    def _inherits(self, info: _Class) -> None:
        module, cls = info.module, info.symbol
        lines = module.source.lines
        for base in self.resolver.bases(module, cls):
            ref = base.ref
            evidence = lines.range(module.file, base.expression)
            if ref.kind == "workspace" and ref.id in self.classes:
                self._edge(_EdgeDraft("inherits", cls.id, ref.id, ref.confidence), evidence)
            elif ref.kind == "unresolved" and ref.reason is not None:
                label = facts.written(lines, base.expression)
                self._placeholder(ref.id, label, ref.reason.text, ref.reason.props(label))
                self._edge(_EdgeDraft("inherits", cls.id, ref.id, "unresolved"), evidence)

    def _overrides(self, info: _Class, member: _Member) -> None:
        symbol = member.symbol
        if symbol.shadowed or mangled(symbol.name):
            return
        found = self._inherited(info, symbol.name)
        if found is None or found.kind != "symbol" or found.symbol is None:
            return
        target = self._symbol_node(found)
        if target is not None:
            edge = _EdgeDraft("overrides", symbol.id, target, found.confidence)
            self._edge(edge, symbol.selection_range)

    def _inherited(self, info: _Class, name: str) -> Target | None:
        cls = info.symbol
        own = Target("symbol", cls.qualname, id=cls.id, symbol=cls, module=info.module)
        return self.resolver.inherited_member(own, name)

    def _sites(self, info: _Class, function: FunctionFacts) -> None:
        module = info.module
        lines = module.source.lines
        source = function.symbol.id
        row = _row(function.symbol, info.symbol)
        accesses = self._accesses.setdefault(info.symbol.id, [])
        for site in function.sites:
            kind: SiteKind = site.kind
            node: ast.expr = site.node
            target = site.target
            confidence = target.edge_confidence
            props: AccessEdgeProps | None = None
            if kind == "mutates" and site.mutation is not None:
                sure = facts.mutation_confidence(
                    self._known_type(target), site.mutation, site.method
                )
                if sure is None:
                    kind, node = "reads", site.subject or node
                else:
                    confidence = min(confidence, sure, key=_RANK.__getitem__)
                    props = {"mutation": site.mutation}
                    if site.method is not None:
                        props["method"] = site.method
            target_id = self._target_node(target, site, source, lines)
            if target_id is None:
                continue
            edge = _EdgeDraft(kind, source, target_id, confidence, props=props)
            self._edge(edge, lines.range(module.file, node))
            if kind != "calls" and target.kind == "attribute" and row is not None:
                accesses.append((row, target_id, kind))

    def _known_type(self, target: Target) -> str | None:
        owner = target.symbol
        if target.kind != "attribute" or owner is None:
            return None
        places = self._assignments_of(owner).get(target.name.rpartition(".")[2], [])
        annotation = next((p.annotation for p in places if p.annotation is not None), None)
        value = next((p.value for p in places if p.value is not None), None)
        return facts.known_type(annotation, value)

    def _target_node(self, target: Target, site: Site, source: str, lines: LineIndex) -> str | None:
        """The node an edge to ``target`` leads to, created if needed; None for targets the class
        anatomy does not draw."""
        if target.kind == "unresolved" and target.reason is not None:
            expression = site.node
            if isinstance(expression, ast.Call) and target.reason.code != "dynamic-call":
                expression = expression.func
            label = facts.written(lines, expression)
            node_id = unresolved_id(source, expression_text(expression, lines))
            self._placeholder(node_id, label, target.reason.text, target.reason.props(label))
            return node_id
        if target.kind == "symbol":
            return self._symbol_node(target)
        if target.kind == "attribute":
            return self._attribute_target(target)
        return None

    def _symbol_node(self, target: Target) -> str | None:
        symbol = target.symbol
        if symbol is None:
            return None
        if symbol.id in self.nodes and self.nodes[symbol.id]["kind"] == symbol.kind:
            return symbol.id
        owner = symbol.parent
        if symbol.kind not in ("method", "property") or owner is None:
            return None
        info = self.classes.get(owner.id)
        if info is None or not info.context or info.symbol is not owner:
            return None
        return self._add(info, self._member_node(info.module, symbol, owner.id)[0])

    def _attribute_target(self, target: Target) -> str | None:
        node_id, owner = target.id, target.symbol
        if node_id is None or owner is None:
            return None
        if node_id in self.nodes:
            return node_id
        info = self.classes.get(owner.id)
        if info is None or not info.context or info.symbol is not owner:
            return None
        name = target.name.rpartition(".")[2]
        if name not in self._assignments_of(owner):
            return None
        info.attributes.setdefault(name, node_id)
        return self._add(info, self._attribute_node(info.module, owner, name)[0])

    def _placeholder(
        self, node_id: str, label: str, reason: str, props: graph.UnresolvedProps
    ) -> None:
        if node_id not in self.nodes:
            self.nodes[node_id] = graph.unresolved_node(node_id, label, reason, props)
            self.placeholders.append(node_id)

    # -- per class: matrix, parts and diagnostics -------------------------------------------

    def _finish(self, info: _Class) -> None:
        cls = info.symbol
        props = info.props
        mro = info.order
        own = list(info.attributes.values())
        inherited = {
            node_id
            for owner in mro.workspace[1:]
            if owner.id in self.classes
            for node_id in self.classes[owner.id].attributes.values()
        }
        rows = [member.symbol.id for member in info.members]
        accesses = self._accesses.get(cls.id, [])
        matrix = state_matrix(rows, own, accesses, inherited=inherited)
        unused = {id(m.symbol): self._self_unused(info, m) for m in info.members}
        for member in info.members:
            if member.props is not None:
                member.props["selfUnused"] = unused[id(member.symbol)]
        props["components"] = self._components(info, set(matrix["columns"]), unused)
        props["matrix"] = matrix
        self._class_diagnostics(info, unused)

    def _components(
        self, info: _Class, attributes: set[str], unused: dict[int, bool]
    ) -> list[list[str]]:
        counted = [
            member.symbol.id
            for member in info.members
            if member.symbol.name not in INITIALIZERS
            and (member.symbol.kind == "property" or facts.method_kind(member.symbol) == "instance")
            and member.uses_receiver
            and not member.dynamic_self_access
        ]
        # The member each method, accessor or nested function belongs to.
        rows = {f.symbol.id: m.symbol.id for m in info.members for f in m.functions}
        uses: dict[str, list[str]] = {}
        calls: dict[str, list[str]] = {}
        for draft in self.edges.values():
            row = rows.get(draft.source)
            if row is None:
                continue
            if draft.kind == "calls":
                calls.setdefault(row, []).append(rows.get(draft.target, draft.target))
            elif draft.kind != "overrides" and draft.target in attributes:
                found = uses.setdefault(row, [])
                if draft.target not in found:
                    found.append(draft.target)
        return metrics.components(counted, uses, calls)

    def _self_unused(self, info: _Class, member: _Member) -> bool:
        """An instance method that never uses its receiver, and need not: not a dunder, not
        abstract, not a stub, and overriding nothing (a method that may override one of a class
        outside the workspace counts as overriding)."""
        symbol = member.symbol
        if symbol.kind != "method" or facts.method_kind(symbol) != "instance":
            return False
        function = _function(symbol)
        if facts.receiver_of(symbol, function) is None or visibility(symbol.name) == "dunder":
            return False
        if ABSTRACT_DECORATORS.intersection(symbol.decorators) or _stub(function):
            return False
        if member.uses_receiver:
            return False
        return self._inherited(info, symbol.name) is None

    def _class_diagnostics(self, info: _Class, unused: dict[int, bool]) -> None:
        cls = info.symbol
        where = cls.selection_range or cls.range
        if info.order.error is not None:
            self.diagnostics.append(
                {
                    "severity": "error",
                    "code": "mro-conflict",
                    "message": (
                        f"The bases of {cls.name} allow no consistent method resolution order: "
                        f"{info.order.error}."
                    ),
                    "args": {"className": cls.name},
                    "range": where,
                    "nodeId": cls.id,
                }
            )
        lines = info.module.source.lines
        for name in info.outside:
            node_id = info.attributes[name]
            first = next(
                p for p in self._assignments_of(cls)[name] if p.member and not p.declaration
            )
            method = first.member.name if first.member is not None else name
            self.diagnostics.append(
                {
                    "severity": "information",
                    "code": "attribute-outside-init",
                    "message": (
                        f"The instance attribute {name} is first assigned in {method}, outside "
                        "the initializer."
                    ),
                    "args": {"attribute": name, "method": method},
                    "range": lines.range(info.module.file, first.target),
                    "nodeId": node_id,
                }
            )
        for member in info.members:
            symbol = member.symbol
            if not unused[id(symbol)]:
                continue
            receiver = facts.receiver_of(symbol, _function(symbol)) or "self"
            self.diagnostics.append(
                {
                    "severity": "information",
                    "code": "self-unused",
                    "message": f"{symbol.name} does not use {receiver}.",
                    "args": {"method": symbol.name},
                    "range": symbol.selection_range or symbol.range,
                    "nodeId": symbol.id,
                }
            )


# --- Focus and truncation -----------------------------------------------------------------------


def _focus(document: GraphDocument, module: Module, params: ClassAnatomyParams) -> None:
    """Focus on the class or method that params.symbol names, else on the one at params.position,
    else on none (ClassAnatomyParams). A symbol inside a member, such as an attribute or a nested
    function, focuses its class or method; a symbol the file does not define gets
    symbol-not-found, and the position decides."""
    parents = {node["id"]: node.get("parent") for node in document["nodes"]}
    kinds = {node["id"]: node["kind"] for node in document["nodes"]}

    def card(node_id: str | None) -> str | None:
        while node_id is not None and kinds.get(node_id) not in _FOCUS_NODES:
            node_id = parents.get(node_id)
        return node_id

    symbol = params.get("symbol")
    if symbol is not None:
        found = card(symbol)
        if found is not None:
            document["focus"] = found
            return
        if symbol not in parents and module.symbols.get(symbol) is None:
            document["diagnostics"].append(
                {
                    "severity": "warning",
                    "code": "symbol-not-found",
                    "message": f"The symbol {symbol} was not found.",
                    "args": {"symbol": symbol},
                }
            )
    where = params.get("position")
    if where is None:
        return
    inner = module.symbols.innermost(where["line"], where["character"], kinds=_FOCUS_KINDS)
    while inner is not None:
        found = card(inner.id)
        if found is not None:
            document["focus"] = found
            return
        inner = inner.parent


def _drop_ids(document: GraphDocument, removed: set[str]) -> None:
    """Remove the ids of truncated nodes from the class props that list them."""
    for node in document["nodes"]:
        if node["kind"] != "class":
            continue
        props: ClassProps = node.get("props", {})  # type: ignore[assignment]
        matrix = props.get("matrix")
        if matrix is not None:
            matrix["rows"] = [row for row in matrix["rows"] if row not in removed]
            matrix["columns"] = [column for column in matrix["columns"] if column not in removed]
            matrix["cells"] = [
                cell
                for cell in matrix["cells"]
                if cell["row"] not in removed and cell["column"] not in removed
            ]
        if "components" in props:
            parts = [[i for i in part if i not in removed] for part in props["components"]]
            props["components"] = [part for part in parts if part]


# --- Helpers ------------------------------------------------------------------------------------


def _edge(draft: _EdgeDraft) -> Edge:
    edge: Edge = {
        "id": edge_id(draft.kind, draft.source, draft.target),
        "kind": draft.kind,
        "source": draft.source,
        "target": draft.target,
        "confidence": draft.confidence,
    }
    if draft.evidence:
        edge["evidence"] = sorted(
            draft.evidence, key=lambda r: (r["start"]["line"], r["start"]["character"])
        )
    if draft.props is not None:
        edge["props"] = draft.props
    return edge


def _symbol_node(symbol: Symbol, parent: str) -> Node:
    node: Node = {"id": symbol.id, "kind": symbol.kind, "label": symbol.name, "parent": parent}
    node["range"] = symbol.range
    if symbol.selection_range is not None:
        node["selectionRange"] = symbol.selection_range
    return node


def _add_facts(props: FunctionProps, found: FunctionFacts) -> None:
    """What a function's own code shows: the builtins it calls, its dynamic receiver access."""
    props["builtinCalls"] = sorted(found.builtin_calls)
    props["dynamicSelfAccess"] = found.dynamic_self_access


def _initializes(place: Assignment, initializers: set[int]) -> bool:
    """A declaration in the class body, or an assignment in one of ``initializers``."""
    if place.member is None:
        return True
    return not place.declaration and id(place.member) in initializers


def _function(symbol: Symbol) -> FunctionNode:
    node = symbol.node
    if not isinstance(node, FUNCTION_TYPES):  # pragma: no cover - functions only
        msg = f"{symbol.id} is no function"
        raise TypeError(msg)
    return node


def _row(symbol: Symbol, cls: Symbol) -> str | None:
    """The member of ``cls`` whose matrix row ``symbol``'s accesses count for."""
    current: Symbol | None = symbol
    while current is not None and current.parent is not cls:
        current = current.parent
    return None if current is None else current.id


def _class_var(annotation: ast.expr | None) -> bool:
    """``ClassVar`` or ``ClassVar[...]``: a class variable even without a value (PEP 526)."""
    if annotation is None:
        return False
    named = annotation.value if isinstance(annotation, ast.Subscript) else annotation
    name = dotted(named)
    return name is not None and name.rpartition(".")[2] == "ClassVar"


def _stub(function: FunctionNode) -> bool:
    """A body of only a docstring, ``pass``, ``...`` or ``raise NotImplementedError``."""
    body = function.body
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
        body = body[1:]
    return all(_stub_statement(statement) for statement in body)


def _stub_statement(statement: ast.stmt) -> bool:
    if isinstance(statement, ast.Pass):
        return True
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant):
        return statement.value.value is Ellipsis
    if isinstance(statement, ast.Raise) and statement.exc is not None:
        raised = statement.exc.func if isinstance(statement.exc, ast.Call) else statement.exc
        return dotted(raised) in _NOT_IMPLEMENTED
    return False


def _name_range(file: str, lines: LineIndex, target: ast.expr) -> Range:
    """The attribute name at the end of an assignment target: ``_cache`` in ``self._cache``."""
    end_lineno = target.lineno if target.end_lineno is None else target.end_lineno
    end_offset = target.col_offset if target.end_col_offset is None else target.end_col_offset
    end = lines.codepoint_column(end_lineno, end_offset)
    text = lines.line(end_lineno - 1)
    start = end
    while start > 0 and f"a{text[start - 1]}".isidentifier():
        start -= 1
    return graph.text_range(
        file, lines.from_codepoint(end_lineno, start), lines.from_codepoint(end_lineno, end)
    )


# --- Function props -----------------------------------------------------------------------------


def function_props(
    module: Module,
    symbol: Symbol,
    *,
    method: bool,
    code_lines: frozenset[int],
    effects: FunctionEffects | None,
) -> FunctionProps:
    """The props of a function or, with ``method``, a method: its signature and parameters,
    decorators, visibility, method kind and group, overloads, metrics (``code_lines`` are the
    module's lines with tokens, metrics.code_lines()), and its side effects and exceptions.
    builtinCalls, dynamicSelfAccess and selfUnused are each view's to add."""
    lines = module.source.lines
    function = _function(symbol)
    kind = facts.method_kind(symbol) if method else None
    visible = visibility(symbol.name)
    props: FunctionProps = {
        "signature": signature(lines, function),
        "parameters": parameters(lines, function),
        "async": isinstance(function, ast.AsyncFunctionDef),
        "decorators": [facts.written(lines, d) for d in function.decorator_list],
        "visibility": visible,
    }
    if kind is not None:
        abstract = bool(ABSTRACT_DECORATORS.intersection(symbol.decorators))
        props["methodKind"] = kind
        props["group"] = method_group(kind, visible, abstract=abstract)
        props["abstract"] = abstract
    if symbol.overloads:
        props["overloads"] = [signature(lines, stub) for stub in symbol.overloads]
    span = next((part.range for part in symbol.parts if part.node is function), symbol.range)
    receiver = kind is not None and kind != "static"
    props["metrics"] = metrics.function_metrics(function, span, code_lines, receiver=receiver)
    if effects is not None:
        effects.add_to(props)
    return props


def visibility(name: str) -> Visibility:
    """dunder for ``__x__``, private for a leading underscore (mangled ``__x`` included)."""
    if name.startswith("__") and name.endswith("__") and name.strip("_"):
        return "dunder"
    return "private" if name.startswith("_") else "public"


def method_group(kind: str, visible: Visibility, *, abstract: bool) -> MethodGroup:
    """The group a card lists a method in: the decorator kind beats visibility."""
    if abstract:
        return "abstract"
    if kind == "static":
        return "static"
    if kind == "class":
        return "class"
    return visible


def signature(lines: LineIndex, function: FunctionNode) -> str:
    """The parameter list and return annotation, ``(self, url: str) -> bytes``: names as defined,
    annotations and defaults as written, one line."""
    arguments = function.args
    parts: list[str] = []
    positional = [*arguments.posonlyargs, *arguments.args]
    defaults: list[ast.expr | None] = [None] * (len(positional) - len(arguments.defaults))
    defaults += arguments.defaults
    for index, (argument, default) in enumerate(zip(positional, defaults, strict=True)):
        parts.append(_parameter_text(lines, argument, default))
        if index == len(arguments.posonlyargs) - 1:
            parts.append("/")
    if arguments.vararg is not None:
        parts.append(f"*{_parameter_text(lines, arguments.vararg, None)}")
    elif arguments.kwonlyargs:
        parts.append("*")
    for argument, default in zip(arguments.kwonlyargs, arguments.kw_defaults, strict=True):
        parts.append(_parameter_text(lines, argument, default))
    if arguments.kwarg is not None:
        parts.append(f"**{_parameter_text(lines, arguments.kwarg, None)}")
    text = f"({', '.join(parts)})"
    if function.returns is not None:
        text += f" -> {facts.written(lines, function.returns)}"
    return text


def _parameter_text(lines: LineIndex, argument: ast.arg, default: ast.expr | None) -> str:
    text = argument.arg
    if argument.annotation is not None:
        text += f": {facts.written(lines, argument.annotation)}"
        if default is not None:
            text += f" = {facts.written(lines, default)}"
    elif default is not None:
        text += f"={facts.written(lines, default)}"
    return text


def parameters(lines: LineIndex, function: FunctionNode) -> list[Parameter]:
    """Every parameter in order, the receiver included."""
    arguments = function.args
    found: list[Parameter] = []
    positional = [*arguments.posonlyargs, *arguments.args]
    defaults: list[ast.expr | None] = [None] * (len(positional) - len(arguments.defaults))
    defaults += arguments.defaults
    only = len(arguments.posonlyargs)
    for index, (argument, default) in enumerate(zip(positional, defaults, strict=True)):
        kind: ParameterKind = "positionalOnly" if index < only else "positionalOrKeyword"
        found.append(_parameter(lines, argument, kind, default))
    if arguments.vararg is not None:
        found.append(_parameter(lines, arguments.vararg, "varPositional", None))
    for argument, default in zip(arguments.kwonlyargs, arguments.kw_defaults, strict=True):
        found.append(_parameter(lines, argument, "keywordOnly", default))
    if arguments.kwarg is not None:
        found.append(_parameter(lines, arguments.kwarg, "varKeyword", None))
    return found


def _parameter(
    lines: LineIndex, argument: ast.arg, kind: ParameterKind, default: ast.expr | None
) -> Parameter:
    parameter: Parameter = {"name": argument.arg, "kind": kind}
    if argument.annotation is not None:
        parameter["annotation"] = facts.written(lines, argument.annotation)
    if default is not None:
        parameter["default"] = facts.written(lines, default)
    return parameter
