"""The bounded caches: parsed sources by (path, content hash, engine version) (P1-021)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from hearback_engine import ENGINE_VERSION
from hearback_engine.cache import (
    RACY_WINDOW_NS,
    SOURCE_BUDGET,
    SOURCE_CAPACITY,
    LruCache,
    SourceCache,
    source_store,
)
from hearback_engine.python_analysis.source import text_digest

# Long after every file's modification time, so that no signature is racy.
LATE = 4_000_000_000_000_000_000


def late() -> int:
    return LATE


def write(path: Path, text: str, *, mtime_ns: int = 1_700_000_000_000_000_000) -> str:
    path.write_text(text, encoding="utf-8", newline="")
    os.utime(path, ns=(mtime_ns, mtime_ns))
    return str(path)


# --- LruCache -----------------------------------------------------------------------------------


def test_lru_get_put_and_counters() -> None:
    cache: LruCache[str, int] = LruCache(2)
    assert cache.get("a") is None
    cache.put("a", 1)
    cache.put("b", 2)
    assert cache.get("a") == 1  # a is now the most recently used
    cache.put("c", 3)  # evicts b
    assert "b" not in cache
    assert ("a" in cache, "c" in cache, len(cache)) == (True, True, 2)
    assert (cache.stats.hits, cache.stats.misses, cache.stats.evictions) == (1, 1, 1)


def test_lru_budget() -> None:
    cache: LruCache[str, str] = LruCache(10, budget=10, weigh=len)
    cache.put("a", "aaaa")
    cache.put("b", "bbbb")
    assert cache.weight == 8
    cache.put("c", "cccc")  # 12 > 10: a goes
    assert "a" not in cache
    assert cache.weight == 8
    cache.put("b", "bb")  # replacing an entry updates the weight
    assert cache.weight == 6
    cache.put("huge", "h" * 11)  # heavier than the whole budget: not kept, nothing evicted
    assert "huge" not in cache
    assert len(cache) == 2
    assert cache.pop("b") == "bb"
    assert cache.pop("b") is None
    assert cache.weight == 4
    cache.clear()
    assert (len(cache), cache.weight) == (0, 0)


def test_lru_needs_room() -> None:
    with pytest.raises(ValueError, match="at least 1"):
        LruCache(0)


def test_the_default_bounds() -> None:
    store = source_store()
    assert (store.capacity, store.budget) == (SOURCE_CAPACITY, SOURCE_BUDGET)
    assert SourceCache().key("/w/a.py", "d") == ("/w/a.py", "d", ENGINE_VERSION)


# --- SourceCache --------------------------------------------------------------------------------


def test_a_repeated_load_does_not_parse_again() -> None:
    cache = SourceCache()
    first = cache.load("/w/a.py", "x = 1\n")
    second = cache.load("/w/a.py", "x = 1\n")
    assert second is first
    assert (cache.stats.parses, cache.stats.reused) == (1, 1)


def test_a_one_byte_edit_parses_again() -> None:
    cache = SourceCache()
    cache.load("/w/a.py", "x = 1\n")
    edited = cache.load("/w/a.py", "x = 2\n")
    assert edited.tree is not None
    assert edited.digest == text_digest("x = 2\n")
    assert cache.stats.parses == 2


def test_the_same_text_under_another_path_is_another_entry() -> None:
    cache = SourceCache()
    a = cache.load("/w/a.py", "x = 1\n")
    b = cache.load("/w/b.py", "x = 1\n")
    assert (a.file, b.file) == ("/w/a.py", "/w/b.py")
    assert cache.stats.parses == 2


def test_another_engine_version_misses() -> None:
    store = source_store()
    current = SourceCache(store=store)
    other = SourceCache(store=store, engine_version="9.9.9")
    current.load("/w/a.py", "x = 1\n")
    other.load("/w/a.py", "x = 1\n")
    assert other.stats.parses == 1
    assert current.load("/w/a.py", "x = 1\n") is not other.load("/w/a.py", "x = 1\n")
    assert other.key("/w/a.py", "d") == ("/w/a.py", "d", "9.9.9")


def test_entries_are_evicted_beyond_the_limit() -> None:
    store = source_store(capacity=2)
    cache = SourceCache(store=store)
    for name in ("a", "b", "c"):
        cache.load(f"/w/{name}.py", f"{name} = 1\n")
    assert store.stats.evictions == 1
    cache.load("/w/a.py", "a = 1\n")  # a was the least recently used
    assert cache.stats.parses == 4
    cache.load("/w/c.py", "c = 1\n")
    assert cache.stats.parses == 4


def test_the_text_budget_evicts_too() -> None:
    store = source_store(capacity=10, budget=20)
    cache = SourceCache(store=store)
    cache.load("/w/a.py", "a = 1\n")
    cache.load("/w/big.py", "b = '" + "x" * 12 + "'\n")
    assert ("/w/a.py", text_digest("a = 1\n"), ENGINE_VERSION) not in store
    assert store.weight <= 20
    assert len(store) == 1


def test_unchanged_files_are_neither_read_nor_hashed(tmp_path: Path) -> None:
    cache = SourceCache(clock=late)
    path = write(tmp_path / "a.py", "x = 1\n")
    first = cache.load(path)
    second = cache.load(path)
    assert second is first
    assert (cache.stats.reads, cache.stats.hashes, cache.stats.parses) == (1, 1, 1)
    assert cache.stats.unchanged == 1


def test_an_unchanged_file_whose_parse_was_evicted_is_read_again(tmp_path: Path) -> None:
    cache = SourceCache(store=source_store(capacity=1), clock=late)
    first = write(tmp_path / "a.py", "x = 1\n")
    second = write(tmp_path / "b.py", "y = 1\n")
    cache.load(first)
    cache.load(second)  # evicts the parse of a.py, while its signature stays known
    assert cache.load(first).text == "x = 1\n"
    assert (cache.stats.reads, cache.stats.parses, cache.stats.unchanged) == (3, 3, 0)


def test_the_digest_of_an_unchanged_file_comes_from_its_signature(tmp_path: Path) -> None:
    """An index keys its summaries by the digest without reading the file again, also after the
    file's parse left the cache."""
    cache = SourceCache(store=source_store(capacity=1), clock=late)
    first = write(tmp_path / "a.py", "x = 1\n")
    assert cache.unchanged_digest(first) is None  # never read
    cache.load(first)
    cache.load(write(tmp_path / "b.py", "y = 1\n"))  # evicts the parse of a.py
    assert cache.unchanged_digest(first) == text_digest("x = 1\n")
    assert (cache.stats.reads, cache.stats.hashes) == (2, 2)
    # A changed signature, or a file that went away, gives no digest.
    write(tmp_path / "a.py", "x = 2\n", mtime_ns=1_700_000_001_000_000_000)
    assert cache.unchanged_digest(first) is None
    cache.load(first)
    Path(first).unlink()
    assert cache.unchanged_digest(first) is None
    write(tmp_path / "a.py", "x = 2\n", mtime_ns=1_700_000_001_000_000_000)
    assert cache.unchanged_digest(first) is None  # forgotten when the file was gone


