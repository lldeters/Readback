"""The fixture contract of retrying_client.py, the example of spec 11.1 (WP11): P1-133 to P1-156,
with P1-014 and P1-034.

Each fact of the example is asserted explicitly, on the results of the engine as the host requests
them: the kind of an edge, its endpoints, its confidence and the lines of its evidence (zero-based,
as the facts give them), and the facts that something is absent. These tests take the place of the
owner's review of the snapshots that the draft plan had. The fixture was reconstructed from these
facts, because the text of spec 11.1 is not available here (ADR 013).

The snapshots in tests/snapshots/test_fixture_retrying_client/ cover every view with useJedi false
(test_jedi_support.py covers what Jedi adds): the class anatomy focused on get, the call graph of
get with two hops in both directions, the control flows of get, _request_with_retry and
call_by_name, the module graph, and diff/compare of the reformat pair and of the P1-157 scenario.
test_class_anatomy.py, test_call_graph.py and test_module_graph.py keep identical snapshots of the
class anatomy, the call graph and the module graph, because tests outside the engine read them by
those paths (the webview's graph fixtures and the integration tests).

Three of the shared examples in shared/examples/ are results of this module with the fixtures
folder spelled /workspace/ (EXAMPLES): pytest --snapshot-update writes them as well, and
npm run snapshots:update then formats them with Prettier. This module and
test/repo/examples.test.ts compare them with the results and the snapshots.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, Final, cast

import pytest
import support

from hearback_engine import ENGINE_VERSION
from hearback_engine.graph import Edge, GraphDocument, Node

PYTHON: Final = support.FIXTURES_DIR / "python"
FIXTURE: Final = PYTHON / "retrying_client.py"
PAIRS: Final = PYTHON / "changes"
# The top-level fixtures only: the folders below hold syntax that older versions reject.
FILES: Final = sorted(str(path) for path in PYTHON.glob("*.py"))
REVISION: Final = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"
BASE: Final = "py:retrying_client.BaseClient"
CLIENT: Final = "py:retrying_client.RetryingClient"
RETRY: Final = f"{CLIENT}._request_with_retry"
# Jedi's results are covered by test_jedi_support.py; no view here depends on them.
OPTIONS: Final = {"useJedi": False}

JsonObject = dict[str, Any]


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _source() -> JsonObject:
    return {"file": str(FIXTURE)}


def _workspace() -> JsonObject:
    return {"root": str(PYTHON), "files": FILES}


def _call_graph(member: str, **params: Any) -> tuple[str, JsonObject]:
    request = {
        "source": _source(),
        "symbol": f"{CLIENT}.{member}",
        "hops": 1,
        "direction": "outgoing",
        "workspace": _workspace(),
        "options": OPTIONS,
    }
    request.update(params)
    return "python/callGraph", request


def _control_flow(member: str) -> tuple[str, JsonObject]:
    request = {
        "source": _source(),
        "symbol": f"{CLIENT}.{member}",
        "workspace": {"root": str(PYTHON)},
        "options": OPTIONS,
    }
    return "python/controlFlow", request


def _compare(source: JsonObject, base: str) -> tuple[str, JsonObject]:
    request = {
        "language": "python",
        "source": source,
        "base": {"revision": REVISION, "text": base},
        "workspace": {"root": str(PYTHON)},
        "options": OPTIONS,
    }
    return "diff/compare", request


def _requests() -> dict[str, tuple[str, JsonObject]]:
    """The request of each snapshot, by its name."""
    return {
        "class_anatomy": (
            "python/classAnatomy",
            {
                "source": _source(),
                "position": {"line": 17, "character": 8},  # the name of get
                "workspace": _workspace(),
                "options": OPTIONS,
            },
        ),
        "call_graph-get-both-2": _call_graph("get", hops=2, direction="both"),
        "control_flow-get": _control_flow("get"),
        "control_flow-_request_with_retry": _control_flow("_request_with_retry"),
        "control_flow-call_by_name": _control_flow("call_by_name"),
        "module_graph": (
            "python/moduleGraph",
            {
                "workspace": {"root": str(PYTHON), "files": [str(FIXTURE)]},
                "focusFile": str(FIXTURE),
                "options": OPTIONS,
            },
        ),
        # P1-042: a black-style reformat of a hand-written version leaves every symbol unchanged.
        "diff_compare-reformat": _compare(_source(), _read(PAIRS / "reformat" / "base.py")),
        # P1-157: _send edited, _log_retry deleted and get reformatted, against the fixture.
        "diff_compare-scenario": _compare(
            {"file": str(FIXTURE), "text": _read(PAIRS / "scenario" / "working.py")},
            _read(FIXTURE),
        ),
    }


SNAPSHOTS: Final = list(_requests())
# Further results for the facts, without snapshots: the call graphs of __init__ and call_by_name,
# and the class anatomy of the hand-written version that the fixture is a reformat of (P1-033).
FACT_REQUESTS: Final = {
    "call_graph-__init__": _call_graph("__init__"),
    "call_graph-call_by_name": _call_graph("call_by_name"),
    "class_anatomy-reformat-base": (
        "python/classAnatomy",
        {
            "source": {"file": str(FIXTURE), "text": _read(PAIRS / "reformat" / "base.py")},
            "symbol": f"{CLIENT}.get",
            "workspace": _workspace(),
            "options": OPTIONS,
        },
    ),
}

# The shared examples that are results of this module, and the snapshot each one equals.
EXAMPLES: Final = {
    "graph-class-anatomy.json": "class_anatomy",
    "graph-control-flow.json": "control_flow-_request_with_retry",
    "change-summary.json": "diff_compare-scenario",
}
# How the examples spell the fixtures folder of the normalized snapshots.
SNAPSHOT_ROOT: Final = "<fixtures>/python/"
EXAMPLE_ROOT: Final = "/workspace/"


@pytest.fixture(scope="module")
def results() -> dict[str, Any]:
    """Every result, from one in-process engine, as the host requests them."""
    root = logging.getLogger()
    level, handlers = root.level, list(root.handlers)
    harness = support.EngineHarness()
    found: dict[str, Any] = {}
    try:
        harness.start().initialize()
        requests = {**_requests(), **FACT_REQUESTS}
        for request_id, (name, (method, params)) in enumerate(requests.items(), start=1):
            response = harness.call(method, params, id=request_id)
            assert "result" in response, (name, response)
            found[name] = response["result"]
    finally:
        harness.close()
        # engine/initialize sets the log level of the root logger; undo it for later modules.
        for handler in root.handlers:
            if handler not in handlers:
                root.removeHandler(handler)
        root.setLevel(level)
    return found


@pytest.fixture(scope="module")
def anatomy(results: dict[str, Any]) -> GraphDocument:
    return cast("GraphDocument", results["class_anatomy"])


@pytest.fixture(scope="module")
def calls(results: dict[str, Any]) -> GraphDocument:
    return cast("GraphDocument", results["call_graph-get-both-2"])


def node(document: GraphDocument, node_id: str) -> Node:
    found = [item for item in document["nodes"] if item["id"] == node_id]
    assert len(found) == 1, (node_id, [item["id"] for item in document["nodes"]])
    return found[0]


def props(document: GraphDocument, node_id: str) -> JsonObject:
    return cast("JsonObject", node(document, node_id).get("props", {}))


def edges(document: GraphDocument, kind: str, source: str) -> list[Edge]:
    return [item for item in document["edges"] if (item["kind"], item["source"]) == (kind, source)]


def edge(document: GraphDocument, kind: str, source: str, target: str) -> Edge:
    found = [item for item in edges(document, kind, source) if item["target"] == target]
    assert len(found) == 1, (kind, source, target)
    return found[0]


def lines(found: Edge | JsonObject) -> list[int]:
    """The start lines of the evidence of an edge, a raise, a handler or a side effect."""
    return [where["start"]["line"] for where in found.get("evidence", [])]


def fact(found: Edge) -> tuple[str, list[int]]:
    return found["confidence"], lines(found)


def edge_props(found: Edge) -> JsonObject | None:
    return cast("JsonObject | None", found.get("props"))


# --- Snapshots (P1-133, P1-014) ------------------------------------------------------------------


@pytest.mark.parametrize("name", SNAPSHOTS)
def test_the_snapshots(name: str, results: dict[str, Any], snapshot: support.Snapshot) -> None:
    """Every view of the fixture; the normalized snapshots are the same on every supported Python
    version, which CI checks on 3.10 and on the newest one."""
    result = results[name]
    # The class anatomy's only diagnostic is the self-unused hint (P1-156).
    codes = [diagnostic["code"] for diagnostic in result["diagnostics"]]
    assert codes == (["self-unused"] if name == "class_anatomy" else []), name
    snapshot(name, result)


def example_of(result: object) -> object:
    """A result as its shared example: normalized as a snapshot, with the fixtures folder spelled
    /workspace/ and the engine's own version."""

    def walk(item: object, key: str | None = None) -> object:
        if isinstance(item, dict):
            return {name: walk(entry, name) for name, entry in item.items()}
        if isinstance(item, list):
            return [walk(entry) for entry in item]
        if key == "engineVersion":
            return ENGINE_VERSION
        if isinstance(item, str):
            return item.replace(SNAPSHOT_ROOT, EXAMPLE_ROOT)
        return item

    return walk(support.normalize_snapshot(result))


