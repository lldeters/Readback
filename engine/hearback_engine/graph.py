"""Graph model shared with the extension and the webview.

Python mirror of shared/graph-schema.json, the single source of truth (spec 5.3). The analyses
build GraphDocuments, ChangeSummaries and IndexResults from these TypedDicts;
engine/tests/test_schema_conformance.py checks keys, types and enumerations against the schema.

Optional keys use a required base class plus a ``total=False`` subclass, because
``typing.NotRequired`` needs Python 3.11 and the engine supports 3.10.

Positions follow LSP semantics: zero-based lines, and ``character`` counts UTF-16 code units.
CPython's ast reports UTF-8 byte offsets and sqlglot reports code-point offsets, so both have to
be converted before they reach a Position.

Props are typed per kind: NodePropsByKind and EdgePropsByKind name the props def of every node
and edge kind, and the schema rejects props that do not match the def of their kind. The args of
diagnostics and unresolved reasons are typed per code in the same way (DiagnosticArgsByCode,
UnresolvedArgsByCode), because the localized texts of host and webview interpolate them.
"""

from collections.abc import Sequence
from typing import Final, Literal, TypedDict, cast

from . import ENGINE_VERSION

# hearback.graph.maxNodes when a request leaves it out, and the most nodes a result may have: the
# engine cuts a graph at 10 x maxNodes, at most MAX_RESULT_NODES, and a control flow or a call
# graph at most MAX_CHAIN_VIEW_NODES (node_cap(), ADR 018).
DEFAULT_MAX_NODES: Final = 300
MAX_RESULT_NODES: Final = 10_000
# ELK recurses along chains of boxes and overflows the stack of a Chromium worker at about 3,550 of
# them. Collapsing keeps the views with groups (classes, modules, packages) at maxNodes drawn
# boxes, but control flows and call graphs have few groups to collapse, so the engine cuts these
# CHAIN_VIEWS at 3,000 nodes whatever maxNodes says (owner decision of 2026-12-04, ADR 018).
MAX_CHAIN_VIEW_NODES: Final = 3_000
_CAP_FACTOR: Final = 10
# A result keeps at most EDGE_FACTOR x its node cap edges (truncate()): a graph well below the
# node cap can hold tens of thousands of edges (classes with many bases, attributes that every
# method touches), which no layout handles and which make messages of many MiB.
EDGE_FACTOR: Final = 4
# Text that an analysis copies from the source into a label, a reason's args or a detail is at most
# MAX_LABEL code points and ends in ELLIPSIS when cut (shorten()); a reason, which names up to two
# args, at most MAX_REASON. Every level of a chain such as a()()()... is an expression of its own,
# so uncut texts would make a result grow with the square of the chain's length.
MAX_LABEL: Final = 120
MAX_REASON: Final = 400
ELLIPSIS: Final = "…"

# --- Enumerations -----------------------------------------------------------------------------

ViewKind = Literal[
    "classAnatomy",
    "stateMatrix",
    "callGraph",
    "controlFlow",
    "moduleGraph",
    "queryAnatomy",
    "columnLineage",
    "tableLineage",
    "dbtModelGraph",
    "tableAccess",
]

NodeKind = Literal[
    # Python structure
    "package",
    "module",
    "class",
    "function",
    "method",
    "attribute",
    "property",
    "parameter",
    "variable",
    # SQL and dbt objects
    "statement",
    "query",
    "subquery",
    "cte",
    "table",
    "view",
    "column",
    "model",
    "source",
    "seed",
    "snapshot",
    # Control-flow elements
    "entry",
    "exit",
    "block",
    "condition",
    "loop",
    "try",
    "handler",
    "finally",
    "with",
    "match",
    "case",
    "return",
    "raise",
    "break",
    "continue",
    # Placeholders for targets outside the analysed code or that cannot be resolved
    "external",
    "unresolved",
]

EdgeKind = Literal[
    "calls",
    "reads",
    "writes",
    "mutates",
    "inherits",
    "overrides",
    "imports",
    "depends_on",
    "lineage",
    "joins",
    "raises",
    "catches",
    "flow",
]

