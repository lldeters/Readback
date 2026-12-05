"""python/moduleGraph: the import dependencies of a workspace folder, with their cycles and the
packages outside the workspace collapsed (P1-019, P1-022, P1-081 to P1-083, ADR 013).

The imports come from the summaries of the workspace index (workspace_index.FileSummary): the
host's index batches (python/indexFiles) have usually built them, and the ones the index lacks are
built here, with a check for cancellation before each file. So the module graph reads the text of
a file only when its summary is missing or stale, and never resolves a name.

- Nodes: one module node per file of the scopes (params.scopes, the folders and files selected in
  the Explorer, else the whole folder) and the focus file, ``py:<module>`` with the whole file as
  its range; a package's ``__init__.py`` is a module with ModuleProps.packageInit. Every module node
  sits in the node of its package: the ``__init__.py`` of a regular package, or a package node with
  PackageProps.namespace for a directory without one (PEP 420). The targets of the imports join
  them: workspace modules outside the scopes, whose own imports are not drawn, one external node
  per top-level package outside the workspace (``py:json``, ``py:os`` for ``os.path``, grouped
  stdlib or thirdParty) whose ExternalProps.names lists the dotted names behind its edges (label
  and names cut at graph.MAX_LABEL code points, as every text copied from the source), and
  unresolved placeholders.
- Edges: one ``imports`` edge per importing module and target, with the range of every import
  statement or call behind it as evidence. ``import a.b.c`` imports ``a.b.c``. ``from m import x``
  imports the submodule ``m.x`` when the workspace has it (always below a namespace package, which
  binds no names), otherwise ``m``, as grimp counts it. The future statements
  (``from __future__ import ...``) are directives to the compiler and draw no edge. ImportEdgeProps.
  flags keeps the flags that every statement behind the edge has (typeOnly, deferred,
  conditional, lazy, star, dynamic), and the edge is as sure as its surest statement: certain for
  an import statement that reaches its module, inferred for a dynamic import
  (``importlib.import_module()`` and ``__import__()`` with a constant name) and for a module below
  a namespace package of the workspace that the workspace lacks, which a portion outside it may
  provide. That portion gets an external node of its own inside the namespace package's node
  (``py:google.protobuf``), because the package's id is the workspace's. A relative import without
  a parent package and a module that a regular workspace package lacks lead to a
  ``module-not-found`` placeholder, a computed name to a ``computed-import`` placeholder.
- Cycles: Tarjan's strongly connected components, iteratively, among the modules whose imports
  the graph draws. A hard cycle is a component of the import-time edges alone, the edges that are
  neither typeOnly, deferred nor lazy; a soft cycle is a component of all edges that is no hard
  cycle, so it needs at least one such edge. An edge between two modules of one hard cycle
  belongs to it, any other edge inside a soft cycle to that; ImportEdgeProps.cycle names the cycle
  by its index, and each cycle gets one import-cycle diagnostic (hard: warning, soft:
  information) with a closed walk through its modules in import order, cut at graph.MAX_REASON
  code points.
- Ids: a file that imports cannot reach (ModuleMap.reachable()) gets the suffix ``~<path relative
  to the workspace folder>``, as in the call graph. Files without a text (above the size limit,
  withheld by the host, unreadable) and files that do not parse are module nodes without edges,
  and their problem is a diagnostic with Diagnostic.file or a range and the module's nodeId.
- Order and size: workspace nodes sorted by module name, then the external nodes by id, then the
  placeholders; edges by importing module, in source order. graph.truncate() cuts the document at
  graph.node_cap() and the edge budget, keeping the focus module, and in a compared document its
  changes next.

- Comparison (workspace.baseRevision, WP10, ADR 016): the module graph of the base version is
  built the same way, its files with a base from their base texts, and compared with it. A module
  node takes the status of its whole file (added, deleted as a ghost, modified when a symbol of
  it changed, unchanged with formattingOnly when only its text did), the other nodes and the
  import edges theirs from the comparison by id; an import edge only the base has is deleted when
  its module's imports were read in the working version, and carries no ImportEdgeProps.cycle
  (the indexes number the working version's cycles). A renamed file's module compares under its
  new name.
"""

