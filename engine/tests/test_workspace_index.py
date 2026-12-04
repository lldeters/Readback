"""python/indexFiles and the workspace index (P1-019, P1-021, P1-022, ADR 013): per-file
summaries, their reuse without reading unchanged files, cancellation, and the reverse index of
callers."""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Any, Final

import pytest
import support

from hearback_engine.analysis import Job, Session
from hearback_engine.graph import IndexResult
from hearback_engine.python_analysis import workspace_index
from hearback_engine.python_analysis.modules import ModuleName
from hearback_engine.python_analysis.workspace_index import (
    Callers,
    ClassSummary,
    DynamicSummary,
    FileSummary,
    FunctionSummary,
    ImportSummary,
    WorkspaceIndex,
)
from hearback_engine.rpc import CancelToken, RequestCancelledError, RequestContext
from hearback_engine.workspace import MAX_FILE_BYTES, Workspace

FIXTURE: Final = support.FIXTURES_DIR / "python" / "ws_calls"
# Older than the parse cache's 2 s window, so that its (size, mtime_ns) signature counts.
OLD: Final = 1_600_000_000


class CancelAfter(CancelToken):
    """A token that reports the cancellation from its ``checks``-th check on."""

    __slots__ = ("_checks",)

    def __init__(self, checks: int) -> None:
        super().__init__()
        self._checks = checks

    @property
    def cancelled(self) -> bool:
        self._checks -= 1
        return self._checks < 0


def job(session: Session, token: CancelToken | None = None) -> Job:
    context = RequestContext(1, "python/indexFiles", token or CancelToken())
    return Job(context, session)


def index(session: Session, root: Path, files: list[str], **batch: Any) -> IndexResult:
    params: Any = {"workspace": {"root": str(root), "files": files, **batch}}
    return workspace_index.analyze(params, job(session))


def workspace_copy(tmp_path: Path) -> tuple[Path, list[str]]:
    """The ws_calls fixture in ``tmp_path``, every file older than the cache's racy window."""
    root = tmp_path / "ws"
    shutil.copytree(FIXTURE, root)
    files = sorted(str(path) for path in root.rglob("*.py"))
    for path in files:
        os.utime(path, ns=(OLD * 10**9, OLD * 10**9))
    return root, files


@pytest.fixture
def session() -> Session:
    return Session(support.AnalysisSettings())


