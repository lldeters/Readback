"""Control flow (python/controlFlow, WP08): one flowchart of one function (P1-074 to P1-080).

The request names the function by its symbol id, or else by a position: the innermost function,
method or property accessor around it. The result is a GraphDocument of view ``controlFlow``
whose focus is the entry node. Nothing runs: the flowchart comes from the tree of the function.

**Nodes.** One ``entry`` (labeled with the function's header, its selection range on the name),
one ``exit``, also when no path reaches it (a function that always raises or loops forever), and
the exceptional ``exit`` with ``props.exceptional``, which appears only when an edge reaches it.
Runs of simple statements merge into one ``block`` whose label shows the first statement and
``(+N)`` for the others (``props.statements`` counts them); the function's docstring is no
statement of the flowchart, because it does nothing when the function runs. Every compound
statement gets its node: ``condition`` (if, elif), ``loop`` (for, async for, while), ``try``
with a ``handler`` per except or except* clause and one ``finally`` node, ``with`` (``async
with``), whose nodes are the ``parent`` of everything in their body, and ``match`` with a
``case`` node per case. Every return, raise, break and continue gets its own node, so each
return and raise is a terminal of its own (D12). Nested functions and classes are simple
statements: their bodies are flowcharts of their own.

**Labels and ranges** come from the source as written, never from ``ast.unparse()``, so they are
equal on every Python version: a compound node shows its header without the colon (``for item in
items``, ``except TimeoutError as error``), a simple statement its text, each on one line, with
comments left out and at most MAX_LABEL characters. A node's range covers that text, from the
'@' of the first decorator for a definition (the entry's function, a nested def or class), so
that a cursor there selects it (D22). A known limit (Python 3.12 and later, PEP 701; the planned
limitation note, WP28): one_line() finds strings and comments by their quotes, so a ``#`` or a
line break inside a replacement field of an f-string that reuses its own quotes
(``f"{x["#"]}"``) can cut a label short. Ids, ranges and edges do not depend on it.

**Ids** are ``<function id>@<path>`` (symbols.flow_id()). The path names the node's place in the
function's statement tree: ``entry``, ``exit`` and ``exception`` for the synthetic nodes, and
``body/<i>`` for the i-th statement of the function, followed by the block of a compound
statement and the index in it: ``body/2/body/0``, ``body/2/orelse/1``, ``body/3/handler0/0``,
``body/3/finalbody/0``, ``body/4/case1/0``. The k-th ``elif`` of an if at ``P`` is ``P/elif<k>``,
so long elif chains keep short ids. Handler, finally and case nodes are ``P/handler<k>``,
``P/finalbody`` and ``P/case<k>``; a block node is named by its first statement. Edges are
``e:flow:<source>-><target>``, one per pair (ADR 013): when two flows share a pair, the edge
keeps the normal one before a back edge, a finallyThen edge and an exception edge, and
finallyThen edges list their jumps together.

**Edges** are of kind ``flow`` with FlowEdgeProps: ``true`` and ``false`` from conditions;
``loopNext``, ``loopDone`` (none for a while loop on a true constant) and ``loopElse`` (the else
block runs only on exhaustion; break skips it) from loops; ``back`` to the loop header at the end
of its body and from continue (a branched end keeps its branch, with ``back``); ``case`` with the
pattern and guard as text, and ``noMatch`` unless a case without a guard matches everything;
``exception`` with the exception type as text; ``finallyThen`` with the jump that entered the
finally block (return, break, continue or raise) as text. Normal edges are certain, exceptional
edges inferred.

**Exceptions.** A raise statement's exception runs to every handler of the enclosing try
statements that may catch it, up to the first that surely catches it, through finally blocks, or
out of the function to the exceptional exit. Handlers match by name: bare except and
``BaseException`` catch everything, and the same name surely catches its class. Beyond that only
known classes decide: builtin exception classes and the class statements of the module (bound
once), whose bases are followed by name. A handler surely catches a class known to derive from
its class; it never catches a class whose ancestors are all known and do not include its class,
so a builtin exception passes a class of the module. Everything else maybe matches: an imported
name or a module-level tuple or alias (``socket.timeout`` is ``TimeoutError``, a library class
may derive from ``BaseException`` only), a local variable, an expression. A bare raise re-raises
what its handler caught, an instance of its class or of a subclass, which a handler maybe
catches when its class may derive from the caught one (a class deriving from two unrelated
classes is not considered). Other statements may raise as well: calls, attribute and item
access, operators, imports, assertions, iteration and context managers may, names, constants and
plain assignments of them may not. Their exceptions are drawn only where the function handles
them, to the handlers that may catch them and into finally blocks; uncaught, they would lead
from nearly every node to the exceptional exit. A handler that nothing in its try body reaches
gets an edge from the try node, so it never looks unreachable. A context manager may swallow an
exception that leaves its body: then the with node gets an inferred exception edge to the code
after it, always for a known suppressor (``contextlib.suppress``, ``pytest.raises``, unittest's
``assertRaises``), for another manager only where that code would otherwise look unreachable. A
finally block runs once for every way into it: its end continues with each pending jump
(finallyThen), and with the normal flow if that entered it.

**Flags.** ``unreachable`` marks statement nodes that no path from the entry reaches, for example
code after a return or after ``while True`` without a break. ``earlyExit`` marks a return or raise
that leaves before the end of its function, and a break or continue that leaves before the end of
its loop body: one that is not the last statement of the function (loop body), counting a
statement as last when it is the last of an if, else, with, case, handler or finally block that is
last itself, of a try body without an else block, or of a loop's else block.

**Size.** The engine keeps at most 10 x ``maxNodes`` nodes, and at most 3,000, which ELK can still
lay out as a chain (graph.node_cap(); ADR 018): above that it keeps the entry, the first statement
nodes in source order and the exits, sets ``meta.truncated`` and reports graph-truncated; the
exceptional exit stays only when a kept edge reaches it. Exception edges fan out from every node
that may raise to every handler that may catch, so the builder also stops adding nodes once the
edges exceed EDGE_FACTOR times the node cap; the flowchart then holds the nodes built so far, with
the edges between them, and is reported as truncated at that many nodes. Every node built before
the stop has all the edges that lead into it, so its flags hold. The webview collapses graphs
above ``maxNodes`` itself.

**Comparison** with ``params.base`` (WP10, ADR 016). The flowchart of the base version is built the
same way, and the statements of both align with difflib: each piece of code a node draws (the
statements of a block node, a compound statement's header, a handler, a case) is a position-free
digest, and a node is unchanged when all its pieces align with equal ones, added when none has a
counterpart, and modified otherwise. Base statements that were deleted leave no node; the node after
them gets FlowNodeProps.removedLines, the number of base lines they had (the exit when they ended
the function). An edge is added unless the base has the same flow between the counterparts of its
ends; a flow of the base that no edge stands for comes back deleted between the nodes that
correspond to its ends, when both still exist (a removed break leaves its flow to the return
deleted). A node whose pieces all align with equal ones is still modified when one of them comes
from a base node that another block holds and both blocks exist in both versions (owner decision of
2026-12-16, ADR 016; moved()). The block that holds a node is the statement list it sits in, named
by the node that opens it (the function for its body, a compound statement for its body and else
block, a handler, case or finally node for its own; an elif is the only statement of the else block
of the link before it, _block()), and moved() compares two blocks through the counterpart of that
node. So a statement moved across the end of a block shows although it keeps its pieces and its
flows, such as a return moved into the ``with`` block before it or to the end of a finally block,
and so can a move that changes nothing a run does. Code wrapped in a new block or taken out of a
removed one stays unchanged beside the added or deleted compound node; where difflib pairs equal
headers one level off (a new try in nested try statements), the outermost header is added or deleted
instead, and the code beside the wrapped code in the statement around it can be modified. An else
block has no node that could show it added or removed, so it exists wherever its if, elif, for,
while or try statement does, with or without statements (owner decision of 2026-12-17, _blocks()):
code moved into or out of an ``else:`` that only one version writes, as by the refactor of an else
or elif after a return, is modified, unless it passes the finally block of a try, where difflib may
insert and delete it instead. A compound header that difflib pairs with a removed one of another
kind is modified and keeps the removed one's blocks, its else block only where both kinds may have
one. A function that only the base has (a ghost, named by params.symbol) is drawn from the base
version with every node and edge deleted and ranges in the base revision; one that only the working
version has is added throughout. A renamed function (ADR 016: the change detection paired it with a
base function of another name, the parent's rename followed) is compared with its old version, and
its entry carries ChangeDetail.renamedFrom, the base id of the function, as the function's node does
in the call graph and the class anatomy (owner decision D-M5-1), whatever the entry's own status:
modified when its header names the new name, unchanged for a method that only its class's rename
moved.
"""

from __future__ import annotations

import ast
import builtins
import re
import sys
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Final, Literal, cast

