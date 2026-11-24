"""The JSON snapshot helper of the engine tests (P1-014)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import support

from hearback_engine import graph

FIXTURES = support.FIXTURES_DIR


def document(file: str, *, duration: float = 12.5) -> graph.GraphDocument:
    result = graph.empty_document("classAnatomy", duration_ms=duration)
    start = graph.position(0, 0)
    result["nodes"] = [
        {
            "id": "py:größe",
            "kind": "module",
            "label": "größe",
            "range": graph.text_range(file, start, graph.position(3, 0)),
        }
    ]
    return result


def test_normalization() -> None:
    value = {
        "meta": {"engineVersion": "1.2.3", "durationMs": 81.25},
        "nested": [{"durationMs": 3}],
        "files": [
            f"{FIXTURES}/python/a.py",
            f"{FIXTURES.as_posix()}/python/b.py",
            str(FIXTURES),
            f"see {FIXTURES}/python/d.py and /elsewhere/e.py",
            "/elsewhere/e.py",
        ],
        "count": 2,
    }
    assert support.normalize_snapshot(value) == {
        "meta": {"engineVersion": "<engine>", "durationMs": 0},
        "nested": [{"durationMs": 0}],
        "files": [
            "<fixtures>/python/a.py",
            "<fixtures>/python/b.py",
            "<fixtures>",
            "see <fixtures>/python/d.py and /elsewhere/e.py",
            "/elsewhere/e.py",
        ],
        "count": 2,
    }


def test_windows_paths_with_either_separator() -> None:
    roots = ["C:\\work\\engine\\tests\\fixtures", "C:/work/engine/tests/fixtures"]
    paths = [
        "C:\\work\\engine\\tests\\fixtures\\python\\a.py",
        "C:/work/engine/tests/fixtures/python/b.py",
        "C:\\other\\c.py",
    ]
    assert support.normalize_snapshot(paths, roots=roots) == [
        "<fixtures>/python/a.py",
        "<fixtures>/python/b.py",
        "C:\\other\\c.py",
    ]


def test_fixture_roots() -> None:
    roots = support.fixture_roots()
    assert str(FIXTURES) in roots
    assert FIXTURES.as_posix() in roots
    assert [len(root) for root in roots] == sorted((len(root) for root in roots), reverse=True)


def test_rendering() -> None:
    assert support.render_snapshot({"b": 1, "a": ["größe"]}) == (
        '{\n  "a": [\n    "größe"\n  ],\n  "b": 1\n}\n'
    )


def test_result_definitions() -> None:
    assert support.result_definition(graph.empty_document("callGraph")) is None
    assert support.result_definition({"hunks": [], "symbols": []}) == "ChangeSummary"
    assert support.result_definition({"parsed": 0}) == "IndexResult"
    with pytest.raises(AssertionError, match="not an engine result"):
        support.result_definition([])


def snapshots(directory: Path, graph_schema: dict[str, Any], *, update: bool) -> support.Snapshot:
    return support.Snapshot(directory, schema=graph_schema, update=update)


def test_a_missing_snapshot_fails(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    check = snapshots(tmp_path, graph_schema, update=False)
    with pytest.raises(AssertionError, match="missing; run pytest --snapshot-update"):
        check("orders", document(f"{FIXTURES}/python/orders.py"))


def test_update_writes_and_the_next_run_compares(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    file = f"{FIXTURES}/python/orders.py"
    snapshots(tmp_path / "test_x", graph_schema, update=True)("orders", document(file))
    written = (tmp_path / "test_x" / "orders.json").read_bytes()
    assert b"\r" not in written
    assert written.endswith(b"}\n")
    assert '"file": "<fixtures>/python/orders.py"' in written.decode("utf-8")
    assert '"durationMs": 0' in written.decode("utf-8")
    # Another duration and engine version still match.
    snapshots(tmp_path / "test_x", graph_schema, update=False)(
        "orders", document(file, duration=99.0)
    )


def test_a_different_result_fails_with_a_diff(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    file = f"{FIXTURES}/python/orders.py"
    snapshots(tmp_path, graph_schema, update=True)("orders", document(file))
    changed = document(file)
    changed["nodes"][0]["label"] = "orders"
    with pytest.raises(AssertionError, match="differs") as caught:
        snapshots(tmp_path, graph_schema, update=False)("orders", changed)
    assert '-      "label": "größe",' in str(caught.value)
    assert '+      "label": "orders",' in str(caught.value)


def test_every_snapshot_is_validated(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    invalid = document(f"{FIXTURES}/python/orders.py")
    invalid["nodes"][0]["kind"] = "gadget"  # type: ignore[typeddict-item]
    for update in (True, False):
        with pytest.raises(AssertionError, match="gadget"):
            snapshots(tmp_path, graph_schema, update=update)("orders", invalid)
    assert not (tmp_path / "orders.json").exists()


def test_an_explicit_definition(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    result = {
        "schemaVersion": 2,
        "root": f"{FIXTURES}/python",
        "files": 0,
        "parsed": 0,
        "reused": 0,
        "diagnostics": [],
        "meta": graph.meta(),
    }
    check = snapshots(tmp_path, graph_schema, update=True)
    check("index", result, definition="IndexResult")
    assert '"root": "<fixtures>/python"' in (tmp_path / "index.json").read_text("utf-8")


@pytest.mark.parametrize("name", ["", "../escape", "a/b", ".hidden"])
def test_snapshot_names(tmp_path: Path, graph_schema: dict[str, Any], name: str) -> None:
    with pytest.raises(ValueError, match="invalid snapshot name"):
        snapshots(tmp_path, graph_schema, update=True).path(name)


def test_the_fixture(snapshot: support.Snapshot, pytestconfig: pytest.Config) -> None:
    assert snapshot.directory == support.SNAPSHOT_DIR / "test_support"
    assert snapshot.update is bool(pytestconfig.getoption(support.SNAPSHOT_UPDATE_OPTION))
