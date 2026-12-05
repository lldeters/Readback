"""The engine's file access: a bounded reader for regular files, and the host's texts first.

Each request carries its inputs (ADR 012): the host sends the file list and the texts of dirty
documents, and the engine reads every other file itself; between requests the engine keeps caches
and, for compared views, the comparisons that decide what a later request compares (ADR 016). A
dirty document larger than the engine reads is withheld: the host sends its size instead of its
text, and the engine reports file-too-large for it without opening the file, as for a saved file
above the limit. A workspace may hold hostile files (D15): a FIFO, /dev/zero, a symlink to either or
a Windows device name such as NUL would hang or flood a naive reader. read_file() therefore checks
with os.stat() that the path is a regular file (following symlinks) of at most MAX_FILE_BYTES, opens
it with O_NONBLOCK where the platform has it, checks the open descriptor again with os.fstat() and
reads at most MAX_FILE_BYTES + 1 bytes. Failures are FileErrors that become file-too-large or
file-unreadable diagnostics. The engine never writes: every open is read-only.
"""

from __future__ import annotations

import io
import os
import stat
import tokenize
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Literal

from .graph import Diagnostic, UnreadableReason
from .python_analysis.positions import strip_bom

if TYPE_CHECKING:
    from .cache import SourceCache
    from .protocol import FileOverlay, SourceFile, WithheldFile
    from .python_analysis.source import ParsedSource

# The largest file the engine reads or accepts from the host: 1 MiB.
MAX_FILE_BYTES: Final = 1024 * 1024

FileProblemCode = Literal["file-too-large", "file-unreadable"]

# Read-only in every case; O_NONBLOCK keeps a FIFO swapped in after os.stat() from blocking the
# open, O_NOCTTY keeps a terminal from becoming the controlling one, O_BINARY stops Windows from
# translating line breaks.
_OPEN_FLAGS: Final = (
    os.O_RDONLY
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_NOCTTY", 0)
    | getattr(os, "O_BINARY", 0)
)

_REASONS: Final[dict[UnreadableReason, str]] = {
    "notRegular": "it is not a regular file",
    "notFound": "it does not exist",
    "accessDenied": "access is denied",
    "decodeFailed": "its bytes do not decode in its source encoding",
    "readFailed": "reading it failed",
}


@dataclass(frozen=True, slots=True)
class FileSignature:
    """What os.stat() says about a file's content: unchanged signatures mean unchanged files."""

    size: int
    mtime_ns: int


@dataclass(frozen=True, slots=True)
class FileProblem:
    """Why the engine has no text of a file."""

    code: FileProblemCode
    reason: UnreadableReason = "readFailed"
    size: int = 0
    limit: int = MAX_FILE_BYTES

    def diagnostic(self, file: str) -> Diagnostic:
        """The diagnostic about the whole file ``file``."""
        if self.code == "file-too-large":
            return {
                "severity": "error",
                "code": "file-too-large",
                "message": (
                    f"The file is too large to analyze: {self.size} bytes, the limit is "
                    f"{self.limit} bytes."
                ),
                "args": {"size": self.size, "limit": self.limit},
                "file": file,
            }
        return {
            "severity": "error",
            "code": "file-unreadable",
            "message": f"The file cannot be read: {_REASONS[self.reason]}.",
            "args": {"reason": self.reason},
            "file": file,
        }


class FileError(Exception):
    """A file the engine cannot use; ``problem`` says why."""

    def __init__(self, path: str, problem: FileProblem) -> None:
        super().__init__(f"{path}: {problem.code} ({problem.reason})")
        self.path = path
        self.problem = problem


def unreadable(path: str, reason: UnreadableReason) -> FileError:
    return FileError(path, FileProblem("file-unreadable", reason))


def too_large(path: str, size: int, limit: int) -> FileError:
    return FileError(path, FileProblem("file-too-large", size=size, limit=limit))


def stat_file(path: str, *, limit: int = MAX_FILE_BYTES) -> FileSignature:
    """The signature of a regular file of at most ``limit`` bytes; raises FileError otherwise."""
    try:
        # The exact path the host sent, as os.open() opens it (no pathlib normalization).
        status = os.stat(path)  # noqa: PTH116
    except (OSError, ValueError) as error:
        raise unreadable(path, _reason(error)) from error
    return _check(path, status, limit)


def read_file(path: str, *, limit: int = MAX_FILE_BYTES) -> tuple[bytes, FileSignature]:
    """The bytes of a regular file of at most ``limit`` bytes and the signature they belong to."""
    stat_file(path, limit=limit)
    try:
        descriptor = os.open(path, _OPEN_FLAGS)
    except (OSError, ValueError) as error:
        raise unreadable(path, _reason(error)) from error
    try:
        signature = _check(path, os.fstat(descriptor), limit)
        chunks: list[bytes] = []
        remaining = limit + 1
        while remaining > 0 and (chunk := os.read(descriptor, remaining)):
            chunks.append(chunk)
            remaining -= len(chunk)
    except OSError as error:
        raise unreadable(path, _reason(error)) from error
    finally:
        os.close(descriptor)
    data = b"".join(chunks)
    if len(data) > limit:  # the file grew after os.fstat()
        raise too_large(path, max(signature.size, len(data)), limit)
    return data, signature


