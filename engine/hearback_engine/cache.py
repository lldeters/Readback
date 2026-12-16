"""The engine's in-memory caches (spec 5.2, P1-021).

SourceCache keeps parsed sources by (file path, SHA-256 of the text, engine version) in a bounded
LRU map, so a repeated request parses nothing again and a one-byte edit parses that file once more.
For files on disk, a (size, mtime_ns) pre-check skips unchanged files without reading or hashing
them, and unchanged_digest() gives the workspace index the digest of an unchanged file from that
signature alone, also after its parse left the map. Nothing is persisted: the caches live and die
with the engine process.
"""

from __future__ import annotations

import hashlib
import time
from collections import OrderedDict
from collections.abc import Callable, Hashable
from dataclasses import dataclass
from typing import Final, Generic, TypeVar

from . import ENGINE_VERSION
from .python_analysis.positions import strip_bom
from .python_analysis.source import ParsedSource, parse, unreadable
from .workspace import (
    MAX_FILE_BYTES,
    FileError,
    FileProblem,
    FileSignature,
    decode_source,
    read_file,
    stat_file,
)

K = TypeVar("K", bound=Hashable)
V = TypeVar("V")

# Parsed sources kept at most, and their total text in code points. An entry (the tree, the text
# and its line index) takes about 39 bytes per code point of the text on 3.10 and 52 on 3.15 for
# the perf fixture's code, 17 to 23 and 23 to 34 for standard library files, and 101 and 141 for
# dense arithmetic code (tracemalloc). So 4 Mi code points bound the entries near 160 MiB on 3.10
# and 210 MiB on 3.15 for code like the fixture's, and at about 400 and 560 MiB if every entry were
# dense arithmetic code. An engine process's RSS grows by about 15 to 20 % more for code like the
# fixture's and about 4 % more for dense code (ADR 013).
SOURCE_CAPACITY: Final = 64
SOURCE_BUDGET: Final = 4 * 1024 * 1024
# Files whose (size, mtime_ns) the cache remembers: the 5,000 files of several folders.
STAMP_CAPACITY: Final = 20_000
# A file changed this recently may change again within the same timestamp tick (2 s on FAT), so
# its signature proves nothing yet; it is read and hashed again until it is older.
RACY_WINDOW_NS: Final = 2_000_000_000

# (file path, SHA-256 of the text's UTF-8 form, engine version)
SourceKey = tuple[str, str, str]


@dataclass
class CacheStats:
    hits: int = 0
    misses: int = 0
    evictions: int = 0


class LruCache(Generic[K, V]):
    """A map of at most ``capacity`` entries that forgets the least recently used one first.

    With ``weigh``, the total weight of the entries stays at most ``budget`` as well; an entry
    heavier than the whole budget is not kept at all.
    """

    def __init__(
        self,
        capacity: int,
        *,
        budget: int | None = None,
        weigh: Callable[[V], int] | None = None,
    ) -> None:
        if capacity < 1:
            msg = f"the capacity must be at least 1, got {capacity}"
            raise ValueError(msg)
        self.capacity = capacity
        self.budget = budget
        self._weigh = weigh
        self._entries: OrderedDict[K, tuple[V, int]] = OrderedDict()
        self.weight = 0
        self.stats = CacheStats()

    def __len__(self) -> int:
        return len(self._entries)

    def __contains__(self, key: object) -> bool:
        return key in self._entries

    def get(self, key: K) -> V | None:
        entry = self._entries.get(key)
        if entry is None:
            self.stats.misses += 1
            return None
        self.stats.hits += 1
        self._entries.move_to_end(key)
        return entry[0]

    def put(self, key: K, value: V) -> None:
        weight = self._weigh(value) if self._weigh is not None else 0
        self.pop(key)
        if self.budget is not None and weight > self.budget:
            return
        self._entries[key] = (value, weight)
        self.weight += weight
        while len(self._entries) > self.capacity or (
            self.budget is not None and self.weight > self.budget
        ):
            _, (_, evicted) = self._entries.popitem(last=False)
            self.weight -= evicted
            self.stats.evictions += 1

    def pop(self, key: K) -> V | None:
        entry = self._entries.pop(key, None)
        if entry is None:
            return None
        self.weight -= entry[1]
        return entry[0]

    def clear(self) -> None:
        self._entries.clear()
        self.weight = 0