Confidence = Literal["certain", "inferred", "unresolved"]
# A fact the analysis found (a side effect, an exception) is never unresolved.
FactConfidence = Literal["certain", "inferred"]
ChangeStatus = Literal["added", "modified", "deleted", "unchanged"]
Attribution = Literal["ai", "human", "unknown"]
Severity = Literal["error", "warning", "information", "hint"]

# Localized by the webview (webview/src/l10n) and the host (src/views/diagnosticText.ts).
DiagnosticCode = Literal[
    "syntax-error",
    "newer-syntax",
    "base-syntax-error",
    "self-unused",
    "attribute-outside-init",
    "mro-conflict",
    "duplicate-definition",
    "import-cycle",
    "rules-file-invalid",
    "graph-truncated",
    "file-too-large",
    "file-unreadable",
    "symbol-not-found",
    "jedi-unavailable",
    "jedi-budget-exceeded",
    "changes-partial",
    # The host's codes; the engine never emits them.
    "git-unavailable",
    "base-unavailable",
    "files-capped",
    "symbol-replaced",
]

UnresolvedReasonCode = Literal[
    "dynamic-call",
    "subscript-call",
    "local-value",
    "unknown-receiver-type",
    "type-resolution-off",
    "type-resolution-skipped",
    "external-base",
    "never-assigned",
    "undefined-name",
    "computed-import",
    "module-not-found",
    "module-unavailable",
    "computed-class",
]

StateAccess = Literal["R", "W", "RW"]
ParameterKind = Literal[
    "positionalOnly", "positionalOrKeyword", "varPositional", "keywordOnly", "varKeyword"
]
Visibility = Literal["public", "private", "dunder"]
MethodKind = Literal["instance", "class", "static"]
MethodGroup = Literal["public", "private", "dunder", "static", "class", "abstract"]
SideEffectCategory = Literal[
    "output",
    "logging",
    "file",
    "network",
    "subprocess",
    "database",
    "write",
    "environment",
    "global-state",
    "argument-mutation",
]
AttributeScope = Literal["class", "instance"]
AccessorKind = Literal["get", "set", "delete"]
ExternalGroup = Literal["stdlib", "thirdParty"]
ResolvedBy = Literal["jedi", "languageServer"]
LanguageServerCheck = Literal["confirmed", "notReported", "resolved"]
MutationKind = Literal["subscript", "attribute", "delete", "method"]
FlowBranch = Literal[
    "true",
    "false",
    "loopNext",
    "loopDone",
    "loopElse",
    "case",
    "noMatch",
    "exception",
    "finallyThen",
    "back",
]
ImportFlag = Literal["typeOnly", "deferred", "conditional", "lazy", "star", "dynamic"]
CycleKind = Literal["hard", "soft"]
NewerSyntaxFeature = Literal[
    "except-star",
    "variadic-generics",
    "type-aliases",
    "type-parameters",
    "f-string-syntax",
    "type-parameter-defaults",
    "except-without-parentheses",
    "template-strings",
    "lazy-imports",
    "comprehension-unpacking",
]
UnreadableReason = Literal["notRegular", "notFound", "accessDenied", "decodeFailed", "readFailed"]
RulesFileInvalidReason = Literal["invalidJson", "schemaViolation", "duplicateRule", "unknownRule"]
GitUnavailableReason = Literal[
    "untrusted", "extensionDisabled", "gitDisabled", "gitMissing", "noRepository", "notOpened"
]
BaseUnavailableReason = Literal[
    "noCommit", "invalidMainBranch", "mainBranchNotFound", "noMainBranch"
]

# --- Positions --------------------------------------------------------------------------------


class Position(TypedDict):
    line: int
    character: int


class _RangeRequired(TypedDict):
    file: str
    start: Position
    end: Position


class Range(_RangeRequired, total=False):
    # Set when the positions refer to that Git revision's text (ghosts, deleted evidence).
    revision: str


# --- Args of diagnostics and unresolved reasons -------------------------------------------------


class NoArgs(TypedDict):
    """Codes without args."""


class DetailArgs(TypedDict):
    # The failing component's own English message.
    detail: str


