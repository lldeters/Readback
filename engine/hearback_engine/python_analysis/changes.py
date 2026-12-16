"""Change detection: diff/compare and the comparison of every view with a base (spec 5.4, D06,
P1-041, P1-042, P1-045, P1-049, ADR 016).

**What counts as modified (D06).** A symbol (module, class, function, method, property) is
modified if and only if the position-free syntax tree of its own part differs between the base
and the working text. Its own part is its definition (every part of a folded symbol: overload
stubs, property accessors) with each nested definition replaced by a placeholder that names it,
in order, so a container counts only its own statements. Line hunks and identical lines play no
part in the verdict. The trees are compared through a digest of a walk over their fields, the
attributes (positions) left out, as ``ast.dump(include_attributes=False)`` writes them but
without its version-dependent spelling. A None is a value like any other, also in a list
(``kw_defaults`` holds one for each keyword-only parameter without a default, a dict's ``keys``
one for each ``**``), so an edit that only moves such a None, as from ``def f(*, a=1, b)`` to
``def f(*, a, b=1)``, is modified (ADR 016). Digests are never kept across interpreters, and
between requests only those of base versions (BaseModules, below).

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
without it a 20,000-line file with repeated lines takes most of a minute. A large middle is
anchored first at the lines that occur once on each side (opcodes()), because the matcher takes
quadratic time when few long runs match: a reformat that changes every other line of 20,000
took 19 s.

diff/compare (analyze()) returns the outline of one file: the module, its classes, functions,
methods and properties in source order, each deleted one after the definitions of its parent,
with change status and details when the request has a base, and the hunks.

**A base in every view** (Versions). params.base gives the base version of the source file and
WorkspaceFiles.baseRevision, bases and omittedBases that of the folder; every other file is the
same in both versions. A view builds its document of both versions and merges them
(Versions.merge()):

- A symbol node (module, class, function, method, property) takes the D06 status of its symbol;
  every other node (an attribute, a placeholder, an external package, an exception) is added,
  unchanged or modified as the base's node of the same id is missing, equal or different, its
  positions left out and the ids it names mapped.
- Nodes that only the base document has come back as ghosts when their symbol (or file) was
  deleted; their ranges, and those in their props and in the evidence of deleted edges, are
  positions in the base revision. A node that still exists joins only as the end of a deleted
  edge or as a container on the chain of parents of a ghost or of such an end, with its ranges
  in the working text (its props stay the base document's).
- Nodes of the two versions with one id but different kinds are different nodes when the base
  node is deleted (a deleted module whose import finds an external package now, an attribute
  replaced by a property): the working node is compared as if the base lacked it, and the base
  node comes back as a ghost with its id and the suffix ``~<kind>`` (apart_id()), in its edges
  and as its members' parent. A symbol whose kind changed but that its file still has (a method
  that became a property) stays one node, as diff/compare has it.
- An edge is compared by id; one only one document has is added or deleted when the other
  version's analysis looked at its source's code (each view says what it looked at), so that an
  edge the other version never searched for gets the status of its source.
- Nodes in a file whose changes are unknown get no status, and edges with such an end neither: a
  file in omittedBases, and a file one of whose versions has no syntax tree. Both are the same in
  the two versions' analyses (Versions.load_base()), so the calls and imports into them compare
  as they are; the base's syntax error is a base-syntax-error with the revision on its range.

The views add their own parts: the state matrix's cells (class anatomy), the hops of both
versions (call graph), the statement alignment (control flow) and the file statuses (module
graph). Jedi is never asked about base code: it reads the working tree from disk.

**Between requests** the session keeps, per changed file and without syntax trees, what its
comparison yielded (ComparisonCache, FileRecord): a request that compares the same two texts
again parses neither. The module graph and the call graph compare files anew only during the
first COMPARE_BUDGET_MS of a request, and in any case during COMPARE_SHARE_MS from the first
changed file they take that no request of the session took before (FileRecord.taken); the
changed files they reach after that without a kept comparison stay uncompared for that request,
like omitted ones (Versions.left_uncompared()). The request's own file (params.source) is always
compared. So every request that reaches a file the session never took takes at least one, also
when the view's own work used up the budget; a file a request took without comparing it (a base
module it only loaded) never starts the share again; and once the session has taken every file
a request reaches, that request compares all that it needs.

diff/compare also keeps the base version's module with its digests and own lines (BaseModules),
keyed by the folder, the base path, the module name, the SHA-256 of the base text and the engine
version: the base does not change while the user edits the working text, so a request with a new
working text builds and digests only that text. Whatever the engine keeps of a working text (its
parse in the parse cache, its summary in the workspace index, Jedi's answers for its calls, a
compared view's FileRecord) is keyed by or checked against the text's SHA-256, so every edit misses
it; BaseModules keeps only what it derives from base texts.
"""

from __future__ import annotations

import ast
import bisect
import copy
import difflib
import hashlib
import re
from collections.abc import Callable, Hashable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from functools import cached_property
from typing import TYPE_CHECKING, Final, Literal, Protocol, cast

from hearback_engine import ENGINE_VERSION, graph
from hearback_engine.cache import LruCache
from hearback_engine.python_analysis.facts import class_assignments
from hearback_engine.python_analysis.modules import (
    Module,
    ModuleMap,
    Resolver,
    SourceRoots,
    relative_path,
    strip_suffix,
)
from hearback_engine.python_analysis.positions import strip_bom
from hearback_engine.python_analysis.source import text_digest
from hearback_engine.python_analysis.symbols import (
    DEFINITION_TYPES,
    Symbol,
    assigned_names,
    edge_id,
)
from hearback_engine.python_analysis.workspace_index import FileSummary, Lookup, summarize

if TYPE_CHECKING:
    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        ChangeDetail,
        ChangeStatus,
        ChangeSummary,
        Diagnostic,
        Edge,
        GraphDocument,
        Hunk,
        Node,
        Range,
    )
    from hearback_engine.protocol import (
        BaseVersion,
        DiffCompareParams,
        SourceFile,
        WithheldFile,
        WorkspaceFiles,
    )
    from hearback_engine.python_analysis.modules import ModuleName
    from hearback_engine.python_analysis.positions import LineIndex
    from hearback_engine.python_analysis.source import ParsedSource
    from hearback_engine.workspace import Workspace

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


def hunks(
    base: str | None, working: str | None, checkpoint: Callable[[], None] | None = None
) -> list[Hunk]:
    """The changed runs of lines between ``base`` and ``working`` (None: the file is missing);
    ``checkpoint`` runs between the parts of a large comparison (opcodes())."""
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
    found: list[Hunk] = []
    for tag, i1, i2, j1, j2 in opcodes(old_middle, new_middle, checkpoint):
        if tag == "equal":
            continue
        found.append(
            {
                "base": {"start": start + i1, "count": i2 - i1},
                "working": {"start": start + j1, "count": j2 - j1},
            }
        )
    return found


Opcode = tuple[str, int, int, int, int]
# Above this product of the lengths of two sequences, opcodes() anchors them first; above it
# for a gap between anchors, the gap is one change. SequenceMatcher takes quadratic time when
# few long matches exist (every other line changed): 20,000 such lines took 19 s.
MATCH_LIMIT: Final = 1_000_000


def opcodes(
    a: Sequence[Hashable], b: Sequence[Hashable], checkpoint: Callable[[], None] | None = None
) -> list[Opcode]:
    """difflib.SequenceMatcher(None, a, b).get_opcodes(), in bounded time. Sequences whose
    lengths multiply to at most MATCH_LIMIT go to the matcher directly. Larger ones are anchored
    first, as patience diff does: the items that occur exactly once in each, kept in a longest
    increasing run of their positions, are equal; the matcher compares each gap between two
    anchors (``checkpoint`` before each), and a gap whose lengths still multiply to more than
    MATCH_LIMIT is one change."""
    if len(a) * len(b) <= MATCH_LIMIT:
        return _matched(a, b, 0, 0)
    found: list[Opcode] = []
    i = j = 0
    for anchor_i, anchor_j in [*_anchors(a, b), (len(a), len(b))]:
        if checkpoint is not None:
            checkpoint()
        found.extend(_gap(a, b, (i, anchor_i, j, anchor_j)))
        if anchor_i < len(a):
            found.append(("equal", anchor_i, anchor_i + 1, anchor_j, anchor_j + 1))
        i, j = anchor_i + 1, anchor_j + 1
    return _joined(found)


