"""python/moduleGraph (P1-019, P1-022, P1-081 to P1-083, ADR 013).

ws_modgraph/ is the module graph's fixture: app.py imports the standard library, a third-party
package and the shop; shop/ is a regular package whose orders import their model for type
checkers only and their audit log only when an order is placed, which imports the orders at import
time (a soft cycle); ring/ is a namespace package whose a, b and c import each other at import time
(a hard cycle); plugins/loader.py imports by name. ws_imports/ adds every import form of P1-069.
Lines are zero-based.
"""

from __future__ import annotations

import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Final, cast

import pytest
import support
from support import EngineHarness

from hearback_engine.analysis import Job, Session
from hearback_engine.graph import MAX_LABEL, MAX_REASON, GraphDocument
from hearback_engine.protocol import ErrorCode, Method
from hearback_engine.python_analysis import module_graph
from hearback_engine.rpc import CancelToken, RequestCancelledError, RequestContext
from hearback_engine.workspace import MAX_FILE_BYTES

PYTHON: Final = support.FIXTURES_DIR / "python"
WS: Final = PYTHON / "ws_modgraph"
WS_IMPORTS: Final = PYTHON / "ws_imports"
LEGACY: Final = "unresolved:py:plugins.loader/plugins.legacy"
COMPUTED: Final = "unresolved:py:plugins.loader/importlib.import_module(f'plugins.{name}')"


def files_of(root: Path) -> list[str]:
    return sorted(str(path) for path in root.rglob("*.py"))


def graph(
    root: Path, *, files: list[str] | None = None, job: Job | None = None, **params: Any
) -> GraphDocument:
    request: Any = {
        "workspace": {"root": str(root), "files": files_of(root) if files is None else files}
    }
    request.update(params)
    return module_graph.analyze(request, job or support.analysis_job("python/moduleGraph"))


def valid(document: GraphDocument, schema: dict[str, Any]) -> GraphDocument:
    support.assert_valid(schema, None, document)
    return document


def ids(document: GraphDocument, *kinds: str) -> set[str]:
    return {node["id"] for node in document["nodes"] if not kinds or node["kind"] in kinds}


def node(document: GraphDocument, node_id: str) -> Any:
    found = [item for item in document["nodes"] if item["id"] == node_id]
    assert len(found) == 1, (node_id, sorted(ids(document)))
    return found[0]


def props(document: GraphDocument, node_id: str) -> Any:
    return node(document, node_id).get("props")


def edge(document: GraphDocument, source: str, target: str) -> Any:
    found = [e for e in document["edges"] if (e["source"], e["target"]) == (source, target)]
    assert len(found) == 1, (source, target, [e["id"] for e in document["edges"]])
    return found[0]


def edge_set(document: GraphDocument) -> dict[tuple[str, str], tuple[str, list[str]]]:
    """Every edge: its confidence and flags."""
    found: dict[tuple[str, str], tuple[str, list[str]]] = {}
    for item in document["edges"]:
        assert item["kind"] == "imports"
        assert item["id"] == f"e:imports:{item['source']}->{item['target']}"
        flags: list[str] = cast("Any", item).get("props", {}).get("flags", [])
        found[(item["source"], item["target"])] = (item["confidence"], flags)
    return found


def cycle_of(item: Any) -> Any:
    return item.get("props", {}).get("cycle")


def lines(item: Any) -> list[int]:
    return [where["start"]["line"] for where in item.get("evidence", [])]


def write(root: Path, files: dict[str, str]) -> list[str]:
    for relative, text in files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return files_of(root)


def cycles(document: GraphDocument) -> list[tuple[str, int, str]]:
    return [
        (d["args"]["kind"], d["args"]["count"], d["args"]["modules"])  # type: ignore[typeddict-item]
        for d in document["diagnostics"]
        if d["code"] == "import-cycle"
    ]


# --- The edge set (P1-081) ----------------------------------------------------------------------