def snapshot_of(example: object) -> object:
    """A shared example as the normalized snapshot it was made from (test/repo/examples.test.ts
    maps it the same way)."""

    def walk(item: object, key: str | None = None) -> object:
        if isinstance(item, dict):
            return {name: walk(entry, name) for name, entry in item.items()}
        if isinstance(item, list):
            return [walk(entry) for entry in item]
        if key == "durationMs":
            return 0
        if key == "engineVersion":
            return "<engine>"
        if isinstance(item, str):
            return item.replace(EXAMPLE_ROOT, SNAPSHOT_ROOT)
        return item

    return walk(example)


@pytest.mark.parametrize(("example", "name"), EXAMPLES.items())
def test_the_shared_examples_are_results(
    example: str,
    name: str,
    results: dict[str, Any],
    snapshot: support.Snapshot,
    graph_schema: JsonObject,
) -> None:
    """With --snapshot-update this writes the example; otherwise it compares the two."""
    expected = example_of(results[name])
    support.assert_valid(graph_schema, support.result_definition(expected), expected)
    assert snapshot_of(expected) == support.normalize_snapshot(results[name])
    path = support.EXAMPLES_DIR / example
    if snapshot.update:
        # On one line: Prettier then puts each object on one line where it fits, and breaks the
        # others (it keeps an object broken whose first key starts a new line).
        text = json.dumps(expected, ensure_ascii=False) + "\n"
        path.write_text(text, encoding="utf-8", newline="\n")
        return
    assert snapshot_of(support.load_json(path)) == support.normalize_snapshot(results[name]), (
        f"{example} differs from the result; run npm run snapshots:update"
    )