class NewerSyntaxArgs(TypedDict):
    # A code; the English name is only in the message (python_analysis/syntax.py).
    feature: NewerSyntaxFeature
    requiredVersion: str
    runningVersion: str


class SelfUnusedArgs(TypedDict):
    method: str


class AttributeOutsideInitArgs(TypedDict):
    attribute: str
    method: str


class MroConflictArgs(TypedDict):
    className: str


class DuplicateDefinitionArgs(TypedDict):
    name: str


class ImportCycleArgs(TypedDict):
    modules: str
    count: int
    kind: CycleKind


class _RulesFileInvalidArgsRequired(TypedDict):
    path: str
    # Never the file's contents.
    detail: str


class RulesFileInvalidArgs(_RulesFileInvalidArgsRequired, total=False):
    # Set by the engine; the host's problems with reading the file have none.
    reason: RulesFileInvalidReason
    rule: int


class _GraphTruncatedArgsRequired(TypedDict):
    limit: int


class GraphTruncatedArgs(_GraphTruncatedArgsRequired, total=False):
    # The edge budget of a control flow that stopped the build before the node cap.
    edges: int


class FileTooLargeArgs(TypedDict):
    size: int
    limit: int


class FileUnreadableArgs(TypedDict):
    reason: UnreadableReason


class SymbolNotFoundArgs(TypedDict, total=False):
    symbol: str


class JediBudgetExceededArgs(TypedDict):
    budgetMs: int
    skipped: int


class ChangesPartialArgs(TypedDict):
    files: int


class GitUnavailableArgs(TypedDict):
    reason: GitUnavailableReason


class _BaseUnavailableArgsRequired(TypedDict):
    reason: BaseUnavailableReason


class BaseUnavailableArgs(_BaseUnavailableArgsRequired, total=False):
    # The schema binds each to its reason: invalidMainBranch, mainBranchNotFound, noMainBranch.
    value: str
    mainBranch: str
    candidates: list[str]


class _FilesCappedArgsRequired(TypedDict):
    root: str
    limit: int
    total: int


class FilesCappedArgs(_FilesCappedArgsRequired, total=False):
    searchLimited: bool


class SymbolReplacedArgs(TypedDict):
    symbol: str
    shown: str


class DynamicCallArgs(TypedDict):
    function: str


class LocalValueArgs(TypedDict):
    name: str


class ReceiverArgs(TypedDict):
    receiver: str
    method: str


class ExternalBaseArgs(TypedDict):
    base: str
    name: str


class NeverAssignedArgs(TypedDict):
    attribute: str


class _UndefinedNameArgsRequired(TypedDict):
    name: str


class UndefinedNameArgs(_UndefinedNameArgsRequired, total=False):
    module: str


class ModuleNotFoundArgs(TypedDict):
    module: str


class ModuleUnavailableArgs(TypedDict):
    module: str
    name: str


# Codes contain dashes, hence the functional syntax.
DiagnosticArgsByCode = TypedDict(
    "DiagnosticArgsByCode",
    {
        "syntax-error": DetailArgs,
        "newer-syntax": NewerSyntaxArgs,
        "base-syntax-error": DetailArgs,
        "self-unused": SelfUnusedArgs,
        "attribute-outside-init": AttributeOutsideInitArgs,
        "mro-conflict": MroConflictArgs,
        "duplicate-definition": DuplicateDefinitionArgs,
        "import-cycle": ImportCycleArgs,
        "rules-file-invalid": RulesFileInvalidArgs,
        "graph-truncated": GraphTruncatedArgs,
        "file-too-large": FileTooLargeArgs,
        "file-unreadable": FileUnreadableArgs,
        "symbol-not-found": SymbolNotFoundArgs,
        "jedi-unavailable": DetailArgs,
        "jedi-budget-exceeded": JediBudgetExceededArgs,
        "changes-partial": ChangesPartialArgs,
        "git-unavailable": GitUnavailableArgs,
        "base-unavailable": BaseUnavailableArgs,
        "files-capped": FilesCappedArgs,
        "symbol-replaced": SymbolReplacedArgs,
    },
)