from hearback_engine import graph
from hearback_engine.graph import (
    ChangeStatus,
    Diagnostic,
    Edge,
    FlowBranch,
    FlowEdgeProps,
    FlowNodeProps,
    GraphDocument,
    Node,
    NodeKind,
    Range,
    text_range,
)
from hearback_engine.python_analysis import changes
from hearback_engine.python_analysis.modules import Module, SourceRoots, strip_suffix
from hearback_engine.python_analysis.symbols import (
    DEFINITION_TYPES,
    FUNCTION_TYPES,
    LABEL_WINDOW,
    TRY_TYPES,
    FunctionNode,
    ScopeNames,
    Symbol,
    SymbolTable,
    bound_names,
    child_nodes,
    definition_start,
    dotted,
    edge_id,
    flow_id,
    name_range,
)

if TYPE_CHECKING:
    from collections.abc import Callable

    from hearback_engine.analysis import Job
    from hearback_engine.protocol import ControlFlowParams, TextPosition
    from hearback_engine.python_analysis.positions import LineIndex, Located

# The builder stops at graph.EDGE_FACTOR times as many edges as the node cap: exception edges fan
# out from every node that may raise to every handler that may catch, and a long try body with
# many handlers would otherwise make a graph of millions of edges below the node cap.
EDGE_FACTOR: Final = graph.EDGE_FACTOR
# The longest label is graph.MAX_LABEL code points; longer ones end in an ellipsis. Only the
# first symbols.LABEL_WINDOW code points of a statement are read for its label.
MAX_LABEL: Final = graph.MAX_LABEL
# A cancelled request stops after at most this many new nodes.
CHECKPOINT_NODES: Final = 256

ENTRY: Final = "entry"
EXIT: Final = "exit"
EXCEPTION_EXIT: Final = "exception"
EXIT_LABEL: Final = "exit"
EXCEPTION_EXIT_LABEL: Final = "exceptional exit"

FunctionKind = Literal["function", "method", "property"]
FUNCTION_KINDS: Final[tuple[FunctionKind, ...]] = ("function", "method", "property")
Jump = Literal["return", "break", "continue", "raise"]
# The order in which a finally block's end continues with its pending jumps, and in which a merged
# finallyThen edge lists them.
JUMPS: Final[tuple[Jump, ...]] = ("return", "break", "continue", "raise")
Verdict = Literal["never", "may", "sure"]

if sys.version_info >= (3, 11):
    TryNode = ast.Try | ast.TryStar
else:
    TryNode = ast.Try

_COMPOUND: Final = (
    ast.If,
    ast.For,
    ast.AsyncFor,
    ast.While,
    *TRY_TYPES,
    ast.With,
    ast.AsyncWith,
    ast.Match,
    ast.Return,
    ast.Raise,
    ast.Break,
    ast.Continue,
)
_SAFE_STATEMENTS: Final = (ast.Pass, ast.Global, ast.Nonlocal)
_TYPE_ALIAS: Final = getattr(ast, "TypeAlias", None)  # 3.12 and later; its value is lazy
_CONTAINERS: Final = (ast.Tuple, ast.List, ast.Set)
_LITERALS: Final = (ast.Constant, ast.Tuple, ast.List, ast.Set, ast.Dict)
# Context managers known to swallow exceptions, by dotted name, and unittest's by method name.
_SUPPRESSORS: Final = frozenset({"contextlib.suppress", "suppress", "pytest.raises", "raises"})
_ASSERT_RAISES: Final = frozenset({"assertRaises", "assertRaisesRegex"})

# A line break in code outside strings, a line continuation included.
_CODE_BREAK: Final = re.compile(r"\\?(?:\r\n|\r|\n)")
_BLANKS: Final = " \t\f"
_STRING_BREAK: Final = re.compile(r"(?:\r\n|\r|\n)[ \t\f]*")
_SPECIAL: Final = re.compile(r"'''|\"\"\"|['\"#]")
_JOIN: Final = "\0"  # cannot occur in a parsed text
_OPENING: Final = "([{"
_CLOSING: Final = ")]}"


def analyze(params: ControlFlowParams, job: Job) -> GraphDocument:
    """The flowchart of the function that ``params`` names (python/controlFlow)."""
    source = params["source"]
    path = source["file"]
    root = params["workspace"]["root"] if "workspace" in params else None
    symbol_id = params.get("symbol")
    position = params.get("position")
    if symbol_id is not None:  # the call graph's id of a file that imports cannot reach
        symbol_id = strip_suffix(symbol_id, path, root)
    document = graph.empty_document("controlFlow")
    parsed = job.workspace(source=source, root=root).load(path)
    roots = SourceRoots(root)
    options = params.get("options", {})
    cap = graph.node_cap(options.get("maxNodes"), "controlFlow")
    base = params.get("base")
    old_module = None
    if base is not None and base["text"] is not None:
        base_path = base.get("file", path)
        old_source = job.sources.load(base_path, base["text"])
        old_module = Module(roots.module_name(base_path), old_source, root=root)
    module = None if parsed is None else Module(roots.module_name(path), parsed, root=root)
    found = None if module is None else find_function(module.symbols, symbol_id, position)
    if parsed is not None and parsed.tree is None:
        document["diagnostics"] = parsed.diagnostics()
    elif module is not None and found is not None:
        flow = _Builder(module, *found, job, edge_budget=EDGE_FACTOR * cap).build()
        document["nodes"], document["edges"] = flow.nodes, flow.edges
        document["focus"] = flow.entry
        if base is not None:
            comparison = changes.compare_modules(module, old_module)
            _compare(
                document,
                comparison,
                found,
                old_module=old_module,
                job=job,
                cap=cap,
                revision=base["revision"],
            )
        _cap(document, flow, cap)
    elif base is not None and symbol_id is not None and old_module is not None:
        comparison = changes.compare_modules(module, old_module)
        found_ghost = _ghost(
            document,
            comparison,
            symbol_id,
            old_module=old_module,
            job=job,
            revision=base["revision"],
            cap=cap,
        )
        if not found_ghost:
            document["diagnostics"].append(_not_found(path, params.get("symbol"), position))
    elif parsed is not None:
        document["diagnostics"].append(_not_found(path, params.get("symbol"), position))
    if base is not None:
        if old_module is not None and old_module.source.tree is None:
            document["diagnostics"].extend(old_module.source.diagnostics(revision=base["revision"]))
        document["meta"] = graph.meta(base_revision=base["revision"])
    document["meta"]["durationMs"] = job.elapsed_ms()
    return document


# --- The comparison with a base (WP10) ------------------------------------------------------------

# The fields of compound statements that hold blocks of statements: a header leaves them out.
_BLOCKS: Final = frozenset({"body", "orelse", "handlers", "finalbody", "cases"})


# The statements that may have an else block: if (and elif), for, async for, while and try.
_ELSE_HOLDERS: Final = (ast.If, ast.For, ast.AsyncFor, ast.While, *TRY_TYPES)


@dataclass(frozen=True, slots=True)
class _Unit:
    """One piece of code a node draws: the node's path, a position-free digest and the lines it
    spans (first, last, 1-based). ``orelse`` marks the header of a statement that may have an else
    block (_ELSE_HOLDERS), whether it writes one or not."""

    path: str
    digest: str
    lines: tuple[int, int]
    orelse: bool = False


def units(function: FunctionNode) -> list[_Unit]:
    """The pieces of code of a function's flowchart in source order, each with the path of the
    node that draws it, following the builder's paths: every statement of a block, the header of
    each compound statement, each handler, case and finally keyword, and each jump."""
    body = function.body
    first = 1 if body and _docstring(body[0]) else 0
    found: list[_Unit] = []
    # (statements, path of the block, first index) or a finished unit, in source order.
    stack: list[tuple[list[ast.stmt], str, int] | _Unit] = [(body, "body", first)]
    while stack:
        item = stack.pop()
        if isinstance(item, _Unit):
            found.append(item)
            continue
        statements, path, index = item
        pending: list[tuple[list[ast.stmt], str, int] | _Unit] = []
        while index < len(statements):
            statement = statements[index]
            if not isinstance(statement, _COMPOUND):
                start = index
                while index < len(statements) and not isinstance(statements[index], _COMPOUND):
                    pending.append(_unit(f"{path}/{start}", statements[index]))
                    index += 1
                continue
            pending.extend(_compound_units(statement, f"{path}/{index}"))
            index += 1
        stack.extend(reversed(pending))
    return found


def _unit(path: str, node: ast.stmt, *, skip: frozenset[str] = frozenset()) -> _Unit:
    """A statement, or with ``skip`` the header of a compound statement (its first line)."""
    last = node.end_lineno if not skip and node.end_lineno is not None else node.lineno
    digest = changes.node_digest(node, skip=skip)
    return _Unit(path, digest, (node.lineno, last), isinstance(node, _ELSE_HOLDERS))


