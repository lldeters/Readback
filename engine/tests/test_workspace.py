"""The safe reader and the precedence of the host's texts (D15, ADR 012)."""

from __future__ import annotations

import codecs
import errno
import os
import stat
import sys
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, TypeVar, cast

import pytest
import support

from hearback_engine import workspace
from hearback_engine.cache import SourceCache, SourceStats
from hearback_engine.protocol import WithheldFile
from hearback_engine.workspace import (
    MAX_FILE_BYTES,
    FileError,
    FileProblem,
    Workspace,
    decode_source,
    read_file,
    stat_file,
)

T = TypeVar("T")
POSIX = pytest.mark.skipif(sys.platform == "win32", reason="POSIX special files")
WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
# Written so that mypy skips the POSIX-only calls when it checks on Windows.
if sys.platform == "win32":
    ROOT = False
else:
    ROOT = os.geteuid() == 0


def make_fifo(path: Path) -> None:
    if sys.platform == "win32":
        pytest.skip("Windows has no FIFOs in the file system")
    else:
        os.mkfifo(path)


def without_blocking(action: Callable[[], T], timeout: float = 5.0) -> T:
    """Run ``action`` in a thread and fail if it blocks."""
    outcome: dict[str, Any] = {}

    def run() -> None:
        try:
            outcome["value"] = action()
        except BaseException as error:  # noqa: BLE001 - handed to the test thread
            outcome["error"] = error

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout)
    assert not thread.is_alive(), "the reader blocked"
    if "error" in outcome:
        raise outcome["error"]
    return cast("T", outcome["value"])


class OsProxy:
    """The os module as the reader sees it, with some functions replaced; pytest keeps the real
    ones."""

    def __init__(self, **replacements: Callable[..., Any]) -> None:
        self._replacements = replacements

    def __getattr__(self, name: str) -> Any:
        return self._replacements.get(name) or getattr(os, name)


def problem_of(action: Callable[[], object]) -> FileProblem:
    with pytest.raises(FileError) as caught:
        without_blocking(action)
    return caught.value.problem


def test_reads_a_regular_file(tmp_path: Path) -> None:
    path = tmp_path / "orders.py"
    path.write_bytes(b"x = 1\n")
    data, signature = read_file(str(path))
    assert data == b"x = 1\n"
    status = path.stat()
    assert signature == workspace.FileSignature(status.st_size, status.st_mtime_ns)
    assert stat_file(str(path)) == signature


def test_the_size_limit(tmp_path: Path) -> None:
    path = tmp_path / "big.py"
    path.write_bytes(b"#" * MAX_FILE_BYTES)
    assert len(read_file(str(path))[0]) == MAX_FILE_BYTES
    path.write_bytes(b"#" * (MAX_FILE_BYTES + 1))
    problem = problem_of(lambda: read_file(str(path)))
    assert problem == FileProblem("file-too-large", size=MAX_FILE_BYTES + 1, limit=MAX_FILE_BYTES)


@POSIX
def test_dev_zero(tmp_path: Path) -> None:
    assert problem_of(lambda: read_file("/dev/zero")).reason == "notRegular"


@POSIX
def test_a_fifo(tmp_path: Path) -> None:
    fifo = tmp_path / "pipe.py"
    make_fifo(fifo)
    assert problem_of(lambda: read_file(str(fifo))).reason == "notRegular"


@POSIX
def test_a_symlink_to_dev_zero(tmp_path: Path) -> None:
    link = tmp_path / "zero.py"
    link.symlink_to("/dev/zero")
    assert problem_of(lambda: read_file(str(link))).reason == "notRegular"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows device names")
@pytest.mark.parametrize("name", ["NUL", "nul.py"])
def test_windows_device_names(tmp_path: Path, name: str) -> None:
    path = name if name.isupper() else str(tmp_path / name)
    problem = problem_of(lambda: read_file(path))
    assert problem.code == "file-unreadable"
    assert problem.reason in ("notRegular", "notFound")


@POSIX
def test_a_fifo_swapped_in_after_stat_does_not_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """os.stat() saw a regular file, but os.open() meets a FIFO: O_NONBLOCK and os.fstat()."""
    regular = tmp_path / "regular.py"
    regular.write_bytes(b"x = 1\n")
    fifo = tmp_path / "pipe.py"
    make_fifo(fifo)

    def stale_stat(path: str) -> os.stat_result:
        return (regular if path == str(fifo) else Path(path)).stat()

    monkeypatch.setattr(workspace, "os", OsProxy(stat=stale_stat))
    assert problem_of(lambda: read_file(str(fifo))).reason == "notRegular"


def test_missing_files_directories_and_bad_paths(tmp_path: Path) -> None:
    assert problem_of(lambda: read_file(str(tmp_path / "missing.py"))).reason == "notFound"
    assert problem_of(lambda: read_file(str(tmp_path / "a.py" / "b.py"))).reason == "notFound"
    assert problem_of(lambda: read_file(str(tmp_path))).reason == "notRegular"
    assert problem_of(lambda: read_file(str(tmp_path / "nul\0.py"))).reason == "notFound"