from __future__ import annotations

import os
from collections import deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, cast

from hearback_engine import graph
from hearback_engine.python_analysis.changes import (
    COMPARE_BUDGET_MS,
    COMPARE_SHARE_MS,
    BaseIndex,
    Versions,
)
from hearback_engine.python_analysis.modules import (
    ModuleMap,
    external_group,
    path_key,
    relative_path,
    top_level,
)
from hearback_engine.python_analysis.symbols import dotted_id, edge_id, module_id, unresolved_id
from hearback_engine.python_analysis.workspace_index import ImportSummary

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Sequence

    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        Confidence,
        CycleKind,
        Diagnostic,
        Edge,
        ExternalProps,
        GraphDocument,
        ImportCycle,
        ImportEdgeProps,
        ImportFlag,
        ModuleProps,
        Node,
        PackageProps,
        Range,
    )
    from hearback_engine.protocol import ModuleGraphParams
    from hearback_engine.python_analysis.changes import Index
    from hearback_engine.python_analysis.workspace_index import DynamicSummary, FileSummary
    from hearback_engine.workspace import Workspace

# The flags of ImportEdgeProps in the order of the schema's ImportFlag.
FLAG_ORDER: Final[tuple[ImportFlag, ...]] = (
    "typeOnly",
    "deferred",
    "conditional",
    "lazy",
    "star",
    "dynamic",
)
# An edge with one of these flags does not run when its module is imported: a soft cycle.
LATER_FLAGS: Final[frozenset[ImportFlag]] = frozenset({"typeOnly", "deferred", "lazy"})
# from __future__ import ... is a future statement (PEP 236), no dependency.
FUTURE: Final = "__future__"
ARROW: Final = " → "
_RANK: Final[dict[Confidence, int]] = {"unresolved": 0, "inferred": 1, "certain": 2}
_KINDS: Final[tuple[CycleKind, ...]] = ("hard", "soft")
_COMPUTED: Final = "The module name is computed at run time."


def analyze(params: ModuleGraphParams, job: Job) -> GraphDocument:
    """The module graph of params.workspace, limited to params.scopes, focused on
    params.focusFile."""
    workspace = params["workspace"]
    files = job.workspace(
        root=workspace["root"],
        files=workspace["files"],
        overlays=workspace.get("overlays", ()),
        withheld=workspace.get("withheld", ()),
    )
    builder = _ModuleGraph(files, ModuleMap.of(files), job)
    scopes = params.get("scopes", ())
    focus = builder.build(scopes, params.get("focusFile"))
    document = builder.document(focus)
    versions = Versions.of(
        job, files, workspace=workspace, budget_ms=COMPARE_BUDGET_MS, share_ms=COMPARE_SHARE_MS
    )
    if versions is not None:
        document = _compare(document, versions, builder, job, params)
    document["meta"] = job.meta(base_revision=None if versions is None else versions.revision)
    cap = graph.node_cap(params.get("options", {}).get("maxNodes"), "moduleGraph")
    graph.truncate(
        document,
        cap,
        keep=[] if focus is None else [focus],
        edge_limit=graph.EDGE_FACTOR * cap,
        changes_first=versions is not None,
    )
    return document


@dataclass
class _EdgeDraft:
    source: str
    target: str
    confidence: Confidence
    flags: set[ImportFlag]
    evidence: dict[tuple[int, int, int, int], Range] = field(default_factory=dict)
    cycle: ImportCycle | None = None

    def edge(self) -> Edge:
        edge: Edge = {
            "id": edge_id("imports", self.source, self.target),
            "kind": "imports",
            "source": self.source,
            "target": self.target,
            "confidence": self.confidence,
        }
        edge["evidence"] = [self.evidence[key] for key in sorted(self.evidence)]
        props: ImportEdgeProps = {}
        if self.flags:
            props["flags"] = [flag for flag in FLAG_ORDER if flag in self.flags]
        if self.cycle is not None:
            props["cycle"] = self.cycle
        if props:
            edge["props"] = props
        return edge


