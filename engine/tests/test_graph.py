"""The small graph constructors that later phases build on."""

from __future__ import annotations

import copy
from typing import cast

import pytest

from hearback_engine import ENGINE_VERSION, graph


def test_position() -> None:
    assert graph.position(0, 0) == {"line": 0, "character": 0}
    assert graph.position(12, 7) == {"line": 12, "character": 7}


@pytest.mark.parametrize(("line", "character"), [(-1, 0), (0, -1)])
def test_positions_are_zero_based(line: int, character: int) -> None:
    with pytest.raises(ValueError, match="zero-based"):
        graph.position(line, character)


def test_text_range() -> None:
    start, end = graph.position(1, 4), graph.position(1, 9)
    assert graph.text_range("/w/a.py", start, end) == {
        "file": "/w/a.py",
        "start": start,
        "end": end,
    }
    # Empty ranges are allowed (a cursor position).
    assert graph.text_range("/w/a.py", start, start)["end"] == start


def test_text_range_with_a_revision() -> None:
    start, end = graph.position(3, 4), graph.position(4, 0)
    ghost = graph.text_range("/w/a.py", start, end, revision="3f2c1d9e")
    assert ghost == {"file": "/w/a.py", "start": start, "end": end, "revision": "3f2c1d9e"}
    assert "revision" not in graph.text_range("/w/a.py", start, end)


def test_text_range_rejects_bad_input() -> None:
    with pytest.raises(ValueError, match="needs a file"):
        graph.text_range("", graph.position(0, 0), graph.position(0, 1))
    with pytest.raises(ValueError, match="lies before its start"):
        graph.text_range("/w/a.py", graph.position(2, 0), graph.position(1, 9))
    with pytest.raises(ValueError, match="must not be empty"):
        graph.text_range("/w/a.py", graph.position(0, 0), graph.position(0, 1), revision="")


def test_unresolved_node() -> None:
    props: graph.UnresolvedProps = {
        "reasonCode": "dynamic-call",
        "expression": "getattr(self, name)()",
    }
    assert graph.unresolved_node("u1", "getattr(self, name)()", "dynamic call", props) == {
        "id": "u1",
        "kind": "unresolved",
        "label": "getattr(self, name)()",
        "reason": "dynamic call",
        "props": {"reasonCode": "dynamic-call", "expression": "getattr(self, name)()"},
    }
    other = graph.unresolved_node("u2", "x", "why", {"reasonCode": "local-value"}, parent="py:a")
    assert other["parent"] == "py:a"
    with pytest.raises(ValueError, match="must explain why"):
        graph.unresolved_node("u3", "x", "", {"reasonCode": "dynamic-call"})


def test_meta() -> None:
    assert graph.meta() == {"engineVersion": ENGINE_VERSION, "durationMs": 0.0}
    assert graph.meta(duration_ms=2.5, base_revision="3f2c1d9e") == {
        "engineVersion": ENGINE_VERSION,
        "durationMs": 2.5,
        "baseRevision": "3f2c1d9e",
    }
    with pytest.raises(ValueError, match="must not be empty"):
        graph.meta(base_revision="")


def test_empty_document() -> None:
    assert graph.empty_document("classAnatomy", duration_ms=1.5) == {
        "schemaVersion": 2,
        "view": "classAnatomy",
        "nodes": [],
        "edges": [],
        "diagnostics": [],
        "meta": {"engineVersion": ENGINE_VERSION, "durationMs": 1.5},
    }
    first, second = graph.empty_document("callGraph"), graph.empty_document("callGraph")
    first["nodes"].append(graph.unresolved_node("u", "x", "y", {"reasonCode": "dynamic-call"}))
    assert second["nodes"] == []
    assert first["meta"] is not second["meta"]


@pytest.mark.parametrize(
    ("max_nodes", "cap"), [(None, 3000), (50, 500), (300, 3000), (1000, 10_000), (5000, 10_000)]
)
@pytest.mark.parametrize("view", ["classAnatomy", "moduleGraph"])
def test_the_node_cap(max_nodes: int | None, cap: int, view: graph.ViewKind) -> None:
    assert graph.node_cap(max_nodes, view) == cap


@pytest.mark.parametrize(
    ("max_nodes", "cap"),
    [(None, 3000), (50, 500), (299, 2990), (300, 3000), (301, 3000), (1000, 3000), (5000, 3000)],
)
@pytest.mark.parametrize("view", ["callGraph", "controlFlow"])
def test_the_node_cap_of_the_chain_views(
    max_nodes: int | None, cap: int, view: graph.ViewKind
) -> None:
    """ELK lays control flows and call graphs out flat, and overflows its stack on a chain of
    about 3,550 boxes in a Chromium worker: these views stop at 3,000 nodes (ADR 018)."""
    assert view in graph.CHAIN_VIEWS
    assert graph.node_cap(max_nodes, view) == cap
    assert graph.MAX_CHAIN_VIEW_NODES == 3000


def tree_document() -> graph.GraphDocument:
    """a > a1 > a11, b > b1, c; edges a1->b1 and c->a; a diagnostic on b1; focus on b1."""
    document = graph.empty_document("classAnatomy")
    parents = {"a": None, "a1": "a", "a11": "a1", "b": None, "b1": "b", "c": None}
    for node_id, parent in parents.items():
        node: graph.Node = {"id": node_id, "kind": "class", "label": node_id}
        if parent is not None:
            node["parent"] = parent
        document["nodes"].append(node)
    document["edges"] = [
        {"id": "e1", "kind": "calls", "source": "a1", "target": "b1", "confidence": "certain"},
        {"id": "e2", "kind": "calls", "source": "c", "target": "a", "confidence": "certain"},
    ]
    document["diagnostics"] = [
        {"severity": "information", "code": "self-unused", "message": "m", "nodeId": "b1"}
    ]
    document["focus"] = "b1"
    return document