@POSIX
@pytest.mark.skipif(ROOT, reason="root reads anything")
def test_access_denied(tmp_path: Path) -> None:
    path = tmp_path / "secret.py"
    path.write_bytes(b"x = 1\n")
    path.chmod(0)
    try:
        assert problem_of(lambda: read_file(str(path))).reason == "accessDenied"
    finally:
        path.chmod(stat.S_IRUSR | stat.S_IWUSR)


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (PermissionError(errno.EACCES, "denied"), "accessDenied"),
        (IsADirectoryError(errno.EISDIR, "a directory"), "notRegular"),
        (OSError(errno.EIO, "I/O error"), "readFailed"),
    ],
)
def test_open_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: OSError, reason: str
) -> None:
    path = tmp_path / "a.py"
    path.write_bytes(b"x = 1\n")

    def failing(*args: object) -> int:
        raise error

    monkeypatch.setattr(workspace, "os", OsProxy(open=failing))
    assert problem_of(lambda: read_file(str(path))).reason == reason


def test_read_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "a.py"
    path.write_bytes(b"x = 1\n")

    def failing(descriptor: int, size: int) -> bytes:
        raise OSError(errno.EIO, "I/O error")

    monkeypatch.setattr(workspace, "os", OsProxy(read=failing))
    assert problem_of(lambda: read_file(str(path))).reason == "readFailed"


