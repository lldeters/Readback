"""The analysis registry: lazy loading, params checks, meta, cancellation and the session."""

from __future__ import annotations

import io
import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
import support
from support import EngineHarness

from hearback_engine import ENGINE_VERSION, analysis, graph, rpc
from hearback_engine import validation as check
from hearback_engine.analysis import ANALYSES, ORDER, Analysis, Job, Session
from hearback_engine.cache import SourceCache
from hearback_engine.graph import GraphDocument
from hearback_engine.protocol import ControlFlowParams, ErrorCode, Method
from hearback_engine.rpc import CancelToken, RequestCancelledError, RequestContext
from hearback_engine.server import Engine

# ADR 012: the analysis requests, between engine/shutdown and the notifications.
ADR_012_ORDER = [
    "python/classAnatomy",
    "python/callGraph",
    "python/controlFlow",
    "python/moduleGraph",
    "python/indexFiles",
    "diff/compare",
]
# The stand-ins' method. Their engines serve no built-in analysis, so it may be one that ANALYSES
# implements too.
TEST_METHOD = "python/controlFlow"
# Starts an engine that serves the given analyses only (the ``start`` fixture).
Start = Callable[..., EngineHarness]


class Settings:
    workspace_trusted = True
    locale: str | None = "de"
    storage_directory: str | None = None


def context(token: CancelToken | None = None) -> RequestContext:
    return RequestContext(1, TEST_METHOD, token or CancelToken())


def control_flow(
    run: Callable[[ControlFlowParams, Job], GraphDocument],
) -> Analysis[ControlFlowParams, GraphDocument]:
    """A stand-in analysis on TEST_METHOD with the params of python/controlFlow."""
    return Analysis(TEST_METHOD, check.control_flow_params, lambda: run)


def empty(params: ControlFlowParams, job: Job) -> GraphDocument:
    return graph.empty_document("controlFlow")


@pytest.fixture
def start() -> Iterator[Start]:
    """Starts engines that serve only the given stand-ins, without the built-in analyses."""
    harnesses: list[EngineHarness] = []

    def start(*analyses: Analysis[Any, Any]) -> EngineHarness:
        harness = EngineHarness(analyses=analyses)
        harnesses.append(harness)
        return harness.start()

    yield start
    for harness in harnesses:
        harness.close()


def test_the_order_of_adr_012() -> None:
    assert list(ORDER) == ADR_012_ORDER


def test_the_registry_follows_the_order() -> None:
    positions = [ORDER.index(entry.method) for entry in ANALYSES]
    assert positions == sorted(set(positions))


def test_the_engine_lists_the_analyses_between_its_requests_and_notifications() -> None:
    names = Engine(io.BytesIO(), io.BytesIO(), sandboxed=False).methods.names()
    requests = [Method.INITIALIZE, Method.PING, Method.SHUTDOWN]
    notifications = [Method.EXIT, Method.SET_LOG_LEVEL]
    assert names == [*requests, *(entry.method for entry in ANALYSES), *notifications]


def test_an_engine_serves_the_analyses_it_is_given(start: Start) -> None:
    """A stand-in replaces the built-in analyses, so it can take a method that they implement."""
    assert TEST_METHOD in [entry.method for entry in ANALYSES]
    names = start(control_flow(empty)).engine.methods.names()
    requests = [Method.INITIALIZE, Method.PING, Method.SHUTDOWN]
    assert names == [*requests, TEST_METHOD, Method.EXIT, Method.SET_LOG_LEVEL]
    with pytest.raises(ValueError, match="ORDER"):
        EngineHarness(analyses=[control_flow(empty), control_flow(empty)])


@pytest.mark.parametrize(
    "methods",
    [["python/unknown"], ["diff/compare", "python/classAnatomy"], [TEST_METHOD, TEST_METHOD]],
)
def test_register_rejects_entries_out_of_order(methods: list[str]) -> None:
    entries = [Analysis(method, check.control_flow_params, lambda: empty) for method in methods]
    with pytest.raises(ValueError, match="ORDER"):
        analysis.register(rpc.MethodTable(), Session(Settings()), entries)