def test_truncate_keeps_documents_that_fit() -> None:
    document = tree_document()
    assert graph.truncate(document, 6) == set()
    assert len(document["nodes"]) == 6
    assert "truncated" not in document["meta"]


def test_truncate_keeps_the_given_nodes_first_with_their_ancestors() -> None:
    document = tree_document()
    assert graph.truncate(document, 3, keep=["b1"]) == {"a1", "a11", "c"}
    assert [node["id"] for node in document["nodes"]] == ["a", "b", "b1"]
    assert document["edges"] == []
    assert document["focus"] == "b1"
    assert document["diagnostics"][0]["nodeId"] == "b1"
    assert document["meta"]["truncated"] is True
    assert document["diagnostics"][-1] == {
        "severity": "warning",
        "code": "graph-truncated",
        "message": "The graph was cut off at 3 nodes.",
        "args": {"limit": 3},
    }


def test_truncate_drops_references_to_removed_nodes() -> None:
    document = tree_document()
    assert graph.truncate(document, 4) == {"b1", "c"}
    assert [node["id"] for node in document["nodes"]] == ["a", "a1", "a11", "b"]
    assert document["edges"] == []
    assert "nodeId" not in document["diagnostics"][0]
    assert "focus" not in document


def test_changes_first_keeps_the_changes_inside_the_focus_s_card_before_its_rest() -> None:
    """A compared document: the focus, the changes inside ``within``, the rest of ``keep``,
    then the other changes and the rest in document order (ADR 016)."""
    document = graph.empty_document("classAnatomy")
    parents = {"A": None, "A.x": "A", "A.y": "A", "B": None, "B.p": "B", "B.q": "B", "A.g": "A"}
    changes = {"A.y": "added", "B.p": "added", "B.q": "added", "A.g": "deleted"}
    for node_id, parent in parents.items():
        node: graph.Node = {"id": node_id, "kind": "method", "label": node_id}
        if parent is not None:
            node["parent"] = parent
        node["change"] = cast("graph.ChangeStatus", changes.get(node_id, "unchanged"))
        document["nodes"].append(node)
    keep = ["A", "A", "A.x", "A.y"]
    first = copy.deepcopy(document)
    graph.truncate(first, 4, keep=keep, changes_first=True, within="A")
    assert [node["id"] for node in first["nodes"]] == ["A", "A.x", "A.y", "A.g"]
    # Without a card (a call graph, a module graph: ``keep`` is the focus), every change follows.
    graph.truncate(document, 4, keep=["A"], changes_first=True)
    assert [node["id"] for node in document["nodes"]] == ["A", "A.y", "B", "B.p"]


def test_the_edge_budget_keeps_edges_in_the_order_of_their_ends() -> None:
    """Above the edge budget an edge ranks by the earlier of its ends in the order of the kept
    nodes (the focus, the changes on its card, the rest of the card, the other changes), an edge
    with no end among them last, and among edges of one rank the changed ones first. The card's
    ``keep`` repeats ids (group_of() starts with the focus, and the changes on the card come
    twice), which must not push the file's other changes behind the nodes outside ``keep``."""
    document = graph.empty_document("classAnatomy")
    parents = {
        "F": None,
        "F.a": "F",
        "F.c1": "F",
        "F.c2": "F",
        "X": None,
        "X.x1": "X",
        "X.x2": "X",
        "X.r1": "X",
        "X.r2": "X",
    }
    changes = {"F.c1": "added", "F.c2": "added", "X.x1": "added", "X.x2": "added"}
    for node_id, parent in parents.items():
        node: graph.Node = {"id": node_id, "kind": "method", "label": node_id}
        if parent is not None:
            node["parent"] = parent
        node["change"] = cast("graph.ChangeStatus", changes.get(node_id, "unchanged"))
        document["nodes"].append(node)
    ends = {
        "r1-r2": ("X.r1", "X.r2", "unchanged"),
        "x1-x2": ("X.x1", "X.x2", "added"),
        "r2-r1": ("X.r2", "X.r1", "added"),
        "a-r1": ("F.a", "X.r1", "unchanged"),
        "c2-x1": ("F.c2", "X.x1", "added"),
        "x2-r1": ("X.x2", "X.r1", "unchanged"),
        "F-a": ("F", "F.a", "unchanged"),
    }
    for edge_id, (source, target, change) in ends.items():
        edge: graph.Edge = {
            "id": edge_id,
            "kind": "calls",
            "source": source,
            "target": target,
            "confidence": "certain",
        }
        edge["change"] = cast("graph.ChangeStatus", change)
        document["edges"].append(edge)
    # The kept nodes: F, F.c1, F.c2, F.a, X.x1, X.x2; X, X.r1 and X.r2 are outside.
    ranked = ["F-a", "c2-x1", "a-r1", "x1-x2", "x2-r1", "r2-r1", "r1-r2"]
    for budget in range(1, len(ranked)):
        cut = copy.deepcopy(document)
        keep = ["F", "F", "F.a", "F.c1", "F.c2"]
        graph.truncate(cut, 100, keep=keep, edge_limit=budget, changes_first=True, within="F")
        assert {edge["id"] for edge in cut["edges"]} == set(ranked[:budget]), budget
        assert cut["diagnostics"][-1]["args"] == {"limit": 100, "edges": budget}


def test_a_node_stays_only_with_its_parents() -> None:
    document = tree_document()
    # a11 needs a1 and a, which do not fit; the document order fills the cap instead.
    assert graph.truncate(document, 2, keep=["a11"]) == {"a11", "b", "b1", "c"}
    assert [node["id"] for node in document["nodes"]] == ["a", "a1"]