# The args of any diagnostic ($defs/DiagnosticArgs); the code decides which one applies.
DiagnosticArgs = (
    DetailArgs
    | NewerSyntaxArgs
    | SelfUnusedArgs
    | AttributeOutsideInitArgs
    | MroConflictArgs
    | DuplicateDefinitionArgs
    | ImportCycleArgs
    | RulesFileInvalidArgs
    | GraphTruncatedArgs
    | FileTooLargeArgs
    | FileUnreadableArgs
    | SymbolNotFoundArgs
    | JediBudgetExceededArgs
    | ChangesPartialArgs
    | GitUnavailableArgs
    | BaseUnavailableArgs
    | FilesCappedArgs
    | SymbolReplacedArgs
)

UnresolvedArgsByCode = TypedDict(
    "UnresolvedArgsByCode",
    {
        "dynamic-call": DynamicCallArgs,
        "subscript-call": NoArgs,
        "local-value": LocalValueArgs,
        "unknown-receiver-type": ReceiverArgs,
        "type-resolution-off": ReceiverArgs,
        "type-resolution-skipped": ReceiverArgs,
        "external-base": ExternalBaseArgs,
        "never-assigned": NeverAssignedArgs,
        "undefined-name": UndefinedNameArgs,
        "computed-import": NoArgs,
        "module-not-found": ModuleNotFoundArgs,
        "module-unavailable": ModuleUnavailableArgs,
        "computed-class": NoArgs,
    },
)

# The args of any unresolved reason ($defs/UnresolvedArgs); the reason code decides which applies.
UnresolvedArgs = (
    DynamicCallArgs
    | NoArgs
    | LocalValueArgs
    | ReceiverArgs
    | ExternalBaseArgs
    | NeverAssignedArgs
    | UndefinedNameArgs
    | ModuleNotFoundArgs
    | ModuleUnavailableArgs
)

# --- Node props -------------------------------------------------------------------------------


class NoProps(TypedDict):
    """Kinds without props of their own in this schema version."""


class PackageProps(TypedDict, total=False):
    namespace: bool


class ModuleProps(TypedDict, total=False):
    packageInit: bool


class _StateCellRequired(TypedDict):
    row: str
    column: str
    access: StateAccess


class StateCell(_StateCellRequired, total=False):
    # When compared; a cell only the base version fills is deleted and keeps the base's access.
    change: ChangeStatus


class StateMatrix(TypedDict):
    rows: list[str]
    columns: list[str]
    cells: list[StateCell]


class ClassProps(TypedDict, total=False):
    bases: list[str]
    decorators: list[str]
    mro: list[str]
    mroError: str
    components: list[list[str]]
    context: bool
    matrix: StateMatrix


class _ParameterRequired(TypedDict):
    name: str
    kind: ParameterKind


class Parameter(_ParameterRequired, total=False):
    annotation: str
    default: str


class Metrics(TypedDict):
    complexity: int
    nesting: int
    lines: int
    sloc: int
    parameters: int


class _SideEffectRequired(TypedDict):
    category: SideEffectCategory
    rule: str
    # The matching rule's description: the fallback text, shown for rules from the rules file.
    description: str
    confidence: FactConfidence
    evidence: list[Range]


class SideEffect(_SideEffectRequired, total=False):
    detail: str


class _ExceptionInfoRequired(TypedDict):
    type: str
    confidence: FactConfidence


class ExceptionInfo(_ExceptionInfoRequired, total=False):
    target: str
    via: list[str]
    evidence: list[Range]


# "async" is a keyword, hence the functional syntax.
FunctionProps = TypedDict(
    "FunctionProps",
    {
        "signature": str,
        "parameters": list[Parameter],
        "async": bool,
        "decorators": list[str],
        "visibility": Visibility,
        "methodKind": MethodKind,
        "group": MethodGroup,
        "abstract": bool,
        "overloads": list[str],
        "selfUnused": bool,
        "metrics": Metrics,
        "sideEffects": list[SideEffect],
        "sideEffectsComplete": bool,
        "raises": list[ExceptionInfo],
        "catches": list[ExceptionInfo],
        "builtinCalls": list[str],
        "dynamicSelfAccess": bool,
    },
    total=False,
)


class _AttributeAssignmentRequired(TypedDict):
    range: Range


class AttributeAssignment(_AttributeAssignmentRequired, total=False):
    method: str