def test_the_imports_edge_set(graph_schema: dict[str, Any]) -> None:
    """P1-081: every import of the fixture, the static ones that reach their module certain,
    with the deferred and typeOnly flags."""
    document = valid(graph(WS), graph_schema)
    assert edge_set(document) == {
        ("py:app", "py:json"): ("certain", []),
        ("py:app", "py:os"): ("certain", []),
        ("py:app", "py:requests"): ("certain", []),
        ("py:app", "py:shop"): ("certain", []),
        ("py:plugins.loader", "py:importlib"): ("certain", []),
        ("py:plugins.loader", LEGACY): ("unresolved", ["conditional"]),
        ("py:plugins.loader", "py:plugins.csv_export"): ("inferred", ["dynamic"]),
        ("py:plugins.loader", COMPUTED): ("unresolved", ["deferred", "dynamic"]),
        ("py:ring.a", "py:ring.b"): ("certain", []),
        ("py:ring.b", "py:ring.c"): ("certain", []),
        ("py:ring.c", "py:ring.a"): ("certain", []),
        ("py:shop", "py:shop.orders"): ("certain", []),
        ("py:shop.audit", "py:shop.orders"): ("certain", []),
        ("py:shop.orders", "py:typing"): ("certain", []),
        ("py:shop.orders", "py:shop.pricing"): ("certain", []),
        ("py:shop.orders", "py:shop.models"): ("certain", ["typeOnly"]),
        ("py:shop.orders", "py:shop.audit"): ("certain", ["deferred"]),
        ("py:shop.pricing", "py:shop.models"): ("certain", ["star"]),
        ("py:shop.pricing", "py:ujson"): ("certain", ["conditional"]),
        ("py:shop.pricing", "py:json"): ("certain", ["conditional"]),
    }
    # The evidence is the import statement; the edges come in the order of their modules.
    assert lines(edge(document, "py:shop.orders", "py:shop.audit")) == [12]
    assert lines(edge(document, "py:plugins.loader", "py:plugins.csv_export")) == [10]
    assert [e["source"] for e in document["edges"]][:4] == ["py:app"] * 4


def test_the_module_nodes_and_their_packages(graph_schema: dict[str, Any]) -> None:
    document = valid(graph(WS, focusFile=str(WS / "app.py")), graph_schema)
    assert document["view"] == "moduleGraph"
    assert document["focus"] == "py:app"
    assert [item["id"] for item in document["nodes"]][:13] == [
        "py:app",
        "py:plugins",
        "py:plugins.csv_export",
        "py:plugins.loader",
        "py:ring",
        "py:ring.a",
        "py:ring.b",
        "py:ring.c",
        "py:shop",
        "py:shop.audit",
        "py:shop.models",
        "py:shop.orders",
        "py:shop.pricing",
    ]
    shop = node(document, "py:shop")
    assert (shop["kind"], shop["label"], shop.get("props")) == (
        "module",
        "shop",
        {"packageInit": True},
    )
    assert "parent" not in shop
    orders = node(document, "py:shop.orders")
    assert (orders["label"], orders["parent"], orders.get("props")) == (
        "shop.orders",
        "py:shop",
        None,
    )
    assert orders["range"] == {
        "file": str(WS / "shop" / "orders.py"),
        "start": {"line": 0, "character": 0},
        "end": {"line": 16, "character": 0},
    }
    ring = node(document, "py:ring")
    assert (ring["kind"], ring["label"], ring["props"]) == ("package", "ring", {"namespace": True})
    assert "range" not in ring
    assert node(document, "py:ring.a")["parent"] == "py:ring"
    # A future statement draws no edge.
    assert not [item for item in document["edges"] if item["source"] == "py:shop.models"]


