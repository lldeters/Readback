"""The engine's symbols as expectations for the host's definition scanner (P1-089, D22, ADR 013).

The extension shows CodeLenses and the Quick Picks of the Show commands without starting the
engine: src/views/pythonDefinitions.ts scans the definitions of a file itself. Its test,
src/views/pythonDefinitions.test.ts, compares the scanner with the JSON files in
tests/snapshots/scanner/, which this module checks against the engine's symbols for the fixtures
in tests/fixtures/python/scanner/ (``pytest --snapshot-update`` writes them). Each file lists the
definitions of one fixture in the engine's order, with the id, kind, name, qualname, range and
selection range of each, the module itself left out.
"""

from __future__ import annotations

import difflib
import sys
from collections.abc import Callable
from typing import Any, Final

import pytest
import support

from hearback_engine.graph import Range
from hearback_engine.python_analysis import source
from hearback_engine.python_analysis.modules import Module, ModuleName

FIXTURES: Final = support.FIXTURES_DIR / "python" / "scanner"
SNAPSHOTS: Final = support.SNAPSHOT_DIR / "scanner"
# Fixtures in syntax newer than the oldest supported Python, with the version they need. Their
# expectations are checked on that version and later (CI runs 3.15).
MINIMUM_VERSIONS: Final = {"scan_newer": (3, 12)}
NAMES: Final = sorted(path.stem for path in FIXTURES.glob("*.py"))

# Names that the fixtures spell after def or class only inside strings and comments.
ONLY_IN_STRINGS: Final = frozenset(
    {
        "not_a_function",
        "NotAClass",
        "also_not_a_function",
        "commented_out",
        "raw_not_a_function",
        "RawStillInside",
        "NotBytesClass",
        "not_continued",
        "still_inside",
        "prefixed",
        "Unicode",
        "inside_docstring",
        "Inline",
        "not_in_fstring",
        "braces",
        "InBrackets",
        "inside_brackets_string",
        "in_the_last_string",
        "RawFormatted",
        "Escaped",
        "not_a_def",
    }
)

JsonObject = dict[str, Any]


def needs(name: str) -> pytest.MarkDecorator:
    version = MINIMUM_VERSIONS.get(name, (3, 10))
    return pytest.mark.skipif(
        sys.version_info < version,
        reason=f"needs Python {version[0]}.{version[1]} or later",
    )


FIXTURE_PARAMS: Final = [pytest.param(name, marks=needs(name), id=name) for name in NAMES]


def span(where: Range | None) -> JsonObject:
    assert where is not None
    return {"start": where["start"], "end": where["end"]}


def expectations(name: str, text: str) -> JsonObject:
    """The definitions of a fixture as the engine's symbols have them."""
    parsed = source.parse(str(FIXTURES / f"{name}.py"), text)
    assert parsed.tree is not None, parsed.problem
    module = Module(ModuleName(name), parsed)
    return {
        "module": name,
        "definitions": [
            {
                "id": symbol.id,
                "kind": symbol.kind,
                "name": symbol.name,
                "qualname": symbol.qualname,
                "range": span(symbol.range),
                "selectionRange": span(symbol.selection_range),
            }
            for symbol in module.symbols
            if symbol.kind != "module"
        ],
    }


def fixture_text(name: str) -> str:
    return (FIXTURES / f"{name}.py").read_text(encoding="utf-8")


@pytest.mark.parametrize("name", FIXTURE_PARAMS)
def test_the_snapshots_pin_the_engines_symbols(name: str, request: pytest.FixtureRequest) -> None:
    actual = support.render_snapshot(expectations(name, fixture_text(name)))
    path = SNAPSHOTS / f"{name}.json"
    if request.config.getoption(support.SNAPSHOT_UPDATE_OPTION):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(actual, encoding="utf-8", newline="\n")
        return
    assert path.is_file(), f"{path} is missing; run pytest {support.SNAPSHOT_UPDATE_OPTION}"
    expected = path.read_text(encoding="utf-8")
    diff = "".join(
        difflib.unified_diff(
            expected.splitlines(keepends=True),
            actual.splitlines(keepends=True),
            f"snapshot {name}",
            "engine symbols",
        )
    )
    assert expected == actual, f"pytest {support.SNAPSHOT_UPDATE_OPTION} accepts it:\n{diff}"


def test_every_snapshot_belongs_to_a_fixture() -> None:
    assert sorted(path.stem for path in SNAPSHOTS.glob("*.json")) == NAMES


def test_the_fixtures_cover_what_the_scanner_must_tell_apart() -> None:
    """The cases of WP15's tests: nested and conditional definitions, decorators, folded
    overloads and properties, duplicates and Unicode names, and definitions only in strings."""
    definitions = [
        entry
        for name in NAMES
        if sys.version_info >= MINIMUM_VERSIONS.get(name, (3, 10))
        for entry in expectations(name, fixture_text(name))["definitions"]
    ]
    ids = {entry["id"] for entry in definitions}
    kinds = {entry["kind"] for entry in definitions}
    assert kinds == {"class", "function", "method", "property"}
    assert {
        "py:scan_scopes.Account#1.deposit.check.deeper",
        "py:scan_scopes.Account#1.modern#1",
        "py:scan_scopes.load#1",
        "py:scan_scopes.platform_name",
        "py:scan_decorators.Decorated.value",
        "py:scan_decorators.Decorated.convert",
        "py:scan_decorators.Decorated.parse#1",
        "py:scan_decorators._#1",
        "py:scan_unicode.foo",
        "py:scan_unicode.fix#1",
        "py:scan_strings.AfterAll",
    } <= ids
    assert not {entry["name"] for entry in definitions} & ONLY_IN_STRINGS
    assert any(
        entry["range"]["start"]["line"] < entry["selectionRange"]["start"]["line"]
        for entry in definitions
    ), "no decorated definition"


@pytest.mark.parametrize("name", FIXTURE_PARAMS)
@pytest.mark.parametrize(
    "variant",
    [
        pytest.param(lambda text: text.replace("\n", "\r\n"), id="crlf"),
        pytest.param(lambda text: text.replace("\n", "\r"), id="cr"),
        pytest.param(lambda text: f"\ufeff{text}", id="bom"),
    ],
)
def test_line_breaks_and_a_byte_order_mark_keep_the_positions(
    name: str, variant: Callable[[str], str]
) -> None:
    """The scanner's test checks the same variants against the same snapshots."""
    text = fixture_text(name)
    assert expectations(name, variant(text)) == expectations(name, text)