def _compound_units(
    statement: ast.stmt, path: str
) -> list[tuple[list[ast.stmt], str, int] | _Unit]:
    """The header of a compound statement at ``path``, then its blocks, in source order."""
    found: list[tuple[list[ast.stmt], str, int] | _Unit] = []
    if isinstance(statement, ast.If):
        current: ast.If = statement
        node_path, link = path, 0
        while True:
            found.append(_unit(node_path, current, skip=_BLOCKS))
            found.append((current.body, f"{node_path}/body", 0))
            orelse = current.orelse
            if len(orelse) == 1 and isinstance(orelse[0], ast.If):
                link += 1
                current, node_path = orelse[0], f"{path}/elif{link}"
                continue
            if orelse:
                found.append((orelse, f"{node_path}/orelse", 0))
            return found
    if isinstance(statement, (ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith)):
        found.append(_unit(path, statement, skip=_BLOCKS))
        found.append((statement.body, f"{path}/body", 0))
        orelse = getattr(statement, "orelse", [])
        if orelse:
            found.append((orelse, f"{path}/orelse", 0))
        return found
    if isinstance(statement, TRY_TYPES):
        found.append(_unit(path, statement, skip=_BLOCKS))
        found.append((statement.body, f"{path}/body", 0))
        for index, handler in enumerate(statement.handlers):
            handler_path = f"{path}/handler{index}"
            digest = changes.node_digest(handler, skip=frozenset({"body"}))
            found.append(_Unit(handler_path, digest, (handler.lineno, handler.lineno)))
            found.append((handler.body, handler_path, 0))
        if statement.orelse:
            found.append((statement.orelse, f"{path}/orelse", 0))
        if statement.finalbody:
            line = statement.finalbody[0].lineno
            found.append(_Unit(f"{path}/finalbody", "finally", (line, line)))
            found.append((statement.finalbody, f"{path}/finalbody", 0))
        return found
    if isinstance(statement, ast.Match):
        found.append(_unit(path, statement, skip=_BLOCKS))
        for index, case in enumerate(statement.cases):
            case_path = f"{path}/case{index}"
            digest = changes.node_digest(case, skip=frozenset({"body"}))
            line = case.pattern.lineno
            found.append(_Unit(case_path, digest, (line, line)))
            found.append((case.body, case_path, 0))
        return found
    found.append(_unit(path, statement))  # return, raise, break, continue
    return found


def _header(function: FunctionNode) -> str:
    """The digest of a function's header: its decorators, name, parameters and annotations."""
    return changes.node_digest(function, skip=frozenset({"body"}))


def _compare(  # noqa: PLR0913 - the parts of one comparison
    document: GraphDocument,
    comparison: changes.FileChanges,
    found: tuple[Symbol, FunctionNode],
    *,
    old_module: Module | None,
    job: Job,
    cap: int,
    revision: str,
) -> None:
    """Statuses for the flowchart of a function of the working version (see the module text)."""
    symbol, function = found
    change = comparison.change_of(symbol.id) if comparison.comparable else None
    if change is None:
        return
    status, detail = change
    renamed = detail.get("renamedFrom")
    if renamed is not None:
        # The entry stands for the function: the base id it was renamed from (D-M5-1).
        for node in document["nodes"]:
            if node["id"] == document.get("focus"):
                node["changeDetail"] = {"renamedFrom": renamed}
    old = None
    if old_module is not None and (status != "added" or renamed is not None):
        old = find_function(old_module.symbols, comparison.base_id(symbol.id), None)
    if old_module is None or old is None:
        for node in document["nodes"]:
            node["change"] = "added"
        for edge in document["edges"]:
            edge["change"] = "added"
        return
    job.checkpoint()
    old_flow = _Builder(old_module, *old, job, edge_budget=EDGE_FACTOR * cap).build()
    alignment = _Alignment(units(function), units(old[1]), job.checkpoint)
    alignment.counterpart[ENTRY] = ENTRY
    alignment.counterpart[EXIT] = EXIT
    alignment.counterpart[EXCEPTION_EXIT] = EXCEPTION_EXIT
    statuses = _mark_nodes(
        document, symbol.id, alignment, same_header=_header(function) == _header(old[1])
    )
    _mark_edges(document, (symbol.id, old[0].id), alignment, statuses, old_flow, revision=revision)


class _Alignment:
    """How the pieces of code of two versions of a function align (difflib): the opcodes each
    node's pieces took part in, the base node that each node corresponds to, the base nodes its
    pieces come from, and the base lines deleted before each node."""

    def __init__(
        self, new: list[_Unit], old: list[_Unit], checkpoint: Callable[[], None] | None = None
    ) -> None:
        self.tags: dict[str, set[str]] = {}
        self.counterpart: dict[str, str] = {}
        self.bases: dict[str, set[str]] = {}
        # The working nodes that correspond to each base node, in source order.
        self.working_of: dict[str, list[str]] = {}
        self.removed: dict[str, set[int]] = {}
        self.blocks = (_blocks(new), _blocks(old))
        old_digests = [unit.digest for unit in old]
        found = changes.opcodes(old_digests, [unit.digest for unit in new], checkpoint)
        for tag, i1, i2, j1, j2 in found:
            for offset, unit in enumerate(new[j1:j2]):
                self.tags.setdefault(unit.path, set()).add(tag)
                if tag in ("equal", "replace") and i1 + offset < i2:
                    base = old[i1 + offset].path
                    self.counterpart.setdefault(unit.path, base)
                    self.bases.setdefault(unit.path, set()).add(base)
                    nodes = self.working_of.setdefault(base, [])
                    if unit.path not in nodes:
                        nodes.append(unit.path)
            if tag == "delete":
                at = new[j1].path if j1 < len(new) else EXIT
                lines = self.removed.setdefault(at, set())
                for unit in old[i1:i2]:
                    lines.update(range(unit.lines[0], unit.lines[1] + 1))

    def status(self, path: str) -> ChangeStatus:
        found = self.tags.get(path, {"insert"})
        if found == {"equal"}:
            return "modified" if self.moved(path) else "unchanged"
        return "added" if found == {"insert"} else "modified"

    def moved(self, path: str) -> bool:
        """Whether a piece of the node at ``path`` comes from a base node that another block
        holds, where both blocks exist in both versions (owner decision of 2026-12-16, ADR 016):
        code wrapped in a new block or taken out of a removed one has not moved. An else block
        exists wherever its statement does (owner decision of 2026-12-17, _blocks())."""
        new_blocks, old_blocks = self.blocks
        here = _block(path)
        if here is None:
            return False
        opener, name = here
        # The working block in base terms: its opener's counterpart, '' for the function.
        block = (self.counterpart.get(opener) if opener else "", name)
        if block not in old_blocks:
            return False
        for base in self.bases.get(path, set()):
            there = _block(base)
            if there is None or there == block:
                continue
            # The base block in working terms, through its opener's working nodes.
            openers = self.working_of.get(there[0], []) if there[0] else [""]
            if any((working, there[1]) in new_blocks for working in openers):
                return True
        return False


def _block(path: str) -> tuple[str, str] | None:
    """The statement list that holds the node at ``path``: the path of the node that opens it
    and the list's name. That is the compound statement with ``body`` or ``orelse`` (the
    function, '', for its own body), or the handler, case or finally node with ''. An elif is the
    only statement of the else block of the link before it. None for a node that no statement
    list holds: the entry, the exits and a handler, case or finally node."""
    head, _, index = path.rpartition("/")
    if index.startswith("elif") and index[4:].isdigit():
        link = int(index[4:])
        return (head if link == 1 else f"{head}/elif{link - 1}", "orelse")
    if not index.isdigit():
        return None
    opener, _, name = head.rpartition("/")
    return (opener, name) if name in ("body", "orelse") else (head, "")


def _blocks(found: list[_Unit]) -> set[tuple[str, str]]:
    """The blocks of a version of a function: those that hold its pieces, and the else block of
    each if, elif, for, while and try statement, which exists with or without statements (owner
    decision of 2026-12-17, ADR 016), as it has no node that could show it added or removed."""
    blocks = {block for unit in found if (block := _block(unit.path)) is not None}
    blocks.update((unit.path, "orelse") for unit in found if unit.orelse)
    return blocks


def _mark_nodes(
    document: GraphDocument, function_id: str, alignment: _Alignment, *, same_header: bool
) -> dict[str, ChangeStatus]:
    statuses: dict[str, ChangeStatus] = {}
    for node in document["nodes"]:
        path = node["id"].removeprefix(f"{function_id}@")
        status: ChangeStatus
        if path == ENTRY:
            status = "unchanged" if same_header else "modified"
        elif path in (EXIT, EXCEPTION_EXIT):
            status = "unchanged"
        else:
            status = alignment.status(path)
        node["change"] = statuses[node["id"]] = status
        if path in alignment.removed:
            props = cast("FlowNodeProps", node.setdefault("props", {}))
            props["removedLines"] = len(alignment.removed[path])
    return statuses


def _mark_edges(  # noqa: PLR0913 - the parts of one comparison
    document: GraphDocument,
    ids: tuple[str, str],
    alignment: _Alignment,
    statuses: dict[str, ChangeStatus],
    old_flow: Flow,
    *,
    revision: str | None,
) -> None:
    """An edge is added unless the base has a flow between the counterparts of its ends;
    modified when that flow differs. A flow of the base between two nodes that both still exist
    (_deleted_edges()) comes back deleted."""
    new_id, old_id = ids
    old_edges = {(edge["source"], edge["target"]): edge for edge in old_flow.edges}
    matched: set[tuple[str, str]] = set()
    for edge in document["edges"]:
        source, target = edge["source"], edge["target"]
        ends = [
            alignment.counterpart.get(end.removeprefix(f"{new_id}@")) for end in (source, target)
        ]
        old = None
        if "added" not in (statuses.get(source), statuses.get(target)) and None not in ends:
            key = (flow_id(old_id, ends[0] or ""), flow_id(old_id, ends[1] or ""))
            old = old_edges.get(key)
            if old is not None:
                matched.add(key)
        if old is None:
            edge["change"] = "added"
        else:
            edge["change"] = (
                "unchanged" if _flow_content(edge) == _flow_content(old) else "modified"
            )
    unmatched = [edge for key, edge in old_edges.items() if key not in matched]
    document["edges"].extend(_deleted_edges(document, ids, alignment, unmatched, revision))