def test_flags_hold_only_when_every_statement_has_them(graph_schema: dict[str, Any]) -> None:
    """pkg/user.py imports pkg.sub at module level and again inside a function: no flag. Two
    names from one statement draw one edge."""
    document = valid(graph(WS_IMPORTS), graph_schema)
    user = "py:pkg.user"
    found = {
        target: value for (source, target), value in edge_set(document).items() if source == user
    }
    assert found == {
        "py:json": ("certain", []),
        "py:os": ("certain", []),
        "py:typing": ("certain", []),
        "py:requests": ("certain", []),
        "py:pkg.mod": ("certain", []),
        "py:pkg": ("certain", []),
        "py:pkg.x": ("certain", []),
        "py:pkg.cycle_a": ("certain", []),
        "py:pkg.helpers": ("certain", ["star"]),
        "py:pkg.sub": ("certain", []),
        "py:pkg.core": ("certain", ["typeOnly"]),
        "unresolved:py:pkg.user/.fast": ("unresolved", ["conditional"]),
        "py:pkg.slow": ("certain", ["conditional"]),
    }
    assert lines(edge(document, user, "py:pkg.sub")) == [14, 26]
    assert lines(edge(document, user, "py:pkg")) == [9]
    assert node(document, "unresolved:py:pkg.user/.fast")["props"] == {
        "reasonCode": "module-not-found",
        "args": {"module": ".fast"},
        "expression": ".fast",
    }
    # Relative imports without a parent package, and beyond the top-level package.
    assert edge_set(document)[("py:loose", "unresolved:py:loose/.")] == ("unresolved", [])
    deep = "py:pkg.deep.inner"
    assert edge(document, deep, "unresolved:py:pkg.deep.inner/...beyond")["confidence"] == (
        "unresolved"
    )
    assert edge(document, deep, "py:pkg.mod")["confidence"] == "certain"
    # A re-export cycle is an import cycle too.
    assert cycles(document) == [("hard", 2, "pkg.cycle_a → pkg.cycle_b → pkg.cycle_a")]


def test_a_from_import_names_a_submodule_or_its_module(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "app.py": "from pkg import sub, helper\nfrom pkg.sub import *\nfrom ns import part\n",
            "pkg/__init__.py": "def helper():\n    pass\n",
            "pkg/sub.py": "",
            "ns/part.py": "",
        },
    )
    document = graph(tmp_path)
    assert set(edge_set(document)) == {
        ("py:app", "py:pkg.sub"),  # the submodule
        ("py:app", "py:pkg"),  # a name of the package
        ("py:app", "py:ns.part"),
    }
    assert edge_set(document)[("py:app", "py:pkg.sub")] == ("certain", [])


# --- Cycles (P1-082) ----------------------------------------------------------------------------


def test_a_ring_of_three_modules_is_a_hard_cycle() -> None:
    """P1-082: in a → b → c → a all three edges are cyclic."""
    document = graph(WS)
    for source, target in (("a", "b"), ("b", "c"), ("c", "a")):
        assert cycle_of(edge(document, f"py:ring.{source}", f"py:ring.{target}")) == {
            "index": 0,
            "kind": "hard",
        }
    diagnostic = document["diagnostics"][0]
    assert diagnostic == {
        "severity": "warning",
        "code": "import-cycle",
        "message": "Import cycle of 3 modules: ring.a → ring.b → ring.c → ring.a",
        "args": {"modules": "ring.a → ring.b → ring.c → ring.a", "count": 3, "kind": "hard"},
    }


def test_a_cycle_through_a_deferred_import_is_soft() -> None:
    document = graph(WS)
    soft = {"index": 1, "kind": "soft"}
    assert cycle_of(edge(document, "py:shop.orders", "py:shop.audit")) == soft
    assert cycle_of(edge(document, "py:shop.audit", "py:shop.orders")) == soft
    assert cycle_of(edge(document, "py:shop", "py:shop.orders")) is None
    assert cycles(document)[1] == ("soft", 2, "shop.audit → shop.orders → shop.audit")
    soft_diagnostic = document["diagnostics"][-1]
    assert soft_diagnostic["severity"] == "information"
    assert soft_diagnostic["message"] == (
        "Import cycle of 2 modules through deferred or type-only imports: "
        "shop.audit → shop.orders → shop.audit"
    )


