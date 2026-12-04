"""diff/compare through the engine (WP10): the outline without a base, which covers the spec's
python/analyzeFile (P1-019), the comparison with a base (P1-041, P1-042, P1-049, P1-157) and
schema-valid ChangeSummaries without attribution (P1-047)."""

from __future__ import annotations

from typing import Any

import pytest
import support
from support import EngineHarness

from hearback_engine.protocol import ErrorCode, ErrorKind

FIXTURES = support.FIXTURES_DIR / "python"
PAIRS = FIXTURES / "changes"
RETRYING_CLIENT = FIXTURES / "retrying_client.py"
REVISION = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"
ROOT = "/w"


def compare(
    engine: EngineHarness,
    graph_schema: dict[str, Any],
    source: dict[str, Any],
    base: dict[str, Any] | None = None,
) -> dict[str, Any]:
    params: dict[str, Any] = {"language": "python", "source": source, "workspace": {"root": ROOT}}
    if base is not None:
        params["base"] = base
    response = engine.call("diff/compare", params)
    assert "result" in response, response
    result: dict[str, Any] = response["result"]
    support.assert_valid(graph_schema, "ChangeSummary", result)
    for node in result["symbols"]:
        assert "attribution" not in node, node["id"]
    return result


def by_id(summary: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {node["id"]: node for node in summary["symbols"]}


def test_without_a_base_the_outline_of_the_file(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    text = RETRYING_CLIENT.read_text(encoding="utf-8")
    summary = compare(initialized, graph_schema, {"file": "/w/shop/client.py", "text": text})
    assert summary["file"] == "/w/shop/client.py"
    assert summary["module"] == "shop.client"
    assert "baseRevision" not in summary
    assert "baseRevision" not in summary["meta"]
    assert summary["hunks"] == []
    assert summary["diagnostics"] == []
    nodes = summary["symbols"]
    assert [(node["id"], node["kind"]) for node in nodes[:4]] == [
        ("py:shop.client", "module"),
        ("py:shop.client.BaseClient", "class"),
        ("py:shop.client.BaseClient.__init__", "method"),
        ("py:shop.client.RetryingClient", "class"),
    ]
    assert len(nodes) == 11
    assert all("change" not in node and "changeDetail" not in node for node in nodes)
    timeout = by_id(summary)["py:shop.client.RetryingClient.timeout"]
    assert timeout["kind"] == "property"
    assert timeout["label"] == "timeout"
    assert timeout["parent"] == "py:shop.client.RetryingClient"
    # From the decorator; the name is the navigation target.
    assert timeout["range"]["start"] == {"line": 13, "character": 4}
    assert timeout["selectionRange"]["start"] == {"line": 14, "character": 8}
    assert nodes[0]["label"] == "shop.client"


def test_the_scenario_against_its_base(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    """P1-157 through the request: statuses, details, the ghost and the hunks."""
    base = RETRYING_CLIENT.read_text(encoding="utf-8")
    working = (PAIRS / "scenario" / "working.py").read_text(encoding="utf-8")
    summary = compare(
        initialized,
        graph_schema,
        {"file": "/w/retrying_client.py", "text": working},
        {"revision": REVISION, "text": base},
    )
    assert summary["baseRevision"] == REVISION
    assert summary["meta"]["baseRevision"] == REVISION
    nodes = by_id(summary)
    assert nodes["py:retrying_client.RetryingClient._send"]["change"] == "modified"
    assert nodes["py:retrying_client.RetryingClient.get"]["changeDetail"] == {
        "formattingOnly": True
    }
    ghost = nodes["py:retrying_client.RetryingClient._log_retry"]
    assert ghost["change"] == "deleted"
    assert ghost["range"]["revision"] == REVISION
    assert ghost["range"]["file"] == "/w/retrying_client.py"
    assert ghost["range"]["start"]["line"] == 35
    assert summary["hunks"] == [
        {"base": {"start": 20, "count": 1}, "working": {"start": 20, "count": 5}},
        {"base": {"start": 33, "count": 4}, "working": {"start": 37, "count": 2}},
    ]


def test_a_black_style_reformat(initialized: EngineHarness, graph_schema: dict[str, Any]) -> None:
    """P1-042: the reformat pair through the request."""
    summary = compare(
        initialized,
        graph_schema,
        {"file": "/w/retrying_client.py", "text": RETRYING_CLIENT.read_text(encoding="utf-8")},
        {"revision": REVISION, "text": (PAIRS / "reformat" / "base.py").read_text("utf-8")},
    )
    assert {node["change"] for node in summary["symbols"]} == {"unchanged"}
    assert all(node["changeDetail"] == {"formattingOnly": True} for node in summary["symbols"])
    assert summary["hunks"]


def test_a_renamed_file(initialized: EngineHarness, graph_schema: dict[str, Any]) -> None:
    """P1-049: the base of a renamed file keeps its old path; its ids map to the new module."""
    summary = compare(
        initialized,
        graph_schema,
        {"file": "/w/new.py", "text": "def f():\n    return 2\n"},
        {
            "revision": REVISION,
            "file": "/w/old.py",
            "text": "def f():\n    return 2\n\ndef g(): pass\n",
        },
    )
    nodes = by_id(summary)
    assert nodes["py:new"]["change"] == "modified"
    assert nodes["py:new.f"]["change"] == "unchanged"
    assert nodes["py:new.g"]["change"] == "deleted"
    assert nodes["py:new.g"]["range"]["file"] == "/w/old.py"
    assert summary["module"] == "new"


def test_added_and_deleted_files(initialized: EngineHarness, graph_schema: dict[str, Any]) -> None:
    added = compare(
        initialized,
        graph_schema,
        {"file": "/w/a.py", "text": "def f():\n    pass\n"},
        {"revision": REVISION, "text": None},
    )
    assert [node["change"] for node in added["symbols"]] == ["added", "added"]
    assert added["hunks"] == [
        {"base": {"start": 0, "count": 0}, "working": {"start": 0, "count": 3}}
    ]
    deleted = compare(
        initialized,
        graph_schema,
        {"file": "/w/a.py", "text": None},
        {"revision": REVISION, "text": "def f():\n    pass\n"},
    )
    assert [(node["id"], node["change"]) for node in deleted["symbols"]] == [
        ("py:a", "deleted"),
        ("py:a.f", "deleted"),
    ]
    assert all(node["range"]["revision"] == REVISION for node in deleted["symbols"])
    gone = compare(initialized, graph_schema, {"file": "/w/a.py", "text": None})
    assert gone["symbols"] == []


def test_syntax_errors_on_either_side(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    broken_base = compare(
        initialized,
        graph_schema,
        {"file": "/w/a.py", "text": "def f():\n    pass\n"},
        {"revision": REVISION, "text": "def f(:\n"},
    )
    [problem] = broken_base["diagnostics"]
    assert problem["code"] == "base-syntax-error"
    assert problem["range"]["revision"] == REVISION
    assert all("change" not in node for node in broken_base["symbols"])
    assert broken_base["hunks"]
    broken_working = compare(
        initialized,
        graph_schema,
        {"file": "/w/a.py", "text": "def f(:\n"},
        {"revision": REVISION, "text": "def f():\n    pass\n"},
    )
    assert [problem["code"] for problem in broken_working["diagnostics"]] == ["syntax-error"]
    assert [node["id"] for node in broken_working["symbols"]] == ["py:a"]
    assert "change" not in broken_working["symbols"][0]


def test_crlf_only(initialized: EngineHarness, graph_schema: dict[str, Any]) -> None:
    text = RETRYING_CLIENT.read_text(encoding="utf-8")
    summary = compare(
        initialized,
        graph_schema,
        {"file": "/w/retrying_client.py", "text": text.replace("\n", "\r\n")},
        {"revision": REVISION, "text": text},
    )
    assert {node["change"] for node in summary["symbols"]} == {"unchanged"}
    assert all("changeDetail" not in node for node in summary["symbols"])
    assert summary["hunks"] == []


def test_the_saved_file_is_read_when_the_host_sends_no_text(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    params = {"file": str(RETRYING_CLIENT)}
    response = initialized.call(
        "diff/compare",
        {
            "language": "python",
            "source": params,
            "base": {"revision": REVISION, "text": RETRYING_CLIENT.read_text(encoding="utf-8")},
            "workspace": {"root": str(FIXTURES)},
        },
    )
    summary = response["result"]
    support.assert_valid(graph_schema, "ChangeSummary", summary)
    assert {node["change"] for node in summary["symbols"]} == {"unchanged"}
    assert summary["module"] == "retrying_client"


@pytest.mark.parametrize(
    ("params", "detail"),
    [
        ({"language": "sql", "source": {"file": "/w/a.py"}}, "language"),
        ({"language": "python"}, "source"),
        (
            {"language": "python", "source": {"file": "/w/a.py"}, "base": {"revision": REVISION}},
            "text",
        ),
    ],
)
def test_invalid_params_are_rejected(
    initialized: EngineHarness, params: dict[str, Any], detail: str
) -> None:
    response = initialized.call("diff/compare", params)
    assert response["error"]["code"] == ErrorCode.INVALID_PARAMS, response
    assert response["error"]["data"]["kind"] == ErrorKind.INVALID_PARAMS
    assert detail in response["error"]["data"]["detail"]
