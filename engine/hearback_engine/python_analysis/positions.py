"""Positions: CPython's offsets as the zero-based UTF-16 positions of the graph (ADR 006).

CPython and its tools count columns in three ways, and VS Code counts UTF-16 code units:

- ast: ``lineno`` and ``end_lineno`` are 1-based; ``col_offset`` and ``end_col_offset`` are UTF-8
  byte offsets into the line, also when the source was a str.
- SyntaxError: ``lineno`` is 1-based; ``offset`` and ``end_offset`` are 1-based code points.
- tokenize and Jedi: code point columns, 0-based, with 1-based lines.

On ``s = "Größe 😀"; y = 2`` the name ``y`` is at byte 20, code point 15 and UTF-16 unit 16.

Lines end at CRLF, CR or LF only, as in CPython's tokenizer and in VS Code. str.splitlines() also
splits at form feed, U+001C to U+001E, U+0085, U+2028 and U+2029, which would shift every later
line. A leading byte order mark is not part of the text: VS Code hides it and ast.parse() rejects it
as an invalid character, so positions count from the character after it.
"""

from __future__ import annotations

import bisect
import re
from typing import Final, Protocol

from hearback_engine.graph import Position, Range, position, text_range

BOM: Final = "\ufeff"
_LINE_BREAK: Final = re.compile(r"\r\n|\r|\n")


def strip_bom(text: str) -> str:
    """``text`` without a leading byte order mark."""
    return text[1:] if text.startswith(BOM) else text


def utf16_length(text: str) -> int:
    """The number of UTF-16 code units of ``text``; a lone surrogate counts as one unit."""
    if text.isascii():
        return len(text)
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


class Located(Protocol):
    """An ast node with a source range: statements, expressions, arguments, aliases, keywords."""

    @property
    def lineno(self) -> int: ...

    @property
    def col_offset(self) -> int: ...

    @property
    def end_lineno(self) -> int | None: ...

    @property
    def end_col_offset(self) -> int | None: ...


class LineIndex:
    """Converts the positions of one text; only non-ASCII lines need work per conversion.

    Positions outside the text are clamped to it: a line before the first or after the last line
    maps to that line, and a column beyond the end of its line to the end of the line.
    """

    __slots__ = ("_encoded", "_lines", "_starts", "_text")

    def __init__(self, text: str) -> None:
        self._text = strip_bom(text)
        self._lines: list[str] = _LINE_BREAK.split(self._text)
        self._encoded: dict[int, bytes] = {}
        self._starts: list[int] | None = None

    @property
    def text(self) -> str:
        """The text the positions refer to (without a byte order mark)."""
        return self._text

    @property
    def line_count(self) -> int:
        return len(self._lines)

    def line(self, index: int) -> str:
        """Line ``index`` (zero-based) without its line break; empty outside the text."""
        return self._lines[index] if 0 <= index < len(self._lines) else ""

    def from_utf8(self, lineno: int, column: int) -> Position:
        """The position of an ast offset: a 1-based line and a UTF-8 byte column."""
        index, line = self._clamp(lineno)
        if line.isascii():
            return position(index, min(max(column, 0), len(line)))
        # ast offsets always fall between characters; "ignore" only matters for other input.
        prefix = self._utf8(index)[: max(column, 0)].decode("utf-8", "ignore")
        return position(index, utf16_length(prefix))

    def from_codepoint(self, lineno: int, column: int) -> Position:
        """A 1-based line and a 0-based code point column (tokenize, Jedi, SyntaxError - 1)."""
        index, line = self._clamp(lineno)
        column = min(max(column, 0), len(line))
        return position(index, column if line.isascii() else utf16_length(line[:column]))

    def from_offset(self, offset: int) -> Position:
        """The position of a code point offset into the whole text."""
        starts = self._line_starts()
        offset = min(max(offset, 0), len(self._text))
        index = bisect.bisect_right(starts, offset) - 1
        return self.from_codepoint(index + 1, offset - starts[index])

    def offset(self, lineno: int, column: int) -> int:
        """The code point offset into the whole text of a 1-based line and a code point column."""
        index, line = self._clamp(lineno)
        return self._line_starts()[index] + min(max(column, 0), len(line))

    def codepoint_column(self, lineno: int, column: int) -> int:
        """An ast UTF-8 byte column as a code point column, as Jedi expects it."""
        index, line = self._clamp(lineno)
        if line.isascii():
            return min(max(column, 0), len(line))
        return len(self._utf8(index)[: max(column, 0)].decode("utf-8", "ignore"))

    def end(self) -> Position:
        """The position after the last character."""
        index = len(self._lines) - 1
        return position(index, utf16_length(self._lines[index]))

    def range(self, file: str, node: Located, *, revision: str | None = None) -> Range:
        """The range of an ast node in ``file``; ``revision`` marks a base version's text."""
        end_lineno = node.lineno if node.end_lineno is None else node.end_lineno
        end_column = node.col_offset if node.end_col_offset is None else node.end_col_offset
        start = self.from_utf8(node.lineno, node.col_offset)
        end = self.from_utf8(end_lineno, end_column)
        return text_range(file, start, max(start, end, key=_order), revision=revision)

    def _clamp(self, lineno: int) -> tuple[int, str]:
        index = min(max(lineno - 1, 0), len(self._lines) - 1)
        return index, self._lines[index]

    def _utf8(self, index: int) -> bytes:
        encoded = self._encoded.get(index)
        if encoded is None:
            encoded = self._encoded[index] = self._lines[index].encode("utf-8", "surrogatepass")
        return encoded

    def _line_starts(self) -> list[int]:
        if self._starts is None:
            self._starts = [0, *(match.end() for match in _LINE_BREAK.finditer(self._text))]
        return self._starts


def _order(point: Position) -> tuple[int, int]:
    return point["line"], point["character"]
