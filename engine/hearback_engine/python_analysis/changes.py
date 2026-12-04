"""Change detection: diff/compare and the comparison of every view with a base (spec 5.4, D06,
P1-041, P1-042, P1-045, P1-049, ADR 016).

**What counts as modified (D06).** A symbol (module, class, function, method, property) is
modified if and only if the position-free syntax tree of its own part differs between the base
and the working text. Its own part is its definition (every part of a folded symbol: overload
stubs, property accessors) with each nested definition replaced by a placeholder that names it,
in order, so a container counts only its own statements. Line hunks and identical lines play no
part in the verdict. The trees are compared through a digest of a walk over their fields, the
attributes (positions) left out, which equals ``ast.dump(include_attributes=False)`` without its
version-dependent spelling; digests are never kept across interpreters or requests.

**Change details** (ChangeDetail), for later phases that treat some changes as understood:

- ``formattingOnly``: the trees are equal but the own lines differ (formatting, comments, blank
  lines); the symbol stays unchanged. Lines are compared without their line breaks, so a change
  of the line endings alone (CRLF) is no change at all, as in the hunks.
- ``docstringOnly``: only the docstring differs; modified.
- ``importsReorderedOnly``: a module whose import statements stay at the same places but import
  in another order (statements or the names of one statement); modified.
- ``membersReorderedOnly``: a class or module whose nested definitions only changed their order;
  modified, the members are not.
- ``changedDescendants``: the nested definitions, at any depth, that are added, modified or
  deleted.
- ``renamedFrom``: an added symbol whose own part, without its name, equals that of a deleted one
  of the same kind and parent (the parent's own rename followed); the deleted one gets no ghost.

Symbols that only the base has are ghosts: their ranges carry the base revision and the file the
base version had (a renamed file's old path). A renamed file maps the module prefix of the base's
ids to the working module (``py:old.f`` compares with ``py:new.f``). When one side of a file has
no tree (a syntax error, an unreadable file), its symbols get no change status, as the files the
host omitted; the base's problem is a base-syntax-error with the revision on its range.

**Hunks** come from difflib over the lines of both texts, split at CRLF, CR and LF only as the
positions are (str.splitlines() splits at more characters) and compared without their line
breaks. The common start and end are stripped first, and the matcher keeps its junk heuristic:
without it a 20,000-line file with repeated lines takes most of a minute.

diff/compare (analyze()) returns the outline of one file: the module, its classes, functions,
methods and properties in source order, each deleted one after the definitions of its parent,
with change status and details when the request has a base, and the hunks.
"""

from __future__ import annotations

import ast
import difflib
import hashlib
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final

from hearback_engine import graph
from hearback_engine.python_analysis.modules import Module, SourceRoots
from hearback_engine.python_analysis.symbols import DEFINITION_TYPES, Symbol

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        ChangeDetail,
        ChangeStatus,
        ChangeSummary,
        Diagnostic,
        Hunk,
        Node,
        Range,
    )
    from hearback_engine.protocol import DiffCompareParams
    from hearback_engine.python_analysis.positions import LineIndex
    from hearback_engine.python_analysis.source import ParsedSource

_LINE_BREAK: Final = re.compile(r"\r\n|\r|\n")
# The statuses that count for ChangeDetail.changedDescendants.
CHANGED: Final[frozenset[ChangeStatus]] = frozenset({"added", "modified", "deleted"})
# Structural tokens of the digests start with a byte that no repr() of a value starts with.
_OPEN: Final = "\x02("
_CLOSE: Final = "\x02)"
_LIST: Final = "\x02["
_END_LIST: Final = "\x02]"
_PART: Final = "\x02part"


# --- Hunks ----------------------------------------------------------------------------------------


def split_lines(text: str | None) -> list[str]:
    """The lines of ``text`` without their line breaks (CRLF, CR, LF); none for a missing text."""
    return [] if text is None else _LINE_BREAK.split(text)


def hunks(base: str | None, working: str | None) -> list[Hunk]:
    """The changed runs of lines between ``base`` and ``working`` (None: the file is missing)."""
    old, new = split_lines(base), split_lines(working)
    start = 0
    limit = min(len(old), len(new))
    while start < limit and old[start] == new[start]:
        start += 1
    tail = 0
    while tail < limit - start and old[-1 - tail] == new[-1 - tail]:
        tail += 1
    old_middle = old[start : len(old) - tail]
    new_middle = new[start : len(new) - tail]
    if not old_middle and not new_middle:
        return []
    matcher = difflib.SequenceMatcher(None, old_middle, new_middle)
    found: list[Hunk] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        found.append(
            {
                "base": {"start": start + i1, "count": i2 - i1},
                "working": {"start": start + j1, "count": j2 - j1},
            }
        )
    return found