# --- Edges (P1-033) ------------------------------------------------------------------------------


def test_p1_033_every_code_derived_edge_has_evidence(results: dict[str, Any]) -> None:
    """Every edge of every view comes with the places in the code it was derived from; only the
    control flow's edges between its blocks have none, since the blocks themselves are code."""
    checked = 0
    for name, result in results.items():
        for item in result.get("edges", []):
            if item["kind"] != "flow":
                assert item.get("evidence"), (name, item["id"])
                checked += 1
    assert checked > 0


def test_p1_033_edge_ids_stay_equal_after_a_reformat(results: dict[str, Any]) -> None:
    """The fixture is a black-style reformat of a hand-written version (P1-042): the class anatomy
    of both has the same edges, by id, while the evidence moved to other lines."""
    reformatted = cast("GraphDocument", results["class_anatomy"])
    hand_written = cast("GraphDocument", results["class_anatomy-reformat-base"])
    ids = sorted(item["id"] for item in reformatted["edges"])
    assert ids == sorted(item["id"] for item in hand_written["edges"])
    assert len(ids) == len(set(ids)) > 0
    moved = {item["id"]: lines(item) for item in hand_written["edges"]}
    assert any(lines(item) != moved[item["id"]] for item in reformatted["edges"])


# --- Inheritance and calls (P1-134 to P1-140) ----------------------------------------------------


def test_p1_134_inherits(anatomy: GraphDocument) -> None:
    assert fact(edge(anatomy, "inherits", CLIENT, BASE)) == ("certain", [5])


def test_p1_135_overrides(anatomy: GraphDocument) -> None:
    found = edge(anatomy, "overrides", f"{CLIENT}.__init__", f"{BASE}.__init__")
    assert fact(found) == ("certain", [8])


CALLS: Final = [
    pytest.param(f"{CLIENT}.__init__", f"{BASE}.__init__", 9, id="P1-136 super().__init__"),
    pytest.param(f"{CLIENT}.get", RETRY, 20, id="P1-137"),
    pytest.param(RETRY, f"{CLIENT}._send", 27, id="P1-138"),
    pytest.param(RETRY, f"{CLIENT}._log_retry", 29, id="P1-139"),
]