class _Unknown:
    """The parent of a node that the node looks up itself."""


_UNKNOWN: Final = _Unknown()


@dataclass(frozen=True)
class _Cycle:
    kind: CycleKind
    # In document order.
    members: list[str]
    # The adjacency the cycle's walk follows: import-time edges for a hard cycle, all for a soft.
    adjacency: dict[str, list[str]]


class _ModuleGraph:
    def __init__(
        self, files: Workspace, modules: ModuleMap, job: Job, *, index: Index | None = None
    ) -> None:
        self.files = files
        self.modules = modules
        self.job = job
        # The summaries: the workspace index, or the base version's (changes.BaseIndex).
        self.index: Index = job.index if index is None else index
        self.root = files.root
        # The workspace nodes (modules and packages), the external nodes and the placeholders.
        self.nodes: dict[str, Node] = {}
        self.externals: dict[str, Node] = {}
        self.placeholders: dict[str, Node] = {}
        self.edges: dict[str, _EdgeDraft] = {}
        # How the workspace nodes sort: module name, then the reachable file first, then path.
        self._order: dict[str, tuple[str, bool, str]] = {}
        self._names: dict[str, set[str]] = {}
        self._ids: dict[str, str] = {}
        # The node of each package name that holds modules of the graph; None where the
        # workspace does not own it.
        self._containers: dict[str, str | None] = {}
        self._summaries: dict[str, FileSummary | None] = {}
        # The modules whose imports the graph draws, in the order they were read.
        self._sources: list[str] = []
        self._problems: list[tuple[str, Diagnostic]] = []
        self._cycles: list[_Cycle] = []

    # -- the document -----------------------------------------------------------------------

    def build(self, scopes: Sequence[str], focus_file: str | None) -> str | None:
        """Read the imports of the files in ``scopes`` (all files without scopes) and of
        ``focus_file``; return the focus's node id."""
        paths = self.files.paths
        keys = {path_key(scope) for scope in scopes}
        chosen = [path for path in paths if not keys or _in_scopes(path, keys)]
        focus = None
        if focus_file is not None:
            wanted = path_key(focus_file)
            focus = next((path for path in paths if path_key(path) == wanted), None)
            if focus is not None and focus not in chosen:
                chosen.append(focus)
        for path in self.job.each(sorted(chosen, key=self._sort_key)):
            self._read(path)
        self._find_cycles()
        return None if focus is None else self._module_node(focus)

    def document(self, focus: str | None) -> GraphDocument:
        """The graph built so far, focused on ``focus``."""
        document = graph.empty_document("moduleGraph")
        document["nodes"] = self.nodes_in_order()
        document["edges"] = [draft.edge() for draft in self.edges.values()]
        if focus is not None:
            document["focus"] = focus
        document["diagnostics"] = self.diagnostics()
        return document

    def read(self) -> list[str]:
        """The ids of the modules whose imports the graph drew."""
        return list(self._sources)

    def read_files(self) -> list[str]:
        """The paths of the modules whose imports the graph drew."""
        by_id = {node_id: path for path, node_id in self._ids.items()}
        return [by_id[node_id] for node_id in self._sources if node_id in by_id]

    def nodes_in_order(self) -> list[Node]:
        for node_id, names in self._names.items():
            props: ExternalProps = self.externals[node_id]["props"]  # type: ignore[assignment]
            props["names"] = sorted(names)
        workspace = sorted(self.nodes, key=self._order.__getitem__)
        return [
            *(self.nodes[node_id] for node_id in workspace),
            *(self.externals[node_id] for node_id in sorted(self.externals)),
            *self.placeholders.values(),
        ]

    def diagnostics(self) -> list[Diagnostic]:
        """The problems of the modules read, sorted by path, then one import-cycle per cycle."""
        found = [problem for _, problem in sorted(self._problems, key=lambda item: item[0])]
        for cycle in self._cycles:
            count = len(cycle.members)
            walk = self._walk(cycle)
            hard = cycle.kind == "hard"
            through = "" if hard else " through deferred or type-only imports"
            found.append(
                {
                    "severity": "warning" if hard else "information",
                    "code": "import-cycle",
                    "message": f"Import cycle of {count} modules{through}: {walk}",
                    "args": {"modules": walk, "count": count, "kind": cycle.kind},
                }
            )
        return found

    # -- reading the modules ----------------------------------------------------------------

    def _read(self, path: str) -> None:
        """The node of the module in ``path`` and the edges of its imports."""
        source = self._module_node(path)
        summary = self._summary(path)
        if summary is None:  # pragma: no cover - the file set holds no deleted file
            return
        self._sources.append(source)
        for problem in summary.diagnostics():
            problem["nodeId"] = source
            self._problems.append((path, problem))
        imports: list[ImportSummary | DynamicSummary] = [*summary.imports, *summary.dynamic]
        imports.sort(key=lambda entry: entry.span[:2])  # in source order
        for entry in imports:
            if isinstance(entry, ImportSummary):
                if entry.module == FUTURE and entry.member is not None:
                    continue
                target, confidence = self._import(source, entry)
            else:
                target, confidence = self._dynamic(source, entry)
            self._edge(source, target, confidence, entry.flags, summary.range(entry.span))

    def _import(self, source: str, binding: ImportSummary) -> tuple[str, Confidence]:
        """The target of one name that an import statement binds."""
        module, member = binding.module, binding.member
        if module is None:  # a relative import without a parent package
            return self._not_found(source, binding.written), "unresolved"
        if member is None or member == "*":
            return self._target(source, module, binding.written, module)
        submodule = f"{module}.{member}"
        location = self.modules.locate(module)
        if location == "package" or (
            location == "module" and self.modules.locate(submodule) in ("module", "package")
        ):
            return self._target(source, submodule, binding.written, submodule)
        return self._target(source, module, binding.written, submodule)

    def _dynamic(self, source: str, entry: DynamicSummary) -> tuple[str, Confidence]:
        """The target of a call of importlib.import_module() or __import__(): inferred, because
        the call may not run or may not be the function it names."""
        if entry.written is None:  # computed at run time
            return self._computed(source, entry), "unresolved"
        if entry.module is None:
            return self._not_found(source, entry.written), "unresolved"
        target, confidence = self._target(source, entry.module, entry.written, entry.module)
        return target, "inferred" if confidence == "certain" else confidence

    def _target(self, source: str, module: str, written: str, name: str) -> tuple[str, Confidence]:
        """The node an import of ``module`` leads to; ``name`` is the dotted name that an
        external node lists."""
        location = self.modules.locate(module)
        if location == "external":
            return self._external(top_level(module), name), "certain"
        if location == "module":
            path = self.modules.file(module)
            if path is not None:
                return self._module_node(path), "certain"
        if location == "package":
            return self._package_node(module), "certain"
        if location == "missing":
            return self._not_found(source, written), "unresolved"
        return self._portion(module, name), "inferred"

    def _summary(self, path: str) -> FileSummary | None:
        """The summary of ``path``, from the workspace index, which builds a missing one now."""
        if path not in self._summaries:
            self.job.checkpoint()
            found = self.index.lookup(self.root, path, self.files, self.modules.name_of(path))
            self._summaries[path] = found.summary
        return self._summaries[path]

    # -- nodes ------------------------------------------------------------------------------

    def _module_node(self, path: str, parent: str | _Unknown | None = _UNKNOWN) -> str:
        """The node of the module in ``path``, inside the node of its package (``parent`` when
        the caller knows it)."""
        node_id = self._ids.get(path)
        if node_id is not None:
            return node_id
        name = self.modules.name_of(path)
        reachable = self.modules.reachable(path)
        node_id = name.id if reachable else f"{name.id}~{relative_path(path, self.root)}"
        self._ids[path] = node_id
        node: Node = {"id": node_id, "kind": "module", "label": name.name}
        summary = self._summary(path)
        if summary is not None:
            node["range"] = summary.range()
        if isinstance(parent, _Unknown):
            parent = self._container(name.name)
        if parent is not None:
            node["parent"] = parent
        if name.is_package:
            props: ModuleProps = {"packageInit": True}
            node["props"] = props
        self.nodes[node_id] = node
        self._order[node_id] = (name.name, not reachable, path)
        return node_id

    def _package_node(self, name: str, parent: str | _Unknown | None = _UNKNOWN) -> str:
        """The node of a namespace package of the workspace, inside the node of its package."""
        node_id = module_id(name)
        if node_id not in self.nodes:
            props: PackageProps = {"namespace": True}
            node: Node = {"id": node_id, "kind": "package", "label": name, "props": props}
            if isinstance(parent, _Unknown):
                parent = self._container(name)
            if parent is not None:
                node["parent"] = parent
            self.nodes[node_id] = node
            self._order[node_id] = (name, False, "")
        return node_id

    def _container(self, name: str) -> str | None:
        """The node of the package around the module ``name``, made with the nodes of the
        packages around it as needed, outermost first; None at the top level and where the
        workspace does not own the top-level name (a builtin module, or a namespace directory
        that the standard library takes over). Linear in the depth of a new chain, and without
        recursion."""
        package = name.rpartition(".")[0]
        missing: list[str] = []
        while package and package not in self._containers:
            missing.append(package)
            package = package.rpartition(".")[0]
        parent = self._containers.get(package) if package else None
        owned = not package or parent is not None
        for current in reversed(missing):
            node = None
            if owned:
                location = self.modules.locate(current)
                path = self.modules.file(current)
                if location == "module" and path is not None:
                    node = self._module_node(path, parent)
                elif location == "package":
                    node = self._package_node(current, parent)
                owned = node is not None
            self._containers[current] = parent = node
        return parent

    def _external(self, package: str, name: str) -> str:
        """The one node of a top-level package outside the workspace."""
        node_id = dotted_id(package)
        if node_id not in self.externals:
            props: ExternalProps = {"group": external_group(package), "package": package}
            self.externals[node_id] = {
                "id": node_id,
                "kind": "external",
                "label": graph.shorten(package),
                "props": props,
            }
        self._names.setdefault(node_id, set()).add(graph.shorten(name))
        return node_id

    def _portion(self, module: str, name: str) -> str:
        """The external node of a module below a namespace package of the workspace that the
        workspace lacks: the first part of its name outside the workspace, inside the node of the
        package around it (``py:google.protobuf`` in the namespace package ``py:google``)."""
        parts = module.split(".")
        end = 1
        while end < len(parts) and self.modules.locate(".".join(parts[:end])) in (
            "module",
            "package",
        ):
            end += 1
        portion = ".".join(parts[:end])
        node_id = dotted_id(portion)
        if node_id not in self.externals:
            props: ExternalProps = {"group": external_group(module), "package": top_level(module)}
            label = graph.shorten(portion)
            node: Node = {"id": node_id, "kind": "external", "label": label, "props": props}
            parent = self._container(portion)
            if parent is not None:
                node["parent"] = parent
            self.externals[node_id] = node
        self._names.setdefault(node_id, set()).add(graph.shorten(name))
        return node_id

    def _not_found(self, source: str, written: str) -> str:
        node_id = unresolved_id(source, written)
        if node_id not in self.placeholders:
            reason = f"No workspace file provides the module {written}."
            self.placeholders[node_id] = graph.unresolved_node(
                node_id,
                written,
                reason,
                {
                    "reasonCode": "module-not-found",
                    "args": {"module": written},
                    "expression": written,
                },
            )
        return node_id

    def _computed(self, source: str, entry: DynamicSummary) -> str:
        node_id = unresolved_id(source, entry.key)
        if node_id not in self.placeholders:
            self.placeholders[node_id] = graph.unresolved_node(
                node_id,
                entry.text,
                _COMPUTED,
                {"reasonCode": "computed-import", "expression": entry.text},
            )
        return node_id

    def _edge(
        self,
        source: str,
        target: str,
        confidence: Confidence,
        flags: Iterable[ImportFlag],
        evidence: Range,
    ) -> None:
        """The edge from ``source`` to ``target``: the flags of all its statements, the
        confidence of the surest."""
        key = edge_id("imports", source, target)
        draft = self.edges.get(key)
        if draft is None:
            draft = self.edges[key] = _EdgeDraft(source, target, confidence, set(flags))
        else:
            draft.flags &= set(flags)
            if _RANK[confidence] > _RANK[draft.confidence]:
                draft.confidence = confidence
        start, end = evidence["start"], evidence["end"]
        place = (start["line"], start["character"], end["line"], end["character"])
        draft.evidence.setdefault(place, evidence)

    def _sort_key(self, path: str) -> tuple[str, bool, str]:
        return self.modules.name_of(path).name, not self.modules.reachable(path), path

    # -- cycles -----------------------------------------------------------------------------

    def _find_cycles(self) -> None:
        """The hard and soft cycles among the modules read, numbered by their first module in
        document order, a hard one before a soft one; and the cycle of each edge in one."""
        order = {node_id: self._order[node_id] for node_id in self._sources}
        sources = sorted(self._sources, key=order.__getitem__)
        every: dict[str, list[str]] = {}
        hard: dict[str, list[str]] = {}
        for draft in self.edges.values():
            if draft.target not in order:  # a node whose imports the graph does not draw
                continue
            every.setdefault(draft.source, []).append(draft.target)
            if not draft.flags & LATER_FLAGS:
                hard.setdefault(draft.source, []).append(draft.target)
        for adjacency in (every, hard):
            for targets in adjacency.values():
                targets.sort(key=order.__getitem__)
        found = [
            _Cycle("hard", members, hard)
            for members in _cycles_of(sources, hard, order.__getitem__)
        ]
        hard_sets = {frozenset(cycle.members) for cycle in found}
        found.extend(
            _Cycle("soft", members, every)
            for members in _cycles_of(sources, every, order.__getitem__)
            if frozenset(members) not in hard_sets
        )
        found.sort(key=lambda cycle: (order[cycle.members[0]], cycle.kind != "hard"))
        self._cycles = found
        member_of: dict[CycleKind, dict[str, int]] = {"hard": {}, "soft": {}}
        for index, cycle in enumerate(found):
            member_of[cycle.kind].update(dict.fromkeys(cycle.members, index))
        for draft in self.edges.values():
            for kind in _KINDS:
                cycle_index = member_of[kind].get(draft.source)
                if cycle_index is not None and member_of[kind].get(draft.target) == cycle_index:
                    draft.cycle = {"index": cycle_index, "kind": kind}
                    break

    def _walk(self, cycle: _Cycle) -> str:
        """A closed walk through the modules of ``cycle`` along its edges, from its first module
        to the nearest one not yet visited, and at last back: the cycle itself when it is one.
        The text is cut at graph.MAX_REASON code points, with an ellipsis before the way back to
        the first module."""
        labels = {node_id: graph.shorten(self.nodes[node_id]["label"]) for node_id in cycle.members}
        start = cycle.members[0]
        closing = f"{ARROW}{labels[start]}"
        reserve = len(ARROW) + len(graph.ELLIPSIS) + len(closing)
        members = set(cycle.members)
        seen = {start}
        walk = [start]
        length = len(labels[start])
        while True:
            back = len(seen) == len(members)
            goal: Callable[[str], bool] = (
                (lambda node: node == start) if back else (lambda node: node not in seen)
            )
            path = _shortest(walk[-1], goal, cycle.adjacency, members)
            for node in path[:-1] if back else path:
                if length + len(ARROW) + len(labels[node]) + reserve > graph.MAX_REASON:
                    return ARROW.join([*(labels[item] for item in walk), graph.ELLIPSIS]) + closing
                walk.append(node)
                seen.add(node)
                length += len(ARROW) + len(labels[node])
            if back:
                return ARROW.join(labels[node] for node in walk) + closing