def test_analyses_load_on_the_first_request(
    start: Start, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "hb_lazy_analysis.py").write_text(
        "from hearback_engine import graph\n"
        "LOADS = []\n"
        "LOADS.append(1)\n"
        "def run(params, job):\n"
        "    return graph.empty_document('controlFlow')\n",
        encoding="utf-8",
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    loads: list[str] = []

    def load() -> Callable[[ControlFlowParams, Job], GraphDocument]:
        loads.append("load")
        import hb_lazy_analysis  # type: ignore[import-not-found]  # noqa: PLC0415

        return hb_lazy_analysis.run  # type: ignore[no-any-return]

    harness = start(Analysis(TEST_METHOD, check.control_flow_params, load))
    assert "hb_lazy_analysis" not in sys.modules
    harness.initialize()
    params = {"source": {"file": "/w/a.py", "text": ""}, "symbol": "py:a.f"}
    for request_id in (1, 2):
        response = harness.call(TEST_METHOD, params, id=request_id)
        assert response["result"]["view"] == "controlFlow"
    assert loads == ["load"]
    assert sys.modules["hb_lazy_analysis"].LOADS == [1]
    del sys.modules["hb_lazy_analysis"]


def test_invalid_params_are_rejected_before_loading(start: Start) -> None:
    def load() -> Callable[[ControlFlowParams, Job], GraphDocument]:
        raise AssertionError("must not load")

    harness = start(Analysis(TEST_METHOD, check.control_flow_params, load))
    harness.initialize()
    response = harness.call(TEST_METHOD, {"source": {"file": "/w/a.py"}})
    assert response["error"]["code"] == ErrorCode.INVALID_PARAMS
    assert "position or params.symbol" in response["error"]["data"]["detail"]


def test_the_handler_sets_the_duration(start: Start) -> None:
    def run(params: ControlFlowParams, job: Job) -> GraphDocument:
        document = graph.empty_document("controlFlow", duration_ms=12345.0)
        document["meta"] = job.meta(base_revision="3f2c1d9e")
        document["meta"]["durationMs"] = -1.0  # overwritten by the handler
        return document

    harness = start(control_flow(run))
    harness.initialize()
    response = harness.call(TEST_METHOD, {"source": {"file": "/w/a.py"}, "symbol": "py:a.f"})
    meta = response["result"]["meta"]
    assert 0 <= meta["durationMs"] < 10_000
    assert meta["baseRevision"] == "3f2c1d9e"


def test_a_broken_file_is_a_result_not_an_error(start: Start, graph_schema: dict[str, Any]) -> None:
    """P1-025: a syntax error comes back as a diagnostic with a range, never as -32603."""

    def run(params: ControlFlowParams, job: Job) -> GraphDocument:
        source = job.workspace(source=params["source"]).load(params["source"]["file"])
        assert source is not None
        document = graph.empty_document("controlFlow")
        document["diagnostics"] = source.diagnostics()
        document["meta"] = job.meta()
        return document

    harness = start(control_flow(run))
    harness.initialize()
    params = {"source": {"file": "/w/a.py", "text": "def f(:\n    pass\n"}, "symbol": "py:a.f"}
    response = harness.call(TEST_METHOD, params)
    assert "result" in response, response
    support.assert_valid(graph_schema, None, response["result"])
    [diagnostic] = response["result"]["diagnostics"]
    assert diagnostic["code"] == "syntax-error"
    assert diagnostic["range"]["start"] == {"line": 0, "character": 6}


def test_a_cancelled_analysis_answers_request_cancelled(start: Start) -> None:
    def run(params: ControlFlowParams, job: Job) -> GraphDocument:
        assert job.context.wait_cancelled(10), "the cancel never arrived"
        for _ in job.each(range(3)):
            pass
        raise AssertionError("job.each() must stop a cancelled request")

    harness = start(control_flow(run))
    harness.initialize()
    harness.send(
        support.request(TEST_METHOD, {"source": {"file": "/w/a.py"}, "symbol": "py:a"}, id=7),
        support.notification(Method.CANCEL_REQUEST, {"id": 7}),
    )
    response = harness.receive()
    assert response["id"] == 7
    assert response["error"]["code"] == ErrorCode.REQUEST_CANCELLED


def test_job_checkpoints() -> None:
    token = CancelToken()
    job = Job(context(token), Session(Settings()))
    seen = []
    with pytest.raises(RequestCancelledError):
        for item in job.each(["a.py", "b.py", "c.py"]):
            seen.append(item)
            if item == "b.py":
                token.cancel()
    assert seen == ["a.py", "b.py"]
    with pytest.raises(RequestCancelledError):
        job.checkpoint()


def test_job_timing_and_meta() -> None:
    ticks = iter([10.0, 10.25, 10.5])
    job = Job(context(), Session(Settings()), clock=lambda: next(ticks))
    assert job.elapsed_ms() == 250.0
    assert job.meta(base_revision="abc") == {
        "engineVersion": ENGINE_VERSION,
        "durationMs": 500.0,
        "baseRevision": "abc",
    }


def test_the_session_creates_its_cache_on_first_use() -> None:
    session = Session(Settings())
    assert session._sources is None
    cache = session.sources
    assert isinstance(cache, SourceCache)
    assert session.sources is cache
    given = SourceCache()
    assert Session(Settings(), sources=given).sources is given
    job = Job(context(), Session(Settings(), sources=given))
    assert job.sources is given
    view = job.workspace(root="/w", files=["/w/a.py"], overlays=[{"file": "/w/a.py", "text": ""}])
    assert (view.root, view.files, view.text("/w/a.py")) == ("/w", ("/w/a.py",), "")


def test_the_session_reads_the_settings_of_initialize(engine: EngineHarness) -> None:
    engine.initialize(workspaceTrusted=False, locale="de", storageDirectory="/s/engine")
    settings = engine.engine.session.settings
    assert settings.workspace_trusted is False
    assert settings.locale == "de"
    assert settings.storage_directory == "/s/engine"


def test_startup_imports_no_analysis_code(vendored: Path) -> None:
    """The engine starts without the parsing modules; the first analysis request loads them."""
    code = (
        "import sys; sys.path[0:0] = [sys.argv[1], sys.argv[2]];"
        "import hearback_engine.server as s, io;"
        "s.Engine(io.BytesIO(), io.BytesIO(), sandboxed=False);"
        "print(sorted(m for m in sys.modules if m.startswith(("
        "'hearback_engine.python_analysis.', 'hearback_engine.sql_analysis',"
        "'hearback_engine.cache', 'hearback_engine.workspace'))))"
    )
    result = subprocess.run(
        [*support.isolated_python(code), str(support.ENGINE_DIR), str(vendored)],
        capture_output=True,
        check=True,
        text=True,
        env=support.sanitized_env(),
    )
    assert result.stdout.strip() == "[]"
