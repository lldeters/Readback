"""LineIndex turns CPython's offsets into the UTF-16 positions of the graph (ADR 006, P1-032)."""

from __future__ import annotations

import ast
import random
import re

import pytest

from hearback_engine.python_analysis.positions import BOM, LineIndex, strip_bom, utf16_length

# The line of ADR 006: y is at byte 20, code point 15 and UTF-16 unit 16.
ADR_LINE = 's = "Größe 😀"; y = 2\n'


def utf16(text: str) -> int:
    """The reference: UTF-16 code units, counted by encoding."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def names(tree: ast.AST, prefix: str) -> list[ast.Name]:
    return [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id.startswith(prefix)]


def test_the_adr_006_line() -> None:
    name = names(ast.parse(ADR_LINE), "y")[0]
    lines = LineIndex(ADR_LINE)
    assert name.col_offset == 20
    assert lines.codepoint_column(name.lineno, name.col_offset) == 15
    assert lines.from_utf8(name.lineno, name.col_offset) == {"line": 0, "character": 16}
    assert lines.from_codepoint(1, 15) == {"line": 0, "character": 16}
    assert lines.range("/w/a.py", name) == {
        "file": "/w/a.py",
        "start": {"line": 0, "character": 16},
        "end": {"line": 0, "character": 17},
    }


def test_utf16_length() -> None:
    assert utf16_length("") == 0
    assert utf16_length("abc") == 3
    assert utf16_length("Größe") == 5
    assert utf16_length("😀") == 2  # outside the BMP: a surrogate pair
    assert utf16_length("🇩🇪") == 4  # two regional indicators
    assert utf16_length("\ud800") == 1  # a lone surrogate counts as one unit, as in VS Code


@pytest.mark.parametrize("separator", ["\n", "\r\n", "\r"])
def test_lines_end_at_lf_crlf_and_cr(separator: str) -> None:
    text = separator.join(["x = 1", "größe = 2", "z = 3"]) + separator
    assert separator in text
    lines = LineIndex(text)
    assert [lines.line(i) for i in range(lines.line_count)] == ["x = 1", "größe = 2", "z = 3", ""]
    tree = ast.parse(text)
    z = names(tree, "z")[0]
    assert lines.from_utf8(z.lineno, z.col_offset) == {"line": 2, "character": 0}
    second = names(tree, "gr")[0]
    assert lines.range("/w/a.py", second)["end"] == {"line": 1, "character": 5}


@pytest.mark.parametrize("separator", ["\x0c", "\u2028", "\u2029", "\x85", "\x1c", "\x0b"])
def test_other_separators_do_not_end_lines(separator: str) -> None:
    """str.splitlines() splits at these; CPython and VS Code do not."""
    text = f"s = '{separator}'; y = 2\nz = 3\n"
    assert len(text.splitlines()) > 2  # the trap this test is about
    lines = LineIndex(text)
    assert lines.line_count == 3
    y = names(ast.parse(text), "y")[0]
    assert lines.from_utf8(y.lineno, y.col_offset) == {"line": 0, "character": 9}


def test_form_feed_at_the_start_of_a_line() -> None:
    """ast counts the form feed before an indented statement like any other character."""
    text = "x = 1\n\x0cy = 2\n"
    y = names(ast.parse(text), "y")[0]
    assert (y.lineno, y.col_offset) == (2, 1)
    assert LineIndex(text).from_utf8(y.lineno, y.col_offset) == {"line": 1, "character": 1}


def test_a_leading_bom_is_not_part_of_the_text() -> None:
    lines = LineIndex(BOM + "größe = 1\n")
    assert lines.text == "größe = 1\n"
    assert lines.line(0) == "größe = 1"
    assert lines.from_codepoint(1, 5) == {"line": 0, "character": 5}
    assert strip_bom(BOM + "x") == "x"
    assert strip_bom("x" + BOM) == "x" + BOM


def test_positions_are_clamped_to_the_text() -> None:
    lines = LineIndex("ab\ncd😀\n")
    assert lines.from_utf8(0, 0) == {"line": 0, "character": 0}
    assert lines.from_utf8(9, 0) == {"line": 2, "character": 0}
    assert lines.from_utf8(1, 99) == {"line": 0, "character": 2}
    assert lines.from_utf8(2, 99) == {"line": 1, "character": 4}
    assert lines.from_utf8(1, -5) == {"line": 0, "character": 0}
    assert lines.from_codepoint(2, 99) == {"line": 1, "character": 4}
    assert lines.from_codepoint(2, -1) == {"line": 1, "character": 0}
    assert lines.codepoint_column(2, 99) == 3
    assert lines.codepoint_column(1, 99) == 2
    assert lines.from_offset(-3) == {"line": 0, "character": 0}
    assert lines.from_offset(999) == {"line": 2, "character": 0}
    assert lines.line(-1) == lines.line(5) == ""


def test_offsets_into_the_whole_text() -> None:
    text = "a\r\nbé😀c\rd\n"
    lines = LineIndex(text)
    assert lines.from_offset(text.index("c")) == {"line": 1, "character": 4}
    assert lines.from_offset(text.index("d")) == {"line": 2, "character": 0}
    assert lines.from_offset(text.index("\r\n") + 1) == {"line": 0, "character": 1}


def test_offsets_of_lines_and_code_point_columns() -> None:
    text = "a\r\nbé😀c\rd\n"
    lines = LineIndex(text)
    assert lines.offset(2, 3) == text.index("c")
    assert lines.offset(3, 0) == text.index("d")
    assert lines.offset(2, 99) == text.index("\rd")  # clamped to the end of the line
    assert lines.offset(0, 0) == 0
    assert lines.offset(99, 0) == len(text)
    for offset in range(len(text) + 1):
        where = lines.from_offset(offset)
        line = lines.line(where["line"])
        column = len(line.encode("utf-16-le")[: where["character"] * 2].decode("utf-16-le"))
        if offset == lines.offset(where["line"] + 1, column):
            continue
        assert text[offset - 1 : offset + 1] == "\r\n"  # inside a line break: before it


def test_the_end_of_the_text() -> None:
    assert LineIndex("").end() == {"line": 0, "character": 0}
    assert LineIndex("x = 1\n").end() == {"line": 1, "character": 0}
    assert LineIndex("x = '😀'").end() == {"line": 0, "character": 8}


def test_ranges_of_multi_line_nodes_and_revisions() -> None:
    text = 'def f():\n    return "ä"\n'
    function = ast.parse(text).body[0]
    lines = LineIndex(text)
    assert lines.range("/w/a.py", function, revision="abc123") == {
        "file": "/w/a.py",
        "start": {"line": 0, "character": 0},
        "end": {"line": 1, "character": 14},
        "revision": "abc123",
    }


def test_a_node_without_an_end_gets_an_empty_range() -> None:
    node = ast.Name(id="x", lineno=1, col_offset=4, end_lineno=None, end_col_offset=None)
    assert LineIndex("y = x\n").range("/w/a.py", node) == {
        "file": "/w/a.py",
        "start": {"line": 0, "character": 4},
        "end": {"line": 0, "character": 4},
    }


# Characters with 1 to 4 UTF-8 bytes and 1 or 2 UTF-16 units: umlauts, the euro sign, emoji,
# a mathematical letter outside the BMP, combining marks, CJK, tabs and a flag.
ALPHABET = [
    "a",
    "ä",
    "ß",
    "€",
    "😀",
    "\U0001d518",
    "é",
    "e\u0301",
    "中文",
    "\t",
    " ",
    "Ω",
    "🇩🇪",
    "\u2028",
]


def random_source(rng: random.Random) -> str:
    lines = []
    for index in range(rng.randint(1, 6)):
        noise = "".join(rng.choice(ALPHABET) for _ in range(rng.randint(0, 8)))
        lines.append(f'v{index} = "{noise}"; name_{index}_x = {index}  # {noise}')
        if rng.random() < 0.2:
            lines.append("\x0c")  # a form feed on a line of its own
    separator = rng.choice(["\n", "\r\n", "\r"])
    return separator.join(lines) + separator


def test_random_sources_against_a_utf16_reference() -> None:
    """3,000 random sources: every name's range matches the UTF-16 reference."""
    rng = random.Random(7)  # noqa: S311 - reproducible test data, not secrets
    checked = carriage_returns = 0
    for _ in range(3000):
        text = random_source(rng)
        carriage_returns += "\r" in text
        lines = LineIndex(text)
        physical = re.split(r"\r\n|\r|\n", text)
        for name in names(ast.parse(text), "name_"):
            line = physical[name.lineno - 1]
            expected = utf16(line[: line.index(name.id)])
            assert lines.range("/w/a.py", name) == {
                "file": "/w/a.py",
                "start": {"line": name.lineno - 1, "character": expected},
                "end": {"line": name.lineno - 1, "character": expected + len(name.id)},
            }, (text, name.id)
            column = lines.codepoint_column(name.lineno, name.col_offset)
            assert line[column:].startswith(name.id)
            assert lines.from_codepoint(name.lineno, column)["character"] == expected
            checked += 1
    assert checked > 9000
    assert carriage_returns > 1000  # CRLF and CR sources, built here from the LF template
