"""The state matrix of a class (P1-064, ADR 013)."""

from __future__ import annotations

from typing import Any

import support

from hearback_engine.graph import GraphDocument
from hearback_engine.python_analysis import class_anatomy
from hearback_engine.python_analysis.state_matrix import state_matrix

PYTHON = support.FIXTURES_DIR / "python"


def anatomy(name: str) -> GraphDocument:
    job = support.analysis_job("python/classAnatomy")
    files = sorted(str(path) for path in PYTHON.glob("*.py"))
    params: Any = {
        "source": {"file": str(PYTHON / f"{name}.py")},
        "workspace": {"root": str(PYTHON), "files": files},
    }
    return class_anatomy.analyze(params, job)


def matrix_of(document: GraphDocument, class_id: str) -> dict[str, Any]:
    node = next(node for node in document["nodes"] if node["id"] == class_id)
    matrix: dict[str, Any] = node["props"]["matrix"]  # type: ignore[typeddict-item]
    return matrix


def short(node_id: str) -> str:
    return node_id.rpartition(".")[2]


def test_reads_writes_and_mutations() -> None:
    matrix = state_matrix(
        ["m.a", "m.b", "m.c"],
        ["m.x", "m.y"],
        [
            ("m.b", "m.y", "reads"),
            ("m.a", "m.x", "writes"),
            ("m.b", "m.y", "mutates"),
            ("m.c", "m.x", "reads"),
            ("m.c", "base.z", "reads"),
            ("m.c", "other.w", "reads"),
            ("elsewhere", "m.x", "writes"),
            ("m.a", "base.z", "mutates"),
        ],
        inherited={"base.z"},
    )
    assert matrix == {
        "rows": ["m.a", "m.b", "m.c"],
        "columns": ["m.x", "m.y", "base.z"],
        "cells": [
            {"row": "m.a", "column": "m.x", "access": "W"},
            {"row": "m.a", "column": "base.z", "access": "W"},
            {"row": "m.b", "column": "m.y", "access": "RW"},
            {"row": "m.c", "column": "m.x", "access": "R"},
            {"row": "m.c", "column": "base.z", "access": "R"},
        ],
    }


def test_an_empty_class() -> None:
    assert state_matrix([], [], []) == {"rows": [], "columns": [], "cells": []}


def test_the_fixtures_matrix() -> None:
    """P1-064: the rows are the methods and properties, the columns the own attributes and the
    inherited session; get mutates _cache after reading it."""
    matrix = matrix_of(anatomy("retrying_client"), "py:retrying_client.RetryingClient")
    assert [short(row) for row in matrix["rows"]] == [
        "__init__",
        "timeout",
        "get",
        "_request_with_retry",
        "_send",
        "_log_retry",
        "call_by_name",
    ]
    assert matrix["columns"] == [
        "py:retrying_client.RetryingClient.max_retries",
        "py:retrying_client.RetryingClient._timeout",
        "py:retrying_client.RetryingClient._cache",
        "py:retrying_client.BaseClient.session",
    ]
    cells = [(short(c["row"]), short(c["column"]), c["access"]) for c in matrix["cells"]]
    assert cells == [
        ("__init__", "_timeout", "W"),
        ("__init__", "_cache", "W"),
        ("timeout", "_timeout", "R"),
        ("get", "_cache", "RW"),
        ("_request_with_retry", "max_retries", "R"),
        ("_send", "_timeout", "R"),
        ("_send", "session", "R"),
    ]


def test_nested_functions_count_for_their_method_and_accessors_for_their_property() -> None:
    document = anatomy("anatomy_cases")
    outer = matrix_of(document, "py:anatomy_cases.Outer")
    assert [(short(c["row"]), short(c["column"]), c["access"]) for c in outer["cells"]] == [
        ("__init__", "count", "W"),
        ("run", "count", "RW"),
    ]
    temperature = matrix_of(document, "py:anatomy_cases.Temperature")
    cells = [(short(c["row"]), short(c["column"]), c["access"]) for c in temperature["cells"]]
    assert cells == [("__init__", "_celsius", "W"), ("celsius", "_celsius", "RW")]
    fetcher = matrix_of(document, "py:anatomy_cases.Fetcher")
    assert fetcher["columns"] == ["py:anatomy_bases.Plugin.name"]