# --- Helpers ------------------------------------------------------------------------------------


def _compare(
    document: GraphDocument,
    versions: Versions,
    working: _ModuleGraph,
    job: Job,
    params: ModuleGraphParams,
) -> GraphDocument:
    """``document`` compared with the module graph of the base version (ADR 016)."""
    scopes = list(params.get("scopes", ()))
    keys = {path_key(scope) for scope in scopes}
    # A renamed file in the scopes keeps its place there with its base path.
    for path, base in versions.bases.items():
        if scopes and base.path != path and _in_scopes(path, keys):
            scopes.append(base.path)
    focus_file = params.get("focusFile")
    base_focus = None if focus_file is None else versions.base_path(focus_file)
    builder = _ModuleGraph(
        versions.base,
        ModuleMap.of(versions.base),
        job,
        index=BaseIndex(job.index, versions),
    )
    builder.build(scopes, base_focus)
    base_document = builder.document(None)
    mapped = versions.map_base_ids(base_document)
    read = {
        False: set(working.read()),
        True: {mapped.get(node_id, node_id) for node_id in builder.read()},
    }

    def examined(edge: Edge, in_base: bool) -> bool:
        return edge["source"] in read[in_base]

    merged = versions.merge(document, base_document, examined=examined, file_status=True)
    for edge in merged["edges"]:
        # A deleted edge is in no cycle of the working version, whose cycles the indexes number.
        props = cast("dict[str, object] | None", edge.get("props"))
        if edge.get("change") == "deleted" and props is not None:
            props.pop("cycle", None)
            if not props:
                del edge["props"]
    # The files either version read, so that a deleted file's base that does not parse is
    # reported too.
    read_files = {*working.read_files(), *map(versions.working_path, builder.read_files())}
    files = sorted(read_files)
    if files:
        merged["diagnostics"].extend(versions.base_problems(files[0], files[1:]))
    merged["diagnostics"].extend(versions.partial())
    return merged