def test_a_hard_cycle_inside_a_soft_one(tmp_path: Path) -> None:
    """a and b import each other at import time, b imports c in a function and c imports a."""
    write(
        tmp_path,
        {
            "a.py": "import b\n",
            "b.py": "import a\ndef f():\n    import c\n",
            "c.py": "import a\n",
            "d.py": "if TYPE_CHECKING:\n    import d\n",
            "e.py": "import e\n",
        },
    )
    document = graph(tmp_path)
    hard, soft = {"index": 0, "kind": "hard"}, {"index": 1, "kind": "soft"}
    assert cycle_of(edge(document, "py:a", "py:b")) == hard
    assert cycle_of(edge(document, "py:b", "py:a")) == hard
    assert cycle_of(edge(document, "py:b", "py:c")) == soft
    assert cycle_of(edge(document, "py:c", "py:a")) == soft
    assert cycle_of(edge(document, "py:d", "py:d")) == {"index": 2, "kind": "soft"}
    assert cycle_of(edge(document, "py:e", "py:e")) == {"index": 3, "kind": "hard"}
    assert cycles(document) == [
        ("hard", 2, "a → b → a"),
        ("soft", 3, "a → b → c → a"),
        ("soft", 1, "d → d"),
        ("hard", 1, "e → e"),
    ]


def test_a_cycle_that_is_no_simple_cycle_is_walked_through(tmp_path: Path) -> None:
    write(tmp_path, {"a.py": "import b\nimport c\n", "b.py": "import a\n", "c.py": "import a\n"})
    assert cycles(graph(tmp_path)) == [("hard", 3, "a → b → a → c → a")]


def test_the_walk_stays_inside_its_cycle(tmp_path: Path) -> None:
    write(tmp_path, {"a.py": "", "b.py": "import a\nimport c\n", "c.py": "import b\n"})
    document = graph(tmp_path)
    assert cycles(document) == [("hard", 2, "b → c → b")]
    assert cycle_of(edge(document, "py:b", "py:a")) is None


def test_the_walk_of_a_long_cycle_is_cut(tmp_path: Path) -> None:
    count = 120
    name = "module_with_a_rather_long_name_{:03}"
    write(
        tmp_path,
        {f"{name.format(i)}.py": f"import {name.format((i + 1) % count)}\n" for i in range(count)},
    )
    [(kind, found, walk)] = cycles(graph(tmp_path))
    assert (kind, found) == ("hard", count)
    assert len(walk) <= MAX_REASON
    first = name.format(0)
    assert walk.startswith(f"{first} → {name.format(1)} → ")
    assert walk.endswith(f" → … → {first}")


# --- Outside the workspace (P1-083) -------------------------------------------------------------


def test_packages_outside_the_workspace_collapse_into_one_node_each(
    graph_schema: dict[str, Any],
) -> None:
    """P1-083: json and os from the standard library, requests from a third party."""
    document = valid(graph(WS), graph_schema)
    assert ids(document, "external") == {
        "py:importlib",
        "py:json",
        "py:os",
        "py:requests",
        "py:typing",
        "py:ujson",
    }
    assert node(document, "py:json") == {
        "id": "py:json",
        "kind": "external",
        "label": "json",
        "props": {"group": "stdlib", "package": "json", "names": ["json"]},
    }
    assert props(document, "py:os") == {"group": "stdlib", "package": "os", "names": ["os.path"]}
    assert props(document, "py:requests") == {
        "group": "thirdParty",
        "package": "requests",
        "names": ["requests"],
    }
    assert props(document, "py:typing")["names"] == ["typing.TYPE_CHECKING"]


def test_a_portion_of_a_namespace_package_outside_the_workspace(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "google/myapp/x.py": "",
            "app.py": "import google.protobuf\nfrom google import protobuf\n"
            "from google.protobuf.message import Message\nimport google.myapp.x\n",
        },
    )
    document = graph(tmp_path)
    assert node(document, "py:google.protobuf") == {
        "id": "py:google.protobuf",
        "kind": "external",
        "label": "google.protobuf",
        "parent": "py:google",
        "props": {
            "group": "thirdParty",
            "package": "google",
            "names": ["google.protobuf", "google.protobuf.message.Message"],
        },
    }
    assert edge_set(document) == {
        ("py:app", "py:google.protobuf"): ("inferred", []),
        ("py:app", "py:google.myapp.x"): ("certain", []),
    }
    assert lines(edge(document, "py:app", "py:google.protobuf")) == [0, 1, 2]
    assert node(document, "py:google")["kind"] == "package"