def _deleted_edges(
    document: GraphDocument,
    ids: tuple[str, str],
    alignment: _Alignment,
    unmatched: list[Edge],
    revision: str | None,
) -> list[Edge]:
    """The flows of the base that no working edge stands for and whose two ends still exist
    (a statement or jump between them was removed): each between the working nodes that
    correspond to its ends, the last one for its source and the first for its target, unless the
    working version has a flow there, deleted, with its evidence in the base revision. A flow
    from or to a node whose code was deleted leaves with that code."""
    new_id, old_id = ids
    present = {(edge["source"], edge["target"]) for edge in document["edges"]}
    nodes = {node["id"] for node in document["nodes"]}
    found: list[Edge] = []
    for old in unmatched:
        ends = [old["source"].removeprefix(f"{old_id}@"), old["target"].removeprefix(f"{old_id}@")]
        sources = alignment.working_of.get(ends[0], [ends[0]] if ends[0] in _FIXED else [])
        targets = alignment.working_of.get(ends[1], [ends[1]] if ends[1] in _FIXED else [])
        if not sources or not targets:
            continue
        source, target = flow_id(new_id, sources[-1]), flow_id(new_id, targets[0])
        if (source, target) in present or source not in nodes or target not in nodes:
            continue
        if source == target and old["source"] != old["target"]:
            continue
        edge = cast("Edge", {**old, "source": source, "target": target})
        edge["id"] = edge_id("flow", source, target)
        if "evidence" in old and revision is not None:
            edge["evidence"] = [changes.in_revision(where, revision) for where in old["evidence"]]
        edge["change"] = "deleted"
        present.add((source, target))
        found.append(edge)
    return found


# The nodes that every flowchart has, which correspond to themselves.
_FIXED: Final = frozenset({ENTRY, EXIT, EXCEPTION_EXIT})


def _flow_content(edge: Edge) -> object:
    """What a flow edge says, without the source text it quotes (an exception type, a pattern),
    which formatting changes."""
    props = cast("dict[str, object]", edge.get("props", {}))
    kept = {key: value for key, value in props.items() if key != "text"}
    return edge["confidence"], kept


def _ghost(  # noqa: PLR0913 - the parts of one comparison
    document: GraphDocument,
    comparison: changes.FileChanges,
    symbol_id: str,
    *,
    old_module: Module,
    job: Job,
    revision: str,
    cap: int,
) -> bool:
    """The flowchart of a function that only the base version has: every node and edge deleted,
    with ranges in the base revision. False when the base has no such function either."""
    plain = comparison.base_id(symbol_id)
    if comparison.remap(plain) in comparison.renamed:
        return False  # renamed: the working version has it under its new id
    old = find_function(old_module.symbols, plain, None)
    if old is None:
        return False
    flow = _Builder(old_module, *old, job, edge_budget=EDGE_FACTOR * cap).build()
    mapped_id = comparison.remap(old[0].id)
    prefix = f"{old[0].id}@"

    def moved(node_id: str) -> str:
        return f"{mapped_id}@{node_id.removeprefix(prefix)}"

    for node in flow.nodes:
        node["id"] = moved(node["id"])
        if "parent" in node:
            node["parent"] = moved(node["parent"])
        where = node.get("range")
        if where is not None:
            node["range"] = changes.in_revision(where, revision)
        selection = node.get("selectionRange")
        if selection is not None:
            node["selectionRange"] = changes.in_revision(selection, revision)
        node["change"] = "deleted"
    for edge in flow.edges:
        edge["source"], edge["target"] = moved(edge["source"]), moved(edge["target"])
        edge["id"] = edge_id("flow", edge["source"], edge["target"])
        edge["change"] = "deleted"
    document["nodes"], document["edges"] = flow.nodes, flow.edges
    document["focus"] = moved(flow.entry)
    _cap(
        document, replace(flow, entry=moved(flow.entry), exits=[moved(e) for e in flow.exits]), cap
    )
    return True


def find_function(
    table: SymbolTable, symbol_id: str | None, position: TextPosition | None
) -> tuple[Symbol, FunctionNode] | None:
    """The function to draw: the one ``symbol_id`` names (it wins), or else the innermost
    function, method or property around ``position``. For a property, the accessor around the
    position, or its getter; for an overloaded function, its implementation."""
    symbol: Symbol | None
    if symbol_id is not None:
        symbol = table.get(symbol_id)
        part = None
    elif position is not None:
        line, character = position["line"], position["character"]
        symbol = table.innermost(line, character, kinds=FUNCTION_KINDS)
        part = (
            None if symbol is None or symbol.kind != "property" else symbol.part_at(line, character)
        )
    else:
        return None
    if symbol is None or symbol.kind not in FUNCTION_KINDS:
        return None
    node = part.node if part is not None else symbol.node
    return (symbol, node) if isinstance(node, FUNCTION_TYPES) else None


def _not_found(file: str, symbol: str | None, position: TextPosition | None) -> Diagnostic:
    if symbol is not None:
        return {
            "severity": "warning",
            "code": "symbol-not-found",
            "message": f"The file has no function or method with the id {symbol}.",
            "args": {"symbol": symbol},
        }
    diagnostic: Diagnostic = {
        "severity": "warning",
        "code": "symbol-not-found",
        "message": "There is no function or method at this position.",
    }
    if position is not None:
        point = graph.position(position["line"], position["character"])
        diagnostic["range"] = text_range(file, point, point)
    return diagnostic


def _cap(document: GraphDocument, flow: Flow, cap: int) -> None:
    """Cut the flowchart to at most ``cap`` nodes (ADR 018): the entry and the exits stay, then
    the statement nodes in source order. A flowchart that reached the edge budget was cut while
    it was built. An exceptional exit that no kept edge reaches goes, as when nothing raises."""
    if len(flow.nodes) > cap:
        graph.truncate(document, cap, keep=[flow.entry, *flow.exits])
        unreached = set(flow.exits[1:]) - {edge["target"] for edge in document["edges"]}
        document["nodes"] = [node for node in document["nodes"] if node["id"] not in unreached]
    elif flow.cut:
        _report_truncated(document, cap, EDGE_FACTOR * cap)


def _report_truncated(document: GraphDocument, limit: int, edges: int) -> None:
    """graph-truncated for a flowchart that the edge budget stopped before the node cap: args
    name the node cap and the budget, so the text does not pass the nodes built for a setting."""
    document["meta"]["truncated"] = True
    document["diagnostics"].append(
        {
            "severity": "warning",
            "code": "graph-truncated",
            "message": f"The graph was cut off at {edges} edges, before it reached {limit} nodes.",
            "args": {"limit": limit, "edges": edges},
        }
    )


# --- The builder ----------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Flow:
    """A built flowchart: its nodes in source order, its edges, the ids of its entry and exits
    (the exit, then the exceptional exit if an edge reaches it), and whether the builder stopped
    at the edge budget (it then holds the nodes built so far)."""

    nodes: list[Node]
    edges: list[Edge]
    entry: str
    exits: list[str]
    cut: bool


class _Cut(Exception):
    """The builder reached its edge budget."""


@dataclass(frozen=True, slots=True)
class _End:
    """A flow that waits for its target: the statement after a block, a loop's exhaustion, ..."""

    source: str
    branch: FlowBranch | None = None
    text: str | None = None
    exceptional: bool = False
    back: bool = False
    # Drawn only when it reaches code that nothing else reaches (see _reach()).
    weak: bool = False


@dataclass(frozen=True, slots=True)
class _Tail:
    """Whether a block is the last code of its function (``function``) or of its innermost loop
    body (``loop``): a return or break there is no early exit."""

    function: bool
    loop: bool


@dataclass(frozen=True, slots=True)
class _Raised:
    """An exception on its way: the dotted names of its possible classes (None: unknown), the
    text its edges show, whether a raise statement raised it, and whether it may also be of a
    subclass of those classes (a bare raise re-raises what its handler caught)."""

    names: tuple[str | None, ...]
    text: str | None
    explicit: bool
    subclasses: bool = False


_IMPLICIT: Final = _Raised((None,), None, explicit=False)


@dataclass(frozen=True, slots=True)
class _Class:
    """What the module tells about the class that a name in a raise statement or an except
    clause refers to. ``builtin``: a builtin exception class; ``defined``: a class statement of
    the module, with ``builtins`` and ``classes`` its known ancestors (itself included) and
    ``complete`` set when every ancestor is known; neither: an unknown value. ``name`` is the
    dotted name of a module-level, imported or builtin name, for which the same name means the
    same class; None for a local variable or another expression."""

    name: str | None
    builtin: type[BaseException] | None = None
    defined: bool = False
    builtins: frozenset[type[BaseException]] = frozenset()
    classes: frozenset[str] = frozenset()
    complete: bool = False


_UNKNOWN_CLASS: Final = _Class(None)


