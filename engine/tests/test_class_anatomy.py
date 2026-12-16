"""python/classAnatomy (P1-047, P1-052 to P1-066, P1-084 to P1-087, P1-134 to P1-152, P1-156,
ADR 013, ADR 014).

The fixture retrying_client.py is the specification's example; anatomy_cases.py and
anatomy_bases.py hold the other cases. Lines are zero-based, as in the facts.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Final

import pytest
import support

from hearback_engine import validation
from hearback_engine.graph import Edge, GraphDocument, Node
from hearback_engine.python_analysis import class_anatomy, modules, source, symbols
from hearback_engine.rpc import CancelToken, RequestCancelledError
from hearback_engine.workspace import MAX_FILE_BYTES

PYTHON = support.FIXTURES_DIR / "python"
# The top-level fixtures only: the folders below hold syntax that older versions reject.
FILES = sorted(str(path) for path in PYTHON.glob("*.py"))
CLIENT = "py:retrying_client.RetryingClient"
BASE = "py:retrying_client.BaseClient"
CASES = "py:anatomy_cases"


def anatomy(source: dict[str, Any] | str, **params: Any) -> GraphDocument:
    if isinstance(source, str):
        source = {"file": str(PYTHON / f"{source}.py")}
    request: Any = {"source": source, "workspace": {"root": str(PYTHON), "files": FILES}}
    request.update(params)
    return class_anatomy.analyze(request, support.analysis_job("python/classAnatomy"))


@pytest.fixture(scope="module")
def client() -> GraphDocument:
    return anatomy("retrying_client", position={"line": 17, "character": 8})


@pytest.fixture(scope="module")
def cases() -> GraphDocument:
    return anatomy("anatomy_cases")


def node(document: GraphDocument, node_id: str) -> Node:
    found = [item for item in document["nodes"] if item["id"] == node_id]
    assert len(found) == 1, (node_id, [item["id"] for item in document["nodes"]])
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
    assert len(found) == 1, (kind, source, target)
    return found[0]


def edges(document: GraphDocument, kind: str, source: str) -> list[Edge]:
    return [item for item in document["edges"] if (item["kind"], item["source"]) == (kind, source)]


def lines(item: Edge) -> list[int]:
    return [where["start"]["line"] for where in item.get("evidence", [])]


def codes(document: GraphDocument) -> list[tuple[str, str | None]]:
    return [(d["code"], d.get("nodeId")) for d in document["diagnostics"]]


# --- Snapshots ----------------------------------------------------------------------------------


def test_the_retrying_client_snapshot(client: GraphDocument, snapshot: support.Snapshot) -> None:
    assert client["focus"] == f"{CLIENT}.get"
    snapshot("retrying_client", client)


def test_the_anatomy_cases_snapshot(snapshot: support.Snapshot) -> None:
    document = anatomy("anatomy_cases", symbol=f"{CASES}.Store.add")
    assert document["focus"] == f"{CASES}.Store.add"
    snapshot("anatomy_cases", document)


# --- The fixture's facts ------------------------------------------------------------------------


def test_a_long_attribute_chain_takes_linear_work() -> None:
    """Resolving every prefix of ``a.b.b...`` took 12 s for 4,000 parts, without a checkpoint;
    chains of more than MAX_DOTTED_PARTS parts are no dotted names."""
    text = "class A:\n    def m(self, a):\n        self.x = a" + ".b" * 8_000 + "\n"
    started = time.perf_counter()
    document = anatomy({"file": "/w/chain.py", "text": text}, workspace={"root": "/w", "files": []})
    assert time.perf_counter() - started < 10  # a minute before; a quarter second on a laptop
    assert edge(document, "writes", "py:chain.A.m", "py:chain.A.x")


def test_p1_134_inherits(client: GraphDocument) -> None:
    found = edge(client, "inherits", CLIENT, BASE)
    assert (found["confidence"], lines(found)) == ("certain", [5])


def test_p1_135_overrides(client: GraphDocument) -> None:
    found = edge(client, "overrides", f"{CLIENT}.__init__", f"{BASE}.__init__")
    assert found["confidence"] == "certain"


@pytest.mark.parametrize(
    ("source", "target", "line"),
    [
        (f"{CLIENT}.__init__", f"{BASE}.__init__", 9),  # P1-136, through super()
        (f"{CLIENT}.get", f"{CLIENT}._request_with_retry", 20),  # P1-137
        (f"{CLIENT}._request_with_retry", f"{CLIENT}._send", 27),  # P1-138
        (f"{CLIENT}._request_with_retry", f"{CLIENT}._log_retry", 29),  # P1-139
    ],
)
def test_p1_136_to_139_calls(client: GraphDocument, source: str, target: str, line: int) -> None:
    found = edge(client, "calls", source, target)
    assert (found["confidence"], lines(found)) == ("certain", [line])


def test_p1_140_the_dynamic_call(client: GraphDocument) -> None:
    source = f"{CLIENT}.call_by_name"
    (found,) = edges(client, "calls", source)
    placeholder = node(client, found["target"])
    assert placeholder["kind"] == "unresolved"
    assert "getattr" in placeholder["reason"]
    assert props(client, found["target"]) == {
        "reasonCode": "dynamic-call",
        "args": {"function": "getattr"},
        "expression": "getattr(self, name)()",
    }
    assert (found["confidence"], lines(found)) == ("unresolved", [39])
    assert found["target"] == f"unresolved:{source}/getattr(self, name)()"
    assert props(client, source)["dynamicSelfAccess"] is True


@pytest.mark.parametrize(
    ("kind", "source", "target", "evidence"),
    [
        ("writes", "__init__", f"{CLIENT}._timeout", [10]),  # P1-141
        ("writes", "__init__", f"{CLIENT}._cache", [11]),  # P1-142
        ("reads", "get", f"{CLIENT}._cache", [18, 19]),  # P1-143
        ("mutates", "get", f"{CLIENT}._cache", [21]),  # P1-144
        ("reads", "timeout", f"{CLIENT}._timeout", [15]),  # P1-145
        ("reads", "_send", f"{CLIENT}._timeout", [33]),  # P1-146
        ("reads", "_send", f"{BASE}.session", [33]),  # P1-147
        ("reads", "_request_with_retry", f"{CLIENT}.max_retries", [25]),  # P1-148
    ],
)
def test_p1_141_to_148_state_edges(
    client: GraphDocument, kind: str, source: str, target: str, evidence: list[int]
) -> None:
    found = edge(client, kind, f"{CLIENT}.{source}", target)
    assert (found["confidence"], lines(found)) == ("certain", evidence)


def test_the_mutation_and_the_property_without_writes(client: GraphDocument) -> None:
    mutation = edge(client, "mutates", f"{CLIENT}.get", f"{CLIENT}._cache")
    assert dict(mutation.get("props", {})) == {"mutation": "subscript"}
    assert edges(client, "writes", f"{CLIENT}.timeout") == []
    session = props(client, f"{BASE}.session")
    assert session["assignments"][0]["range"]["start"]["line"] == 2


def test_p1_156_self_unused(client: GraphDocument) -> None:
    unused = [
        item["id"]
        for item in client["nodes"]
        if item["kind"] == "method" and props(client, item["id"]).get("selfUnused")
    ]
    assert unused == [f"{CLIENT}._log_retry"]
    (diagnostic,) = [d for d in client["diagnostics"] if d["code"] == "self-unused"]
    assert diagnostic["nodeId"] == f"{CLIENT}._log_retry"
    assert diagnostic["args"] == {"method": "_log_retry"}
    assert diagnostic["message"] == "_log_retry does not use self."
    assert diagnostic["range"]["start"] == {"line": 35, "character": 8}


# --- Side effects and exceptions (P1-084 to P1-087, P1-149 to P1-152, ADR 014) -----------------


def infos(found: list[Any]) -> list[tuple[str, str, list[int]]]:
    """(type or rule, confidence, lines of the evidence)."""
    return [(item.get("rule", item.get("type")), item["confidence"], lines(item)) for item in found]


def test_p1_149_and_150_catches_and_raises(client: GraphDocument) -> None:
    retry = props(client, f"{CLIENT}._request_with_retry")
    assert infos(retry["catches"]) == [("TimeoutError", "certain", [28])]
    assert infos(retry["raises"]) == [("RuntimeError", "certain", [30])]
    assert retry["raises"][0]["target"] == "py:builtins.RuntimeError"


def test_p1_087_a_propagated_exception(client: GraphDocument) -> None:
    get = props(client, f"{CLIENT}.get")
    assert infos(get["raises"]) == [("RuntimeError", "inferred", [20])]
    assert get["raises"][0]["via"] == [f"{CLIENT}._request_with_retry"]
    assert get["catches"] == []


def test_p1_151_and_152_side_effects(client: GraphDocument) -> None:
    (printed,) = props(client, f"{CLIENT}._log_retry")["sideEffects"]
    assert (printed["category"], printed["detail"]) == ("output", "print")
    assert infos([printed]) == [("output.print", "certain", [36])]
    (sent,) = props(client, f"{CLIENT}._send")["sideEffects"]
    assert (sent["category"], sent["detail"]) == ("network", "self.session.request")
    assert infos([sent]) == [("network.request-methods", "inferred", [33])]


def test_every_function_carries_its_effects(client: GraphDocument, cases: GraphDocument) -> None:
    complete = {
        item["id"]: props(client, item["id"])["sideEffectsComplete"]
        for item in client["nodes"]
        if item["kind"] in ("method", "function")
    }
    # self.session.request and getattr(self, name)() may call anything; so may their callers.
    assert complete == {
        f"{BASE}.__init__": True,
        f"{CLIENT}.__init__": True,
        f"{CLIENT}.get": False,
        f"{CLIENT}._request_with_retry": False,
        f"{CLIENT}._send": False,
        f"{CLIENT}._log_retry": True,
        f"{CLIENT}.call_by_name": False,
    }
    # Properties have accessors instead; context cards carry the facts as well.
    assert "sideEffects" not in props(client, f"{CLIENT}.timeout")
    ready = props(cases, "py:anatomy_bases.Plugin.ready")
    assert (ready["sideEffects"], ready["raises"], ready["sideEffectsComplete"]) == ([], [], True)
    nested = [item["id"] for item in cases["nodes"] if item["kind"] == "function"]
    assert nested
    assert all("raises" in props(cases, node_id) for node_id in nested)


RULES: Final = {
    "version": 1,
    "rules": [
        {
            "id": "team.retry-log",
            "category": "logging",
            "description": "Logs a retry.",
            "calls": ["builtins.print"],
        }
    ],
    "disable": ["output.print", "network.request-methods"],
}


def test_p1_084_a_rules_file_from_the_request() -> None:
    rules = {"path": "/w/hearback-rules.json", "text": json.dumps(RULES)}
    document = anatomy("retrying_client", options={"sideEffectRules": rules})
    (logged,) = props(document, f"{CLIENT}._log_retry")["sideEffects"]
    assert (logged["rule"], logged["category"], logged["description"]) == (
        "team.retry-log",
        "logging",
        "Logs a retry.",
    )
    assert props(document, f"{CLIENT}._send")["sideEffects"] == []
    assert "rules-file-invalid" not in [code for code, _ in codes(document)]


def test_p1_086_an_invalid_rules_file(graph_schema: dict[str, Any]) -> None:
    rules = {"path": "/w/hearback-rules.json", "text": '{"version": 1, "rules": [}'}
    document = anatomy("retrying_client", options={"sideEffectRules": rules})
    (diagnostic,) = [d for d in document["diagnostics"] if d["code"] == "rules-file-invalid"]
    assert diagnostic["severity"] == "warning"
    assert "nodeId" not in diagnostic
    assert diagnostic["args"] == {
        "path": "/w/hearback-rules.json",
        "detail": "Line 1, column 26: Expecting value.",
        "reason": "invalidJson",
    }
    assert diagnostic["message"] == (
        "The side-effect rules file /w/hearback-rules.json cannot be used: Line 1, column 26: "
        "Expecting value. The built-in rules still apply."
    )
    # The built-in rules apply.
    (printed,) = props(document, f"{CLIENT}._log_retry")["sideEffects"]
    assert printed["rule"] == "output.print"
    support.assert_valid(graph_schema, None, document)


# --- The cards (P1-052 to P1-058) ---------------------------------------------------------------


def test_p1_052_bases_and_decorators(client: GraphDocument, cases: GraphDocument) -> None:
    assert props(client, CLIENT)["bases"] == ["BaseClient"]
    assert props(cases, f"{CASES}.Point")["decorators"] == ["dataclass(frozen=True)"]
    assert props(cases, f"{CASES}.Shape")["bases"] == ["abc.ABC"]


def test_p1_053_class_attributes(client: GraphDocument, cases: GraphDocument) -> None:
    assert props(client, f"{CLIENT}.max_retries") == {
        "scope": "class",
        "annotation": "int",
        "default": "3",
        "assignments": [
            {
                "range": {
                    "file": str(PYTHON / "retrying_client.py"),
                    "start": {"line": 6, "character": 4},
                    "end": {"line": 6, "character": 24},
                }
            }
        ],
        "owner": CLIENT,
    }
    point = {name: props(cases, f"{CASES}.Point.{name}") for name in ("x", "y", "registry")}
    assert [point[name]["scope"] for name in ("x", "y", "registry")] == [
        "instance",
        "class",
        "class",
    ]
    assert point["x"]["assignments"] == []
    assert point["x"]["outsideInit"] is False


def test_p1_054_instance_attributes(client: GraphDocument, cases: GraphDocument) -> None:
    for name, line in (("_timeout", 10), ("_cache", 11)):
        found = props(client, f"{CLIENT}.{name}")
        assert found["scope"] == "instance"
        assert found["outsideInit"] is False
        assert [a["range"]["start"]["line"] for a in found["assignments"]] == [line]
        assert found["assignments"][0]["method"] == f"{CLIENT}.__init__"
    cache = node(client, f"{CLIENT}._cache")
    assert cache["selectionRange"]["start"] == {"line": 11, "character": 13}
    assert props(client, f"{CLIENT}._cache")["annotation"] == "dict[str, bytes]"
    late = props(cases, f"{CASES}.Session.late")
    assert late["outsideInit"] is True
    assert props(cases, f"{CASES}.Session.buffer")["outsideInit"] is False  # set in _reset
    outside = [d for d in cases["diagnostics"] if d["code"] == "attribute-outside-init"]
    assert [(d["nodeId"], d["args"]) for d in outside] == [
        (f"{CASES}.Session.late", {"attribute": "late", "method": "open"})
    ]
    assert outside[0]["severity"] == "information"


def test_p1_055_inherited_attributes(client: GraphDocument) -> None:
    session = props(client, f"{BASE}.session")
    assert session["owner"] == BASE
    assert node(client, f"{BASE}.session")["parent"] == BASE
    assert BASE in props(client, CLIENT)["mro"]
    assert f"{BASE}.session" in props(client, CLIENT)["matrix"]["columns"]


def test_p1_056_accessors(client: GraphDocument, cases: GraphDocument) -> None:
    timeout = props(client, f"{CLIENT}.timeout")["accessors"]
    assert [(a["kind"], a["signature"]) for a in timeout] == [("get", "(self) -> float")]
    celsius = props(cases, f"{CASES}.Temperature.celsius")["accessors"]
    assert [a["kind"] for a in celsius] == ["get", "set", "delete"]
    assert celsius[1]["signature"] == "(self, value: float) -> None"
    assert [a["range"]["start"]["line"] for a in celsius] == [23, 27, 31]
    warm = edge(cases, "calls", f"{CASES}.Temperature.warm", f"{CASES}.Temperature.celsius")
    assert lines(warm) == [36, 36]


def test_p1_057_method_groups(client: GraphDocument, cases: GraphDocument) -> None:
    groups = {
        item["label"]: props(client, item["id"]).get("group", item["kind"])
        for item in client["nodes"]
        if item.get("parent") == CLIENT and item["kind"] in ("method", "property")
    }
    assert groups == {
        "__init__": "dunder",
        "timeout": "property",
        "get": "public",
        "_request_with_retry": "private",
        "_send": "private",
        "_log_retry": "private",
        "call_by_name": "public",
    }
    shape = {
        name: (
            props(cases, f"{CASES}.Shape.{name}")["group"],
            props(cases, f"{CASES}.Shape.{name}")["methodKind"],
        )
        for name in ("area", "unit", "create", "describe")
    }
    assert shape == {
        "area": ("abstract", "instance"),
        "unit": ("static", "static"),
        "create": ("class", "class"),
        "describe": ("public", "instance"),
    }
    assert props(cases, f"{CASES}.Shape.area")["abstract"] is True


def test_p1_058_signatures_and_async(client: GraphDocument, cases: GraphDocument) -> None:
    send = props(client, f"{CLIENT}._send")
    assert send["signature"] == "(self, method: str, url: str) -> bytes"
    assert send["async"] is False
    assert send["parameters"] == [
        {"name": "self", "kind": "positionalOrKeyword"},
        {"name": "method", "kind": "positionalOrKeyword", "annotation": "str"},
        {"name": "url", "kind": "positionalOrKeyword", "annotation": "str"},
    ]
    assert props(cases, f"{CASES}.Fetcher.fetch")["async"] is True
    describe = props(cases, f"{CASES}.Shape.describe")
    assert describe["signature"] == (
        '(self, prefix="shape", /, *rest, verbose: bool = False, **extra) -> str'
    )
    assert [p["kind"] for p in describe["parameters"]] == [
        "positionalOnly",
        "positionalOnly",
        "varPositional",
        "keywordOnly",
        "varKeyword",
    ]
    parse = props(cases, f"{CASES}.Parser.parse")
    assert parse["overloads"] == ["(self, text: str) -> str", "(self, text: bytes) -> bytes"]
    assert parse["signature"] == "(self, text)"


def test_metrics_and_builtin_calls(client: GraphDocument) -> None:
    get = props(client, f"{CLIENT}.get")
    assert get["metrics"] == {"complexity": 2, "nesting": 1, "lines": 6, "sloc": 6, "parameters": 1}
    retry = props(client, f"{CLIENT}._request_with_retry")
    assert (retry["metrics"]["complexity"], retry["metrics"]["nesting"]) == (3, 2)
    assert retry["builtinCalls"] == ["RuntimeError", "range"]
    assert props(client, f"{CLIENT}._log_retry")["builtinCalls"] == ["print"]


# --- Resolution, MRO and structure (P1-060 to P1-066) -------------------------------------------


def test_p1_060_calls_through_cls(cases: GraphDocument) -> None:
    found = edge(cases, "calls", f"{CASES}.Shape.create", f"{CASES}.Shape.build")
    assert found["confidence"] == "certain"
    sides = f"{CASES}.Shape.sides"
    assert lines(edge(cases, "reads", f"{CASES}.Shape.create", sides)) == [51]
    assert lines(edge(cases, "writes", f"{CASES}.Shape.create", sides)) == [51]


def test_p1_061_mutations_by_known_type(cases: GraphDocument) -> None:
    add = f"{CASES}.Store.add"
    items = edge(cases, "mutates", add, f"{CASES}.Store.items")
    assert (items["confidence"], dict(items.get("props", {}))) == (
        "certain",
        {"mutation": "method", "method": "append"},
    )
    index = edge(cases, "mutates", add, f"{CASES}.Store.index")
    assert (index["confidence"], lines(index)) == ("certain", [157, 159])
    cache = edge(cases, "mutates", add, f"{CASES}.Store.cache")
    assert cache["confidence"] == "inferred"


def test_p1_062_the_mro(client: GraphDocument, cases: GraphDocument) -> None:
    assert props(client, CLIENT)["mro"] == [CLIENT, BASE, "py:builtins.object"]
    assert props(cases, f"{CASES}.Diamond")["mro"] == [
        f"{CASES}.Diamond",
        f"{CASES}.Left",
        f"{CASES}.Right",
        f"{CASES}.Base",
        "py:builtins.object",
    ]
    broken = props(cases, f"{CASES}.Broken")
    assert broken["mro"] == [f"{CASES}.Broken"]
    assert broken["mroError"] == (
        "Cannot create a consistent method resolution order (MRO) for bases Base, Left"
    )
    (conflict,) = [d for d in cases["diagnostics"] if d["code"] == "mro-conflict"]
    assert (conflict["severity"], conflict["args"], conflict["nodeId"]) == (
        "error",
        {"className": "Broken"},
        f"{CASES}.Broken",
    )
    left = edge(cases, "calls", f"{CASES}.Left.hello", f"{CASES}.Base.hello")
    assert left["confidence"] == "certain"


def test_p1_063_nested_classes_and_functions(cases: GraphDocument) -> None:
    assert node(cases, f"{CASES}.Outer.Inner")["parent"] == f"{CASES}.Outer"
    assert node(cases, f"{CASES}.Outer.Inner.ping")["parent"] == f"{CASES}.Outer.Inner"
    helper = node(cases, f"{CASES}.Outer.run.helper")
    assert (helper["kind"], helper["parent"]) == ("function", f"{CASES}.Outer.run")
    assert "methodKind" not in helper.get("props", {})
    call = edge(cases, "calls", f"{CASES}.Outer.run", f"{CASES}.Outer.run.helper")
    assert call["confidence"] == "certain"
    assert lines(edge(cases, "writes", f"{CASES}.Outer.run.helper", f"{CASES}.Outer.count")) == [80]


def test_p1_065_parts(client: GraphDocument, cases: GraphDocument) -> None:
    assert len(props(client, CLIENT)["components"]) == 1
    halves = props(cases, f"{CASES}.Halves")["components"]
    assert halves == [
        [f"{CASES}.Halves.push_left", f"{CASES}.Halves.read_left", f"{CASES}.Halves.left"],
        [f"{CASES}.Halves.push_right", f"{CASES}.Halves.read_right", f"{CASES}.Halves.right"],
    ]
    # Constructors, static and class methods, methods without self and dynamic ones stay out.
    shape = props(cases, f"{CASES}.Shape")["components"]
    assert shape == [[f"{CASES}.Shape.describe"]]
    dynamic = [i for part in props(cases, f"{CASES}.Dynamic")["components"] for i in part]
    assert f"{CASES}.Dynamic.dispatch" not in dynamic
    assert f"{CASES}.Dynamic.snapshot" not in dynamic


def test_p1_066_self_unused_cases(cases: GraphDocument) -> None:
    unused = sorted(d["nodeId"] for d in cases["diagnostics"] if d["code"] == "self-unused")
    # Not: dunders, stubs, abstract, static and class methods, overrides, super() callers.
    assert unused == [
        f"{CASES}.Base.hello",
        f"{CASES}.Outer.Inner.ping",
        f"{CASES}.Parser.clean",
        f"{CASES}.Utility.helper",
    ]


def test_context_cards_and_external_bases(cases: GraphDocument) -> None:
    plugin = "py:anatomy_bases.Plugin"
    assert props(cases, plugin)["context"] is True
    assert "matrix" not in props(cases, plugin)
    children = [item["id"] for item in cases["nodes"] if item.get("parent") == plugin]
    assert children == [f"{plugin}.name", f"{plugin}.ready", f"{plugin}.label"]
    assert edge(cases, "inherits", f"{CASES}.Fetcher", plugin)["confidence"] == "certain"
    assert edge(cases, "overrides", f"{CASES}.Fetcher.label", f"{plugin}.label")
    assert edge(cases, "calls", f"{CASES}.Fetcher.fetch", f"{plugin}.ready")
    # A base outside the workspace is in the bases and the MRO, without a node or an edge.
    assert edges(cases, "inherits", f"{CASES}.Encoder") == []
    assert props(cases, f"{CASES}.Encoder")["mro"][1] == "py:json.JSONEncoder"
    (call,) = edges(cases, "calls", f"{CASES}.Encoder.default")
    assert props(cases, call["target"]) == {
        "reasonCode": "external-base",
        "args": {"base": "json.JSONEncoder", "name": "encode_extra"},
        "expression": "self.encode_extra",
    }


def test_unresolved_receivers(cases: GraphDocument) -> None:
    (read,) = edges(cases, "reads", f"{CASES}.Dynamic.broken")
    assert props(cases, read["target"])["reasonCode"] == "never-assigned"
    assert read["confidence"] == "unresolved"
    notify = f"{CASES}.Dynamic.notify"
    assert edge(cases, "reads", notify, f"{CASES}.Dynamic.handlers")["confidence"] == "certain"
    (call,) = edges(cases, "calls", notify)
    assert props(cases, call["target"])["reasonCode"] == "local-value"


def test_unresolved_bases_get_a_placeholder() -> None:
    text = "class A(make_base()):\n    pass\n"
    document = anatomy({"file": "/w/m.py", "text": text})
    placeholder = "unresolved:py:m.A/make_base()"
    assert props(document, "py:m.A")["mro"] == ["py:m.A", placeholder, "py:builtins.object"]
    assert node(document, placeholder)["props"]["reasonCode"] == "computed-class"  # type: ignore[typeddict-item]
    assert edge(document, "inherits", "py:m.A", placeholder)["confidence"] == "unresolved"


def test_attributes_that_a_base_initializes_are_not_outside_init() -> None:
    """The initializers and class bodies of every workspace class along the MRO count, as for
    pylint's attribute-defined-outside-init."""
    text = (
        "class Base:\n    shared = 0\n\n    def __init__(self):\n        self.conn = None\n\n\n"
        "class Child(Base):\n    def open(self):\n        self.conn = 1\n        self.shared = 2\n"
        "        self.late = 3\n"
    )
    document = anatomy({"file": "/w/m.py", "text": text})
    outside = {
        name: props(document, f"py:m.Child.{name}")["outsideInit"] for name in ("conn", "shared")
    }
    assert outside == {"conn": False, "shared": False}
    assert props(document, "py:m.Child.late")["outsideInit"] is True
    assert codes(document) == [("attribute-outside-init", "py:m.Child.late")]


