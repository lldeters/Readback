"""Control flow (python/controlFlow, WP08): P1-019, P1-074 to P1-080 and P1-153 to P1-155 on the
fixtures cfg_cases.py and cfg_except_star.py."""

from __future__ import annotations

import sys
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any, cast

import pytest
import support

from hearback_engine import graph
from hearback_engine.analysis import Job, Session
from hearback_engine.graph import Edge, GraphDocument, Node
from hearback_engine.protocol import ControlFlowParams, ErrorCode, Method, TextPosition
from hearback_engine.python_analysis import control_flow
from hearback_engine.python_analysis.symbols import SymbolTable
from hearback_engine.rpc import CancelToken, RequestCancelledError, RequestContext

FIXTURES = support.FIXTURES_DIR / "python"
CASES = FIXTURES / "cfg_cases.py"
EXCEPT_STAR = FIXTURES / "cfg_except_star.py"
METHOD = Method.CONTROL_FLOW
# The functions of cfg_cases.py, one snapshot each.
CASE_FUNCTIONS = [
    "classify",
    "find",
    "drain",
    "collect",
    "guarded",
    "locked",
    "dispatch",
    "parity",
    "Gateway._request_with_retry",
    "Gateway.endpoint",
    "serve",
    "spin",
    "skip_blanks",
    "release",
    "labels",
    "reraise",
]
needs_except_star = pytest.mark.skipif(sys.version_info < (3, 11), reason="except* is 3.11+")


class Settings:
    workspace_trusted = True
    locale: str | None = None
    storage_directory: str | None = None


class Chart:
    """A flowchart by the paths of its node ids (``body/0``, ``entry``, ...)."""

    def __init__(self, document: GraphDocument, function: str) -> None:
        self.document = document
        self.prefix = f"{function}@"
        self.nodes = {self.path(node["id"]): node for node in document["nodes"]}
        self.edges = {
            (self.path(edge["source"]), self.path(edge["target"])): edge
            for edge in document["edges"]
        }

    def path(self, node_id: str) -> str:
        assert node_id.startswith(self.prefix), node_id
        return node_id[len(self.prefix) :]

    def node(self, path: str) -> Node:
        assert path in self.nodes, f"no node {path} in {list(self.nodes)}"
        return self.nodes[path]

    def edge(self, source: str, target: str) -> Edge:
        assert (source, target) in self.edges, f"no edge {source} -> {target}"
        return self.edges[(source, target)]

    def props(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self.node(path).get("props", {}))

    def edge_props(self, source: str, target: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self.edge(source, target).get("props", {}))

    def label(self, path: str) -> str:
        return self.node(path)["label"]

    def targets(self, source: str) -> list[str]:
        return [target for (start, target) in self.edges if start == source]

    def sources(self, target: str) -> list[str]:
        return [source for (source, end) in self.edges if end == target]

    def kinds(self, kind: str) -> list[str]:
        return [path for path, node in self.nodes.items() if node["kind"] == kind]

    def reachable(self, start: str, *, avoiding: Iterable[str] = ()) -> set[str]:
        """The nodes that paths from ``start`` reach without passing ``avoiding``."""
        blocked = set(avoiding)
        seen = {start}
        stack = [start]
        while stack:
            for target in self.targets(stack.pop()):
                if target not in seen and target not in blocked:
                    seen.add(target)
                    stack.append(target)
        return seen


def job(token: CancelToken | None = None) -> Job:
    return Job(RequestContext(1, METHOD, token or CancelToken()), Session(Settings()))


def analyze(
    params: dict[str, Any], graph_schema: dict[str, Any], token: CancelToken | None = None
) -> GraphDocument:
    document = control_flow.analyze(cast("ControlFlowParams", params), job(token))
    support.assert_valid(graph_schema, None, document)
    return document


def params_for(file: Path, **extra: object) -> dict[str, Any]:
    return {"source": {"file": str(file)}, "workspace": {"root": str(file.parent)}, **extra}


def symbol_id(file: Path, name: str) -> str:
    return f"py:{file.stem}.{name}"


def chart(name: str, graph_schema: dict[str, Any], file: Path = CASES) -> Chart:
    function = symbol_id(file, name)
    document = analyze(params_for(file, symbol=function), graph_schema)
    assert document["diagnostics"] == []
    assert document["focus"] == f"{function}@entry"
    return Chart(document, function)


def position_of(file: Path, text: str, *, offset: int = 0) -> TextPosition:
    """The position of the first occurrence of ``text`` in ``file`` (ASCII), plus ``offset``."""
    for line, content in enumerate(file.read_text(encoding="utf-8").splitlines()):
        column = content.find(text)
        if column >= 0:
            return {"line": line, "character": column + offset}
    msg = f"{text!r} not in {file}"
    raise AssertionError(msg)


def write(tmp_path: Path, text: str, name: str = "sample.py") -> Path:
    path = tmp_path / name
    path.write_text(text, encoding="utf-8", newline="")
    return path


# --- Snapshots ------------------------------------------------------------------------------------


@pytest.mark.parametrize("name", CASE_FUNCTIONS)
def test_snapshots(name: str, graph_schema: dict[str, Any], snapshot: support.Snapshot) -> None:
    snapshot(name.replace("Gateway.", "gateway-"), chart(name, graph_schema).document)


@needs_except_star
def test_snapshot_except_star(graph_schema: dict[str, Any], snapshot: support.Snapshot) -> None:
    snapshot("except-star", chart("gather", graph_schema, EXCEPT_STAR).document)


# --- Structure (P1-074 to P1-080) -------------------------------------------------------------


def test_every_flowchart_has_an_entry_an_exit_and_nodes_in_source_order(
    graph_schema: dict[str, Any],
) -> None:
    for name in CASE_FUNCTIONS:
        flow = chart(name, graph_schema)
        paths = list(flow.nodes)
        assert paths[0] == "entry"
        assert flow.kinds("entry") == ["entry"]
        assert "exit" in flow.kinds("exit")
        starts = [
            (node["range"]["start"]["line"], node["range"]["start"]["character"])
            for node in flow.document["nodes"]
            if node["kind"] != "exit"
        ]
        assert starts == sorted(starts), name
        # Exits come last; the exceptional exit only when an edge reaches it.
        exits = flow.kinds("exit")
        assert paths[-len(exits) :] == exits
        assert ("exception" in exits) == bool(flow.sources("exception")), name
        for edge in flow.document["edges"]:
            assert edge["kind"] == "flow"
            assert edge["id"] == f"e:flow:{edge['source']}->{edge['target']}"
            props = cast("dict[str, Any]", edge.get("props", {}))
            exceptional = props.get("exceptional", False)
            assert edge["confidence"] == ("inferred" if exceptional else "certain")
            if props.get("branch") == "exception":
                assert exceptional
            if props.get("branch") == "back":
                assert props.get("back")