@dataclass(eq=False)
class _Handler:
    path: str
    id: str
    label: str
    range: Range
    # The dotted names of the classes it catches; None for any other expression.
    types: tuple[str | None, ...]
    # The source text of its type expression; None for a bare except.
    text: str | None
    star: bool

    @property
    def bare(self) -> bool:
        return self.text is None


@dataclass(eq=False)
class _Loop:
    header: str
    breaks: list[_End] = field(default_factory=list)


@dataclass(eq=False)
class _Try:
    handlers: list[_Handler]
    finally_id: str | None
    # The part of the statement being built; its finally block is built after the frame is gone.
    part: Literal["body", "handler", "orelse"] = "body"
    # The handler whose body is being built, for a bare raise in it.
    handler: _Handler | None = None
    # The jumps that entered the finally block, and the exceptions among them.
    jumps: set[Jump] = field(default_factory=set)
    raised: list[_Raised] = field(default_factory=list)


@dataclass(eq=False)
class _With:
    id: str
    # Whether an exception leaves its body, which the context manager may swallow.
    raises: bool = False


_Frame = _Loop | _Try | _With

# When flows share a pair, the edge keeps normal flow before a back edge, a finallyThen edge and
# an exception edge (ADR 013: one edge per pair).
_NORMAL_RANK: Final = 0
_FINALLY_RANK: Final = 2
_RANKS: Final[dict[FlowBranch | None, int]] = {
    "back": 1,
    "finallyThen": _FINALLY_RANK,
    "exception": 3,
}


@dataclass(slots=True)
class _Flow:
    """The props of one edge while the flowchart grows; flows of one pair merge into it."""

    branch: FlowBranch | None
    texts: list[str]
    exceptional: bool
    back: bool

    @property
    def rank(self) -> int:
        """Which flow an edge keeps when several share its pair: the lowest rank."""
        return _RANKS.get(self.branch, _NORMAL_RANK)