def _anchors(a: Sequence[Hashable], b: Sequence[Hashable]) -> list[tuple[int, int]]:
    """The pairs of positions of the items that occur exactly once in ``a`` and in ``b``, as many
    as keep both positions increasing (patience sorting, O(n log n))."""
    counts: dict[Hashable, list[int]] = {}
    for index, item in enumerate(a):
        counts.setdefault(item, [0, 0, index])[0] += 1
    for index, item in enumerate(b):
        entry = counts.get(item)
        if entry is not None:
            entry[1] += 1
            if entry[1] == 1:
                entry.append(index)
    pairs = sorted((entry[2], entry[3]) for entry in counts.values() if entry[:2] == [1, 1])
    # The longest increasing run of the b positions: piles of patience sorting with back links.
    tops: list[int] = []  # the b position on top of each pile
    top_index: list[int] = []  # the index into pairs of each pile's top
    back: list[int] = []
    for index, (_, position) in enumerate(pairs):
        pile = bisect.bisect_left(tops, position)
        if pile == len(tops):
            tops.append(position)
            top_index.append(index)
        else:
            tops[pile] = position
            top_index[pile] = index
        back.append(top_index[pile - 1] if pile else -1)
    run: list[tuple[int, int]] = []
    index = top_index[-1] if top_index else -1
    while index >= 0:
        run.append(pairs[index])
        index = back[index]
    run.reverse()
    return run


def _gap(
    a: Sequence[Hashable], b: Sequence[Hashable], gap: tuple[int, int, int, int]
) -> list[Opcode]:
    """The opcodes of a[i1:i2] against b[j1:j2] for the ``gap`` (i1, i2, j1, j2), in the
    positions of ``a`` and ``b``."""
    i1, i2, j1, j2 = gap
    if i1 == i2 and j1 == j2:
        return []
    if i1 == i2:
        return [("insert", i1, i2, j1, j2)]
    if j1 == j2:
        return [("delete", i1, i2, j1, j2)]
    if (i2 - i1) * (j2 - j1) > MATCH_LIMIT:
        return [("replace", i1, i2, j1, j2)]
    return _matched(a[i1:i2], b[j1:j2], i1, j1)


def _matched(a: Sequence[Hashable], b: Sequence[Hashable], i: int, j: int) -> list[Opcode]:
    """difflib's opcodes of ``a`` against ``b``, moved by ``i`` and ``j``."""
    matcher = difflib.SequenceMatcher(None, a, b)
    return [(tag, i + k1, i + k2, j + l1, j + l2) for tag, k1, k2, l1, l2 in matcher.get_opcodes()]


