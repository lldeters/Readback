"""The analysis requests through the engine: schema-valid results (P1-019), the props contract
(P1-047) and lazy imports (P1-028)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Final

import pytest
import support
from support import EngineHarness

from hearback_engine.analysis import ANALYSES
from hearback_engine.protocol import ErrorCode, ErrorKind

PYTHON = support.FIXTURES_DIR / "python"
FILES = sorted(str(path) for path in PYTHON.glob("*.py"))
# The params def of each analysis request (engine-protocol.schema.json, ADR 012 order).
PARAMS: Final = {
    "python/classAnatomy": "ClassAnatomyParams",
    "python/callGraph": "CallGraphParams",
    "python/controlFlow": "ControlFlowParams",
    "python/moduleGraph": "ModuleGraphParams",
    "python/indexFiles": "IndexFilesParams",
    "diff/compare": "DiffCompareParams",
}
# What a node of each kind may carry in props (graph-schema.json, NodeProps by kind).
PROPS_DEFINITIONS: Final = {
    "class": "ClassProps",
    "method": "FunctionProps",
    "function": "FunctionProps",
    "attribute": "AttributeProps",
    "property": "PropertyProps",
    "unresolved": "UnresolvedProps",
}


def fixture_params(name: str, **params: Any) -> dict[str, Any]:
    request = {
        "source": {"file": str(PYTHON / f"{name}.py")},
        "workspace": {"root": str(PYTHON), "files": FILES},
    }
    request.update(params)
    return request


@pytest.mark.parametrize("method", [entry.method for entry in ANALYSES])
def test_every_analysis_answers_its_params_example_with_a_valid_result(
    initialized: EngineHarness, graph_schema: dict[str, Any], method: str
) -> None:
    """P1-019: every registered method, with every optional param set."""
    params = support.PARAMS_EXAMPLES[PARAMS[method]]
    response = initialized.call(method, params)
    assert "result" in response, response
    result = response["result"]
    support.assert_valid(graph_schema, support.result_definition(result), result)


@pytest.mark.parametrize(
    "params",
    [
        fixture_params("retrying_client", position={"line": 17, "character": 8}),
        fixture_params("anatomy_cases", symbol="py:anatomy_cases.Store", options={"maxNodes": 50}),
        fixture_params("anatomy_bases"),
        {"source": {"file": "/w/m.py", "text": "class A(:\n"}},
        {"source": {"file": "/w/gone.py", "text": None}, "workspace": {"root": "/w", "files": []}},
    ],
    ids=["retrying_client", "anatomy_cases", "anatomy_bases", "syntax-error", "deleted"],
)
def test_class_anatomy_results_are_schema_valid(
    initialized: EngineHarness, graph_schema: dict[str, Any], params: dict[str, Any]
) -> None:
    response = initialized.call("python/classAnatomy", params)
    assert "result" in response, response
    result = response["result"]
    support.assert_valid(graph_schema, None, result)
    assert result["view"] == "classAnatomy"
    assert result["meta"]["durationMs"] >= 0


@pytest.mark.parametrize(
    ("params", "detail"),
    [
        ({}, "source"),
        ({"source": {"file": ""}}, "file"),
        ({"source": {"file": "/w/a.py"}, "options": {"maxNodes": 10}}, "maxNodes"),
        ({"source": {"file": "/w/a.py"}, "position": {"line": -1, "character": 0}}, "line"),
    ],
)
def test_invalid_class_anatomy_params_are_rejected(
    initialized: EngineHarness, params: dict[str, Any], detail: str
) -> None:
    response = initialized.call("python/classAnatomy", params)
    assert response["error"]["code"] == ErrorCode.INVALID_PARAMS, response
    assert response["error"]["data"]["kind"] == ErrorKind.INVALID_PARAMS
    assert detail in response["error"]["data"]["detail"]


def test_props_contract(initialized: EngineHarness, graph_schema: dict[str, Any]) -> None:
    """P1-047: the props of every node fit the props of its kind, and no node carries an
    attribution: Phase 1 never claims that code was written by an AI or a person."""
    for request_id, name in enumerate(("retrying_client", "anatomy_cases"), start=1):
        result = initialized.call("python/classAnatomy", fixture_params(name), id=request_id)
        nodes = result["result"]["nodes"]
        assert {node["kind"] for node in nodes} <= set(PROPS_DEFINITIONS)
        for node in nodes:
            assert "attribution" not in node, node["id"]
            support.assert_valid(graph_schema, PROPS_DEFINITIONS[node["kind"]], node["props"])


WS_CALLS: Final = PYTHON / "ws_calls"
WS_CALLS_FILES: Final = sorted(str(path) for path in WS_CALLS.rglob("*.py"))
REVISION: Final = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"


def compared_requests() -> list[tuple[str, dict[str, Any]]]:
    """Every view and diff/compare on the P1-157 scenario, compared with its base."""
    base = (PYTHON / "retrying_client.py").read_text(encoding="utf-8")
    working = (PYTHON / "changes" / "scenario" / "working.py").read_text(encoding="utf-8")
    file = str(PYTHON / "retrying_client.py")
    source = {"file": file, "text": working}
    workspace = {
        "root": str(PYTHON),
        "files": FILES,
        "baseRevision": REVISION,
        "bases": [{"file": file, "base": {"revision": REVISION, "text": base}}],
    }
    symbol = "py:retrying_client.RetryingClient._request_with_retry"
    return [
        ("python/classAnatomy", {"source": source, "workspace": workspace}),
        (
            "python/callGraph",
            {
                "source": source,
                "symbol": symbol,
                "hops": 2,
                "direction": "both",
                "workspace": workspace,
                "options": {"useJedi": False},
            },
        ),
        (
            "python/controlFlow",
            {
                "source": source,
                "symbol": symbol,
                "base": {"revision": REVISION, "text": base},
                "workspace": {"root": str(PYTHON)},
            },
        ),
        ("python/moduleGraph", {"workspace": workspace}),
        (
            "diff/compare",
            {"language": "python", "source": source, "base": {"revision": REVISION, "text": base}},
        ),
    ]


def test_no_result_claims_an_author(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    """P1-047 in every view and in diff/compare, compared with a base: no node carries an
    attribution, and every result is schema-valid and names its base revision."""
    for request_id, (method, params) in enumerate(compared_requests(), start=1):
        response = initialized.call(method, params, id=request_id)
        assert "result" in response, response
        result = response["result"]
        support.assert_valid(graph_schema, support.result_definition(result), result)
        nodes = result["symbols"] if method == "diff/compare" else result["nodes"]
        assert nodes, method
        assert all("attribution" not in node for node in nodes), method
        assert result["meta"]["baseRevision"] == REVISION, method
        assert any(node.get("change") == "deleted" for node in nodes) or method in (
            "python/controlFlow",
            "python/moduleGraph",
        ), method


def call_graph_params(symbol: str, *, use_jedi: bool, hops: int = 1) -> dict[str, Any]:
    module = symbol.removeprefix("py:").rsplit(".", 1)[0]
    return {
        "source": {"file": str(WS_CALLS.joinpath(*module.split(".")).with_suffix(".py"))},
        "symbol": symbol,
        "hops": hops,
        "direction": "outgoing",
        "workspace": {"root": str(WS_CALLS), "files": WS_CALLS_FILES},
        "options": {"useJedi": use_jedi},
    }


def lazy_session(tmp_path: Path, *requests: tuple[str, dict[str, Any]]) -> tuple[Any, ...]:
    """The engine in a fresh process: initialize with a storage directory, ``requests`` (ids from
    1), shutdown and exit. Returns the loaded analysis libraries and the responses by id."""
    storage = tmp_path / "storage"
    storage.mkdir()
    messages = [
        support.request(
            "engine/initialize", support.initialize_params(storageDirectory=str(storage)), id=0
        ),
        *(
            support.request(method, params, id=request_id)
            for request_id, (method, params) in enumerate(requests, start=1)
        ),
        support.request("engine/shutdown", id=len(requests) + 1),
        support.notification("engine/exit"),
    ]
    report, answers, stderr = support.engine_session(messages, tmp_path, sandboxed=False)
    assert report["code"] == 0, stderr
    assert answers[0]["result"]["vendored"], "the vendored packages must be importable"
    errors = {key: answer["error"] for key, answer in answers.items() if "error" in answer}
    assert not errors, errors
    return report["modules"], answers


def test_only_jedi_resolution_imports_jedi_parso_or_sqlglot(vendored: Path, tmp_path: Path) -> None:
    """P1-028, P1-129: classAnatomy with useJedi true and false, controlFlow, moduleGraph,
    indexFiles, diff/compare, a call graph with useJedi false and one without an obj.method()
    call leave jedi, parso and sqlglot unloaded, although the vendored packages are importable."""
    anatomy = fixture_params("retrying_client")
    modules, answers = lazy_session(
        tmp_path,
        ("python/classAnatomy", {**anatomy, "options": {"useJedi": True}}),
        ("python/classAnatomy", {**anatomy, "options": {"useJedi": False}}),
        (
            "python/controlFlow",
            {
                "source": anatomy["source"],
                "symbol": "py:retrying_client.RetryingClient._send",
                "options": {"useJedi": True},
            },
        ),
        ("python/callGraph", call_graph_params("py:shop.orders.status", use_jedi=False)),
        ("python/callGraph", call_graph_params("py:shop.pricing.total", use_jedi=True)),
        (
            "python/moduleGraph",
            {
                "workspace": {"root": str(WS_CALLS), "files": WS_CALLS_FILES},
                "options": {"useJedi": True},
            },
        ),
        (
            "python/indexFiles",
            {"workspace": {"root": str(WS_CALLS), "files": WS_CALLS_FILES}},
        ),
        (
            "diff/compare",
            {
                "language": "python",
                "source": anatomy["source"],
                "base": {"revision": "0" * 40, "text": "class RetryingClient:\n    pass\n"},
                "options": {"useJedi": True},
            },
        ),
    )
    assert modules == []
    first, second = (answers[request_id]["result"] for request_id in (1, 2))
    ids = [node["id"] for node in first["nodes"]]
    assert "py:retrying_client.RetryingClient" in ids, json.dumps(first)[:300]
    assert [node["id"] for node in second["nodes"]] == ids
    status = answers[4]["result"]
    reasons = [
        node["props"]["reasonCode"] for node in status["nodes"] if node["kind"] == "unresolved"
    ]
    assert reasons == ["type-resolution-off"]


def test_the_first_obj_method_call_imports_jedi(vendored: Path, tmp_path: Path) -> None:
    """P1-129: Jedi loads with the first call site that needs it, and never sqlglot."""
    modules, answers = lazy_session(
        tmp_path, ("python/callGraph", call_graph_params("py:shop.orders.status", use_jedi=True))
    )
    assert {name.split(".")[0] for name in modules} == {"jedi", "parso"}
    edges = answers[1]["result"]["edges"]
    found = [edge for edge in edges if edge["target"] == "py:shop.client.Client.get"]
    assert [(edge["confidence"], edge["props"]) for edge in found] == [
        ("inferred", {"resolvedBy": "jedi"})
    ]