class _Builder:
    def __init__(
        self, module: Module, symbol: Symbol, function: FunctionNode, job: Job, *, edge_budget: int
    ) -> None:
        self.file = module.file
        self.lines: LineIndex = module.source.lines
        self.text = self.lines.text  # without a byte order mark, like the offsets
        self.symbol = symbol
        self.function = function
        self.job = job
        self.locals: ScopeNames = module.names(function)
        self.globals = module.names(module.tree).bound
        self.tree = module.tree
        self._defined: dict[str, ast.ClassDef] | None = None  # module_classes(), on first use
        self._classes: dict[str | None, _Class] = {}
        self.frames: list[_Frame] = []
        self.nodes: dict[str, Node] = {}
        self.props: dict[str, FlowNodeProps] = {}
        self.edges: dict[tuple[str, str], _Flow] = {}
        # The flows of weak ends, by pair; _reach() draws those that reach code nothing else does.
        self.weak: dict[tuple[str, str], _Flow] = {}
        self.targets: set[str] = set()
        self.exit = flow_id(symbol.id, EXIT)
        self.exception_exit = flow_id(symbol.id, EXCEPTION_EXIT)
        # No statement node is added once the edges exceed the budget; cut is set then.
        self.edge_budget = edge_budget
        self.cut = False

    def build(self) -> Flow:
        function = self.function
        start = self._start(function)
        end = self._header_end(start, self._def_anchor(function))
        entry = self._node("entry", ENTRY, self._label(start, end), self._from(function, end))
        self.nodes[entry]["selectionRange"] = name_range(self.file, self.lines, function)
        body = function.body
        first = 1 if body and _docstring(body[0]) else 0
        try:
            ends = self._statements(
                body, "body", [_End(entry)], _Tail(function=True, loop=False), first
            )
            self._connect(ends, self.exit)
        except _Cut:
            # Every node built so far has the edges that lead into it, so its flags hold.
            self.cut = True
            self.frames.clear()
        exits = [self._node("exit", EXIT, EXIT_LABEL, None)]
        if self.exception_exit in self.targets:
            props: FlowNodeProps = {"exceptional": True}
            exits.append(self._node("exit", EXCEPTION_EXIT, EXCEPTION_EXIT_LABEL, None, props))
        self._mark_unreachable(entry)
        return Flow(self._nodes(), self._edges(), entry, exits, self.cut)

    # -- statements ------------------------------------------------------------------------------

    def _statements(
        self, body: list[ast.stmt], path: str, ends: list[_End], tail: _Tail, first: int = 0
    ) -> list[_End]:
        """Build a block of statements that ``ends`` lead into; returns the ends after it."""
        index, count = first, len(body)
        while index < count:
            statement = body[index]
            if not isinstance(statement, _COMPOUND):
                stop = index + 1
                while stop < count and not isinstance(body[stop], _COMPOUND):
                    stop += 1
                ends = [self._block(body[index:stop], f"{path}/{index}", ends)]
                index = stop
                continue
            last = index == count - 1
            here = _Tail(tail.function and last, tail.loop and last)
            ends = self._compound(statement, f"{path}/{index}", ends, here)
            index += 1
        return ends

    def _block(self, run: list[ast.stmt], path: str, ends: list[_End]) -> _End:
        first, last = run[0], run[-1]
        label = self._statement_label(first)
        if len(run) > 1:
            label = f"{label} (+{len(run) - 1})"
        node = self._node(
            "block", path, label, self._from(first, self._end(last)), {"statements": len(run)}
        )
        self._connect(ends, node)
        if any(_may_raise(statement) for statement in run):
            self._propagate(node, _IMPLICIT, then=False)
        return _End(node)

    def _compound(
        self, statement: ast.stmt, path: str, ends: list[_End], tail: _Tail
    ) -> list[_End]:
        if isinstance(statement, ast.If):
            return self._if(statement, path, ends, tail)
        if isinstance(statement, (ast.For, ast.AsyncFor, ast.While)):
            return self._loop(statement, path, ends, tail)
        if isinstance(statement, TRY_TYPES):
            return self._try(statement, path, ends, tail)
        if isinstance(statement, (ast.With, ast.AsyncWith)):
            return self._with(statement, path, ends, tail)
        if isinstance(statement, ast.Match):
            return self._match(statement, path, ends, tail)
        self._jump_statement(statement, path, ends, tail)
        return []

    def _if(self, statement: ast.If, path: str, ends: list[_End], tail: _Tail) -> list[_End]:
        out: list[_End] = []
        chain, link = path, 0
        # An elif chain is a chain of ifs in else blocks; walked in a loop, so that long chains
        # cannot exhaust the recursion limit.
        while True:
            label, where = self._header(self._start(statement), self._end(statement.test))
            node = self._node("condition", path, label, where)
            self._connect(ends, node)
            if _risky(statement.test):
                self._propagate(node, _IMPLICIT, then=False)
            out += self._statements(statement.body, f"{path}/body", [_End(node, "true")], tail)
            orelse = statement.orelse
            if len(orelse) == 1 and isinstance(orelse[0], ast.If):
                link += 1
                statement, path, ends = orelse[0], f"{chain}/elif{link}", [_End(node, "false")]
                continue
            if orelse:
                out += self._statements(orelse, f"{path}/orelse", [_End(node, "false")], tail)
            else:
                out.append(_End(node, "false"))
            return out

    def _loop(
        self,
        statement: ast.For | ast.AsyncFor | ast.While,
        path: str,
        ends: list[_End],
        tail: _Tail,
    ) -> list[_End]:
        if isinstance(statement, ast.While):
            anchor, risky = statement.test, _risky(statement.test)
            endless = isinstance(statement.test, ast.Constant) and bool(statement.test.value)
        else:
            anchor, endless = statement.iter, False
            risky = (
                isinstance(statement, ast.AsyncFor)
                or not isinstance(statement.iter, _LITERALS)
                or _risky(statement.iter)
                or not isinstance(statement.target, ast.Name)
            )
        label, where = self._header(self._start(statement), self._end(anchor))
        node = self._node("loop", path, label, where)
        self._connect(ends, node)
        if risky:
            self._propagate(node, _IMPLICIT, then=False)
        loop = _Loop(node)
        self.frames.append(loop)
        body = self._statements(
            statement.body,
            f"{path}/body",
            [_End(node, "loopNext")],
            _Tail(function=False, loop=True),
        )
        self.frames.pop()
        self._connect(body, node, back=True)
        out: list[_End] = []
        if statement.orelse:
            start = [] if endless else [_End(node, "loopElse")]
            out = self._statements(statement.orelse, f"{path}/orelse", start, tail)
        elif not endless:
            out = [_End(node, "loopDone")]
        return out + loop.breaks

    def _try(self, statement: TryNode, path: str, ends: list[_End], tail: _Tail) -> list[_End]:
        star = type(statement).__name__ == "TryStar"
        start = self._start(statement)
        node = self._node("try", path, "try", self._range(start, start + len("try")))
        self._connect(ends, node)
        handlers = [
            self._handler(handler, f"{path}/handler{index}", star=star)
            for index, handler in enumerate(statement.handlers)
        ]
        finally_path = f"{path}/finalbody"
        frame = _Try(
            handlers, flow_id(self.symbol.id, finally_path) if statement.finalbody else None
        )
        self.frames.append(frame)
        body_tail = _Tail(function=False, loop=False) if statement.orelse else tail
        body = self._statements(statement.body, f"{path}/body", [_End(node)], body_tail)
        # Only the body reaches the handlers, so their ways in are known now.
        for info in handlers:
            if info.id not in self.targets:
                self._edge(_End(node, "exception", info.text, exceptional=True), info.id)
        frame.part = "handler"
        caught: list[_End] = []
        for handler, info in zip(statement.handlers, handlers, strict=True):
            frame.handler = info
            handler_node = self._node("handler", info.path, info.label, info.range)
            caught += self._statements(handler.body, info.path, [_End(handler_node)], tail)
        frame.handler = None
        if statement.orelse:
            frame.part = "orelse"
            body = self._statements(statement.orelse, f"{path}/orelse", body, tail)
        self.frames.pop()
        normal = body + caught
        if frame.finally_id is None:
            return normal
        return self._finally(statement, frame, finally_path, normal, tail)

    def _finally(
        self, statement: TryNode, frame: _Try, path: str, normal: list[_End], tail: _Tail
    ) -> list[_End]:
        before = statement.orelse or (
            statement.handlers[-1].body if statement.handlers else statement.body
        )
        start = self._keyword(self._end(before[-1]), "finally", self._start(statement.finalbody[0]))
        node = self._node("finally", path, "finally", self._range(start, start + len("finally")))
        self._connect(normal, node)
        ends = self._statements(statement.finalbody, path, [_End(node)], tail)
        for jump in JUMPS:
            if jump not in frame.jumps:
                continue
            for end in ends:
                if jump == "raise":
                    for raised in frame.raised:
                        self._propagate(end.source, raised, then=True)
                else:
                    self._jump(jump, end.source, then=True)
        return ends if normal else []

    def _handler(self, handler: ast.ExceptHandler, path: str, *, star: bool) -> _Handler:
        start = self._start(handler)
        kind = handler.type
        anchor = start + len("except") if kind is None else self._end(kind)
        label, where = self._header(start, anchor)
        node_id = flow_id(self.symbol.id, path)
        if kind is None:
            return _Handler(path, node_id, label, where, (), None, star)
        elements = kind.elts if isinstance(kind, ast.Tuple) else [kind]
        types = tuple(dotted(element) for element in elements)
        text = self._label(self._start(kind), self._end(kind))
        return _Handler(path, node_id, label, where, types, text, star)

    def _with(
        self, statement: ast.With | ast.AsyncWith, path: str, ends: list[_End], tail: _Tail
    ) -> list[_End]:
        item = statement.items[-1]
        anchor = item.context_expr if item.optional_vars is None else item.optional_vars
        label, where = self._header(self._start(statement), self._end(anchor))
        node = self._node("with", path, label, where)
        self._connect(ends, node)
        self._propagate(node, _IMPLICIT, then=False)  # entering and leaving call the manager
        frame = _With(node)
        self.frames.append(frame)
        out = self._statements(statement.body, f"{path}/body", [_End(node)], tail)
        self.frames.pop()
        if frame.raises:
            # The manager may swallow an exception of the body; then the code after it runs.
            # Known suppressors always show it; for other managers it is drawn only where it
            # keeps code from looking unreachable.
            weak = not any(_suppresses(item.context_expr) for item in statement.items)
            out.append(_End(node, "exception", exceptional=True, weak=weak))
        return out

    def _match(self, statement: ast.Match, path: str, ends: list[_End], tail: _Tail) -> list[_End]:
        label, where = self._header(self._start(statement), self._end(statement.subject))
        node = self._node("match", path, label, where)
        self._connect(ends, node)
        if _risky(statement.subject):
            self._propagate(node, _IMPLICIT, then=False)
        out: list[_End] = []
        exhaustive = False
        after = self._colon(self._end(statement.subject)) + 1
        for index, case in enumerate(statement.cases):
            case_path = f"{path}/case{index}"
            pattern = self._start(case.pattern)
            anchor = self._end(case.guard if case.guard is not None else case.pattern)
            keyword = self._keyword(after, "case", pattern)
            end = self._header_end(keyword, anchor)
            after = self._end(case.body[-1])
            case_node = self._node(
                "case", case_path, self._label(keyword, end), self._range(keyword, end)
            )
            # The edge shows the pattern and the guard: the header after the keyword.
            text = self._label(min(keyword + len("case"), pattern), end)
            self._edge(_End(node, "case", text), case_node)
            if case.guard is not None and _risky(case.guard):
                self._propagate(case_node, _IMPLICIT, then=False)
            out += self._statements(case.body, case_path, [_End(case_node)], tail)
            exhaustive = exhaustive or (case.guard is None and _irrefutable(case.pattern))
        if not exhaustive:
            out.append(_End(node, "noMatch"))
        return out

    def _jump_statement(
        self, statement: ast.stmt, path: str, ends: list[_End], tail: _Tail
    ) -> None:
        kind: NodeKind
        if isinstance(statement, ast.Return):
            kind, last = "return", tail.function
        elif isinstance(statement, ast.Raise):
            kind, last = "raise", tail.function
        elif isinstance(statement, ast.Break):
            kind, last = "break", tail.loop
        else:
            kind, last = "continue", tail.loop
        start, end = self._start(statement), self._end(statement)
        props: FlowNodeProps = {} if last else {"earlyExit": True}
        node = self._node(kind, path, self._label(start, end), self._range(start, end), props)
        self._connect(ends, node)
        if isinstance(statement, ast.Return):
            if statement.value is not None and _risky(statement.value):
                self._propagate(node, _IMPLICIT, then=False)
            self._jump("return", node, then=False)
        elif isinstance(statement, ast.Raise):
            self._propagate(node, self._raised(statement), then=False)
        elif isinstance(statement, ast.Break):
            self._jump("break", node, then=False)
        else:
            self._jump("continue", node, then=False)

    # -- jumps and exceptions ----------------------------------------------------------------------

    def _jump(
        self, kind: Literal["return", "break", "continue"], source: str, *, then: bool
    ) -> None:
        """Route a return, break or continue from ``source``: into the innermost finally block on
        its way, or to its target. ``then``: the flow continues from the end of a finally block."""
        branch: FlowBranch | None = "finallyThen" if then else None
        text = kind if then else None
        for frame in reversed(self.frames):
            if isinstance(frame, _Try) and frame.finally_id is not None:
                # Forward into a finally block; only the hop to the loop header is a back edge.
                self._edge(_End(source, branch, text), frame.finally_id)
                frame.jumps.add(kind)
                return
            if isinstance(frame, _Loop) and kind == "break":
                frame.breaks.append(_End(source, branch, text))
                return
            if isinstance(frame, _Loop) and kind == "continue":
                self._edge(_End(source, branch or "back", text, back=True), frame.header)
                return
        self._edge(_End(source, branch, text), self.exit)

    def _propagate(self, source: str, raised: _Raised, *, then: bool) -> None:
        """Draw the way of an exception from ``source``: to the handlers that may catch it, up to
        one that surely does, into the innermost finally block on its way, or out of the function
        to the exceptional exit, which only raise statements and finally blocks reach."""
        branch: FlowBranch = "finallyThen" if then else "exception"
        for frame in reversed(self.frames):
            if isinstance(frame, _With):
                frame.raises = True
            if not isinstance(frame, _Try):
                continue
            if frame.part == "body":
                for handler in frame.handlers:
                    verdict = self._match_handler(raised, handler)
                    if verdict == "never":
                        continue
                    text = "raise" if then else raised.text if raised.explicit else handler.text
                    self._edge(_End(source, branch, text, exceptional=True), handler.id)
                    if verdict == "sure":
                        return
            if frame.finally_id is not None:
                text = "raise" if then else raised.text
                self._edge(_End(source, branch, text, exceptional=True), frame.finally_id)
                frame.jumps.add("raise")
                if raised not in frame.raised:
                    frame.raised.append(raised)
                return
        if raised.explicit or then:
            text = "raise" if then else raised.text
            self._edge(_End(source, branch, text, exceptional=True), self.exception_exit)

    def _raised(self, statement: ast.Raise) -> _Raised:
        exception = statement.exc
        if exception is not None:
            target = exception.func if isinstance(exception, ast.Call) else exception
            text = self._label(self._start(target), self._end(target))
            return _Raised((dotted(target),), text, explicit=True)
        # A bare raise re-raises what the innermost handler around it caught: an instance of one
        # of its classes or of a subclass.
        for frame in reversed(self.frames):
            if isinstance(frame, _Try) and frame.handler is not None:
                handler = frame.handler
                return _Raised(
                    handler.types or (None,), handler.text, explicit=True, subclasses=True
                )
        return _Raised((None,), None, explicit=True)

    def _match_handler(self, raised: _Raised, handler: _Handler) -> Verdict:
        """Whether ``handler`` catches the exception: never, maybe or surely. An except* clause
        never surely does, since the rest of a group goes on."""
        if handler.bare:
            return "sure"
        verdicts: list[Verdict] = []
        for name in raised.names:
            best: Verdict = "never"
            for kind in handler.types:
                verdict = self._match_class(name, kind, subclasses=raised.subclasses)
                if verdict == "sure":
                    best = verdict
                    break
                if verdict == "may":
                    best = verdict
            verdicts.append(best)
        if all(verdict == "never" for verdict in verdicts):
            return "never"
        if all(verdict == "sure" for verdict in verdicts) and not handler.star:
            return "sure"
        return "may"

    def _match_class(self, raised: str | None, caught: str | None, *, subclasses: bool) -> Verdict:
        """Whether ``except <caught>`` catches an instance of ``raised``, or with ``subclasses``
        an instance of ``raised`` or of one of its subclasses."""
        handler, exception = self._classify(caught), self._classify(raised)
        if handler.builtin is BaseException:
            return "sure"  # whatever a raise statement raises is one, a TypeError included
        verdict = _subclass(exception, handler)
        if verdict != "never" or not subclasses:
            return verdict
        # A subclass of the raised class may derive from the handler's class.
        return "never" if _subclass(handler, exception) == "never" else "may"

    def _classify(self, name: str | None) -> _Class:
        """What ``name`` (a dotted name in the function, None for another expression) refers to:
        a builtin exception class, a class statement of the module, or an unknown value. A
        local variable is unknown; so is a module-level or imported name that no class
        statement of the module binds alone: it may be a tuple, an alias of a builtin class
        (``socket.timeout``) or a library class, which may even derive from BaseException
        only."""
        if name is None:
            return _UNKNOWN_CLASS
        known = self._classes.get(name)
        if known is not None:
            return known
        head = name.partition(".")[0]
        known = _UNKNOWN_CLASS if self.locals.local(head) else self._global_class(name)
        self._classes[name] = known
        return known

    def _global_class(self, name: str) -> _Class:
        """What ``name`` refers to in the module's scope (see _classify())."""
        builtin = self._builtin(name)
        if builtin is not None:
            return (
                _Class(name, builtin, builtins=frozenset({builtin}), complete=True)
                if isinstance(builtin, type) and issubclass(builtin, BaseException)
                else _Class(name)
            )
        defined = self._module_classes().get(name)
        if defined is None:
            return _Class(name)
        builtins_found: set[type[BaseException]] = set()
        classes = {name}
        complete = True
        stack = [defined]
        while stack:
            for base in stack.pop().bases:
                base_name = dotted(base)
                builtin = None if base_name is None else self._builtin(base_name)
                parent = None if base_name is None else self._module_classes().get(base_name)
                if isinstance(builtin, type):
                    if issubclass(builtin, BaseException):
                        builtins_found.add(builtin)
                elif base_name is not None and parent is not None:
                    if base_name not in classes:
                        classes.add(base_name)
                        stack.append(parent)
                else:
                    complete = False  # an imported class, an alias, an expression, ...
        return _Class(
            name,
            defined=True,
            builtins=frozenset(builtins_found),
            classes=frozenset(classes),
            # A class that derives from no exception class is no exception: raising it raises
            # a TypeError. Nothing is certain about it then.
            complete=complete and bool(builtins_found),
        )

    def _builtin(self, name: str) -> object | None:
        """The builtin object that ``name`` (``X`` or ``builtins.X``) refers to in the module's
        scope, if any."""
        head, _, rest = name.partition(".")
        if head == "builtins" and rest and "." not in rest:
            head = rest  # the builtins module, imported or not
        elif rest or head in self.globals:
            return None
        return getattr(builtins, head, None)

    def _module_classes(self) -> dict[str, ast.ClassDef]:
        if self._defined is None:
            self._defined = module_classes(self.tree.body)
        return self._defined

    # -- nodes and edges ---------------------------------------------------------------------------

    def _node(
        self,
        kind: NodeKind,
        path: str,
        label: str,
        where: Range | None,
        props: FlowNodeProps | None = None,
    ) -> str:
        if len(self.edges) > self.edge_budget and not self.cut:
            raise _Cut
        node_id = flow_id(self.symbol.id, path)
        node: Node = {"id": node_id, "kind": kind, "label": label}
        parent = next(
            (frame.id for frame in reversed(self.frames) if isinstance(frame, _With)), None
        )
        if parent is not None:
            node["parent"] = parent
        if where is not None:
            node["range"] = where
        self.nodes[node_id] = node
        self.props[node_id] = props or {}
        if len(self.nodes) % CHECKPOINT_NODES == 0:
            self.job.checkpoint()
        return node_id

    def _connect(self, ends: list[_End], target: str, *, back: bool = False) -> None:
        """Lead ``ends`` into ``target``; ``back``: it is the header of their loop."""
        for end in ends:
            self._edge(
                replace(end, branch=end.branch or "back", back=True) if back else end, target
            )

    def _edge(self, end: _End, target: str) -> None:
        """An edge from ``end`` to ``target``, merged with the one they may already have."""
        flow = _Flow(end.branch, [] if end.text is None else [end.text], end.exceptional, end.back)
        if end.weak:
            self.weak.setdefault((end.source, target), flow)
            return
        self.targets.add(target)
        known = self.edges.get((end.source, target))
        if known is None or flow.rank < known.rank:
            self.edges[(end.source, target)] = flow
        elif flow.rank == known.rank == _FINALLY_RANK:  # two finallyThen flows: list both jumps
            known.texts = [jump for jump in JUMPS if jump in {*known.texts, *flow.texts}]
            known.exceptional = known.exceptional and flow.exceptional
            known.back = known.back and flow.back

    def _mark_unreachable(self, entry: str) -> None:
        seen = self._reach(entry)
        for node_id, node in self.nodes.items():
            if node_id not in seen and node["kind"] not in ("entry", "exit"):
                self.props[node_id]["unreachable"] = True

    def _reach(self, entry: str) -> set[str]:
        """The nodes that paths from ``entry`` reach. Weak edges are drawn on the way, those whose
        target nothing else reaches, round by round; an exit never needs one."""
        following: dict[str, list[str]] = {}
        for source, target in self.edges:
            following.setdefault(source, []).append(target)
        seen: set[str] = set()

        def visit(start: str) -> None:
            seen.add(start)
            stack = [start]
            while stack:
                for target in following.get(stack.pop(), ()):
                    if target not in seen:
                        seen.add(target)
                        stack.append(target)

        visit(entry)
        weak = [pair for pair in self.weak if pair not in self.edges]
        while True:
            added = [
                (source, target)
                for source, target in weak
                if source in seen
                and target not in seen
                and target in self.nodes
                and self.nodes[target]["kind"] != "exit"
            ]
            if not added:
                return seen
            for source, target in added:
                self.edges[(source, target)] = self.weak[(source, target)]
                following.setdefault(source, []).append(target)
            for _, target in added:
                if target not in seen:
                    visit(target)
            weak = [pair for pair in weak if pair not in self.edges]

    def _nodes(self) -> list[Node]:
        nodes: list[Node] = []
        for node_id, node in self.nodes.items():
            props = self.props[node_id]
            if props:
                node["props"] = props
            nodes.append(node)
        return nodes

    def _edges(self) -> list[Edge]:
        edges: list[Edge] = []
        for (source, target), flow in self.edges.items():
            if target not in self.nodes:
                continue  # a cut builder left its target unbuilt
            props: FlowEdgeProps = {}
            if flow.branch is not None:
                props["branch"] = flow.branch
            if flow.texts:
                props["text"] = ", ".join(flow.texts)
            if flow.exceptional:
                props["exceptional"] = True
            if flow.back:
                props["back"] = True
            edge: Edge = {
                "id": edge_id("flow", source, target),
                "kind": "flow",
                "source": source,
                "target": target,
                "confidence": "inferred" if flow.exceptional else "certain",
            }
            if props:
                edge["props"] = props
            edges.append(edge)
        return edges

    # -- text --------------------------------------------------------------------------------------

    def _start(self, node: Located) -> int:
        """The code point offset where ``node`` starts in the text."""
        return self.lines.offset(
            node.lineno, self.lines.codepoint_column(node.lineno, node.col_offset)
        )

    def _end(self, node: Located) -> int:
        lineno = node.lineno if node.end_lineno is None else node.end_lineno
        column = node.col_offset if node.end_col_offset is None else node.end_col_offset
        return self.lines.offset(lineno, self.lines.codepoint_column(lineno, column))

    def _from(self, statement: ast.stmt, end: int) -> Range:
        """The range from the start of ``statement`` to ``end``; a definition starts at the '@' of
        its first decorator, so that a cursor there selects its node (D22)."""
        if isinstance(statement, DEFINITION_TYPES) and statement.decorator_list:
            start = definition_start(self.lines, statement)
            return text_range(self.file, start, self.lines.from_offset(end))
        return self._range(self._start(statement), end)

    def _range(self, start: int, end: int) -> Range:
        return text_range(
            self.file, self.lines.from_offset(start), self.lines.from_offset(max(start, end))
        )

    def _header(self, start: int, anchor: int) -> tuple[str, Range]:
        """The header of a compound statement from ``start`` to its colon, which follows
        ``anchor``, the end of the last expression of the header; label and range."""
        end = self._header_end(start, anchor)
        return self._label(start, end), self._range(start, end)

    def _header_end(self, start: int, anchor: int) -> int:
        """Where the header from ``start`` ends: before its colon and the blanks before it. Not
        at ``anchor``: a parenthesized pattern or expression ends before its parenthesis."""
        end = self._colon(anchor)
        while end > start and self.text[end - 1] in _BLANKS:
            end -= 1
        return end

    def _colon(self, offset: int) -> int:
        """The colon that ends a header after ``offset``. Between the last expression of a header
        and its colon there are only blanks, brackets, commas, ``as`` targets of handlers and
        comments, so the first colon outside a comment is it."""
        text, index = self.text, offset
        while index < len(text):
            character = text[index]
            if character == ":":
                return index
            if character == "#":
                index = _line_end(text, index)
                continue
            index += 1
        return offset  # pragma: no cover - every header ends in a colon

    def _keyword(self, offset: int, word: str, fallback: int) -> int:
        """Where ``word`` starts after ``offset``, past blanks, line breaks, semicolons and
        comments: the finally or case keyword after the code before it. ``fallback`` when
        something else comes first, which the grammar rules out."""
        text, index = self.text, offset
        while index < len(text):
            character = text[index]
            if character in " \t\f\r\n;\\":
                index += 1
            elif character == "#":
                index = _line_end(text, index)
            else:
                break
        return index if text.startswith(word, index) else fallback

    def _def_anchor(self, node: FunctionNode | ast.ClassDef) -> int:
        """The end of the last expression in the header of a def or class statement: a
        parameter, a default, the return annotation, a base or keyword, or a type parameter."""
        parts: list[Located] = list(getattr(node, "type_params", ()))
        if isinstance(node, ast.ClassDef):
            parts += [*node.bases, *node.keywords]
        else:
            arguments = node.args
            parts += [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]
            parts += [item for item in (arguments.vararg, arguments.kwarg) if item is not None]
            parts += _defaults(arguments)
            if node.returns is not None:
                parts.append(node.returns)
        return max((self._end(part) for part in parts), default=self._start(node))

    def _statement_label(self, statement: ast.stmt) -> str:
        if isinstance(statement, (*FUNCTION_TYPES, ast.ClassDef)):
            return self._header(self._start(statement), self._def_anchor(statement))[0]
        return self._label(self._start(statement), self._end(statement))

    def _label(self, start: int, end: int) -> str:
        """The source from ``start`` to ``end`` on one line, without comments, cut at
        MAX_LABEL code points."""
        text = self.text[start : min(end, start + LABEL_WINDOW)]
        cut = end - start > LABEL_WINDOW
        if any(character in text for character in "\r\n#"):
            text = one_line(text)
        text = text.strip()
        return graph.shorten(text, cut=cut)