class _AttributePropsRequired(TypedDict):
    scope: AttributeScope


class AttributeProps(_AttributePropsRequired, total=False):
    annotation: str
    default: str
    assignments: list[AttributeAssignment]
    outsideInit: bool
    owner: str


class _PropertyAccessorRequired(TypedDict):
    kind: AccessorKind


class PropertyAccessor(_PropertyAccessorRequired, total=False):
    signature: str
    range: Range


class PropertyProps(TypedDict, total=False):
    accessors: list[PropertyAccessor]


class _ExternalPropsRequired(TypedDict):
    group: ExternalGroup
    package: str


class ExternalProps(_ExternalPropsRequired, total=False):
    # A package node (id py:<package>) for calls and imports: the dotted names behind its edges.
    names: list[str]
    # An exception node (id py:<symbol>) for raises and catches edges: the class's dotted name.
    symbol: str


class _UnresolvedPropsRequired(TypedDict):
    reasonCode: UnresolvedReasonCode


class UnresolvedProps(_UnresolvedPropsRequired, total=False):
    expression: str
    # Required by the schema where the def of reasonCode has required keys (UnresolvedArgsByCode).
    args: UnresolvedArgs


class FlowNodeProps(TypedDict, total=False):
    exceptional: bool
    statements: int
    unreachable: bool
    earlyExit: bool
    removedLines: int


# "class", "try", "with", "return", ... are keywords, hence the functional syntax.
NodePropsByKind = TypedDict(
    "NodePropsByKind",
    {
        "package": PackageProps,
        "module": ModuleProps,
        "class": ClassProps,
        "function": FunctionProps,
        "method": FunctionProps,
        "attribute": AttributeProps,
        "property": PropertyProps,
        "parameter": NoProps,
        "variable": NoProps,
        "statement": NoProps,
        "query": NoProps,
        "subquery": NoProps,
        "cte": NoProps,
        "table": NoProps,
        "view": NoProps,
        "column": NoProps,
        "model": NoProps,
        "source": NoProps,
        "seed": NoProps,
        "snapshot": NoProps,
        "entry": FlowNodeProps,
        "exit": FlowNodeProps,
        "block": FlowNodeProps,
        "condition": FlowNodeProps,
        "loop": FlowNodeProps,
        "try": FlowNodeProps,
        "handler": FlowNodeProps,
        "finally": FlowNodeProps,
        "with": FlowNodeProps,
        "match": FlowNodeProps,
        "case": FlowNodeProps,
        "return": FlowNodeProps,
        "raise": FlowNodeProps,
        "break": FlowNodeProps,
        "continue": FlowNodeProps,
        "external": ExternalProps,
        "unresolved": UnresolvedProps,
    },
)

# The props of any node kind ($defs/NodeProps); the kind decides which one applies.
NodeProps = (
    PackageProps
    | ModuleProps
    | ClassProps
    | FunctionProps
    | AttributeProps
    | PropertyProps
    | NoProps
    | FlowNodeProps
    | ExternalProps
    | UnresolvedProps
)

# --- Edge props -------------------------------------------------------------------------------


class CallEdgeProps(TypedDict, total=False):
    # Absent for resolution steps 1 and 2 (local scopes, self/cls/super(), workspace imports).
    resolvedBy: ResolvedBy
    # Set by the language-server comparison on edges the engine found.
    languageServer: LanguageServerCheck


class AccessEdgeProps(TypedDict, total=False):
    mutation: MutationKind
    method: str


class FlowEdgeProps(TypedDict, total=False):
    branch: FlowBranch
    text: str
    exceptional: bool
    back: bool


class ImportCycle(TypedDict):
    index: int
    kind: CycleKind


class ImportEdgeProps(TypedDict, total=False):
    flags: list[ImportFlag]
    cycle: ImportCycle


class ExceptionEdgeProps(TypedDict, total=False):
    via: list[str]
    handled: bool


