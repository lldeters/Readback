"""python/callGraph (P1-019, P1-022, P1-034, P1-067 to P1-069, P1-072, P1-073, P1-136 to P1-140,
P1-149, P1-150, ADR 013).

ws_calls/ is the multi-file fixture: app.py calls shop.orders.place_order through the package's
re-export, which calls into shop.pricing and shop.client through every import form, and
shop/orders.py holds the calls without a target. Lines are zero-based.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Final

import pytest
import support

from hearback_engine.analysis import Job, Session
from hearback_engine.graph import (
    MAX_CHAIN_VIEW_NODES,
    MAX_LABEL,
    MAX_REASON,
    Edge,
    GraphDocument,
    Node,
)
from hearback_engine.python_analysis import call_graph, class_anatomy, control_flow, modules
from hearback_engine.rpc import CancelToken, RequestCancelledError, RequestContext
from hearback_engine.workspace import MAX_FILE_BYTES

PYTHON: Final = support.FIXTURES_DIR / "python"
WS_CALLS: Final = PYTHON / "ws_calls"
WS_IMPORTS: Final = PYTHON / "ws_imports"
TOP_LEVEL: Final = sorted(str(path) for path in PYTHON.glob("*.py"))
CLIENT: Final = "py:retrying_client.RetryingClient"
TOTAL: Final = "py:shop.pricing.total"
SUBTOTAL: Final = "py:shop.pricing.subtotal"
PRICE: Final = "py:shop.pricing._price"
PLACE: Final = "py:shop.orders.place_order"
REPORT: Final = "py:app.report"
MAIN: Final = "py:app.main"
VALUE_ERROR: Final = "py:builtins.ValueError"


def files_of(root: Path) -> list[str]:
    return sorted(str(path) for path in root.rglob("*.py"))


def graph(
    root: Path,
    relative: str,
    *,
    job: Job | None = None,
    files: list[str] | None = None,
    **params: Any,
) -> GraphDocument:
    request: Any = {
        "source": {"file": str(root / relative)},
        "hops": 1,
        "direction": "outgoing",
        "workspace": {"root": str(root), "files": files_of(root) if files is None else files},
        "options": {"useJedi": False},
    }
    request.update(params)
    return call_graph.analyze(request, job or support.analysis_job("python/callGraph"))


def calls(
    symbol: str, *, hops: int = 1, direction: str = "outgoing", **params: Any
) -> GraphDocument:
    source = symbol.removeprefix("py:").rsplit(".", 1)[0].replace(".", "/")
    if not (WS_CALLS / f"{source}.py").is_file():
        source = source.rsplit("/", 1)[0]
    return graph(WS_CALLS, f"{source}.py", symbol=symbol, hops=hops, direction=direction, **params)


def ids(document: GraphDocument, *kinds: str) -> set[str]:
    return {node["id"] for node in document["nodes"] if not kinds or node["kind"] in kinds}


def node(document: GraphDocument, node_id: str) -> Node:
    found = [item for item in document["nodes"] if item["id"] == node_id]
    assert len(found) == 1, (node_id, sorted(ids(document)))
    return found[0]


def props(document: GraphDocument, node_id: str) -> dict[str, Any]:
    found: dict[str, Any] = node(document, node_id).get("props", {})  # type: ignore[assignment]
    return found


def edge(document: GraphDocument, kind: str, source: str, target: str) -> Edge:
    found = [
        item
        for item in document["edges"]
        if (item["kind"], item["source"], item["target"]) == (kind, source, target)
    ]
    assert len(found) == 1, (kind, source, target, [item["id"] for item in document["edges"]])
    return found[0]


def edge_props(item: Edge) -> Any:
    return item.get("props")


def lines(item: Edge) -> list[int]:
    return [where["start"]["line"] for where in item.get("evidence", [])]


def callees(document: GraphDocument, source: str) -> dict[str, Edge]:
    return {
        item["target"]: item
        for item in document["edges"]
        if item["kind"] == "calls" and item["source"] == source
    }


def placeholder(document: GraphDocument, source: str) -> list[dict[str, Any]]:
    """The props of the unresolved nodes that ``source`` calls, with their label."""
    found = []
    for target in callees(document, source):
        current = node(document, target)
        if current["kind"] == "unresolved":
            found.append({"label": current["label"], **props(document, target)})
    return found


def valid(document: GraphDocument, schema: dict[str, Any]) -> GraphDocument:
    support.assert_valid(schema, None, document)
    return document


# --- Node sets over k hops (P1-067) -------------------------------------------------------------

CALL_KINDS: Final = ("function", "method", "class", "unresolved")


@pytest.mark.parametrize(
    ("direction", "hops", "expected"),
    [
        ("outgoing", 1, {TOTAL, SUBTOTAL}),
        ("outgoing", 2, {TOTAL, SUBTOTAL, PRICE}),
        ("incoming", 1, {TOTAL, PLACE, REPORT}),
        ("incoming", 2, {TOTAL, PLACE, REPORT, MAIN}),
        ("both", 1, {TOTAL, SUBTOTAL, PLACE, REPORT}),
        ("both", 2, {TOTAL, SUBTOTAL, PRICE, PLACE, REPORT, MAIN}),
    ],
)
def test_the_node_sets_over_k_hops(
    graph_schema: dict[str, Any], direction: str, hops: int, expected: set[str]
) -> None:
    document = valid(calls(TOTAL, hops=hops, direction=direction), graph_schema)
    assert document["focus"] == TOTAL
    assert document["nodes"][0]["id"] == TOTAL
    assert ids(document, *CALL_KINDS) == expected
    # place_order may raise the ValueError of shop.pricing.validate, which is not in the graph.
    assert ids(document, "external") == ({VALUE_ERROR} if PLACE in expected else set())
    assert "truncated" not in document["meta"]


def test_the_hops_go_further_up_the_callers() -> None:
    document = calls(TOTAL, hops=3, direction="incoming")
    assert ids(document, *CALL_KINDS) == {TOTAL, PLACE, REPORT, MAIN, "py:app.run"}
    assert lines(edge(document, "calls", "py:app.run", MAIN)) == [10]


def test_calls_across_modules_are_certain_with_their_evidence() -> None:
    """P1-068: aliases, re-exports, module attributes and classes, with useJedi false."""
    document = calls(PLACE, hops=2, direction="both")
    found = callees(document, PLACE)
    assert lines(found["py:shop.pricing.validate"]) == [10]
    assert lines(found[TOTAL]) == [11]  # from .pricing import total as order_total
    assert lines(found["py:shop.client.Client.__init__"]) == [12]  # Client(session)
    assert lines(edge(document, "calls", MAIN, PLACE)) == [6]  # place, re-exported by shop
    for item in document["edges"]:
        if item["kind"] == "calls" and node(document, item["target"])["kind"] != "unresolved":
            assert item["confidence"] == "certain", item["id"]
            assert "props" not in item  # resolvedBy is absent for steps 1 and 2


def test_a_name_from_outside_the_workspace_leads_to_its_package_node() -> None:
    """P1-073: json.dumps gives the external json node."""
    document = calls(PLACE)
    assert lines(edge(document, "calls", PLACE, "py:json")) == [14]
    assert node(document, "py:json") == {
        "id": "py:json",
        "kind": "external",
        "label": "json",
        "props": {"group": "stdlib", "package": "json", "names": ["json.dumps"]},
    }


def test_builtins_are_listed_instead_of_called() -> None:
    document = calls(TOTAL, hops=2)
    assert props(document, TOTAL)["builtinCalls"] == ["round"]
    assert props(document, SUBTOTAL)["builtinCalls"] == ["sum"]
    assert not ids(document, "external")


def test_the_callers_of_a_constructor_call_its_class() -> None:
    document = calls("py:shop.client.Client.__init__", hops=2, direction="incoming")
    init = "py:shop.client.Client.__init__"
    assert ids(document, *CALL_KINDS) == {init, PLACE, "py:shop.orders.status", MAIN}
    assert lines(edge(document, "calls", "py:shop.orders.status", init)) == [31]
    assert lines(edge(document, "calls", MAIN, PLACE)) == [6]


def test_a_subclass_without_an_initializer_calls_its_bases(tmp_path: Path) -> None:
    (tmp_path / "base.py").write_text(
        "class Client:\n    def __init__(self, session):\n        self.session = session\n"
    )
    (tmp_path / "auth.py").write_text(
        "from base import Client as Base\n\n\nclass AuthClient(Base):\n    pass\n"
    )
    (tmp_path / "use.py").write_text(
        "import auth\n\n\ndef login(session):\n    return auth.AuthClient(session)\n"
    )
    document = graph(
        tmp_path, "base.py", symbol="py:base.Client.__init__", direction="incoming", hops=1
    )
    found = edge(document, "calls", "py:use.login", "py:base.Client.__init__")
    assert (found["confidence"], lines(found)) == ("certain", [4])


def text_graph(text: str, symbol: str, **params: Any) -> GraphDocument:
    """The call graph of /w/m.py with ``text``, alone in its workspace."""
    return graph(
        Path("/w"),
        "m.py",
        files=[],
        symbol=symbol,
        source={"file": "/w/m.py", "text": text},
        **params,
    )


def test_a_long_call_chain_keeps_its_texts_short() -> None:
    """Every level of ``a()()()...`` is a placeholder of its own; uncut texts made a 60 KB file a
    result of 655 MiB, and unparsing every level took a minute."""
    text = "def m(a):\n    return a" + "()" * 30_000 + "\n"
    started = time.perf_counter()
    document = text_graph(text, "py:m.m")
    elapsed = time.perf_counter() - started
    placeholders = [item for item in document["nodes"] if item["kind"] == "unresolved"]
    assert len(placeholders) > 1_000
    assert all(len(item["label"]) <= MAX_LABEL for item in placeholders)
    assert all(len(item.get("reason", "")) <= MAX_REASON for item in placeholders)
    assert all(
        len(value) <= MAX_LABEL
        for item in placeholders
        for value in props(document, item["id"]).get("args", {}).values()
    )
    assert len(json.dumps(document)) < 8 * 1024 * 1024
    assert elapsed < 20  # a minute before; about one second on a laptop


def test_a_recursive_function_calls_itself_once() -> None:
    text = "def f(n):\n    return f(n - 1) + f(n - 2)\n\n\ndef g():\n    return f(3)\n"
    document = text_graph(text, "py:m.f", hops=3, direction="both")
    assert ids(document) == {"py:m.f", "py:m.g"}
    assert lines(edge(document, "calls", "py:m.f", "py:m.f")) == [1, 1]
    assert len(document["edges"]) == 2


def test_one_package_node_lists_every_name_used() -> None:
    text = (
        "import json\nimport os.path\n\n\ndef f():\n"
        "    json.dumps(1)\n    json.loads('1')\n    json.dumps(2)\n    os.path.join('a')\n"
    )
    document = text_graph(text, "py:m.f")
    assert props(document, "py:json")["names"] == ["json.dumps", "json.loads"]
    assert lines(edge(document, "calls", "py:m.f", "py:json")) == [5, 6, 7]
    assert props(document, "py:os") == {
        "group": "stdlib",
        "package": "os",
        "names": ["os.path.join"],
    }


def test_an_edge_is_as_sure_as_its_surest_call(tmp_path: Path) -> None:
    (tmp_path / "h.py").write_text("def g():\n    pass\n")
    (tmp_path / "m.py").write_text("import h\nfrom h import *\n\n\ndef f():\n    g()\n    h.g()\n")
    document = graph(tmp_path, "m.py", symbol="py:m.f")
    found = edge(document, "calls", "py:m.f", "py:h.g")
    assert (found["confidence"], lines(found)) == ("certain", [5, 6])


# --- Unresolved calls (P1-034, P1-072, P1-073) --------------------------------------------------


def test_dict_dispatch_is_a_subscript_call() -> None:
    document = calls("py:shop.orders.dispatch")
    target = "unresolved:py:shop.orders.dispatch/handlers[kind]"
    assert placeholder(document, "py:shop.orders.dispatch") == [
        {
            "label": "handlers[kind]",
            "reasonCode": "subscript-call",
            "args": {},
            "expression": "handlers[kind]",
        }
    ]
    found = edge(document, "calls", "py:shop.orders.dispatch", target)
    assert (found["confidence"], lines(found)) == ("unresolved", [19])
    assert node(document, target)["reason"] == "The target is the result of a subscript."


def test_getattr_is_a_dynamic_call_that_names_getattr() -> None:
    document = calls("py:shop.orders.by_name")
    [found] = placeholder(document, "py:shop.orders.by_name")
    assert found == {
        "label": "getattr(order, name)()",
        "reasonCode": "dynamic-call",
        "args": {"function": "getattr"},
        "expression": "getattr(order, name)()",
    }
    target = "unresolved:py:shop.orders.by_name/getattr(order, name)()"
    assert "getattr" in node(document, target)["reason"]
    assert props(document, "py:shop.orders.by_name")["builtinCalls"] == ["getattr"]


def test_a_parameter_is_a_local_value() -> None:
    document = calls("py:shop.orders.notify")
    [found] = placeholder(document, "py:shop.orders.notify")
    assert (found["reasonCode"], found["args"]) == ("local-value", {"name": "callback"})


def test_a_method_of_an_unknown_receiver_needs_type_resolution() -> None:
    """P1-073: self.session.request is unresolved with a reason."""
    document = calls("py:shop.client.Client._send")
    [found] = placeholder(document, "py:shop.client.Client._send")
    assert found["reasonCode"] == "type-resolution-off"
    assert found["args"] == {"receiver": "self.session", "method": "request"}
    target = "unresolved:py:shop.client.Client._send/self.session.request"
    assert edge(document, "calls", "py:shop.client.Client._send", target)["confidence"] == (
        "unresolved"
    )


def test_a_method_of_a_local_instance_needs_jedi() -> None:
    """P1-070 with useJedi false: 'c = Client(); c.get()' stays unresolved, because steps 1 and 2
    infer no types (D05); test_jedi_support.py has the other half."""
    document = calls("py:shop.orders.status", options={"useJedi": False})
    source = "py:shop.orders.status"
    assert lines(edge(document, "calls", source, "py:shop.client.Client.__init__")) == [31]
    target = "unresolved:py:shop.orders.status/c.get"
    assert lines(edge(document, "calls", source, target)) == [32]
    assert props(document, target)["reasonCode"] == "type-resolution-off"
    assert props(document, target)["args"] == {"receiver": "c", "method": "get"}
    assert not any(edge["target"] == "py:shop.client.Client.get" for edge in document["edges"])


def test_names_that_do_not_resolve_keep_their_reason() -> None:
    document = graph(WS_IMPORTS, "pkg/user.py", symbol="py:pkg.user.main")
    found = {item["label"]: item for item in placeholder(document, "py:pkg.user.main")}
    assert found["loop"]["reasonCode"] == "undefined-name"
    assert found["handler"]["reasonCode"] == "local-value"
    assert found["Engine().run"]["reasonCode"] == "type-resolution-off"


def test_computed_callees_are_local_values() -> None:
    text = (
        "class A:\n    handler = None\n\n\n"
        "def f(make, obj, callback):\n"
        "    make()()\n    obj.factory()()\n    (lambda: 1)()\n    A.handler()\n"
        "    callback(1)\n    callback(2)\n    ', '.join([])\n    b'x'.decode()\n"
    )
    document = text_graph(text, "py:m.f")
    found = {
        item["label"]: (item["reasonCode"], item["args"])
        for item in placeholder(document, "py:m.f")
    }
    assert found == {
        "make()": ("local-value", {"name": "make()"}),
        "make": ("local-value", {"name": "make"}),
        "obj.factory()": ("local-value", {"name": "obj.factory()"}),
        "obj.factory": ("type-resolution-off", {"receiver": "obj", "method": "factory"}),
        "lambda: 1": ("local-value", {"name": "lambda: 1"}),
        "A.handler": ("local-value", {"name": "A.handler"}),
        "callback": ("local-value", {"name": "callback"}),
    }
    assert lines(edge(document, "calls", "py:m.f", "unresolved:py:m.f/callback")) == [9, 10]
    # The methods of literals have a known type and no edge.
    assert len(document["edges"]) == len(found)


# --- Import forms (P1-069) ----------------------------------------------------------------------


def test_every_import_form_gives_certain_edges() -> None:
    document = graph(WS_IMPORTS, "pkg/user.py", symbol="py:pkg.user.main")
    found = callees(document, "py:pkg.user.main")
    certain = {
        "py:pkg.mod.func": [28],  # import pkg.mod as m
        "py:pkg.sub.f": [29, 37],  # from .sub import f as g, and a deferred import pkg.sub
        "py:pkg.x.helper": [30],  # from . import x
        "py:pkg.core.Engine": [31],  # re-exported by pkg, without an __init__
        "py:pkg.core.run": [32],  # from .core import run as start, re-exported
        "py:json": [35],
        "py:os": [36],
        "py:requests": [38],
    }
    for target, where in certain.items():
        assert (found[target]["confidence"], lines(found[target])) == ("certain", where), target
    inferred = {"py:pkg.helpers.fmt": [33], "py:pkg.slow.speedup": [34]}
    for target, where in inferred.items():
        assert (found[target]["confidence"], lines(found[target])) == ("inferred", where), target
    assert node(document, "py:pkg.core.Engine")["kind"] == "class"
    assert props(document, "py:os")["names"] == ["os.path.join"]
    assert props(document, "py:requests")["group"] == "thirdParty"


# --- The specification's example (P1-136 to P1-140, P1-149, P1-150) -----------------------------


def client(member: str, **params: Any) -> GraphDocument:
    return graph(
        PYTHON, "retrying_client.py", files=TOP_LEVEL, symbol=f"{CLIENT}.{member}", **params
    )


def test_the_calls_of_the_retrying_client() -> None:
    init = client("__init__")
    found = edge(init, "calls", f"{CLIENT}.__init__", "py:retrying_client.BaseClient.__init__")
    assert (found["confidence"], lines(found)) == ("certain", [9])  # P1-136, through super()
    document = client("get", hops=2)
    found = edge(document, "calls", f"{CLIENT}.get", f"{CLIENT}._request_with_retry")
    assert (found["confidence"], lines(found)) == ("certain", [20])  # P1-137
    retry = f"{CLIENT}._request_with_retry"
    found = edge(document, "calls", retry, f"{CLIENT}._send")
    assert (found["confidence"], lines(found)) == ("certain", [27])  # P1-138
    found = edge(document, "calls", retry, f"{CLIENT}._log_retry")
    assert (found["confidence"], lines(found)) == ("certain", [29])  # P1-139


def test_call_by_name_has_only_its_dynamic_call() -> None:
    """P1-140."""
    document = client("call_by_name")
    source = f"{CLIENT}.call_by_name"
    [target] = callees(document, source)
    assert target == f"unresolved:{source}/getattr(self, name)()"
    found = edge(document, "calls", source, target)
    assert (found["confidence"], lines(found)) == ("unresolved", [39])
    assert props(document, target)["reasonCode"] == "dynamic-call"
    assert "getattr" in node(document, target)["reason"]
    assert not [item for item in document["edges"] if item["confidence"] == "certain"]


def test_raises_and_catches_edges_of_the_retrying_client() -> None:
    """P1-149, P1-150, and the propagation to the caller."""
    document = client("get", hops=2)
    retry = f"{CLIENT}._request_with_retry"
    caught = edge(document, "catches", retry, "py:builtins.TimeoutError")
    assert (caught["confidence"], lines(caught)) == ("certain", [28])
    raised = edge(document, "raises", retry, "py:builtins.RuntimeError")
    assert (raised["confidence"], lines(raised), edge_props(raised)) == ("certain", [30], None)
    propagated = edge(document, "raises", f"{CLIENT}.get", "py:builtins.RuntimeError")
    assert propagated["confidence"] == "inferred"
    assert edge_props(propagated) == {"via": [retry]}
    assert node(document, "py:builtins.TimeoutError") == {
        "id": "py:builtins.TimeoutError",
        "kind": "external",
        "label": "TimeoutError",
        "props": {"group": "stdlib", "package": "builtins", "symbol": "builtins.TimeoutError"},
    }
    # The exception classes come after the functions.
    kinds = [item["kind"] for item in document["nodes"]]
    assert kinds == ["method", "method", "method", "method", "external", "external"]


def test_the_props_equal_those_of_the_class_anatomy() -> None:
    """Every view carries the same facts of a function (ADR 012), selfUnused aside."""
    document = client("get", hops=2, direction="both")
    anatomy = class_anatomy.analyze(
        {
            "source": {"file": str(PYTHON / "retrying_client.py")},
            "workspace": {"root": str(PYTHON), "files": TOP_LEVEL},
        },
        support.analysis_job("python/classAnatomy"),
    )
    expected = {item["id"]: item for item in anatomy["nodes"]}
    compared = 0
    for item in document["nodes"]:
        if item["kind"] != "method":
            continue
        other = expected[item["id"]]
        other_props = dict(other["props"])
        other_props.pop("selfUnused", None)
        assert props(document, item["id"]) == other_props, item["id"]
        assert (item["range"], item["selectionRange"]) == (
            other["range"],
            other["selectionRange"],
        )
        compared += 1
    assert compared == 4


# --- Exceptions ---------------------------------------------------------------------------------


def chain(function: str, **params: Any) -> GraphDocument:
    return graph(
        PYTHON, "exc_chain.py", files=TOP_LEVEL, symbol=f"py:exc_chain.{function}", **params
    )


def test_handled_raises_and_workspace_exception_classes() -> None:
    document = chain("guarded")
    source = "py:exc_chain.guarded"
    handled = edge(document, "raises", source, "py:exc_chain.RetryError")
    assert edge_props(handled) == {
        "handled": True,
        "via": ["py:exc_chain.load", "py:exc_chain.fetch"],
    }
    assert handled["confidence"] == "inferred"
    escaping = edge(document, "raises", source, VALUE_ERROR)
    assert edge_props(escaping) == {"via": ["py:exc_chain.load", "py:exc_chain.fetch"]}
    caught = edge(document, "catches", source, "py:exc_chain.ChainError")
    assert lines(caught) == [35]
    assert node(document, "py:exc_chain.ChainError")["kind"] == "class"
    assert node(document, "py:exc_chain.RetryError")["label"] == "RetryError"


def test_exception_classes_outside_the_workspace_and_unresolved_ones() -> None:
    external = chain("external_error")
    assert props(external, "py:requests.HTTPError") == {
        "group": "thirdParty",
        "package": "requests",
        "symbol": "requests.HTTPError",
    }
    assert node(external, "py:requests.HTTPError")["label"] == "requests.HTTPError"
    computed = chain("computed")
    source = "py:exc_chain.computed"
    for expression in ("error", "factory()"):
        target = f"unresolved:{source}/{expression}"
        assert props(computed, target)["reasonCode"] == "computed-class"
        assert edge(computed, "raises", source, target)["confidence"] == "certain"
    undefined = chain("undefined")
    target = "unresolved:py:exc_chain.undefined/MissingError"
    assert props(undefined, target)["reasonCode"] == "undefined-name"
    bare = chain("catch_all")
    assert lines(edge(bare, "catches", "py:exc_chain.catch_all", "py:builtins.BaseException")) == [
        57
    ]


def test_a_propagated_unresolved_class_points_at_the_raisers_placeholder() -> None:
    document = graph(
        Path("/w"),
        "m.py",
        files=[],
        symbol="py:m.outer",
        hops=2,
        source={
            "file": "/w/m.py",
            "text": "def inner(make):\n    raise make()\n\ndef outer():\n    inner(None)\n",
        },
    )
    target = "unresolved:py:m.inner/make()"
    assert edge(document, "raises", "py:m.inner", target)["confidence"] == "certain"
    propagated = edge(document, "raises", "py:m.outer", target)
    assert edge_props(propagated) == {"via": ["py:m.inner"]}


# --- Focus, files and limits --------------------------------------------------------------------


def test_the_position_picks_the_innermost_function() -> None:
    document = graph(WS_CALLS, "shop/pricing.py", position={"line": 6, "character": 12})
    assert document["focus"] == TOTAL
    nested = graph(
        Path("/w"),
        "m.py",
        files=[],
        position={"line": 2, "character": 8},
        source={"file": "/w/m.py", "text": "def f():\n    def g():\n        h()\n    g()\n"},
    )
    assert nested["focus"] == "py:m.f.g"
    assert node(nested, "py:m.f.g")["label"] == "f.g"
    # f is not in the graph of g's callees, so g has no parent.
    assert "parent" not in node(nested, "py:m.f.g")


def test_a_node_has_its_parent_when_the_graph_has_the_parent(graph_schema: dict[str, Any]) -> None:
    text = (
        "class Failure(Exception):\n"
        "    def __init__(self, code):\n"
        "        super().__init__(code)\n\n\n"
        "def f():\n"
        "    def g():\n"
        "        raise Failure(1)\n"
        "    g()\n"
    )
    document = valid(text_graph(text, "py:m.f", hops=2), graph_schema)
    assert node(document, "py:m.f.g")["parent"] == "py:m.f"
    # The exception class is in the graph, so the method its raise calls sits in it.
    assert node(document, "py:m.Failure")["kind"] == "class"
    assert node(document, "py:m.Failure.__init__")["parent"] == "py:m.Failure"
    assert "parent" not in node(document, "py:m.f")
    assert "parent" not in node(document, "py:m.Failure")
    assert lines(edge(document, "calls", "py:m.f.g", "py:m.Failure.__init__")) == [7]
    assert lines(edge(document, "raises", "py:m.f.g", "py:m.Failure")) == [7]


def test_a_symbol_inside_a_function_focuses_it() -> None:
    document = graph(
        Path("/w"),
        "m.py",
        files=[],
        symbol="py:m.f.Local",
        source={"file": "/w/m.py", "text": "def f():\n    class Local:\n        pass\n"},
    )
    assert document["focus"] == "py:m.f"
    assert document["diagnostics"] == []


def test_without_a_function_the_graph_is_empty_with_symbol_not_found(
    graph_schema: dict[str, Any],
) -> None:
    document = valid(
        graph(
            WS_CALLS,
            "shop/pricing.py",
            symbol="py:shop.pricing.missing",
            position={"line": 2, "character": 0},
        ),
        graph_schema,
    )
    assert document["nodes"] == []
    assert "focus" not in document
    assert [(d["code"], d["severity"], d.get("args")) for d in document["diagnostics"]] == [
        ("symbol-not-found", "warning", {"symbol": "py:shop.pricing.missing"}),
        ("symbol-not-found", "warning", {}),
    ]
    assert document["diagnostics"][1]["range"]["start"] == {"line": 2, "character": 0}


def test_an_unknown_symbol_leaves_the_decision_to_the_position() -> None:
    document = graph(
        WS_CALLS,
        "shop/pricing.py",
        symbol="py:shop.pricing.gone",
        position={"line": 6, "character": 4},
    )
    assert document["focus"] == TOTAL
    assert [d["code"] for d in document["diagnostics"]] == ["symbol-not-found"]


def test_a_deleted_source_gives_an_empty_graph(graph_schema: dict[str, Any]) -> None:
    document = valid(
        graph(
            Path("/w"),
            "gone.py",
            files=[],
            symbol="py:gone.f",
            source={"file": "/w/gone.py", "text": None},
        ),
        graph_schema,
    )
    assert (document["nodes"], document["edges"], document["diagnostics"]) == ([], [], [])


def test_the_text_of_the_source_takes_precedence(graph_schema: dict[str, Any]) -> None:
    path = WS_CALLS / "shop" / "pricing.py"
    text = path.read_text(encoding="utf-8").replace(
        "    return item.price\n", "    return item.price + subtotal([])\n"
    )
    document = valid(
        calls(PRICE, source={"file": str(path), "text": text}),
        graph_schema,
    )
    assert SUBTOTAL in callees(document, PRICE)


def test_a_syntax_error_in_the_source_is_a_diagnostic(graph_schema: dict[str, Any]) -> None:
    document = valid(
        graph(
            Path("/w"),
            "m.py",
            files=[],
            symbol="py:m.f",
            source={"file": "/w/m.py", "text": "def f(:\n"},
        ),
        graph_schema,
    )
    # The file's own problem says why nothing is focused (as in the control flow): no
    # symbol-not-found beside it, which would claim the symbol is missing (P1-025).
    assert [d["code"] for d in document["diagnostics"]] == ["syntax-error"]
    at = valid(
        graph(
            Path("/w"),
            "m.py",
            files=[],
            position={"line": 0, "character": 4},
            source={"file": "/w/m.py", "text": "def f(:\n"},
        ),
        graph_schema,
    )
    assert [d["code"] for d in at["diagnostics"]] == ["syntax-error"]


@pytest.mark.skipif(sys.version_info >= (3, 12), reason="type aliases parse from Python 3.12 on")
def test_newer_syntax_in_the_source_is_its_only_diagnostic() -> None:
    text = "type Alias = int\n\n\ndef f():\n    return 1\n"
    for request in ({"symbol": "py:m.f"}, {"position": {"line": 4, "character": 4}}):
        document = graph(
            Path("/w"), "m.py", files=[], source={"file": "/w/m.py", "text": text}, **request
        )
        assert [d["code"] for d in document["diagnostics"]] == ["newer-syntax"]


def test_files_without_a_text_that_the_graph_needs_are_diagnostics(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    """A module whose names the graph resolves and a file that the incoming search cannot look
    into report their file-too-large with Diagnostic.file, once per file and sorted by path: a
    file above the limit with its size on disk, a withheld document with the host's size."""
    big, dirty, app = tmp_path / "big.py", tmp_path / "dirty.py", tmp_path / "app.py"
    big.write_bytes(b"#" * (MAX_FILE_BYTES + 1))
    dirty.write_text("from app import main\n\n\ndef other():\n    main()\n", encoding="utf-8")
    app.write_text(
        "from big import helper\nfrom dirty import other\n\n\ndef main():\n    helper()\n"
        "    other()\n\n\ndef lonely():\n    pass\n",
        encoding="utf-8",
    )
    workspace = {
        "root": str(tmp_path),
        "files": files_of(tmp_path),
        "withheld": [{"file": str(dirty), "size": MAX_FILE_BYTES + 5}],
    }

    def problems(symbol: str, direction: str) -> list[tuple[Any, ...]]:
        document = valid(
            graph(tmp_path, "app.py", symbol=symbol, direction=direction, workspace=workspace),
            graph_schema,
        )
        return [(d["code"], d.get("file"), d.get("args")) for d in document["diagnostics"]]

    expected = [
        ("file-too-large", str(big), {"size": MAX_FILE_BYTES + 1, "limit": MAX_FILE_BYTES}),
        ("file-too-large", str(dirty), {"size": MAX_FILE_BYTES + 5, "limit": MAX_FILE_BYTES}),
    ]
    # The imports of main's callees, the callers in both files, and both together.
    assert problems("py:app.main", "outgoing") == expected
    assert problems("py:app.lonely", "incoming") == expected
    assert problems("py:app.main", "both") == expected
    outgoing = graph(tmp_path, "app.py", symbol="py:app.main", workspace=workspace)
    assert [found["reasonCode"] for found in placeholder(outgoing, "py:app.main")] == [
        "module-unavailable",
        "module-unavailable",
    ]
    # A file without a text that the graph does not need stays quiet; the source's own problem
    # is a source diagnostic, once.
    assert problems("py:app.lonely", "outgoing") == []
    own = graph(tmp_path, "big.py", direction="incoming", workspace=workspace)
    assert [(d["code"], d.get("file")) for d in own["diagnostics"]] == [
        ("file-too-large", str(big))
    ]