# --- Helpers ----------------------------------------------------------------------------------------


def one_line(text: str) -> str:
    """Python source on one line: comments left out, each line break in code with the blanks
    around it becomes one space (none after an opening or before a closing bracket), and each
    line break in a string literal with the blanks after it one space."""
    parts: list[str] = []
    index = 0
    while index < len(text):
        found = _SPECIAL.search(text, index)
        if found is None:
            parts.append(_join_code(text[index:]))
            break
        code = text[index : found.start()]
        if found.group() == "#":
            code = code.rstrip(_BLANKS)
        parts.append(_join_code(code))
        if found.group() == "#":
            index = _line_end(text, found.start())
            continue
        end = _string_end(text, found.end(), found.group())
        parts.append(_STRING_BREAK.sub(" ", text[found.start() : end]))
        index = end
    result: list[str] = []
    for piece in "".join(parts).split(_JOIN):
        if not piece:
            continue
        if result and result[-1][-1] not in _OPENING and piece[0] not in _CLOSING:
            result.append(" ")
        result.append(piece)
    return "".join(result)


def _join_code(code: str) -> str:
    """``code`` (outside strings and comments) with each run of line breaks and the blanks around
    them as one _JOIN, in linear time: a regular expression that starts with the blanks would
    retry at every blank of a long run."""
    lines = _CODE_BREAK.split(code)
    if len(lines) == 1:
        return code
    first, *middle, last = lines
    pieces = [first.rstrip(_BLANKS)]
    pieces += [line for line in (line.strip(_BLANKS) for line in middle) if line]
    pieces.append(last.lstrip(_BLANKS))
    return _JOIN.join(pieces)