@pytest.mark.parametrize(("source", "target", "line"), CALLS)
def test_p1_136_to_139_calls_in_the_class_anatomy(
    anatomy: GraphDocument, source: str, target: str, line: int
) -> None:
    assert fact(edge(anatomy, "calls", source, target)) == ("certain", [line])


@pytest.mark.parametrize(("source", "target", "line"), CALLS)
def test_p1_136_to_139_calls_in_the_call_graph(
    results: dict[str, Any], source: str, target: str, line: int
) -> None:
    name = "call_graph-__init__" if source.endswith("__init__") else "call_graph-get-both-2"
    found = edge(results[name], "calls", source, target)
    assert fact(found) == ("certain", [line])
    # Steps 1 and 2 resolve these calls; resolvedBy is set only by Jedi or a language server.
    assert "props" not in found


@pytest.mark.parametrize("view", ["class_anatomy", "call_graph-call_by_name"])
def test_p1_140_the_dynamic_call(results: dict[str, Any], view: str) -> None:
    """P1-140 and P1-034: the call through getattr leads to an unresolved node that says why, and
    call_by_name has no certain call."""
    document = results[view]
    source = f"{CLIENT}.call_by_name"
    placeholder = f"unresolved:{source}/getattr(self, name)()"
    (found,) = edges(document, "calls", source)
    assert found["target"] == placeholder
    assert fact(found) == ("unresolved", [39])
    unresolved = node(document, placeholder)
    assert unresolved["kind"] == "unresolved"
    assert unresolved["label"] == "getattr(self, name)()"
    assert "getattr" in unresolved["reason"]
    assert props(document, placeholder) == {
        "reasonCode": "dynamic-call",
        "args": {"function": "getattr"},
        "expression": "getattr(self, name)()",
    }
    certain = [item for item in edges(document, "calls", source) if item["confidence"] == "certain"]
    assert certain == []
    assert props(document, source)["dynamicSelfAccess"] is True


# --- State (P1-141 to P1-148) --------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "source", "target", "evidence"),
    [
        pytest.param("writes", "__init__", f"{CLIENT}._timeout", [10], id="P1-141"),
        pytest.param("writes", "__init__", f"{CLIENT}._cache", [11], id="P1-142"),
        pytest.param("reads", "get", f"{CLIENT}._cache", [18, 19], id="P1-143"),
        pytest.param("mutates", "get", f"{CLIENT}._cache", [21], id="P1-144"),
        pytest.param("reads", "timeout", f"{CLIENT}._timeout", [15], id="P1-145"),
        pytest.param("reads", "_send", f"{CLIENT}._timeout", [33], id="P1-146"),
        pytest.param("reads", "_send", f"{BASE}.session", [33], id="P1-147"),
        pytest.param("reads", "_request_with_retry", f"{CLIENT}.max_retries", [25], id="P1-148"),
    ],
)
def test_p1_141_to_148_state(
    anatomy: GraphDocument, kind: str, source: str, target: str, evidence: list[int]
) -> None:
    assert fact(edge(anatomy, kind, f"{CLIENT}.{source}", target)) == ("certain", evidence)


def test_p1_144_the_mutation_is_a_subscript(anatomy: GraphDocument) -> None:
    found = edge(anatomy, "mutates", f"{CLIENT}.get", f"{CLIENT}._cache")
    assert edge_props(found) == {"mutation": "subscript"}


def test_p1_145_the_property_has_no_writes(anatomy: GraphDocument) -> None:
    timeout = f"{CLIENT}.timeout"
    assert node(anatomy, timeout)["kind"] == "property"
    assert edges(anatomy, "writes", timeout) == []
    assert edges(anatomy, "mutates", timeout) == []
    matrix = props(anatomy, CLIENT)["matrix"]
    assert [cell["access"] for cell in matrix["cells"] if cell["row"] == timeout] == ["R"]


def test_p1_147_session_is_assigned_in_the_base_class(anatomy: GraphDocument) -> None:
    session = f"{BASE}.session"
    assert node(anatomy, session)["parent"] == BASE
    found = props(anatomy, session)
    assert (found["scope"], found["owner"]) == ("instance", BASE)
    assert [item["range"]["start"]["line"] for item in found["assignments"]] == [2]
    assert fact(edge(anatomy, "writes", f"{BASE}.__init__", session)) == ("certain", [2])


# --- Exceptions and side effects (P1-149 to P1-152) ----------------------------------------------


def info(found: JsonObject) -> tuple[Any, Any, Any, list[int]]:
    """(type or rule, target or detail, confidence, evidence lines) of a raise, handler or
    side effect."""
    name = found.get("type", found.get("rule"))
    detail = found.get("target", found.get("detail"))
    return name, detail, found["confidence"], lines(found)