def test_a_duplicate_definition_names_its_node_only_when_the_graph_has_it() -> None:
    text = "def f():\n    g()\n\n\ndef f():\n    g()\n\n\ndef g():\n    pass\n"
    outgoing = text_graph(text, "py:m.f")
    assert ids(outgoing) == {"py:m.f", "py:m.g"}
    assert [d.get("nodeId") for d in outgoing["diagnostics"]] == [None]
    incoming = text_graph(text, "py:m.g", direction="incoming")
    assert ids(incoming) == {"py:m.g", "py:m.f", "py:m.f#1"}
    assert [d.get("nodeId") for d in incoming["diagnostics"]] == ["py:m.f#1"]


def test_functions_of_files_that_imports_cannot_reach_keep_ids_of_their_own(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    """shop.py next to shop/__init__.py: imports reach the package, so the module's nodes get
    the suffix ~<path>, and the focus may name it."""
    (tmp_path / "shop").mkdir()
    (tmp_path / "shop" / "__init__.py").write_text("def helper():\n    return 1\n")
    (tmp_path / "shop.py").write_text("import shop\n\ndef helper():\n    return shop.helper()\n")
    document = valid(graph(tmp_path, "shop.py", symbol="py:shop.helper"), graph_schema)
    assert document["focus"] == "py:shop.helper~shop.py"
    assert ids(document) == {"py:shop.helper~shop.py", "py:shop.helper"}
    assert lines(edge(document, "calls", "py:shop.helper~shop.py", "py:shop.helper")) == [3]
    again = graph(tmp_path, "shop.py", symbol="py:shop.helper~shop.py", direction="both")
    assert again["focus"] == "py:shop.helper~shop.py"
    package = graph(tmp_path, "shop/__init__.py", symbol="py:shop.helper", direction="incoming")
    assert package["focus"] == "py:shop.helper"
    assert lines(edge(package, "calls", "py:shop.helper~shop.py", "py:shop.helper")) == [3]


def test_files_that_share_a_module_name_keep_their_own_names(tmp_path: Path) -> None:
    """The resolver keys module-level names by file: an importer of the package resolves first,
    and the unreachable shop.py still calls its own helper."""
    (tmp_path / "shop").mkdir()
    (tmp_path / "shop" / "__init__.py").write_text("def helper():\n    return 2\n")
    (tmp_path / "shop.py").write_text(
        "def helper():\n    return 1\n\n\ndef run():\n    return helper()\n"
    )
    (tmp_path / "app.py").write_text("import shop\n\n\ndef main():\n    return shop.helper()\n")
    package = graph(tmp_path, "shop/__init__.py", symbol="py:shop.helper", direction="incoming")
    assert ids(package) == {"py:shop.helper", "py:app.main"}
    module = graph(tmp_path, "shop.py", symbol="py:shop.helper~shop.py", direction="incoming")
    assert ids(module) == {"py:shop.helper~shop.py", "py:shop.run~shop.py"}
    assert lines(edge(module, "calls", "py:shop.run~shop.py", "py:shop.helper~shop.py")) == [5]


def test_every_view_uses_or_accepts_the_suffix(tmp_path: Path) -> None:
    """shop.py next to shop/ subclasses the package's Cart: the class anatomy keeps both classes
    apart with the call graph's ids, and every view accepts the call graph's id as symbol."""
    (tmp_path / "shop").mkdir()
    (tmp_path / "shop" / "__init__.py").write_text(
        "class Cart:\n    def __init__(self):\n        self.items = []\n\n"
        "    def total(self):\n        return len(self.items)\n"
    )
    (tmp_path / "shop.py").write_text(
        "from shop import Cart as RealCart\n\n\nclass Cart(RealCart):\n"
        "    def total(self):\n        self.items = []\n        return super().total() + helper()\n"
        "\n\ndef helper():\n    return 1\n"
    )
    workspace: Any = {"root": str(tmp_path), "files": files_of(tmp_path)}
    source: Any = {"file": str(tmp_path / "shop.py")}
    anatomy = class_anatomy.analyze(
        {"source": source, "workspace": workspace, "symbol": "py:shop.Cart~shop.py"},
        support.analysis_job("python/classAnatomy"),
    )
    node_ids = [item["id"] for item in anatomy["nodes"]]
    assert len(node_ids) == len(set(node_ids))
    assert anatomy["focus"] == "py:shop.Cart~shop.py"
    assert {"py:shop.Cart~shop.py", "py:shop.Cart", "py:shop.Cart.items~shop.py"} <= set(node_ids)
    assert props(anatomy, "py:shop.Cart~shop.py")["mro"] == [
        "py:shop.Cart~shop.py",
        "py:shop.Cart",
        "py:builtins.object",
    ]
    assert props(anatomy, "py:shop.Cart")["context"] is True
    assert edge(anatomy, "inherits", "py:shop.Cart~shop.py", "py:shop.Cart")
    assert edge(anatomy, "overrides", "py:shop.Cart.total~shop.py", "py:shop.Cart.total")
    assert edge(anatomy, "calls", "py:shop.Cart.total~shop.py", "py:shop.Cart.total")
    assert all(item["source"] != item["target"] for item in anatomy["edges"])
    # The same ids in the call graph, and the call graph's ids as symbols of the other views.
    calls = graph(tmp_path, "shop.py", symbol="py:shop.Cart.total~shop.py")
    assert calls["focus"] == "py:shop.Cart.total~shop.py"
    assert {"py:shop.Cart.total~shop.py", "py:shop.helper~shop.py"} <= ids(calls)
    focused = class_anatomy.analyze(
        {"source": source, "workspace": workspace, "symbol": "py:shop.Cart.total~shop.py"},
        support.analysis_job("python/classAnatomy"),
    )
    assert focused["focus"] == "py:shop.Cart.total~shop.py"
    plain = class_anatomy.analyze(
        {"source": source, "workspace": workspace, "symbol": "py:shop.Cart.total"},
        support.analysis_job("python/classAnatomy"),
    )
    assert plain["focus"] == "py:shop.Cart.total~shop.py"
    flow = control_flow.analyze(
        {
            "source": source,
            "workspace": {"root": str(tmp_path)},
            "symbol": "py:shop.helper~shop.py",
        },
        support.analysis_job("python/controlFlow"),
    )
    assert flow["diagnostics"] == []
    assert flow["focus"] == "py:shop.helper@entry"


def test_a_deleted_file_has_an_empty_graph_in_every_view(tmp_path: Path) -> None:
    (tmp_path / "m.py").write_text("def f():\n    return 1\n")
    source: Any = {"file": str(tmp_path / "m.py"), "text": None}
    workspace: Any = {"root": str(tmp_path), "files": [str(tmp_path / "m.py")]}
    documents = [
        graph(tmp_path, "m.py", source=source, symbol="py:m.f"),
        class_anatomy.analyze(
            {"source": source, "workspace": workspace, "symbol": "py:m.f"},
            support.analysis_job("python/classAnatomy"),
        ),
        control_flow.analyze(
            {"source": source, "workspace": {"root": str(tmp_path)}, "symbol": "py:m.f"},
            support.analysis_job("python/controlFlow"),
        ),
    ]
    assert [(d["nodes"], d["diagnostics"]) for d in documents] == [([], [])] * 3


def test_only_the_suffix_of_the_source_file_names_its_functions(tmp_path: Path) -> None:
    (tmp_path / "shop").mkdir()
    (tmp_path / "shop" / "__init__.py").write_text("def helper():\n    return 1\n")
    (tmp_path / "shop.py").write_text("def helper():\n    return 2\n\n\ndef helper():\n    pass\n")
    other = graph(tmp_path, "shop.py", symbol="py:shop.helper~other.py")
    assert "focus" not in other
    assert [d["code"] for d in other["diagnostics"]] == [
        "duplicate-definition",
        "symbol-not-found",
    ]
    # The duplicate definition names its node with the suffix when the graph has it.
    shadowed = graph(tmp_path, "shop.py", symbol="py:shop.helper#1~shop.py")
    assert shadowed["focus"] == "py:shop.helper#1~shop.py"
    assert [d.get("nodeId") for d in shadowed["diagnostics"]] == ["py:shop.helper#1~shop.py"]
    package = graph(tmp_path, "shop/__init__.py", symbol="py:shop.helper~shop.py")
    assert "focus" not in package


def test_the_suffix_is_the_path_relative_to_the_folder(monkeypatch: pytest.MonkeyPatch) -> None:
    assert modules.relative_path(str(Path("/w", "a", "b.py")), "/w") == "a/b.py"
    assert modules.relative_path("/w/b.py", None) == "/w/b.py"

    def other_drive(path: str, start: str) -> str:
        raise ValueError(path, start)

    monkeypatch.setattr(os.path, "relpath", other_drive)
    assert modules.relative_path("/w/b.py", "/w") == "/w/b.py"


def test_the_graph_is_cut_at_the_cap(graph_schema: dict[str, Any]) -> None:
    count = 520
    text = "def hub():\n" + "".join(f"    f{i}()\n" for i in range(count))
    text += "".join(f"def f{i}():\n    pass\n" for i in range(count))
    document = valid(
        graph(
            Path("/w"),
            "m.py",
            files=[],
            symbol="py:m.hub",
            source={"file": "/w/m.py", "text": text},
            options={"useJedi": False, "maxNodes": 50},
        ),
        graph_schema,
    )
    assert len(document["nodes"]) == 500
    assert document["nodes"][0]["id"] == document["focus"] == "py:m.hub"
    assert document["meta"]["truncated"] is True
    assert document["diagnostics"][-1]["code"] == "graph-truncated"
    assert len(document["edges"]) == 499


def test_the_chain_cap(graph_schema: dict[str, Any]) -> None:
    """The webview lays a call graph out flat, and ELK overflows its stack on a chain of about
    3,550 boxes, so the engine cuts it at 3,000 nodes, also where 10 x maxNodes allows more
    (owner decision of 2026-12-04, ADR 018)."""
    count = 3100
    text = "def hub():\n" + "".join(f"    f{i}()\n" for i in range(count))
    text += "".join(f"def f{i}():\n    pass\n" for i in range(count))
    document = valid(
        text_graph(text, "py:m.hub", options={"useJedi": False, "maxNodes": 1000}), graph_schema
    )
    assert len(document["nodes"]) == MAX_CHAIN_VIEW_NODES == 3000
    assert document["nodes"][0]["id"] == document["focus"] == "py:m.hub"
    assert document["meta"]["truncated"] is True
    truncated = {
        "severity": "warning",
        "code": "graph-truncated",
        "message": "The graph was cut off at 3000 nodes.",
        "args": {"limit": 3000},
    }
    assert document["diagnostics"][-1] == truncated
    assert len(document["edges"]) == 2999
    # The largest maxNodes and the default give the same cap (not validated again: slow).
    for options in ({"useJedi": False, "maxNodes": 5000}, {"useJedi": False}):
        other = text_graph(text, "py:m.hub", options=options)
        assert len(other["nodes"]) == 3000
        assert other["diagnostics"][-1] == truncated


def test_a_long_inheritance_chain_needs_no_recursion() -> None:
    """The MRO is linearized along an explicit stack: a class at the end of a chain of 1,000
    classes in another file exceeds Python's recursion limit when the linearization recurses."""
    count = 1000
    chain = "class C0:\n    def m0(self):\n        return 0\n"
    chain += "".join(f"class C{i}(C{i - 1}):\n    pass\n" for i in range(1, count))
    top = f"from b import C{count - 1}\n\n\nclass Top(C{count - 1}):\n    def run(self):\n"
    top += "        return self.m0()\n"
    workspace: Any = {
        "root": "/w",
        "files": ["/w/a.py", "/w/b.py"],
        "overlays": [{"file": "/w/b.py", "text": chain}],
    }
    source: Any = {"file": "/w/a.py", "text": top}
    document = graph(Path("/w"), "a.py", symbol="py:a.Top.run", source=source, workspace=workspace)
    assert edge(document, "calls", "py:a.Top.run", "py:b.C0.m0")["confidence"] == "certain"
    anatomy = class_anatomy.analyze(
        {"source": source, "workspace": workspace}, support.analysis_job("python/classAnatomy")
    )
    (cls,) = [node for node in anatomy["nodes"] if node["id"] == "py:a.Top"]
    # The MRO of 1,002 classes is listed up to MAX_MRO.
    mro = cls["props"]["mro"]  # type: ignore[typeddict-item]
    assert len(mro) == class_anatomy.MAX_MRO
    assert mro[:3] == ["py:a.Top", f"py:b.C{count - 1}", f"py:b.C{count - 2}"]
    assert "mro-conflict" not in [d["code"] for d in anatomy["diagnostics"]]


def test_the_callers_stop_at_the_cap(graph_schema: dict[str, Any]) -> None:
    count = 520
    text = "def target():\n    pass\n" + "".join(
        f"def f{i}():\n    target()\n" for i in range(count)
    )
    document = valid(
        text_graph(text, "py:m.target", direction="incoming", options={"maxNodes": 50}),
        graph_schema,
    )
    assert len(document["nodes"]) == 500
    assert document["meta"]["truncated"] is True
    assert document["nodes"][0]["id"] == "py:m.target"


def test_a_cancelled_request_stops() -> None:
    token = CancelToken()
    token.cancel()
    job = Job(RequestContext(1, "python/callGraph", token), Session(support.AnalysisSettings()))
    with pytest.raises(RequestCancelledError):
        calls(TOTAL, direction="incoming", job=job)


def test_callers_come_from_the_index_and_missing_summaries_are_built(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    files = files_of(root)
    for path in files:
        os.utime(path, ns=(1_600_000_000 * 10**9,) * 2)
    session = Session(support.AnalysisSettings())

    def job() -> Job:
        return Job(RequestContext(1, "python/callGraph", CancelToken()), session)

    first = graph(root, "shop/pricing.py", symbol=TOTAL, direction="incoming", job=job())
    assert ids(first, *CALL_KINDS) == {TOTAL, PLACE, REPORT}
    assert (session.index.stats.parsed, session.index.stats.reused) == (len(files), 0)
    reads = session.sources.stats.reads
    second = graph(root, "shop/pricing.py", symbol=TOTAL, direction="incoming", job=job())
    assert second == first | {"meta": second["meta"]}
    assert (session.index.stats.parsed, session.index.stats.reused) == (len(files), len(files))
    assert session.sources.stats.reads == reads


def test_the_snapshot_of_place_order(snapshot: support.Snapshot) -> None:
    snapshot("place_order_both_2", calls(PLACE, hops=2, direction="both"))


def test_the_snapshot_of_the_retrying_client(snapshot: support.Snapshot) -> None:
    """P1-133: get, k=2, useJedi false."""
    snapshot("retrying_client_get_both_2", client("get", hops=2, direction="both"))