# --- Own parts of symbols -------------------------------------------------------------------------


def docstring_of(node: ast.AST) -> ast.stmt | None:
    """The docstring statement of a module, class or function body, if it has one."""
    body = getattr(node, "body", None)
    if not isinstance(body, list) or not body:
        return None
    first = body[0]
    if (
        isinstance(first, ast.Expr)
        and isinstance(first.value, ast.Constant)
        and isinstance(first.value.value, str)
    ):
        return first
    return None


@dataclass(frozen=True, slots=True)
class _Digest:
    """The digest of a walk over a symbol's own part, and what the walk set aside."""

    value: str
    # The normalized import statements set aside (imports mode), sorted.
    imports: tuple[str, ...] = ()
    # The names of the nested definitions set aside (members mode), sorted.
    members: tuple[str, ...] = ()


def own_digest(
    symbol: Symbol,
    *,
    name: bool = True,
    docstring: bool = True,
    imports: bool = False,
    members: bool = False,
) -> _Digest:
    """The digest of ``symbol``'s own part, positions left out: every field of its definitions,
    each nested definition as a placeholder with its name. Without ``name`` the definitions'
    own names are left out (renames), without ``docstring`` their docstrings. With ``imports``
    each import statement is a placeholder and its normalized form is collected; with
    ``members`` each nested definition is a placeholder without its name, which is collected.

    The walk is iterative, so deeply nested expressions cannot exhaust Python's recursion limit.
    """
    digest = hashlib.sha256()
    found_imports: list[str] = []
    found_members: list[str] = []
    roots = symbol.nodes
    for root in roots:
        stack: list[ast.AST | str] = [_PART, root]
        stack.reverse()
        while stack:
            item = stack.pop()
            if isinstance(item, str):
                digest.update(item.encode("utf-8", "surrogatepass"))
                digest.update(b"\x00")
                continue
            if item is not root and isinstance(item, DEFINITION_TYPES):
                if members:
                    found_members.append(item.name)
                    digest.update(b"\x01def\x00")
                else:
                    digest.update(f"\x01def:{item.name}".encode("utf-8", "surrogatepass"))
                    digest.update(b"\x00")
                continue
            if imports and isinstance(item, ast.Import | ast.ImportFrom):
                found_imports.append(_normalized_import(item))
                digest.update(b"\x01import\x00")
                continue
            stack.extend(reversed(_expand(item, root, name=name, docstring=docstring)))
    return _Digest(digest.hexdigest(), tuple(sorted(found_imports)), tuple(sorted(found_members)))


def _expand(node: ast.AST, root: ast.AST, *, name: bool, docstring: bool) -> list[ast.AST | str]:
    """The tokens and child nodes of ``node`` in field order."""
    items: list[ast.AST | str] = [type(node).__name__, _OPEN]
    skipped = None if docstring or node is not root else docstring_of(node)
    for key, value in ast.iter_fields(node):
        if key == "name" and node is root and not name:
            continue
        items.append(f"\x02{key}=")
        if isinstance(value, list):
            items.append(_LIST)
            for element in value:
                if element is skipped:
                    continue
                items.append(element if isinstance(element, ast.AST) else repr(element))
            items.append(_END_LIST)
        elif isinstance(value, ast.AST):
            items.append(value)
        else:
            items.append(repr(value))
    items.append(_CLOSE)
    return items


def _normalized_import(statement: ast.Import | ast.ImportFrom) -> str:
    """An import statement with its names sorted, so that their order does not count."""
    parts = [type(statement).__name__]
    for key, value in ast.iter_fields(statement):
        if key == "names":
            names = sorted((alias.name, alias.asname or "") for alias in statement.names)
            parts.append(repr(names))
        else:
            parts.append(f"{key}={value!r}")
    return "\x00".join(parts)


def own_lines(symbol: Symbol, lines: LineIndex) -> list[str]:
    """The lines of ``symbol``'s own part, without the lines of its nested definitions and
    without line breaks."""
    if symbol.kind == "module":
        spans = [(0, lines.line_count - 1)]
    else:
        spans = [(part.range["start"]["line"], part.range["end"]["line"]) for part in symbol.parts]
    nested = sorted(
        (part.range["start"]["line"], part.range["end"]["line"])
        for child in symbol.children
        for part in child.parts
    )
    found: list[str] = []
    for first, last in spans:
        index = first
        for start, end in nested:
            if end < index or start > last:
                continue
            found.extend(lines.line(line) for line in range(index, min(start, last + 1)))
            index = max(index, end + 1)
        found.extend(lines.line(line) for line in range(index, last + 1))
    return found