def _joined(found: list[Opcode]) -> list[Opcode]:
    """``found`` with adjacent equal runs joined, as SequenceMatcher reports them."""
    joined: list[Opcode] = []
    for opcode in found:
        if joined and opcode[0] == "equal" and joined[-1][0] == "equal":
            tag, i1, _, j1, _ = joined[-1]
            joined[-1] = (tag, i1, opcode[2], j1, opcode[4])
        else:
            joined.append(opcode)
    return joined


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
    It collects the tokens of every root (_OwnWalk) and hashes them at once: the digest is the
    SHA-256 of each token followed by a NUL byte.
    """
    walk = _OwnWalk(name=name, docstring=docstring, imports=imports, members=members)
    for root in symbol.nodes:
        walk.tokens.append(_PART)
        walk.run(root)
    tokens = walk.tokens
    data = "\x00".join(tokens) + "\x00" if tokens else ""
    return _Digest(
        hashlib.sha256(data.encode("utf-8", "surrogatepass")).hexdigest(),
        tuple(sorted(walk.imports_found)),
        tuple(sorted(walk.members_found)),
    )


# How own_digest() writes a node of a class: the tokens that open it, joined by NUL as the digest
# joins all tokens, and its fields, each with the token that names it and that token followed by
# the start of a list; for a class without fields (Load, Add, Eq, ...) all its tokens, joined,
# and None.
_Layout = tuple[str, tuple[tuple[str, str, str], ...] | None]
_LAYOUTS: dict[type[ast.AST], _Layout] = {}

# A field that a node lacks, and for the walks "nothing to leave out" of a list: None cannot mean
# that, since a list of the tree holds None as a value.
_MISSING: Final = object()


def _layout(cls: type[ast.AST]) -> _Layout:
    found: _Layout = (f"{cls.__name__}\x00{_OPEN}\x00{_CLOSE}", None)
    if cls._fields:
        fields = tuple((key, f"\x02{key}=", f"\x02{key}=\x00{_LIST}") for key in cls._fields)
        found = (f"{cls.__name__}\x00{_OPEN}", fields)
    _LAYOUTS[cls] = found
    return found


@dataclass(slots=True)
class _OwnWalk:
    """The walk of own_digest() over the roots of one symbol: its options, the tokens of the
    nodes in field order (those of _expand(), several of them joined by NUL where no node to walk
    lies between them), and the import statements and member names it set aside."""

    name: bool
    docstring: bool
    imports: bool
    members: bool
    tokens: list[str] = field(default_factory=list)
    imports_found: list[str] = field(default_factory=list)
    members_found: list[str] = field(default_factory=list)

    def run(self, root: ast.AST) -> None:
        """Add the tokens of ``root``. A node writes its tokens up to its first child with fields
        of its own, which it leaves on the stack with everything after it; children without
        fields are written in place."""
        append = self.tokens.append
        skipped = _MISSING if self.docstring else _docstring_or_missing(root)
        stack: list[ast.AST | str] = [root]
        while stack:
            item = stack.pop()
            if isinstance(item, str):
                append(item)
            elif item is root:
                # A list of the root leaves out its docstring, as _expand() does.
                stack.extend(reversed(self._write(item, skipped, name=self.name)))
            elif not self._set_aside(item):
                stack.extend(reversed(self._write(item, _MISSING, name=True)))

    def _write(self, node: ast.AST, skip: object, *, name: bool) -> list[ast.AST | str]:
        """Write the tokens of ``node`` up to its first child to walk, and return that child
        with everything after it, in order. ``skip`` is left out of the node's lists (_MISSING
        for nothing; a None in a list is written as any other value), and without ``name`` its
        field ``name`` is."""
        append = self.tokens.append
        later: list[ast.AST | str] = []
        opening, fields = _LAYOUTS.get(type(node)) or _layout(type(node))
        append(opening)
        if fields is None:
            return later
        # Only strings go to the tokens: the first child to walk switches to ``later``.
        sink = cast("Callable[[ast.AST | str], None]", append)
        for key, token, list_token in fields:
            value = getattr(node, key, _MISSING)
            if value is _MISSING or (key == "name" and not name):
                continue
            elements: list[object] | tuple[object]
            if isinstance(value, list):
                sink(list_token)
                elements, dropped = value, skip
            else:
                sink(token)
                elements, dropped = (value,), _MISSING
            for element in elements:
                if element is dropped:
                    continue
                if not isinstance(element, ast.AST):
                    sink(repr(element))
                    continue
                whole, inner = _LAYOUTS.get(type(element)) or _layout(type(element))
                if inner is None:
                    sink(whole)
                else:
                    sink = later.append
                    sink(element)
            if elements is value:
                sink(_END_LIST)
        sink(_CLOSE)
        return later

    def _set_aside(self, item: ast.AST) -> bool:
        """Write the placeholder of a nested definition, or with ``imports`` of an import
        statement, collecting what the options collect; False for any other node."""
        if isinstance(item, DEFINITION_TYPES):
            if self.members:
                self.members_found.append(item.name)
                self.tokens.append("\x01def")
            else:
                self.tokens.append(f"\x01def:{item.name}")
            return True
        if self.imports and isinstance(item, ast.Import | ast.ImportFrom):
            self.imports_found.append(_normalized_import(item))
            self.tokens.append("\x01import")
            return True
        return False


def node_digest(node: ast.AST, *, skip: frozenset[str] = frozenset()) -> str:
    """The digest of one syntax tree without its positions, the fields in ``skip`` of ``node``
    itself left out (a compound statement's blocks, for its header). Iterative, like
    own_digest()."""
    digest = hashlib.sha256()
    stack: list[ast.AST | str] = [node]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            digest.update(item.encode("utf-8", "surrogatepass"))
            digest.update(b"\x00")
            continue
        parts = _expand(item, node, name=True, docstring=True)
        if item is node and skip:
            parts = _without_fields(parts, skip)
        stack.extend(reversed(parts))
    return digest.hexdigest()


def _without_fields(parts: list[ast.AST | str], skip: frozenset[str]) -> list[ast.AST | str]:
    """The tokens of _expand() without the fields named in ``skip``."""
    kept: list[ast.AST | str] = []
    dropping = False
    depth = 0
    for part in parts:
        if isinstance(part, str) and depth == 0:
            if part == _CLOSE:
                dropping = False
            elif part.startswith("\x02") and part.endswith("="):
                dropping = part[1:-1] in skip
        if isinstance(part, str) and part == _LIST:
            depth += 1
        elif isinstance(part, str) and part == _END_LIST:
            depth -= 1
            if dropping and depth == 0:
                continue
        if not dropping:
            kept.append(part)
    return kept


def _expand(node: ast.AST, root: ast.AST, *, name: bool, docstring: bool) -> list[ast.AST | str]:
    """The tokens and child nodes of ``node`` in field order."""
    items: list[ast.AST | str] = [type(node).__name__, _OPEN]
    skipped = _MISSING if docstring or node is not root else _docstring_or_missing(node)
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


def _docstring_or_missing(node: ast.AST) -> object:
    """docstring_of(), or _MISSING for a node without a docstring: None is a value that a list of
    a syntax tree holds (``kw_defaults``, the keys of a dict with ``**``), never one to skip. The
    lists of the roots that own_digest() walks, a module, class or function (their bodies, type
    ignores, bases, keywords, decorators and type parameters), never hold None, so there _MISSING
    only treats a root's lists like those below it, where a None occurs."""
    found = docstring_of(node)
    return _MISSING if found is None else found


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


class Shapes:
    """The digests and own lines of one module's symbols, computed once and on demand. Each is
    kept only once it is complete, so a request that stops between two of them leaves no partial
    one behind (BaseModules keeps the shapes of base versions between requests)."""

    def __init__(self, module: Module) -> None:
        self.module = module
        self._digests: dict[tuple[str, str], _Digest] = {}
        self._lines: dict[str, list[str]] = {}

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
        """own_lines() of ``symbol``; the caller must not change the list."""
        found = self._lines.get(symbol.id)
        if found is None:
            found = self._lines[symbol.id] = own_lines(symbol, self.module.source.lines)
        return found


# The base versions whose modules and shapes an engine session keeps (BaseModules): the bases of the
# files the user is editing, within a quarter of the parse cache's text. An entry holds the base's
# parse and its module, digests and own lines, which tracemalloc puts at 52 bytes per code point of
# the text on 3.10 and 64 on 3.15 for the perf fixture's code, 20 to 39 for standard library files,
# and 106 and 145 for dense arithmetic code. So at its budget of 1 Mi code points the map holds
# about 52 MiB on 3.10 and 64 MiB on 3.15 of code like the fixture's, and about 106 and 145 MiB of
# dense code; 2 Mi, the budget it started with, would double that. The parse cache shares an entry's
# parse while it keeps the same text, and holds a second parse of it once a request loads the text
# again after the parse cache let it go.
BASE_CAPACITY: Final = 32
BASE_BUDGET: Final = 1024 * 1024

# (folder, base path, module name, SHA-256 of the base text, engine version)
BaseKey = tuple[str | None, str, "ModuleName", str, str]


class BaseModules:
    """The modules of base versions with their Shapes, kept between the requests of an engine
    session (analysis.Session.bases) in a bounded LRU map, like the parse cache.

    A base text does not change while the user edits the working text, so diff/compare builds
    the base module and digests its symbols once rather than with every edit. An entry is keyed
    by everything its module and digests depend on: the folder (ids are unique only within it),
    the base path, the module name (a package's ``__init__.py`` resolves relative imports from
    itself), the SHA-256 of the base text, which the parse cache computed, and the engine
    version. The interpreter is the engine process's own and never changes for the map. Only
    base texts with a syntax tree are kept; the working text, which changes with every edit, is
    built and digested anew by each request, as P1-130 measures it. An entry is stored only once
    its module is complete; its Shapes fill on demand, each digest once it is complete.
    """

    def __init__(
        self,
        capacity: int = BASE_CAPACITY,
        budget: int = BASE_BUDGET,
        *,
        engine_version: str = ENGINE_VERSION,
    ) -> None:
        self.store: LruCache[BaseKey, Shapes] = LruCache(
            capacity, budget=budget, weigh=lambda shapes: len(shapes.module.source.text)
        )
        self.engine_version = engine_version

    def key(self, root: str | None, name: ModuleName, source: ParsedSource) -> BaseKey:
        return (root, source.file, name, source.digest, self.engine_version)

    def shapes(self, name: ModuleName, source: ParsedSource, *, root: str | None) -> Shapes:
        """The module ``name`` of a base version's parsed text ``source`` in the folder ``root``,
        with its shapes: the kept ones, or new ones, kept when the text has a syntax tree."""
        if source.tree is None:
            return Shapes(Module(name, source, root=root))
        key = self.key(root, name, source)
        found = self.store.get(key)
        if found is None:
            found = Shapes(Module(name, source, root=root))
            self.store.put(key, found)
        return found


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
    # Maps an id of the base version into the working namespace, and back (a renamed file).
    remap: Callable[[str], str] = field(default=lambda symbol_id: symbol_id)
    unmap: Callable[[str], str] = field(default=lambda symbol_id: symbol_id)
    # Both versions are the same text: every symbol is unchanged.
    identical: bool = False

    @cached_property
    def ghost_ids(self) -> frozenset[str]:
        """The ids of the ghosts, once the comparison is complete."""
        return frozenset(ghost.id for ghost in self.ghosts)

    @cached_property
    def _renamed_from(self) -> dict[str, str]:
        return {new: old for old, new in self.renamed.items()}

    def base_id(self, symbol_id: str) -> str:
        """The base version's id of a working symbol: a renamed symbol's old id, a renamed
        file's old module prefix."""
        return self.unmap(self._renamed_from.get(symbol_id, symbol_id))

    def change_of(self, symbol_id: str) -> tuple[ChangeStatus, ChangeDetail] | None:
        """The status and details of a working symbol; None when the file is not comparable."""
        if self.identical:
            return "unchanged", {}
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

    def light(self) -> FileChanges:
        """This comparison without the ghosts' symbols, and so without syntax trees, for keeping
        between requests (ComparisonCache): the ghosts' ids and details stay."""
        if not self.ghosts:
            return self
        ids = self.ghost_ids
        found = replace(self, ghosts=[])
        found.__dict__["ghost_ids"] = ids  # the cached_property, computed from the ghosts
        return found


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


def compare_modules(
    working: Module | None, base: Module | None, *, base_shapes: Shapes | None = None
) -> FileChanges:
    """The changes from ``base`` to ``working``; None stands for a file missing on that side.
    ``base_shapes`` are the kept shapes of ``base`` (BaseModules), if any."""
    if working is not None and base is not None:
        remap = prefix_remap(base.name.name, working.name.name)
        unmap = prefix_remap(working.name.name, base.name.name)
    else:
        remap = unmap = _identity
    changes = FileChanges(remap=remap, unmap=unmap)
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
    old_shapes = base_shapes if base_shapes is not None and base_shapes.module is base else None
    _compare(changes, working, base, old_shapes or Shapes(base))
    _count_descendants(changes, working)
    return changes


def _identity(symbol_id: str) -> str:
    return symbol_id


# The comparison of a file whose two versions are the same text.
IDENTICAL: Final = FileChanges(identical=True)


def _compare(changes: FileChanges, working: Module, base: Module, old_shapes: Shapes) -> None:
    remap = changes.remap
    new_shapes = Shapes(working)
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


def _verdict(new: Symbol, old: Symbol, new_shapes: Shapes, old_shapes: Shapes) -> SymbolChange:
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
    new_shapes: Shapes,
    old_shapes: Shapes,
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
    old_shapes: Shapes | None = None
    if base is not None and base["text"] is not None:
        base_file = base.get("file", path)
        old_source = job.sources.load(base_file, base["text"])
        old_shapes = job.session.bases.shapes(roots.module_name(base_file), old_source, root=root)
        old = old_shapes.module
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
    changes = compare_modules(working, old, base_shapes=old_shapes)
    summary["symbols"] = list(outline(working, changes, revision))
    working_text = None if working is None else working.source.text
    summary["hunks"] = hunks(None if old is None else old.source.text, working_text, job.checkpoint)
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
    """``where`` as a range of the base revision's text, with positions of its own: ``where``
    may belong to a base module that the session keeps (BaseModules), which a result that a
    caller changes in place must not change."""
    start, end = where["start"].copy(), where["end"].copy()
    return graph.text_range(where["file"], start, end, revision=revision)


# --- The base version of a request ------------------------------------------------------------


class Index(Protocol):
    """Where the views find the summaries of the files (workspace_index.WorkspaceIndex)."""

    def lookup(
        self, root: str | None, path: str, workspace: Workspace, name: ModuleName
    ) -> Lookup: ...


class BaseIndex:
    """The summaries of the base version: those of a file with a base are built from the base
    version (Versions.load_base()) and kept in the session's FileRecord of the file, so the
    workspace index keeps the working version's; every other file is the same in both versions.
    A file that the request leaves uncompared (Versions.left_uncompared()) takes the working
    version's summary, as an omitted file does."""

    def __init__(self, index: Index, versions: Versions) -> None:
        self.index = index
        self.versions = versions
        self.changed = {base.path for base in versions.bases.values()}

    def lookup(self, root: str | None, path: str, workspace: Workspace, name: ModuleName) -> Lookup:
        if path in self.changed:
            versions = self.versions
            working_path = versions.working_path(path)
            if versions.left_uncompared(working_path):
                working_name = versions.working_resolver.modules.name_of(working_path)
                return self.index.lookup(root, working_path, versions.working, working_name)
            record = versions.record(working_path)
            assert record is not None  # noqa: S101 - not left uncompared
            if record.summary is not None:
                return Lookup(record.summary, reused=True)
            module = versions.base_resolver.module_at(path)
            if module is not None:
                record.summary = summarize(module)
                return Lookup(record.summary, parsed=True)
        return self.index.lookup(root, path, workspace, name)


# The changed files whose comparison an engine session keeps (ComparisonCache).
COMPARISON_CAPACITY: Final = 5_000
# How long a request of the module graph or the call graph may compare files that the session
# has not compared before, in milliseconds since the request started: the files after that are
# left uncompared for this request (changes-partial), and later requests of the session go on
# (COMPARE_SHARE_MS). The host gives up on a request after engine.timeoutMs, 30 s by default.
COMPARE_BUDGET_MS: Final = 15_000
# How long such a request may compare files anew in any case, in milliseconds since it took the
# first changed file that no request of the session took before (FileRecord.taken): when the
# view's own work (the working call graph, which no cache keeps) used up COMPARE_BUDGET_MS
# before that, the request still takes that file and those it reaches within the share. A file
# an earlier request took without comparing it (a base module it only loaded) never starts the
# share, so every request that reaches a file the session never took takes at least one, and
# once the session has taken every file a request reaches, that request compares all it needs.
COMPARE_SHARE_MS: Final = 2_000

# (folder, working path, SHA-256 of the working text, base path, SHA-256 of the base text,
# working module, base module); None for a missing text.
RecordKey = tuple[str | None, str, str | None, str, str | None, str, str]


@dataclass
class FileRecord:
    """What an engine session keeps about one changed file between requests, without syntax
    trees, each part filled when a request first needs it: its comparison (FileChanges.light()),
    its status as a whole (Versions.file_change()), the base version's summary (BaseIndex) and
    the problems of its base text, without the revision. ``taken``: a request took the file
    (Versions.left_uncompared()), also when it only loaded its base module and never compared
    it; such a file no longer starts a request's share (COMPARE_SHARE_MS)."""

    changes: FileChanges | None = None
    file_change: tuple[ChangeStatus, ChangeDetail] | None = None
    file_change_known: bool = False
    summary: FileSummary | None = None
    problems: list[Diagnostic] | None = None
    taken: bool = False


class ComparisonCache:
    """The FileRecords of an engine session (analysis.Session.comparisons), keyed by the content
    and module names of both versions of a file: a request that compares the same versions again
    parses neither, which a source cache of 64 entries cannot promise for thousands of files."""

    def __init__(self, capacity: int = COMPARISON_CAPACITY) -> None:
        self.records: LruCache[RecordKey, FileRecord] = LruCache(capacity)


# The node kinds that are symbols: their status is the D06 verdict of their definition.
SYMBOL_KINDS: Final = frozenset({"module", "class", "function", "method", "property"})
# Keys whose values are positions: a comparison of nodes and edges leaves them out.
_POSITION_KEYS: Final = frozenset({"range", "selectionRange", "evidence"})
# The characters after which an id that embeds a symbol's id goes on.
_SEPARATORS: Final = frozenset("/.~")


@dataclass(frozen=True, slots=True)
class FileBase:
    """The base version of one file: its path there and its text (None: the base lacks it)."""

    path: str
    text: str | None
    revision: str


# What became of a base node that the working document lacks.
Fate = Literal["deleted", "exists", "unknown"]


class Versions:
    """The two versions of a request's files (ADR 012, ADR 016): the working version the request
    describes and the base version that params.base and the workspace's bases give. Every file
    without a base is the same in both, a file in omittedBases gets no change status, and the
    comparisons of the files are computed on demand and kept for the request.
    """

    def __init__(  # noqa: PLR0913 - the parts of one comparison
        self,
        job: Job,
        working: Workspace,
        *,
        revision: str,
        bases: dict[str, FileBase],
        omitted: Iterable[str] = (),
        withheld: Iterable[WithheldFile] = (),
        resolver: Resolver | None = None,
        source: str | None = None,
        budget_ms: int | None = None,
        share_ms: int = COMPARE_SHARE_MS,
    ) -> None:
        """``source``: the request's own file (params.source), which is compared whatever the
        budget. ``budget_ms``: how long since the request started it may compare files that the
        session has not compared before, None for no limit; ``share_ms``: how long since it took
        the first file that no request of the session took before it may do so in any case
        (left_uncompared())."""
        self.job = job
        self.revision = revision
        self.working = working
        self.root = working.root
        # By working path (the last path of a deleted file).
        self.bases = bases
        self.omitted = frozenset(omitted)
        live = set(working.paths)
        # Files the base has that the working tree lacks, by their last path.
        self.deleted = {path: base for path, base in bases.items() if path not in live}
        self._to_working = {base.path: path for path, base in bases.items()}
        files: list[str] = []
        texts: dict[str, str | None] = {}
        for path in working.paths:
            base = bases.get(path)
            if base is None:
                files.append(path)
                text = working.text(path)  # the host's text of a dirty document
                if text is not None:
                    texts[path] = text
            elif base.text is not None:
                files.append(base.path)
                texts[base.path] = base.text
        for base in self.deleted.values():
            if base.text is not None:
                files.append(base.path)
                texts[base.path] = base.text
        from hearback_engine.workspace import Workspace  # noqa: PLC0415 - it imports this module

        withheld_sizes = {entry["file"]: entry["size"] for entry in withheld}
        self.base = Workspace(
            job.sources,
            root=working.root,
            files=files,
            texts=texts,
            withheld={path: size for path, size in withheld_sizes.items() if path not in bases},
        )
        self.working_resolver = resolver if resolver is not None else Resolver.of(working)
        self.base_resolver = Resolver(ModuleMap.of(self.base), self.load_base)
        self._changes: dict[str, FileChanges] = {}
        self._cache = job.session.comparisons
        self.source = source
        self._budget_ms = budget_ms
        self._share_ms = share_ms
        # When (job.elapsed_ms()) the request took the first file that no request of the session
        # took before (FileRecord.taken): its share starts there.
        self._first_new_ms: float | None = None
        # The session's records of the changed files this request used, and the digests of both
        # versions.
        self._records: dict[str, FileRecord] = {}
        self._digests: dict[str, tuple[str | None, str | None]] = {}
        # The changed files this request left uncompared because its budget was spent, and those
        # it compares (left_uncompared() decides once per file).
        self.deferred: set[str] = set()
        self._taken: set[str] = set()
        # The base paths for which load_base() gave the working version.
        self._stand_ins: set[str] = set()

    @classmethod
    def of(  # noqa: PLR0913 - the parts of the request's params
        cls,
        job: Job,
        working: Workspace,
        *,
        source: SourceFile | None = None,
        base: BaseVersion | None = None,
        workspace: WorkspaceFiles | None = None,
        resolver: Resolver | None = None,
        budget_ms: int | None = None,
        share_ms: int = COMPARE_SHARE_MS,
    ) -> Versions | None:
        """The comparison of a request, None when it does not compare. ``base`` compares the
        source file and takes precedence over its entry in the workspace's bases; the source
        file is compared whatever the budget."""
        revision = None if workspace is None else workspace.get("baseRevision")
        if revision is None and base is not None:
            revision = base["revision"]
        if revision is None:
            return None
        bases: dict[str, FileBase] = {}
        omitted: set[str] = set()
        if workspace is not None:
            for entry in workspace.get("bases", ()):
                found = entry["base"]
                bases[entry["file"]] = FileBase(
                    found.get("file", entry["file"]), found["text"], found["revision"]
                )
            omitted.update(workspace.get("omittedBases", ()))
        if source is not None and base is not None:
            path = source["file"]
            bases[path] = FileBase(base.get("file", path), base["text"], base["revision"])
            omitted.discard(path)
        return cls(
            job,
            working,
            revision=revision,
            bases=bases,
            omitted=omitted,
            withheld=() if workspace is None else workspace.get("withheld", ()),
            resolver=resolver,
            source=None if source is None else source["file"],
            budget_ms=budget_ms,
            share_ms=share_ms,
        )

    # -- files --------------------------------------------------------------------------------

    def working_path(self, base_path: str) -> str:
        """The working path of a file of the base version (the last path of a deleted file)."""
        return self._to_working.get(base_path, base_path)

    def base_path(self, working_path: str) -> str:
        found = self.bases.get(working_path)
        return working_path if found is None else found.path

    def changed(self, working_path: str) -> bool:
        """The file differs between the versions: it has a base, or it is omitted."""
        return working_path in self.bases or working_path in self.omitted

    def load_base(self, base_path: str) -> ParsedSource | None:
        """A file as the analyses of the base version see it: its base text. When one version
        of a changed file has no syntax tree, or the request left it uncompared, its working
        version instead, so that the file is the same in both versions, as one in omittedBases
        is: its symbols get no status (FileChanges.comparable), and the other files' calls and
        imports into it compare as they are rather than as resolved against one version only."""
        working_path = self.working_path(base_path)
        changed = working_path in self.bases and working_path not in self.deleted
        if changed and self.left_uncompared(working_path):  # as an omitted file
            working = self.working_resolver.module_at(working_path)
            self._stand_ins.add(base_path)
            return None if working is None else working.source
        parsed = self.base.load(base_path)
        if parsed is None or not changed:
            return parsed
        working = self.working_resolver.module_at(working_path)
        if working is None or (parsed.tree is not None and working.source.tree is not None):
            return parsed
        self._stand_ins.add(base_path)
        return working.source

    def changes_of(self, working_path: str) -> FileChanges | None:
        """The comparison of one file; None when its changes are unknown (omittedBases, or left
        uncompared by this request)."""
        if working_path in self.omitted:
            return None
        if working_path not in self.bases:
            return IDENTICAL
        found = self._changes.get(working_path)
        if found is None:
            if self.left_uncompared(working_path):
                return None
            record = self.record(working_path)
            assert record is not None  # noqa: S101 - not left uncompared
            if record.changes is None:
                self.job.checkpoint()
                record.changes = self._compare_file(working_path)
            found = self._changes[working_path] = record.changes
        return found

    def left_uncompared(self, working_path: str) -> bool:
        """Whether this request leaves a changed file (one in ``bases``) uncompared, decided
        when the request first needs anything of its base version (its comparison, its base
        summary or its base module) and kept for the whole request: it is left uncompared
        (``deferred``) when the session keeps no comparison of it, it is not the request's own
        file, and the budget is spent (over_budget()). Every other file is taken: the request
        gets all of it, so its comparison, its summary and its module are of one version.
        Comparing a file anew costs parsing both versions and building their symbols; a file
        whose comparison is kept costs only its share of the views' own work.

        The first taken file without a kept comparison that no request of the session took
        before (FileRecord.taken) starts the request's share. A file an earlier request took
        but never compared, because it only loaded its base module (a re-exporting package, a
        candidate caller that does not call the focus), does not: otherwise it would start the
        share at the same point in every request, and the files after it would never be
        compared. Before the share starts, the request takes every file it reaches."""
        if working_path in self.deferred:
            return True
        if working_path in self._taken:
            return False
        if working_path != self.source:
            record = self.record(working_path)
            if record is not None:
                if record.changes is None:
                    if self.over_budget():
                        self.deferred.add(working_path)
                        return True
                    if self._first_new_ms is None and not record.taken:
                        self._first_new_ms = self.job.elapsed_ms()
                record.taken = True
        self._taken.add(working_path)
        return False

    def over_budget(self) -> bool:
        """The request's time for comparing files anew is spent: more than ``budget_ms`` since
        the request started and more than ``share_ms`` since it took the first file that no
        request of the session took before (left_uncompared()). Until it takes such a file the
        request may take every file it reaches, so a request whose view used up the budget on
        its own work still takes that file and those it reaches within ``share_ms``."""
        if self._budget_ms is None:
            return False
        elapsed = self.job.elapsed_ms()
        first = self._first_new_ms
        return elapsed > self._budget_ms and first is not None and elapsed - first > self._share_ms

    def record(self, working_path: str) -> FileRecord | None:
        """The session's record of a changed file (one in ``bases``); None for a file that this
        request left uncompared (``deferred``, left_uncompared()): its changes are unknown for
        the whole request, and its working version stands in for the base, as for an omitted
        file."""
        if working_path in self.deferred:
            return None
        found = self._records.get(working_path)
        if found is not None:
            return found
        base = self.bases[working_path]
        working_digest, base_digest = self._digests_of(working_path)
        key: RecordKey = (
            self.root,
            working_path,
            working_digest,
            base.path,
            base_digest,
            self.working_resolver.modules.name_of(working_path).name,
            self.base_resolver.modules.name_of(base.path).name,
        )
        found = self._cache.records.get(key)
        if found is None:
            found = FileRecord()
            self._cache.records.put(key, found)
        self._records[working_path] = found
        return found

    def _digests_of(self, working_path: str) -> tuple[str | None, str | None]:
        """The SHA-256 of the working and the base text of a changed file, None for a missing
        text; the working one from the host's text or the source cache's signature of the file
        on disk, which reads it only when the cache does not know it."""
        found = self._digests.get(working_path)
        if found is not None:
            return found
        base = self.bases[working_path]
        base_digest = None if base.text is None else text_digest(strip_bom(base.text))
        working_digest: str | None
        text = self.working.text(working_path)
        if working_path in self.deleted:
            working_digest = None
        elif text is not None:
            working_digest = text_digest(strip_bom(text))
        elif self.working.withheld(working_path):
            working_digest = "withheld"
        else:
            working_digest = self.job.sources.unchanged_digest(working_path)
            if working_digest is None:
                module = self.working_resolver.module_at(working_path)
                working_digest = None if module is None else module.source.digest
        found = self._digests[working_path] = (working_digest, base_digest)
        return found

    def _compare_file(self, working_path: str) -> FileChanges:
        """The comparison of a changed file, without syntax trees; two equal texts are not
        parsed."""
        base = self.bases[working_path]
        working_digest, base_digest = self._digests_of(working_path)
        if working_digest is not None and working_digest == base_digest:
            working_name = self.working_resolver.modules.name_of(working_path).name
            base_name = self.base_resolver.modules.name_of(base.path).name
            return FileChanges(
                identical=True,
                remap=prefix_remap(base_name, working_name),
                unmap=prefix_remap(working_name, base_name),
            )
        working = (
            None if working_path in self.deleted else self.working_resolver.module_at(working_path)
        )
        return compare_modules(working, self._base_module(base)).light()

    def _base_module(self, base: FileBase) -> Module | None:
        """The module of a file's base text (not load_base()'s stand-in), None when the base
        lacks the file."""
        if base.text is None:
            return None
        module = self.base_resolver.module_at(base.path)
        if module is None or base.path not in self._stand_ins:
            return module
        parsed = self.base.load(base.path)
        return None if parsed is None else Module(module.name, parsed, root=self.root)

    def symbol_change(
        self, working_path: str, symbol_id: str
    ) -> tuple[ChangeStatus, ChangeDetail] | None:
        """The status of a symbol of the working version; None when it is unknown."""
        changes = self.changes_of(working_path)
        if changes is None or not changes.comparable:
            return None
        return changes.change_of(symbol_id)

    def base_problems(self, first: str, others: Iterable[str] = ()) -> list[Diagnostic]:
        """base-syntax-error (or newer-syntax) for each file whose base does not parse: the
        request's file ``first``, then ``others`` (working paths) in sorted order. Its symbols
        have no change status."""
        found: list[Diagnostic] = []
        for path in [first, *sorted(set(others) - {first})]:
            base = self.bases.get(path)
            if base is None or base.text is None:
                continue
            record = self.record(path)
            if record is None:
                continue
            if record.problems is None:
                parsed = self.base.load(base.path)
                failed = parsed is not None and parsed.tree is None
                record.problems = (
                    parsed.diagnostics(revision=base.revision)
                    if failed and parsed is not None
                    else []
                )
            found.extend(_in_base(problem, base.revision) for problem in record.problems)
        return found

    def partial(self) -> list[Diagnostic]:
        """changes-partial when the host left bases out or the request left files uncompared."""
        count = len(self.omitted) + len(self.deferred)
        if not count:
            return []
        return [
            {
                "severity": "information",
                "code": "changes-partial",
                "message": (
                    f"Change information is incomplete: the base of {count} changed files was "
                    "not available."
                ),
                "args": {"files": count},
            }
        ]

    def file_change(self, working_path: str) -> tuple[ChangeStatus, ChangeDetail] | None:
        """The status of a whole file, for a module node of the module graph: added, deleted,
        modified when a symbol of it changed (its module's own part included), otherwise
        unchanged, with formattingOnly when the text changed."""
        base = self.bases.get(working_path)
        if working_path in self.omitted or base is None:
            return None if working_path in self.omitted else ("unchanged", {})
        if working_path in self.deleted or base.text is None:
            return ("deleted" if working_path in self.deleted else "added"), {}
        record = self.record(working_path)
        if record is None:
            return None
        if not record.file_change_known:
            changes = self.changes_of(working_path)
            if changes is None:  # left uncompared: nothing to keep
                return None
            record.file_change = self._file_change(working_path, base, changes)
            record.file_change_known = True
        found = record.file_change
        return None if found is None else (found[0], found[1].copy())

    def _file_change(
        self, working_path: str, base: FileBase, changes: FileChanges
    ) -> tuple[ChangeStatus, ChangeDetail] | None:
        if not changes.comparable:
            return None
        found = changes.change_of(self.working_resolver.modules.name_of(working_path).id)
        if found is None:
            return None
        status, detail = found
        if status == "unchanged" and detail.get("changedDescendants"):
            status = "modified"
        if status == "unchanged" and not changes.identical:
            module = self.working_resolver.module_at(working_path)
            old = strip_bom(base.text or "")
            if module is not None and split_lines(old) != split_lines(module.source.text):
                detail["formattingOnly"] = True
        return status, detail

    # -- documents ----------------------------------------------------------------------------

    def merge(
        self,
        working: GraphDocument,
        base: GraphDocument | None,
        *,
        examined: Callable[[Edge, bool], bool] | None = None,
        file_status: bool = False,
    ) -> GraphDocument:
        """``working`` compared with ``base``, the same view of the base version: every node and
        edge of ``working`` gets its status, and the deleted nodes and edges of ``base`` come
        back as ghosts with their ranges in the base revision. ``examined(edge, in_base)`` says
        whether the analysis of that version looked for the edge (its source's code); a deleted
        edge needs the working version's look, an added one the base's. With ``file_status``,
        module nodes take the status of their whole file (the module graph)."""
        return _Merge(self, working, base, examined, file_status=file_status).run()

    def working_place(self, node: Node, working_path: str) -> tuple[Range, Range | None] | None:
        """The range and selection range in the working text of a node that the base document
        drew and that still exists, by its id in the working namespace: those of its symbol, or
        an attribute's first assignment in its class (``node["parent"]``); None when the working
        version has no such place."""
        module = self.working_resolver.module_at(working_path)
        if module is None:
            return None
        if node["kind"] in SYMBOL_KINDS:
            symbol = module.symbols.get(self.plain_id(node["id"], working_path))
            return None if symbol is None else (symbol.range, symbol.selection_range)
        owner = node.get("parent")
        if node["kind"] != "attribute" or owner is None:
            return None
        cls = module.symbols.get(self.plain_id(owner, working_path))
        places = None if cls is None else class_assignments(cls).get(node["label"])
        if not places:
            return None
        return module.source.lines.range(module.file, places[0].target), None

    def map_base_ids(self, base: GraphDocument) -> dict[str, str]:
        """The ids of ``base``'s nodes in the working namespace: a renamed file's module prefix
        and the ``~<path>`` suffix mapped, a renamed symbol mapped to its new id, and the ids
        that embed a symbol's id (an attribute's, a placeholder's) following that symbol."""
        mapped: dict[str, str] = {}
        plain_map: dict[str, str] = {}
        symbols = [node for node in base["nodes"] if node["kind"] in SYMBOL_KINDS]
        others = [node for node in base["nodes"] if node["kind"] not in SYMBOL_KINDS]
        for node in [*symbols, *others]:
            node_id = node["id"]
            where = node.get("range")
            if where is None or not node_id.startswith("py:"):
                mapped[node_id] = _map_embedded(node_id, plain_map)
                continue
            old_plain, tag = self._split(node_id, where["file"])
            working_path = self.working_path(where["file"])
            changes = self.changes_of(working_path)
            if node["kind"] in SYMBOL_KINDS:
                plain = old_plain if changes is None else changes.remap(old_plain)
                plain = plain if changes is None else changes.renamed.get(plain, plain)
                if plain != old_plain:
                    plain_map[old_plain] = plain
            else:  # an attribute follows its class
                plain = _map_embedded(old_plain, plain_map)
                if plain == old_plain and changes is not None:
                    plain = changes.remap(old_plain)
            if tag and self.root is not None:
                tag = f"~{relative_path(working_path, self.root)}"
            mapped[node_id] = plain + tag
        return mapped

    def working_id(self, base_file: str, symbol_id: str) -> str:
        """The working id of the symbol ``symbol_id`` of the base version's ``base_file``: a
        renamed file's module prefix and a renamed symbol followed."""
        changes = self.changes_of(self.working_path(base_file))
        if changes is None:
            return symbol_id
        mapped = changes.remap(symbol_id)
        return changes.renamed.get(mapped, mapped)

    def base_id(self, working_file: str, symbol_id: str) -> str:
        """The base version's id of the symbol ``symbol_id`` of the working ``working_file``."""
        changes = self.changes_of(working_file)
        return symbol_id if changes is None else changes.base_id(symbol_id)

    def _split(self, node_id: str, file: str) -> tuple[str, str]:
        plain = strip_suffix(node_id, file, self.root)
        return plain, node_id[len(plain) :]

    def plain_id(self, node_id: str, file: str) -> str:
        """``node_id`` without the ``~<path>`` suffix of a file that imports cannot reach."""
        return strip_suffix(node_id, file, self.root)


def apart_id(node_id: str, kind: str) -> str:
    """The id of a base node whose id ``node_id`` the working version gives a node of another
    kind: ``node_id`` with the suffix ``~<kind>`` (``py:utils~module`` beside the external
    ``py:utils``), which no file's ``~<path>`` suffix ends with, as paths end in ``.py``."""
    return f"{node_id}~{kind}"


def _in_base(problem: Diagnostic, revision: str) -> Diagnostic:
    """A copy of a problem of a base text, its range in the base revision."""
    found = copy.deepcopy(problem)
    where = found.get("range")
    if where is not None:
        found["range"] = in_revision(where, revision)
    return found


def _map_embedded(node_id: str, plain_map: dict[str, str]) -> str:
    """An id that embeds a symbol's id (an attribute's ``<class>.<name>``, a placeholder's
    ``unresolved:<source>/<expression>``) with that symbol's id mapped by ``plain_map``, the
    longest mapped prefix that ends at a separator first."""
    if not plain_map:
        return node_id
    for prefix in ("unresolved:", ""):
        if not node_id.startswith(prefix):
            continue
        rest = node_id[len(prefix) :]
        for end in range(len(rest) - 1, 0, -1):
            if rest[end] in _SEPARATORS:
                new = plain_map.get(rest[:end])
                if new is not None:
                    return f"{prefix}{new}{rest[end:]}"
    return node_id


def _content(value: object, mapped: dict[str, str] | None = None) -> object:
    """``value`` without its positions, for comparing nodes, props and edges of two versions;
    with ``mapped``, the ids it names (an owner, a method) in the working namespace."""
    if isinstance(value, dict):
        return {
            key: _content(item, mapped) for key, item in value.items() if key not in _POSITION_KEYS
        }
    if isinstance(value, list):
        return [_content(item, mapped) for item in value]
    if mapped and isinstance(value, str):
        return mapped.get(value, value)
    return value


def _node_content(node: Node, mapped: dict[str, str] | None = None) -> object:
    return _content({key: node.get(key) for key in ("kind", "label", "reason", "props")}, mapped)


def _edge_content(edge: Edge, mapped: dict[str, str] | None = None) -> object:
    props = _content(edge.get("props", {}), mapped)
    if isinstance(props, dict) and isinstance(props.get("cycle"), dict):
        # A cycle's index is its place among the cycles of one document.
        props["cycle"] = {"kind": props["cycle"].get("kind")}
    return edge["confidence"], props, len(edge.get("evidence", ()))


def _is_range(value: dict[str, object]) -> bool:
    return "file" in value and "start" in value and "end" in value


def _from_base(value: object, mapped: dict[str, str], revision: str | None) -> object:
    """A copy of a part of the base document in the working namespace: the ids it names mapped
    and, with ``revision``, each of its ranges (props and evidence included) a range of the base
    revision's text."""
    if isinstance(value, dict):
        if revision is not None and _is_range(value):
            return in_revision(cast("Range", value), revision)
        return {key: _from_base(item, mapped, revision) for key, item in value.items()}
    if isinstance(value, list):
        return [_from_base(item, mapped, revision) for item in value]
    if isinstance(value, str):
        return mapped.get(value, value)
    return value


class _Merge:
    def __init__(
        self,
        versions: Versions,
        working: GraphDocument,
        base: GraphDocument | None,
        examined: Callable[[Edge, bool], bool] | None,
        *,
        file_status: bool,
    ) -> None:
        self.versions = versions
        self.working = working
        self.base = base
        self.file_status = file_status
        self.mapped = {} if base is None else versions.map_base_ids(base)
        self.nodes: dict[str, Node] = {node["id"]: node for node in working["nodes"]}
        self._examined = examined
        # The base's nodes that are deleted although the working version gives their id a node
        # of another kind (a deleted module whose import now finds an external package): their
        # ids apart, each with the id it shares.
        self._apart: dict[str, str] = {}
        self.base_nodes: dict[str, Node] = {}
        if base is not None:
            apart = [node for node in base["nodes"] if self._deleted_apart(node)]
            for node in apart:
                mapped = self.mapped[node["id"]]
                self.mapped[node["id"]] = apart_id(mapped, node["kind"])
                self._apart[self.mapped[node["id"]]] = mapped
            for node in base["nodes"]:
                self.base_nodes.setdefault(self.mapped[node["id"]], node)
        # The base's nodes that still exist and that a deleted edge leads to.
        self._used: set[str] = set()

    def _deleted_apart(self, node: Node) -> bool:
        """Whether a base node is another node than the working node of its id: their kinds
        differ, and the base node is deleted. A symbol whose kind changed (a method that became
        a property, a function replaced by a class of its name) is one symbol of its file that
        still exists, modified, so the two stay one node, as diff/compare has them; a node
        kept apart is always a ghost, never the end of a deleted edge that still exists."""
        mapped = self.mapped[node["id"]]
        other = self.nodes.get(mapped)
        if other is None or other["kind"] == node["kind"]:
            return False
        return self._fate(node, mapped)[0] == "deleted"

    def examined(self, edge: Edge, *, in_base: bool) -> bool:
        if self._examined is not None:
            return self._examined(edge, in_base)
        nodes = self.base_nodes if in_base else self.nodes
        return edge["source"] in nodes

    def run(self) -> GraphDocument:
        document = self.working
        for node in document["nodes"]:
            self._mark(node, self._working_status(node))
        ghosts: dict[str, Node] = {}
        waiting: dict[str, Node] = {}
        for mapped, node in self.base_nodes.items():
            if mapped in self.nodes:
                continue
            fate, change = self._fate(node, self._apart.get(mapped, mapped))
            if fate == "deleted":
                ghost = cast("Node", _from_base(node, self.mapped, self.versions.revision))
                ghost["id"] = mapped
                ghost.pop("attribution", None)
                self._mark(ghost, change or ("deleted", {}))
                ghosts[mapped] = ghost
            elif fate == "exists":
                waiting[mapped] = self._endpoint(node, mapped, change)
        self.nodes.update(ghosts)
        edges = self._edges(waiting)
        self._hold_ghosts(ghosts, waiting)
        used = [node for node_id, node in waiting.items() if node_id in self._used]
        document["nodes"] = [*document["nodes"], *ghosts.values(), *used]
        present = {node["id"] for node in document["nodes"]}
        for node in (*ghosts.values(), *used):
            parent = node.get("parent")  # mapped by _from_base()
            if parent is not None and parent not in present:
                del node["parent"]
        document["edges"] = edges
        return document

    def _hold_ghosts(self, ghosts: dict[str, Node], waiting: dict[str, Node]) -> None:
        """The nodes that still exist and hold a ghost or the end of a deleted edge, or a node
        that does, join the document, so that such a member keeps its container: the class of a
        deleted method that the working document does not draw, such as a class replaced by a
        function of its name in the class anatomy, or the context card of an attribute that a
        deleted read leads to when no deleted edge leads to the card itself (a class that
        stopped inheriting from the card's subclass). They join with their status, as the end
        of a deleted edge does."""
        for node in (*ghosts.values(), *(waiting[end] for end in list(self._used))):
            parent = node.get("parent")  # mapped by _from_base()
            while parent is not None and parent in waiting and parent not in self._used:
                self._used.add(parent)
                parent = waiting[parent].get("parent")

    def _mark(self, node: Node, change: tuple[ChangeStatus, ChangeDetail] | None) -> None:
        node.pop("change", None)
        node.pop("changeDetail", None)
        if change is None:
            return
        node["change"], detail = change
        if detail:
            node["changeDetail"] = detail

    def _working_status(self, node: Node) -> tuple[ChangeStatus, ChangeDetail] | None:
        versions = self.versions
        where = node.get("range")
        file = None if where is None else where["file"]
        if file is not None and node["kind"] in SYMBOL_KINDS:
            if self.file_status and node["kind"] == "module":
                return versions.file_change(file)
            plain = versions.plain_id(node["id"], file)
            found = versions.symbol_change(file, plain)
            renamed = None if found is None else found[1].get("renamedFrom")
            if renamed is not None and plain != node["id"]:
                # A rename stays in its file, so the old id takes the file's ~<path> as well.
                assert found is not None  # noqa: S101 - renamed comes from it
                found[1]["renamedFrom"] = renamed + node["id"][len(plain) :]
            return found
        if file is not None:
            changes = versions.changes_of(file)
            if changes is None or not changes.comparable:
                return None
        old = self.base_nodes.get(node["id"])
        if old is None:
            return "added", {}
        same = _node_content(node) == _node_content(old, self.mapped)
        return ("unchanged" if same else "modified"), {}

    def _fate(
        self, node: Node, mapped: str
    ) -> tuple[Fate, tuple[ChangeStatus, ChangeDetail] | None]:
        """What became of a node of the base version that the working document lacks: unknown
        in a file without change information."""
        where = node.get("range")
        if where is None:
            return "deleted", ("deleted", {})
        path = self.versions.working_path(where["file"])
        if node["kind"] in SYMBOL_KINDS:
            return self._symbol_fate(node["kind"], path, mapped)
        changes = self.versions.changes_of(path)
        if changes is None or not changes.comparable:
            return "unknown", None
        if node["kind"] == "attribute":
            return self._attribute_fate(node)
        return "deleted", ("deleted", {})

    def _symbol_fate(
        self, kind: str, path: str, mapped: str
    ) -> tuple[Fate, tuple[ChangeStatus, ChangeDetail] | None]:
        """A symbol is deleted when the comparison of its file has its ghost; one that still
        exists has its status. A module of the module graph takes its file's."""
        versions = self.versions
        found: tuple[ChangeStatus, ChangeDetail] | None
        if self.file_status and kind == "module":
            found = versions.file_change(path)
            if found is None:
                return "unknown", None
            return ("deleted" if found[0] == "deleted" else "exists"), found
        changes = versions.changes_of(path)
        if changes is None or not changes.comparable:
            return "unknown", None
        plain = versions.plain_id(mapped, path)
        if plain in changes.ghost_ids:
            return "deleted", ("deleted", changes.ghost_detail(plain))
        found = changes.change_of(plain)
        return ("unknown", None) if found is None else ("exists", found)

    def _attribute_fate(self, node: Node) -> tuple[Fate, tuple[ChangeStatus, ChangeDetail] | None]:
        """A file class draws every attribute it has, so one the working document lacks is
        deleted; a context card draws only the used ones, so its attribute may still exist. The
        card is the working document's, or the base document's when the working version no
        longer draws it (a class that stopped inheriting from the card's class): either way the
        card's class in the working version decides, in its file's working path."""
        parent = node.get("parent")
        if parent is None:
            return "deleted", ("deleted", {})
        owner_id = self.mapped.get(parent, parent)
        owner = self.nodes.get(owner_id)
        in_base = owner is None
        if owner is None:
            owner = self.base_nodes.get(owner_id)
            if owner is None:
                return "deleted", ("deleted", {})
        props = cast("dict[str, object]", owner.get("props", {}))
        if not props.get("context"):
            return "deleted", ("deleted", {})
        where = owner.get("range")
        if where is None:
            return "unknown", None
        path = self.versions.working_path(where["file"]) if in_base else where["file"]
        module = self.versions.working_resolver.module_at(path)
        cls = None if module is None else module.symbols.get(self.versions.plain_id(owner_id, path))
        if cls is None or node["label"] not in assigned_names(cls):
            return "deleted", ("deleted", {})
        return "exists", ("unchanged", {})

    def _endpoint(
        self, node: Node, mapped: str, change: tuple[ChangeStatus, ChangeDetail] | None
    ) -> Node:
        """A node of the base version that still exists but that the working document lacks,
        for a deleted edge that leads to it. It is a node of the working version, so its own
        ranges are those of the working text (Versions.working_place()), without a revision;
        what its props describe is the base document's, with their ranges in the base revision
        when its file changed."""
        where = node.get("range")
        path = None if where is None else self.versions.working_path(where["file"])
        changed = path is not None and self.versions.changed(path)
        revision = self.versions.revision if changed else None
        endpoint = cast("Node", _from_base(node, self.mapped, revision))
        endpoint["id"] = mapped
        if changed:
            assert path is not None  # noqa: S101 - changed only with a path
            endpoint.pop("range", None)
            endpoint.pop("selectionRange", None)
            place = self.versions.working_place(endpoint, path)
            if place is not None:
                endpoint["range"], selection = place
                if selection is not None:
                    endpoint["selectionRange"] = selection
        self._mark(endpoint, change)
        return endpoint

    def _edges(self, waiting: dict[str, Node]) -> list[Edge]:
        """The working document's edges with their status, then the base's deleted edges."""
        base_edges: dict[str, Edge] = {}
        for edge in () if self.base is None else self.base["edges"]:
            # The ids it names mapped, its evidence in the base revision's text.
            moved = cast("Edge", _from_base(edge, self.mapped, self.versions.revision))
            moved["id"] = edge_id(edge["kind"], moved["source"], moved["target"])
            base_edges.setdefault(moved["id"], moved)
        edges = [
            self._working_edge(edge, base_edges.get(edge["id"])) for edge in self.working["edges"]
        ]
        working_ids = {edge["id"] for edge in edges}
        for edge_key, edge in base_edges.items():
            if edge_key not in working_ids and self._deleted(edge, waiting):
                edge["change"] = "deleted"
                edges.append(edge)
        return edges

    def _working_edge(self, edge: Edge, old: Edge | None) -> Edge:
        """``edge`` with its status, when both its ends have one (their files' changes are
        known), from the base's view of it."""
        edge.pop("change", None)
        source = self.nodes.get(edge["source"])
        target = self.nodes.get(edge["target"])
        if source is None or target is None or "change" not in source or "change" not in target:
            return edge
        if old is not None:
            same = _edge_content(edge) == _edge_content(old)
            edge["change"] = "unchanged" if same else "modified"
        elif source["change"] == "added" or self.examined(edge, in_base=True):
            edge["change"] = "added"
        else:
            # The base's analysis did not look at its source's code: as its own status says.
            edge["change"] = "unchanged" if source["change"] == "unchanged" else "added"
        return edge

    def _deleted(self, edge: Edge, waiting: dict[str, Node]) -> bool:
        """An edge only the base has is deleted when both ends are in the document (a ghost or a
        node that still exists) with a status, and the working version's analysis looked for
        it, or its source is a ghost. Its ends that the working document lacks join it."""
        ends = (edge["source"], edge["target"])
        found = [self.nodes.get(end, waiting.get(end)) for end in ends]
        if any(node is None or "change" not in node for node in found):
            return False
        source = found[0]
        assert source is not None  # noqa: S101 - checked above
        if source["change"] != "deleted" and not self.examined(edge, in_base=False):
            return False
        self._used.update(end for end in ends if end not in self.nodes)
        return True