# --- Dynamic imports ----------------------------------------------------------------------------


def test_dynamic_imports_are_inferred_and_computed_names_unresolved(
    graph_schema: dict[str, Any],
) -> None:
    document = valid(graph(WS), graph_schema)
    assert node(document, COMPUTED) == {
        "id": COMPUTED,
        "kind": "unresolved",
        "label": 'importlib.import_module(f"plugins.{name}")',
        "reason": "The module name is computed at run time.",
        "props": {
            "reasonCode": "computed-import",
            "expression": 'importlib.import_module(f"plugins.{name}")',
        },
    }
    assert node(document, LEGACY)["props"] == {
        "reasonCode": "module-not-found",
        "args": {"module": "plugins.legacy"},
        "expression": "plugins.legacy",
    }
    assert node(document, LEGACY)["reason"] == (
        "No workspace file provides the module plugins.legacy."
    )


def test_a_dynamic_import_of_an_external_module(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "app.py": "import importlib\nimport yaml\n"
            "def load():\n    return importlib.import_module('yaml.loader')\n"
            "X = __import__('missing', level=1)\n",
        },
    )
    document = graph(tmp_path)
    assert edge_set(document)[("py:app", "py:yaml")] == ("certain", [])
    assert props(document, "py:yaml")["names"] == ["yaml", "yaml.loader"]
    assert edge_set(document)[("py:app", "unresolved:py:app/.missing")] == (
        "unresolved",
        ["dynamic"],
    )


def test_a_static_import_is_surer_than_a_dynamic_one(tmp_path: Path) -> None:
    """The edge is as sure as its surest statement, in source order; a namespace package is a
    target of its own, inside the node of its package."""
    write(
        tmp_path,
        {
            "app.py": "import importlib\nPLUGIN = importlib.import_module('tools.plugin')\n"
            "import tools.plugin\nimport tools.sub\n",
            "tools/plugin.py": "",
            "tools/sub/x.py": "",
        },
    )
    document = graph(tmp_path, scopes=[str(tmp_path / "app.py")])
    assert edge_set(document) == {
        ("py:app", "py:importlib"): ("certain", []),
        ("py:app", "py:tools.plugin"): ("certain", []),
        ("py:app", "py:tools.sub"): ("certain", []),
    }
    assert lines(edge(document, "py:app", "py:tools.plugin")) == [1, 2]
    assert node(document, "py:tools.sub")["parent"] == "py:tools"
    assert props(document, "py:tools") == {"namespace": True}
    assert "py:tools.sub.x" not in ids(document)


def test_texts_copied_from_the_source_are_cut(tmp_path: Path) -> None:
    long = "x" * 5_000
    write(
        tmp_path,
        {"app.py": f"import {long}.y\nimport importlib\nimportlib.import_module('{long}')\n"},
    )
    document = graph(tmp_path)
    external = node(document, f"py:{long}")
    assert external["label"] == "x" * (MAX_LABEL - 1) + "…"
    assert external["props"]["names"] == ["x" * (MAX_LABEL - 1) + "…"]
    assert external["props"]["package"] == long


@pytest.mark.skipif(sys.version_info < (3, 15), reason="lazy imports need Python 3.15")
def test_a_lazy_import_makes_a_soft_cycle(tmp_path: Path) -> None:
    write(tmp_path, {"a.py": "lazy import b\n", "b.py": "lazy from a import x\n"})
    document = graph(tmp_path)
    assert edge_set(document) == {
        ("py:a", "py:b"): ("certain", ["lazy"]),
        ("py:b", "py:a"): ("certain", ["lazy"]),
    }
    assert cycles(document) == [("soft", 2, "a → b → a")]


# --- Scopes and the focus -----------------------------------------------------------------------