@dataclass
class SourceStats:
    """What the cache did, for the tests and the index statistics."""

    # Files read from disk, texts hashed and texts parsed.
    reads: int = 0
    hashes: int = 0
    parses: int = 0
    # Loads answered with a cached parse, and the part of them that skipped reading the file.
    reused: int = 0
    unchanged: int = 0


@dataclass(frozen=True, slots=True)
class _Stamp:
    signature: FileSignature
    digest: str


def source_store(
    capacity: int = SOURCE_CAPACITY, budget: int = SOURCE_BUDGET
) -> LruCache[SourceKey, ParsedSource]:
    """The bounded map behind a SourceCache: entries and their total text are both limited."""
    return LruCache(capacity, budget=budget, weigh=lambda source: len(source.text))


class SourceCache:
    """Parsed sources by (path, content hash, engine version), shared by all requests."""

    def __init__(
        self,
        *,
        store: LruCache[SourceKey, ParsedSource] | None = None,
        engine_version: str = ENGINE_VERSION,
        limit: int = MAX_FILE_BYTES,
        clock: Callable[[], int] = time.time_ns,
    ) -> None:
        self._store = source_store() if store is None else store
        self._stamps: LruCache[str, _Stamp] = LruCache(STAMP_CAPACITY)
        self.engine_version = engine_version
        self.limit = limit
        self._clock = clock
        self.stats = SourceStats()

    def key(self, path: str, digest: str) -> SourceKey:
        return (path, digest, self.engine_version)

    def load(self, path: str, text: str | None = None) -> ParsedSource:
        """The parsed ``text`` of ``path``, or of the file on disk when ``text`` is None.

        Never raises for bad input: unreadable files and syntax errors come back as problems.
        """
        if text is None:
            return self._load_file(path)
        text = strip_bom(text)
        encoded = text.encode("utf-8", "surrogatepass")
        if len(encoded) > self.limit:
            return unreadable(
                path, FileProblem("file-too-large", size=len(encoded), limit=self.limit)
            )
        return self._parsed(path, text, self._hash(encoded))

    def unchanged_digest(self, path: str) -> str | None:
        """The SHA-256 of the text of ``path`` on disk when its (size, mtime_ns) signature still
        equals the one remembered when the cache last read it, so that an index can key what it
        keeps by (folder, path, digest, engine version) without reading or hashing the file
        again, also after its parse left the cache. Only stats the file. None when the cache
        knows no signature for it (never read, read less than 2 s after a change, unreadable on
        its last use, or forgotten among more than STAMP_CAPACITY files), or the file changed
        since."""
        stamp = self._stamps.get(path)
        if stamp is None:
            return None
        try:
            signature = stat_file(path, limit=self.limit)
        except FileError:
            self._stamps.pop(path)
            return None
        return stamp.digest if signature == stamp.signature else None

    def _load_file(self, path: str) -> ParsedSource:
        try:
            signature = stat_file(path, limit=self.limit)
        except FileError as error:
            self._stamps.pop(path)
            return unreadable(path, error.problem)
        stamp = self._stamps.get(path)
        if stamp is not None and stamp.signature == signature:
            cached = self._store.get(self.key(path, stamp.digest))
            if cached is not None:
                self.stats.reused += 1
                self.stats.unchanged += 1
                return cached
        now = self._clock()
        try:
            data, signature = read_file(path, limit=self.limit)
            self.stats.reads += 1
            text = decode_source(path, data)
        except FileError as error:
            self._stamps.pop(path)
            return unreadable(path, error.problem)
        digest = self._hash(text.encode("utf-8", "surrogatepass"))
        if now - signature.mtime_ns >= RACY_WINDOW_NS:
            self._stamps.put(path, _Stamp(signature, digest))
        else:
            self._stamps.pop(path)
        return self._parsed(path, text, digest)

    def _parsed(self, path: str, text: str, digest: str) -> ParsedSource:
        key = self.key(path, digest)
        cached = self._store.get(key)
        if cached is not None:
            self.stats.reused += 1
            return cached
        source = parse(path, text, digest=digest)
        self.stats.parses += 1
        self._store.put(key, source)
        return source

    def _hash(self, data: bytes) -> str:
        self.stats.hashes += 1
        return hashlib.sha256(data).hexdigest()
