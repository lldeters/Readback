"""Change detection (WP10, D06): P1-041, P1-042, P1-049 and P1-157 on the fixture pairs in
fixtures/python/changes/, the hunks, and the comparison's edge cases."""

from __future__ import annotations

import time
from pathlib import Path

import pytest
import support

from hearback_engine.graph import Node
from hearback_engine.python_analysis import changes, source
from hearback_engine.python_analysis.changes import FileChanges
from hearback_engine.python_analysis.modules import Module, ModuleName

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