def test_p1_149_catches_timeout_error(anatomy: GraphDocument, calls: GraphDocument) -> None:
    catches = props(anatomy, RETRY)["catches"]
    assert [info(item) for item in catches] == [
        ("TimeoutError", "py:builtins.TimeoutError", "certain", [28])
    ]
    assert fact(edge(calls, "catches", RETRY, "py:builtins.TimeoutError")) == ("certain", [28])


def test_p1_150_raises_runtime_error(anatomy: GraphDocument, calls: GraphDocument) -> None:
    raises = props(anatomy, RETRY)["raises"]
    assert [info(item) for item in raises] == [
        ("RuntimeError", "py:builtins.RuntimeError", "certain", [30])
    ]
    raised = edge(calls, "raises", RETRY, "py:builtins.RuntimeError")
    assert fact(raised) == ("certain", [30])
    assert "props" not in raised
    # Its caller get propagates it, which is inferred.
    propagated = edge(calls, "raises", f"{CLIENT}.get", "py:builtins.RuntimeError")
    assert fact(propagated) == ("inferred", [20])
    assert edge_props(propagated) == {"via": [RETRY]}


def test_p1_151_log_retry_prints(anatomy: GraphDocument) -> None:
    (effect,) = props(anatomy, f"{CLIENT}._log_retry")["sideEffects"]
    assert effect["category"] == "output"
    assert info(effect) == ("output.print", "print", "certain", [36])


def test_p1_152_send_uses_the_network(anatomy: GraphDocument) -> None:
    (effect,) = props(anatomy, f"{CLIENT}._send")["sideEffects"]
    assert effect["category"] == "network"
    assert info(effect) == ("network.request-methods", "self.session.request", "inferred", [33])


def test_no_other_method_has_side_effects(anatomy: GraphDocument) -> None:
    effects = {
        item["id"]: [effect["rule"] for effect in props(anatomy, item["id"]).get("sideEffects", [])]
        for item in anatomy["nodes"]
        if item["kind"] in ("method", "function")
    }
    assert {key: value for key, value in effects.items() if value} == {
        f"{CLIENT}._send": ["network.request-methods"],
        f"{CLIENT}._log_retry": ["output.print"],
    }


# --- Control flow of _request_with_retry (P1-153 to P1-155) --------------------------------------


class Flow:
    """The control flow of a function by the paths of its node ids (``body/0``, ``exit``, ...)."""

    def __init__(self, document: GraphDocument, function: str) -> None:
        prefix = f"{function}@"
        assert document["focus"] == f"{prefix}entry"
        assert all(item["id"].startswith(prefix) for item in document["nodes"])
        self.nodes = {item["id"].removeprefix(prefix): item for item in document["nodes"]}
        self.edges = {
            (item["source"].removeprefix(prefix), item["target"].removeprefix(prefix)): item
            for item in document["edges"]
        }

    def node(self, path: str) -> Node:
        assert path in self.nodes, f"no node {path} in {list(self.nodes)}"
        return self.nodes[path]

    def describe(self, path: str) -> tuple[str, str, int | None]:
        """(kind, label, start line) of a node."""
        found = self.node(path)
        start = found["range"]["start"]["line"] if "range" in found else None
        return found["kind"], found["label"], start

    def props(self, path: str) -> JsonObject:
        return cast("JsonObject", self.node(path).get("props", {}))

    def edge(self, source: str, target: str) -> tuple[str, JsonObject]:
        """(confidence, props) of the edge from ``source`` to ``target``."""
        assert (source, target) in self.edges, f"no edge {source} -> {target}"
        found = self.edges[(source, target)]
        assert found["kind"] == "flow"
        return found["confidence"], cast("JsonObject", found.get("props", {}))

    def targets(self, source: str) -> list[str]:
        return [target for (start, target) in self.edges if start == source]

    def sources(self, target: str) -> list[str]:
        return [source for (source, end) in self.edges if end == target]


LOOP: Final = "body/0"
TRY: Final = "body/0/body/0"
RETURN: Final = "body/0/body/0/body/0"
HANDLER: Final = "body/0/body/0/handler0"
RAISE: Final = "body/1"


@pytest.fixture(scope="module")
def retry_flow(results: dict[str, Any]) -> Flow:
    return Flow(results["control_flow-_request_with_retry"], RETRY)