class EdgePropsByKind(TypedDict):
    calls: CallEdgeProps
    reads: AccessEdgeProps
    writes: AccessEdgeProps
    mutates: AccessEdgeProps
    inherits: NoProps
    overrides: NoProps
    imports: ImportEdgeProps
    depends_on: NoProps
    lineage: NoProps
    joins: NoProps
    raises: ExceptionEdgeProps
    catches: ExceptionEdgeProps
    flow: FlowEdgeProps


# The props of any edge kind ($defs/EdgeProps); the kind decides which one applies.
EdgeProps = (
    CallEdgeProps | AccessEdgeProps | NoProps | ImportEdgeProps | ExceptionEdgeProps | FlowEdgeProps
)

# --- Document parts ---------------------------------------------------------------------------


class ChangeDetail(TypedDict, total=False):
    formattingOnly: bool
    docstringOnly: bool
    importsReorderedOnly: bool
    membersReorderedOnly: bool
    changedDescendants: int
    renamedFrom: str


class _NodeRequired(TypedDict):
    id: str
    kind: NodeKind
    label: str


class Node(_NodeRequired, total=False):
    parent: str
    # From the first decorator to the last statement; cursor sync uses it.
    range: Range
    # The name of a definition: the navigation target.
    selectionRange: Range
    props: NodeProps
    change: ChangeStatus
    changeDetail: ChangeDetail
    attribution: Attribution
    # Required by the schema when kind is "unresolved", like props.reasonCode; see unresolved_node().
    reason: str


class _EdgeRequired(TypedDict):
    id: str
    kind: EdgeKind
    source: str
    target: str
    confidence: Confidence


class Edge(_EdgeRequired, total=False):
    evidence: list[Range]
    props: EdgeProps
    change: ChangeStatus


class _DiagnosticRequired(TypedDict):
    severity: Severity
    code: DiagnosticCode
    message: str


class Diagnostic(_DiagnosticRequired, total=False):
    # Required by the schema where the def of the code has required keys (DiagnosticArgsByCode).
    args: DiagnosticArgs
    # The file of a diagnostic about a whole file, such as file-too-large; otherwise range.file.
    file: str
    range: Range
    nodeId: str


class _MetaRequired(TypedDict):
    engineVersion: str
    durationMs: float


class Meta(_MetaRequired, total=False):
    baseRevision: str
    dialect: str
    # The engine reached its safety cap (node_cap()) or its edge budget and cut the graph.
    truncated: bool


class _GraphDocumentRequired(TypedDict):
    schemaVersion: Literal[2]
    view: ViewKind
    nodes: list[Node]
    edges: list[Edge]
    diagnostics: list[Diagnostic]
    meta: Meta


class GraphDocument(_GraphDocumentRequired, total=False):
    focus: str


# --- Other results ----------------------------------------------------------------------------


class LineSpan(TypedDict):
    start: int
    count: int


class Hunk(TypedDict):
    base: LineSpan
    working: LineSpan


class _ChangeSummaryRequired(TypedDict):
    schemaVersion: Literal[2]
    file: str
    module: str
    symbols: list[Node]
    hunks: list[Hunk]
    diagnostics: list[Diagnostic]
    meta: Meta


class ChangeSummary(_ChangeSummaryRequired, total=False):
    baseRevision: str


class IndexResult(TypedDict):
    schemaVersion: Literal[2]
    root: str
    files: int
    parsed: int
    reused: int
    diagnostics: list[Diagnostic]
    meta: Meta


# --- Constructors -----------------------------------------------------------------------------


def position(line: int, character: int) -> Position:
    """A zero-based position; ``character`` must already be in UTF-16 code units."""
    if line < 0 or character < 0:
        msg = f"positions are zero-based, got line {line}, character {character}"
        raise ValueError(msg)
    return {"line": line, "character": character}


def text_range(file: str, start: Position, end: Position, *, revision: str | None = None) -> Range:
    """A range in ``file``, the path exactly as the extension passed it to the engine.

    ``revision`` marks positions in that Git revision's text instead of the working text, for
    deleted nodes (ghosts) and deleted evidence.
    """
    if not file:
        msg = "a range needs a file path"
        raise ValueError(msg)
    if (end["line"], end["character"]) < (start["line"], start["character"]):
        msg = f"range end {end} lies before its start {start}"
        raise ValueError(msg)
    result: Range = {"file": file, "start": start, "end": end}
    if revision is not None:
        if not revision:
            msg = "a range revision must not be empty"
            raise ValueError(msg)
        result["revision"] = revision
    return result


