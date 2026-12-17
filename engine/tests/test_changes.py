"""Change detection (WP10, D06): P1-041, P1-042, P1-049 and P1-157 on the fixture pairs in
fixtures/python/changes/, the hunks, the comparison's edge cases, and every view compared with a
base (P1-045, P1-047)."""

from __future__ import annotations

import ast
import difflib
import hashlib
import itertools
import random
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest
import support

from hearback_engine import ENGINE_VERSION
from hearback_engine.analysis import Session
from hearback_engine.cache import SOURCE_BUDGET
from hearback_engine.graph import ChangeSummary, GraphDocument, Node
from hearback_engine.python_analysis import (
    call_graph,
    changes,
    class_anatomy,
    control_flow,
    module_graph,
    source,
)
from hearback_engine.python_analysis.changes import FileChanges
from hearback_engine.python_analysis.modules import Module, ModuleName
from hearback_engine.python_analysis.symbols import DEFINITION_TYPES, Symbol
from hearback_engine.rpc import CancelToken, RequestCancelledError

FIXTURES = support.FIXTURES_DIR / "python"
PAIRS = FIXTURES / "changes"
RETRYING_CLIENT = FIXTURES / "retrying_client.py"
REVISION = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"


def module(text: str, name: str = "m", file: str = "/w/m.py") -> Module:
    return Module(ModuleName(name), source.parse(file, text), root="/w")


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def pair(name: str) -> tuple[str, str]:
    return read(PAIRS / name / "base.py"), read(PAIRS / name / "working.py")


def compare(base: str | None, working: str | None) -> tuple[FileChanges, dict[str, Node]]:
    new = None if working is None else module(working)
    old = None if base is None else module(base)
    found = changes.compare_modules(new, old)
    nodes = {node["id"]: node for node in changes.outline(new, found, REVISION)}
    return found, nodes


def statuses(nodes: dict[str, Node]) -> dict[str, tuple[str | None, dict[str, object]]]:
    return {
        node_id: (node.get("change"), dict(node.get("changeDetail", {})))
        for node_id, node in nodes.items()
    }


# --- The fixture pairs ----------------------------------------------------------------------------


def test_modified_deleted_and_unchanged_functions() -> None:
    """P1-041: a modified, a deleted and an unchanged function; the module loses a definition,
    so its own part changes."""
    _, nodes = compare(*pair("modified_deleted"))
    assert statuses(nodes) == {
        "py:m": ("modified", {"changedDescendants": 2}),
        "py:m.total": ("modified", {}),
        "py:m.tax": ("unchanged", {}),
        "py:m.discount": ("deleted", {}),
    }
    ghost = nodes["py:m.discount"]
    assert ghost["parent"] == "py:m"
    assert ghost["range"] == {
        "file": "/w/m.py",
        "start": {"line": 7, "character": 0},
        "end": {"line": 8, "character": 29},
        "revision": REVISION,
    }
    assert ghost["selectionRange"]["revision"] == REVISION
    assert "revision" not in nodes["py:m.total"]["range"]


def test_a_black_style_reformat_leaves_every_symbol_unchanged() -> None:
    """P1-042: retrying_client.py after a black-style reformat of a hand-written version: every
    symbol is unchanged and says that its formatting changed."""
    base = read(PAIRS / "reformat" / "base.py")
    found, nodes = compare(base, read(RETRYING_CLIENT))
    assert found.comparable
    assert {status for status, _ in statuses(nodes).values()} == {"unchanged"}
    assert all(node["changeDetail"] == {"formattingOnly": True} for node in nodes.values())
    assert len(nodes) == 11
    assert changes.hunks(base, read(RETRYING_CLIENT))


def test_comments_and_docstrings() -> None:
    """A changed comment is formatting (unchanged), a changed docstring a modification."""
    _, nodes = compare(*pair("comment_docstring"))
    assert statuses(nodes) == {
        "py:m": ("unchanged", {"changedDescendants": 1}),
        "py:m.weight": ("unchanged", {"formattingOnly": True}),
        "py:m.label": ("modified", {"docstringOnly": True}),
        "py:m.cost": ("unchanged", {}),
    }


def test_an_added_method_modifies_its_class() -> None:
    _, nodes = compare(*pair("added_method"))
    assert statuses(nodes) == {
        "py:m": ("unchanged", {"changedDescendants": 2}),
        "py:m.Cart": ("modified", {"changedDescendants": 1}),
        "py:m.Cart.__init__": ("unchanged", {}),
        "py:m.Cart.add": ("unchanged", {}),
        "py:m.Cart.clear": ("added", {}),
    }


def test_reordered_imports_modify_only_the_module() -> None:
    _, nodes = compare(*pair("imports_reordered"))
    assert statuses(nodes) == {
        "py:m": ("modified", {"importsReorderedOnly": True}),
        "py:m.run": ("unchanged", {}),
    }


def test_reordered_members_modify_only_their_class() -> None:
    _, nodes = compare(*pair("members_reordered"))
    assert statuses(nodes) == {
        "py:m": ("unchanged", {"changedDescendants": 1}),
        "py:m.Account": ("modified", {"membersReorderedOnly": True}),
        "py:m.Account.withdraw": ("unchanged", {}),
        "py:m.Account.deposit": ("unchanged", {}),
    }


def test_a_rename_and_an_added_decorator() -> None:
    """The renamed function is added with renamedFrom and leaves no ghost; a decorator belongs
    to its method's own part, not to the class."""
    found, nodes = compare(*pair("rename_decorator"))
    assert statuses(nodes) == {
        "py:m": ("modified", {"changedDescendants": 2}),
        "py:m.sum_values": ("added", {"renamedFrom": "py:m.compute_total"}),
        "py:m.Report": ("unchanged", {"changedDescendants": 1}),
        "py:m.Report.rows": ("modified", {}),
    }
    assert found.renamed == {"py:m.compute_total": "py:m.sum_values"}
    assert not found.ghosts


def test_the_retrying_client_scenario() -> None:
    """P1-157: _send edited, _log_retry deleted (its call stays) and get reformatted."""
    _, nodes = compare(read(RETRYING_CLIENT), read(PAIRS / "scenario" / "working.py"))
    found = statuses(nodes)
    assert found["py:m.RetryingClient._send"] == ("modified", {})
    assert found["py:m.RetryingClient._log_retry"] == ("deleted", {})
    assert found["py:m.RetryingClient.get"] == ("unchanged", {"formattingOnly": True})
    assert found["py:m.RetryingClient"] == ("modified", {"changedDescendants": 2})
    assert found["py:m"] == ("unchanged", {"changedDescendants": 3})
    unchanged = {
        "py:m.BaseClient",
        "py:m.BaseClient.__init__",
        "py:m.RetryingClient.__init__",
        "py:m.RetryingClient.timeout",
        "py:m.RetryingClient._request_with_retry",
        "py:m.RetryingClient.call_by_name",
    }
    assert {node_id for node_id, (status, _) in found.items() if status == "unchanged"} == {
        *unchanged,
        "py:m",
        "py:m.RetryingClient.get",
    }
    # The ghost follows the definitions of its class.
    assert list(nodes)[-1] == "py:m.RetryingClient._log_retry"


def test_line_endings_alone_are_no_change() -> None:
    """A CRLF-only conversion, built here because the fixtures are LF only."""
    text = read(RETRYING_CLIENT)
    assert "\r" not in text
    crlf = text.replace("\n", "\r\n")
    _, nodes = compare(text, crlf)
    assert statuses(nodes) == dict.fromkeys(nodes, ("unchanged", {}))
    assert changes.hunks(text, crlf) == []
    assert changes.hunks(text, text.replace("\n", "\r")) == []


# --- Edge cases of the comparison -----------------------------------------------------------------


def test_files_missing_on_one_side() -> None:
    added, nodes = compare(None, "class A:\n    def f(self):\n        pass\n")
    assert statuses(nodes) == {
        "py:m": ("added", {"changedDescendants": 2}),
        "py:m.A": ("added", {"changedDescendants": 1}),
        "py:m.A.f": ("added", {}),
    }
    assert not added.ghosts
    deleted, nodes = compare("class A:\n    def f(self):\n        pass\n", None)
    assert statuses(nodes) == {
        "py:m": ("deleted", {"changedDescendants": 2}),
        "py:m.A": ("deleted", {"changedDescendants": 1}),
        "py:m.A.f": ("deleted", {}),
    }
    assert [ghost.parent for ghost in deleted.ghosts] == [None, "py:m", "py:m.A"]
    assert all(node["range"]["revision"] == REVISION for node in nodes.values())
    assert compare(None, None)[1] == {}


@pytest.mark.parametrize(
    ("base", "working"),
    [("def f(:\n", "def f():\n    pass\n"), ("def f():\n    pass\n", "def f(:\n")],
    ids=["base", "working"],
)
def test_a_side_without_a_tree_gives_no_status(base: str, working: str) -> None:
    found, nodes = compare(base, working)
    assert not found.comparable
    assert all("change" not in node for node in nodes.values())
    assert not found.ghosts


def test_a_renamed_file_maps_the_module_prefix() -> None:
    """P1-049: the base's ids of old.py compare with the working ids of new.py."""
    old = module("def f():\n    return 1\n\ndef g():\n    pass\n", "pkg.old", "/w/pkg/old.py")
    new = module("def f():\n    return 2\n", "pkg.new", "/w/pkg/new.py")
    found = changes.compare_modules(new, old)
    nodes = {node["id"]: node for node in changes.outline(new, found, REVISION)}
    assert statuses(nodes) == {
        "py:pkg.new": ("modified", {"changedDescendants": 2}),
        "py:pkg.new.f": ("modified", {}),
        "py:pkg.new.g": ("deleted", {}),
    }
    assert nodes["py:pkg.new.g"]["range"]["file"] == "/w/pkg/old.py"
    assert nodes["py:pkg.new.g"]["parent"] == "py:pkg.new"
    remap = changes.prefix_remap("pkg.old", "pkg.new")
    assert remap("py:pkg.old") == "py:pkg.new"
    assert remap("py:pkg.old.A.f") == "py:pkg.new.A.f"
    assert remap("py:pkg.old~pkg/old.py") == "py:pkg.new~pkg/old.py"
    assert remap("py:pkg.older.f") == "py:pkg.older.f"


def test_children_of_a_renamed_class_follow_it() -> None:
    base = "class Old:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n"
    working = (
        "class New:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 3\n"
    )
    found, nodes = compare(base, working)
    assert statuses(nodes) == {
        "py:m": ("modified", {"changedDescendants": 4}),
        "py:m.New": ("added", {"changedDescendants": 3, "renamedFrom": "py:m.Old"}),
        "py:m.New.f": ("added", {"renamedFrom": "py:m.Old.f"}),
        "py:m.New.g": ("added", {}),
        "py:m.Old.g": ("deleted", {}),
    }
    # The ghost of the changed method sits in the renamed class.
    assert [(ghost.id, ghost.parent) for ghost in found.ghosts] == [("py:m.Old.g", "py:m.New")]
    assert nodes["py:m.Old.g"]["parent"] == "py:m.New"


def test_a_rename_needs_the_same_kind_and_parent() -> None:
    _, nodes = compare(
        "def f():\n    return 1\n\nclass A:\n    pass\n",
        "class A:\n    def g():\n        return 1\n",
    )
    assert nodes["py:m.A.g"]["change"] == "added"
    assert "changeDetail" not in nodes["py:m.A.g"]
    assert nodes["py:m.f"]["change"] == "deleted"


def test_folded_symbols_compare_all_their_parts() -> None:
    base = (
        "class A:\n"
        "    @property\n    def x(self):\n        return self._x\n\n"
        "    @x.setter\n    def x(self, value):\n        self._x = value\n"
    )
    working = base.replace("self._x = value", "self._x = int(value)")
    _, nodes = compare(base, working)
    assert nodes["py:m.A.x"]["change"] == "modified"
    assert nodes["py:m.A"]["change"] == "unchanged"
    overloads = (
        "from typing import overload\n\n"
        "@overload\ndef f(x: int) -> int: ...\n"
        "@overload\ndef f(x: str) -> str: ...\n"
        "def f(x):\n    return x\n"
    )
    _, nodes = compare(overloads, overloads.replace("x: str) -> str", "x: bytes) -> bytes"))
    assert nodes["py:m.f"]["change"] == "modified"


def test_a_change_of_kind_and_of_docstring_and_order_together() -> None:
    base = (
        "class A:\n    '''Doc.'''\n    def f(self):\n        pass\n    def g(self):\n        pass\n"
    )
    both = (
        "class A:\n    '''New.'''\n    def g(self):\n        pass\n    def f(self):\n        pass\n"
    )
    _, nodes = compare(base, both)
    assert statuses(nodes)["py:m.A"] == ("modified", {})
    _, nodes = compare("def f():\n    pass\n", "class f:\n    pass\n")
    assert statuses(nodes)["py:m.f"] == ("modified", {})


def test_duplicate_definitions_compare_by_their_ids() -> None:
    base = "def f():\n    return 1\n\ndef f():\n    return 2\n"
    working = "def f():\n    return 1\n\ndef f():\n    return 3\n"
    _, nodes = compare(base, working)
    assert statuses(nodes)["py:m.f#1"] == ("unchanged", {})
    assert statuses(nodes)["py:m.f"] == ("modified", {})


def test_deep_nesting_needs_no_recursion() -> None:
    """The walk over the trees is iterative: an expression nested deeper than the recursion
    limit compares without RecursionError."""
    deep = "x = " + "(" * 190 + "1" + ")" * 190 + "\n"
    chain = "y = " + " + ".join(["a"] * 5000) + "\n"
    _, nodes = compare(deep + chain, deep + chain.replace("a + a\n", "a + b\n"))
    assert nodes["py:m"]["change"] == "modified"


@pytest.mark.parametrize(
    ("base", "working", "drawn_by"),
    [
        ("def f(*, a=1, b):\n    pass\n", "def f(*, a, b=1):\n    pass\n", "entry"),
        (
            "def f(a, b):\n    return {**a, 'k': b}\n",
            "def f(a, b):\n    return {'k': a, **b}\n",
            "body/0",
        ),
    ],
)
def test_a_none_in_a_list_of_the_tree_is_part_of_the_digest(
    base: str, working: str, drawn_by: str
) -> None:
    """A list of a syntax tree can hold None: ``kw_defaults`` for a keyword-only parameter
    without a default, a dict's keys for each ``**``. Moving one changes the tree, so the
    function is modified in diff/compare (own_digest()), and in the control flow (node_digest())
    the node that draws it is: the entry for the header, the return's node for the dict."""
    _, nodes = compare(base, working)
    assert nodes["py:m.f"]["change"] == "modified"
    assert "changeDetail" not in nodes["py:m.f"]
    trees = [ast.parse(text).body[0] for text in (base, working)]
    assert ast.dump(trees[0]) != ast.dump(trees[1])
    assert changes.node_digest(trees[0]) != changes.node_digest(trees[1])
    flow = _paths(_flow(working, base, "py:m.f"))
    assert {path for path, (change, _) in flow.items() if change != "unchanged"} == {drawn_by}


def _token_digest(
    symbol: Symbol, *, name: bool, docstring: bool, imports: bool, members: bool
) -> tuple[str, tuple[str, ...], tuple[str, ...]]:
    """own_digest() as it was written first: every token of the walk hashed on its own, each
    followed by a NUL byte, the nodes expanded by changes._expand()."""
    digest = hashlib.sha256()
    found_imports: list[str] = []
    found_members: list[str] = []
    for root in symbol.nodes:
        stack: list[ast.AST | str] = [root, "\x02part"]
        while stack:
            item = stack.pop()
            if isinstance(item, str):
                digest.update(item.encode("utf-8", "surrogatepass"))
                digest.update(b"\x00")
            elif item is not root and isinstance(item, DEFINITION_TYPES):
                if members:
                    found_members.append(item.name)
                token = "\x01def" if members else f"\x01def:{item.name}"
                digest.update(f"{token}\x00".encode("utf-8", "surrogatepass"))
            elif imports and isinstance(item, ast.Import | ast.ImportFrom):
                found_imports.append(changes._normalized_import(item))
                digest.update(b"\x01import\x00")
            else:
                parts = changes._expand(item, root, name=name, docstring=docstring)
                stack.extend(reversed(parts))
    return digest.hexdigest(), tuple(sorted(found_imports)), tuple(sorted(found_members))


# Fields that hold None in a list (kw_defaults, the keys of a ** in a dict), a docstring, lone
# surrogates, overloads, property accessors, nested definitions, imports in another order, and
# operators and contexts, which have no fields.
_DIGESTED = """\
'''The module.'''
import b, a
from typing import overload
from c import (z as y, x)

def f(a, *, b, c=1, **kw) -> int:
    '''Doc.'''
    d = {**kw, "k": -a}
    s = "\\ud800 lone"
    del d["k"]
    return a if not b else [i async for i in c] or {j: j for j in d if j}

class C(B, metaclass=M):
    x: int = 1

    @overload
    def g(self, v: int) -> int: ...
    @overload
    def g(self, v: str) -> str: ...
    def g(self, v):
        def inner():
            nonlocal v
            v += 1
        return lambda q=v: q @ v

    @property
    def p(self):
        return self._p

    @p.setter
    def p(self, value):
        self._p = value
        global G
        G = (yield value)

    class Inner:
        pass
"""


def test_own_digest_equals_the_token_by_token_digest() -> None:
    """own_digest() joins tokens and hashes them at once; for every symbol and every walk it
    gives what hashing each token on its own gave, on the fixtures and this engine's own code."""
    texts = [_DIGESTED, *(read(path) for path in sorted(FIXTURES.rglob("*.py")))]
    texts += [read(Path(changes.__file__)), read(Path(class_anatomy.__file__))]
    # Shapes' walks: full, nameless, nodoc, imports, members; and all four options at once.
    walks = [
        {"name": True, "docstring": True, "imports": False, "members": False},
        {"name": False, "docstring": True, "imports": False, "members": False},
        {"name": True, "docstring": False, "imports": False, "members": False},
        {"name": True, "docstring": True, "imports": True, "members": False},
        {"name": True, "docstring": True, "imports": False, "members": True},
        {"name": False, "docstring": False, "imports": True, "members": True},
    ]
    compared = 0
    for text in texts:
        found = module(text)
        for symbol in found.symbols:
            for walk in walks:
                digest = changes.own_digest(symbol, **walk)
                expected = _token_digest(symbol, **walk)
                assert (digest.value, digest.imports, digest.members) == expected, symbol.id
                compared += 1
    assert compared > 4_000
    lone = module(_DIGESTED).symbols.get("py:m.f")
    assert lone is not None
    other = module(_DIGESTED.replace("\\ud800", "\\udfff")).symbols.get("py:m.f")
    assert other is not None
    assert changes.own_digest(lone) != changes.own_digest(other)


def test_own_lines_leave_nested_definitions_out() -> None:
    text = "class A:\n    x = 1\n\n    def f(self):\n        pass\n    # end\n"
    found = module(text)
    cls = found.symbols.get("py:m.A")
    assert cls is not None
    assert changes.own_lines(cls, found.source.lines) == ["class A:", "    x = 1", ""]
    assert changes.own_lines(found.symbols.module, found.source.lines) == ["    # end", ""]


# --- Hunks ------------------------------------------------------------------------------------