def test_scopes_limit_the_modules_whose_imports_are_drawn(graph_schema: dict[str, Any]) -> None:
    document = valid(graph(WS, scopes=[str(WS / "ring")]), graph_schema)
    assert ids(document) == {"py:ring", "py:ring.a", "py:ring.b", "py:ring.c"}
    assert len(document["edges"]) == 3
    # Several folders and files selected in the Explorer; targets outside them are nodes without
    # edges of their own, inside the nodes of their packages.
    document = valid(
        graph(WS, scopes=[str(WS / "shop" / "orders.py"), str(WS / "plugins") + os.sep]),
        graph_schema,
    )
    sources = {item["source"] for item in document["edges"]}
    assert sources == {"py:shop.orders", "py:plugins.loader"}
    assert {"py:shop", "py:shop.pricing", "py:shop.audit", "py:plugins.csv_export"} <= ids(document)
    assert "py:app" not in ids(document)
    # No cycle among the modules read: the audit log's own imports are not drawn.
    assert cycles(document) == []


def test_the_focus_file_is_always_read(graph_schema: dict[str, Any]) -> None:
    document = valid(
        graph(WS, scopes=[str(WS / "ring")], focusFile=str(WS / "app.py")), graph_schema
    )
    assert document["focus"] == "py:app"
    assert ("py:app", "py:shop") in edge_set(document)
    unknown = graph(WS, focusFile=str(WS / "elsewhere.py"))
    assert "focus" not in unknown
    assert unknown["diagnostics"][0]["code"] == "import-cycle"


def test_an_empty_list_of_scopes_is_the_whole_folder() -> None:
    assert ids(graph(WS, scopes=[])) == ids(graph(WS))


# --- Files without a text, and ids --------------------------------------------------------------