def test_a_declaration_through_the_receiver_assigns_nothing() -> None:
    """``self.conn: int`` declares the attribute: no writes edge, no assignment, no matrix cell,
    and in __init__ it does not hide the first assignment in another method."""
    text = (
        "class A:\n    def __init__(self):\n        self.conn: int\n\n"
        "    def k(self):\n        self.ann: int\n        self.conn = 3\n"
    )
    document = anatomy({"file": "/w/m.py", "text": text})
    assert [(e["kind"], e["source"], e["target"]) for e in document["edges"]] == [
        ("writes", "py:m.A.k", "py:m.A.conn")
    ]
    conn, ann = props(document, "py:m.A.conn"), props(document, "py:m.A.ann")
    assert [a["method"] for a in conn["assignments"]] == ["py:m.A.k"]
    assert (conn["annotation"], conn["outsideInit"]) == ("int", True)
    assert (ann["assignments"], ann["outsideInit"]) == ([], False)
    (diagnostic,) = document["diagnostics"]
    assert (diagnostic["code"], diagnostic["args"]) == (
        "attribute-outside-init",
        {"attribute": "conn", "method": "k"},
    )
    assert diagnostic["range"]["start"]["line"] == 6
    cells = props(document, "py:m.A")["matrix"]["cells"]
    assert [(c["row"], c["column"], c["access"]) for c in cells] == [
        ("py:m.A.k", "py:m.A.conn", "W")
    ]