def test_a_file_that_grows_while_it_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The file reports 4 bytes but holds 12: the reader stops after limit + 1 bytes."""
    path = tmp_path / "growing.py"
    path.write_bytes(b"#" * 12)

    def shrunk(status: os.stat_result) -> os.stat_result:
        fields = list(status)
        fields[stat.ST_SIZE] = 4
        return os.stat_result(fields)

    proxy = OsProxy(
        stat=lambda path: shrunk(Path(path).stat()), fstat=lambda fd: shrunk(os.fstat(fd))
    )
    monkeypatch.setattr(workspace, "os", proxy)
    problem = problem_of(lambda: read_file(str(path), limit=8))
    assert problem == FileProblem("file-too-large", size=9, limit=8)


def test_the_reader_never_writes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "a.py"
    path.write_bytes(b"x = 1\n")
    before = path.stat()
    flags: list[int] = []

    def recording(file: str, mode: int) -> int:
        flags.append(mode)
        return os.open(file, mode)

    monkeypatch.setattr(workspace, "os", OsProxy(open=recording))
    read_file(str(path))
    assert flags
    assert not flags[0] & WRITE_FLAGS
    assert flags[0] & getattr(os, "O_NONBLOCK", 0) == getattr(os, "O_NONBLOCK", 0)
    assert path.read_bytes() == b"x = 1\n"
    assert path.stat().st_mtime_ns == before.st_mtime_ns


@pytest.mark.parametrize(
    ("data", "text"),
    [
        (b"x = 'gr\xc3\xb6\xc3\x9fe'\n", "x = 'größe'\n"),
        (codecs.BOM_UTF8 + b"x = 1\n", "x = 1\n"),
        (b"# -*- coding: latin-1 -*-\nx = '\xe4'\n", "# -*- coding: latin-1 -*-\nx = 'ä'\n"),
        (b"#!/usr/bin/env python\n# coding=cp1252\nx = '\x80'\n", None),
    ],
)
def test_decoding_follows_pep_263(data: bytes, text: str | None) -> None:
    decoded = decode_source("/w/a.py", data)
    if text is None:
        assert decoded.endswith("x = '€'\n")
    else:
        assert decoded == text


@pytest.mark.parametrize(
    "data",
    [
        b"x = '\xff'\n",
        b"# coding: no-such-codec\nx = 1\n",
        b"# coding: rot13\nx = 1\n",
        b"# coding: zlib\nx = 1\n",
        codecs.BOM_UTF8 + b"# coding: latin-1\nx = 1\n",
        b"x = 1\n# comment\ny = '\xc3'\n",
    ],
)
def test_decoding_failures(data: bytes) -> None:
    with pytest.raises(FileError) as caught:
        decode_source("/w/a.py", data)
    assert caught.value.problem == FileProblem("file-unreadable", "decodeFailed")


@pytest.mark.parametrize(
    "problem",
    [
        FileProblem("file-too-large", size=2_000_000),
        *(
            FileProblem("file-unreadable", reason)
            for reason in ("notRegular", "notFound", "accessDenied", "decodeFailed", "readFailed")
        ),
    ],
)
def test_problem_diagnostics(problem: FileProblem, graph_schema: dict[str, Any]) -> None:
    diagnostic = problem.diagnostic("/w/a.py")
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic["code"] == problem.code
    assert diagnostic["file"] == "/w/a.py"
    assert "range" not in diagnostic


def test_file_errors_name_the_problem() -> None:
    error = FileError("/w/a.py", FileProblem("file-unreadable", "notFound"))
    assert str(error) == "/w/a.py: file-unreadable (notFound)"
    assert error.path == "/w/a.py"


# --- Workspace: the host's texts first ----------------------------------------------------------


def test_the_hosts_texts_take_precedence(tmp_path: Path) -> None:
    disk = tmp_path / "a.py"
    disk.write_bytes(b"x = 'disk'\n")
    other = tmp_path / "b.py"
    other.write_bytes(b"y = 'disk'\n")
    view = Workspace.of(
        SourceCache(),
        source={"file": str(disk), "text": "x = 'source'\n"},
        root=str(tmp_path),
        files=[str(disk), str(other)],
        overlays=[
            {"file": str(disk), "text": "x = 'overlay'\n"},
            {"file": str(other), "text": "y = 'overlay'\n"},
        ],
    )
    assert view.root == str(tmp_path)
    assert view.files == (str(disk), str(other))
    loaded = view.load(str(disk))
    assert loaded is not None
    assert loaded.text == "x = 'source'\n"
    assert view.text(str(other)) == "y = 'overlay'\n"
    third = tmp_path / "c.py"
    third.write_bytes(b"z = 'disk'\n")
    loaded = view.load(str(third))
    assert loaded is not None
    assert loaded.text == "z = 'disk'\n"
    assert view.text(str(third)) is None


def test_a_file_deleted_in_the_working_tree(tmp_path: Path) -> None:
    disk = tmp_path / "a.py"
    disk.write_bytes(b"x = 1\n")
    view = Workspace.of(SourceCache(), source={"file": str(disk), "text": None})
    assert view.deleted(str(disk))
    assert view.load(str(disk)) is None
    assert not view.deleted(str(tmp_path / "b.py"))


def test_a_source_without_text_is_read_from_disk(tmp_path: Path) -> None:
    disk = tmp_path / "a.py"
    disk.write_bytes(b"x = 1\n")
    view = Workspace.of(
        SourceCache(),
        source={"file": str(disk)},
        overlays=[{"file": str(disk), "text": "x = 2\n"}],
    )
    loaded = view.load(str(disk))
    assert loaded is not None
    assert loaded.text == "x = 2\n"


# --- Withheld documents (WorkspaceFiles.withheld) -----------------------------------------------


def test_a_withheld_document_is_too_large_without_being_opened(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The saved version is small; the engine must neither read it nor show it.
    saved = tmp_path / "big.py"
    saved.write_bytes(b"x = 'saved'\n")
    touched: list[str] = []

    def recording(name: str) -> Callable[..., Any]:
        def call(path: str, *args: Any, **kwargs: Any) -> Any:
            touched.append(path)
            return getattr(os, name)(path, *args, **kwargs)

        return call

    monkeypatch.setattr(workspace, "os", OsProxy(stat=recording("stat"), open=recording("open")))
    sources = SourceCache()
    view = Workspace.of(
        sources,
        root=str(tmp_path),
        files=[str(saved)],
        withheld=[{"file": str(saved), "size": 2_000_000}],
    )
    assert view.paths == (str(saved),)
    assert view.text(str(saved)) is None
    loaded = view.load(str(saved))
    assert loaded is not None
    assert (loaded.text, loaded.tree, loaded.digest) == ("", None, "")
    assert loaded.problem == FileProblem("file-too-large", size=2_000_000, limit=MAX_FILE_BYTES)
    assert touched == []
    assert sources.stats == SourceStats()


def test_a_withheld_document_reads_like_a_saved_file_above_the_limit(tmp_path: Path) -> None:
    size = MAX_FILE_BYTES + 1
    saved = tmp_path / "saved.py"
    saved.write_bytes(b"#" * size)
    dirty = tmp_path / "dirty.py"
    dirty.write_bytes(b"x = 1\n")
    view = Workspace.of(
        SourceCache(),
        root=str(tmp_path),
        files=[str(saved), str(dirty)],
        withheld=[{"file": str(dirty), "size": size}],
    )
    assert view.paths == (str(saved), str(dirty))
    on_disk, withheld = view.load(str(saved)), view.load(str(dirty))
    assert on_disk is not None
    assert withheld is not None
    assert withheld.problem == on_disk.problem
    assert withheld.diagnostics() == [{**on_disk.diagnostics()[0], "file": str(dirty)}]
    assert withheld.diagnostics()[0]["args"] == {"size": size, "limit": MAX_FILE_BYTES}


def test_the_source_files_text_takes_precedence_over_withholding(tmp_path: Path) -> None:
    path = str(tmp_path / "a.py")
    withheld: list[WithheldFile] = [{"file": path, "size": 2_000_000}]
    sent = Workspace.of(
        SourceCache(), source={"file": path, "text": "x = 1\n"}, files=[path], withheld=withheld
    )
    loaded = sent.load(path)
    assert loaded is not None
    assert loaded.text == "x = 1\n"
    deleted = Workspace.of(
        SourceCache(), source={"file": path, "text": None}, files=[path], withheld=withheld
    )
    assert deleted.load(path) is None
    assert deleted.paths == ()
    # Without a text the source file is withheld like any other.
    unsent = Workspace.of(SourceCache(), source={"file": path}, files=[path], withheld=withheld)
    loaded = unsent.load(path)
    assert loaded is not None
    assert loaded.problem == FileProblem("file-too-large", size=2_000_000)