def test_hunks_of_insertions_deletions_and_replacements() -> None:
    assert changes.hunks("a\nb\nc\n", "a\nb\nc\n") == []
    assert changes.hunks("a\nc\n", "a\nb\nc\n") == [
        {"base": {"start": 1, "count": 0}, "working": {"start": 1, "count": 1}}
    ]
    assert changes.hunks("a\nb\nc\n", "a\nc\n") == [
        {"base": {"start": 1, "count": 1}, "working": {"start": 1, "count": 0}}
    ]
    assert changes.hunks("a\nb\nc\n", "a\nB\nc\n") == [
        {"base": {"start": 1, "count": 1}, "working": {"start": 1, "count": 1}}
    ]
    assert changes.hunks(None, "a\nb") == [
        {"base": {"start": 0, "count": 0}, "working": {"start": 0, "count": 2}}
    ]
    assert changes.hunks("a\n", None) == [
        {"base": {"start": 0, "count": 2}, "working": {"start": 0, "count": 0}}
    ]


def test_lines_split_like_the_positions() -> None:
    """Form feeds and U+2028 are no line breaks, as for the positions."""
    assert changes.split_lines("a\fb\u2028c\r\nd\re\nf") == ["a\fb\u2028c", "d", "e", "f"]
    assert changes.split_lines(None) == []


def test_hunks_of_large_repetitive_files_stay_fast() -> None:
    """The matcher keeps its junk heuristic: 20,000 lines with repeated lines."""
    base = "".join(f"x = {index % 7}\n    pass\n" for index in range(10_000))
    working = base.replace("x = 3\n", "x = 33\n", 50)
    started = time.perf_counter()
    found = changes.hunks(base, working)
    assert time.perf_counter() - started < 10
    assert found


def test_hunks_of_a_reformat_of_every_other_line_stay_fast() -> None:
    """Quote normalization changes every other line: the matcher alone takes quadratic time on
    such a text (19 s for 20,000 lines); anchored at the unchanged lines it takes milliseconds,
    and the comparison passes its checkpoint."""
    lines = [f"NAME_{index} = 'value'" for index in range(20_000)]
    working = [line.replace("'", '"') if index % 2 else line for index, line in enumerate(lines)]
    looks: list[int] = []
    started = time.perf_counter()
    found = changes.hunks("\n".join(lines), "\n".join(working), lambda: looks.append(1))
    assert time.perf_counter() - started < 5
    assert len(found) == 10_000
    assert found[0] == {"base": {"start": 1, "count": 1}, "working": {"start": 1, "count": 1}}
    assert found[-1] == {
        "base": {"start": 19_999, "count": 1},
        "working": {"start": 19_999, "count": 1},
    }
    assert looks, "a cancellation can stop it"


def _replay(a: list[str], b: list[str], opcodes: list[changes.Opcode]) -> list[str]:
    """``b`` rebuilt from ``a`` and the opcodes, which must cover both without gaps."""
    assert (opcodes[0][1], opcodes[0][3]) == (0, 0)
    assert (opcodes[-1][2], opcodes[-1][4]) == (len(a), len(b))
    rebuilt: list[str] = []
    for previous, following in itertools.pairwise(opcodes):
        assert (previous[2], previous[4]) == (following[1], following[3])
        assert not (previous[0] == following[0] == "equal")
    for tag, i1, i2, j1, j2 in opcodes:
        if tag == "equal":
            assert a[i1:i2] == b[j1:j2]
        rebuilt.extend(a[i1:i2] if tag == "equal" else b[j1:j2])
    return rebuilt


@pytest.mark.parametrize("seed", range(8))
def test_anchored_opcodes_describe_the_change(seed: int) -> None:
    """Above MATCH_LIMIT the opcodes come from anchors and gaps; they still turn a into b."""
    generator = random.Random(seed)  # noqa: S311 - test data, not secrets
    size = generator.randint(1_100, 2_500)
    a = [f"line {generator.randint(0, size * 2)}" for _ in range(size)]
    b = list(a)
    for _ in range(generator.randint(1, 80)):
        where, action = generator.randrange(len(b)), generator.random()
        if action < 0.3:
            del b[where]
        elif action < 0.6:
            b.insert(where, f"new {generator.random()}")
        else:
            b[where] = f"changed {generator.random()}"
    assert len(a) * len(b) > changes.MATCH_LIMIT
    found = changes.opcodes(a, b)
    assert _replay(a, b, found) == b
    unchanged = sum(i2 - i1 for tag, i1, i2, _, _ in found if tag == "equal")
    assert unchanged >= len(a) - 200, "the edits stay small"


def test_opcodes_below_the_limit_are_the_matchers_and_large_gaps_one_change(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    a, b = list("abcdefg"), list("abXdeYg")
    assert changes.opcodes(a, b) == difflib.SequenceMatcher(None, a, b).get_opcodes()
    monkeypatch.setattr(changes, "MATCH_LIMIT", 4)
    # Only "a" and "g" occur once on both sides; the gap between them is too large to match.
    a, b = ["a", "x", "x", "y", "y", "g"], ["a", "y", "y", "x", "x", "g"]
    assert changes.opcodes(a, b) == [
        ("equal", 0, 1, 0, 1),
        ("replace", 1, 5, 1, 5),
        ("equal", 5, 6, 5, 6),
    ]
    assert changes.opcodes(["p", "q", "r"], ["s", "t"]) == [("replace", 0, 3, 0, 2)]
    assert changes.opcodes(["p", "q", "r"], []) == [("delete", 0, 3, 0, 0)]
    assert changes.opcodes([], ["s", "t", "u"]) == [("insert", 0, 0, 0, 3)]

    def cancelled() -> None:
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError, match="cancelled"):
        changes.opcodes(a, b, cancelled)


# --- The views compared with a base (P1-045, P1-047, P1-157) ---------------------------------


def _anatomy(working: str, base: str | None, **params: Any) -> GraphDocument:
    request: Any = {
        "source": {"file": "/w/retrying_client.py", "text": working},
        "workspace": {"root": "/w", "files": ["/w/retrying_client.py"]},
        **params,
    }
    if base is not None:
        request["base"] = {"revision": REVISION, "text": base}
    return class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))


def _statuses(document: GraphDocument) -> dict[str, str | None]:
    return {node["id"]: node.get("change") for node in document["nodes"]}


def _edges(document: GraphDocument) -> dict[str, str | None]:
    return {edge["id"]: edge.get("change") for edge in document["edges"]}


def _valid(document: GraphDocument) -> None:
    support.assert_valid(support.load_json(support.GRAPH_SCHEMA), None, document)
    for node in document["nodes"]:
        assert "attribution" not in node, node["id"]


RC = "py:retrying_client.RetryingClient"


def test_the_class_anatomy_of_the_scenario() -> None:
    """P1-157 and P1-045 in the class anatomy: the edited _send is modified, the deleted
    _log_retry a ghost with its call, and the call that stays leads to a placeholder now."""
    working = read(PAIRS / "scenario" / "working.py")
    document = _anatomy(working, read(RETRYING_CLIENT), symbol=f"{RC}._log_retry")
    _valid(document)
    found = _statuses(document)
    assert found[f"{RC}._send"] == "modified"
    assert found[f"{RC}.get"] == "unchanged"
    assert found[f"{RC}._log_retry"] == "deleted"
    assert found[RC] == "modified"
    assert {found[f"{RC}.{name}"] for name in ("_timeout", "_cache", "max_retries")} == {
        "unchanged"
    }
    nodes = {node["id"]: node for node in document["nodes"]}
    assert nodes[f"{RC}.get"]["changeDetail"] == {"formattingOnly": True}
    ghost = nodes[f"{RC}._log_retry"]
    assert ghost["range"]["revision"] == REVISION
    assert ghost["parent"] == RC
    edges = _edges(document)
    assert edges[f"e:calls:{RC}._request_with_retry->{RC}._log_retry"] == "deleted"
    placeholder = f"unresolved:{RC}._request_with_retry/self._log_retry"
    assert edges[f"e:calls:{RC}._request_with_retry->{placeholder}"] == "added"
    assert edges[f"e:calls:{RC}._request_with_retry->{RC}._send"] == "unchanged"
    deleted = next(e for e in document["edges"] if e["target"] == f"{RC}._log_retry")
    assert all(where["revision"] == REVISION for where in deleted.get("evidence", []))
    # The ghost is focused (ADR 012: the id is looked up in the working text, then the base).
    assert document["focus"] == f"{RC}._log_retry"
    assert document["meta"]["baseRevision"] == REVISION
    assert not [d for d in document["diagnostics"] if d["code"] == "symbol-not-found"]


def test_the_class_anatomy_without_a_base_has_no_status() -> None:
    document = _anatomy(read(RETRYING_CLIENT), None)
    assert all("change" not in node for node in document["nodes"])
    assert all("change" not in edge for edge in document["edges"])
    assert "baseRevision" not in document["meta"]


def test_the_state_matrix_shows_what_changed() -> None:
    base = (
        "class A:\n"
        "    def __init__(self):\n        self.x = 0\n        self.y = 0\n\n"
        "    def read(self):\n        return self.x\n\n"
        "    def gone(self):\n        return self.y\n"
    )
    working = (
        "class A:\n"
        "    def __init__(self):\n        self.x = 0\n        self.y = 0\n\n"
        "    def read(self):\n        self.x = self.x + 1\n        return self.y\n"
    )
    request: Any = {
        "source": {"file": "/w/m.py", "text": working},
        "base": {"revision": REVISION, "text": base},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    cls = next(node for node in document["nodes"] if node["id"] == "py:m.A")
    matrix = cls["props"]["matrix"]  # type: ignore[typeddict-item]
    cells = {
        (cell["row"], cell["column"]): (cell["access"], cell.get("change"))
        for cell in matrix["cells"]
    }
    assert cells[("py:m.A.read", "py:m.A.x")] == ("RW", "modified")
    assert cells[("py:m.A.read", "py:m.A.y")] == ("R", "added")
    assert cells[("py:m.A.gone", "py:m.A.y")] == ("R", "deleted")
    assert cells[("py:m.A.__init__", "py:m.A.x")] == ("W", "unchanged")
    assert "py:m.A.gone" in matrix["rows"]


def _ranges(value: object) -> list[dict[str, Any]]:
    """Every range in ``value`` (a node, its props, an edge)."""
    found: list[dict[str, Any]] = []
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            if {"file", "start", "end"} <= item.keys():
                found.append(item)
            else:
                stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)
    return found


FOO = (
    "class Foo:\n"
    "    def __init__(self):\n        self.x = 1\n\n"
    "    def run(self):\n        print(self.x)\n        return self.x\n"
)