def test_a_base_named_like_its_class(tmp_path: Path) -> None:
    """Python evaluates the bases before it binds the class's name, so ``class Base(Base)`` names
    the imported Base and a redefinition ``class A(A)`` the A before it."""
    (tmp_path / "a.py").write_text(
        "from b import Base\n\n\nclass Base(Base):\n    def f(self):\n        return super().g()\n",
        encoding="utf-8",
    )
    (tmp_path / "b.py").write_text("class Base:\n    def g(self):\n        return 1\n", "utf-8")
    params: Any = {
        "source": {"file": str(tmp_path / "a.py")},
        "workspace": {"root": str(tmp_path), "files": sorted(map(str, tmp_path.glob("*.py")))},
    }
    document = class_anatomy.analyze(params, support.analysis_job("python/classAnatomy"))
    assert props(document, "py:a.Base")["mro"] == ["py:a.Base", "py:b.Base", "py:builtins.object"]
    assert codes(document) == []
    assert edge(document, "inherits", "py:a.Base", "py:b.Base")["confidence"] == "certain"
    assert edge(document, "calls", "py:a.Base.f", "py:b.Base.g")["confidence"] == "certain"
    text = (
        "class A:\n    def g(self):\n        pass\n\n\n"
        "class A(A):\n    def f(self):\n        return super().g()\n"
    )
    redefined = anatomy({"file": "/w/m.py", "text": text})
    assert props(redefined, "py:m.A")["mro"] == ["py:m.A", "py:m.A#1", "py:builtins.object"]
    assert edge(redefined, "calls", "py:m.A.f", "py:m.A#1.g")["confidence"] == "certain"
    assert codes(redefined) == [("duplicate-definition", "py:m.A#1")]


