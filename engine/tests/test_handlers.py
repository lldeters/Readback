"""The analysis requests through the engine: schema-valid results (P1-019), the props contract
(P1-047) and lazy imports (P1-028)."""

from __future__ import annotations

import json
import subprocess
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


# The engine in a fresh process, fed from a file: initialize, two classAnatomy requests, shutdown.
_LAZY_IMPORTS = """\
import io, sys
from pathlib import Path
sys.path[0:0] = [sys.argv[1], sys.argv[2]]
from hearback_engine.server import Engine
output = io.BytesIO()
with open(sys.argv[3], "rb") as requests:
    code = Engine(requests, output, sandboxed=False, vendor_dir=Path(sys.argv[2])).serve()
Path(sys.argv[4]).write_bytes(output.getvalue())
lazy = ("jedi", "parso", "sqlglot")
print(code, sorted(name for name in sys.modules if name.split(".")[0] in lazy))
"""


def test_class_anatomy_never_imports_jedi_parso_or_sqlglot(vendored: Path, tmp_path: Path) -> None:
    """P1-028: with useJedi true and with false, although the vendored packages are importable."""
    messages = [
        support.request("engine/initialize", support.initialize_params(), id=0),
        *(
            support.request(
                "python/classAnatomy",
                fixture_params("retrying_client", options={"useJedi": use_jedi}),
                id=request_id,
            )
            for request_id, use_jedi in ((1, True), (2, False))
        ),
        support.request("engine/shutdown", id=3),
        support.notification("engine/exit"),
    ]
    requests = tmp_path / "requests.bin"
    requests.write_bytes(b"".join(support.encode_frame(message) for message in messages))
    responses = tmp_path / "responses.bin"
    result = subprocess.run(
        [
            *support.isolated_python(_LAZY_IMPORTS),
            str(support.ENGINE_DIR),
            str(vendored),
            str(requests),
            str(responses),
        ],
        capture_output=True,
        check=True,
        text=True,
        env=support.sanitized_env(),
        timeout=60,
    )
    assert result.stdout.strip() == "0 []", result.stderr
    answers = {frame["id"]: frame for frame in support.split_frames(responses.read_bytes())}
    assert answers[0]["result"]["vendored"], "the vendored packages must be importable"
    first, second = (answers[request_id]["result"] for request_id in (1, 2))
    ids = [node["id"] for node in first["nodes"]]
    assert "py:retrying_client.RetryingClient" in ids, json.dumps(first)[:300]
    assert [node["id"] for node in second["nodes"]] == ids