def shorten(text: str, limit: int = MAX_LABEL, *, cut: bool = False) -> str:
    """``text`` with at most ``limit`` code points, ending in ELLIPSIS when it is longer; ``cut``
    says that ``text`` is already only the start of a longer text."""
    if cut or len(text) > limit:
        return text[: limit - 1].rstrip() + ELLIPSIS
    return text


def unresolved_node(
    node_id: str, label: str, reason: str, props: UnresolvedProps, *, parent: str | None = None
) -> Node:
    """A placeholder for a target the analysis cannot resolve (spec 5.3: never drop the edge).

    ``reason`` is the English fallback text; the UI localizes ``props["reasonCode"]`` with
    ``props["args"]``. The label, the expression and the args are cut at MAX_LABEL code points
    and the reason at MAX_REASON (shorten()).
    """
    if not reason:
        msg = "unresolved nodes must explain why (schema: reason is required)"
        raise ValueError(msg)
    short: UnresolvedProps = {"reasonCode": props["reasonCode"]}
    if "args" in props:
        args = {
            key: shorten(value) if isinstance(value, str) else value
            for key, value in props["args"].items()
        }
        short["args"] = cast("UnresolvedArgs", args)
    if "expression" in props:
        short["expression"] = shorten(props["expression"])
    node: Node = {
        "id": node_id,
        "kind": "unresolved",
        "label": shorten(label),
        "reason": shorten(reason, MAX_REASON),
        "props": short,
    }
    if parent is not None:
        node["parent"] = parent
    return node


def meta(*, duration_ms: float = 0.0, base_revision: str | None = None) -> Meta:
    """The meta block of every result: engine version, duration and the compared base.

    ``base_revision`` is set whenever the request compared, also when nothing changed.
    """
    result: Meta = {"engineVersion": ENGINE_VERSION, "durationMs": duration_ms}
    if base_revision is not None:
        if not base_revision:
            msg = "a base revision must not be empty"
            raise ValueError(msg)
        result["baseRevision"] = base_revision
    return result


def empty_document(view: ViewKind, *, duration_ms: float = 0.0) -> GraphDocument:
    """A document without nodes, e.g. for an empty file or as the start of an analysis."""
    return {
        "schemaVersion": 2,
        "view": view,
        "nodes": [],
        "edges": [],
        "diagnostics": [],
        "meta": meta(duration_ms=duration_ms),
    }


# --- The safety cap ---------------------------------------------------------------------------

# The views whose results the engine cuts at MAX_CHAIN_VIEW_NODES.
CHAIN_VIEWS: Final[frozenset[ViewKind]] = frozenset({"callGraph", "controlFlow"})


# The change statuses that a truncated compared document keeps first (truncate()).
_CHANGES: Final = frozenset({"added", "modified", "deleted"})


def node_cap(max_nodes: int | None, view: ViewKind) -> int:
    """The most nodes a result of ``view`` may have for ``hearback.graph.maxNodes`` (ADR 018):
    10 x maxNodes, at most MAX_RESULT_NODES, and at most MAX_CHAIN_VIEW_NODES for CHAIN_VIEWS."""
    limit = DEFAULT_MAX_NODES if max_nodes is None else max_nodes
    ceiling = MAX_CHAIN_VIEW_NODES if view in CHAIN_VIEWS else MAX_RESULT_NODES
    return min(_CAP_FACTOR * limit, ceiling)