# --- Focus, problems and limits -----------------------------------------------------------------


def not_found(document: GraphDocument) -> list[dict[str, Any]]:
    return [
        dict(d.get("args", {})) for d in document["diagnostics"] if d["code"] == "symbol-not-found"
    ]


@pytest.mark.parametrize(
    ("symbol", "line", "focus"),
    [
        (f"{CLIENT}.timeout", 0, f"{CLIENT}.timeout"),  # the symbol beats the position
        (f"{CLIENT}._cache", 0, CLIENT),  # an attribute focuses its class
        (BASE, 17, BASE),
        (None, 17, f"{CLIENT}.get"),
        (None, 6, CLIENT),  # in the class body, outside its methods
        (None, 0, BASE),
        (None, 3, None),  # outside every class: no focus and no diagnostic
    ],
)
def test_focus(symbol: str | None, line: int, focus: str | None) -> None:
    params: dict[str, Any] = {"position": {"line": line, "character": 8}}
    if symbol is not None:
        params["symbol"] = symbol
    document = anatomy("retrying_client", **params)
    assert document.get("focus") == focus
    assert not_found(document) == []


def test_focus_inside_a_method_lands_on_the_method() -> None:
    by_position = anatomy("anatomy_cases", position={"line": 80, "character": 12})
    assert by_position["focus"] == f"{CASES}.Outer.run"
    by_symbol = anatomy("anatomy_cases", symbol=f"{CASES}.Outer.run.helper")
    assert by_symbol["focus"] == f"{CASES}.Outer.run"
    context = anatomy("anatomy_cases", symbol="py:anatomy_bases.Plugin.ready")
    assert context["focus"] == "py:anatomy_bases.Plugin.ready"