class _Shapes:
    """The digests and own lines of one module's symbols, computed once and on demand."""

    def __init__(self, module: Module) -> None:
        self.module = module
        self._digests: dict[tuple[str, str], _Digest] = {}

    def digest(self, symbol: Symbol, variant: str = "full") -> _Digest:
        key = (symbol.id, variant)
        found = self._digests.get(key)
        if found is None:
            found = self._digests[key] = own_digest(
                symbol,
                name=variant != "nameless",
                docstring=variant != "nodoc",
                imports=variant == "imports",
                members=variant == "members",
            )
        return found

    def lines(self, symbol: Symbol) -> list[str]:
        return own_lines(symbol, self.module.source.lines)


# --- Comparing two versions of a file -------------------------------------------------------------


def _no_detail() -> ChangeDetail:
    return {}


@dataclass(frozen=True, slots=True)
class SymbolChange:
    """The change status of a working symbol and its details (changedDescendants aside)."""

    status: ChangeStatus
    detail: ChangeDetail = field(default_factory=_no_detail)


@dataclass(frozen=True, slots=True)
class Ghost:
    """A symbol that only the base version has: ``id`` and ``parent`` in the working namespace
    (a renamed file's module prefix mapped, a renamed parent followed)."""

    symbol: Symbol
    id: str
    parent: str | None


@dataclass
class FileChanges:
    """The comparison of the two versions of one file. ``comparable`` is False when one side has
    no syntax tree: then no symbol of the file has a status."""

    comparable: bool = True
    # By working id.
    statuses: dict[str, SymbolChange] = field(default_factory=dict)
    # In base order, parents before their children.
    ghosts: list[Ghost] = field(default_factory=list)
    # The base's ids in the working namespace -> the working id of the renamed symbol.
    renamed: dict[str, str] = field(default_factory=dict)
    # changedDescendants by working or ghost id, only where it is at least 1.
    descendants: dict[str, int] = field(default_factory=dict)
    # Maps an id of the base version into the working namespace.
    remap: Callable[[str], str] = field(default=lambda symbol_id: symbol_id)

    def change_of(self, symbol_id: str) -> tuple[ChangeStatus, ChangeDetail] | None:
        """The status and details of a working symbol; None when the file is not comparable."""
        found = self.statuses.get(symbol_id)
        if found is None:
            return None
        detail = found.detail.copy()
        count = self.descendants.get(symbol_id)
        if count:
            detail["changedDescendants"] = count
        return found.status, detail

    def ghost_detail(self, ghost_id: str) -> ChangeDetail:
        count = self.descendants.get(ghost_id)
        return {"changedDescendants": count} if count else {}


def prefix_remap(base_module: str, working_module: str) -> Callable[[str], str]:
    """Maps the ids of module ``base_module`` (``py:<module>`` and below) to ``working_module``,
    for a renamed file; other ids stay."""
    old, new = f"py:{base_module}", f"py:{working_module}"
    if old == new:
        return lambda symbol_id: symbol_id

    def remap(symbol_id: str) -> str:
        if symbol_id == old:
            return new
        for separator in (".", "~"):
            if symbol_id.startswith(old + separator):
                return new + symbol_id[len(old) :]
        return symbol_id

    return remap


def compare_modules(working: Module | None, base: Module | None) -> FileChanges:
    """The changes from ``base`` to ``working``; None stands for a file missing on that side."""
    if working is not None and base is not None:
        remap = prefix_remap(base.name.name, working.name.name)
    else:
        remap = _identity
    changes = FileChanges(remap=remap)
    if base is None and working is None:
        return changes
    if base is None:
        assert working is not None  # noqa: S101 - narrowed above
        for symbol in working.symbols:
            changes.statuses[symbol.id] = SymbolChange("added")
        _count_descendants(changes, working)
        return changes
    if working is None:
        for symbol in base.symbols:
            parent = None if symbol.parent is None else symbol.parent.id
            changes.ghosts.append(Ghost(symbol, symbol.id, parent))
        _count_descendants(changes, None)
        return changes
    if working.source.tree is None or base.source.tree is None:
        changes.comparable = False
        return changes
    _compare(changes, working, base)
    _count_descendants(changes, working)
    return changes


def _identity(symbol_id: str) -> str:
    return symbol_id