def test_modules_without_a_text_are_nodes_with_their_problem(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    files = write(
        tmp_path,
        {
            "app.py": "import big\nimport broken\nimport dirty\n",
            "broken.py": "import json\ndef f(:\n",
            "dirty.py": "",
        },
    )
    big = tmp_path / "big.py"
    big.write_bytes(b"# " + b"x" * MAX_FILE_BYTES + b"\n")
    files = sorted([*files, str(big)])
    document = valid(
        graph(
            tmp_path,
            files=files,
            workspace={
                "root": str(tmp_path),
                "files": files,
                "withheld": [{"file": str(tmp_path / "dirty.py"), "size": 2_000_000}],
            },
        ),
        graph_schema,
    )
    assert edge_set(document) == {
        ("py:app", "py:big"): ("certain", []),
        ("py:app", "py:broken"): ("certain", []),
        ("py:app", "py:dirty"): ("certain", []),
    }
    problems = [
        (d["code"], d.get("file") or d.get("range", {}).get("file"), d["nodeId"])
        for d in document["diagnostics"]
    ]
    assert problems == [
        ("file-too-large", str(big), "py:big"),
        ("syntax-error", str(tmp_path / "broken.py"), "py:broken"),
        ("file-too-large", str(tmp_path / "dirty.py"), "py:dirty"),
    ]
    withheld = document["diagnostics"][2]
    assert withheld.get("args") == {"size": 2_000_000, "limit": MAX_FILE_BYTES}
    assert node(document, "py:big")["range"]["end"] == {"line": 0, "character": 0}


def test_files_that_imports_cannot_reach_keep_ids_of_their_own(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    write(
        tmp_path,
        {
            "shop/__init__.py": "",
            "shop/orders.py": "",
            "shop.py": "import shop.orders\n",
            "sys.py": "import sys\n",
            "types/models.py": "import types\n",
            "app.py": "import shop\nimport sys\nimport types.models\n",
        },
    )
    document = valid(graph(tmp_path, focusFile=str(tmp_path / "shop.py")), graph_schema)
    assert document["focus"] == "py:shop~shop.py"
    assert edge_set(document) == {
        ("py:app", "py:shop"): ("certain", []),
        ("py:app", "py:sys"): ("certain", []),
        ("py:app", "py:types"): ("certain", []),
        ("py:shop~shop.py", "py:shop.orders"): ("certain", []),
        ("py:sys~sys.py", "py:sys"): ("certain", []),
        ("py:types.models~types/models.py", "py:types"): ("certain", []),
    }
    assert node(document, "py:sys")["kind"] == "external"
    assert "parent" not in node(document, "py:types.models~types/models.py")
    assert node(document, "py:shop.orders")["parent"] == "py:shop"
    # The reachable file comes first.
    order = [item["id"] for item in document["nodes"]]
    assert order.index("py:shop") < order.index("py:shop~shop.py")


def test_the_text_of_a_dirty_document_takes_precedence(tmp_path: Path) -> None:
    files = write(tmp_path, {"app.py": "import json\n"})
    overlay = {"file": str(tmp_path / "app.py"), "text": "import requests\n"}
    document = graph(
        tmp_path, workspace={"root": str(tmp_path), "files": files, "overlays": [overlay]}
    )
    assert set(edge_set(document)) == {("py:app", "py:requests")}


def test_a_deep_chain_of_packages_needs_no_recursion() -> None:
    """Directories below the root need no __init__.py, so each is a namespace package."""
    depth = 1_500
    path = "/w/" + "d/" * depth + "m.py"
    document = graph(
        Path("/w"),
        files=[],
        workspace={"root": "/w", "files": [], "overlays": [{"file": path, "text": "import os\n"}]},
    )
    assert len(document["nodes"]) == depth + 2
    deepest = node(document, "py:" + "d." * depth + "m")
    assert deepest["parent"] == "py:" + ".".join(["d"] * depth)


# --- Size, the index and cancellation -----------------------------------------------------------


def test_the_graph_is_cut_at_the_cap_keeping_the_focus(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    write(tmp_path, {f"m{i:03}.py": "import json\n" for i in range(600)})
    focus = str(tmp_path / "m599.py")
    document = valid(graph(tmp_path, focusFile=focus, options={"maxNodes": 50}), graph_schema)
    assert len(document["nodes"]) == 500
    assert document["meta"]["truncated"] is True
    assert document["focus"] == "py:m599"
    assert "py:m599" in ids(document)
    assert "py:m498" in ids(document)
    assert "py:m499" not in ids(document)
    assert document["diagnostics"][-1]["code"] == "graph-truncated"


def test_summaries_come_from_the_index(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    shutil.copytree(WS, root)
    files = files_of(root)
    for path in files:
        os.utime(path, ns=(1_600_000_000 * 10**9,) * 2)
    session = Session(support.AnalysisSettings())

    def job() -> Job:
        return Job(RequestContext(1, "python/moduleGraph", CancelToken()), session)

    first = graph(root, job=job())
    assert (session.index.stats.parsed, session.index.stats.reused) == (len(files), 0)
    reads = session.sources.stats.reads
    second = graph(root, job=job())
    assert second == first | {"meta": second["meta"]}
    assert session.index.stats.reused == len(files)
    assert session.sources.stats.reads == reads


def test_a_cancelled_request_stops() -> None:
    token = CancelToken()
    token.cancel()
    job = Job(RequestContext(1, "python/moduleGraph", token), Session(support.AnalysisSettings()))
    with pytest.raises(RequestCancelledError):
        graph(WS, job=job)


def generated_workspace(root: Path, count: int) -> list[str]:
    """``count`` modules in packages of 100, each importing its neighbors and the standard
    library, with a few functions to parse."""
    body = "".join(
        f"\n\ndef function_{n}(value):\n    if value > {n}:\n        return json.dumps(value)\n"
        f"    return [item for item in range(value) if item % {n + 2}]\n"
        for n in range(8)
    )
    for package in range(count // 100):
        (root / f"package_{package}").mkdir(parents=True)
        (root / f"package_{package}" / "__init__.py").write_text("", encoding="utf-8")
    for index in range(count - count // 100):
        package, other = index // 99, (index + 1) % (count - count // 100)
        text = (
            f"import json\nimport os.path\nfrom package_{other // 99} import module_{other}\n"
            + body
        )
        (root / f"package_{package}" / f"module_{index}.py").write_text(text, encoding="utf-8")
    return files_of(root)


def test_a_cancel_request_on_2000_files_answers_within_250_ms(tmp_path: Path) -> None:
    """P1-022: $/cancelRequest on a generated 2,000-file workspace answers -32800 within
    250 ms; the request checks for cancellation before each file it reads."""
    files = generated_workspace(tmp_path, 2_000)
    assert len(files) == 2_000
    harness = EngineHarness()
    try:
        harness.start()
        harness.initialize()
        params = {"workspace": {"root": str(tmp_path), "files": files}}
        harness.send(support.request(Method.MODULE_GRAPH, params, id=1))
        session = harness.engine.session
        deadline = time.monotonic() + 30
        while session._index is None or session._index.stats.parsed < 20:
            assert time.monotonic() < deadline, "the request did not start reading files"
            time.sleep(0.005)
        started = time.perf_counter()
        harness.send(support.notification(Method.CANCEL_REQUEST, {"id": 1}))
        response = harness.receive()
        elapsed = time.perf_counter() - started
        assert response["id"] == 1
        assert response["error"]["code"] == ErrorCode.REQUEST_CANCELLED, response
        assert elapsed < 0.25, f"{elapsed * 1000:.0f} ms"
        assert session._index.stats.parsed < 2_000
    finally:
        harness.close()


def test_the_engine_answers_with_a_valid_document(
    initialized: EngineHarness, graph_schema: dict[str, Any]
) -> None:
    response = initialized.call(
        Method.MODULE_GRAPH,
        {"workspace": {"root": str(WS), "files": files_of(WS)}, "options": {"maxNodes": 50}},
    )
    assert "result" in response, response
    result = response["result"]
    support.assert_valid(graph_schema, None, result)
    assert result["meta"]["durationMs"] > 0


# --- Snapshots ----------------------------------------------------------------------------------


def test_the_snapshot_of_the_fixture(snapshot: support.Snapshot) -> None:
    snapshot("ws_modgraph", graph(WS, focusFile=str(WS / "app.py")))


def test_the_snapshot_of_a_deleted_package_that_is_still_imported(
    snapshot: support.Snapshot,
) -> None:
    """The fixture with the shop package deleted while app.py still imports it (ADR 016): the
    import finds an external package py:shop now, and the package's modules come back as ghosts
    inside the ghost py:shop~module of its __init__.py. The webview lays it out flat and with
    package boxes (ModuleGraphView.test.tsx)."""
    shop = sorted((WS / "shop").glob("*.py"))
    revision = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"
    document = graph(
        WS,
        workspace={
            "root": str(WS),
            "files": [path for path in files_of(WS) if Path(path) not in shop],
            "baseRevision": revision,
            "bases": [
                {
                    "file": str(path),
                    "base": {"revision": revision, "text": path.read_text(encoding="utf-8")},
                }
                for path in shop
            ],
        },
        focusFile=str(WS / "app.py"),
    )
    nodes = {item["id"]: item for item in document["nodes"]}
    assert (nodes["py:shop"]["kind"], nodes["py:shop"]["change"]) == ("external", "added")
    assert (nodes["py:shop~module"]["kind"], nodes["py:shop~module"]["change"]) == (
        "module",
        "deleted",
    )
    members = sorted(node_id for node_id, item in nodes.items() if item.get("parent"))
    assert members == [
        "py:plugins.csv_export",
        "py:plugins.loader",
        "py:ring.a",
        "py:ring.b",
        "py:ring.c",
        "py:shop.audit",
        "py:shop.models",
        "py:shop.orders",
        "py:shop.pricing",
    ]
    assert {nodes[node_id]["parent"] for node_id in members if node_id.startswith("py:shop.")} == {
        "py:shop~module"
    }
    snapshot("ws_modgraph_shop_deleted", document)


def test_the_snapshot_of_the_retrying_client(snapshot: support.Snapshot) -> None:
    client = str(PYTHON / "retrying_client.py")
    document = graph(PYTHON, files=[client], focusFile=client)
    assert [item["id"] for item in document["nodes"]] == ["py:retrying_client"]
    assert (document["edges"], document["diagnostics"]) == ([], [])
    snapshot("retrying_client", document)