def test_a_symbol_that_is_no_card_leaves_the_position_to_decide() -> None:
    text = "def f():\n    pass\n\n\nclass C:\n    def run(self):\n        pass\n"
    function = anatomy({"file": "/w/m.py", "text": text}, symbol="py:m.f")
    assert ("focus" not in function, not_found(function)) == (True, [])
    missing = anatomy(
        "retrying_client",
        symbol="py:retrying_client.Nothing",
        position={"line": 33, "character": 8},
    )
    assert missing["focus"] == f"{CLIENT}._send"
    assert not_found(missing) == [{"symbol": "py:retrying_client.Nothing"}]
    (diagnostic,) = [d for d in missing["diagnostics"] if d["code"] == "symbol-not-found"]
    assert (diagnostic["severity"], diagnostic["message"]) == (
        "warning",
        "The symbol py:retrying_client.Nothing was not found.",
    )


def test_files_without_classes_deleted_files_and_syntax_errors(
    graph_schema: dict[str, Any],
) -> None:
    deleted = anatomy({"file": "/w/gone.py", "text": None})
    assert (deleted["nodes"], deleted["edges"], deleted["diagnostics"]) == ([], [], [])
    broken = anatomy({"file": "/w/broken.py", "text": "class A(:\n"})
    assert broken["nodes"] == []
    assert [d["code"] for d in broken["diagnostics"]] == ["syntax-error"]
    # A symbol in a file that does not parse is no symbol-not-found: the syntax error says why
    # nothing is focused (P1-025), as in the control flow and the call graph.
    named = anatomy({"file": "/w/broken.py", "text": "class A(:\n"}, symbol="py:broken.A")
    assert [d["code"] for d in named["diagnostics"]] == ["syntax-error"]
    if sys.version_info < (3, 12):
        newer = anatomy(
            {"file": "/w/newer.py", "text": "type Alias = int\n\n\nclass A:\n    pass\n"},
            symbol="py:newer.A",
        )
        assert [d["code"] for d in newer["diagnostics"]] == ["newer-syntax"]
    plain = anatomy({"file": "/w/plain.py", "text": "def f():\n    return 1\n"})
    assert (plain["nodes"], plain["diagnostics"]) == ([], [])
    for document in (deleted, broken, plain):
        assert document["view"] == "classAnatomy"
        support.assert_valid(graph_schema, None, document)