def test_the_class_anatomy_of_a_deleted_file() -> None:
    """A source file with null text and a base is deleted: every node and edge is a ghost
    whose ranges, those in its props included, are positions in the base revision."""
    request: Any = {
        "source": {"file": "/w/m.py", "text": None},
        "symbol": "py:m.Foo.run",
        "base": {"revision": REVISION, "text": FOO},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert _statuses(document) == {
        "py:m.Foo": "deleted",
        "py:m.Foo.x": "deleted",
        "py:m.Foo.__init__": "deleted",
        "py:m.Foo.run": "deleted",
    }
    assert set(_edges(document).values()) == {"deleted"}
    ranges = _ranges(document["nodes"]) + _ranges(document["edges"])
    # The node ranges, the side effects' evidence and the edges' evidence.
    assert len(ranges) > 8
    assert {where.get("revision") for where in ranges} == {REVISION}
    run = next(node for node in document["nodes"] if node["id"] == "py:m.Foo.run")
    assert run["props"]["sideEffects"]  # type: ignore[typeddict-item]
    assert document["focus"] == "py:m.Foo.run"
    assert document["diagnostics"] == []


def test_a_renamed_class_takes_its_attributes_along() -> None:
    """A class renamed with an equal body: its members follow it (renamedFrom), and so do its
    attributes, whose props name the class's and the methods' new ids."""
    working = FOO.replace("Foo", "Bar")
    request: Any = {
        "source": {"file": "/w/m.py", "text": working},
        "base": {"revision": REVISION, "text": FOO},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert _statuses(document) == {
        "py:m.Bar": "added",
        "py:m.Bar.x": "unchanged",
        "py:m.Bar.__init__": "added",
        "py:m.Bar.run": "added",
    }
    assert set(_edges(document).values()) == {"unchanged"}
    nodes = {node["id"]: node for node in document["nodes"]}
    assert nodes["py:m.Bar"]["changeDetail"] == {"renamedFrom": "py:m.Foo", "changedDescendants": 2}


def test_context_cards_compare_the_attributes_either_version_uses() -> None:
    """A context card draws only the attributes the file uses: an attribute the working version
    starts to use is not added, and one it stops using is not deleted; their reads are."""
    a = "from b import Base\n\n\nclass A(Base):\n    def run(self):\n        return self.{}\n"
    b = "class Base:\n    def __init__(self):\n        self.x = 1\n        self.y = 2\n"
    request: Any = {
        "source": {"file": "/w/a.py", "text": a.format("x")},
        "base": {"revision": REVISION, "text": a.format("y")},
        "workspace": {
            "root": "/w",
            "files": ["/w/a.py", "/w/b.py"],
            "overlays": [{"file": "/w/b.py", "text": b}],
            "baseRevision": REVISION,
        },
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert _statuses(document) == {
        "py:a.A": "unchanged",
        "py:a.A.run": "modified",
        "py:b.Base": "unchanged",
        "py:b.Base.x": "unchanged",
        "py:b.Base.y": "unchanged",
    }
    assert _edges(document) == {
        "e:inherits:py:a.A->py:b.Base": "unchanged",
        "e:reads:py:a.A.run->py:b.Base.x": "added",
        "e:reads:py:a.A.run->py:b.Base.y": "deleted",
    }


X_MODULE = "class X:\n    def __init__(self):\n        self.a = 1\n"


def _without_card(module: str, x_working: str, x_base: dict[str, Any] | None) -> GraphDocument:
    """The class anatomy of a.py, whose A inherited from X and read its attribute a in the base
    and does neither now, so the working version draws no card for X; X is in ``module``."""
    a_base = "from b import X\n\n\nclass A(X):\n    def run(self):\n        return self.a\n"
    a_working = f"from {module} import X\n\n\nclass A:\n    def run(self):\n        return 1\n"
    bases: list[dict[str, Any]] = [
        {"file": "/w/a.py", "base": {"revision": REVISION, "text": a_base}}
    ]
    if x_base is not None:
        bases.append({"file": f"/w/{module}.py", "base": {"revision": REVISION, **x_base}})
    request: Any = {
        "source": {"file": "/w/a.py", "text": a_working},
        "base": {"revision": REVISION, "text": a_base},
        "symbol": "py:a.A",
        "workspace": {
            "root": "/w",
            "files": ["/w/a.py", f"/w/{module}.py"],
            "overlays": [{"file": f"/w/{module}.py", "text": x_working}],
            "baseRevision": REVISION,
            "bases": bases,
        },
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    return document


@pytest.mark.parametrize(
    ("module", "x_working", "x_base", "status"),
    [
        ("b", X_MODULE, None, "unchanged"),
        ("c", X_MODULE, {"file": "/w/b.py", "text": X_MODULE}, "unchanged"),
        ("b", X_MODULE.replace("self.a", "self.z"), {"text": X_MODULE}, "deleted"),
    ],
    ids=["unchanged-file", "renamed-file", "no-longer-assigned"],
)
def test_the_attributes_of_a_card_the_working_version_no_longer_draws(
    module: str, x_working: str, x_base: dict[str, Any] | None, status: str
) -> None:
    """The working version draws no card for X, so the base's card decides whether its attribute
    still exists: X in the working version (in c.py, which b.py was renamed to) still assigns a,
    so a is the unchanged end of the deleted read, in its working file; it is deleted only when X
    no longer assigns it. Before, a context card that the working document lacked counted as a
    file class, and a was deleted although its file was unchanged."""
    document = _without_card(module, x_working, x_base)
    x = f"py:{module}.X"
    assert _statuses(document) == {
        "py:a.A": "modified",
        "py:a.A.run": "modified",
        x: "unchanged",
        f"{x}.a": status,
    }
    assert _edges(document) == {
        f"e:inherits:py:a.A->{x}": "deleted",
        f"e:reads:py:a.A.run->{x}.a": "deleted",
    }
    attribute = {node["id"]: node for node in document["nodes"]}[f"{x}.a"]
    assert attribute["parent"] == x
    if status == "unchanged":
        assert attribute["range"]["file"] == f"/w/{module}.py"
        assert "revision" not in attribute["range"]
    else:
        assert attribute["range"]["revision"] == REVISION


def test_the_end_of_a_deleted_edge_keeps_its_container() -> None:
    """A stopped inheriting from Y, whose base class X assigns the attribute a that A read. The
    attribute still exists and is the end of the deleted read; its card X is the end of no
    deleted edge, as the working version never looks at Y's inheritance from X, but X holds the
    attribute, so it joins as its container, unchanged. Before, the attribute lost its parent
    and was a box of its own."""
    b = "class X:\n    def __init__(self):\n        self.a = 1\n\n\nclass Y(X):\n    pass\n"
    a_base = "from b import Y\n\n\nclass A(Y):\n    def run(self):\n        return self.a\n"
    a_working = "from b import Y\n\n\nclass A:\n    def run(self):\n        return 1\n"
    request: Any = {
        "source": {"file": "/w/a.py", "text": a_working},
        "base": {"revision": REVISION, "text": a_base},
        "symbol": "py:a.A",
        "workspace": {
            "root": "/w",
            "files": ["/w/a.py", "/w/b.py"],
            "overlays": [{"file": "/w/b.py", "text": b}],
            "baseRevision": REVISION,
        },
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert _statuses(document) == {
        "py:a.A": "modified",
        "py:a.A.run": "modified",
        "py:b.Y": "unchanged",
        "py:b.X": "unchanged",
        "py:b.X.a": "unchanged",
    }
    assert _edges(document) == {
        "e:inherits:py:a.A->py:b.Y": "deleted",
        "e:reads:py:a.A.run->py:b.X.a": "deleted",
    }
    nodes = {node["id"]: node for node in document["nodes"]}
    assert nodes["py:b.X.a"]["parent"] == "py:b.X"
    assert "parent" not in nodes["py:b.X"]
    assert "revision" not in nodes["py:b.X"]["range"]


def test_a_base_that_does_not_parse_leaves_its_file_without_status() -> None:
    request: Any = {
        "source": {"file": "/w/m.py", "text": FOO},
        "base": {"revision": REVISION, "text": "class Foo(:\n"},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert set(_statuses(document).values()) == {None}
    assert set(_edges(document).values()) == {None}
    problems = [d for d in document["diagnostics"] if d["code"] == "base-syntax-error"]
    assert [d["range"]["revision"] for d in problems] == [REVISION]
    assert document["meta"]["baseRevision"] == REVISION


@pytest.mark.skipif(sys.version_info >= (3, 12), reason="type aliases parse from Python 3.12 on")
def test_a_base_with_newer_syntax_is_reported_as_the_base_s_problem() -> None:
    """The working file parses and is drawn; the base needs a newer Python. newer-syntax keeps
    its code (Select Interpreter is the remedy) and carries the revision, and its message speaks
    of the base version, never of the open file (ADR 016)."""
    request: Any = {
        "source": {"file": "/w/m.py", "text": FOO},
        "base": {"revision": REVISION, "text": "type Alias = int\n\n\n" + FOO},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    [problem] = [d for d in document["diagnostics"] if d["code"] == "newer-syntax"]
    assert problem["range"]["revision"] == REVISION
    assert problem["message"].startswith("The base version uses type aliases (PEP 695)")
    assert "so its changes cannot be shown" in problem["message"]
    assert document["nodes"], "the working file is drawn"


def _calls(sources: dict[str, str], bases: dict[str, str | None], **params: Any) -> GraphDocument:
    request: Any = {
        "source": {"file": "/w/a.py"},
        "hops": 2,
        "direction": "outgoing",
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in sources),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in sources.items()],
            "baseRevision": REVISION,
            "bases": [
                {"file": f"/w/{name}", "base": {"revision": REVISION, "text": text}}
                for name, text in bases.items()
            ],
        },
        "options": {"useJedi": False},
        **params,
    }
    document = call_graph.analyze(request, support.analysis_job("python/callGraph"))
    _valid(document)
    return document


B_MODULE = "def g():\n    return 1\n\ndef h():\n    return 2\n\ndef k():\n    return h()\n"
A_BASE = "from b import g, h\n\ndef f():\n    g()\n    return h()\n\ndef old():\n    return g()\n"
A_WORKING = "from b import g, k\n\ndef f():\n    g()\n    return k()\n"


def test_an_added_call_is_an_added_edge_and_a_removed_one_a_deleted_edge() -> None:
    """P1-045 in the call graph: f calls k instead of h now."""
    document = _calls({"a.py": A_WORKING, "b.py": B_MODULE}, {"a.py": A_BASE}, symbol="py:a.f")
    assert _statuses(document) == {
        "py:a.f": "modified",
        "py:b.g": "unchanged",
        "py:b.k": "unchanged",
        "py:b.h": "unchanged",
    }
    assert _edges(document) == {
        "e:calls:py:a.f->py:b.g": "unchanged",
        "e:calls:py:a.f->py:b.k": "added",
        "e:calls:py:b.k->py:b.h": "unchanged",
        "e:calls:py:a.f->py:b.h": "deleted",
    }
    assert document["focus"] == "py:a.f"


def test_the_call_graph_of_a_ghost_function() -> None:
    document = _calls({"a.py": A_WORKING, "b.py": B_MODULE}, {"a.py": A_BASE}, symbol="py:a.old")
    assert _statuses(document) == {"py:a.old": "deleted", "py:b.g": "unchanged"}
    assert _edges(document) == {"e:calls:py:a.old->py:b.g": "deleted"}
    assert document["focus"] == "py:a.old"
    assert document["diagnostics"] == []


def test_the_callers_of_a_function_against_the_base() -> None:
    document = _calls(
        {"a.py": A_WORKING, "b.py": B_MODULE},
        {"a.py": A_BASE.replace("return g()", "return h()")},
        source={"file": "/w/b.py"},
        symbol="py:b.h",
        direction="incoming",
    )
    assert _statuses(document) == {
        "py:b.h": "unchanged",
        "py:b.k": "unchanged",
        "py:a.f": "modified",
        "py:a.old": "deleted",
    }
    assert _edges(document) == {
        "e:calls:py:b.k->py:b.h": "unchanged",
        "e:calls:py:a.f->py:b.k": "added",
        "e:calls:py:a.f->py:b.h": "deleted",
        "e:calls:py:a.old->py:b.h": "deleted",
    }


def test_a_renamed_file_keeps_its_unchanged_calls() -> None:
    """P1-049: new.py was old.py; its ids compare with the old module's."""
    request: Any = {
        "source": {"file": "/w/new.py"},
        "symbol": "py:new.f",
        "hops": 1,
        "direction": "outgoing",
        "workspace": {
            "root": "/w",
            "files": ["/w/b.py", "/w/new.py"],
            "overlays": [
                {"file": "/w/b.py", "text": B_MODULE},
                {"file": "/w/new.py", "text": "from b import g\n\ndef f():\n    return g()\n"},
            ],
            "baseRevision": REVISION,
            "bases": [
                {
                    "file": "/w/new.py",
                    "base": {
                        "revision": REVISION,
                        "file": "/w/old.py",
                        "text": "from b import g\n\ndef f():\n    return g()\n",
                    },
                }
            ],
        },
        "options": {"useJedi": False},
    }
    document = call_graph.analyze(request, support.analysis_job("python/callGraph"))
    _valid(document)
    assert _statuses(document) == {"py:new.f": "unchanged", "py:b.g": "unchanged"}
    assert _edges(document) == {"e:calls:py:new.f->py:b.g": "unchanged"}


def test_omitted_bases_leave_their_files_without_status() -> None:
    request: Any = {
        "source": {"file": "/w/a.py"},
        "symbol": "py:a.f",
        "hops": 1,
        "direction": "outgoing",
        "workspace": {
            "root": "/w",
            "files": ["/w/a.py", "/w/b.py"],
            "overlays": [
                {"file": "/w/a.py", "text": A_WORKING},
                {"file": "/w/b.py", "text": B_MODULE},
            ],
            "baseRevision": REVISION,
            "omittedBases": ["/w/a.py"],
        },
        "options": {"useJedi": False},
    }
    document = call_graph.analyze(request, support.analysis_job("python/callGraph"))
    _valid(document)
    found = _statuses(document)
    assert found["py:a.f"] is None
    assert found["py:b.k"] == "unchanged"
    assert all("change" not in edge for edge in document["edges"])
    partial = [d for d in document["diagnostics"] if d["code"] == "changes-partial"]
    assert [d["args"] for d in partial] == [{"files": 1}]
    assert document["meta"]["baseRevision"] == REVISION


def test_the_call_graph_of_a_deleted_file() -> None:
    request: Any = {
        "source": {"file": "/w/a.py", "text": None},
        "symbol": "py:a.f",
        "hops": 1,
        "direction": "outgoing",
        "workspace": {
            "root": "/w",
            "files": ["/w/b.py"],
            "overlays": [{"file": "/w/b.py", "text": B_MODULE}],
            "baseRevision": REVISION,
            "bases": [{"file": "/w/a.py", "base": {"revision": REVISION, "text": A_BASE}}],
        },
        "options": {"useJedi": False},
    }
    document = call_graph.analyze(request, support.analysis_job("python/callGraph"))
    _valid(document)
    assert _statuses(document) == {
        "py:a.f": "deleted",
        "py:b.g": "unchanged",
        "py:b.h": "unchanged",
    }
    assert _edges(document) == {
        "e:calls:py:a.f->py:b.g": "deleted",
        "e:calls:py:a.f->py:b.h": "deleted",
    }
    assert document["focus"] == "py:a.f"
    assert document["diagnostics"] == []


def test_a_base_that_does_not_parse_in_another_file() -> None:
    """b.py's base does not parse: its functions and the calls into them get no status, and
    the problem names b.py in the base revision."""
    document = _calls({"a.py": A_WORKING, "b.py": B_MODULE}, {"b.py": "def g(:\n"}, symbol="py:a.f")
    found = _statuses(document)
    assert found["py:a.f"] == "unchanged"
    assert {found["py:b.g"], found["py:b.k"]} == {None}
    # f's calls into b compare as one version resolves them: b is the same in both.
    assert not [node for node in document["nodes"] if node["kind"] == "unresolved"]
    assert set(_edges(document).values()) == {None}
    problems = [d for d in document["diagnostics"] if d["code"] == "base-syntax-error"]
    assert [(d["range"]["file"], d["range"]["revision"]) for d in problems] == [
        ("/w/b.py", REVISION)
    ]


def test_a_working_file_that_does_not_parse_is_the_same_in_both_versions() -> None:
    """b.py does not parse while it is edited: its calls stay unresolved in both versions, so
    f's edges to them are unchanged rather than added, and b.py's symbols have no status."""
    document = _calls({"a.py": A_WORKING, "b.py": "def g(:\n"}, {"b.py": B_MODULE}, symbol="py:a.f")
    assert _statuses(document) == {
        "py:a.f": "unchanged",
        "unresolved:py:a.f/g": "unchanged",
        "unresolved:py:a.f/k": "unchanged",
    }
    assert set(_edges(document).values()) == {"unchanged"}
    assert not [d for d in document["diagnostics"] if d["code"] == "base-syntax-error"]


def _flow(working: str | None, base: str | None, symbol: str) -> GraphDocument:
    request: Any = {
        "source": {"file": "/w/m.py", "text": working},
        "symbol": symbol,
        "base": {"revision": REVISION, "text": base},
        "workspace": {"root": "/w"},
    }
    document = control_flow.analyze(request, support.analysis_job("python/controlFlow"))
    _valid(document)
    return document


def test_an_unchanged_source_is_compared_when_its_text_is_its_base() -> None:
    """ControlFlowParams and DiffCompareParams take only params.base (their workspace has no
    baseRevision): for a source that Git reports as unchanged, the host sends its own text as the
    base, so these views are compared like the class anatomy and the call graph of the same file
    (ADR 016). Equal texts compare without a second parse."""
    text = "def f(x):\n    if x:\n        return 1\n    return 2\n"
    document = _flow(text, text, "py:m.f")
    assert document["meta"]["baseRevision"] == REVISION
    assert {node.get("change") for node in document["nodes"]} == {"unchanged"}
    assert {edge.get("change") for edge in document["edges"]} == {"unchanged"}
    summary = changes.analyze(
        {
            "language": "python",
            "source": {"file": "/w/m.py", "text": text},
            "base": {"revision": REVISION, "text": text},
            "workspace": {"root": "/w"},
        },
        support.analysis_job("diff/compare"),
    )
    assert summary["baseRevision"] == REVISION
    assert summary["hunks"] == []
    assert {node.get("change") for node in summary["symbols"]} == {"unchanged"}
    # Without the base the same requests are not compared at all.
    plain = control_flow.analyze(
        {
            "source": {"file": "/w/m.py", "text": text},
            "symbol": "py:m.f",
            "workspace": {"root": "/w"},
        },
        support.analysis_job("python/controlFlow"),
    )
    assert "baseRevision" not in plain["meta"]
    assert {node.get("change") for node in plain["nodes"]} == {None}


def _paths(document: GraphDocument) -> dict[str, tuple[str | None, object]]:
    found: dict[str, tuple[str | None, object]] = {}
    for node in document["nodes"]:
        props = cast("dict[str, object]", node.get("props", {}))
        found[node["id"].partition("@")[2]] = (node.get("change"), props.get("removedLines"))
    return found


def test_the_control_flow_aligns_statements_and_marks_removed_lines() -> None:
    base = "def f(x):\n    if x:\n        return 1\n    y = x + 1\n    z = y * 2\n    return z\n"
    working = "def f(x):\n    y = x + 1\n    z = y * 3\n    log(z)\n    return z\n"
    document = _flow(working, base, "py:m.f")
    assert _paths(document) == {
        "entry": ("unchanged", None),
        "body/0": ("modified", 2),
        "body/3": ("unchanged", None),
        "exit": ("unchanged", None),
    }
    edges = {
        (e["source"].partition("@")[2], e["target"].partition("@")[2]): e.get("change")
        for e in document["edges"]
    }
    # The entry flowed into the if before.
    assert edges[("entry", "body/0")] == "added"
    assert edges[("body/3", "exit")] == "unchanged"
    assert document["meta"]["baseRevision"] == REVISION


def _flows(document: GraphDocument) -> dict[tuple[str, str], tuple[str | None, object]]:
    return {
        (edge["source"].partition("@")[2], edge["target"].partition("@")[2]): (
            edge.get("change"),
            edge.get("props"),
        )
        for edge in document["edges"]
    }


def test_a_flow_that_the_working_version_lost_comes_back_deleted() -> None:
    """The break is gone: the base flowed from it to the return after the loop, and both ends
    still exist (the new statement takes the break's place), so that flow comes back deleted, as
    the edges of the other views compare by id."""
    base = (
        "def f(x):\n    while x:\n        if x > 1:\n            break\n        x -= 1\n"
        "    return x\n"
    )
    document = _flow(base.replace("break", "x -= 2"), base, "py:m.f")
    flows = _flows(document)
    assert flows.pop(("body/0/body/0/body/0", "body/1")) == ("deleted", None)
    assert flows.pop(("body/0/body/0/body/0", "body/0/body/1")) == ("added", None)
    assert {change for change, _ in flows.values()} == {"unchanged"}
    deleted = next(edge for edge in document["edges"] if edge.get("change") == "deleted")
    assert deleted["id"] == "e:flow:py:m.f@body/0/body/0/body/0->py:m.f@body/1"
    # A removed return: its flow to the exit leaves from the statement in its place.
    base = "def g(x):\n    if x:\n        return 1\n    y = 2\n    return y\n"
    flows = _flows(_flow(base.replace("return 1", "x = 1"), base, "py:m.g"))
    assert flows[("body/0/body/0", "exit")] == ("deleted", None)
    assert flows[("body/0/body/0", "body/1")] == ("added", None)


def test_the_control_flow_of_ghost_and_added_functions() -> None:
    base = "def f():\n    return 1\n\ndef gone():\n    print(1)\n"
    working = "def f():\n    return 1\n\ndef new():\n    print(2)\n"
    ghost = _flow(working, base, "py:m.gone")
    assert {change for change, _ in _paths(ghost).values()} == {"deleted"}
    assert {edge.get("change") for edge in ghost["edges"]} == {"deleted"}
    entry = next(node for node in ghost["nodes"] if node["id"] == "py:m.gone@entry")
    assert entry["range"]["revision"] == REVISION
    assert ghost["focus"] == "py:m.gone@entry"
    added = _flow(working, base, "py:m.new")
    assert {change for change, _ in _paths(added).values()} == {"added"}
    same = _flow(working, base, "py:m.f")
    assert {change for change, _ in _paths(same).values()} == {"unchanged"}
    missing = _flow(working, base, "py:m.nowhere")
    assert [d["code"] for d in missing["diagnostics"]] == ["symbol-not-found"]


def test_the_control_flow_of_a_renamed_function_compares_with_its_old_version() -> None:
    base = "def old(x):\n    if x:\n        return 1\n    return 2\n"
    document = _flow(base.replace("old", "new"), base, "py:m.new")
    assert _paths(document) == {
        "entry": ("modified", None),  # the header names the function
        "body/0": ("unchanged", None),
        "body/0/body/0": ("unchanged", None),
        "body/1": ("unchanged", None),
        "exit": ("unchanged", None),
    }
    assert {edge.get("change") for edge in document["edges"]} == {"unchanged"}
    # The entry stands for the function: the base id it was renamed from, as in the call graph
    # (owner decision D-M5-1). No other node carries a detail.
    assert _details(document) == {"py:m.new@entry": {"renamedFrom": "py:m.old"}}
    # The old name is no ghost: the working version has the function under its new name.
    gone = _flow(base.replace("old", "new"), base, "py:m.old")
    assert [d["code"] for d in gone["diagnostics"]] == ["symbol-not-found"]
    assert gone["nodes"] == []


def _details(document: GraphDocument) -> dict[str, object]:
    return {
        node["id"]: node["changeDetail"] for node in document["nodes"] if "changeDetail" in node
    }


def _flow_at(working: str, base: str, line: int, *, base_file: str | None = None) -> GraphDocument:
    """The control flow at a position, as the host asks where the shown function's name was."""
    request: Any = {
        "source": {"file": "/w/m.py", "text": working},
        "position": {"line": line, "character": 4},
        "base": {
            "revision": REVISION,
            "text": base,
            **({} if base_file is None else {"file": base_file}),
        },
        "workspace": {"root": "/w"},
    }
    document = control_flow.analyze(request, support.analysis_job("python/controlFlow"))
    _valid(document)
    return document


def test_the_entry_of_a_method_whose_class_was_renamed_names_its_old_id() -> None:
    """A method that only its class's rename moved keeps its header, so its entry is unchanged,
    and still carries the old id; a method renamed in its class is modified. (A class whose
    method was renamed is no rename: its own part names its members.)"""
    base = "class Old:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n"
    working = base.replace("class Old", "class New")
    moved = _flow(working, base, "py:m.New.f")
    assert _paths(moved)["entry"] == ("unchanged", None)
    assert {change for change, _ in _paths(moved).values()} == {"unchanged"}
    assert _details(moved) == {"py:m.New.f@entry": {"renamedFrom": "py:m.Old.f"}}
    # By position, as the host asks after the class's rename.
    assert _details(_flow_at(working, base, 4)) == {
        "py:m.New.g@entry": {"renamedFrom": "py:m.Old.g"}
    }
    renamed = _flow(base.replace("def g", "def h"), base, "py:m.Old.h")
    assert _paths(renamed)["entry"] == ("modified", None)
    assert _details(renamed) == {"py:m.Old.h@entry": {"renamedFrom": "py:m.Old.g"}}


def test_a_function_renamed_back_to_its_base_name_has_no_old_id() -> None:
    """The working tree renamed helper to fetch (the entry names helper), then the user renamed
    it back: the function is the base's own again, unchanged and without renamedFrom, and fetch,
    which neither version has, is not found. The host recognizes the undo by the base id it
    remembered for fetch (ADR 017)."""
    base = "def a():\n    return 0\n\n\ndef helper():\n    x = 1\n    return x\n"
    renamed = base.replace("def helper", "def fetch")
    assert _details(_flow_at(renamed, base, 4)) == {
        "py:m.fetch@entry": {"renamedFrom": "py:m.helper"}
    }
    back = _flow_at(base, base, 4)
    assert back["focus"] == "py:m.helper@entry"
    assert {node.get("change") for node in back["nodes"]} == {"unchanged"}
    assert _details(back) == {}
    lost = _flow(base, base, "py:m.fetch")
    assert [d["code"] for d in lost["diagnostics"]] == ["symbol-not-found"]


def test_a_renamed_function_of_a_renamed_file_names_its_old_id_in_the_working_module() -> None:
    """The base's ids map into the working module first (P1-049), as renamedFrom does in the other
    views."""
    base = "def helper():\n    x = 1\n    return x\n"
    document = _flow_at(base.replace("helper", "fetch"), base, 0, base_file="/w/old.py")
    assert document["focus"] == "py:m.fetch@entry"
    assert _details(document) == {"py:m.fetch@entry": {"renamedFrom": "py:m.helper"}}


def test_an_unrelated_new_function_at_a_deleted_ones_place_has_no_old_id() -> None:
    """helper deleted with its blank lines puts the next function at its name's position; a new
    function there, or one the base has, is no rename (D-M5-1: the host then shows a notice)."""
    base = (
        "def a():\n    return 0\n\n\ndef helper():\n    x = 1\n    return x\n\n\n"
        "def b():\n    y = 2\n    return y\n"
    )
    lines = base.splitlines(keepends=True)
    deleted = "".join(lines[:4] + lines[9:])
    neighbour = _flow_at(deleted, base, 4)
    assert neighbour["focus"] == "py:m.b@entry"
    assert _paths(neighbour)["entry"] == ("unchanged", None)
    assert _details(neighbour) == {}
    fresh = base.replace(
        "def helper():\n    x = 1\n    return x\n",
        "def fresh(q):\n    for i in q:\n        print(i)\n",
    )
    new = _flow_at(fresh, base, 4)
    assert new["focus"] == "py:m.fresh@entry"
    assert {node.get("change") for node in new["nodes"]} == {"added"}
    assert _details(new) == {}
    # The deleted function itself is drawn as its ghost.
    ghost = _flow(deleted, base, "py:m.helper")
    assert {node.get("change") for node in ghost["nodes"]} == {"deleted"}
    assert _details(ghost) == {}


@pytest.mark.parametrize("fixture", ["cfg_cases.py", "cfg_except_star.py", "retrying_client.py"])
def test_every_flowchart_compared_with_itself_is_unchanged(fixture: str) -> None:
    """The pieces of code the comparison aligns follow the builder's node paths: compared with
    itself, every node and edge of every function is unchanged."""
    text = read(FIXTURES / fixture)
    functions = [s for s in module(text).symbols if s.kind in ("function", "method")]
    if module(text).source.tree is None:
        pytest.skip("the fixture needs a newer Python")
    assert functions
    for function in functions:
        document = _flow(text, text, function.id)
        changed = [n["id"] for n in document["nodes"] if n.get("change") != "unchanged"]
        changed += [e["id"] for e in document["edges"] if e.get("change") != "unchanged"]
        assert changed == [], function.id
        assert not [n for n in document["nodes"] if "removedLines" in n.get("props", {})]


def test_handlers_and_cases_compare_by_their_headers() -> None:
    base = (
        "def f(x):\n    try:\n        a = x()\n    except ValueError:\n        return 1\n"
        '    finally:\n        print("done")\n'
        "    match a:\n        case 1:\n            pass\n        case _:\n            a = 2\n"
        "    return a\n"
    )
    working = base.replace("except ValueError:", "except (ValueError, KeyError):")
    document = _flow(working.replace("case 1:", "case 3:"), base, "py:m.f")
    found = {path: change for path, (change, _) in _paths(document).items()}
    assert {path for path, change in found.items() if change != "unchanged"} == {
        "body/0/handler0",
        "body/1/case0",
    }
    assert {edge.get("change") for edge in document["edges"]} == {"unchanged"}


def _code(*rows: str) -> str:
    return "\n".join(rows) + "\n"


def _changed_nodes(document: GraphDocument) -> set[str]:
    return {path for path, verdict in _paths(document).items() if verdict != ("unchanged", None)}


def _changed_flows(document: GraphDocument) -> dict[tuple[str, str], str | None]:
    return {ends: change for ends, (change, _) in _flows(document).items() if change != "unchanged"}


_Verdicts = dict[str, tuple[str | None, object]]


def _marked(working: str, base: str) -> _Verdicts:
    """The verdicts of the nodes of f's flowchart compared with the base that are not
    ('unchanged', None)."""
    found = _paths(_flow(working, base, "py:m.f"))
    return {path: verdict for path, verdict in found.items() if verdict != ("unchanged", None)}


_WITH = ("def f(m):", "    with m:", "        a()")
_LOOP_WITH = ("def f(m, y):", "    for x in y:", "        with m:", "            a()")
_FINALLY = ("def f():", "    try:", "        a()", "    finally:", "        h()")
_HANDLED = ("def f():", "    try:", "        a()", "    except E:", "        g()", "    finally:")
_LOOP_FINALLY = (
    "def f(y):",
    "    for x in y:",
    "        try:",
    "            a()",
    "        finally:",
)
_LOOP_ELSE = ("def f(y):", "    for x in y:", "        a()", "    else:", "        g()")
_ELIF = ("def f(a, b, c):", "    if a:", "        return 1", "    elif b:", "        y()")
_ELSE_IF = ("def f(a, b, c):", "    if a:", "        return 1", "    else:", "        if b:")
_SECOND_ELIF = (*_ELIF[:-1], "        return 2", "    elif c:", "        y()")
_SECOND_ELSE_IF = (*_ELIF[:-1], "        return 2", "    else:", "        if c:")
_EARLY_RETURN = ("def f(c):", "    try:", "        if c:", "            return 1", "        a()")
_EARLY_BREAK = ("def f(y, c):", "    for x in y:", "        try:", "            if c:")
_EARLY_BREAK_REST = (
    "                break",
    "            a()",
    "        finally:",
    "            h()",
)
_MOVES: dict[str, tuple[str, str, str]] = {
    # A statement moved into or out of the with block before it keeps its pieces and its flows,
    # as the block's end leads on to it either way.
    "return into with": (
        _code(*_WITH, "    return b()"),
        _code(*_WITH, "        return b()"),
        "body/0/body/1",
    ),
    "return out of with": (
        _code(*_WITH, "        return b()"),
        _code(*_WITH, "    return b()"),
        "body/1",
    ),
    "raise into with": (
        _code(*_WITH, "    raise E"),
        _code(*_WITH, "        raise E"),
        "body/0/body/1",
    ),
    "break into with": (
        _code(*_LOOP_WITH, "        break"),
        _code(*_LOOP_WITH, "            break"),
        "body/0/body/0/body/1",
    ),
    "break out of with": (
        _code(*_LOOP_WITH, "            break", "    g()"),
        _code(*_LOOP_WITH, "        break", "    g()"),
        "body/0/body/1",
    ),
    "continue into with": (
        _code(*_LOOP_WITH, "        continue", "        b()"),
        _code(*_LOOP_WITH, "            continue", "        b()"),
        "body/0/body/0/body/1",
    ),
    "if into with": (
        _code(*_WITH, "    if c:", "        b()"),
        _code(*_WITH, "        if c:", "            b()"),
        "body/0/body/1",
    ),
    "for into with": (
        _code(*_WITH, "    for x in y:", "        b()"),
        _code(*_WITH, "        for x in y:", "            b()"),
        "body/0/body/1",
    ),
    "try into with": (
        _code(*_WITH, "    try:", "        b()", "    except E:", "        h()"),
        _code(*_WITH, "        try:", "            b()", "        except E:", "            h()"),
        "body/0/body/1",
    ),
    "with into with": (
        _code(*_WITH, "    with n:", "        b()"),
        _code(*_WITH, "        with n:", "            b()"),
        "body/0/body/1",
    ),
    "simple statement after a compound one into with": (
        _code("def f(m, c):", "    with m:", "        if c:", "            a()", "    b()"),
        _code("def f(m, c):", "    with m:", "        if c:", "            a()", "        b()"),
        "body/0/body/1",
    ),
    "first statement of a block into with": (
        _code(*_WITH, "    b()", "    c()"),
        _code(*_WITH, "        b()", "    c()"),
        "body/0/body/0",
    ),
    "first statement of a block into if": (
        _code("def f(c):", "    if c:", "        a()", "    b()", "    d()"),
        _code("def f(c):", "    if c:", "        a()", "        b()", "    d()"),
        "body/0/body/0",
    ),
    "first statement of a block into for": (
        _code("def f(y):", "    for x in y:", "        a()", "    b()", "    d()"),
        _code("def f(y):", "    for x in y:", "        a()", "        b()", "    d()"),
        "body/0/body/0",
    ),
    "first statement of a block into finally": (
        _code(*_FINALLY, "    b()", "    d()"),
        _code(*_FINALLY, "        b()", "    d()"),
        "body/0/finalbody/0",
    ),
    "return into async with": (
        _code("async def f(m):", "    async with m:", "        a()", "    return b()"),
        _code("async def f(m):", "    async with m:", "        a()", "        return b()"),
        "body/0/body/1",
    ),
    "return into nested with": (
        _code(
            "def f(m, n):",
            "    with m:",
            "        with n:",
            "            a()",
            "        return b()",
        ),
        _code(
            "def f(m, n):",
            "    with m:",
            "        with n:",
            "            a()",
            "            return b()",
        ),
        "body/0/body/0/body/1",
    ),
    # A jump moved to the end of a finally block discards an exception on its way through.
    "return into finally": (
        _code(*_FINALLY, "    return x"),
        _code(*_FINALLY, "        return x"),
        "body/0/finalbody/1",
    ),
    "return out of finally": (
        _code(*_FINALLY, "        return x"),
        _code(*_FINALLY, "    return x"),
        "body/1",
    ),
    "return into finally with a handler": (
        _code(*_HANDLED, "        h()", "    return x"),
        _code(*_HANDLED, "        h()", "        return x"),
        "body/0/finalbody/1",
    ),
    "return into finally after a return in the try": (
        _code(*_EARLY_RETURN, "    finally:", "        h()", "    return x"),
        _code(*_EARLY_RETURN, "    finally:", "        h()", "        return x"),
        "body/0/finalbody/1",
    ),
    "break into finally": (
        _code(*_LOOP_FINALLY, "            h()", "        break"),
        _code(*_LOOP_FINALLY, "            h()", "            break"),
        "body/0/body/0/finalbody/1",
    ),
    "continue into finally": (
        _code(*_LOOP_FINALLY, "            h()", "        continue", "    g()"),
        _code(*_LOOP_FINALLY, "            h()", "            continue", "    g()"),
        "body/0/body/0/finalbody/1",
    ),
    "continue into finally after a break in the try": (
        _code(*_EARLY_BREAK, *_EARLY_BREAK_REST, "        continue"),
        _code(*_EARLY_BREAK, *_EARLY_BREAK_REST, "            continue"),
        "body/0/body/0/finalbody/1",
    ),
    # Between two blocks of the same compound statement.
    "if body to else": (
        _code("def f(c):", "    if c:", "        a()", "        b()", "    else:", "        g()"),
        _code("def f(c):", "    if c:", "        a()", "    else:", "        b()", "        g()"),
        "body/0/orelse/0",
    ),
    # An else block that holds an if alone draws it as an elif, which that else block holds.
    "statement out of an else block that turns into an elif": (
        _code(*_ELSE_IF, "            y()", "        z()"),
        _code(*_ELIF, "    z()"),
        "body/1",
    ),
    "statement into the else block that holds an elif": (
        _code(*_ELIF, "    z()"),
        _code(*_ELSE_IF, "            y()", "        z()"),
        "body/0/orelse/1",
    ),
    "statement out of an else block that turns into a second elif": (
        _code(*_SECOND_ELSE_IF, "            y()", "        z()"),
        _code(*_SECOND_ELIF, "    z()"),
        "body/1",
    ),
    "statement into the else block that holds a second elif": (
        _code(*_SECOND_ELIF, "    z()"),
        _code(*_SECOND_ELSE_IF, "            y()", "        z()"),
        "body/0/elif1/orelse/1",
    ),
    # Moves that change nothing a run does show as well (ADR 016): the loop has no break, and
    # the continue ends the loop body either way.
    "return into the else block of a loop without a break": (
        _code(*_LOOP_ELSE, "    return x"),
        _code(*_LOOP_ELSE, "        return x"),
        "body/0/orelse/1",
    ),
    "continue into the with block that ends a loop body": (
        _code(*_LOOP_WITH, "        continue", "    g()"),
        _code(*_LOOP_WITH, "            continue", "    g()"),
        "body/0/body/0/body/1",
    ),
}


@pytest.mark.parametrize(("base", "working", "moved"), _MOVES.values(), ids=list(_MOVES))
def test_a_statement_moved_across_the_end_of_a_block_is_modified(
    base: str, working: str, moved: str
) -> None:
    """Owner decision of 2026-12-16 (ADR 016): a node that would be unchanged is modified when a
    piece of it comes from a base node that another block holds and both blocks exist in both
    versions. Without the rule every node of these flowcharts is unchanged (a few show the move
    by an edge), while diff/compare marks the function modified."""
    _, nodes = compare(base, working)
    assert nodes["py:m.f"]["change"] == "modified"
    assert _changed_nodes(_flow(working, base, "py:m.f")) == {moved}


def test_code_wrapped_in_a_new_block_or_taken_out_of_a_removed_one_stays_as_before() -> None:
    """The rule needs both blocks in both versions: code wrapped in a new block, or taken out of
    a removed one, stays unchanged beside the added compound node, its edges and the removed
    lines, exactly as before the rule."""
    plain = _code("def f(m):", "    a()", "    return b()")
    held = _code("def f(m):", "    with m:", "        a()", "        return b()")
    wrapped = _flow(held, plain, "py:m.f")
    assert _paths(wrapped) == {
        "entry": ("unchanged", None),
        "body/0": ("added", None),
        "body/0/body/0": ("unchanged", None),
        "body/0/body/1": ("unchanged", None),
        "exit": ("unchanged", None),
    }
    assert _changed_flows(wrapped) == {
        ("entry", "body/0"): "added",
        ("body/0", "body/0/body/0"): "added",
        ("entry", "body/0/body/0"): "deleted",
    }
    unwrapped = _flow(plain, held, "py:m.f")
    assert _paths(unwrapped) == {
        "entry": ("unchanged", None),
        "body/0": ("unchanged", 1),
        "body/1": ("unchanged", None),
        "exit": ("unchanged", None),
    }
    assert _changed_flows(unwrapped) == {("entry", "body/0"): "added"}
    # Part of a block, into a new with block and out of a removed one.
    loose = _code("def f(m, c):", "    a()", "    if c:", "        return 1", "    return b()")
    part = _code(
        "def f(m, c):",
        "    with m:",
        "        a()",
        "        if c:",
        "            return 1",
        "    return b()",
    )
    assert _changed_nodes(_flow(part, loose, "py:m.f")) == {"body/0"}
    assert _paths(_flow(part, loose, "py:m.f"))["body/0"] == ("added", None)
    assert _changed_nodes(_flow(loose, part, "py:m.f")) == {"body/0"}
    assert _paths(_flow(loose, part, "py:m.f"))["body/0"] == ("unchanged", 1)
    # Into a new try statement, and into a new if inside a with block that both versions have.
    bare = _code("def f():", "    a()", "    return b()")
    guarded = _code(
        "def f():", "    try:", "        a()", "        return b()", "    finally:", "        h()"
    )
    assert _changed_nodes(_flow(guarded, bare, "py:m.f")) == {
        "body/0",
        "body/0/finalbody",
        "body/0/finalbody/0",
    }
    nested = _code(
        "def f(m):", "    with m:", "        if c:", "            a()", "            return b()"
    )
    assert _changed_nodes(_flow(nested, held, "py:m.f")) == {"body/0/body/0"}


_PLAIN = ("def f(c, m, y):", "    a()", "    return b()")
_WRAPPERS: dict[str, tuple[str, set[str]]] = {
    # The wrapped code with the compound statement around it, and the nodes that are added.
    "with": (_code(_PLAIN[0], "    with m:", "        a()", "        return b()"), {"body/0"}),
    "if and its else block": (
        _code(_PLAIN[0], "    if c:", "        a()", "    else:", "        return b()"),
        {"body/0"},
    ),
    "if and an elif": (
        _code(_PLAIN[0], "    if c:", "        a()", "    elif m:", "        return b()"),
        {"body/0", "body/0/elif1"},
    ),
    "for and its else block": (
        _code(_PLAIN[0], "    for x in y:", "        a()", "    else:", "        return b()"),
        {"body/0"},
    ),
    "while and its else block": (
        _code(_PLAIN[0], "    while c:", "        a()", "    else:", "        return b()"),
        {"body/0"},
    ),
    "try and its else block": (
        _code(
            _PLAIN[0],
            "    try:",
            "        a()",
            "    except E:",
            "        h()",
            "    else:",
            "        return b()",
        ),
        {"body/0", "body/0/handler0", "body/0/handler0/0"},
    ),
    "match": (
        _code(
            _PLAIN[0],
            "    match c:",
            "        case 1:",
            "            a()",
            "            return b()",
        ),
        {"body/0", "body/0/case0"},
    ),
}


@pytest.mark.parametrize(("held", "added"), _WRAPPERS.values(), ids=list(_WRAPPERS))
def test_code_wrapped_in_a_new_statement_or_taken_out_of_a_removed_one_is_not_marked(
    held: str, added: set[str]
) -> None:
    """Code wrapped in a new with, if, for, while, try or match statement, its else block and
    elif included, or taken out of a removed one, stays unchanged beside the added or deleted
    compound node (owner decisions of 2026-12-16 and 2026-12-17, ADR 016): the else block of a
    new statement is new with it."""
    plain = _code(*_PLAIN)
    wrapped = _paths(_flow(held, plain, "py:m.f"))
    assert {path for path, (change, _) in wrapped.items() if change != "unchanged"} == added
    assert {wrapped[path][0] for path in added} == {"added"}
    unwrapped = _paths(_flow(plain, held, "py:m.f"))
    assert {change for change, _ in unwrapped.values()} == {"unchanged"}


_RETURNED = ("def f(c):", "    if c:", "        return 1")
_RAISED = ("def f(c):", "    if c:", "        raise E")
_BROKEN = ("def f(s):", "    for c in s:", "        if c:", "            break")
_CONTINUED = ("def f(s):", "    for c in s:", "        if c:", "            continue")
_HELD_RETURN = ("def f(c, m):", "    if c:", "        with m:", "            return 1")
_BRANCHED = (
    "def f(c, d):",
    "    if c:",
    "        if d:",
    "            return 1",
    "        else:",
    "            return 2",
)
_EXCEPTED = (
    "def f():",
    "    try:",
    "        a()",
    "    except E:",
    "        return 1",
    "    except G:",
    "        raise H",
)
_ENDLESS = ("def f():", "    while True:", "        a()")
_ELSE_BLOCKS: dict[str, tuple[str, str, set[str], set[str]]] = {
    # The superfluous else after a jump (ruff RET505), also where the body jumps on every path of
    # a nested statement: the version with the else block, the one without, and the nodes the rule
    # marks in each when it is the working version.
    "if after a return": (
        _code(*_RETURNED, "    else:", "        x()", "        return 2"),
        _code(*_RETURNED, "    x()", "    return 2"),
        {"body/0/orelse/0", "body/0/orelse/1"},
        {"body/1", "body/2"},
    ),
    "if after a raise": (
        _code(*_RAISED, "    else:", "        return 2"),
        _code(*_RAISED, "    return 2"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "if after a break": (
        _code(*_BROKEN, "        else:", "            x()"),
        _code(*_BROKEN, "        x()"),
        {"body/0/body/0/orelse/0"},
        {"body/0/body/1"},
    ),
    "if after a continue": (
        _code(*_CONTINUED, "        else:", "            x()"),
        _code(*_CONTINUED, "        x()"),
        {"body/0/body/0/orelse/0"},
        {"body/0/body/1"},
    ),
    "if after a with that returns": (
        _code(*_HELD_RETURN, "    else:", "        y()"),
        _code(*_HELD_RETURN, "    y()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "if after a nested if that returns on both branches": (
        _code(*_BRANCHED, "    else:", "        y()"),
        _code(*_BRANCHED, "    y()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    # A try's else block after handlers that all jump, and a loop's that never runs.
    "try after handlers that return and raise": (
        _code(*_EXCEPTED, "    else:", "        c()"),
        _code(*_EXCEPTED, "    c()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "while True": (
        _code(*_ENDLESS, "    else:", "        z()"),
        _code(*_ENDLESS, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    # An elif is the only statement of the else block of the link before it: turned into a
    # separate if beside it (ruff RET505 for an elif), it leaves that block, and an if joined into
    # an elif enters it, after the first link and after several.
    "elif after a return": (
        _code(*_RETURNED, "    elif d:", "        return 2", "    return 3"),
        _code(*_RETURNED, "    if d:", "        return 2", "    return 3"),
        {"body/0/elif1"},
        {"body/1"},
    ),
    "elif after a break": (
        _code(*_BROKEN, "        elif c > 1:", "            x()"),
        _code(*_BROKEN, "        if c > 1:", "            x()"),
        {"body/0/body/0/elif1"},
        {"body/0/body/1"},
    ),
    "elif after a with that returns": (
        _code(*_HELD_RETURN, "    elif d:", "        y()"),
        _code(*_HELD_RETURN, "    if d:", "        y()"),
        {"body/0/elif1"},
        {"body/1"},
    ),
    "second elif after a return and a raise": (
        _code(*_RETURNED, "    elif d:", "        raise E", "    elif e:", "        x()"),
        _code(*_RETURNED, "    elif d:", "        raise E", "    if e:", "        x()"),
        {"body/0/elif2"},
        {"body/1"},
    ),
    "third elif after returns": (
        _code(
            *_RETURNED,
            "    elif d:",
            "        return 2",
            "    elif e:",
            "        return 3",
            "    elif g:",
            "        x()",
        ),
        _code(
            *_RETURNED,
            "    elif d:",
            "        return 2",
            "    elif e:",
            "        return 3",
            "    if g:",
            "        x()",
        ),
        {"body/0/elif3"},
        {"body/1"},
    ),
    "else block of an elif after returns": (
        _code(*_RETURNED, "    elif d:", "        return 2", "    else:", "        x()"),
        _code(*_RETURNED, "    elif d:", "        return 2", "    x()"),
        {"body/0/elif1/orelse/0"},
        {"body/1"},
    ),
}


@pytest.mark.parametrize(
    ("held", "loose", "into", "out_of"), _ELSE_BLOCKS.values(), ids=list(_ELSE_BLOCKS)
)
def test_code_moved_into_or_out_of_an_else_block_after_a_jump_is_modified(
    held: str, loose: str, into: set[str], out_of: set[str]
) -> None:
    """Owner decision of 2026-12-17 (ADR 016): an else block exists wherever its if, elif, for,
    while or try statement does, with or without statements, so code moved into an ``else:`` that
    only the working version writes, or out of one that only the base writes, crosses the end of a
    block that both versions have. Where the block follows a jump on every path, or never runs,
    the moved statements keep their pieces and flows: before the decision every node and edge was
    unchanged, while diff/compare marked the function modified; now the moved nodes show."""
    for base, working, moved in ((loose, held, into), (held, loose, out_of)):
        _, nodes = compare(base, working)
        assert nodes["py:m.f"]["change"] == "modified"
        document = _flow(working, base, "py:m.f")
        assert _changed_nodes(document) == moved
        assert {_paths(document)[path] for path in moved} == {("modified", None)}
        assert _changed_flows(document) == {}


_IF_PLAIN = ("def f(c):", "    if c:", "        a()")
_LOOP_PLAIN = ("def f(y):", "    for x in y:", "        a()")
_LOOP_BREAK = ("def f(y):", "    for x in y:", "        if x:", "            break")
_WHILE_PLAIN = ("def f(c):", "    while c:", "        a()")
_ASYNC_LOOP_PLAIN = ("async def f(y):", "    async for x in y:", "        a()")
_HANDLED_PLAIN = ("def f():", "    try:", "        a()", "    except E:", "        h()")
_ELSE_BLOCKS_WITH_FLOWS: dict[str, tuple[str, str, set[str], set[str]]] = {
    "if whose body does not jump": (
        _code(*_IF_PLAIN, "    else:", "        z()"),
        _code(*_IF_PLAIN, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "for without a break": (
        _code(*_LOOP_PLAIN, "    else:", "        z()"),
        _code(*_LOOP_PLAIN, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "for with a break": (
        _code(*_LOOP_BREAK, "    else:", "        z()"),
        _code(*_LOOP_BREAK, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "while without a break": (
        _code(*_WHILE_PLAIN, "    else:", "        z()"),
        _code(*_WHILE_PLAIN, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "async for without a break": (
        _code(*_ASYNC_LOOP_PLAIN, "    else:", "        z()"),
        _code(*_ASYNC_LOOP_PLAIN, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
    "try whose handler does not jump": (
        _code(*_HANDLED_PLAIN, "    else:", "        z()"),
        _code(*_HANDLED_PLAIN, "    z()"),
        {"body/0/orelse/0"},
        {"body/1"},
    ),
}


@pytest.mark.parametrize(
    ("held", "loose", "into", "out_of"),
    _ELSE_BLOCKS_WITH_FLOWS.values(),
    ids=list(_ELSE_BLOCKS_WITH_FLOWS),
)
def test_code_moved_into_or_out_of_an_else_block_shows_by_its_node_and_its_edges(
    held: str, loose: str, into: set[str], out_of: set[str]
) -> None:
    """Where the else block does not follow a jump, or is a loop's (loopElse in place of
    loopDone), the moved code changes edges, which showed the move before the decision of
    2026-12-17 as well; the rule marks the moved nodes too."""
    for base, working, moved in ((loose, held, into), (held, loose, out_of)):
        document = _flow(working, base, "py:m.f")
        assert _changed_nodes(document) == moved
        assert _changed_flows(document) != {}


@pytest.mark.skipif(sys.version_info < (3, 11), reason="except* parses from Python 3.11 on")
def test_code_moved_into_or_out_of_the_else_block_of_a_try_star_is_modified() -> None:
    tried = ("def f():", "    try:", "        a()", "    except* E:", "        raise F")
    held = _code(*tried, "    else:", "        c()")
    loose = _code(*tried, "    c()")
    for base, working, moved in ((loose, held, "body/0/orelse/0"), (held, loose, "body/1")):
        document = _flow(working, base, "py:m.f")
        assert _changed_nodes(document) == {moved}
        assert _changed_flows(document) == {}


def test_an_elif_split_into_an_if_or_joined_from_one_shows_by_its_node_and_its_edges() -> None:
    """An elif sits in the else block of the link before it, which exists wherever that link
    does: split into a separate if, the elif leaves that block, and an if joined into an elif
    enters it, so its node is modified (ADR 016). Where a body before it ends without a jump, as
    here, its edges show the change as well; the statements of the elif's own body stay where
    they were."""
    joined = _code("def f(a, b):", "    if a:", "        x()", "    elif b:", "        y()")
    split = _code("def f(a, b):", "    if a:", "        x()", "    if b:", "        y()")
    document = _flow(split, joined, "py:m.f")
    assert _changed_nodes(document) == {"body/1"}
    assert _paths(document)["body/1"] == ("modified", None)
    assert _changed_flows(document) == {
        ("body/0/body/0", "body/1"): "added",
        ("body/0/body/0", "exit"): "deleted",
    }
    document = _flow(joined, split, "py:m.f")
    assert _changed_nodes(document) == {"body/0/elif1"}
    assert _paths(document)["body/0/elif1"] == ("modified", None)
    assert _changed_flows(document) == {
        ("body/0/body/0", "body/0/elif1"): "deleted",
        ("body/0/body/0", "exit"): "added",
    }


_TRIED = ("def f():", "    try:", "        a()")
_PASSED: dict[str, tuple[str, str]] = {
    "handler": ("    except E:", "body/0/handler0"),
    "finally block": ("    finally:", "body/0/finalbody"),
}


@pytest.mark.parametrize(("header", "passed"), _PASSED.values(), ids=list(_PASSED))
def test_a_statement_moved_past_the_handlers_of_a_try_is_inserted_and_deleted(
    header: str, passed: str
) -> None:
    """A statement moved into a try body past a handler or the finally block, or out of it,
    changes the order of the pieces, and difflib keeps the longer of the two runs that trade
    places, on a tie the one that comes first in the base (ADR 016). Where it keeps the handler or
    the finally block, the statement is inserted at its new place and deleted at its old one, as
    before the rule; where it keeps the moved statements, it inserts and deletes the handler or
    the finally block instead, and the rule marks the moved statements modified."""
    outside = _code(*_TRIED, header, "        h()", "    b()")
    inside = _code(*_TRIED, "        b()", header, "        h()")
    assert _marked(inside, outside) == {
        "body/0/body/0": ("modified", None),
        "exit": ("unchanged", 1),
    }
    assert _marked(outside, inside) == {passed: ("unchanged", 1), "body/1": ("added", None)}
    # Three statements are longer than the header and the statement they pass.
    outside = _code(*_TRIED, header, "        h()", "    b()", "    c()", "    d()")
    inside = _code(*_TRIED, "        b()", "        c()", "        d()", header, "        h()")
    for working, base, moved in ((inside, outside, "body/0/body/0"), (outside, inside, "body/1")):
        found = _marked(working, base)
        assert found[moved][0] == "modified"
        assert (found[passed], found[f"{passed}/0"]) == (("added", None), ("added", None))


def test_statements_moved_into_the_else_block_of_a_try_pass_its_finally_block() -> None:
    """Statements moved from after a try with a finally block into its else block, or back, pass
    the finally block as statements moved into a try body do (ADR 016): one statement is inserted
    at its new place and deleted at its old one, and for three statements difflib inserts and
    deletes the finally block instead and the rule marks the moved statements modified."""
    tried = ("def f():", "    try:", "        a()", "    except E:", "        raise F")
    inside = _code(*tried, "    else:", "        b()", "    finally:", "        g()")
    outside = _code(*tried, "    finally:", "        g()", "    b()")
    assert _marked(inside, outside) == {
        "body/0/orelse/0": ("added", None),
        "exit": ("unchanged", 1),
    }
    assert _marked(outside, inside) == {
        "body/0/finalbody": ("unchanged", 1),
        "body/1": ("added", None),
    }
    moved = ("b()", "c()", "d()")
    inside = _code(
        *tried, "    else:", *(f"        {row}" for row in moved), "    finally:", "        g()"
    )
    outside = _code(*tried, "    finally:", "        g()", *(f"    {row}" for row in moved))
    assert _marked(inside, outside) == {
        "body/0/orelse/0": ("modified", 1),
        "body/0/finalbody": ("added", None),
        "body/0/finalbody/0": ("added", None),
    }
    assert _marked(outside, inside) == {
        "body/0/finalbody": ("added", None),
        "body/0/finalbody/0": ("added", None),
        "body/1": ("modified", None),
        "exit": ("unchanged", 1),
    }


def test_a_statement_paired_with_an_equal_one_of_another_block_can_show_as_modified() -> None:
    """One of two equal statements is deleted from the with block while the other stays after
    it: difflib pairs the one that stays with the deleted one, which the with block held, so the
    rule marks it modified (ADR 016), and its edges compare by the same pair."""
    base = _code("def f(m):", "    with m:", "        a()", "        b()", "    b()")
    working = _code("def f(m):", "    with m:", "        a()", "    b()")
    _, nodes = compare(base, working)
    assert nodes["py:m.f"]["change"] == "modified"
    document = _flow(working, base, "py:m.f")
    assert _paths(document)["body/1"] == ("modified", None)
    assert _changed_nodes(document) == {"body/1", "exit"}


_NESTED: dict[str, tuple[str, str, _Verdicts, _Verdicts]] = {
    # The statement around the wrapped code, the same with a() wrapped in a new statement with the
    # same header, and the nodes the rule marks in the second compared with the first and back.
    "try statements": (
        _code(
            "def f():",
            "    try:",
            "        try:",
            "            a()",
            "            y()",
            "        except E:",
            "            raise",
            "        else:",
            "            z()",
            "    finally:",
            "        g()",
        ),
        _code(
            "def f():",
            "    try:",
            "        try:",
            "            try:",
            "                a()",
            "            finally:",
            "                p()",
            "            y()",
            "        except E:",
            "            raise",
            "        else:",
            "            z()",
            "    finally:",
            "        g()",
        ),
        {
            "body/0": ("added", None),
            "body/0/body/0/body/0/finalbody": ("added", None),
            "body/0/body/0/body/0/finalbody/0": ("added", None),
            "body/0/body/0/body/1": ("modified", None),
            "body/0/body/0/orelse/0": ("modified", None),
        },
        {
            "body/0": ("unchanged", 1),
            "body/0/body/0/body/0": ("modified", 1),
            "body/0/body/0/orelse/0": ("modified", None),
        },
    ),
    "while True loops": (
        _code(
            "def f(c):",
            "    while True:",
            "        while True:",
            "            a()",
            "            if c:",
            "                break",
            "            y()",
            "        else:",
            "            z()",
        ),
        _code(
            "def f(c):",
            "    while True:",
            "        while True:",
            "            while True:",
            "                a()",
            "                if c:",
            "                    break",
            "            y()",
            "        else:",
            "            z()",
        ),
        {
            "body/0": ("added", None),
            "body/0/body/0/body/1": ("modified", None),
            "body/0/body/0/orelse/0": ("modified", None),
        },
        {
            "body/0": ("unchanged", 1),
            "body/0/body/0/body/2": ("modified", None),
            "body/0/body/0/orelse/0": ("modified", None),
        },
    ),
}


@pytest.mark.parametrize(
    ("plain", "wrapped", "wrapping", "unwrapping"), _NESTED.values(), ids=list(_NESTED)
)
def test_equal_headers_paired_one_level_off_can_mark_the_code_beside_wrapped_code(
    plain: str,
    wrapped: str,
    wrapping: _Verdicts,
    unwrapping: _Verdicts,
) -> None:
    """Code wrapped in a new statement with the same header as the statement around it, which
    sits in another one with that header, or taken out of such a statement: difflib pairs the
    equal headers one level off, so the outermost header is drawn added (or its line removed),
    and the statement around the wrapped code corresponds to the base statement around it. The
    code that stays in that statement, after the wrapped code in its body and in its else block,
    then comes from another block and shows as modified (ADR 016, the second since the owner's
    decision of 2026-12-17); the wrapped code itself stays unchanged unless it joins a run with
    that code, as a() does with y() when it is taken out of the try statement."""
    assert _marked(wrapped, plain) == wrapping
    assert _marked(plain, wrapped) == unwrapping


_ONE_LEVEL_OFF: dict[str, tuple[str, str, _Verdicts, _Verdicts]] = {
    # As _NESTED: one statement around code wrapped in a new statement with its header, and
    # nested statements with a statement before them.
    "one try statement": (
        _code(
            "def f():",
            "    try:",
            "        a()",
            "        y()",
            "    except E:",
            "        raise",
            "    else:",
            "        z()",
        ),
        _code(
            "def f():",
            "    try:",
            "        try:",
            "            a()",
            "        finally:",
            "            p()",
            "        y()",
            "    except E:",
            "        raise",
            "    else:",
            "        z()",
        ),
        {
            "body/0": ("added", None),
            "body/0/body/0/finalbody": ("added", None),
            "body/0/body/0/finalbody/0": ("added", None),
        },
        {"body/0": ("unchanged", 1), "body/0/body/0": ("unchanged", 1)},
    ),
    "one if statement": (
        _code("def f(c):", "    if c:", "        a()", "        y()", "    else:", "        z()"),
        _code(
            "def f(c):",
            "    if c:",
            "        if c:",
            "            a()",
            "        y()",
            "    else:",
            "        z()",
        ),
        {"body/0": ("added", None)},
        {"body/0": ("unchanged", 1)},
    ),
    "try statements after a statement": (
        _code(
            "def f():",
            "    w()",
            "    try:",
            "        try:",
            "            a()",
            "            y()",
            "        except E:",
            "            raise",
            "        else:",
            "            z()",
            "    finally:",
            "        g()",
        ),
        _code(
            "def f():",
            "    w()",
            "    try:",
            "        try:",
            "            try:",
            "                a()",
            "            finally:",
            "                p()",
            "            y()",
            "        except E:",
            "            raise",
            "        else:",
            "            z()",
            "    finally:",
            "        g()",
        ),
        {
            "body/1/body/0/body/0": ("added", None),
            "body/1/body/0/body/0/finalbody": ("added", None),
            "body/1/body/0/body/0/finalbody/0": ("added", None),
        },
        {"body/1/body/0/body/0": ("unchanged", 2)},
    ),
    "if statements after a statement": (
        _code(
            "def f(c):",
            "    w()",
            "    if c:",
            "        if c:",
            "            a()",
            "            y()",
            "        else:",
            "            z()",
        ),
        _code(
            "def f(c):",
            "    w()",
            "    if c:",
            "        if c:",
            "            if c:",
            "                a()",
            "            y()",
            "        else:",
            "            z()",
        ),
        {
            "body/1": ("added", None),
            "body/1/body/0/body/1": ("modified", None),
            "body/1/body/0/orelse/0": ("modified", None),
        },
        {
            "body/1": ("unchanged", 1),
            "body/1/body/0/body/0": ("modified", None),
            "body/1/body/0/orelse/0": ("modified", None),
        },
    ),
}


@pytest.mark.parametrize(
    ("plain", "wrapped", "wrapping", "unwrapping"),
    _ONE_LEVEL_OFF.values(),
    ids=list(_ONE_LEVEL_OFF),
)
def test_equal_headers_paired_one_level_off_depend_on_the_code_around_them(
    plain: str,
    wrapped: str,
    wrapping: _Verdicts,
    unwrapping: _Verdicts,
) -> None:
    """Code wrapped in a new statement that opens the body of a statement with the same header,
    or taken out of such a statement (ADR 016). With one such statement around the wrapped code
    and no statement before it, difflib pairs the equal headers one level off: that statement is
    drawn added, or its line removed, instead of the new or removed one, and nothing beside it is
    marked, as it has no counterpart. A statement before the statements around the wrapped code
    can keep difflib from it, before one try statement as before nested ones: after w(), the new
    try in nested try statements is drawn added with its finally block, or their lines removed,
    while nested if statements still pair one level off and mark the code beside the wrapped
    code, as in _NESTED."""
    assert _marked(wrapped, plain) == wrapping
    assert _marked(plain, wrapped) == unwrapping


def test_a_compound_header_replaced_by_one_of_another_kind_keeps_its_blocks() -> None:
    """difflib pairs a header with a removed one of another kind at the same place: the new
    compound node is modified, not added, and its blocks count as the removed one's (ADR 016),
    so a statement taken out of it or wrapped into it shows as modified."""
    held = _code("def f(m, c):", "    with m:", "        a()", "        b()")
    guarded = _code("def f(m, c):", "    if c:", "        a()", "    b()")
    assert _paths(_flow(guarded, held, "py:m.f")) == {
        "entry": ("unchanged", None),
        "body/0": ("modified", None),
        "body/0/body/0": ("unchanged", None),
        "body/1": ("modified", None),
        "exit": ("unchanged", None),
    }
    assert _paths(_flow(held, guarded, "py:m.f")) == {
        "entry": ("unchanged", None),
        "body/0": ("modified", None),
        "body/0/body/0": ("modified", None),
        "exit": ("unchanged", None),
    }


def test_an_else_block_exists_where_both_versions_have_a_statement_that_may_have_one() -> None:
    """An else block exists wherever its if, elif, for, while or try statement does (owner
    decision of 2026-12-17, ADR 016), a try without handlers included. A header paired with a
    removed one of another kind keeps that one's blocks: a while in place of a for keeps the else
    block, so a statement taken out of it is modified, but a with, async with or match statement
    in place of an if has none, nor has a handler or a case that an if takes the place of, and an
    if in place of a simple statement is new with its else block, so the statements there stay
    unchanged beside the modified header and its edges."""
    looped = _code("def f(c, y):", "    for x in y:", "        a()", "    else:", "        b()")
    waited = _code("def f(c, y):", "    while c:", "        a()", "    b()")
    assert _changed_nodes(_flow(waited, looped, "py:m.f")) == {"body/0", "body/1"}
    assert _changed_nodes(_flow(looped, waited, "py:m.f")) == {"body/0", "body/0/orelse/0"}
    branched = _code("def f(c, m):", "    if c:", "        a()", "    else:", "        b()")
    held = _code("def f(c, m):", "    with m:", "        a()", "    b()")
    assert _changed_nodes(_flow(held, branched, "py:m.f")) == {"body/0"}
    assert _changed_nodes(_flow(branched, held, "py:m.f")) == {"body/0"}
    awaited = _code("async def f(c, m):", "    async with m:", "        a()", "    b()")
    assert _changed_nodes(_flow(awaited, f"async {branched}", "py:m.f")) == {"body/0"}
    assert _changed_nodes(_flow(f"async {branched}", awaited, "py:m.f")) == {"body/0"}
    matched = _code("def f(c, m):", "    match c:", "        case 1:", "            a()", "    b()")
    assert _changed_nodes(_flow(matched, branched, "py:m.f")) == {"body/0", "body/0/case0"}
    assert _changed_nodes(_flow(branched, matched, "py:m.f")) == {"body/0"}
    # An if that difflib pairs with a removed handler or case, with z() put into its else block.
    tested = ("        if c:", "            pass", "        else:", "            z()")
    tried = ("def f(c):", "    try:", "        a()")
    handled = _code(*tried, "    except E:", "        pass", "    z()")
    guarded = _code(*tried, *tested, "    finally:", "        g()")
    found = _paths(_flow(guarded, handled, "py:m.f"))
    assert (found["body/0/body/1"], found["body/0/body/1/orelse/0"]) == (
        ("modified", None),
        ("unchanged", None),
    )
    assert _paths(_flow(handled, guarded, "py:m.f"))["body/1"] == ("unchanged", None)
    cased = ("def f(c):", "    match c:", "        case 1:", "            a()")
    matched = _code(*cased, "        case 2:", "            pass", "    z()")
    guarded = _code(*cased, *(f"    {row}" for row in tested))
    found = _paths(_flow(guarded, matched, "py:m.f"))
    assert (found["body/0/case0/1"], found["body/0/case0/1/orelse/0"]) == (
        ("modified", None),
        ("unchanged", None),
    )
    assert _paths(_flow(matched, guarded, "py:m.f"))["body/1"] == ("unchanged", None)
    checked = _code("def f(c):", "    check(c)", "    return b()")
    guarded = _code(
        "def f(c):", "    if not c:", "        raise E", "    else:", "        return b()"
    )
    assert _paths(_flow(guarded, checked, "py:m.f"))["body/0/orelse/0"] == ("unchanged", None)
    assert _paths(_flow(checked, guarded, "py:m.f"))["body/1"] == ("unchanged", None)
    # A try without handlers, which Python gives an else block only together with a handler:
    # three statements moved past its finally block of one statement into the else block it gains
    # with a handler, where difflib keeps the moved statements, or back out of it.
    finished = _code(*tried, "    finally:", "        g()", "    b()", "    c()", "    d()")
    gained = _code(
        *tried,
        "    except E:",
        "        return 1",
        "    else:",
        "        b()",
        "        c()",
        "        d()",
        "    finally:",
        "        g()",
    )
    assert _paths(_flow(gained, finished, "py:m.f"))["body/0/orelse/0"] == ("modified", None)
    assert _paths(_flow(finished, gained, "py:m.f"))["body/1"] == ("modified", None)


def test_a_handler_case_or_elif_inserted_before_others_moves_no_statement() -> None:
    """A handler, case or finally block is named by its own node, whose counterpart follows its
    header, and an elif's blocks by the elif: one inserted before others shifts their indexes,
    not the blocks that hold their statements."""
    base = _code(
        "def f(c):",
        "    try:",
        "        a()",
        "    except E:",
        "        return 1",
        "    except G:",
        "        g()",
        "    match c:",
        "        case 1:",
        "            return 1",
        "        case 2:",
        "            g()",
        "    if c == 1:",
        "        a()",
        "    elif c == 2:",
        "        return 2",
        "    else:",
        "        g()",
    )
    working = (
        base.replace("    except E:", "    except F:\n        pass\n    except E:")
        .replace("        case 1:", "        case 0:\n            pass\n        case 1:")
        .replace("    elif c == 2:", "    elif c == 0:\n        pass\n    elif c == 2:")
    )
    assert _changed_nodes(_flow(working, base, "py:m.f")) == {
        "body/0/handler0",
        "body/0/handler0/0",
        "body/1/case0",
        "body/1/case0/0",
        "body/2/elif1",
        "body/2/elif1/body/0",
    }
    # A try statement with its own finally block inserted before another.
    late = ("    try:", "        a()", "    finally:", "        return 1")
    early = ("    try:", "        b()", "    finally:", "        h()")
    both = _code("def f():", *early, *late)
    assert _changed_nodes(_flow(both, _code("def f():", *late), "py:m.f")) == {
        "body/0",
        "body/0/body/0",
        "body/0/finalbody",
        "body/0/finalbody/0",
    }


def test_reformatted_blocks_stay_unchanged() -> None:
    base = _code(
        "def f(m, y):",
        "    with m:",
        "        for x in y:",
        "            if x:",
        "                continue",
        "            a(x, 1)",
        "        return b()",
    )
    working = _code(
        "def f(m, y):",
        "    with m:  # held",
        "",
        "        for x in (y):",
        "            if x: continue",
        "            a(",
        "                x,",
        "                1,",
        "            )",
        "        return b()",
    )
    document = _flow(working, base, "py:m.f")
    assert _changed_nodes(document) == set()
    assert _changed_flows(document) == {}
    # Else blocks and elif chains, an elif written as an else block that holds an if alone,
    # which Python parses alike.
    base = _code(
        "def f(a, b, y):",
        "    if a:",
        "        return 1",
        "    elif b:",
        "        x()",
        "    else:",
        "        z()",
        "    for x in y:",
        "        if x:",
        "            break",
        "    else:",
        "        w()",
        "    try:",
        "        a()",
        "    except E:",
        "        return 2",
        "    else:",
        "        c()",
    )
    working = _code(
        "def f(a, b, y):",
        "    if a: return 1",
        "    else:",
        "        if (b):  # b",
        "            x()",
        "        else:",
        "            z()",
        "    for x in y:",
        "        if x: break",
        "    else: w()",
        "    try: a()",
        "    except (E):",
        "        return 2",
        "    else:",
        "",
        "        c()",
    )
    for new, old in ((working, base), (base, working), (base, base)):
        _, nodes = compare(old, new)
        assert nodes["py:m.f"]["change"] == "unchanged"
        document = _flow(new, old, "py:m.f")
        assert _changed_nodes(document) == set()
        assert _changed_flows(document) == {}


def test_the_control_flow_against_a_base_that_does_not_parse() -> None:
    document = _flow("def f():\n    return 1\n", "def f(:\n", "py:m.f")
    assert [d["code"] for d in document["diagnostics"]] == ["base-syntax-error"]
    assert all("change" not in node for node in document["nodes"])


def test_the_module_graph_shows_file_statuses_and_import_changes() -> None:
    files = {
        "a.py": "import b\nimport json\n",
        "b.py": "import new\n",
        "new.py": "X = 1\n",
        "c.py": "import os\n",
    }
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {
                    "file": "/w/a.py",
                    "base": {"revision": REVISION, "text": "import b\nimport gone\nimport os\n"},
                },
                {"file": "/w/b.py", "base": {"revision": REVISION, "text": "import old\n"}},
                {
                    "file": "/w/new.py",
                    "base": {"revision": REVISION, "file": "/w/old.py", "text": "X = 1\n"},
                },
                {"file": "/w/gone.py", "base": {"revision": REVISION, "text": "Y = 2\n"}},
            ],
            "omittedBases": ["/w/c.py"],
        },
    }
    document = module_graph.analyze(request, support.analysis_job("python/moduleGraph"))
    _valid(document)
    assert _statuses(document) == {
        "py:a": "modified",
        "py:b": "modified",
        "py:c": None,
        "py:new": "unchanged",
        "py:json": "added",
        "py:os": "unchanged",
        "py:gone": "deleted",
    }
    assert _edges(document) == {
        "e:imports:py:a->py:b": "unchanged",
        "e:imports:py:a->py:json": "added",
        # b imported old.py, which is new.py now.
        "e:imports:py:b->py:new": "unchanged",
        "e:imports:py:c->py:os": None,
        "e:imports:py:a->py:gone": "deleted",
        "e:imports:py:a->py:os": "deleted",
    }
    gone = next(node for node in document["nodes"] if node["id"] == "py:gone")
    assert gone["range"] == {**gone["range"], "file": "/w/gone.py", "revision": REVISION}
    assert [d["code"] for d in document["diagnostics"]] == ["changes-partial"]


def test_a_deleted_import_brings_back_the_module_it_led_to() -> None:
    """The module graph of a scope: b.py is drawn only because the base version of a.py
    imported it; it comes back unchanged at the end of the deleted edge."""
    files = {"a.py": "import json\n", "b.py": "X = 1\n", "c.py": "import b\n"}
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {
                    "file": "/w/a.py",
                    "base": {"revision": REVISION, "text": "import b\nimport json\n"},
                }
            ],
        },
        "scopes": ["/w/a.py"],
    }
    document = module_graph.analyze(request, support.analysis_job("python/moduleGraph"))
    _valid(document)
    assert _statuses(document) == {"py:a": "modified", "py:json": "unchanged", "py:b": "unchanged"}
    assert _edges(document) == {
        "e:imports:py:a->py:json": "unchanged",
        "e:imports:py:a->py:b": "deleted",
    }
    b = next(node for node in document["nodes"] if node["id"] == "py:b")
    assert "revision" not in b["range"]  # the file is the same in both versions


def _module_graph(files: dict[str, str], bases: dict[str, str | None], **params: Any) -> Any:
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {"file": f"/w/{name}", "base": {"revision": REVISION, "text": text}}
                for name, text in bases.items()
            ],
        },
        **params,
    }
    document = module_graph.analyze(request, support.analysis_job("python/moduleGraph"))
    _valid(document)
    return document


def _node(document: GraphDocument, node_id: str) -> Node:
    return next(node for node in document["nodes"] if node["id"] == node_id)


def test_the_end_of_a_deleted_edge_that_still_exists_has_its_working_ranges() -> None:
    """A node joins only as the end of a deleted edge, but it is a node of the working version:
    its ranges are those of the working text, without a revision, also when its file changed."""
    base = (
        "class E(Exception):\n    pass\n\n\ndef f():\n    try:\n        return 1\n"
        "    except E:\n        return 0\n"
    )
    working = "\n\nclass E(Exception):\n    pass\n\n\ndef f():\n    return 2\n"
    document = _calls({"a.py": working}, {"a.py": base}, symbol="py:a.f", hops=1)
    assert _edges(document) == {"e:catches:py:a.f->py:a.E": "deleted"}
    exception = _node(document, "py:a.E")
    assert exception["change"] == "unchanged"
    assert exception["range"] == {
        "file": "/w/a.py",
        "start": {"line": 2, "character": 0},
        "end": {"line": 3, "character": 8},
    }
    assert exception["selectionRange"]["start"] == {"line": 2, "character": 6}
    # The module graph: the base version of a.py imported b.py, which changed since.
    graph_document = _module_graph(
        {"a.py": "import json\n", "b.py": "\n\nX = 2\n"},
        {"a.py": "import b\nimport json\n", "b.py": "X = 1\n"},
        scopes=["/w/a.py"],
    )
    assert _edges(graph_document)["e:imports:py:a->py:b"] == "deleted"
    module = _node(graph_document, "py:b")
    assert module["change"] == "modified"
    assert module["range"] == {
        "file": "/w/b.py",
        "start": {"line": 0, "character": 0},
        "end": {"line": 3, "character": 0},
    }


def test_a_deleted_import_edge_is_in_no_cycle() -> None:
    """The cycle indexes number the working version's cycles: the base's cycle c1 <-> c2 is
    broken, a new cycle a1 <-> a2 is index 0, and the deleted edge carries no cycle."""
    document = _module_graph(
        {"a1.py": "import a2\n", "a2.py": "import a1\n", "c1.py": "import c2\n", "c2.py": "\n"},
        {"a2.py": "\n", "c2.py": "import c1\n"},
    )
    edges = {edge["id"]: edge for edge in document["edges"]}
    deleted = edges["e:imports:py:c2->py:c1"]
    assert deleted["change"] == "deleted"
    assert "props" not in deleted
    assert edges["e:imports:py:a2->py:a1"]["props"] == {"cycle": {"index": 0, "kind": "hard"}}
    cycles = [d["args"]["modules"] for d in document["diagnostics"] if d["code"] == "import-cycle"]
    assert cycles == ["a1 → a2 → a1"]


def test_a_deleted_file_whose_base_does_not_parse_reports_it() -> None:
    document = _module_graph(
        {"a.py": "import b\n", "b.py": "X = 1\n"},
        {"gone.py": "import a\ndef broken(:\n"},
    )
    assert _statuses(document)["py:gone"] == "deleted"
    [problem] = document["diagnostics"]
    assert problem["code"] == "base-syntax-error"
    assert problem["range"]["file"] == "/w/gone.py"
    assert problem["range"]["revision"] == REVISION


def test_a_deleted_module_that_is_still_imported_comes_back_apart_from_the_external() -> None:
    """main.py still imports utils.py, which was deleted: the import now finds an external
    package of the same id. The two are different nodes: the external is added, the module comes
    back as a ghost under the id with its kind's suffix, with its own imports, and the import of
    the module is deleted while the import of the external is added."""
    document = _module_graph(
        {"main.py": "import utils\n\n\ndef run():\n    return utils.helper()\n"},
        {"utils.py": "import json\n\n\ndef helper():\n    return json.dumps(1)\n"},
    )
    assert [(node["id"], node["kind"], node.get("change")) for node in document["nodes"]] == [
        ("py:main", "module", "unchanged"),
        ("py:utils", "external", "added"),
        ("py:utils~module", "module", "deleted"),
        ("py:json", "external", "deleted"),
    ]
    assert _edges(document) == {
        "e:imports:py:main->py:utils": "added",
        "e:imports:py:main->py:utils~module": "deleted",
        "e:imports:py:utils~module->py:json": "deleted",
    }
    ghost = _node(document, "py:utils~module")
    assert (ghost["label"], ghost["range"]["file"], ghost["range"]["revision"]) == (
        "utils",
        "/w/utils.py",
        REVISION,
    )


def test_a_deleted_package_that_is_still_imported_frames_its_own_ghosts() -> None:
    """The deleted package shop is still imported: its modules come back inside the ghost of
    its __init__.py, never inside the external package that the import finds now."""
    document = _module_graph(
        {"main.py": "from shop import orders\n"},
        {"shop/__init__.py": "import json\n", "shop/orders.py": "import os\n"},
    )
    nodes = {node["id"]: node for node in document["nodes"]}
    assert {node_id: (node["kind"], node.get("change")) for node_id, node in nodes.items()} == {
        "py:main": ("module", "unchanged"),
        "py:shop": ("external", "added"),
        "py:shop~module": ("module", "deleted"),
        "py:shop.orders": ("module", "deleted"),
        "py:json": ("external", "deleted"),
        "py:os": ("external", "deleted"),
    }
    assert nodes["py:shop.orders"]["parent"] == "py:shop~module"
    assert not [node for node in nodes.values() if node.get("parent") == "py:shop"]
    assert _edges(document) == {
        "e:imports:py:main->py:shop": "added",
        "e:imports:py:main->py:shop.orders": "deleted",
        "e:imports:py:shop~module->py:json": "deleted",
        "e:imports:py:shop.orders->py:os": "deleted",
    }


def test_a_new_module_that_takes_the_name_of_an_external_package() -> None:
    """utils.py is new, and the import that found an external package finds it now: the
    external comes back deleted under its kind's suffix, the module and its import are added."""
    document = _module_graph(
        {"main.py": "import utils\n", "utils.py": "import os\n"}, {"utils.py": None}
    )
    assert _statuses(document) == {
        "py:main": "unchanged",
        "py:utils": "added",
        "py:os": "added",
        "py:utils~external": "deleted",
    }
    assert _edges(document) == {
        "e:imports:py:main->py:utils": "added",
        "e:imports:py:utils->py:os": "added",
        "e:imports:py:main->py:utils~external": "deleted",
    }
    # A package whose __init__.py was deleted is a namespace package now.
    namespace = _module_graph(
        {"main.py": "from shop import orders\n", "shop/orders.py": "X = 1\n"},
        {"shop/__init__.py": "import json\n"},
    )
    assert {node["id"]: (node["kind"], node.get("change")) for node in namespace["nodes"]} == {
        "py:main": ("module", "unchanged"),
        "py:shop": ("package", "added"),
        "py:shop.orders": ("module", "unchanged"),
        "py:shop~module": ("module", "deleted"),
        "py:json": ("external", "deleted"),
    }


def _class_anatomy(working: str, base: str) -> GraphDocument:
    request: Any = {
        "source": {"file": "/w/m.py", "text": working},
        "base": {"revision": REVISION, "text": base},
        "symbol": "py:m.A",
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    return document


def test_a_symbol_whose_kind_changed_stays_one_node() -> None:
    """A method that became a property is one symbol that still exists, modified, as
    diff/compare has it: one node, never a second one apart with the working ranges, and the
    call to it compares as one edge. So is a function replaced by a class of its name."""
    method = "class A:\n    def size(self):\n        return 1\n\n    def use(self):\n"
    document = _class_anatomy(
        method.replace("    def size", "    @property\n    def size")
        + "        return self.size\n",
        method + "        return self.size()\n",
    )
    assert [(node["id"], node["kind"], node.get("change")) for node in document["nodes"]] == [
        ("py:m.A", "class", "unchanged"),
        ("py:m.A.size", "property", "modified"),
        ("py:m.A.use", "method", "modified"),
    ]
    assert _edges(document) == {"e:calls:py:m.A.use->py:m.A.size": "unchanged"}
    calls = _calls(
        {"a.py": "class Config:\n    pass\n\n\ndef main():\n    return Config()\n"},
        {"a.py": "def Config():\n    return 1\n\n\ndef main():\n    return Config()\n"},
        symbol="py:a.main",
    )
    assert [(node["id"], node["kind"], node.get("change")) for node in calls["nodes"]] == [
        ("py:a.main", "function", "unchanged"),
        ("py:a.Config", "class", "modified"),
    ]
    assert _edges(calls) == {"e:calls:py:a.main->py:a.Config": "unchanged"}


def test_a_class_replaced_by_a_function_holds_its_deleted_methods() -> None:
    """The class anatomy draws no function, so the class that became a function of its name is
    missing from the working document, while its symbol still exists, modified, as diff/compare
    has it. Its deleted method keeps it as its card: the class joins with that status and its
    working range, as the end of a deleted edge does. Before, the method was a ghost without its
    class. The new function's id focuses the card."""
    base = (
        "class A:\n    def use(self):\n        return 1\n\n\n"
        "class Helper:\n    def run(self):\n        return 2\n"
    )
    working = "class A:\n    def use(self):\n        return 1\n\n\ndef Helper():\n    return 2\n"
    for symbol, focus in (("py:m.A", "py:m.A"), ("py:m.Helper", "py:m.Helper")):
        request: Any = {
            "source": {"file": "/w/m.py", "text": working},
            "base": {"revision": REVISION, "text": base},
            "symbol": symbol,
        }
        document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
        _valid(document)
        assert document.get("focus") == focus
        assert "symbol-not-found" not in [d["code"] for d in document["diagnostics"]]
        nodes = {node["id"]: node for node in document["nodes"]}
        assert {node_id: (node["kind"], node.get("change")) for node_id, node in nodes.items()} == {
            "py:m.A": ("class", "unchanged"),
            "py:m.A.use": ("method", "unchanged"),
            "py:m.Helper.run": ("method", "deleted"),
            "py:m.Helper": ("class", "modified"),
        }
        card, ghost = nodes["py:m.Helper"], nodes["py:m.Helper.run"]
        assert ghost["parent"] == "py:m.Helper"
        assert ghost["range"]["revision"] == REVISION
        assert "parent" not in card
        assert "revision" not in card["range"]
        assert card["range"]["start"]["line"] == 5, "the working function's line"
        assert card.get("changeDetail") == {"changedDescendants": 1}
    summary = changes.analyze(
        {
            "language": "python",
            "source": {"file": "/w/m.py", "text": working},
            "base": {"revision": REVISION, "text": base},
            "workspace": {"root": "/w"},
        },
        support.analysis_job("diff/compare"),
    )
    symbols = {node["id"]: node for node in summary["symbols"]}
    assert (symbols["py:m.Helper"]["kind"], symbols["py:m.Helper"]["change"]) == (
        "function",
        "modified",
    )
    assert symbols["py:m.Helper.run"]["change"] == "deleted"
    assert symbols["py:m.Helper.run"]["parent"] == "py:m.Helper"


def test_an_attribute_replaced_by_a_property_comes_back_apart() -> None:
    """The attribute is deleted, and the property that takes its id is a new symbol: the
    attribute comes back as a ghost under its kind's suffix with its deleted edges."""
    base = "class A:\n    def __init__(self):\n        self.size = 1\n\n    def use(self):\n"
    working = (
        "class A:\n    def __init__(self):\n        self._size = 1\n\n"
        "    @property\n    def size(self):\n        return self._size\n\n    def use(self):\n"
    )
    document = _class_anatomy(
        working + "        return self.size\n", base + "        return self.size\n"
    )
    nodes = {node["id"]: node for node in document["nodes"]}
    assert {node_id: (node["kind"], node.get("change")) for node_id, node in nodes.items()} == {
        "py:m.A": ("class", "modified"),
        "py:m.A._size": ("attribute", "added"),
        "py:m.A.__init__": ("method", "modified"),
        "py:m.A.size": ("property", "added"),
        "py:m.A.use": ("method", "unchanged"),
        "py:m.A.size~attribute": ("attribute", "deleted"),
    }
    ghost = nodes["py:m.A.size~attribute"]
    assert (ghost["parent"], ghost["range"]["revision"]) == ("py:m.A", REVISION)
    assert _edges(document) == {
        "e:writes:py:m.A.__init__->py:m.A._size": "added",
        "e:reads:py:m.A.size->py:m.A._size": "added",
        "e:calls:py:m.A.use->py:m.A.size": "added",
        "e:writes:py:m.A.__init__->py:m.A.size~attribute": "deleted",
        "e:reads:py:m.A.use->py:m.A.size~attribute": "deleted",
    }


def _changed_package(count: int) -> tuple[dict[str, str], dict[str, str | None]]:
    """``count`` modules that import each other in a ring, each with one edit against its base."""
    files: dict[str, str] = {}
    bases: dict[str, str | None] = {}
    for index in range(count):
        following = (index + 1) % count
        text = f"import m{following}\n\n\ndef f{index}():\n    return m{following}.f{following}\n"
        files[f"m{index}.py"] = text
        bases[f"m{index}.py"] = text.replace("return", "return 1 +")
    return files, bases


def _session_graph(
    session: Session, files: dict[str, str], bases: dict[str, str | None]
) -> GraphDocument:
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {"file": f"/w/{name}", "base": {"revision": REVISION, "text": text}}
                for name, text in bases.items()
            ],
        },
    }
    job = support.analysis_job("python/moduleGraph", session=session)
    document = module_graph.analyze(request, job)
    _valid(document)
    document["meta"]["durationMs"] = 0
    return document


def test_a_second_request_compares_from_the_session_cache() -> None:
    """The session keeps each changed file's comparison, base summary and base problems without
    syntax trees, keyed by both texts: comparing the same versions again parses nothing."""
    session = Session(support.AnalysisSettings())
    files, bases = _changed_package(5)
    first = _session_graph(session, files, bases)
    assert set(_statuses(first).values()) == {"modified"}
    parses = session.sources.stats.parses
    second = _session_graph(session, files, bases)
    assert second == first
    assert session.sources.stats.parses == parses, "nothing parsed again"
    records = [record for record, _ in session.comparisons.records._entries.values()]
    assert len(records) == 5
    assert all(r.changes is not None and r.summary is not None for r in records)
    assert all(not r.changes.ghosts for r in records if r.changes is not None), "no trees kept"
    # A new edit of one file compares that file anew.
    files["m0.py"] += "\n\nX = 1\n"
    third = _session_graph(session, files, bases)
    assert _statuses(third)["py:m0"] == "modified"
    assert len(session.comparisons.records) == 6


# --- Base versions kept between requests (BaseModules) ----------------------------------------


def _diff(
    session: Session,
    working: str,
    base: str,
    *,
    root: str = "/w",
    base_file: str | None = None,
    token: CancelToken | None = None,
) -> ChangeSummary:
    """diff/compare of /w/m.py (in ``root``) against ``base``, durationMs zeroed."""
    based: dict[str, Any] = {"revision": REVISION, "text": base}
    if base_file is not None:
        based["file"] = base_file
    params: Any = {
        "language": "python",
        "source": {"file": f"{root}/m.py", "text": working},
        "base": based,
        "workspace": {"root": root},
    }
    summary = changes.analyze(params, support.analysis_job("diff/compare", token, session=session))
    summary["meta"]["durationMs"] = 0
    return summary


def _edits(count: int) -> list[str]:
    """The working text of the scenario after ``count`` edits, each with a comment of its own."""
    working = read(PAIRS / "scenario" / "working.py")
    return [f"{working}# edit {index}\n" for index in range(count)]


def test_diff_compare_keeps_the_base_module_and_digests_between_edits() -> None:
    """The base text does not change while the user edits: the second edit builds and digests
    only its own text, and its result equals that of an engine that never saw the base. The
    working text misses every cache (P1-130), and only the base is kept."""
    session = Session(support.AnalysisSettings())
    base = read(RETRYING_CLIENT)
    first, second = _edits(2)
    _diff(session, first, base)
    kept = session.bases.store
    [(key, _)] = kept._entries.items()
    assert key == ("/w", "/w/m.py", ModuleName("m"), source.text_digest(base), ENGINE_VERSION)
    shapes = kept.get(key)
    assert shapes is not None
    digests = len(shapes._digests)
    assert digests > 0, "the base's digests are kept with its module"
    own_lines = dict(shapes._lines)
    assert own_lines, "and so are the own lines of its unchanged symbols"
    parses = session.sources.stats.parses
    found = _diff(session, second, base)
    assert session.sources.stats.parses == parses + 1, "only the new working text is parsed"
    assert len(kept) == 1
    assert (kept.stats.hits, kept.stats.misses) == (2, 1)  # the get() above is the first hit
    assert kept.get(key) is shapes
    assert len(shapes._digests) == digests, "no base symbol digested again"
    assert shapes._lines.keys() == own_lines.keys()
    assert all(shapes._lines[key] is lines for key, lines in own_lines.items())
    assert found == _diff(Session(support.AnalysisSettings()), second, base)
    assert any(node.get("change") == "modified" for node in found["symbols"])


@pytest.mark.parametrize("change", ["text", "path", "folder"])
def test_a_request_with_another_base_misses_the_kept_one(change: str) -> None:
    """Another base text, a base path of a renamed file, or another folder (ids are unique only
    within it, and the module name follows from it) is another entry, with its own result."""
    session = Session(support.AnalysisSettings())
    base = read(RETRYING_CLIENT)
    first, second = _edits(2)
    _diff(session, first, base)
    other: dict[str, Any] = {"base": base}
    if change == "text":
        other["base"] = base.replace("retries", "attempts")
    elif change == "path":
        other["base_file"] = "/w/old_name.py"
    else:
        other["root"] = "/v"
    found = _diff(session, second, **other)
    kept = session.bases.store
    assert (len(kept), kept.stats.hits, kept.stats.misses) == (2, 0, 2)
    assert found == _diff(Session(support.AnalysisSettings()), second, **other)


def test_every_input_of_a_kept_base_is_part_of_its_key() -> None:
    """The folder, the base path, the module name, the text's SHA-256 and the engine version:
    each one changed gives a new module, the same ones give the kept one."""
    cache = changes.BaseModules()
    text = "class A:\n    def f(self):\n        return 1\n"
    parsed = source.parse("/w/m.py", text)
    kept = cache.shapes(ModuleName("m"), parsed, root="/w")
    assert cache.shapes(ModuleName("m"), source.parse("/w/m.py", text), root="/w") is kept
    others = [
        cache.shapes(ModuleName("m"), parsed, root="/v"),
        cache.shapes(ModuleName("m"), source.parse("/w/n.py", text), root="/w"),
        cache.shapes(ModuleName("m", is_package=True), parsed, root="/w"),
        cache.shapes(ModuleName("m"), source.parse("/w/m.py", f"{text}\n"), root="/w"),
    ]
    assert all(shapes is not kept for shapes in others)
    assert len(cache.store) == 5
    newer = changes.BaseModules(engine_version="0.0.0-other")
    newer.store = cache.store  # one map, as if the engine had been updated in place
    assert newer.key("/w", ModuleName("m"), parsed) not in cache.store
    assert newer.shapes(ModuleName("m"), parsed, root="/w") is not kept
    assert len(cache.store) == 6


def test_the_kept_bases_stay_within_their_bounds() -> None:
    """At most BASE_CAPACITY modules and BASE_BUDGET code points of base text, 32 and 1 Mi as
    ADR 016 has them, a quarter of the parse cache's text; a text without a syntax tree is not
    kept, nor one larger than the whole budget."""
    default = changes.BaseModules().store
    assert (default.capacity, default.budget) == (changes.BASE_CAPACITY, changes.BASE_BUDGET)
    assert (changes.BASE_CAPACITY, changes.BASE_BUDGET) == (32, 1024 * 1024)
    assert changes.BASE_BUDGET * 4 == SOURCE_BUDGET
    cache = changes.BaseModules(2, budget=100)
    texts = [f"x = {index}\n" for index in range(3)]
    for text in texts:
        cache.shapes(ModuleName("m"), source.parse("/w/m.py", text), root="/w")
    assert len(cache.store) == 2
    assert cache.store.stats.evictions == 1
    assert cache.store.weight == sum(len(text) for text in texts[1:])
    broken = cache.shapes(ModuleName("m"), source.parse("/w/m.py", "def (:\n"), root="/w")
    assert broken.module.source.tree is None
    assert cache.key("/w", ModuleName("m"), broken.module.source) not in cache.store
    assert (cache.store.stats.evictions, cache.store.weight) == (1, sum(map(len, texts[1:])))
    huge = cache.shapes(ModuleName("m"), source.parse("/w/m.py", "y = 1\n" * 20), root="/w")
    assert huge.module.symbols.get("py:m") is not None  # usable, but not kept
    assert len(cache.store) == 2
    assert cache.store.weight <= 100


def test_a_stopped_request_leaves_only_complete_bases(monkeypatch: pytest.MonkeyPatch) -> None:
    """A request cancelled after it built the base keeps a complete entry, which the next one
    uses with the same result as a new engine; a module that fails while it is built is not
    kept at all."""
    base = read(RETRYING_CLIENT)
    first, second = _edits(2)
    session = Session(support.AnalysisSettings())
    token = CancelToken()
    token.cancel()
    with pytest.raises(RequestCancelledError):
        _diff(session, first, base, token=token)
    assert len(session.bases.store) == 1
    assert _diff(session, second, base) == _diff(Session(support.AnalysisSettings()), second, base)
    assert session.bases.store.stats.hits == 1

    failing = Session(support.AnalysisSettings())
    built = Module

    def interrupted(*args: Any, **kwargs: Any) -> Module:
        if args[1].text == base:
            raise RequestCancelledError
        return built(*args, **kwargs)

    monkeypatch.setattr(changes, "Module", interrupted)
    with pytest.raises(RequestCancelledError):
        _diff(failing, first, base)
    assert len(failing.bases.store) == 0
    monkeypatch.setattr(changes, "Module", built)
    assert _diff(failing, second, base) == _diff(Session(support.AnalysisSettings()), second, base)
    assert len(failing.bases.store) == 1


def _change_in_place(value: object) -> None:
    """Change every dict and list in ``value``, as a client that edits a result might."""
    if isinstance(value, dict):
        for item in list(value.values()):
            _change_in_place(item)
        value["changed"] = True
    elif isinstance(value, list):
        for item in value:
            _change_in_place(item)
        value.append("changed")


def test_a_result_shares_no_object_with_the_kept_base() -> None:
    """The ghosts' ranges get positions of their own: a result changed in place changes neither
    the kept base module nor the next result, which equals that of a new engine."""
    base, working = pair("modified_deleted")
    session = Session(support.AnalysisSettings())
    for index in range(3):
        edited = f"{working}# edit {index}\n"
        found = _diff(session, edited, base)
        assert found == _diff(Session(support.AnalysisSettings()), edited, base)
        assert [node["id"] for node in found["symbols"] if node.get("change") == "deleted"]
        _change_in_place(found)
    assert session.bases.store.stats.hits == 2


def _partial(document: GraphDocument) -> list[object]:
    return [d["args"] for d in document["diagnostics"] if d["code"] == "changes-partial"]


def test_every_request_compares_a_file_anew_past_its_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Comparing a file anew costs parsing both versions; once the request's budget and its
    share since its first new comparison are spent, the files the session has not compared yet
    stay uncompared (no status, changes-partial), with their working version standing in for
    the base. Until it takes a file that no request of the session took before, a request takes
    every file it reaches, so every request makes progress, and the kept comparisons need no
    budget."""
    session = Session(support.AnalysisSettings())
    files, bases = _changed_package(3)
    monkeypatch.setattr(module_graph, "COMPARE_BUDGET_MS", -1)
    monkeypatch.setattr(module_graph, "COMPARE_SHARE_MS", -1)
    rounds = [_session_graph(session, files, bases) for _ in range(4)]
    assert [list(_statuses(found).values()).count("modified") for found in rounds] == [1, 2, 3, 3]
    assert [list(_statuses(found).values()).count(None) for found in rounds] == [2, 1, 0, 0]
    assert [_partial(found) for found in rounds] == [[{"files": 2}], [{"files": 1}], [], []]
    monkeypatch.setattr(module_graph, "COMPARE_BUDGET_MS", 60_000)
    compared = _session_graph(Session(support.AnalysisSettings()), files, bases)
    assert set(_statuses(compared).values()) == {"modified"}
    assert [d["code"] for d in compared["diagnostics"]] == ["import-cycle"]
    assert rounds[-1] == compared


def _callers_graph(session: Session, files: dict[str, str], bases: dict[str, str]) -> GraphDocument:
    """The callers of m.g, with a base for every file."""
    request: Any = {
        "source": {"file": "/w/m.py"},
        "symbol": "py:m.g",
        "hops": 1,
        "direction": "incoming",
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {"file": f"/w/{name}", "base": {"revision": REVISION, "text": text}}
                for name, text in bases.items()
            ],
        },
        "options": {"useJedi": False},
    }
    job = support.analysis_job("python/callGraph", session=session)
    document = call_graph.analyze(request, job)
    _valid(document)
    document["meta"]["durationMs"] = 0
    return document


def test_a_call_graph_past_its_budget_compares_its_own_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The working call graph, which no cache keeps, can use up the budget before the first
    comparison (a large incoming graph): the request's own file is compared whatever the
    budget, so the focus has its status, and every request compares one more file anew."""
    files = {"m.py": "def g():\n    return 2\n"}
    bases = {"m.py": "def g():\n    return 1\n"}
    for name in ("a", "b", "c"):
        files[f"{name}.py"] = f"from m import g\n\n\ndef f{name}():\n    return g() + 1\n"
        bases[f"{name}.py"] = f"from m import g\n\n\ndef f{name}():\n    return g()\n"
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", -1)
    monkeypatch.setattr(call_graph, "COMPARE_SHARE_MS", -1)
    session = Session(support.AnalysisSettings())
    rounds = [_callers_graph(session, files, bases) for _ in range(4)]
    assert [_statuses(found)["py:m.g"] for found in rounds] == ["modified"] * 4
    callers = [[_statuses(found)[f"py:{n}.f{n}"] for n in "abc"] for found in rounds]
    assert [found.count("modified") for found in callers] == [1, 2, 3, 3]
    assert [found.count(None) for found in callers] == [2, 1, 0, 0]
    assert [_partial(found) for found in rounds] == [[{"files": 2}], [{"files": 1}], [], []]
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", 60_000)
    compared = _callers_graph(Session(support.AnalysisSettings()), files, bases)
    assert rounds[-1] == compared


def _call_graph_rounds(
    files: dict[str, str], bases: dict[str, str], symbol: str, direction: str, rounds: int
) -> list[GraphDocument]:
    """``rounds`` call graphs of ``symbol`` in /w/m.py at hops 1 on one new engine session, with
    a base for every file in ``bases``."""
    session = Session(support.AnalysisSettings())
    request: Any = {
        "source": {"file": "/w/m.py"},
        "symbol": symbol,
        "hops": 1,
        "direction": direction,
        "workspace": {
            "root": "/w",
            "files": sorted(f"/w/{name}" for name in files),
            "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
            "baseRevision": REVISION,
            "bases": [
                {"file": f"/w/{name}", "base": {"revision": REVISION, "text": text}}
                for name, text in bases.items()
            ],
        },
        "options": {"useJedi": False},
    }
    found: list[GraphDocument] = []
    for _ in range(rounds):
        document = call_graph.analyze(
            request, support.analysis_job("python/callGraph", session=session)
        )
        _valid(document)
        document["meta"]["durationMs"] = 0
        found.append(document)
    return found


def test_a_loaded_package_does_not_stop_the_comparisons_after_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An outgoing call graph whose base version first loads a changed package that it never
    compares (pkg/__init__.py re-exports pkg.helper): the package is taken, not compared, in
    every request. It starts the share only in the first request, so that each later request
    compares one more callee's file, and the last result equals one made without a budget.
    Before, it started the share in every request and no callee was ever compared."""
    files = {
        "pkg/__init__.py": "from pkg.impl import helper\n\nVERSION = 2\n",
        "pkg/impl.py": "def helper():\n    return 1\n",
        "mods/__init__.py": "",
    }
    bases = {"pkg/__init__.py": "from pkg.impl import helper\n\nVERSION = 1\n"}
    imports = "".join(f"from mods.m{i} import h{i}\n" for i in range(3))
    calls = "".join(f"    h{i}()\n" for i in range(3))
    head = f"import pkg\n{imports}\n\ndef f():\n    pkg.helper()\n{calls}"
    files["m.py"] = head + "    return 2\n"
    bases["m.py"] = head + "    return 1\n"
    for i in range(3):
        files[f"mods/m{i}.py"] = f"def h{i}():\n    return {i} + 1\n"
        bases[f"mods/m{i}.py"] = f"def h{i}():\n    return {i}\n"
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", -1)
    monkeypatch.setattr(call_graph, "COMPARE_SHARE_MS", -1)
    rounds = _call_graph_rounds(files, bases, "py:m.f", "outgoing", 5)
    assert [_statuses(found)["py:m.f"] for found in rounds] == ["modified"] * 5
    assert [_statuses(found)["py:pkg.impl.helper"] for found in rounds] == ["unchanged"] * 5
    callees = [[_statuses(found)[f"py:mods.m{i}.h{i}"] for i in range(3)] for found in rounds]
    assert [found.count("modified") for found in callees] == [0, 1, 2, 3, 3]
    assert [_partial(found) for found in rounds] == [
        [{"files": 3}],
        [{"files": 2}],
        [{"files": 1}],
        [],
        [],
    ]
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", 60_000)
    [compared] = _call_graph_rounds(files, bases, "py:m.f", "outgoing", 1)
    assert rounds[-1] == compared


def test_a_candidate_that_does_not_call_does_not_stop_the_comparisons_after_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An incoming call graph whose first candidate in path order (a.py, which calls obj.g()
    on a parameter) does not call the focus: its base summary is read, but its file is never
    compared. It starts the share only in the first request, so that the true callers b.py and
    c.py are compared in the second and third request. Before, they never were."""
    files = {"m.py": "def g():\n    return 2\n", "a.py": "def fa(obj):\n    return obj.g() + 1\n"}
    bases = {"m.py": "def g():\n    return 1\n", "a.py": "def fa(obj):\n    return obj.g()\n"}
    for name in ("b", "c"):
        files[f"{name}.py"] = f"from m import g\n\n\ndef f{name}():\n    return g() + 1\n"
        bases[f"{name}.py"] = f"from m import g\n\n\ndef f{name}():\n    return g()\n"
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", -1)
    monkeypatch.setattr(call_graph, "COMPARE_SHARE_MS", -1)
    rounds = _call_graph_rounds(files, bases, "py:m.g", "incoming", 4)
    assert all("py:a.fa" not in _statuses(found) for found in rounds), "not a caller"
    assert [_statuses(found)["py:m.g"] for found in rounds] == ["modified"] * 4
    callers = [[_statuses(found)[f"py:{n}.f{n}"] for n in "bc"] for found in rounds]
    assert callers == [
        [None, None],
        ["modified", None],
        ["modified", "modified"],
        ["modified", "modified"],
    ]
    assert [_partial(found) for found in rounds] == [[{"files": 2}], [{"files": 1}], [], []]
    monkeypatch.setattr(call_graph, "COMPARE_BUDGET_MS", 60_000)
    [compared] = _call_graph_rounds(files, bases, "py:m.g", "incoming", 1)
    assert rounds[-1] == compared


def test_two_equal_texts_compare_without_parsing() -> None:
    """A file whose base text equals its working text (a rename without an edit) is unchanged
    without being parsed; its module prefix still maps."""
    session = Session(support.AnalysisSettings())
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": ["/w/new.py"],
            "overlays": [{"file": "/w/new.py", "text": "def f(:\n"}],
            "baseRevision": REVISION,
            "bases": [
                {
                    "file": "/w/new.py",
                    "base": {"revision": REVISION, "file": "/w/old.py", "text": "def f(:\n"},
                }
            ],
        },
    }
    job = support.analysis_job("python/moduleGraph", session=session)
    working = job.workspace(
        root="/w", files=["/w/new.py"], overlays=request["workspace"]["overlays"]
    )
    versions = changes.Versions.of(job, working, workspace=request["workspace"])
    assert versions is not None
    found = versions.changes_of("/w/new.py")
    assert found is not None
    assert found.identical
    assert found.remap("py:old.f") == "py:new.f"
    assert versions.file_change("/w/new.py") == ("unchanged", {})


def _versions(
    session: Session,
    budget_ms: int | None,
    *,
    share_ms: int = changes.COMPARE_SHARE_MS,
    source: str | None = None,
    clock: Callable[[], float] | None = None,
) -> changes.Versions:
    """a.py and b.py with an edit each, and the withheld w.py; ``source`` is the request's own
    file."""
    workspace: Any = {
        "root": "/w",
        "files": ["/w/a.py", "/w/b.py", "/w/w.py"],
        "overlays": [
            {"file": "/w/a.py", "text": "def a():\n    return 2\n"},
            {"file": "/w/b.py", "text": "def b():\n    return 2\n"},
        ],
        "withheld": [{"file": "/w/w.py", "size": 2_000_000}],
        "baseRevision": REVISION,
        "bases": [
            {
                "file": f"/w/{name}.py",
                "base": {"revision": REVISION, "text": f"def {name}():\n    return 1\n"},
            }
            for name in ("a", "b", "w")
        ],
    }
    job = support.analysis_job("python/callGraph", session=session, clock=clock)
    working = job.workspace(
        root="/w",
        files=workspace["files"],
        overlays=workspace["overlays"],
        withheld=workspace["withheld"],
    )
    found = changes.Versions.of(
        job,
        working,
        source=None if source is None else {"file": source},
        workspace=workspace,
        budget_ms=budget_ms,
        share_ms=share_ms,
    )
    assert found is not None
    return found


def test_a_file_left_uncompared_stays_so_for_the_request() -> None:
    session = Session(support.AnalysisSettings())
    spent = _versions(session, -1, share_ms=-1)
    assert spent.symbol_change("/w/a.py", "py:a.a") == ("modified", {}), "the first: compared"
    assert spent.changes_of("/w/b.py") is None
    assert spent.left_uncompared("/w/b.py")
    assert spent.record("/w/b.py") is None
    stand_in = spent.load_base("/w/b.py")
    assert stand_in is not None
    assert stand_in.text == "def b():\n    return 2\n", "the working version stands in"
    assert spent.file_change("/w/b.py") is None
    assert spent.symbol_change("/w/b.py", "py:b.b") is None
    assert [d["args"] for d in spent.partial()] == [{"files": 1}]
    # Withheld: its text is unknown, so its key says so.
    assert spent._digests_of("/w/w.py")[0] == "withheld"
    # A request within its budget compares b.py; a later one uses that also past its budget.
    generous = _versions(session, None)
    assert generous.symbol_change("/w/b.py", "py:b.b") == ("modified", {})
    later = _versions(session, -1, share_ms=-1)
    assert not later.left_uncompared("/w/b.py")
    assert later.symbol_change("/w/b.py", "py:b.b") == ("modified", {})
    assert later.symbol_change("/w/a.py", "py:a.a") == ("modified", {})
    assert later.partial() == []


def test_a_request_stops_comparing_anew_when_budget_and_share_are_spent() -> None:
    """The budget counts from the request's start and the share from its first new
    comparison; both must pass. A request whose view used up the budget before comparing still
    compares the files it reaches during the share, and its own file whatever the budget."""
    now = [0.0]
    late = _versions(
        Session(support.AnalysisSettings()),
        100,
        share_ms=50,
        source="/w/a.py",
        clock=lambda: now[0],
    )
    now[0] = 0.2
    assert not late.left_uncompared("/w/a.py"), "its own file, past the budget"
    assert not late.over_budget(), "no new comparison yet: its own file is not one"
    assert not late.left_uncompared("/w/b.py")
    now[0] = 0.24
    assert not late.over_budget(), "within the share"
    now[0] = 0.26
    assert late.over_budget()
    assert late.left_uncompared("/w/w.py")
    assert not late.left_uncompared("/w/b.py"), "decided once per request"
    assert late.symbol_change("/w/b.py", "py:b.b") == ("modified", {})
    assert [d["args"] for d in late.partial()] == [{"files": 1}]
    now[0] = 0.0
    early = _versions(Session(support.AnalysisSettings()), 100, share_ms=50, clock=lambda: now[0])
    now[0] = 0.01
    assert not early.left_uncompared("/w/a.py")
    now[0] = 0.09
    assert not early.over_budget(), "the share is spent, the budget not"
    now[0] = 0.101
    assert early.over_budget()
    assert early.left_uncompared("/w/b.py")


def test_a_file_taken_before_does_not_start_the_share() -> None:
    """The plain case, with a fake clock: the first request takes a.py at once but only loads
    its base module, and its share then runs out before it reaches b.py. The next request on the
    same session takes a.py again without starting its share: b.py, which no request took
    before, starts it and is compared, and a third request needs no share at all. Before, a.py
    started the share in every request, and b.py was never compared."""
    session = Session(support.AnalysisSettings())
    now = [0.0]

    def request() -> changes.Versions:
        now[0] = 0.0
        found = _versions(session, 100, share_ms=50, clock=lambda: now[0])
        now[0] = 0.2  # the view's own work used up the budget
        loaded = found.load_base("/w/a.py")
        assert loaded is not None
        assert loaded.text == "def a():\n    return 1\n", "taken: its base version"
        now[0] = 0.3  # past the share, had a.py started it
        return found

    first = request()
    assert first.over_budget(), "a.py started the share"
    assert first.left_uncompared("/w/b.py")
    assert [d["args"] for d in first.partial()] == [{"files": 1}]
    second = request()
    assert not second.over_budget(), "a.py, taken before, started no share"
    assert not second.left_uncompared("/w/b.py")
    now[0] = 0.32
    assert second.symbol_change("/w/b.py", "py:b.b") == ("modified", {})
    assert not second.over_budget(), "within the share that b.py started"
    now[0] = 0.4
    assert second.over_budget()
    assert second.left_uncompared("/w/w.py"), "never taken: past the share"
    assert second.symbol_change("/w/a.py", "py:a.a") == ("modified", {}), "taken whole"
    assert [d["args"] for d in second.partial()] == [{"files": 1}]
    third = request()
    assert not third.left_uncompared("/w/w.py"), "taken by no request: it starts the share"
    assert not third.left_uncompared("/w/b.py"), "compared and kept"
    assert third.symbol_change("/w/a.py", "py:a.a") == ("modified", {})
    assert third.symbol_change("/w/b.py", "py:b.b") == ("modified", {})
    assert third.partial() == []


def test_the_working_place_of_a_node_that_still_exists() -> None:
    working = "class C:\n    def f(self):\n        self.x = 1\n"
    session = Session(support.AnalysisSettings())
    job = support.analysis_job("python/classAnatomy", session=session)
    files = job.workspace(source={"file": "/w/m.py", "text": working}, root="/w")
    versions = changes.Versions.of(
        job,
        files,
        source={"file": "/w/m.py", "text": working},
        base={"revision": REVISION, "text": "class C:\n    pass\n"},
    )
    assert versions is not None

    def place(path: str = "/w/m.py", **fields: Any) -> object:
        node = {"id": "py:m.C.x", "kind": "attribute", "label": "x", "parent": "py:m.C", **fields}
        return versions.working_place(cast("Node", {k: v for k, v in node.items() if v}), path)

    found = place()
    assert isinstance(found, tuple)
    assert (found[0]["start"], found[1]) == ({"line": 2, "character": 8}, None)
    assert place(label="y") is None
    assert place(parent="py:m.D") is None
    assert place(parent=None) is None
    assert place(kind="external") is None
    method = place(id="py:m.C.f", kind="method", label="f", parent=None)
    assert isinstance(method, tuple)
    assert method[0]["start"] == {"line": 1, "character": 4}
    assert place(id="py:m.C.g", kind="method", label="g", parent=None) is None
    assert place("/w/gone.py", id="py:m.C.f", kind="method", label="f") is None


def test_a_comparison_kept_between_requests_has_no_syntax_trees() -> None:
    found, _ = compare("def a():\n    pass\n\ndef b():\n    pass\n", "def a():\n    pass\n")
    assert [ghost.id for ghost in found.ghosts] == ["py:m.b"]
    light = found.light()
    assert light.ghosts == []
    assert light.ghost_ids == {"py:m.b"}
    assert light.change_of("py:m.a") == found.change_of("py:m.a")
    assert light.light() is light


def test_a_reformatted_module_is_unchanged_in_the_module_graph() -> None:
    request: Any = {
        "workspace": {
            "root": "/w",
            "files": ["/w/a.py"],
            "overlays": [{"file": "/w/a.py", "text": "import os\n\n\nX = 1\n"}],
            "baseRevision": REVISION,
            "bases": [
                {"file": "/w/a.py", "base": {"revision": REVISION, "text": "import os\nX=1\n"}}
            ],
        },
    }
    document = module_graph.analyze(request, support.analysis_job("python/moduleGraph"))
    module = next(node for node in document["nodes"] if node["id"] == "py:a")
    assert (module["change"], module.get("changeDetail")) == ("unchanged", {"formattingOnly": True})


def test_a_truncated_compared_document_keeps_its_changes_first() -> None:
    """The merge appends the ghosts after the working nodes, and the class anatomy keeps the
    focus's card first: at the cap, a class of 560 methods kept 499 unchanged ones and lost
    its three deleted methods. A compared document keeps the focus, then every change."""
    method = "    def m{0}(self):\n        return self.m{1}()\n"
    base = "class Big:\n" + "".join(method.format(i, (i + 1) % 560) for i in range(560))
    working = "class Big:\n" + "".join(
        method.format(i, (i + 1) % 560) for i in range(560) if i not in (3, 4, 5)
    )
    request: Any = {
        "source": {"file": "/w/big.py", "text": working},
        "symbol": "py:big.Big",
        "base": {"revision": REVISION, "text": base},
        "options": {"maxNodes": 50},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert len(document["nodes"]) == 500
    assert document["meta"]["truncated"] is True
    statuses = _statuses(document)
    assert [node_id for node_id, change in statuses.items() if change == "deleted"] == [
        "py:big.Big.m3",
        "py:big.Big.m4",
        "py:big.Big.m5",
    ]
    assert statuses["py:big.Big"] == "modified"
    # The module graph: 60 deleted files beside 520 unchanged ones, cut at 500 nodes.
    files = {f"u{i:03}.py": "X = 1\n" for i in range(520)}
    graph_document = module_graph.analyze(
        {
            "workspace": {
                "root": "/w",
                "files": sorted(f"/w/{name}" for name in files),
                "overlays": [{"file": f"/w/{name}", "text": text} for name, text in files.items()],
                "baseRevision": REVISION,
                "bases": [
                    {"file": f"/w/gone{i:02}.py", "base": {"revision": REVISION, "text": "Y = 2\n"}}
                    for i in range(60)
                ],
            },
            "options": {"maxNodes": 50},
        },
        support.analysis_job("python/moduleGraph"),
    )
    assert len(graph_document["nodes"]) == 500
    changes = [node.get("change") for node in graph_document["nodes"]]
    assert changes.count("deleted") == 60


def test_a_truncated_class_anatomy_keeps_the_focus_s_card_before_other_changes() -> None:
    """The focus's class is unchanged, and another class of the file has more added methods than
    the cap leaves room for: the focus's card stays whole, as without a base, and the other
    class's changes fill the rest. The changes on the card itself come first (the q9 case)."""
    big = "class Big:\n" + "".join(f"    def m{i}(self):\n        return {i}\n" for i in range(100))
    new = "class New:\n" + "".join(f"    def n{i}(self):\n        return {i}\n" for i in range(450))
    for symbol in ("py:big.Big", "py:big.Big.m7"):
        request: Any = {
            "source": {"file": "/w/big.py", "text": big + "\n\n" + new},
            "symbol": symbol,
            "base": {"revision": REVISION, "text": big},
            "options": {"maxNodes": 50},
        }
        document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
        _valid(document)
        assert len(document["nodes"]) == 500
        assert document["meta"]["truncated"] is True
        statuses = _statuses(document)
        assert sum(node_id.startswith("py:big.Big.") for node_id in statuses) == 100, symbol
        assert sum(node_id.startswith("py:big.New.") for node_id in statuses) == 398, symbol
        assert {statuses[f"py:big.Big.m{i}"] for i in range(100)} == {"unchanged"}
        assert statuses["py:big.New"] == "added"


def test_a_class_anatomy_over_its_edge_budget_keeps_the_other_changes_edges_first() -> None:
    """Above the edge budget (4 x the cap) the edges among the file's other changes rank before
    those among unchanged nodes outside the focus's card: a new class X of 10 methods that call
    each other keeps its 90 added calls, and the calls among the 46 methods of an unchanged class
    R (2,070) fill the rest of the budget."""

    def calling(name: str, prefix: str, count: int) -> str:
        methods = "".join(
            f"    def {prefix}{i}(self):\n"
            + "".join(f"        self.{prefix}{j}()\n" for j in range(count) if j != i)
            + "        return 0\n"
            for i in range(count)
        )
        return f"class {name}:\n{methods}"

    focus = "class F:\n    def a(self):\n        return 1\n"
    added = "".join(f"    def c{i}(self):\n        return {i}\n" for i in range(3))
    unchanged = calling("R", "r", 46)
    request: Any = {
        "source": {
            "file": "/w/m.py",
            "text": f"{focus}{added}\n\n{unchanged}\n\n{calling('X', 'x', 10)}",
        },
        "symbol": "py:m.F",
        "base": {"revision": REVISION, "text": f"{focus}\n\n{unchanged}"},
        "options": {"maxNodes": 50},
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    assert document["meta"]["truncated"] is True
    [cut] = [d for d in document["diagnostics"] if d["code"] == "graph-truncated"]
    assert cut["args"] == {"limit": 500, "edges": 2000}
    calls = [edge for edge in document["edges"] if edge["kind"] == "calls"]
    among_x = [
        e for e in calls if e["source"].startswith("py:m.X.") and e["target"].startswith("py:m.X.")
    ]
    assert len(among_x) == 90
    assert {edge["change"] for edge in among_x} == {"added"}
    assert len(document["edges"]) == 2000


def test_renamed_from_names_the_old_node_as_the_document_does() -> None:
    """shop.py is shadowed by the package src/shop, so its ids carry ~shop.py (ADR 013), and so
    does the old id that ChangeDetail.renamedFrom names; diff/compare has no suffixes."""
    package = "class Cart:\n    def total(self):\n        return 1\n"
    base = (
        "from shop import Cart\n\n\nclass Special(Cart):\n"
        "    def old_name(self, x):\n        return self.total() + x\n"
    )
    working = base.replace("old_name", "new_name")
    request: Any = {
        "source": {"file": "/w/shop.py", "text": working},
        "symbol": "py:shop.Special~shop.py",
        "base": {"revision": REVISION, "text": base},
        "workspace": {
            "root": "/w",
            "files": ["/w/shop.py", "/w/src/shop/__init__.py"],
            "overlays": [{"file": "/w/src/shop/__init__.py", "text": package}],
        },
    }
    document = class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))
    _valid(document)
    renamed = _node(document, "py:shop.Special.new_name~shop.py")
    assert renamed["changeDetail"] == {"renamedFrom": "py:shop.Special.old_name~shop.py"}
    summary = changes.analyze(
        {
            "language": "python",
            "source": {"file": "/w/shop.py", "text": working},
            "base": {"revision": REVISION, "text": base},
            "workspace": {"root": "/w"},
        },
        support.analysis_job("diff/compare"),
    )
    [plain] = [node for node in summary["symbols"] if "renamedFrom" in node.get("changeDetail", {})]
    assert plain["changeDetail"] == {"renamedFrom": "py:shop.Special.old_name"}