def _compare(changes: FileChanges, working: Module, base: Module) -> None:
    remap = changes.remap
    new_shapes, old_shapes = _Shapes(working), _Shapes(base)
    old_by_id = {remap(symbol.id): symbol for symbol in base.symbols}
    added: list[Symbol] = []
    for symbol in working.symbols:
        old = old_by_id.get(symbol.id)
        if old is None:
            added.append(symbol)
            changes.statuses[symbol.id] = SymbolChange("added")
        else:
            changes.statuses[symbol.id] = _verdict(symbol, old, new_shapes, old_shapes)
    working_ids = {symbol.id for symbol in working.symbols}
    deleted = [symbol for symbol in base.symbols if remap(symbol.id) not in working_ids]
    _renames(changes, added, deleted, new_shapes, old_shapes)
    for symbol in deleted:
        mapped = remap(symbol.id)
        if mapped in changes.renamed:
            continue
        parent = None
        if symbol.parent is not None:
            parent_id = remap(symbol.parent.id)
            parent = changes.renamed.get(parent_id, parent_id)
        changes.ghosts.append(Ghost(symbol, mapped, parent))


def _verdict(new: Symbol, old: Symbol, new_shapes: _Shapes, old_shapes: _Shapes) -> SymbolChange:
    """D06 for a symbol of both versions."""
    if new_shapes.digest(new).value == old_shapes.digest(old).value:
        if new_shapes.lines(new) != old_shapes.lines(old):
            return SymbolChange("unchanged", {"formattingOnly": True})
        return SymbolChange("unchanged")
    if new.kind != old.kind:
        return SymbolChange("modified")
    for variant in _DETAILS[new.kind]:
        if new_shapes.digest(new, variant) == old_shapes.digest(old, variant):
            return SymbolChange("modified", _detail(variant))
    return SymbolChange("modified")


# The walks that may explain a modified symbol of a kind, in the order they are tried: only the
# docstring, only the order of the imports, only the order of the nested definitions.
_DETAILS: Final[dict[str, tuple[str, ...]]] = {
    "module": ("nodoc", "imports", "members"),
    "class": ("nodoc", "members"),
    "function": ("nodoc",),
    "method": ("nodoc",),
    "property": ("nodoc",),
}


def _detail(variant: str) -> ChangeDetail:
    if variant == "nodoc":
        return {"docstringOnly": True}
    if variant == "imports":
        return {"importsReorderedOnly": True}
    return {"membersReorderedOnly": True}


def _renames(
    changes: FileChanges,
    added: list[Symbol],
    deleted: list[Symbol],
    new_shapes: _Shapes,
    old_shapes: _Shapes,
) -> None:
    """Pair each added symbol with a deleted one of the same kind and parent whose own part
    without the name is equal, parents first, in source order."""
    remap = changes.remap
    candidates = list(deleted)
    for symbol in added:
        parent = None if symbol.parent is None else symbol.parent.id
        mine = None
        for old in candidates:
            old_parent = None if old.parent is None else remap(old.parent.id)
            old_parent = changes.renamed.get(old_parent, old_parent) if old_parent else None
            if old.kind != symbol.kind or old_parent != parent:
                continue
            if mine is None:
                mine = new_shapes.digest(symbol, "nameless").value
            if old_shapes.digest(old, "nameless").value != mine:
                continue
            mapped = remap(old.id)
            changes.renamed[mapped] = symbol.id
            changes.statuses[symbol.id] = SymbolChange("added", {"renamedFrom": mapped})
            candidates.remove(old)
            break


def _count_descendants(changes: FileChanges, working: Module | None) -> None:
    """ChangeDetail.changedDescendants over the merged tree of working symbols and ghosts."""
    children: dict[str | None, list[tuple[str, bool]]] = {}
    if working is not None:
        for symbol in working.symbols:
            parent = None if symbol.parent is None else symbol.parent.id
            status = changes.statuses.get(symbol.id)
            changed = status is not None and status.status in CHANGED
            children.setdefault(parent, []).append((symbol.id, changed))
    for ghost in changes.ghosts:
        children.setdefault(ghost.parent, []).append((ghost.id, True))
    totals: dict[str, int] = {}
    roots = [node_id for node_id, _ in children.get(None, [])]
    # Post-order without recursion: a node's total needs its children's.
    stack: list[tuple[str, bool]] = [(node_id, False) for node_id in roots]
    while stack:
        node_id, done = stack.pop()
        kids = children.get(node_id, [])
        if not done:
            stack.append((node_id, True))
            stack.extend((kid, False) for kid, _ in kids)
            continue
        total = sum(totals.get(kid, 0) + (1 if changed else 0) for kid, changed in kids)
        totals[node_id] = total
        if total:
            changes.descendants[node_id] = total