def test_a_withheld_document_is_analyzed_like_a_saved_file_above_the_limit(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    """WorkspaceFiles.withheld (ADR 012): a dirty document above the engine's limit stays a
    workspace module, so its base class resolves as in a saved file above the limit, and a view of
    the document itself reports file-too-large with the host's size."""
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("", encoding="utf-8")
    base = tmp_path / "pkg" / "base.py"
    user = tmp_path / "pkg" / "user.py"
    user.write_text(
        "from pkg.base import Base\n\n\nclass User(Base):\n    def run(self):\n"
        "        return self.load()\n",
        encoding="utf-8",
    )
    size = MAX_FILE_BYTES + 1
    base.write_bytes(b"#" * size)
    paths = sorted(str(path) for path in tmp_path.rglob("*.py"))

    def analyzed(source: str, files: list[str] = paths, **workspace: Any) -> GraphDocument:
        params = validation.class_anatomy_params(
            {
                "source": {"file": source},
                "workspace": {"root": str(tmp_path), "files": files, **workspace},
            }
        )
        document = class_anatomy.analyze(params, support.analysis_job("python/classAnatomy"))
        document["meta"]["durationMs"] = 0
        support.assert_valid(graph_schema, None, document)
        return document

    saved = analyzed(str(user))
    # The base's module reports its problem, which the user's class cannot look past.
    assert [(d["code"], d.get("file"), d.get("args")) for d in saved["diagnostics"]] == [
        ("file-too-large", str(base), {"size": size, "limit": MAX_FILE_BYTES})
    ]
    # Now the saved version is small, and the editor's text of the document is too large.
    base.write_text("class Base:\n    def load(self):\n        return 1\n", encoding="utf-8")
    withheld = [{"file": str(base), "size": size}]
    assert analyzed(str(user), withheld=withheld) == saved
    placeholder = props(saved, "unresolved:py:pkg.user.User/Base")
    assert (placeholder["reasonCode"], placeholder["args"]) == (
        "module-unavailable",
        {"module": "pkg.base", "name": "Base"},
    )
    # Left out of the files, the module would not exist.
    dropped = analyzed(str(user), [path for path in paths if path != str(base)])
    assert props(dropped, "unresolved:py:pkg.user.User/Base")["reasonCode"] == "module-not-found"
    own = analyzed(str(base), withheld=withheld)
    assert own["nodes"] == []
    assert own["diagnostics"] == [
        {
            "severity": "error",
            "code": "file-too-large",
            "message": (
                f"The file is too large to analyze: {size} bytes, the limit is "
                f"{MAX_FILE_BYTES} bytes."
            ),
            "args": {"size": size, "limit": MAX_FILE_BYTES},
            "file": str(base),
        }
    ]


def test_duplicate_definitions_keep_their_node() -> None:
    text = "def f():\n    pass\ndef f():\n    pass\nclass C:\n    def a(self): pass\n    def a(self): pass\n"
    document = anatomy({"file": "/w/m.py", "text": text})
    assert node(document, "py:m.C.a#1")["kind"] == "method"
    duplicates = [
        (d["args"], d.get("nodeId"))
        for d in document["diagnostics"]
        if d["code"] == "duplicate-definition"
    ]
    assert duplicates == [({"name": "f"}, None), ({"name": "a"}, "py:m.C.a#1")]
    assert not edges(document, "overrides", "py:m.C.a#1")


def test_a_large_class_is_cut_at_the_cap(graph_schema: dict[str, Any]) -> None:
    methods = "".join(f"    def m{i}(self):\n        return self.x{i % 3}\n" for i in range(600))
    text = f"class Small:\n    def run(self):\n        pass\nclass Big:\n{methods}"
    document = anatomy(
        {"file": "/w/m.py", "text": text},
        symbol="py:m.Small.run",
        options={"maxNodes": 50},
    )
    assert len(document["nodes"]) == 500
    assert document["meta"]["truncated"] is True
    assert document["focus"] == "py:m.Small.run"
    assert codes(document)[-1] == ("graph-truncated", None)
    assert document["diagnostics"][-1]["args"] == {"limit": 500}
    ids = {item["id"] for item in document["nodes"]}
    big = props(document, "py:m.Big")
    assert set(big["matrix"]["rows"]) <= ids
    assert all(i in ids for part in big["components"] for i in part)
    assert all(e["source"] in ids and e["target"] in ids for e in document["edges"])
    support.assert_valid(graph_schema, None, document)


def test_a_focus_card_above_the_cap_keeps_its_methods(graph_schema: dict[str, Any]) -> None:
    """The card lists its attributes first; cut in that order, a class with 600 attributes kept
    none of its methods, edges or matrix rows."""
    body = "".join(f"        self.a{i} = {i}\n" for i in range(600))
    methods = "".join(f"    def m{i}(self):\n        return self.a{i * 7}\n" for i in range(20))
    text = f"class M:\n    def __init__(self):\n{body}{methods}"
    document = anatomy({"file": "/w/m.py", "text": text}, symbol="py:m.M", options={"maxNodes": 50})
    assert len(document["nodes"]) == 500
    ids = {item["id"] for item in document["nodes"]}
    assert {f"py:m.M.m{i}" for i in range(20)} | {"py:m.M.__init__"} <= ids
    # The attributes the methods read come before the others.
    assert {f"py:m.M.a{i * 7}" for i in range(20)} <= ids
    assert edge(document, "reads", "py:m.M.m3", "py:m.M.a21")
    assert "py:m.M.m3" in props(document, "py:m.M")["matrix"]["rows"]
    support.assert_valid(graph_schema, None, document)


def test_a_cut_document_keeps_the_classes_of_the_focus_mro(tmp_path: Path) -> None:
    (tmp_path / "base.py").write_text("class Base:\n    def g(self):\n        return 1\n")
    small = "".join(f"class C{i}:\n    def f(self):\n        pass\n" for i in range(260))
    (tmp_path / "main.py").write_text(
        f"from base import Base\n\n{small}class Sub(Base):\n    def h(self):\n"
        "        return self.g()\n"
    )
    files = [str(tmp_path / "base.py"), str(tmp_path / "main.py")]
    document = class_anatomy.analyze(
        {
            "source": {"file": files[1]},
            "workspace": {"root": str(tmp_path), "files": files},
            "symbol": "py:main.Sub",
            "options": {"maxNodes": 50},
        },
        support.analysis_job("python/classAnatomy"),
    )
    assert document["meta"]["truncated"] is True
    ids = {item["id"] for item in document["nodes"]}
    assert props(document, "py:main.Sub")["mro"] == [
        "py:main.Sub",
        "py:base.Base",
        "py:builtins.object",
    ]
    assert "py:base.Base" in ids


def test_the_edges_are_cut_at_their_budget(graph_schema: dict[str, Any]) -> None:
    """Below the node cap, 60 methods that each read 60 attributes made 3,600 edges; at maxNodes
    50 the budget is 4 x 500, and the focused method's edges stay first."""
    body = "".join(f"        self.a{i} = {i}\n" for i in range(60))
    reads = " + ".join(f"self.a{i}" for i in range(60))
    methods = "".join(f"    def m{i}(self):\n        return {reads}\n" for i in range(60))
    text = f"class M:\n    def __init__(self):\n{body}{methods}"
    document = anatomy(
        {"file": "/w/m.py", "text": text}, symbol="py:m.M.m59", options={"maxNodes": 50}
    )
    assert len(document["nodes"]) < 500
    assert len(document["edges"]) == 2_000
    assert document["meta"]["truncated"] is True
    assert document["diagnostics"][-1]["args"] == {"limit": 500, "edges": 2_000}
    assert len(edges(document, "reads", "py:m.M.m59")) == 60
    support.assert_valid(graph_schema, None, document)


def test_a_cancelled_request_stops() -> None:
    token = CancelToken()
    token.cancel()
    request: Any = {"source": {"file": str(PYTHON / "retrying_client.py")}}
    with pytest.raises(RequestCancelledError):
        class_anatomy.analyze(request, support.analysis_job("python/classAnatomy", token))


def test_without_a_workspace_the_file_stands_alone() -> None:
    document = anatomy(
        {"file": "/w/m.py", "text": "from other import Base\nclass A(Base):\n    pass\n"}
    )
    document_props = props(document, "py:m.A")
    assert document_props["bases"] == ["Base"]
    assert len(document_props["mro"]) == 3


STUBS = '''\
def helper():
    return 1


class C:
    def __init__(self) -> None:
        self.items: list[int] = []

    def documented(self):
        """Subclasses implement this."""
        raise NotImplementedError

    def raising(self):
        raise NotImplementedError("later")

    def dots(self, *, flag: bool = True):
        ...

    def other(self):
        self.items.update(helper())
        return self.items
'''


def test_stubs_keyword_markers_and_calls_off_the_card() -> None:
    document = anatomy({"file": "/w/m.py", "text": STUBS})
    assert [d["code"] for d in document["diagnostics"]] == []  # stubs are never self-unused
    assert props(document, "py:m.C.dots")["signature"] == "(self, *, flag: bool = True)"
    # A list has no update(): a read, not a mutation. helper() is not on the card.
    other = [
        (e["kind"], e["target"], lines(e)) for e in document["edges"] if "other" in e["source"]
    ]
    assert other == [("reads", "py:m.C.items", [19, 20])]


def test_each_function_is_walked_once_per_request(monkeypatch: pytest.MonkeyPatch) -> None:
    """The facts, calls, side effects and exceptions of a function share one walk of its code
    and one map of its parents, which the request's module keeps (Module.code(),
    Module.parents()); the document is the same."""
    expected = anatomy("retrying_client", position={"line": 17, "character": 8})
    walked: dict[int, int] = {}
    mapped: dict[int, int] = {}
    scope_code, parent_map = symbols.scope_code, symbols.parent_map

    def counted_code(node: Any) -> Any:
        walked[id(node)] = walked.get(id(node), 0) + 1
        return scope_code(node)

    def counted_parents(node: Any) -> Any:
        mapped[id(node)] = mapped.get(id(node), 0) + 1
        return parent_map(node)

    monkeypatch.setattr(modules, "scope_code", counted_code)
    monkeypatch.setattr(modules, "parent_map", counted_parents)
    found = anatomy("retrying_client", position={"line": 17, "character": 8})
    found["meta"]["durationMs"] = expected["meta"]["durationMs"]
    assert found == expected
    assert walked, "the facts go through Module.code()"
    assert mapped, "the facts go through Module.parents()"
    assert set(walked.values()) == {1}
    assert set(mapped.values()) == {1}
    module = modules.Module(
        modules.ModuleName("m"), source.parse("/w/m.py", "def f(a):\n    return [a]\n")
    )
    function = module.symbols.get("py:m.f")
    assert function is not None
    walked.clear()
    assert list(module.code(function.node)) == list(scope_code(function.node))
    assert list(module.code(function.node)) == list(scope_code(function.node))
    assert walked == {id(function.node): 1}
    assert module.parents(function.node) is module.parents(function.node)
    assert module.parents(function.node) == parent_map(function.node)
