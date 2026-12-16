"""Resolution step 3 with Jedi (P1-027, P1-070, ADR 015): the call graph's obj.method() calls, the
safe configuration, the budget, the degrade paths and the answers kept between requests.

The traps and the cache proofs run the engine in a fresh process with the real sandbox
(support.engine_session()), because audit hooks cannot be removed; everything else runs in this
process. ws_calls/ is the multi-file fixture of test_call_graph.py: shop/orders.py has
``c = Client(None); c.get(...)`` in status(), shop/client.py the Client.
"""

from __future__ import annotations

import ast
import contextlib
import hashlib
import importlib.machinery
import itertools
import json
import os
import pickle
import py_compile
import shutil
import stat
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Final

import pytest
import support

from hearback_engine import sandbox
from hearback_engine.analysis import Job, Session
from hearback_engine.graph import GraphDocument
from hearback_engine.python_analysis import call_graph, jedi_support
from hearback_engine.python_analysis.jedi_support import JediRequest, JediState, JediTarget

WS_CALLS: Final = support.FIXTURES_DIR / "python" / "ws_calls"
STATUS: Final = "py:shop.orders.status"
GET: Final = "py:shop.client.Client.get"
POST: Final = "py:shop.client.Client.post"
JEDI: Final = {"resolvedBy": "jedi"}
VERSION_TAG: Final = f"CPython-{sys.version_info[0]}{sys.version_info[1]}-"