def test_p1_153_a_loop_around_a_try_whose_handler_flows_back(retry_flow: Flow) -> None:
    flow = retry_flow
    assert flow.describe(LOOP) == ("loop", "for attempt in range(self.max_retries)", 25)
    assert flow.edge("entry", LOOP) == ("certain", {})
    assert flow.edge(LOOP, TRY) == ("certain", {"branch": "loopNext"})
    assert flow.describe(TRY) == ("try", "try", 26)
    assert flow.targets(TRY) == [RETURN]
    assert flow.describe(HANDLER) == ("handler", "except TimeoutError", 28)
    assert flow.edge(RETURN, HANDLER) == (
        "inferred",
        {"branch": "exception", "text": "TimeoutError", "exceptional": True},
    )
    assert flow.targets(HANDLER) == [f"{HANDLER}/0"]
    assert flow.describe(f"{HANDLER}/0") == ("block", "self._log_retry(attempt)", 29)
    assert flow.edge(f"{HANDLER}/0", LOOP) == ("certain", {"branch": "back", "back": True})
    # Only the hop back to the loop header is a back edge.
    backs = [pair for pair in flow.edges if flow.edge(*pair)[1].get("back")]
    assert backs == [(f"{HANDLER}/0", LOOP)]


def test_p1_154_the_return_inside_the_try_leads_to_the_exit(retry_flow: Flow) -> None:
    flow = retry_flow
    assert flow.describe(RETURN) == ("return", "return self._send(method, url)", 27)
    assert flow.props(RETURN) == {"earlyExit": True}
    assert flow.edge(RETURN, "exit") == ("certain", {})
    assert flow.describe("exit") == ("exit", "exit", None)
    assert flow.sources("exit") == [RETURN]


def test_p1_155_loop_done_leads_to_the_raise_and_the_exceptional_exit(retry_flow: Flow) -> None:
    flow = retry_flow
    assert flow.edge(LOOP, RAISE) == ("certain", {"branch": "loopDone"})
    assert flow.describe(RAISE) == ("raise", 'raise RuntimeError("retries exhausted")', 30)
    assert flow.edge(RAISE, "exception") == (
        "inferred",
        {"branch": "exception", "text": "RuntimeError", "exceptional": True},
    )
    assert flow.describe("exception") == ("exit", "exceptional exit", None)
    assert flow.props("exception") == {"exceptional": True}
    assert flow.sources("exception") == [RAISE]


@pytest.mark.parametrize("member", ["get", "_request_with_retry", "call_by_name"])
def test_every_control_flow_starts_at_its_entry(results: dict[str, Any], member: str) -> None:
    flow = Flow(results[f"control_flow-{member}"], f"{CLIENT}.{member}")
    assert next(iter(flow.nodes)) == "entry"
    assert flow.node("entry")["label"].startswith(f"def {member}(")
    assert "exit" in flow.nodes


# --- Self-unused (P1-156) ------------------------------------------------------------------------


def test_p1_156_only_log_retry_does_not_use_self(anatomy: GraphDocument) -> None:
    log_retry = f"{CLIENT}._log_retry"
    unused = [
        item["id"]
        for item in anatomy["nodes"]
        if item["kind"] in ("method", "function", "property")
        and props(anatomy, item["id"]).get("selfUnused") is True
    ]
    assert unused == [log_retry]
    hints = [d for d in anatomy["diagnostics"] if d["code"] == "self-unused"]
    assert [(d["nodeId"], d["args"], d["severity"]) for d in hints] == [
        (log_retry, {"method": "_log_retry"}, "information")
    ]
    assert hints[0]["range"]["start"] == {"line": 35, "character": 8}
    # The state matrix marks its row: _log_retry is a row of the matrix, and touches no attribute.
    matrix = props(anatomy, CLIENT)["matrix"]
    assert log_retry in matrix["rows"]
    assert [cell for cell in matrix["cells"] if cell["row"] == log_retry] == []


def test_the_class_range(anatomy: GraphDocument) -> None:
    """The class spans 5:0 to 39:36, its name 5:6 to 5:20 (the corrected example of WP01)."""
    client = node(anatomy, CLIENT)
    assert (client["range"]["start"], client["range"]["end"]) == (
        {"line": 5, "character": 0},
        {"line": 39, "character": 36},
    )
    assert (client["selectionRange"]["start"], client["selectionRange"]["end"]) == (
        {"line": 5, "character": 6},
        {"line": 5, "character": 20},
    )
    assert anatomy["focus"] == f"{CLIENT}.get"
