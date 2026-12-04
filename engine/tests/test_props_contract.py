"""The props contract on every engine result that the tests keep (P1-037, P1-047, WP11).

Every snapshot of a result in tests/snapshots/ and every shared example of a result: the props of
each node and each edge fit the def that NodePropsByKind and EdgePropsByKind of
shared/graph-schema.json give their kind, and no node claims an author. The defs are looked up
in those two mappings, not in the dependentSchemas that bind props to kinds inside Node and Edge,
so the check does not repeat the schema's own binding (test_schema_conformance.py keeps the two in
step). A props key that the contract lacks fails here, whichever test wrote the snapshot.
"""

from __future__ import annotations

from functools import cache
from pathlib import Path
from typing import Any, Final

import pytest
import support
from jsonschema import Draft202012Validator

JsonObject = dict[str, Any]

# Snapshot folders that hold no engine results: the host scanner's expected definitions and the
# ids of the built-in side-effect rules. Every other folder holds results only.
NOT_RESULTS: Final = frozenset({"scanner", "rules"})
# The shared examples that are no engine results.
NOT_RESULT_EXAMPLES: Final = frozenset({"initialize-result.json"})
# The views the Python analyses produce (the host sets stateMatrix on a class anatomy).
PYTHON_VIEWS: Final = {"classAnatomy", "callGraph", "controlFlow", "moduleGraph"}


def result_files() -> list[Path]:
    snapshots = [
        path
        for path in support.SNAPSHOT_DIR.rglob("*.json")
        if path.relative_to(support.SNAPSHOT_DIR).parts[0] not in NOT_RESULTS
    ]
    examples = [
        path for path in support.EXAMPLES_DIR.glob("*.json") if path.name not in NOT_RESULT_EXAMPLES
    ]
    return sorted(snapshots) + sorted(examples)


def file_id(path: Path) -> str:
    return path.relative_to(support.REPO_ROOT).as_posix()


FILES: Final = result_files()


@pytest.fixture(scope="module")
def schema() -> JsonObject:
    loaded: JsonObject = support.load_json(support.GRAPH_SCHEMA)
    return loaded


def props_defs(schema: JsonObject, mapping: str) -> dict[str, str]:
    """Kind -> name of its props def, from NodePropsByKind or EdgePropsByKind."""
    properties: dict[str, JsonObject] = schema["$defs"][mapping]["properties"]
    return {kind: entry["$ref"].removeprefix("#/$defs/") for kind, entry in properties.items()}


@cache
def _validator(definition: str) -> Draft202012Validator:
    schema: JsonObject = support.load_json(support.GRAPH_SCHEMA)
    return support.validator(schema, definition)


def props_errors(definition: str, props: object) -> list[str]:
    errors = sorted(_validator(definition).iter_errors(props), key=str)
    return [f"{list(error.absolute_path)}: {error.message}" for error in errors]


def nodes_of(result: JsonObject) -> list[JsonObject]:
    if "nodes" in result:
        found: list[JsonObject] = result["nodes"]
        return found
    if "symbols" in result:
        symbols: list[JsonObject] = result["symbols"]
        return symbols
    return []


def test_the_files_are_results(schema: JsonObject) -> None:
    """Every snapshot outside NOT_RESULTS is a schema-valid result, and the snapshots cover every
    view of the Python analyses and diff/compare."""
    assert len(FILES) > 30, [file_id(path) for path in FILES]
    views: set[str] = set()
    definitions: set[str | None] = set()
    for path in FILES:
        result = support.load_json(path)
        definition = support.result_definition(result)
        support.assert_valid(schema, definition, result)
        definitions.add(definition)
        if definition is None:
            views.add(result["view"])
    assert views == PYTHON_VIEWS
    assert definitions == {None, "ChangeSummary"}


@pytest.mark.parametrize("path", FILES, ids=file_id)
def test_the_props_of_every_node_and_edge_fit_their_kind(schema: JsonObject, path: Path) -> None:
    """P1-037: props absent count as empty props, so kinds whose def requires keys (attribute,
    external, unresolved) must carry them."""
    result = support.load_json(path)
    node_defs = props_defs(schema, "NodePropsByKind")
    edge_defs = props_defs(schema, "EdgePropsByKind")
    checked = 0
    for owner, defs, items in (
        ("node", node_defs, nodes_of(result)),
        ("edge", edge_defs, result.get("edges", [])),
    ):
        for item in items:
            assert item["kind"] in defs, (owner, item["kind"])
            errors = props_errors(defs[item["kind"]], item.get("props", {}))
            assert not errors, (owner, item["id"], errors)
            checked += 1
    assert checked or result.get("diagnostics"), "a result without nodes says why"


@pytest.mark.parametrize("path", FILES, ids=file_id)
def test_no_node_claims_an_author(path: Path) -> None:
    """P1-047: Phase 1 never says that code was written by an AI or by a person."""
    for node in nodes_of(support.load_json(path)):
        assert "attribution" not in node, node["id"]