def test_if_elif_else_has_labeled_true_and_false_edges(graph_schema: dict[str, Any]) -> None:
    # P1-074
    flow = chart("classify", graph_schema)
    assert flow.label("entry") == "def classify(value)"
    assert flow.node("entry")["selectionRange"]["start"]["character"] == len("def ")
    assert flow.node("body/0")["kind"] == "condition"
    assert flow.label("body/0") == "if value < 0"
    assert flow.label("body/0/elif1") == "elif value == 0"
    assert flow.edge_props("body/0", "body/0/body/0") == {"branch": "true"}
    assert flow.edge_props("body/0", "body/0/elif1") == {"branch": "false"}
    assert flow.edge_props("body/0/elif1", "body/0/elif1/body/0") == {"branch": "true"}
    assert flow.edge_props("body/0/elif1", "body/0/elif1/orelse/0") == {"branch": "false"}
    for branch in ("body/0/body/0", "body/0/elif1/body/0", "body/0/elif1/orelse/0"):
        assert flow.targets(branch) == ["body/1"]
    assert flow.label("body/1") == "return sign"
    assert flow.edge_props("body/1", "exit") == {}
    assert "earlyExit" not in flow.props("body/1")


def test_a_long_elif_chain_keeps_short_ids(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    branches = "".join(f"    elif x == {n}:\n        y = {n}\n" for n in range(1, 400))
    path = write(tmp_path, f"def f(x):\n    if x == 0:\n        y = 0\n{branches}    return y\n")
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.label("body/0/elif399") == "elif x == 399"
    assert flow.edge_props("body/0/elif398", "body/0/elif399") == {"branch": "false"}
    assert flow.edge_props("body/0/elif399", "body/1") == {"branch": "false"}
    assert "truncated" not in flow.document["meta"]


def test_for_else_with_break(graph_schema: dict[str, Any]) -> None:
    # P1-075: the else block runs only on exhaustion; break skips it.
    flow = chart("find", graph_schema)
    assert flow.label("body/0") == "for index, item in enumerate(items)"
    assert flow.edge_props("body/0", "body/0/body/0") == {"branch": "loopNext"}
    assert flow.edge_props("body/0", "body/0/orelse/0") == {"branch": "loopElse"}
    assert flow.edge_props("body/0/body/0", "body/0") == {"branch": "false", "back": True}
    assert flow.node("body/0/body/0/body/0")["kind"] == "break"
    assert flow.targets("body/0/body/0/body/0") == ["body/1"]
    assert flow.targets("body/0/orelse/0") == ["body/1"]
    assert "body/1" not in flow.targets("body/0")  # no loopDone beside the else block
    assert "earlyExit" not in flow.props("body/0/body/0/body/0")


def test_while_else_and_async_for(graph_schema: dict[str, Any]) -> None:
    # P1-075
    flow = chart("drain", graph_schema)
    assert flow.label("body/1") == "while queue"
    assert flow.edge_props("body/1/body/0", "body/1") == {"branch": "back", "back": True}
    assert flow.edge_props("body/1", "body/1/orelse/0") == {"branch": "loopElse"}
    assert flow.label("body/1/body/0") == "queue.pop() (+1)"
    assert flow.props("body/1/body/0") == {"statements": 2}
    flow = chart("collect", graph_schema)
    assert flow.label("entry") == "async def collect(stream)"
    assert flow.node("body/1")["kind"] == "loop"
    assert flow.label("body/1") == "async for chunk in stream"
    assert flow.edge_props("body/1", "body/2") == {"branch": "loopDone"}


def test_while_true_has_no_exhaustion(graph_schema: dict[str, Any]) -> None:
    flow = chart("serve", graph_schema)
    assert flow.targets("body/0") == ["body/0/body/0"]  # loopNext only
    assert flow.node("body/0/body/1/body/0")["kind"] == "break"
    assert flow.targets("body/0/body/1/body/0") == ["body/1"]
    assert flow.props("body/0/body/1/body/0") == {"earlyExit": True}
    flow = chart("spin", graph_schema)
    assert flow.props("body/1") == {"statements": 1, "unreachable": True}
    assert flow.sources("exit") == ["body/1"]


def test_every_path_reaches_finally(graph_schema: dict[str, Any]) -> None:
    # P1-076
    flow = chart("guarded", graph_schema)
    assert [flow.node(path)["kind"] for path in ("body/1", "body/1/handler0")] == ["try", "handler"]
    assert flow.label("body/1/handler0") == "except OSError as error"
    assert flow.node("body/1/finalbody")["kind"] == "finally"
    assert flow.kinds("finally") == ["body/1/finalbody"]
    escaped = flow.reachable("body/1", avoiding=["body/1/finalbody"])
    assert not escaped & {"exit", "exception", "body/2"}
    assert flow.edge_props("body/1/body/0", "body/1/handler0") == {
        "branch": "exception",
        "text": "OSError",
        "exceptional": True,
    }
    assert flow.edge("body/1/body/0", "body/1/handler0")["confidence"] == "inferred"
    # The handler's return and the try's else both run the finally block.
    assert flow.props("body/1/handler0/1") == {"earlyExit": True}
    assert flow.edge_props("body/1/handler0/1", "body/1/finalbody") == {}
    assert flow.targets("body/1/orelse/0") == ["body/1/finalbody"]
    then = "body/1/finalbody/0"
    assert flow.edge_props(then, "exit") == {"branch": "finallyThen", "text": "return"}
    assert flow.edge_props(then, "exception") == {
        "branch": "finallyThen",
        "text": "raise",
        "exceptional": True,
    }
    assert flow.edge_props(then, "body/2") == {}


def test_break_and_continue_run_the_finally_block(graph_schema: dict[str, Any]) -> None:
    # P1-076, P1-079
    flow = chart("release", graph_schema)
    final, then = "body/0/body/0/finalbody", "body/0/body/0/finalbody/0"
    assert flow.targets("body/0/body/0/body/0/body/0") == [final]  # continue
    assert flow.targets("body/0/body/0/body/1/body/0") == [final]  # break
    assert flow.edge_props(then, "body/0") == {
        "branch": "finallyThen",
        "text": "continue",
        "back": True,
    }
    assert flow.edge_props(then, "body/1") == {"branch": "finallyThen", "text": "break"}
    assert flow.edge_props(then, "body/0/body/1") == {}
    assert flow.edge_props("body/0/body/1", "body/0") == {"branch": "back", "back": True}
    escaped = flow.reachable("body/0/body/0", avoiding=[final])
    assert not escaped & {"exit", "exception", "body/1", "body/0/body/1"}


@needs_except_star
def test_except_star_handlers(graph_schema: dict[str, Any]) -> None:
    # P1-076: an except* clause never surely catches, so the rest goes on to the finally block.
    flow = chart("gather", graph_schema, EXCEPT_STAR)
    assert flow.label("body/1/handler0") == "except* TimeoutError as group"
    assert flow.label("body/1/handler1") == "except* (KeyError, ValueError)"
    block = "body/1/body/0/body/0"
    assert flow.edge_props(block, "body/1/handler0")["text"] == "TimeoutError"
    assert flow.edge_props(block, "body/1/handler1")["text"] == "(KeyError, ValueError)"
    assert flow.edge_props(block, "body/1/finalbody")["branch"] == "exception"
    escaped = flow.reachable("body/1", avoiding=["body/1/finalbody"])
    assert not escaped & {"exit", "exception", "body/2"}


def test_a_with_node_encloses_its_body(graph_schema: dict[str, Any]) -> None:
    # P1-077
    flow = chart("locked", graph_schema)
    with_id = flow.node("body/0")["id"]
    assert flow.node("body/0")["kind"] == "with"
    assert flow.label("body/0") == "with lock"
    assert "parent" not in flow.node("body/0")
    for path in ("body/0/body/0", "body/0/body/0/body/0"):
        assert flow.node(path)["parent"] == with_id
    assert "parent" not in flow.node("body/1")
    assert "parent" not in flow.node("exit")


def test_a_context_manager_may_swallow_exceptions(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    path = write(
        tmp_path,
        "import contextlib\n"
        "import pytest\n"
        "\n"
        "def evict(cache, key):\n"
        "    with contextlib.suppress(KeyError):\n"
        "        del cache[key]\n"
        "        return True\n"
        "    return False\n"
        "\n"
        "def test_bad():\n"
        "    with pytest.raises(ValueError):\n"
        "        raise ValueError('bad')\n"
        "    assert True\n"
        "\n"
        "def drop(cache, key):\n"
        "    with contextlib.suppress(KeyError):\n"
        "        del cache[key]\n"
        "    return len(cache)\n"
        "\n"
        "def guarded(lock, job):\n"
        "    with lock:\n"
        "        raise RuntimeError(job)\n"
        "    return job\n"
        "\n"
        "def either(lock, job):\n"
        "    if job:\n"
        "        with lock:\n"
        "            raise RuntimeError(job)\n"
        "    else:\n"
        "        with lock:\n"
        "            raise ValueError(job)\n"
        "    return job\n"
        "\n"
        "def plain(lock, job):\n"
        "    with lock:\n"
        "        job.run()\n"
        "    with lock:\n"
        "        return job.result()\n",
    )

    def flow_of(name: str) -> Chart:
        function = f"py:sample.{name}"
        return Chart(analyze(params_for(path, symbol=function), graph_schema), function)

    swallowed = {"branch": "exception", "exceptional": True}
    # Known suppressors always show the way past them.
    for name in ("evict", "test_bad", "drop"):
        flow = flow_of(name)
        assert flow.edge_props("body/0", "body/1") == swallowed, name
        assert flow.edge("body/0", "body/1")["confidence"] == "inferred"
        assert all("unreachable" not in flow.props(path) for path in flow.nodes), name
    # Another manager may swallow too: drawn where the code after it would look unreachable.
    flow = flow_of("guarded")
    assert flow.edge_props("body/0", "body/1") == swallowed
    assert "unreachable" not in flow.props("body/1")
    flow = flow_of("either")
    assert flow.sources("body/1") == ["body/0/body/0", "body/0/orelse/0"]
    # Nothing else needs it: no edge past a manager whose body ends, or to the exit.
    flow = flow_of("plain")
    assert flow.targets("body/0") == ["body/0/body/0"]
    assert flow.targets("body/1") == ["body/1/body/0"]
    assert flow.sources("exit") == ["body/1/body/0"]


def test_match_has_one_edge_per_case_with_the_guard_and_the_wildcard_last(
    graph_schema: dict[str, Any],
) -> None:
    # P1-078
    flow = chart("dispatch", graph_schema)
    cases = [target for target in flow.targets("body/0")]
    assert cases == [f"body/0/case{index}" for index in range(4)]
    texts = [flow.edge_props("body/0", case)["text"] for case in cases]
    assert texts == [
        '["go", direction]',
        '{"speed": speed} if speed > 10',
        "Point(x=0) | Point(y=0)",
        "_",
    ]
    assert {flow.edge_props("body/0", case)["branch"] for case in cases} == {"case"}
    assert flow.label("body/0") == "match command"
    assert flow.label("body/0/case1") == 'case {"speed": speed} if speed > 10'
    assert flow.label("body/0/case3") == "case _"
    # The wildcard matches everything: no noMatch edge.
    assert all(flow.edge_props(*pair).get("branch") != "noMatch" for pair in flow.edges)


def test_match_without_a_wildcard_has_a_no_match_edge(graph_schema: dict[str, Any]) -> None:
    flow = chart("parity", graph_schema)
    assert flow.label("body/0") == "match number % 2"
    assert flow.edge_props("body/0", "body/1") == {"branch": "noMatch"}
    assert flow.props("body/0/case0/0") == {"earlyExit": True}


def test_the_retry_loop(graph_schema: dict[str, Any]) -> None:
    # P1-153: a loop whose body is a try with a TimeoutError handler that flows back to the loop.
    flow = chart("Gateway._request_with_retry", graph_schema)
    assert flow.node("body/1")["kind"] == "loop"
    assert flow.label("body/1") == "for attempt in range(self.retries)"
    assert flow.edge_props("body/1", "body/1/body/0") == {"branch": "loopNext"}
    assert flow.node("body/1/body/0")["kind"] == "try"
    handler = "body/1/body/0/handler0"
    assert flow.label(handler) == "except TimeoutError as error"
    assert flow.edge_props("body/1/body/0/body/0", handler) == {
        "branch": "exception",
        "text": "TimeoutError",
        "exceptional": True,
    }
    assert flow.targets(handler) == [f"{handler}/0"]
    assert flow.label(f"{handler}/0") == "last_error = error (+2)"
    assert flow.edge_props(f"{handler}/0", "body/1") == {"branch": "back", "back": True}
    # P1-154: the return inside the try leads to the exit.
    assert flow.node("body/1/body/0/body/0")["kind"] == "return"
    assert flow.edge_props("body/1/body/0/body/0", "exit") == {}
    assert flow.props("body/1/body/0/body/0") == {"earlyExit": True}
    # P1-155: loopDone leads to the RuntimeError raise, which reaches the exceptional exit.
    assert flow.edge_props("body/1", "body/2") == {"branch": "loopDone"}
    assert flow.node("body/2")["kind"] == "raise"
    assert "earlyExit" not in flow.props("body/2")
    # P1-080
    assert flow.edge("body/2", "exception")["confidence"] == "inferred"
    assert flow.edge_props("body/2", "exception") == {
        "branch": "exception",
        "text": "RuntimeError",
        "exceptional": True,
    }
    assert flow.node("exception")["kind"] == "exit"
    assert flow.props("exception") == {"exceptional": True}
    assert flow.label("exception") == "exceptional exit"


def test_continue_unreachable_code_and_early_exits(graph_schema: dict[str, Any]) -> None:
    # P1-079
    flow = chart("skip_blanks", graph_schema)
    skip = "body/1/body/0/body/0"
    assert flow.node(skip)["kind"] == "continue"
    assert flow.edge_props(skip, "body/1") == {"branch": "back", "back": True}
    assert flow.props(skip) == {"earlyExit": True}
    assert flow.props("body/2") == {"earlyExit": True}  # code follows the return
    assert flow.props("body/3") == {"statements": 1, "unreachable": True}
    assert all("unreachable" not in flow.props(path) for path in flow.nodes if path != "body/3")


def test_raise_and_bare_raise(graph_schema: dict[str, Any]) -> None:
    flow = chart("reraise", graph_schema)
    assert flow.edge_props("body/0/body/0", "body/0/handler0")["text"] == "(KeyError, ValueError)"
    assert flow.edge_props("body/0/body/0", "body/0/handler1")["text"] == "Exception"
    # A bare raise re-raises what its handler caught.
    assert flow.edge_props("body/0/handler0/1", "exception")["text"] == "(KeyError, ValueError)"
    assert flow.edge_props("body/0/handler1/0", "exception")["text"] == "GatewayError"
    assert flow.edge_props("body/0/body/0", "exit") == {}


def test_raises_reach_the_handlers_that_may_catch_them(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    path = write(
        tmp_path,
        "class AppError(Exception):\n"
        "    pass\n"
        "\n"
        "def f(kind, error):\n"
        "    try:\n"
        "        if kind == 1:\n"
        "            raise KeyError(kind)\n"
        "        if kind == 2:\n"
        "            raise AppError()\n"
        "        if kind == 3:\n"
        "            raise error\n"
        "        x = 1\n"
        "    except OSError:\n"
        "        pass\n"
        "    except LookupError:\n"
        "        pass\n"
        "    except AppError:\n"
        "        pass\n"
        "    except BaseException:\n"
        "        pass\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    handlers = [f"body/0/handler{index}" for index in range(4)]
    key, app, unknown = "body/0/body/0/body/0", "body/0/body/1/body/0", "body/0/body/2/body/0"
    # KeyError: never OSError, surely LookupError.
    assert flow.targets(key) == [handlers[1]]
    # A class of the module whose ancestors are known: only itself (and BaseException) catch it.
    assert flow.targets(app) == [handlers[2]]
    # A local variable: maybe any, surely BaseException.
    assert flow.targets(unknown) == handlers
    assert flow.edge_props(unknown, handlers[3])["text"] == "error"
    # Plain assignments of constants do not raise.
    assert flow.targets("body/0/body/3") == ["exit"]
    assert "exception" not in flow.nodes


def test_handler_matching(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "from shop import ShopError\n"
        "\n"
        "def f(kind):\n"
        "    try:\n"
        "        if kind:\n"
        "            raise ShopError()\n"
        "        raise builtins.ValueError\n"
        "    except ShopError:\n"
        "        pass\n"
        "    except ValueError:\n"
        "        pass\n"
        "    except Exception:\n"
        "        pass\n"
        "\n"
        "def g():\n"
        "    try:\n"
        "        raise ValueError\n"
        "    except ShopError:\n"
        "        pass\n"
        "    except:\n"
        "        raise\n"
        "\n"
        "def h():\n"
        "    raise\n"
        "\n"
        "def k():\n"
        "    try:\n"
        "        raise ShopError\n"
        "    except Exception:\n"
        "        pass\n"
        "    except ShopError:\n"
        "        pass\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    # Its own name surely catches an imported class.
    assert flow.targets("body/0/body/0/body/0") == ["body/0/handler0"]
    # An imported name may be an alias of a builtin class: maybe; the builtin class surely.
    assert flow.targets("body/0/body/1") == ["body/0/handler0", "body/0/handler1"]
    assert flow.edge_props("body/0/body/1", "body/0/handler1")["text"] == "builtins.ValueError"
    flow = Chart(analyze(params_for(path, symbol="py:sample.g"), graph_schema), "py:sample.g")
    # A bare except catches everything.
    assert flow.targets("body/0/body/0") == ["body/0/handler0", "body/0/handler1"]
    assert flow.label("body/0/handler1") == "except"
    assert flow.edge_props("body/0/body/0", "body/0/handler1")["text"] == "ValueError"
    assert flow.edge_props("body/0/handler1/0", "exception") == {
        "branch": "exception",
        "exceptional": True,
    }
    flow = Chart(analyze(params_for(path, symbol="py:sample.h"), graph_schema), "py:sample.h")
    assert flow.edge_props("body/0", "exception") == {"branch": "exception", "exceptional": True}
    # A library class may derive from BaseException only: Exception maybe catches it.
    flow = Chart(analyze(params_for(path, symbol="py:sample.k"), graph_schema), "py:sample.k")
    assert flow.targets("body/0/body/0") == ["body/0/handler0", "body/0/handler1"]


def test_handlers_match_by_the_known_ancestors(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    path = write(
        tmp_path,
        "import asyncio\n"
        "import socket\n"
        "from shop import ShopError\n"
        "\n"
        "RETRYABLE = (TimeoutError, ConnectionError)\n"
        "\n"
        "class Stop(BaseException):\n"
        "    pass\n"
        "\n"
        "class Base(ValueError, object):\n"
        "    pass\n"
        "\n"
        "class Leaf(Base):\n"
        "    pass\n"
        "\n"
        "class Diamond(Leaf, Base):\n"
        "    pass\n"
        "\n"
        "try:\n"
        "    import shop\n"
        "except ImportError:\n"
        "    class Offline(LookupError):\n"
        "        pass\n"
        "\n"
        "class Mixed(ShopError, KeyError):\n"
        "    pass\n"
        "\n"
        "class Twice(Exception):\n"
        "    pass\n"
        "\n"
        "Twice = KeyError\n"
        "\n"
        "def retry(n):\n"
        "    for attempt in range(n):\n"
        "        try:\n"
        "            raise TimeoutError('slow')\n"
        "        except RETRYABLE:\n"
        "            continue\n"
        "\n"
        "def alias(k):\n"
        "    try:\n"
        "        if k:\n"
        "            raise TimeoutError\n"
        "        raise OSError\n"
        "    except socket.timeout:\n"
        "        pass\n"
        "    except socket.error:\n"
        "        pass\n"
        "\n"
        "def base(k):\n"
        "    try:\n"
        "        if k:\n"
        "            raise Stop()\n"
        "        raise asyncio.CancelledError()\n"
        "    except Exception:\n"
        "        pass\n"
        "\n"
        "def tree(k):\n"
        "    try:\n"
        "        if k == 1:\n"
        "            raise Leaf()\n"
        "        if k == 2:\n"
        "            raise Mixed()\n"
        "        if k == 3:\n"
        "            raise Diamond()\n"
        "        if k == 4:\n"
        "            raise Offline()\n"
        "        raise Twice()\n"
        "    except KeyError:\n"
        "        pass\n"
        "    except Base:\n"
        "        pass\n"
        "    except ValueError:\n"
        "        pass\n",
    )

    def flow_of(name: str) -> Chart:
        function = f"py:sample.{name}"
        return Chart(analyze(params_for(path, symbol=function), graph_schema), function)

    # A module-level tuple may hold the raised class (the retry shape of P1-153).
    flow = flow_of("retry")
    raised = "body/0/body/0/body/0"
    assert flow.targets(raised) == ["body/0/body/0/handler0", "exception"]
    assert flow.edge_props(raised, "body/0/body/0/handler0") == {
        "branch": "exception",
        "text": "TimeoutError",
        "exceptional": True,
    }
    assert flow.edge_props("body/0/body/0/handler0/0", "body/0") == {
        "branch": "back",
        "back": True,
    }
    # socket.timeout is TimeoutError, socket.error is OSError: an imported name maybe catches.
    flow = flow_of("alias")
    for raised in ("body/0/body/0/body/0", "body/0/body/1"):
        assert flow.targets(raised) == ["body/0/handler0", "body/0/handler1", "exception"]
    # A class that derives from BaseException only passes Exception; a library class maybe.
    flow = flow_of("base")
    assert flow.targets("body/0/body/0/body/0") == ["exception"]
    assert flow.targets("body/0/body/1") == ["body/0/handler0", "exception"]
    # Known ancestors decide; an unknown base (Mixed) or a rebound name (Twice) leaves it open.
    flow = flow_of("tree")
    handlers = [f"body/0/handler{index}" for index in range(3)]
    assert flow.targets("body/0/body/0/body/0") == [handlers[1]]
    assert flow.targets("body/0/body/1/body/0") == [handlers[0]]
    assert flow.targets("body/0/body/2/body/0") == [handlers[1]]
    assert flow.targets("body/0/body/3/body/0") == ["exception"]
    assert flow.targets("body/0/body/4") == [*handlers, "exception"]


def test_a_bare_raise_may_raise_a_subclass(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f():\n"
        "    try:\n"
        "        try:\n"
        "            g()\n"
        "        except Exception:\n"
        "            log()\n"
        "            raise\n"
        "    except ValueError:\n"
        "        pass\n"
        "    except KeyboardInterrupt:\n"
        "        pass\n"
        "    except BaseException:\n"
        "        pass\n"
        "\n"
        "def h():\n"
        "    try:\n"
        "        try:\n"
        "            g()\n"
        "        except LookupError:\n"
        "            raise\n"
        "    except Exception:\n"
        "        pass\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    # An Exception or a subclass: maybe ValueError, never KeyboardInterrupt.
    reraise = "body/0/body/0/handler0/1"
    assert flow.node(reraise)["kind"] == "raise"
    assert flow.targets(reraise) == ["body/0/handler0", "body/0/handler2"]
    assert flow.edge_props(reraise, "body/0/handler0")["text"] == "Exception"
    flow = Chart(analyze(params_for(path, symbol="py:sample.h"), graph_schema), "py:sample.h")
    # A LookupError or a subclass: surely an Exception.
    assert flow.targets("body/0/body/0/handler0/0") == ["body/0/handler0"]


def test_what_may_raise(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f(x):\n"
        "    try:\n"
        "        a: int = 1\n"
        "        b = {1: (2, [x]), 'k': {x}}\n"
        "        c = lambda y=1, *, z=None: y\n"
        "        def d(e=()): pass\n"
        "        del a\n"
        "        global g\n"
        "        return x\n"
        "    except Exception:\n"
        "        pass\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.props("body/0/body/0") == {"statements": 6}
    # Nothing in the try body raises: the handler is reached from the try node only.
    assert flow.sources("body/0/handler0") == ["body/0"]
    risky = [
        "import os",
        "x.y = 1",
        "[a] = x",
        "del x[0]",
        "w: int = f()",
        "z = {**x}",
        "y += 1",
        "@d\n        def e(): pass",
        "class C(Base):\n            pass",
        "for a in x: pass",
        "for (a, b) in [(1, 2)]: pass",
        "while x(): pass",
        "if x(): pass",
        "match x():\n            case _: pass",
        "match x:\n            case _ if x(): pass",
        "with x: pass",
        "return x()",
    ]
    for index, statement in enumerate(risky):
        code = (
            "def f(x):\n    try:\n        " + statement + "\n    except Exception:\n        pass\n"
        )
        file = write(tmp_path, code, f"risky{index}.py")
        function = f"py:risky{index}.f"
        flow = Chart(analyze(params_for(file, symbol=function), graph_schema), function)
        handler = flow.sources("body/0/handler0")
        assert handler and handler != ["body/0"], statement
    for index, statement in enumerate(["for a in (1, 2): pass", "while x: pass", "if x: pass"]):
        code = (
            "def f(x):\n    try:\n        " + statement + "\n    except Exception:\n        pass\n"
        )
        file = write(tmp_path, code, f"safe{index}.py")
        function = f"py:safe{index}.f"
        flow = Chart(analyze(params_for(file, symbol=function), graph_schema), function)
        assert flow.sources("body/0/handler0") == ["body/0"], statement


def test_a_jump_through_two_finally_blocks(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f(items):\n"
        "    for item in items:\n"
        "        try:\n"
        "            try:\n"
        "                continue\n"
        "            finally:\n"
        "                a = 1\n"
        "        finally:\n"
        "            b = 2\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    inner, outer = "body/0/body/0/body/0/finalbody", "body/0/body/0/finalbody"
    assert flow.edge_props(f"{inner}/0", outer) == {"branch": "finallyThen", "text": "continue"}
    assert flow.edge_props(f"{outer}/0", "body/0") == {
        "branch": "finallyThen",
        "text": "continue",
        "back": True,
    }


def test_finally_then_edges_of_one_pair_merge(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f(items):\n"
        "    for item in items:\n"
        "        try:\n"
        "            if item:\n"
        "                break\n"
        "            return item\n"
        "        finally:\n"
        "            pass\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    then = "body/0/body/0/finalbody/0"
    assert flow.edge_props(then, "exit") == {"branch": "finallyThen", "text": "return, break"}
    assert flow.edge(then, "exit")["confidence"] == "certain"


def test_a_nested_class_is_a_simple_statement(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f():\n    class C(object, metaclass=type):\n        x = 1\n    return C\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.label("body/0") == "class C(object, metaclass=type)"
    assert flow.label("body/1") == "return C"


def test_definitions_start_at_their_first_decorator(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    # D22: a cursor on a decorator line selects its definition.
    path = write(
        tmp_path,
        "import functools\n"
        "\n"
        "@functools.cache\n"
        "def f(a):\n"
        "    x = a\n"
        "    @functools.wraps(a)\n"
        "    def inner(b):\n"
        "        return b\n"
        "    @dataclass\n"
        "    class Point:\n"
        "        x: int\n"
        "    return inner\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.label("entry") == "def f(a)"
    assert flow.node("entry")["range"]["start"] == {"line": 2, "character": 0}
    assert flow.node("entry")["selectionRange"]["start"] == {"line": 3, "character": 4}
    assert flow.label("body/0") == "x = a (+2)"
    assert flow.node("body/0")["range"]["start"] == {"line": 4, "character": 4}
    assert flow.node("body/0")["range"]["end"] == {"line": 10, "character": 14}
    position = {"line": 8, "character": 4}  # @dataclass
    focus = analyze(params_for(path, position=position), graph_schema)["focus"]
    assert focus == flow.node("entry")["id"]
    path = write(
        tmp_path,
        "def g():\n    @decorate\n    def inner(b):\n        return b\n    return inner\n",
        "nested.py",
    )
    flow = Chart(analyze(params_for(path, symbol="py:nested.g"), graph_schema), "py:nested.g")
    assert flow.label("body/0") == "def inner(b)"
    assert flow.node("body/0")["range"]["start"] == {"line": 1, "character": 4}


def test_find_function_needs_a_symbol_or_a_position() -> None:
    assert control_flow.find_function(cast("SymbolTable", object()), None, None) is None


def test_handlers_never_look_unreachable(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "def f():\n    try:\n        x = 1\n    except ValueError as e:\n        x = 2\n    return x\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.edge_props("body/0", "body/0/handler0") == {
        "branch": "exception",
        "text": "ValueError",
        "exceptional": True,
    }
    assert all("unreachable" not in flow.props(path) for path in flow.nodes)


# --- Labels -----------------------------------------------------------------------------------


def test_labels_come_from_the_source(graph_schema: dict[str, Any]) -> None:
    flow = chart("labels", graph_schema)
    # The docstring is no statement; the paths keep the indices of the function body.
    assert list(flow.nodes) == ["entry", "body/1", "body/4", "exit"]
    assert flow.label("body/1") == "total = sum(value for value in values) (+2)"
    assert flow.props("body/1") == {"statements": 3}
    assert (
        flow.node("body/1")["range"]["end"]["line"] > flow.node("body/1")["range"]["start"]["line"]
    )


def test_headers_on_several_lines(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(
        tmp_path,
        "\ufeffdef f(x,\n"
        "      y: 'a:b' = {1: 2},  # comment: with a colon\n"
        "      ) -> dict[str, int]:\n"
        "    if (x\n"
        "        # a comment\n"
        "        and y):  # trailing\n"
        "        pass\n"
        "    with (open(x) as a,\n"
        "          open(y) as b):\n"
        "        pass\n"
        "    match x:  # case 0:\n"
        "        # case 1:\n"
        "        case (1 | 2):\n"
        "            pass\n"
        "        case (  # case 3:\n"
        "              3) if x  :\n"
        "            pass; \n"
        "        case 4: pass\n"
        "    try:\n"
        "        pass\n"
        "    except (KeyError,\n"
        "            ValueError) as e:  # c\n"
        "        pass\n"
        "    # finally:\n"
        "    finally  :\n"
        "        pass\n"
        "    def g(a,\n"
        "          b  # note: no header colon\n"
        "          ): return a\n"
        "    s = '''one\n"
        "        two'''; t = 'x#y'\n",
    )
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.label("entry") == "def f(x, y: 'a:b' = {1: 2},) -> dict[str, int]"
    assert flow.node("entry")["range"]["start"] == {"line": 0, "character": 0}
    assert flow.label("body/0") == "if (x and y)"
    assert flow.label("body/1") == "with (open(x) as a, open(y) as b)"
    assert flow.label("body/2") == "match x"
    assert flow.label("body/2/case0") == "case (1 | 2)"
    # The parentheses of a pattern lie outside its ast range.
    assert flow.edge_props("body/2", "body/2/case0") == {"branch": "case", "text": "(1 | 2)"}
    assert flow.label("body/2/case1") == "case (3) if x"
    assert flow.edge_props("body/2", "body/2/case1") == {"branch": "case", "text": "(3) if x"}
    assert flow.label("body/2/case2") == "case 4"
    assert flow.label("body/3") == "try"
    assert flow.label("body/3/handler0") == "except (KeyError, ValueError) as e"
    assert flow.label("body/3/finalbody") == "finally"
    assert flow.node("body/3/finalbody")["range"]["start"] == {"line": 24, "character": 4}
    assert flow.label("body/4") == "def g(a, b) (+2)"


def test_one_line() -> None:
    assert control_flow.one_line("f(\n    a,  # first\n    b,\n)") == "f(a, b,)"
    assert control_flow.one_line("x = 1 + \\\n    2") == "x = 1 + 2"
    assert control_flow.one_line("s = '# no comment'  # comment") == "s = '# no comment'"
    assert control_flow.one_line('s = """a\n    b"""') == 's = """a b"""'
    assert control_flow.one_line('s = "a\\"#"') == 's = "a\\"#"'
    assert control_flow.one_line("x = [\n]") == "x = []"
    assert control_flow.one_line("a \\ \n \\\n\t\n  b\n") == "a \\ b"


def test_one_line_takes_linear_time() -> None:
    # Blanks that no line break follows: a pattern starting with them would be quadratic.
    blanks = " " * 1_000_000
    started = time.perf_counter()
    assert control_flow.one_line(f"x = [1,{blanks}2,\n 3]") == f"x = [1,{blanks}2, 3]"
    assert time.perf_counter() - started < 2.0


def test_long_labels_are_cut(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    value = "x#" * 2500
    path = write(tmp_path, f"def f():\n    y = '{value}'\n    z = ('{value}'\n         )\n")
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    label = flow.label("body/0")
    assert len(label) == control_flow.MAX_LABEL + len(" (+1)")
    assert label.endswith("\u2026 (+1)")
    assert label.startswith("y = 'x#x#")


# --- Lookup ---------------------------------------------------------------------------------------


def test_the_innermost_function_at_the_position(graph_schema: dict[str, Any]) -> None:
    # P1-019
    position = position_of(CASES, 'log.warning("attempt')
    document = analyze(params_for(CASES, position=position), graph_schema)
    assert document["focus"] == "py:cfg_cases.Gateway._log_retry@entry"


def test_a_property_accessor_at_the_position(graph_schema: dict[str, Any]) -> None:
    function = "py:cfg_cases.Gateway.endpoint"
    setter = analyze(params_for(CASES, position=position_of(CASES, "empty url")), graph_schema)
    assert setter["focus"] == f"{function}@entry"
    assert Chart(setter, function).label("entry") == "def endpoint(self, url)"
    getter = analyze(params_for(CASES, symbol=function), graph_schema)
    assert Chart(getter, function).label("entry") == "def endpoint(self)"


def test_the_symbol_wins_over_the_position(graph_schema: dict[str, Any]) -> None:
    position = position_of(CASES, 'log.warning("attempt')
    params = params_for(CASES, position=position, symbol="py:cfg_cases.classify")
    assert analyze(params, graph_schema)["focus"] == "py:cfg_cases.classify@entry"


@pytest.mark.parametrize("symbol", ["py:cfg_cases.Gateway", "py:cfg_cases.missing", "py:cfg_cases"])
def test_an_unknown_symbol(symbol: str, graph_schema: dict[str, Any]) -> None:
    document = analyze(params_for(CASES, symbol=symbol), graph_schema)
    assert document["nodes"] == []
    assert document["edges"] == []
    assert "focus" not in document
    [diagnostic] = document["diagnostics"]
    assert diagnostic["code"] == "symbol-not-found"
    assert diagnostic["severity"] == "warning"
    assert diagnostic.get("args") == {"symbol": symbol}


def test_no_function_at_the_position(graph_schema: dict[str, Any]) -> None:
    position = position_of(CASES, "log = logging")
    document = analyze(params_for(CASES, position=position), graph_schema)
    [diagnostic] = document["diagnostics"]
    assert diagnostic["code"] == "symbol-not-found"
    assert "args" not in diagnostic
    assert diagnostic.get("range") == {"file": str(CASES), "start": position, "end": position}


def test_a_syntax_error_is_a_diagnostic(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(tmp_path, "def f(:\n    pass\n")
    document = analyze(params_for(path, symbol="py:sample.f"), graph_schema)
    assert document["nodes"] == []
    assert [diagnostic["code"] for diagnostic in document["diagnostics"]] == ["syntax-error"]


def test_a_deleted_file(graph_schema: dict[str, Any]) -> None:
    params = params_for(CASES, symbol="py:cfg_cases.classify")
    params["source"]["text"] = None
    document = analyze(params, graph_schema)
    # No function, as in the other views: a deleted file is no wrong cursor position.
    assert document["nodes"] == []
    assert document["diagnostics"] == []


def test_the_host_text_wins_over_the_file(graph_schema: dict[str, Any]) -> None:
    params = params_for(CASES, symbol="py:cfg_cases.classify")
    params["source"]["text"] = "def classify(value):\n    return value\n"
    flow = Chart(analyze(params, graph_schema), "py:cfg_cases.classify")
    assert list(flow.nodes) == ["entry", "body/0", "exit"]


# --- Limits ---------------------------------------------------------------------------------------


def long_function(tmp_path: Path, count: int) -> Path:
    branches = "".join(f"    if x == {n}:\n        y = {n}\n" for n in range(count))
    return write(tmp_path, f"def f(x):\n{branches}    return x\n")


def test_the_safety_cap(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = long_function(tmp_path, 300)
    params = params_for(path, symbol="py:sample.f", options={"maxNodes": 50})
    document = analyze(params, graph_schema)
    flow = Chart(document, "py:sample.f")
    assert len(document["nodes"]) == 500
    assert list(flow.nodes)[:1] == ["entry"]
    assert list(flow.nodes)[-1:] == ["exit"]
    assert document["meta"].get("truncated") is True
    assert document["diagnostics"] == [
        {
            "severity": "warning",
            "code": "graph-truncated",
            "message": "The graph was cut off at 500 nodes.",
            "args": {"limit": 500},
        }
    ]
    ids = {node["id"] for node in document["nodes"]}
    assert all(edge["source"] in ids and edge["target"] in ids for edge in document["edges"])
    # The default maxNodes (300) allows 3,000 nodes.
    del params["options"]
    assert len(analyze(params, graph_schema)["nodes"]) == 603


def test_the_chain_cap(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    """A flowchart has few groups for the webview to collapse, and ELK overflows its stack on a
    chain of about 3,550 boxes, so the engine cuts it at 3,000 nodes, also where 10 x maxNodes
    allows more (owner decision of 2026-12-04, ADR 018)."""
    path = long_function(tmp_path, 1600)  # 3,203 nodes
    params = params_for(path, symbol="py:sample.f", options={"maxNodes": 1000})
    document = analyze(params, graph_schema)
    flow = Chart(document, "py:sample.f")
    assert len(document["nodes"]) == graph.MAX_CHAIN_VIEW_NODES == 3000
    assert list(flow.nodes)[:1] == ["entry"]
    assert list(flow.nodes)[-1:] == ["exit"]
    assert document["meta"].get("truncated") is True
    truncated = [
        {
            "severity": "warning",
            "code": "graph-truncated",
            "message": "The graph was cut off at 3000 nodes.",
            "args": {"limit": 3000},
        }
    ]
    assert document["diagnostics"] == truncated
    ids = {node["id"] for node in document["nodes"]}
    assert all(edge["source"] in ids and edge["target"] in ids for edge in document["edges"])
    # The largest maxNodes and the default give the same cap (not validated again: slow).
    for options in ({"maxNodes": 5000}, None):
        if options is None:
            del params["options"]
        else:
            params["options"] = options
        other = control_flow.analyze(cast("ControlFlowParams", params), job())
        assert len(other["nodes"]) == 3000
        assert other["diagnostics"] == truncated


def test_a_truncated_chart_keeps_the_exceptional_exit_only_when_reached(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    branches = "".join(f"    if x == {n}:\n        y = {n}\n" for n in range(300))
    path = write(tmp_path, f"def f(x):\n    if x:\n        raise ValueError(x)\n{branches}")
    params = params_for(path, symbol="py:sample.f", options={"maxNodes": 50})
    flow = Chart(analyze(params, graph_schema), "py:sample.f")
    assert flow.kinds("exit") == ["exit", "exception"]
    assert flow.sources("exception") == ["body/0/body/0"]
    path = write(tmp_path, f"def f(x):\n{branches}    raise ValueError(x)\n")
    flow = Chart(analyze(params_for(path, **params), graph_schema), "py:sample.f")
    assert len(flow.nodes) == 499
    assert flow.document["meta"].get("truncated") is True
    # The raise was cut off, and with it the only way to the exceptional exit.
    assert flow.kinds("exit") == ["exit"]


def test_the_exit_is_always_there(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    path = write(tmp_path, "def f():\n    while True:\n        pass\n")
    flow = Chart(analyze(params_for(path, symbol="py:sample.f"), graph_schema), "py:sample.f")
    assert flow.kinds("exit") == ["exit"]
    assert flow.sources("exit") == []


def test_the_edge_budget(tmp_path: Path, graph_schema: dict[str, Any]) -> None:
    # Every call may raise into every handler: 120 x 60 edges for 245 nodes.
    body = "".join(f"        if f({n}):\n            g()\n" for n in range(60))
    handlers = "".join(f"    except E{n}:\n        pass\n" for n in range(60))
    path = write(tmp_path, f"def f():\n    try:\n{body}{handlers}    return 1\n")
    params = params_for(path, symbol="py:sample.f", options={"maxNodes": 50})
    document = analyze(params, graph_schema)
    budget = control_flow.EDGE_FACTOR * 500
    count = len(document["nodes"])
    assert count < 500
    assert document["meta"].get("truncated") is True
    assert document["diagnostics"] == [
        {
            "severity": "warning",
            "code": "graph-truncated",
            "message": f"The graph was cut off at {budget} edges, before it reached 500 nodes.",
            "args": {"limit": 500, "edges": budget},
        }
    ]
    flow = Chart(document, "py:sample.f")
    assert flow.kinds("exit") == ["exit"]
    assert 0 < len(document["edges"]) <= budget
    ids = {node["id"] for node in document["nodes"]}
    assert all(edge["source"] in ids and edge["target"] in ids for edge in document["edges"])
    # The nodes built before the cut keep the edges into them: none looks unreachable.
    assert all("unreachable" not in flow.props(path) for path in flow.nodes)
    # Without the cap's options, the default budget holds all of it (not validated: slow).
    del params["options"]
    document = control_flow.analyze(cast("ControlFlowParams", params), job())
    assert "truncated" not in document["meta"]
    assert len(document["edges"]) > budget


def test_a_cut_inside_a_handler_keeps_its_way_in(
    tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    # The handler's edge from the try node exists before the cut in its body.
    body = "".join(f"        if x == {n}:\n            y = {n}\n" for n in range(1000))
    path = write(tmp_path, f"def f(x):\n    try:\n        y = 0\n    except E:\n{body}")
    params = params_for(path, symbol="py:sample.f", options={"maxNodes": 50})
    document = analyze(params, graph_schema)
    flow = Chart(document, "py:sample.f")
    assert document["meta"].get("truncated") is True
    assert flow.edge_props("body/0", "body/0/handler0")["branch"] == "exception"
    assert "unreachable" not in flow.props("body/0/handler0")


def test_a_cancelled_request_stops(tmp_path: Path) -> None:
    token = CancelToken()
    token.cancel()
    params = params_for(long_function(tmp_path, 200), symbol="py:sample.f")
    with pytest.raises(RequestCancelledError):
        control_flow.analyze(cast("ControlFlowParams", params), job(token))


# --- JSON-RPC -------------------------------------------------------------------------------------


def test_the_engine_answers_python_control_flow(
    initialized: support.EngineHarness, graph_schema: dict[str, Any]
) -> None:
    function = "py:cfg_cases.Gateway._request_with_retry"
    params = params_for(CASES, symbol=function, options={"maxNodes": 50})
    response = initialized.call(METHOD, params, id=5)
    result = response["result"]
    support.assert_valid(graph_schema, None, result)
    assert result["view"] == "controlFlow"
    assert result["focus"] == f"{function}@entry"
    assert result["meta"]["durationMs"] >= 0
    assert "truncated" not in result["meta"]


def test_the_engine_rejects_params_without_a_target(initialized: support.EngineHarness) -> None:
    response = initialized.call(METHOD, {"source": {"file": str(CASES)}}, id=6)
    assert response["error"]["code"] == ErrorCode.INVALID_PARAMS