def truncate(  # noqa: PLR0913 - the options of one cut
    document: GraphDocument,
    limit: int,
    *,
    keep: Sequence[str] = (),
    edge_limit: int | None = None,
    changes_first: bool = False,
    within: str | None = None,
) -> set[str]:
    """Cut ``document`` to at most ``limit`` nodes and ``edge_limit`` edges, set meta.truncated
    and add graph-truncated; return the ids of the nodes it removed.

    The nodes in ``keep`` stay first, then the others in document order; a node stays only with
    its parent, so the containment stays whole. With ``changes_first`` (a compared document), the
    added, modified and deleted nodes come before the unchanged ones that ``keep`` does not hold,
    in document order, and among edges of the same rank the changed ones come first: the ghosts,
    which a merge appends, would otherwise go last (ADR 016). The order is then the first node of
    ``keep`` (the focus), the changed nodes inside ``within`` (whose chain of parents reaches it:
    the members of the focus's card, its ghosts among them), the rest of ``keep``, then the other
    changed nodes and the rest. Edges and nodeIds of diagnostics that refer to a removed node go
    with it. Above ``edge_limit`` (EDGE_FACTOR x the node cap), the edges stay in the order of the
    first of their ends in that order (each id at its first place; the focus's edges first), then
    the others in document order.
    Props that list node ids are the caller's to clean up.
    """
    if changes_first:
        changed = [node["id"] for node in document["nodes"] if node.get("change") in _CHANGES]
        inside: list[str] = []
        if within is not None:
            parents = {node["id"]: node.get("parent") for node in document["nodes"]}
            inside = [node_id for node_id in changed if _reaches(node_id, within, parents)]
        keep = [*keep[:1], *inside, *keep[1:], *changed]
    # Each id once, at its first place: the edge ranking below counts places.
    keep = list(dict.fromkeys(keep))
    nodes = document["nodes"]
    removed: set[str] = set()
    cut_nodes = len(nodes) > limit
    if cut_nodes:
        removed = _cut_nodes(document, limit, keep)
    edges = document["edges"]
    cut_edges = edge_limit is not None and len(edges) > edge_limit
    if edge_limit is not None and cut_edges:
        # An edge ranks by the earlier of its ends in ``keep``, so the focus's edges come first;
        # an end outside ``keep`` ranks after every end in it.
        place = {node_id: position for position, node_id in enumerate(keep)}
        last = len(keep)

        def rank(i: int) -> tuple[int, bool, int]:
            edge = edges[i]
            ends = min(place.get(edge["source"], last), place.get(edge["target"], last))
            return ends, not (changes_first and edge.get("change") in _CHANGES), i

        chosen = set(sorted(range(len(edges)), key=rank)[:edge_limit])
        document["edges"] = [edge for i, edge in enumerate(edges) if i in chosen]
    if not cut_nodes and not cut_edges:
        return removed
    document["meta"]["truncated"] = True
    if cut_nodes or edge_limit is None:
        args: GraphTruncatedArgs = {"limit": limit}
        message = f"The graph was cut off at {limit} nodes."
    else:
        args = {"limit": limit, "edges": edge_limit}
        message = f"The graph was cut off at {edge_limit} edges, before it reached {limit} nodes."
    document["diagnostics"].append(
        {"severity": "warning", "code": "graph-truncated", "message": message, "args": args}
    )
    return removed


def _reaches(node_id: str, ancestor: str, parents: dict[str, str | None]) -> bool:
    """Whether ``ancestor`` is on the chain of parents of ``node_id`` (the node itself not)."""
    seen: set[str] = set()
    current = parents.get(node_id)
    while current is not None and current not in seen:
        if current == ancestor:
            return True
        seen.add(current)
        current = parents.get(current)
    return False


def _cut_nodes(document: GraphDocument, limit: int, keep: Sequence[str]) -> set[str]:
    nodes = document["nodes"]
    parents = {node["id"]: node.get("parent") for node in nodes}
    kept: set[str] = set()

    def admit(node_id: str) -> None:
        chain: list[str] = []
        current: str | None = node_id
        while current is not None and current not in kept and current in parents:
            chain.append(current)
            current = parents[current]
        if len(kept) + len(chain) <= limit:
            kept.update(chain)

    for node_id in (*keep, *parents):
        if len(kept) >= limit:
            break
        admit(node_id)
    removed = set(parents) - kept
    document["nodes"] = [node for node in nodes if node["id"] in kept]
    document["edges"] = [
        edge for edge in document["edges"] if edge["source"] in kept and edge["target"] in kept
    ]
    for diagnostic in document["diagnostics"]:
        if diagnostic.get("nodeId") in removed:
            del diagnostic["nodeId"]
    if document.get("focus") in removed:
        del document["focus"]
    return removed