def _in_scopes(path: str, keys: set[str]) -> bool:
    """``path`` is one of the scopes, or lies in one of their folders."""
    key = path_key(path)
    while key not in keys:
        parent = os.path.dirname(key)  # noqa: PTH120 - a path key, compared as a string
        if parent == key:
            return False
        key = parent
    return True


def _cycles_of(
    nodes: Sequence[str],
    adjacency: dict[str, list[str]],
    order: Callable[[str], tuple[str, bool, str]],
) -> list[list[str]]:
    """The strongly connected components of ``adjacency`` that hold a cycle (two or more nodes,
    or one that imports itself), each in document order (Tarjan's algorithm, iteratively)."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    found: list[list[str]] = []
    for root in nodes:
        if root in index:
            continue
        index[root] = low[root] = len(index)
        stack.append(root)
        on_stack.add(root)
        work = [(root, 0)]
        while work:
            node, position = work[-1]
            targets = adjacency.get(node, [])
            if position < len(targets):
                work[-1] = (node, position + 1)
                target = targets[position]
                if target not in index:
                    index[target] = low[target] = len(index)
                    stack.append(target)
                    on_stack.add(target)
                    work.append((target, 0))
                elif target in on_stack:
                    low[node] = min(low[node], index[target])
                continue
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
            if low[node] != index[node]:
                continue
            component: list[str] = []
            while True:
                member = stack.pop()
                on_stack.discard(member)
                component.append(member)
                if member == node:
                    break
            if len(component) > 1 or node in adjacency.get(node, []):
                found.append(sorted(component, key=order))
    return found


def _shortest(
    start: str,
    goal: Callable[[str], bool],
    adjacency: dict[str, list[str]],
    members: set[str],
) -> list[str]:
    """The nodes after ``start`` along a shortest path of at least one edge within ``members``
    (a strongly connected component, so there always is one) to the first node that ``goal``
    accepts, which ends it."""
    previous: dict[str, str] = {}
    queue = deque([start])
    visited = {start}
    while queue:
        node = queue.popleft()
        for target in adjacency.get(node, []):
            if target not in members:
                continue
            if goal(target):
                path = [target]
                while node != start:
                    path.append(node)
                    node = previous[node]
                path.reverse()
                return path
            if target not in visited:
                visited.add(target)
                previous[target] = node
                queue.append(target)
    raise AssertionError(start)  # pragma: no cover - the modules of a component reach each other