def decode_source(path: str, data: bytes) -> str:
    """The text of Python source bytes in their PEP 263 encoding, without a byte order mark."""
    try:
        encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
        text = data.decode(encoding)
    except (SyntaxError, LookupError, UnicodeError) as error:
        # An unknown or non-text codec in the coding cookie, or bytes that do not decode.
        raise unreadable(path, "decodeFailed") from error
    return strip_bom(text)


def _check(path: str, status: os.stat_result, limit: int) -> FileSignature:
    if not stat.S_ISREG(status.st_mode):
        raise unreadable(path, "notRegular")
    if status.st_size > limit:
        raise too_large(path, status.st_size, limit)
    return FileSignature(status.st_size, status.st_mtime_ns)


def _reason(error: OSError | ValueError) -> UnreadableReason:
    if isinstance(error, FileNotFoundError | NotADirectoryError | ValueError):
        return "notFound"  # ValueError: a NUL character in the path, which no file can have
    if isinstance(error, PermissionError):
        return "accessDenied"
    if isinstance(error, IsADirectoryError):
        return "notRegular"
    return "readFailed"


class Workspace:
    """The files of one request. The host's texts take precedence over the files on disk: the
    source file's text first, then the overlays of dirty documents, then the documents the host
    withholds, which are too large to read (ADR 012)."""

    def __init__(  # noqa: PLR0913 - one keyword per part of the request's params
        self,
        sources: SourceCache,
        *,
        root: str | None = None,
        files: Sequence[str] = (),
        texts: Mapping[str, str | None] | None = None,
        source: str | None = None,
        withheld: Mapping[str, int] | None = None,
    ) -> None:
        self._sources = sources
        self.root = root
        self.files = tuple(files)
        # The file the request is about (SourceFile.file), part of the file set even when the host
        # sent no text for it and left it out of ``files``.
        self.source = source
        # None marks a file deleted in the working tree (SourceFile.text null).
        self._texts: dict[str, str | None] = dict(texts or {})
        # The dirty documents whose text the host withholds, with its size in UTF-8 bytes
        # (WorkspaceFiles.withheld): workspace modules whose text the engine never has.
        self._withheld: dict[str, int] = dict(withheld or {})

    @classmethod
    def of(  # noqa: PLR0913 - one keyword per part of the request's params
        cls,
        sources: SourceCache,
        *,
        source: SourceFile | None = None,
        root: str | None = None,
        files: Sequence[str] = (),
        overlays: Iterable[FileOverlay] = (),
        withheld: Iterable[WithheldFile] = (),
    ) -> Workspace:
        """The workspace of a request's params: its source file, root, files, overlays and
        withheld documents."""
        texts: dict[str, str | None] = {overlay["file"]: overlay["text"] for overlay in overlays}
        if source is not None and "text" in source:
            texts[source["file"]] = source["text"]
        path = None if source is None else source["file"]
        sizes = {entry["file"]: entry["size"] for entry in withheld}
        return cls(sources, root=root, files=files, texts=texts, source=path, withheld=sizes)

    @property
    def paths(self) -> tuple[str, ...]:
        """The working-tree files of the request: its files, the withheld documents among them,
        then the source file and the overlays the host sent texts for, without the files it
        reported as deleted (ADR 013)."""
        found = dict.fromkeys(self.files)
        found.update(dict.fromkeys(self._withheld))
        if self.source is not None:
            found[self.source] = None
        found.update(dict.fromkeys(self._texts))
        return tuple(path for path in found if not self.deleted(path))

    def text(self, path: str) -> str | None:
        """The text the host sent for ``path``, or None when it sent none."""
        return self._texts.get(path)

    def deleted(self, path: str) -> bool:
        """True for a file the host reported as deleted in the working tree."""
        return path in self._texts and self._texts[path] is None

    def withheld(self, path: str) -> bool:
        """True for a dirty document whose text the host withholds (and sent no text for)."""
        return path not in self._texts and path in self._withheld

    def load(self, path: str) -> ParsedSource | None:
        """The parsed working version of ``path``; None for a file deleted in the working tree.

        A withheld document comes back without a text and with the file-too-large problem of a
        saved file above the limit, with the size the host reported; the file is not opened.
        """
        if path in self._texts:
            text = self._texts[path]
            return None if text is None else self._sources.load(path, text)
        if path in self._withheld:
            from .python_analysis.source import unreadable  # noqa: PLC0415 - it imports this module

            error = too_large(path, self._withheld[path], MAX_FILE_BYTES)
            return unreadable(path, error.problem)
        return self._sources.load(path)