def test_a_recently_changed_file_has_no_digest_from_its_signature(tmp_path: Path) -> None:
    mtime = 1_700_000_000_000_000_000
    cache = SourceCache(clock=lambda: mtime + RACY_WINDOW_NS - 1)
    path = write(tmp_path / "a.py", "x = 1\n", mtime_ns=mtime)
    cache.load(path)
    assert cache.unchanged_digest(path) is None


def test_a_one_byte_edit_on_disk_parses_again(tmp_path: Path) -> None:
    cache = SourceCache(clock=late)
    path = write(tmp_path / "a.py", "x = 1\n")
    cache.load(path)
    write(tmp_path / "a.py", "x = 2\n", mtime_ns=1_700_000_001_000_000_000)
    edited = cache.load(path)
    assert edited.text == "x = 2\n"
    assert (cache.stats.reads, cache.stats.parses) == (2, 2)


def test_a_touched_file_is_read_again_but_not_parsed(tmp_path: Path) -> None:
    cache = SourceCache(clock=late)
    path = write(tmp_path / "a.py", "x = 1\n")
    cache.load(path)
    write(tmp_path / "a.py", "x = 1\n", mtime_ns=1_700_000_005_000_000_000)
    cache.load(path)
    assert (cache.stats.reads, cache.stats.hashes, cache.stats.parses) == (2, 2, 1)


def test_a_recently_changed_file_is_checked_again(tmp_path: Path) -> None:
    """Within the racy window a later edit could keep size and mtime, so the signature proves
    nothing yet: the file is read and hashed again, but its parse is still reused."""
    mtime = 1_700_000_000_000_000_000
    cache = SourceCache(clock=lambda: mtime + RACY_WINDOW_NS - 1)
    path = write(tmp_path / "a.py", "x = 1\n", mtime_ns=mtime)
    first = cache.load(path)
    assert cache.load(path) is first
    assert (cache.stats.reads, cache.stats.hashes, cache.stats.parses) == (2, 2, 1)
    assert cache.stats.unchanged == 0


def test_unreadable_files_are_not_cached(tmp_path: Path) -> None:
    cache = SourceCache(clock=late)
    path = write(tmp_path / "a.py", "x = 1\n")
    cache.load(path)
    Path(path).unlink()
    missing = cache.load(path)
    assert missing.tree is None
    assert missing.diagnostics()[0]["code"] == "file-unreadable"
    write(tmp_path / "a.py", "x = 1\n")
    assert cache.load(path).tree is not None
    assert cache.stats.reads == 2


def test_undecodable_files(tmp_path: Path) -> None:
    cache = SourceCache(clock=late)
    path = tmp_path / "a.py"
    path.write_bytes(b"x = '\xff'\n")
    parsed = cache.load(str(path))
    assert parsed.diagnostics()[0]["args"] == {"reason": "decodeFailed"}
    assert cache.stats.parses == 0


def test_texts_over_the_limit(tmp_path: Path) -> None:
    cache = SourceCache(limit=10)
    parsed = cache.load("/w/a.py", "x = 'äää'\n")  # 13 bytes in UTF-8, 10 code points
    assert parsed.diagnostics()[0]["args"] == {"size": 13, "limit": 10}
    big = write(tmp_path / "big.py", "x = 1234567890\n")
    assert cache.load(big).diagnostics()[0]["code"] == "file-too-large"
    assert cache.stats.parses == 0


def test_a_byte_order_mark_does_not_change_the_key() -> None:
    cache = SourceCache()
    plain = cache.load("/w/a.py", "x = 1\n")
    assert cache.load("/w/a.py", "\N{ZERO WIDTH NO-BREAK SPACE}x = 1\n") is plain