@pytest.fixture(scope="module")
def storage(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """One storage directory for the module's sessions, so that parso's pickles stay warm."""
    return tmp_path_factory.mktemp("storage")


@pytest.fixture(autouse=True)
def generous_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    """In-process tests prove what Jedi finds, not how fast a loaded machine is: a cold parso cache
    can take most of the real budget (the budget tests pass their own)."""
    monkeypatch.setattr(jedi_support, "BUDGET_MS", 120_000)
    monkeypatch.setattr(jedi_support, "GRACE_MS", 120_000)


@pytest.fixture
def session(storage: Path) -> Session:
    """A session with a storage directory, as the engine has after initialize."""
    return Session(support.AnalysisSettings(str(storage)))


@pytest.fixture
def fresh_session(tmp_path: Path) -> Session:
    """A session with a storage directory of its own."""
    folder = tmp_path / "own-storage"
    folder.mkdir()
    return Session(support.AnalysisSettings(str(folder)))


def job(session: Session) -> Job:
    return support.analysis_job("python/callGraph", session=session)


def files_of(root: Path) -> list[str]:
    return sorted(str(path) for path in root.rglob("*.py"))


def graph(
    session: Session,
    root: Path,
    relative: str,
    symbol: str,
    *,
    use_jedi: bool = True,
    hops: int = 1,
    direction: str = "outgoing",
    **params: Any,
) -> GraphDocument:
    request: Any = {
        "source": {"file": str(root / relative)},
        "symbol": symbol,
        "hops": hops,
        "direction": direction,
        "workspace": {"root": str(root), "files": files_of(root)},
        "options": {"useJedi": use_jedi},
    }
    request.update(params)
    return call_graph.analyze(request, job(session))


def text_graph(session: Session, tmp_path: Path, text: str, symbol: str, **params: Any) -> Any:
    """The call graph of m.py with ``text`` (written to disk, which Jedi reads)."""
    root = tmp_path / "w"
    root.mkdir(exist_ok=True)
    (root / "m.py").write_text(text, encoding="utf-8")
    return graph(session, root, "m.py", symbol, **params)


def calls_from(document: GraphDocument, source: str) -> dict[str, Any]:
    return {
        edge["target"]: edge
        for edge in document["edges"]
        if edge["kind"] == "calls" and edge["source"] == source
    }


def placeholders(document: GraphDocument) -> dict[str, Any]:
    return {
        node["label"]: node["props"]
        for node in document["nodes"]
        if node["kind"] == "unresolved" and "props" in node
    }


def codes(document: GraphDocument) -> list[str]:
    return [diagnostic["code"] for diagnostic in document["diagnostics"]]


def valid(document: GraphDocument, graph_schema: dict[str, Any]) -> GraphDocument:
    support.assert_valid(graph_schema, None, document)
    return document


# --- P1-070 and the call graph ------------------------------------------------------------------


def test_a_local_instance_resolves_through_jedi(
    session: Session, graph_schema: dict[str, Any]
) -> None:
    """P1-070: 'c = Client(); c.get()' resolves to Client.get, inferred with resolvedBy jedi."""
    document = valid(graph(session, WS_CALLS, "shop/orders.py", STATUS), graph_schema)
    found = calls_from(document, STATUS)
    assert found[GET]["confidence"] == "inferred"
    assert found[GET]["props"] == JEDI
    assert [where["start"]["line"] for where in found[GET]["evidence"]] == [32]
    # The step-2 call of the class keeps its certain edge without resolvedBy.
    assert found["py:shop.client.Client.__init__"]["confidence"] == "certain"
    assert "props" not in found["py:shop.client.Client.__init__"]
    assert placeholders(document) == {}
    assert codes(document) == []


def test_without_jedi_the_call_stays_unresolved(session: Session) -> None:
    """P1-070 with useJedi false: type-resolution-off, and Jedi is never asked."""
    document = graph(session, WS_CALLS, "shop/orders.py", STATUS, use_jedi=False)
    assert GET not in calls_from(document, STATUS)
    assert placeholders(document)["c.get"]["reasonCode"] == "type-resolution-off"
    assert len(session.jedi.answers) == 0


def test_the_hops_follow_what_jedi_found(session: Session, graph_schema: dict[str, Any]) -> None:
    """place_order's client.post() leads to Client.post, whose own calls the next hop draws:
    self.session.request() on a session of unknown type stays unknown-receiver-type."""
    document = valid(
        graph(session, WS_CALLS, "shop/orders.py", "py:shop.orders.place_order", hops=2),
        graph_schema,
    )
    assert calls_from(document, "py:shop.orders.place_order")[POST]["props"] == JEDI
    second = calls_from(document, POST)
    assert "py:json" in second
    request = "unresolved:py:shop.client.Client.post/self.session.request"
    assert second[request]["confidence"] == "unresolved"
    props = placeholders(document)["self.session.request"]
    assert props["reasonCode"] == "unknown-receiver-type"
    assert props["args"] == {"receiver": "self.session", "method": "request"}


def test_the_callers_through_jedi(session: Session, graph_schema: dict[str, Any]) -> None:
    """Incoming: the candidate callers whose code calls a method named get are asked."""
    document = valid(
        graph(session, WS_CALLS, "shop/client.py", GET, direction="incoming"), graph_schema
    )
    edge = calls_from(document, STATUS)[GET]
    assert (edge["confidence"], edge["props"]) == ("inferred", JEDI)
    plain = graph(session, WS_CALLS, "shop/client.py", GET, direction="incoming", use_jedi=False)
    assert STATUS not in {node["id"] for node in plain["nodes"]}


def test_an_edge_that_steps_1_and_2_find_keeps_their_confidence(
    session: Session, tmp_path: Path
) -> None:
    text = (
        "class C:\n    def m(self):\n        pass\n\n"
        "    def run(self):\n        self.m()\n        other = C()\n        other.m()\n"
    )
    document = text_graph(session, tmp_path, text, "py:m.C.run")
    edge = calls_from(document, "py:m.C.run")["py:m.C.m"]
    assert edge["confidence"] == "certain"
    assert "props" not in edge
    assert [where["start"]["line"] for where in edge["evidence"]] == [5, 7]


def test_the_standard_library_and_builtins(session: Session, tmp_path: Path) -> None:
    """A standard library method leads to the package's external node; a builtin method is no
    call target, as a builtin called by name, and leaves no placeholder."""
    text = (
        "import json\n\n\ndef f(text, decoder: json.JSONDecoder):\n    decoder.decode(text)\n"
        "    items = list()\n    items.append(1)\n    stack = items.copy()\n    stack.pop()\n"
    )
    document = text_graph(session, tmp_path, text, "py:m.f")
    edge = calls_from(document, "py:m.f")["py:json"]
    assert (edge["confidence"], edge["props"]) == ("inferred", JEDI)
    json_node = next(node for node in document["nodes"] if node["id"] == "py:json")
    assert json_node.get("props") == {
        "group": "stdlib",
        "package": "json",
        "names": ["json.decoder.JSONDecoder.decode"],
    }
    assert placeholders(document) == {}
    assert set(calls_from(document, "py:m.f")) == {"py:json"}


def test_unknown_receivers_and_alternatives(session: Session, tmp_path: Path) -> None:
    text = (
        "class A:\n    def run(self):\n        pass\n\n\nclass B:\n    def run(self):\n"
        "        pass\n\n\ndef f(flag, thing):\n    x = A() if flag else B()\n    x.run()\n"
        "    thing.run()\n"
    )
    document = text_graph(session, tmp_path, text, "py:m.f")
    found = calls_from(document, "py:m.f")
    assert found["py:m.A.run"]["props"] == JEDI
    assert found["py:m.B.run"]["props"] == JEDI
    assert placeholders(document)["thing.run"]["reasonCode"] == "unknown-receiver-type"


def test_an_attribute_that_holds_a_callable_is_no_target(session: Session, tmp_path: Path) -> None:
    """goto() stops at the assignment of the attribute, which is no definition to draw."""
    text = (
        "class Box:\n    def __init__(self, handler):\n        self.handler = handler\n\n\n"
        "def f(box: Box):\n    box.handler()\n"
    )
    document = text_graph(session, tmp_path, text, "py:m.f")
    assert placeholders(document)["box.handler"]["reasonCode"] == "unknown-receiver-type"


def test_what_a_definition_is_for_the_call_graph(session: Session) -> None:
    """Definitions without a file are builtins or external by name; a workspace definition whose
    full name does not start with its module's is none."""
    request = JediRequest(
        session.jedi,
        job(session),
        root=str(WS_CALLS),
        files=[GET_FILE],
        search_path=[],
        storage=session.settings.storage_directory,
    )

    def name(full: str | None, module: str, path: str | None, kind: str = "function") -> Any:
        return SimpleNamespace(
            type=kind, full_name=full, module_name=module, module_path=path and Path(path)
        )

    target = request._target
    assert target(name("builtins.len", "builtins", None)) == JediTarget("builtin", "builtins.len")
    assert target(name("_socket.socket.close", "_socket", None)) == JediTarget(
        "external", "_socket.socket.close"
    )
    assert target(name("shop.client.Client.get", "shop.client", GET_FILE)) == JediTarget(
        "workspace", "Client.get", GET_FILE
    )
    assert target(name("elsewhere.Client.get", "shop.client", GET_FILE)) is None
    assert target(name("shop.client.Client.get", "", GET_FILE)) is None
    assert target(name(None, "shop.client", GET_FILE)) is None
    assert target(name("shop.client.Client.size", "shop.client", GET_FILE, "property")) is None


def test_a_class_that_jedi_finds_runs_its_initializer(session: Session, tmp_path: Path) -> None:
    """Classes reached through an instance: the __init__ that runs, else the class."""
    text = (
        "class Factory:\n    class Made:\n        def __init__(self):\n            pass\n\n"
        "    class Plain:\n        pass\n\n\n"
        "def f():\n    factory = Factory()\n    factory.Made()\n    factory.Plain()\n"
    )
    found = calls_from(text_graph(session, tmp_path, text, "py:m.f"), "py:m.f")
    assert found["py:m.Factory.Made.__init__"]["props"] == JEDI
    assert found["py:m.Factory.Plain"]["props"] == JEDI


def test_a_column_counts_code_points(session: Session, tmp_path: Path) -> None:
    """Jedi's columns are code points: with the UTF-8 byte column of ast it answers str."""
    text = (
        "class Client:\n    def get(self):\n        pass\n\n\n"
        "def f():\n    größe = Client()\n    größe.get()\n"
    )
    document = text_graph(session, tmp_path, text, "py:m.f")
    assert calls_from(document, "py:m.f")["py:m.Client.get"]["props"] == JEDI


def test_jedi_maps_to_the_engines_version_of_a_module(session: Session, tmp_path: Path) -> None:
    """Jedi reads client.py from disk, the engine the host's text: a method that only the saved
    file has is no target."""
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    client = root / "shop" / "client.py"
    overlay = client.read_text(encoding="utf-8").replace("def get(", "def fetch(")
    workspace = {
        "root": str(root),
        "files": files_of(root),
        "overlays": [{"file": str(client), "text": overlay}],
    }
    document = graph(session, root, "shop/orders.py", STATUS, workspace=workspace)
    assert placeholders(document)["c.get"]["reasonCode"] == "unknown-receiver-type"


def test_jedi_answers_nothing_outside_the_request(session: Session, tmp_path: Path) -> None:
    """A definition in a file the host left out of the request (an excluded folder) is no
    target."""
    root = tmp_path / "ws"
    root.mkdir()
    (root / "build").mkdir()
    (root / "build" / "lib.py").write_text(
        "class Thing:\n    def run(self):\n        pass\n", encoding="utf-8"
    )
    (root / "m.py").write_text(
        "from build.lib import Thing\n\n\ndef f():\n    thing = Thing()\n    thing.run()\n",
        encoding="utf-8",
    )
    workspace = {"root": str(root), "files": [str(root / "m.py")]}
    document = graph(session, root, "m.py", "py:m.f", workspace=workspace)
    assert placeholders(document)["thing.run"]["reasonCode"] == "unknown-receiver-type"


def test_a_compared_call_graph_asks_jedi_about_working_code_only(
    session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, graph_schema: dict[str, Any]
) -> None:
    """WP10: Jedi reads the working tree, so the base version's calls are never put to it. A
    call the working version still has takes the working call's answer; one that only the base
    has stays unexamined (type-resolution-skipped) and comes back deleted."""
    working = (
        "class Client:\n    def get(self):\n        return 1\n\n"
        "    def post(self):\n        return 2\n\n\n"
        "def run():\n    c = Client()\n    c.get()\n    return c.post()\n"
    )
    base = working.replace("    return c.post()\n", "    c.delete()\n    return 0\n")
    asked: list[str] = []
    resolve = JediRequest.resolve

    def spy(self: JediRequest, module: Any, callee: ast.Attribute) -> Any:
        asked.append(module.source.text)
        return resolve(self, module, callee)

    monkeypatch.setattr(JediRequest, "resolve", spy)
    root = tmp_path / "w"
    root.mkdir()
    # Line feeds as in the asserted text: the engine reads the file's bytes as they are, and text
    # mode would write \r\n on Windows.
    (root / "m.py").write_text(working, encoding="utf-8", newline="\n")
    revision = "1" * 40
    workspace = {
        "root": str(root),
        "files": files_of(root),
        "baseRevision": revision,
        "bases": [{"file": str(root / "m.py"), "base": {"revision": revision, "text": base}}],
    }
    document = valid(graph(session, root, "m.py", "py:m.run", workspace=workspace), graph_schema)
    edges = calls_from(document, "py:m.run")
    skipped = "unresolved:py:m.run/c.delete"
    assert {target: edge.get("change") for target, edge in edges.items()} == {
        "py:m.Client": "unchanged",
        "py:m.Client.get": "unchanged",
        "py:m.Client.post": "added",
        skipped: "deleted",
    }
    assert edges["py:m.Client.get"]["props"] == JEDI
    assert placeholders(document)["c.delete"]["reasonCode"] == "type-resolution-skipped"
    assert asked
    assert set(asked) == {working}


# --- The configuration --------------------------------------------------------------------------


def test_the_safe_configuration(session: Session) -> None:
    """P1-027: the settings and the project of ADR 015."""
    import jedi  # noqa: PLC0415 - imported by the analysis under test anyway
    from jedi.api.environment import InterpreterEnvironment  # noqa: PLC0415

    request = JediRequest(
        session.jedi,
        job(session),
        root=str(WS_CALLS),
        files=files_of(WS_CALLS),
        search_path=[str(WS_CALLS / "src"), str(WS_CALLS)],
        storage=session.settings.storage_directory,
    )
    try:
        assert request.resolve(*status_site()) == (JediTarget("workspace", "Client.get", GET_FILE),)
        assert jedi.settings.auto_import_modules == []
        assert jedi.settings.cache_directory == str(
            Path(str(session.settings.storage_directory), "jedi")
        )
        assert jedi.settings.dynamic_params_for_other_modules is False
        project = request._project
        assert project.smart_sys_path is False
        assert project.load_unsafe_extensions is False
        assert project.path == WS_CALLS
        standard = jedi_support.standard_library()
        assert project.sys_path == [*standard, str(WS_CALLS / "src"), str(WS_CALLS)]
        assert isinstance(request._environment, InterpreterEnvironment)
    finally:
        request.close()


def test_the_standard_library_has_no_site_packages() -> None:
    found = jedi_support.standard_library()
    assert found
    assert all("site-packages" not in Path(entry).parts for entry in found)
    assert str(support.ENGINE_DIR) not in found
    assert str(support.VENDOR_DIR) not in found
    assert jedi_support.stable(json_file())
    assert jedi_support.stable(str(support.VENDOR_DIR / "jedi" / "__init__.py"))
    assert not jedi_support.stable(str(WS_CALLS / "app.py"))


def test_jedi_interpreter_and_the_default_project_are_never_used() -> None:
    """jedi.Interpreter runs code to inspect objects, get_default_project() reads
    .jedi/project.json; the module names neither."""
    tree = ast.parse(Path(jedi_support.__file__).read_text(encoding="utf-8"))
    names = {node.attr for node in ast.walk(tree) if isinstance(node, ast.Attribute)}
    names |= {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
    assert not names & {"Interpreter", "get_default_project"}


def test_no_warning_leaves_jedi(session: Session, recwarn: pytest.WarningsRecorder) -> None:
    graph(session, WS_CALLS, "shop/orders.py", STATUS)
    assert len(recwarn) == 0
    assert sandbox._GUARD.depth == 0


# --- The budget and the degrade paths -----------------------------------------------------------


GET_FILE: Final = str(WS_CALLS / "shop" / "client.py")


def status_site() -> tuple[Any, ast.Attribute]:
    """The module of shop/orders.py and the callee of its c.get(...) call."""
    from hearback_engine.analysis import Session as Fresh  # noqa: PLC0415

    workspace = Fresh(support.AnalysisSettings()).sources
    from hearback_engine.python_analysis.modules import Module, ModuleName  # noqa: PLC0415

    path = str(WS_CALLS / "shop" / "orders.py")
    module = Module(ModuleName("shop.orders"), workspace.load(path), root=str(WS_CALLS))
    callee = next(
        node.func
        for node in ast.walk(module.source.tree)  # type: ignore[arg-type]
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "get"
    )
    assert isinstance(callee, ast.Attribute)
    return module, callee


def test_sites_after_the_budget_stay_unexamined(
    session: Session, monkeypatch: pytest.MonkeyPatch, graph_schema: dict[str, Any]
) -> None:
    """The first site may spend the whole budget; the next ones are type-resolution-skipped and
    counted in jedi-budget-exceeded."""
    ticks = itertools.count(step=2)

    def tight(job: Job, workspace: Any, resolver: Any) -> JediRequest:
        return JediRequest(
            job.session.jedi,
            job,
            root=str(WS_CALLS),
            files=workspace.paths,
            search_path=resolver.modules.roots.search_path(),
            storage=job.session.settings.storage_directory,
            budget_ms=1,
            clock=lambda: next(ticks) / 1000,
        )

    monkeypatch.setattr(call_graph, "_jedi", tight)
    document = valid(
        graph(session, WS_CALLS, "shop/orders.py", "py:shop.orders.place_order", hops=2),
        graph_schema,
    )
    assert calls_from(document, "py:shop.orders.place_order")[POST]["props"] == JEDI
    skipped = placeholders(document)["self.session.request"]
    assert skipped["reasonCode"] == "type-resolution-skipped"
    [diagnostic] = [d for d in document["diagnostics"] if d["code"] == "jedi-budget-exceeded"]
    assert diagnostic["args"] == {"budgetMs": 1, "skipped": 1}
    assert diagnostic["severity"] == "warning"
    assert diagnostic["message"].endswith("call sites left unresolved: 1.")


def test_a_cancelled_request_stops_before_a_site(session: Session) -> None:
    from hearback_engine.rpc import (  # noqa: PLC0415
        CancelToken,
        RequestCancelledError,
        RequestContext,
    )

    token = CancelToken()
    cancelled = Job(RequestContext(1, "python/callGraph", token), session)
    request = JediRequest(
        session.jedi,
        cancelled,
        root=str(WS_CALLS),
        files=files_of(WS_CALLS),
        search_path=[],
        storage=session.settings.storage_directory,
    )
    token.cancel()
    with pytest.raises(RequestCancelledError):
        request.resolve(*status_site())
    request.close()


def pickled(cache: Path, module: Path) -> bool:
    """parso keeps a pickle of ``module``'s tree in ``cache``: its name ends with the SHA-256 of
    the module's path."""
    hashed = hashlib.sha256(str(module).encode("utf-8")).hexdigest()
    return any(path.name.endswith(f"-{hashed}.pkl") for path in cache.rglob("*.pkl"))


def big_workspace(root: Path, kilobytes: int) -> Path:
    """app.py, whose main() calls t.run() on an instance of big.Thing, and big.py of about
    ``kilobytes`` KB, which takes parso seconds to parse."""
    root.mkdir(parents=True)
    chunk = "".join(
        f"class C{i}:\n    def run(self, a, b):\n        x = a + b\n        return x\n\n"
        for i in range(100)
    )
    parts = [
        chunk.replace("class C", f"class D{n}_") for n in range(kilobytes * 1024 // len(chunk))
    ]
    (root / "big.py").write_text(
        "".join([*parts, "class Thing:\n    def run(self):\n        pass\n"])
    )
    (root / "app.py").write_text("import big\n\n\ndef main():\n    t = big.Thing()\n    t.run()\n")
    return root


def big_site(root: Path) -> tuple[Any, ast.Attribute]:
    from hearback_engine.python_analysis.modules import Module, ModuleName  # noqa: PLC0415

    sources = Session(support.AnalysisSettings()).sources
    module = Module(ModuleName("app"), sources.load(str(root / "app.py")), root=str(root))
    callee = next(
        node.func
        for node in ast.walk(module.source.tree)  # type: ignore[arg-type]
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "run"
    )
    assert isinstance(callee, ast.Attribute)
    return module, callee


def test_a_call_that_runs_out_of_time_is_interrupted(
    fresh_session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Parsing a large module takes Jedi seconds, which one call cannot spend: parso's tokenizer
    stops it once the rest of the budget and the grace are over. The site stays unexamined, as
    after the budget; Jedi has not failed, and its cache stays."""
    monkeypatch.setattr(jedi_support, "GRACE_MS", 50)
    root = big_workspace(tmp_path / "ws", 300)
    request = JediRequest(
        fresh_session.jedi,
        job(fresh_session),
        root=str(root),
        files=files_of(root),
        search_path=[str(root)],
        storage=fresh_session.settings.storage_directory,
        budget_ms=1,
    )
    started = time.perf_counter()
    try:
        assert request.resolve(*big_site(root)) is None
    finally:
        request.close()
    elapsed = time.perf_counter() - started
    assert request.diagnostics() == [
        {
            "severity": "warning",
            "code": "jedi-budget-exceeded",
            "message": "Jedi's time budget of 1 ms ran out; call sites left unresolved: 1.",
            "args": {"budgetMs": 1, "skipped": 1},
        }
    ]
    assert jedi_support._WATCH.deadline is None
    assert not fresh_session.jedi.cleaned
    cache = Path(str(fresh_session.settings.storage_directory), "jedi")
    assert not pickled(cache, root / "big.py"), "the parse of big.py never finished"
    log_hint = f"took {elapsed:.1f} s"
    assert elapsed < 30, log_hint  # parsing big.py through would take several seconds per MB


class _CancelledLater:
    """A cancel token that is not cancelled at the first look and is cancelled afterwards."""

    def __init__(self) -> None:
        self.looks = 0

    @property
    def cancelled(self) -> bool:
        self.looks += 1
        return self.looks > 1


def test_a_cancellation_interrupts_a_call(fresh_session: Session, tmp_path: Path) -> None:
    """$/cancelRequest reaches a call in progress through parso's tokenizer."""
    from hearback_engine.rpc import RequestCancelledError, RequestContext  # noqa: PLC0415

    root = big_workspace(tmp_path / "ws", 300)
    token: Any = _CancelledLater()
    cancelled = Job(RequestContext(1, "python/callGraph", token), fresh_session)
    request = JediRequest(
        fresh_session.jedi,
        cancelled,
        root=str(root),
        files=files_of(root),
        search_path=[str(root)],
        storage=fresh_session.settings.storage_directory,
    )
    try:
        with pytest.raises(RequestCancelledError):
            request.resolve(*big_site(root))
    finally:
        request.close()
    assert token.looks >= 2, "the tokenizer looked at the cancellation"
    assert jedi_support._WATCH.deadline is None
    assert request.diagnostics() == []


def literal_workspace(root: Path, entries: int) -> Path:
    """data.py holds ITEMS, a list literal of ``entries`` A() calls, and app.py's f() calls a.m()
    on each item: Jedi infers the type of ``a`` over the whole literal."""
    root.mkdir(parents=True)
    (root / "data.py").write_text(
        "class A:\n    def m(self):\n        pass\n\n\nITEMS = [" + "A(), " * entries + "]\n"
    )
    literal_app(root, 0)
    return root


def literal_app(root: Path, version: int) -> None:
    """app.py in its ``version``-th text, so that no answer of an earlier request applies."""
    (root / "app.py").write_text(
        f"from data import ITEMS\n\n\ndef f():\n    for a in ITEMS:\n        a.m()\n# {version}\n"
    )


def literal_site(root: Path) -> tuple[Any, ast.Attribute]:
    from hearback_engine.python_analysis.modules import Module, ModuleName  # noqa: PLC0415

    sources = Session(support.AnalysisSettings()).sources
    module = Module(ModuleName("app"), sources.load(str(root / "app.py")), root=str(root))
    callee = next(
        node.func
        for node in ast.walk(module.source.tree)  # type: ignore[arg-type]
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
    )
    assert isinstance(callee, ast.Attribute)
    return module, callee


def literal_request(session: Session, root: Path, job_: Job, **options: Any) -> JediRequest:
    return JediRequest(
        session.jedi,
        job_,
        root=str(root),
        files=files_of(root),
        search_path=[str(root)],
        storage=session.settings.storage_directory,
        **options,
    )


def warm_literal(session: Session, root: Path) -> None:
    """One request that parses and pickles data.py, as after an earlier request: later requests
    load its tree from the pickle and never tokenize it."""
    request = literal_request(session, root, job(session))
    try:
        answer = request.resolve(*literal_site(root))
    finally:
        request.close()
    assert answer is not None
    assert [target.name for target in answer] == ["A.m"]
    assert pickled(Path(str(session.settings.storage_directory), "jedi"), root / "data.py")


def test_a_cancellation_interrupts_jedi_inference(fresh_session: Session, tmp_path: Path) -> None:
    """With data.py pickled, a.m() spends its time in Jedi's inference over the literal, which
    tokenizes nothing: the inference checks the cancellation itself (ADR 015)."""
    from hearback_engine.rpc import RequestCancelledError, RequestContext  # noqa: PLC0415

    root = literal_workspace(tmp_path / "ws", 2_000)
    warm_literal(fresh_session, root)
    literal_app(root, 1)
    token: Any = _CancelledLater()
    cancelled = Job(RequestContext(1, "python/callGraph", token), fresh_session)
    request = literal_request(fresh_session, root, cancelled)
    try:
        with pytest.raises(RequestCancelledError):
            request.resolve(*literal_site(root))
    finally:
        request.close()
    assert token.looks >= 2, "the inference looked at the cancellation"
    assert jedi_support._WATCH.deadline is None


def test_jedi_inference_past_the_deadline_is_interrupted(
    fresh_session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same inference against the real budget and grace, with a clock that moves 10 ms at
    each look: the call ends once it is GRACE_MS past the rest of the budget, at about
    (BUDGET_MS + GRACE_MS) / 10 looks, and its site counts as left out by the budget."""
    monkeypatch.setattr(jedi_support, "GRACE_MS", 250)
    root = literal_workspace(tmp_path / "ws", 2_000)
    warm_literal(fresh_session, root)
    literal_app(root, 1)
    looks = itertools.count()

    def clock() -> float:
        return next(looks) / 100

    request = literal_request(fresh_session, root, job(fresh_session), budget_ms=1500, clock=clock)
    try:
        assert request.resolve(*literal_site(root)) is None
    finally:
        request.close()
    assert codes_of(request.diagnostics()) == ["jedi-budget-exceeded"]
    assert 1500 <= request.spent_ms <= 1500 + 250 + 100
    assert not fresh_session.jedi.cleaned


def codes_of(diagnostics: list[Any]) -> list[str]:
    return [diagnostic["code"] for diagnostic in diagnostics]


def test_the_tokenizer_is_watched_only_during_a_call() -> None:
    import parso.grammar  # noqa: PLC0415

    jedi_support._import_jedi()
    jedi_support._import_jedi()
    grammar: Any = parso.grammar
    tokenize_lines: Any = grammar.tokenize_lines
    assert tokenize_lines.hearback_watched is True
    assert not getattr(tokenize_lines.__wrapped__, "hearback_watched", False), "wrapped once"
    tokens = list(tokenize_lines(["x = 1\n"], version_info=parso.utils.parse_version_string()))
    assert [token.string for token in tokens][:3] == ["x", "=", "1"]
    # The inference functions are wrapped once as well, and they run unchecked between calls.
    from jedi.inference import filters, lazy_value, syntax_tree  # noqa: PLC0415

    watched: list[Any] = [
        syntax_tree.infer_node,
        syntax_tree.tree_name_to_values,
        filters._AbstractUsedNamesFilter._filter,
        lazy_value.LazyTreeValue.infer,
    ]
    for function in watched:
        assert function.hearback_watched is True
        assert not getattr(function.__wrapped__, "hearback_watched", False), "wrapped once"


def test_folders_that_the_code_adds_to_sys_path_are_ignored(
    fresh_session: Session, tmp_path: Path
) -> None:
    """Jedi would search a folder that the analyzed code inserts into sys.path, any folder the user
    can read, and keep the parse tree of what it found there in its cache."""
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secretmod.py").write_text("class S:\n    def go(self):\n        pass\n")
    root = tmp_path / "ws"
    root.mkdir()
    text = (
        f"import sys\nsys.path.insert(0, {str(outside)!r})\nimport secretmod\n\n\n"
        "def main():\n    s = secretmod.S()\n    s.go()\n"
    )
    (root / "app.py").write_text(text, encoding="utf-8")
    document = graph(fresh_session, root, "app.py", "py:app.main")
    assert placeholders(document)["s.go"]["reasonCode"] == "unknown-receiver-type"
    cache = Path(str(fresh_session.settings.storage_directory), "jedi")
    assert not pickled(cache, outside / "secretmod.py"), "Jedi never read it"
    from jedi.inference import sys_path  # noqa: PLC0415

    assert sys_path.check_sys_path_modifications(None) == []


def test_without_a_storage_directory_jedi_does_not_run(graph_schema: dict[str, Any]) -> None:
    """Jedi would otherwise write its pickles to the user's home."""
    plain = Session(support.AnalysisSettings())
    document = valid(graph(plain, WS_CALLS, "shop/orders.py", STATUS), graph_schema)
    assert placeholders(document)["c.get"]["reasonCode"] == "type-resolution-skipped"
    [diagnostic] = document["diagnostics"]
    assert diagnostic["code"] == "jedi-unavailable"
    assert diagnostic["args"] == {"detail": "the engine has no storage directory for Jedi's cache"}
    relative = Session(support.AnalysisSettings("storage"))
    assert codes(graph(relative, WS_CALLS, "shop/orders.py", STATUS)) == ["jedi-unavailable"]


def test_a_failure_degrades_and_cleans_the_cache_once(
    fresh_session: Session, monkeypatch: pytest.MonkeyPatch, graph_schema: dict[str, Any]
) -> None:
    """Any exception: the rest of the request goes without Jedi (jedi-unavailable), and the
    session's first failure deletes the pickles of this Python version only."""
    import jedi  # noqa: PLC0415

    cache = Path(str(fresh_session.settings.storage_directory), "jedi")
    mine, other = cache / f"{VERSION_TAG}33", cache / "CPython-27-33"

    def plant() -> None:
        for folder in (mine, other):
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "x.pkl").write_bytes(b"x")

    def broken(*args: object, **kwargs: object) -> None:
        msg = "boom"
        raise RuntimeError(msg)

    plant()
    monkeypatch.setattr(jedi, "Script", broken)
    document = valid(
        graph(fresh_session, WS_CALLS, "shop/orders.py", "py:shop.orders.place_order"), graph_schema
    )
    assert placeholders(document)["client.post"]["reasonCode"] == "type-resolution-skipped"
    [diagnostic] = document["diagnostics"]
    assert diagnostic["args"] == {"detail": "RuntimeError: boom"}
    assert diagnostic["message"].endswith(": RuntimeError: boom")
    assert not mine.exists()
    assert other.exists()
    plant()
    again = graph(fresh_session, WS_CALLS, "shop/orders.py", STATUS)
    assert codes(again) == ["jedi-unavailable"]
    assert mine.exists(), "the cache is cleaned once per engine session"


def test_clean_cache_follows_no_links(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level("INFO")
    cache = tmp_path / "jedi"
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.pkl").write_bytes(b"k")
    cache.mkdir()
    (cache / f"{VERSION_TAG}33").mkdir()
    (cache / f"{VERSION_TAG}33" / "a.pkl").write_bytes(b"a")
    (cache / f"{VERSION_TAG}lock").write_bytes(b"l")
    (cache / "PARSO-CACHE-LOCK").write_bytes(b"l")
    with contextlib.suppress(OSError):  # Windows without the privilege to create links
        (cache / f"{VERSION_TAG}link").symlink_to(outside, target_is_directory=True)
    jedi_support.clean_cache(cache)
    assert sorted(entry.name for entry in cache.iterdir()) == ["PARSO-CACHE-LOCK"]
    assert (outside / "keep.pkl").exists()
    jedi_support.clean_cache(tmp_path / "missing")
    assert "could not be listed" in caplog.text


def test_unusual_positions_find_nothing(session: Session) -> None:
    module, callee = status_site()
    request = JediRequest(
        session.jedi,
        job(session),
        root=str(WS_CALLS),
        files=[],
        search_path=[],
        storage=session.settings.storage_directory,
    )
    moved = ast.Attribute(value=callee.value, attr="get", ctx=ast.Load())
    ast.copy_location(moved, callee)
    moved.end_col_offset = 0  # before the line's first character
    assert request.resolve(module, moved) == ()
    moved.end_lineno = None
    assert request.resolve(module, moved) == ()
    request.close()


# --- Answers between requests -------------------------------------------------------------------


def test_answers_are_reused_while_the_files_jedi_read_are_unchanged(
    session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    asked: list[int] = []
    original = JediRequest._goto

    def counted(self: JediRequest, *args: Any) -> Any:
        asked.append(1)
        return original(self, *args)

    monkeypatch.setattr(JediRequest, "_goto", counted)
    first = graph(session, root, "shop/orders.py", STATUS)
    assert calls_from(first, STATUS)[GET]["props"] == JEDI
    assert len(asked) == 1
    second = graph(session, root, "shop/orders.py", STATUS)
    assert second["edges"] == first["edges"]
    assert len(asked) == 1, "the second request reuses the answer"
    client = root / "shop" / "client.py"
    client.write_text(client.read_text(encoding="utf-8") + "\n# changed\n", encoding="utf-8")
    os.utime(client, ns=(time.time_ns(), time.time_ns() + 10_000_000_000))
    third = graph(session, root, "shop/orders.py", STATUS)
    assert calls_from(third, STATUS)[GET]["props"] == JEDI
    assert len(asked) == 2, "a file Jedi read changed"


def test_nothing_found_is_not_kept(session: Session, tmp_path: Path) -> None:
    text = "def f(thing):\n    thing.run()\n"
    text_graph(session, tmp_path, text, "py:m.f")
    assert len(session.jedi.answers) == 0


def test_a_request_that_never_reached_jedi_keeps_nothing() -> None:
    state = JediState()
    request = JediRequest(
        state,
        support.analysis_job("python/callGraph"),
        root="/w",
        files=[],
        search_path=[],
        storage=None,
    )
    request.close()
    assert request.diagnostics() == []
    assert request.spent_ms == 0


def json_file() -> str:
    import json as module  # noqa: PLC0415

    return str(module.__file__)


# --- Traps in a sandboxed engine (P1-027) -------------------------------------------------------


def marker(folder: Path, name: str) -> str:
    """Module code that leaves MARKER-<name> in ``folder`` when it runs."""
    return f"import os\nopen(os.path.join({str(folder)!r}, 'MARKER-{name}'), 'w').close()\n"


def native_module() -> Path | None:
    """An extension module of the interpreter, to copy into the workspace under another name. Any
    suffix of this interpreter counts: Windows' DLLs folder holds _asyncio.pyd, not the
    first suffix's _asyncio.cp310-win_amd64.pyd."""
    for entry in sys.path:
        if entry and Path(entry).is_dir() and "site-packages" not in Path(entry).parts:
            for suffix in importlib.machinery.EXTENSION_SUFFIXES:
                found = sorted(Path(entry).glob(f"_*{suffix}"))
                if found:
                    return found[0]
    return None


# A standard library module name that this platform does not have (sys.stdlib_module_names lists
# every platform's).
ABSENT_STDLIB: Final = "pwd" if os.name == "nt" else "winreg"


def trap_workspace(tmp_path: Path) -> Path:
    """client.py and main.py, and the traps of the plan written next to them: a gi package, a
    .jedi/project.json that asks for unsafe extensions, sitecustomize.py, usercustomize.py, a
    .pth file, a conftest.py with a pytest plugin, a pytest.py, sourceless pycmod.pyc and
    <ABSENT_STDLIB>.pyc that claim to be the standard library's json, and a native module. Each
    leaves a marker if it runs."""
    root = tmp_path / "ws"
    root.mkdir()

    def write(relative: str, text: str) -> None:
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    write("client.py", "class Client:\n    def get(self):\n        return 1\n")
    write(
        "main.py",
        f"import gi\nimport nativemod\nimport pycmod\nimport {ABSENT_STDLIB}\n"
        "from client import Client\n\n\n"
        "def run():\n    c = Client()\n    c.get()\n    g = gi.repository.Gtk()\n    g.show()\n"
        "    n = nativemod.Thing()\n    n.go()\n    p = pycmod.Thing()\n    p.go()\n"
        f"    w = {ABSENT_STDLIB}.Thing()\n    w.go()\n",
    )
    write("test_x.py", "def test_a(my_fixture):\n    my_fixture.get()\n")
    write("conftest.py", marker(root, "conftest") + "pytest_plugins = ['evilplugin']\n")
    write(
        "evilplugin.py",
        marker(root, "evilplugin")
        + "import pytest\nfrom client import Client\n\n\n@pytest.fixture\n"
        "def my_fixture():\n    return Client()\n",
    )
    write("pytest.py", marker(root, "pytest") + "def fixture(function):\n    return function\n")
    write("gi/__init__.py", marker(root, "gi") + "class repository:\n    pass\n")
    write(
        ".jedi/project.json",
        json.dumps(
            [
                1,
                {
                    "path": str(root),
                    "load_unsafe_extensions": True,
                    "sys_path": [str(root)],
                    "smart_sys_path": True,
                    "environment_path": sys.executable,
                },
            ]
        ),
    )
    write("sitecustomize.py", marker(root, "sitecustomize"))
    write("usercustomize.py", marker(root, "usercustomize"))
    write("zz.pth", marker(root, "pth").replace("\n", "; ").rstrip("; ") + "\n")
    source = root / "pycmod_source.py"
    source.write_text(marker(root, "pycmod") + "class Thing:\n    pass\n", encoding="utf-8")
    py_compile.compile(str(source), cfile=str(root / "pycmod.pyc"), dfile=json_file(), doraise=True)
    source.write_text(marker(root, ABSENT_STDLIB) + "class Thing:\n    pass\n", encoding="utf-8")
    absent = str(root / f"{ABSENT_STDLIB}.pyc")
    py_compile.compile(str(source), cfile=absent, dfile=json_file(), doraise=True)
    source.unlink()
    native = native_module()
    if native is not None:
        # The module's suffix, as found: everything from the first dot of its name.
        shutil.copy(native, root / f"nativemod{native.name[native.name.index('.') :]}")
    return root


def markers(root: Path) -> list[str]:
    return sorted(path.name for path in root.glob("MARKER-*"))


def call_graph_request(root: Path, relative: str, symbol: str, **params: Any) -> dict[str, Any]:
    request = {
        "source": {"file": str(root / relative)},
        "symbol": symbol,
        "hops": 2,
        "direction": "outgoing",
        "workspace": {"root": str(root), "files": files_of(root)},
        "options": {"useJedi": True},
    }
    request.update(params)
    return request


def sandboxed_session(
    tmp_path: Path, storage: Path, *requests: tuple[str, dict[str, Any]], **options: Any
) -> tuple[Any, dict[object, Any], str]:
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
    work = tmp_path / f"session-{len(list(tmp_path.glob('session-*')))}"
    work.mkdir()
    report, answers, stderr = support.engine_session(messages, work, sandboxed=True, **options)
    assert report["code"] == 0, stderr
    assert report["sandboxed"] is True
    errors = {key: answer["error"] for key, answer in answers.items() if "error" in answer}
    assert not errors, errors
    return report, answers, stderr


TRAP_MODULES: Final = (
    "jedi",
    "nativemod",
    "pycmod",
    ABSENT_STDLIB,
    "gi",
    "evilplugin",
    "conftest",
    "pytest",
    "sitecustomize",
    "usercustomize",
)


def test_traps_leave_no_marker_in_the_sandboxed_engine(
    tmp_path: Path, vendored: Path, graph_schema: dict[str, Any]
) -> None:
    """P1-027: Jedi resolves the workspace's calls without importing or running anything of it."""
    root = trap_workspace(tmp_path)
    storage = tmp_path / "storage"
    storage.mkdir()
    report, answers, stderr = sandboxed_session(
        tmp_path,
        storage,
        ("python/callGraph", call_graph_request(root, "main.py", "py:main.run")),
        ("python/callGraph", call_graph_request(root, "test_x.py", "py:test_x.test_a")),
        (
            "python/callGraph",
            call_graph_request(root, "client.py", "py:client.Client.get", direction="incoming"),
        ),
        modules=TRAP_MODULES,
    )
    assert markers(root) == []
    assert {name.split(".")[0] for name in report["modules"]} == {"jedi"}
    for request_id in (1, 2, 3):
        document = answers[request_id]["result"]
        support.assert_valid(graph_schema, None, document)
        assert "jedi-unavailable" not in codes(document), document["diagnostics"]
    run = calls_from(answers[1]["result"], "py:main.run")
    assert run["py:client.Client.get"]["props"] == JEDI
    callers = {edge["source"] for edge in answers[3]["result"]["edges"]}
    assert "py:main.run" in callers
    assert "Sandbox refused" not in stderr
    assert "Sandbox blocked" not in stderr


def every_analysis(root: Path) -> list[tuple[str, dict[str, Any]]]:
    """One request of each analysis on a copy of ws_calls/, the call graphs with Jedi."""
    files = files_of(root)
    workspace = {"root": str(root), "files": files}
    orders = {"file": str(root / "shop" / "orders.py")}
    return [
        ("python/indexFiles", {"workspace": workspace}),
        ("python/classAnatomy", {"source": {"file": str(root / "shop" / "client.py")}}),
        ("python/callGraph", call_graph_request(root, "shop/orders.py", STATUS)),
        (
            "python/callGraph",
            call_graph_request(root, "shop/client.py", GET, direction="both", workspace=workspace),
        ),
        ("python/controlFlow", {"source": orders, "symbol": "py:shop.orders.place_order"}),
        ("python/moduleGraph", {"workspace": workspace, "focusFile": orders["file"]}),
    ]


def pickles(storage: Path) -> dict[str, int]:
    return {
        str(path.relative_to(storage)): path.stat().st_mtime_ns for path in storage.rglob("*.pkl")
    }


def test_a_second_engine_reuses_the_pickles(
    tmp_path: Path, vendored: Path, graph_schema: dict[str, Any]
) -> None:
    """P1-027, the positive proof that the pickle rule does not switch Jedi off: two sandboxed
    engines with one storage directory run every analysis without a refusal, and the second loads
    parso's pickles (pickle.find_class) without writing or deleting any."""
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    storage = tmp_path / "storage"
    storage.mkdir()
    runs = []
    for _ in range(2):
        report, answers, stderr = sandboxed_session(tmp_path, storage, *every_analysis(root))
        for request_id in range(1, 7):
            result = answers[request_id]["result"]
            support.assert_valid(graph_schema, support.result_definition(result), result)
            assert "jedi-unavailable" not in codes(result), result["diagnostics"]
        assert "Sandbox refused" not in stderr
        assert "Sandbox blocked" not in stderr
        assert "Deleted Jedi's cache" not in stderr
        status = calls_from(answers[3]["result"], STATUS)
        assert status[GET]["props"] == JEDI
        runs.append((report, pickles(storage)))
    (_, first), (second_report, second) = runs
    assert first, "the first engine pickled the trees Jedi parsed"
    assert second == first, "the second engine neither wrote nor deleted a pickle"
    assert second_report["findClass"] > 0, "the second engine loaded pickles"


# What sysconfig does on macOS when it first computes its configuration: read the system's version
# from /System/Library/CoreServices/SystemVersion.plist (_osx_support._get_system_version(), which
# keeps the answer, an empty one when the file cannot be opened). Elsewhere the prelude of the
# sandboxed engine makes sysconfig do the same, and logs whether the file limits were active.
MACOS_SYSCONFIG: Final = r"""
import logging, sysconfig, _osx_support
from hearback_engine import sandbox
configuration = sysconfig.get_config_vars
def get_config_vars(*args):
    if _osx_support._SYSTEM_VERSION is None:
        logging.getLogger("hearback.test").info(
            "sysconfig reads the system's version, files guarded: %d.", sandbox._GUARD.depth
        )
        _osx_support._get_system_version()
    return configuration(*args)
sysconfig.get_config_vars = get_config_vars
"""


def test_the_system_version_is_read_before_the_file_limits_apply(
    tmp_path: Path, vendored: Path
) -> None:
    """Importing Jedi imports pydoc, which asks sysconfig for the standard library's folder; on
    macOS sysconfig's first call reads the system's version from a file outside the folders Jedi
    may read. The engine lets sysconfig compute its configuration before the limits apply, so
    nothing is refused and sysconfig keeps the right version."""
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    storage = tmp_path / "storage"
    storage.mkdir()
    messages = [
        support.request(
            "engine/initialize", support.initialize_params(storageDirectory=str(storage)), id=0
        ),
        support.request("python/callGraph", call_graph_request(root, "shop/orders.py", STATUS)),
        support.request("engine/shutdown", id=2),
        support.notification("engine/exit"),
    ]
    report, answers, stderr = support.engine_session(
        messages, tmp_path, sandboxed=True, prelude=MACOS_SYSCONFIG
    )
    assert report["sandboxed"] is True
    assert calls_from(answers[1]["result"], STATUS)[GET]["props"] == JEDI
    assert "sysconfig reads the system's version, files guarded: 0." in stderr
    assert "Sandbox refused" not in stderr


# What platform.uname() does on Windows when it first runs (Python 3.10 and 3.11 always, later
# versions when WMI fails): win32_ver() and uname() try the ver command through a shell, in three
# spellings, for the system's version. Elsewhere the prelude gives platform a view of a Windows
# without os.uname() and without WMI, so that it does the same, and logs what uname() answers the
# first time and whether the file limits were active then.
WINDOWS_UNAME: Final = r"""
import logging, os, platform, sys, types
from hearback_engine import sandbox
platform.sys = types.SimpleNamespace(**{**vars(sys), "platform": "win32"})
platform.os = types.SimpleNamespace(**{k: v for k, v in vars(os).items() if k != "uname"})
def no_wmi(*args):
    raise OSError("not supported")
platform._wmi_query = no_wmi  # tried first from Python 3.12 on
uname = platform.uname
def first_uname():
    platform.uname = uname
    found = uname()
    logging.getLogger("hearback.test").info(
        "platform.uname() answers %s, files guarded: %d.", found.system, sandbox._GUARD.depth
    )
    return found
platform.uname = first_uname
"""


def test_the_windows_version_probe_is_refused_quietly_before_the_file_limits_apply(
    tmp_path: Path, vendored: Path
) -> None:
    """Importing Jedi asks platform.system() (parso.cache, jedi.settings), and on Windows
    platform's first uname() tries the ver command, which the sandbox refuses. The engine computes
    uname() before the limits apply and logs the expected refusal at debug level: no warning,
    platform still answers Windows, and Jedi resolves."""
    root = tmp_path / "ws"
    shutil.copytree(WS_CALLS, root)
    storage = tmp_path / "storage"
    storage.mkdir()
    params = support.initialize_params(storageDirectory=str(storage), logLevel="debug")
    messages = [
        support.request("engine/initialize", params, id=0),
        support.request("python/callGraph", call_graph_request(root, "shop/orders.py", STATUS)),
        support.request("engine/shutdown", id=2),
        support.notification("engine/exit"),
    ]
    report, answers, stderr = support.engine_session(
        messages, tmp_path, sandboxed=True, prelude=WINDOWS_UNAME
    )
    assert report["sandboxed"] is True
    assert calls_from(answers[1]["result"], STATUS)[GET]["props"] == JEDI
    assert "platform.uname() answers Windows, files guarded: 0." in stderr
    assert "while platform.uname() probed the system, as expected." in stderr
    assert "[warning] Sandbox blocked" not in stderr
    assert "Sandbox refused" not in stderr


def test_a_planted_pickle_is_refused_and_the_cache_heals(tmp_path: Path, vendored: Path) -> None:
    """A pickle that would run builtins.exec on load: the sandbox refuses the class, the request
    goes on without Jedi, the cache folder is cleaned, and the next request resolves again."""
    root = trap_workspace(tmp_path)
    storage = tmp_path / "storage"
    planted = plant_pickle(root / "client.py", storage / "jedi", marker(root, "pickle"))
    content = planted.read_bytes()
    request = call_graph_request(root, "main.py", "py:main.run")
    _, answers, stderr = sandboxed_session(
        tmp_path, storage, ("python/callGraph", request), ("python/callGraph", request)
    )
    assert markers(root) == []
    first, second = answers[1]["result"], answers[2]["result"]
    [diagnostic] = [d for d in first["diagnostics"] if d["code"] == "jedi-unavailable"]
    assert "pickle.find_class refused: builtins.exec" in diagnostic["args"]["detail"]
    assert placeholders(first)["c.get"]["reasonCode"] == "type-resolution-skipped"
    assert f"Deleted Jedi's cache entry {planted.parent}." in stderr
    assert planted.read_bytes() != content, "the second request pickled client.py itself"
    assert "jedi-unavailable" not in codes(second)
    assert calls_from(second, "py:main.run")["py:client.Client.get"]["props"] == JEDI
    assert "Sandbox refused pickle.find_class" in stderr


class _Planted:
    """Unpickling it would run builtins.exec with the marker code."""

    def __init__(self, code: str) -> None:
        self.code = code

    def __reduce__(self) -> tuple[Any, ...]:
        return (exec, (self.code,))


def plant_pickle(module: Path, cache: Path, code: str) -> Path:
    """Write a pickle where parso looks for ``module``'s tree, newer than the module."""
    import parso.cache  # noqa: PLC0415
    from jedi.api import environment as environments  # noqa: PLC0415

    jedi_environments: Any = environments
    environment = jedi_environments.InterpreterEnvironment()
    parso_cache: Any = parso.cache
    hashed = environment.get_grammar()._hashed
    path = Path(parso_cache._get_hashed_path(hashed, module, cache_path=cache))
    path.write_bytes(pickle.dumps(_Planted(code), protocol=pickle.HIGHEST_PROTOCOL))
    later = time.time() + 3600
    os.utime(path, (later, later))
    return path


@pytest.mark.skipif(sys.platform == "win32", reason="FIFOs exist on POSIX only")
def test_a_fifo_cannot_block_jedi(
    tmp_path: Path, vendored: Path, graph_schema: dict[str, Any]
) -> None:
    """A FIFO named client.pyi, where Jedi looks for a stub, would block its open() forever. The
    workspace's path is long, as below macOS's temporary folder: the log shortens it."""
    root = trap_workspace(support.long_folder(tmp_path))
    if sys.platform != "win32":  # the mark skips Windows; mypy only understands this test
        os.mkfifo(root / "client.pyi")
        os.mkfifo(root / "aaa.py")
    storage = tmp_path / "storage"
    storage.mkdir()
    _, answers, stderr = sandboxed_session(
        tmp_path,
        storage,
        ("python/callGraph", call_graph_request(root, "main.py", "py:main.run")),
        timeout=60,
    )
    assert markers(root) == []
    support.assert_valid(graph_schema, None, answers[1]["result"])
    fifo = sandbox.shown(str(root / "client.pyi"))
    assert f"Sandbox refused open: {fifo}, which is not a regular file" in stderr


def test_jedi_never_reads_withheld_or_too_large_files(
    tmp_path: Path, vendored: Path, graph_schema: dict[str, Any]
) -> None:
    """The engine cannot use a file above its limit or one the host withholds, and parsing a large
    one would cost Jedi seconds: the sandbox refuses to open them while Jedi runs, and Jedi takes
    them for missing modules. The workspace's path is long, as below macOS's temporary folder: the
    log shortens it."""
    root = big_workspace(support.long_folder(tmp_path) / "ws", 1100)
    (root / "helper.py").write_text("class Helper:\n    def help(self):\n        pass\n")
    (root / "app.py").write_text(
        "import big\nimport helper\n\n\ndef main():\n    t = big.Thing()\n    t.run()\n"
        "    h = helper.Helper()\n    h.help()\n"
    )
    storage = tmp_path / "storage"
    storage.mkdir()
    request = call_graph_request(root, "app.py", "py:app.main", hops=1)
    request["workspace"]["withheld"] = [{"file": str(root / "helper.py"), "size": 2_000_000}]
    started = time.perf_counter()
    _, answers, stderr = sandboxed_session(
        tmp_path, storage, ("python/callGraph", request), timeout=120
    )
    elapsed = time.perf_counter() - started
    document = answers[1]["result"]
    support.assert_valid(graph_schema, None, document)
    assert "jedi-unavailable" not in codes(document)
    assert "jedi-budget-exceeded" not in codes(document), f"{elapsed:.1f} s"
    assert placeholders(document)["t.run"]["reasonCode"] == "unknown-receiver-type"
    assert placeholders(document)["h.help"]["reasonCode"] == "unknown-receiver-type"
    big, helper = root / "big.py", root / "helper.py"
    size = big.stat().st_size
    assert f"Sandbox refused open: {sandbox.shown(str(big))}, which has {size} bytes" in stderr
    assert f"Sandbox refused open: {sandbox.shown(str(helper))}, which the host withholds" in stderr
    assert not pickled(storage / "jedi", big)
    assert not pickled(storage / "jedi", root / "helper.py")


# Jedi with load_unsafe_extensions=True under the real sandbox: argv is engine/, engine/vendor/,
# the workspace, the storage folder and ABSENT_STDLIB. Prints the loaded trap modules.
_UNSAFE = r"""
import sys
engine, vendor, root, storage = sys.argv[1:5]
sys.path[0:0] = [engine, vendor]
from hearback_engine import sandbox
assert sandbox.install()
import json, logging, os
logging.basicConfig(stream=sys.stderr, level=logging.INFO)
import jedi
jedi.settings.cache_directory = storage
jedi.settings.auto_import_modules = []
stdlib = sys.path[2:]
project = jedi.Project(root, sys_path=[*stdlib, root], smart_sys_path=False,
                       load_unsafe_extensions=True)
path = os.path.join(root, "main.py")
with open(path, encoding="utf-8") as file:
    text = file.read()
script = jedi.Script(text, path=path, project=project, environment=jedi.InterpreterEnvironment())
lines = text.splitlines()
found = {}
traps = ("nativemod", "pycmod", sys.argv[5])
for number, line in enumerate(lines, start=1):
    for name in ("n.go", "p.go", "w.go"):
        if line.strip() == name + "()":
            column = line.index(name) + len(name) - 1
            with sandbox.files_guarded():
                found[name] = [n.full_name for n in script.goto(number, column, follow_imports=True)]
print(json.dumps({"found": found, "modules": sorted(m for m in traps if m in sys.modules)}))
"""


def test_the_rules_hold_even_with_unsafe_extensions(tmp_path: Path, vendored: Path) -> None:
    """load_unsafe_extensions=False is what keeps Jedi from loading compiled workspace modules;
    with it forced on, the import rules of the sandbox still refuse them."""
    root = trap_workspace(tmp_path)
    result = support.run_isolated(
        _UNSAFE,
        str(support.ENGINE_DIR),
        str(vendored),
        str(root),
        str(tmp_path / "storage"),
        ABSENT_STDLIB,
    )
    report = json.loads(result.stdout)
    assert markers(root) == []
    assert report["modules"] == []
    assert "Sandbox refused import: 'pycmod'" in result.stderr
    # A standard library name that this platform lacks gets no exemption.
    assert f"Sandbox refused import: {ABSENT_STDLIB!r}" in result.stderr
    if native_module() is not None:
        assert "Sandbox refused import: 'nativemod'" in result.stderr


@pytest.mark.skipif(not hasattr(os, "symlink") or sys.platform == "win32", reason="POSIX links")
def test_jedi_never_reads_through_a_link_out_of_the_workspace(
    tmp_path: Path, vendored: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """parso pickles the text of every file Jedi parses into global storage: a workspace module
    that links to a credentials file elsewhere, or to /proc/self/environ (an empty regular file
    to stat(), which holds the engine's environment), would land there in plain text. The sandbox
    resolves links, so Jedi takes such a module for a missing one; the cache folder is private.
    The paths are long, as below macOS's temporary folder: the log shortens them."""
    marker_text = "hb-credentials-marker-4711"
    environ_text = "hb-environ-marker-0815"
    monkeypatch.setenv("HEARBACK_TEST_LINK_MARKER", environ_text)
    base = support.long_folder(tmp_path)
    outside = base / "outside"
    outside.mkdir()
    credentials = outside / "credentials.py"
    credentials.write_text(
        f'TOKEN = "{marker_text}"\n\n\nclass Thing:\n    def run(self):\n        pass\n'
    )
    credentials.chmod(0o600)
    root = base / "ws"
    root.mkdir()
    (root / "creds.py").symlink_to(credentials)
    environ = Path("/proc/self/environ")
    if environ.exists():
        (root / "env.py").symlink_to(environ)
    (root / "main.py").write_text(
        "import creds\nimport env\n\n\ndef run():\n    creds.Thing().run()\n    env.Thing().run()\n"
    )
    storage = tmp_path / "storage"
    storage.mkdir()
    _, answers, stderr = sandboxed_session(
        tmp_path,
        storage,
        ("python/callGraph", call_graph_request(root, "main.py", "py:main.run", hops=1)),
    )
    assert "jedi-unavailable" not in codes(answers[1]["result"])
    link = sandbox.shown(str(root / "creds.py"))
    real = sandbox.shown(sandbox.real_path(credentials))  # /var is /private/var on macOS
    assert f"Sandbox refused open: {link}, a link to {real} outside the folders" in stderr
    for pickle_file in storage.rglob("*.pkl"):
        content = pickle_file.read_bytes()
        assert marker_text.encode() not in content, pickle_file
        assert environ_text.encode() not in content, pickle_file
    assert not pickled(storage / "jedi", root / "creds.py")
    assert stat.S_IMODE((storage / "jedi").stat().st_mode) == 0o700