def _string_end(text: str, index: int, quote: str) -> int:
    """The end of a string literal whose opening ``quote`` ends at ``index``."""
    while index < len(text):
        if text[index] == "\\":
            index += 2
        elif text.startswith(quote, index):
            return index + len(quote)
        elif len(quote) == 1 and text[index] in "\r\n":
            return index  # pragma: no cover - a parsed text has no unterminated strings
        else:
            index += 1
    return len(text)


def _line_end(text: str, index: int) -> int:
    while index < len(text) and text[index] not in "\r\n":
        index += 1
    return index


def _defaults(arguments: ast.arguments) -> list[ast.expr]:
    return [*arguments.defaults, *(value for value in arguments.kw_defaults if value is not None)]


def _docstring(statement: ast.stmt) -> bool:
    return (
        isinstance(statement, ast.Expr)
        and isinstance(statement.value, ast.Constant)
        and isinstance(statement.value.value, str)
    )


def module_classes(body: list[ast.stmt]) -> dict[str, ast.ClassDef]:
    """The class statements of a module's scope (its ``body``), by name, whose names nothing else
    in that scope binds: no second definition, assignment, import, ... Only those surely name the
    class."""
    found: dict[str, list[ast.stmt]] = {}
    stack: list[ast.AST] = list(body)
    while stack:
        item = stack.pop()
        if isinstance(item, DEFINITION_TYPES):
            found.setdefault(item.name, []).append(item)
        else:  # the blocks of a compound statement, its handlers and cases
            stack.extend(
                child
                for child in child_nodes(item)
                if isinstance(child, (ast.stmt, ast.ExceptHandler, ast.match_case))
            )
    rebound = set(bound_names(body))
    return {
        name: definitions[0]
        for name, definitions in found.items()
        if len(definitions) == 1
        and isinstance(definitions[0], ast.ClassDef)
        and name not in rebound
    }


def _subclass(child: _Class, parent: _Class) -> Verdict:
    """Whether the class ``child`` derives from ``parent`` (or is it): never, maybe or surely.
    Only classes with known ancestors are surely no subclass."""
    if child.name is not None and child.name == parent.name:
        return "sure"
    if parent.builtin is not None:
        if any(issubclass(ancestor, parent.builtin) for ancestor in child.builtins):
            return "sure"
    elif parent.defined:
        if parent.name in child.classes:
            return "sure"
    else:
        return "may"
    return "never" if child.complete else "may"


def _suppresses(manager: ast.expr) -> bool:
    """Whether a context manager is known to swallow exceptions: ``contextlib.suppress(...)``,
    ``pytest.raises(...)`` or unittest's ``assertRaises(...)`` and ``assertRaisesRegex(...)``."""
    name = dotted(manager.func) if isinstance(manager, ast.Call) else None
    return name is not None and (name in _SUPPRESSORS or name.rpartition(".")[2] in _ASSERT_RAISES)


def _irrefutable(pattern: ast.pattern) -> bool:
    """A pattern that matches every subject: ``_``, a capture, or an or-pattern with one."""
    if isinstance(pattern, ast.MatchAs):
        return pattern.pattern is None or _irrefutable(pattern.pattern)
    if isinstance(pattern, ast.MatchOr):
        return any(_irrefutable(alternative) for alternative in pattern.patterns)
    return False


def _may_raise(statement: ast.stmt) -> bool:
    """Whether a simple statement may raise: anything but names, constants, plain containers of
    them, assignments of those to names, and definitions without decorators whose defaults are
    such values."""
    if isinstance(statement, _SAFE_STATEMENTS) or (
        _TYPE_ALIAS is not None and isinstance(statement, _TYPE_ALIAS)
    ):
        return False
    targets: list[ast.expr] = []
    values: list[ast.expr] = []
    if isinstance(statement, ast.Expr):
        values = [statement.value]
    elif isinstance(statement, ast.Assign):
        targets, values = statement.targets, [statement.value]
    elif isinstance(statement, ast.AnnAssign):
        targets = [statement.target]
        values = [] if statement.value is None else [statement.value]
    elif isinstance(statement, ast.Delete):
        targets = statement.targets
    elif isinstance(statement, FUNCTION_TYPES) and not statement.decorator_list:
        values = _defaults(statement.args)
    else:
        return True  # a class body runs, augmented assignments, imports, assertions, ...
    names = all(isinstance(target, ast.Name) for target in targets)
    return not names or any(_risky(value) for value in values)


def _risky(expression: ast.expr) -> bool:
    """Whether evaluating an expression may raise: anything but names, constants and plain
    tuples, lists, sets and dicts of them (and lambdas, whose bodies do not run)."""
    stack: list[ast.expr] = [expression]
    while stack:
        item = stack.pop()
        if isinstance(item, (ast.Constant, ast.Name)):
            continue
        if isinstance(item, _CONTAINERS):
            stack.extend(item.elts)
        elif isinstance(item, ast.Dict):
            if any(key is None for key in item.keys):
                return True  # ** unpacking
            stack.extend(key for key in item.keys if key is not None)
            stack.extend(item.values)
        elif isinstance(item, ast.Lambda):
            stack.extend(_defaults(item.args))
        else:
            return True
    return False