# --- diff/compare -----------------------------------------------------------------------------


def analyze(params: DiffCompareParams, job: Job) -> ChangeSummary:
    """The outline of params.source, compared with params.base when it is given."""
    source = params["source"]
    path = source["file"]
    root = params["workspace"]["root"] if "workspace" in params else None
    roots = SourceRoots(root)
    name = roots.module_name(path)
    parsed = job.workspace(source=source, root=root).load(path)
    working = None if parsed is None else Module(name, parsed, root=root)
    base = params.get("base")
    revision = None if base is None else base["revision"]
    old: Module | None = None
    old_source: ParsedSource | None = None
    if base is not None and base["text"] is not None:
        base_file = base.get("file", path)
        old_source = job.sources.load(base_file, base["text"])
        old = Module(roots.module_name(base_file), old_source, root=root)
    job.checkpoint()
    diagnostics: list[Diagnostic] = []
    if working is not None:
        diagnostics.extend(working.source.diagnostics())
        diagnostics.extend(working.symbols.diagnostics())
    if old_source is not None:
        diagnostics.extend(old_source.diagnostics(revision=revision))
    summary: ChangeSummary = {
        "schemaVersion": 2,
        "file": path,
        "module": name.name,
        "symbols": [],
        "hunks": [],
        "diagnostics": diagnostics,
        "meta": job.meta(base_revision=revision),
    }
    if revision is None:
        summary["symbols"] = list(outline(working, None, None))
        return summary
    summary["baseRevision"] = revision
    changes = compare_modules(working, old)
    summary["symbols"] = list(outline(working, changes, revision))
    working_text = None if working is None else working.source.text
    summary["hunks"] = hunks(None if old is None else old.source.text, working_text)
    return summary


def outline(
    working: Module | None, changes: FileChanges | None, revision: str | None
) -> Iterator[Node]:
    """The symbol nodes of ``working`` in source order, each followed by the ghosts whose parent
    it is (after its own children); with ``changes``, their status and details."""
    ghosts: dict[str | None, list[Ghost]] = {}
    for ghost in () if changes is None else changes.ghosts:
        ghosts.setdefault(ghost.parent, []).append(ghost)
    roots: list[Symbol | Ghost] = []
    if working is not None:
        roots.append(working.symbols.module)
    roots.extend(ghosts.get(None, []))
    stack: list[Symbol | Ghost] = list(reversed(roots))
    while stack:
        item = stack.pop()
        if isinstance(item, Ghost):
            assert revision is not None  # noqa: S101 - ghosts exist only with a base
            assert changes is not None  # noqa: S101
            yield ghost_node(item, revision, changes.ghost_detail(item.id))
            stack.extend(reversed(ghosts.get(item.id, [])))
            continue
        node = symbol_node(item)
        if changes is not None:
            found = changes.change_of(item.id)
            if found is not None:
                node["change"], detail = found
                if detail:
                    node["changeDetail"] = detail
        yield node
        stack.extend(reversed([*item.children, *ghosts.get(item.id, [])]))


def symbol_node(symbol: Symbol) -> Node:
    """The outline node of a symbol of the working text."""
    node: Node = {
        "id": symbol.id,
        "kind": symbol.kind,
        "label": symbol.name if symbol.parent else symbol.id.removeprefix("py:"),
    }
    if symbol.parent is not None:
        node["parent"] = symbol.parent.id
    node["range"] = symbol.range
    if symbol.selection_range is not None:
        node["selectionRange"] = symbol.selection_range
    return node


def ghost_node(ghost: Ghost, revision: str, detail: ChangeDetail | None = None) -> Node:
    """The node of a symbol that only the base version has: deleted, its ranges in the base
    revision's text of the file as the base version named it."""
    symbol = ghost.symbol
    node: Node = {
        "id": ghost.id,
        "kind": symbol.kind,
        "label": symbol.name if symbol.parent else ghost.id.removeprefix("py:"),
    }
    if ghost.parent is not None:
        node["parent"] = ghost.parent
    node["range"] = in_revision(symbol.range, revision)
    if symbol.selection_range is not None:
        node["selectionRange"] = in_revision(symbol.selection_range, revision)
    node["change"] = "deleted"
    if detail:
        node["changeDetail"] = detail
    return node


def in_revision(where: Range, revision: str) -> Range:
    """``where`` as a range of the base revision's text."""
    return graph.text_range(where["file"], where["start"], where["end"], revision=revision)