def test_a_batch_is_summarized(
    session: Session, tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    root, files = workspace_copy(tmp_path)
    result = index(session, root, files)
    support.assert_valid(graph_schema, "IndexResult", result)
    assert result["root"] == str(root)
    assert (result["files"], result["parsed"], result["reused"]) == (len(files), len(files), 0)
    assert result["diagnostics"] == []
    assert len(session.index) == len(files)


def test_a_second_batch_reuses_the_summaries_without_reading_the_files(
    session: Session, tmp_path: Path
) -> None:
    root, files = workspace_copy(tmp_path)
    index(session, root, files)
    reads, hashes = session.sources.stats.reads, session.sources.stats.hashes
    result = index(session, root, files)
    assert (result["parsed"], result["reused"]) == (0, len(files))
    assert session.sources.stats.reads == reads
    assert session.sources.stats.hashes == hashes


def test_a_changed_file_is_summarized_again(session: Session, tmp_path: Path) -> None:
    root, files = workspace_copy(tmp_path)
    index(session, root, files)
    changed = root / "app.py"
    changed.write_text("def main():\n    return 1\n", encoding="utf-8")
    os.utime(changed, ns=((OLD + 10) * 10**9, (OLD + 10) * 10**9))
    result = index(session, root, files)
    assert (result["parsed"], result["reused"]) == (1, len(files) - 1)
    summary = session.index.lookup(
        str(root), str(changed), Workspace(session.sources, root=str(root)), ModuleName("app")
    ).summary
    assert summary is not None
    assert [function.id for function in summary.functions] == ["py:app.main"]


def test_a_file_read_again_with_the_same_text_keeps_its_summary(
    session: Session, tmp_path: Path
) -> None:
    root, files = workspace_copy(tmp_path)
    index(session, root, files)
    touched = root / "app.py"
    os.utime(touched, ns=((OLD + 10) * 10**9, (OLD + 10) * 10**9))
    reads = session.sources.stats.reads
    result = index(session, root, files)
    assert (result["parsed"], result["reused"]) == (0, len(files))
    assert session.sources.stats.reads == reads + 1


def test_overlays_come_first_and_are_reused_by_their_text(session: Session, tmp_path: Path) -> None:
    root, files = workspace_copy(tmp_path)
    app = str(root / "app.py")
    overlay = [{"file": app, "text": "def overlay():\n    return 1\n"}]
    first = index(session, root, files, overlays=overlay)
    assert (first["parsed"], first["reused"]) == (len(files), 0)
    reads = session.sources.stats.reads
    second = index(session, root, files, overlays=overlay)
    assert (second["parsed"], second["reused"]) == (0, len(files))
    assert session.sources.stats.reads == reads
    on_disk = index(session, root, files)
    assert (on_disk["parsed"], on_disk["reused"]) == (1, len(files) - 1)


def test_a_cancelled_batch_keeps_its_finished_summaries(session: Session, tmp_path: Path) -> None:
    """P1-022: the summaries built before the cancellation stay, so Retry resumes from them."""
    root, files = workspace_copy(tmp_path)
    params: Any = {"workspace": {"root": str(root), "files": files}}
    with pytest.raises(RequestCancelledError):
        workspace_index.analyze(params, job(session, CancelAfter(2)))
    assert len(session.index) == 2
    result = index(session, root, files)
    assert (result["parsed"], result["reused"]) == (len(files) - 2, 2)


def test_files_without_a_text_have_diagnostics_and_no_cached_summary(
    session: Session, tmp_path: Path, graph_schema: dict[str, Any]
) -> None:
    root = tmp_path / "ws"
    root.mkdir()
    broken = root / "broken.py"
    broken.write_text("def f(:\n", encoding="utf-8")
    large = root / "large.py"
    large.write_bytes(b"#" * (MAX_FILE_BYTES + 1))
    missing = root / "missing.py"
    folder = root / "folder.py"
    folder.mkdir()
    files = [str(path) for path in (broken, large, missing, folder)]
    result = index(session, root, files)
    support.assert_valid(graph_schema, "IndexResult", result)
    codes = {
        (diagnostic.get("file") or diagnostic["range"]["file"], diagnostic["code"])
        for diagnostic in result["diagnostics"]
    }
    assert codes == {
        (str(broken), "syntax-error"),
        (str(large), "file-too-large"),
        (str(missing), "file-unreadable"),
        (str(folder), "file-unreadable"),
    }
    # The file with a syntax error has a summary; the others are tried again next time.
    assert (result["parsed"], result["reused"]) == (1, 0)
    assert len(session.index) == 1
    again = index(session, root, files)
    assert (again["parsed"], again["reused"]) == (0, 1)
    assert len(again["diagnostics"]) == len(files)


def test_a_withheld_document_is_reported_without_being_opened(session: Session) -> None:
    sources = session.sources
    workspace = Workspace(
        sources, root="/w", files=["/w/big.py"], withheld={"/w/big.py": 2_000_000}
    )
    found = session.index.lookup("/w", "/w/big.py", workspace, ModuleName("big"))
    assert found.summary is not None
    assert (found.parsed, found.reused) == (False, False)
    [diagnostic] = found.summary.diagnostics()
    assert diagnostic["code"] == "file-too-large"
    assert diagnostic["args"] == {"size": 2_000_000, "limit": MAX_FILE_BYTES}
    assert sources.stats.reads == 0
    assert len(session.index) == 0


def test_a_deleted_file_has_no_summary(session: Session) -> None:
    workspace = Workspace(session.sources, root="/w", texts={"/w/gone.py": None})
    found = session.index.lookup("/w", "/w/gone.py", workspace, ModuleName("gone"))
    assert found.summary is None


def test_a_summary_belongs_to_its_module_name_and_engine_version(
    session: Session, tmp_path: Path
) -> None:
    sources = session.sources
    path = str(tmp_path / "m.py")
    workspace = Workspace(sources, root=str(tmp_path), texts={path: "def f():\n    g()\n"})
    first = WorkspaceIndex(sources, engine_version="1.0.0")
    assert first.lookup(str(tmp_path), path, workspace, ModuleName("m")).parsed
    assert first.lookup(str(tmp_path), path, workspace, ModuleName("m")).reused
    renamed = first.lookup(str(tmp_path), path, workspace, ModuleName("pkg.m"))
    assert renamed.parsed
    assert renamed.summary is not None
    assert [function.id for function in renamed.summary.functions] == ["py:pkg.m.f"]
    assert first.lookup(str(tmp_path), path, workspace, ModuleName("pkg.m")).reused
    other = first.lookup("/elsewhere", path, workspace, ModuleName("pkg.m"))
    assert other.parsed  # another workspace folder
    newer = WorkspaceIndex(sources, engine_version="1.0.1")
    newer._summaries = first._summaries  # the same entries, another engine
    assert newer.lookup(str(tmp_path), path, workspace, ModuleName("pkg.m")).parsed


def summary_of(text: str, name: str = "m", *, package: bool = False) -> FileSummary:
    sources = Session(support.AnalysisSettings()).sources
    path = f"/w/{name.replace('.', '/')}{'/__init__' if package else ''}.py"
    workspace = Workspace(sources, root="/w", texts={path: text})
    found = WorkspaceIndex(sources).lookup("/w", path, workspace, ModuleName(name, package))
    assert found.summary is not None
    return found.summary


def test_a_summary_holds_definitions_imports_and_call_sites() -> None:
    summary = summary_of(
        "import json\n"
        "from . import pricing as p\n"
        "from .client import Client as C\n"
        "\n"
        "class Shop(models.Base, C):\n"
        "    def __init__(self):\n"
        "        super().__init__()\n"
        "        self.items = []\n"
        "\n"
        "    def run(self, key):\n"
        "        def inner():\n"
        "            return key()\n"
        "        self.handlers[key]()\n"
        "        make()()\n"
        "        (lambda: 1)()\n"
        "        p.total([x() for x in self.items])\n"
        "        return json.dumps(p.total(inner()))\n",
        "shop.orders",
    )
    assert summary.module == ModuleName("shop.orders")
    assert summary.functions == (
        FunctionSummary(
            "py:shop.orders.Shop.__init__",
            "__init__",
            "method",
            (("attribute", "__init__"), ("name", "super")),
        ),
        FunctionSummary(
            "py:shop.orders.Shop.run",
            "run",
            "method",
            (
                ("subscript", None),
                ("call", None),
                ("name", "make"),
                ("other", None),
                ("attribute", "total"),
                ("name", "x"),
                ("attribute", "dumps"),
                ("name", "inner"),
            ),
        ),
        FunctionSummary("py:shop.orders.Shop.run.inner", "inner", "function", (("name", "key"),)),
    )
    assert summary.classes == (ClassSummary("py:shop.orders.Shop", "Shop", ("Base", "C"), True),)
    assert summary.imports == (
        ImportSummary("json", "json", None, "json", "json", (), 0, (0, 0, 0, 11)),
        ImportSummary("p", "shop", "pricing", None, ".", (), 1, (1, 0, 1, 26)),
        ImportSummary("C", "shop.client", "Client", None, ".client", (), 2, (2, 0, 2, 31)),
    )
    assert summary.dynamic == ()
    assert summary.end == (17, 0)
    assert summary.range() == {
        "file": "/w/shop/orders.py",
        "start": {"line": 0, "character": 0},
        "end": {"line": 17, "character": 0},
    }
    assert summary.diagnostics() == []
    assert summary.digest


def test_a_summary_holds_the_dynamic_imports() -> None:
    summary = summary_of(
        "import importlib\n"
        "PLUGIN = importlib.import_module('.csv',\n    __package__)\n"
        "def load(name):\n"
        "    return importlib.import_module(\n        f'plugins.{name}'  # computed\n    )\n",
        "plugins.loader",
    )
    assert summary.imports == (
        ImportSummary(
            "importlib", "importlib", None, "importlib", "importlib", (), 0, (0, 0, 0, 16)
        ),
    )
    assert summary.dynamic == (
        DynamicSummary(
            ".csv",
            "plugins.csv",
            ("dynamic",),
            (1, 9, 2, 16),
            "importlib.import_module('.csv', __package__)",
            "importlib.import_module('.csv', __package__)",
        ),
        DynamicSummary(
            None,
            None,
            ("deferred", "dynamic"),
            (4, 11, 6, 5),
            "importlib.import_module(f'plugins.{name}')",
            "importlib.import_module(f'plugins.{name}')",
        ),
    )
    assert [entry.computed for entry in summary.dynamic] == [False, True]


def test_a_summary_without_a_text_spans_nothing(tmp_path: Path) -> None:
    path = tmp_path / "big.py"
    path.write_bytes(b"x = 1\n" * (MAX_FILE_BYTES // 6 + 1))
    sources = Session(support.AnalysisSettings()).sources
    workspace = Workspace(sources, root=str(tmp_path), files=[str(path)])
    found = WorkspaceIndex(sources).lookup(str(tmp_path), str(path), workspace, ModuleName("big"))
    assert found.summary is not None
    assert (found.summary.digest, found.summary.end, found.summary.imports) == ("", (0, 0), ())
    assert found.summary.range()["end"] == {"line": 0, "character": 0}
    assert [d["code"] for d in found.summary.diagnostics()] == ["file-too-large"]


def test_callers_follow_aliases_re_exports_and_inherited_initializers() -> None:
    orders = summary_of(
        "from .client import Client as C\n"
        "from .pricing import total as order_total\n"
        "def place(items):\n"
        "    order_total(items)\n"
        "    return C(None)\n"
        "class Special(C):\n"
        "    pass\n"
        "class Own(C):\n"
        "    def __init__(self):\n"
        "        super().__init__(None)\n"
        "def build():\n"
        "    return Special(), Own()\n",
        "shop.orders",
    )
    package = summary_of("from .orders import place as put\n", "shop", package=True)
    app = summary_of("from shop import put\ndef main():\n    put([])\n", "app")
    callers = Callers([orders, package, app])
    assert callers.names("total") == {"total", "order_total"}
    assert callers.names("place") == {"place", "put"}
    assert callers.names("__init__", "Client") == {"__init__", "Client", "C", "Special"}
    assert callers.candidates({"order_total"}) == [("/w/shop/orders.py", "py:shop.orders.place")]
    assert callers.candidates(callers.names("place")) == [("/w/app.py", "py:app.main")]
    assert callers.candidates(callers.names("__init__", "Client")) == [
        ("/w/shop/orders.py", "py:shop.orders.Own.__init__"),
        ("/w/shop/orders.py", "py:shop.orders.build"),
        ("/w/shop/orders.py", "py:shop.orders.place"),
    ]


def test_index_files_through_the_engine(
    initialized: support.EngineHarness, graph_schema: dict[str, Any]
) -> None:
    files = sorted(str(path) for path in FIXTURE.rglob("*.py"))
    params = {"workspace": {"root": str(FIXTURE), "files": files}}
    first = initialized.call("python/indexFiles", params, id=1)["result"]
    second = initialized.call("python/indexFiles", params, id=2)["result"]
    for result in (first, second):
        support.assert_valid(graph_schema, "IndexResult", result)
        assert result["files"] == len(files)
        assert result["parsed"] + result["reused"] == len(files)
    assert first["parsed"] == len(files)
