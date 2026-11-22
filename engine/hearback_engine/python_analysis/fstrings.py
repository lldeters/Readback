"""PEP 701 f-strings on Python 3.10 and 3.11 (spec 5.2, P1-026).

Python 3.12 lexes f-strings with the grammar of PEP 701: a replacement field may reuse the quotes
of an enclosing string, contain backslashes and comments, and span lines inside a single-quoted
f-string. Python 3.10 and 3.11 reject all four with messages that genuine errors produce as well,
such as "f-string: expecting '}'" or "unterminated string literal". After such an error, syntax.py
re-lexes the whole file with this scanner, which knows quotes, prefixes, escapes, braces and the
parts of a replacement field the way 3.12 does. Only if the file lexes cleanly and a field uses one
of the four forms does the file count as needing Python 3.12; otherwise the error stays a syntax
error. The scanner checks lexical structure, not expressions.
"""

from __future__ import annotations

import bisect
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, Literal

UseKind = Literal["quote", "backslash", "comment", "line-break"]

# The SyntaxError messages of Python 3.10 and 3.11 that a PEP 701 f-string can cause, including
# "f-string expression part cannot include a backslash" and "unterminated string literal
# (detected at line 1)".
TRIGGER_PREFIXES: Final = ("f-string", "unterminated string literal")
# Python 3.12 nests f-strings at most 150 deep; real code stays far below this bound, which keeps
# the recursion of the scanner well inside the interpreter's limit.
MAX_NESTING: Final = 64

_PREFIX: Final = r"(?:(?<!\w)(?P<prefix>(?i:rb|br|rf|fr|b|r|u|f)))?(?P<quote>'''|\"\"\"|'|\")"
# Code outside replacement fields: only strings, comments and backslashes matter.
_TOP: Final = re.compile(_PREFIX + r"|(?P<comment>\#)|(?P<backslash>\\)")
# The expression part of a replacement field.
_FIELD: Final = re.compile(
    _PREFIX
    + r"|(?P<comment>\#)|(?P<backslash>\\)|(?P<newline>\n)"
    + r"|(?P<open>[(\[{])|(?P<close>[)\]}])|(?P<bang>!(?!=))|(?P<colon>:)"
)
# Inside string literals and format specs.
_STRING_EVENT: Final = re.compile(r"[\\'\"\n{}]")
_NAMED_ESCAPE: Final = re.compile(r"\\N\{[^{}\\'\"\n]*\}")
_CONVERSION: Final = re.compile(r"[A-Za-z]\w*[ \t\f]*")
_PAIRS: Final = {")": "(", "]": "[", "}": "{"}


@dataclass(frozen=True, slots=True)
class Pep701Use:
    """A PEP 701 form: its kind, where it is (a 1-based line, a 0-based code point column) and
    the line where the string literal around it starts, where older Pythons report the error."""

    kind: UseKind
    line: int
    column: int
    literal_line: int


def triggered(message: str) -> bool:
    """True if a SyntaxError message of Python 3.10 or 3.11 may come from a PEP 701 f-string."""
    return message.startswith(TRIGGER_PREFIXES)


def field_column(line: str, error: SyntaxError) -> int | None:
    """Where the replacement field that ``error`` lies in starts on ``line``, the line of the file
    it reports, for an error that Python 3.10 or 3.11 counts from the field.

    These parse the expression of a field on its own, as "(" + expression + ")", and report an
    error in it ("f-string: invalid syntax", ...) with the columns it has in that text, which is
    the error's ``text``. On the field's first line those count from the "(", which stands where
    the field's "{" is: the result is the column of that "{". None when the error does not lie on
    the first line of a field on ``line``; in its further lines the columns are shifted by an
    amount the error does not tell.
    """
    text = (error.text or "").rstrip("\r\n")
    if not text.startswith("("):
        return None
    # The expression's first line, with the ")" that closes it when it ends there. The first
    # field that holds it is the one Python reports: the fields are compiled in order.
    for expression in (text[1:], text[1:-1] if text.endswith(")") else ""):
        brace = line.find("{" + expression) if expression else -1
        if brace >= 0:
            return brace
    return None


def normalize_newlines(text: str) -> str:
    """``text`` with CRLF and CR line breaks as LF: the same lines and columns, simpler to scan."""
    return text.replace("\r\n", "\n").replace("\r", "\n") if "\r" in text else text


def scan(text: str) -> list[Pep701Use] | None:
    """The PEP 701 forms in ``text`` in file order; None if it does not lex under 3.12's rules."""
    text = normalize_newlines(text)
    lexer = _Lexer(text)
    try:
        lexer.run()
    except (_LexError, RecursionError):
        return None
    starts = [0, *(match.end() for match in re.finditer("\n", text))]
    uses: list[Pep701Use] = []
    for offset, kind, literal in lexer.uses:
        index = bisect.bisect_right(starts, offset) - 1
        literal_line = bisect.bisect_right(starts, literal)
        uses.append(Pep701Use(kind, index + 1, offset - starts[index], literal_line))
    return uses


class _LexError(Exception):
    """The text does not lex under Python 3.12's rules."""


class _Lexer:
    """A recursive scanner over one text; ``_quotes`` holds the quotes of the f-strings whose
    replacement fields enclose the current position, innermost last."""

    def __init__(self, text: str) -> None:
        self._text = text
        self._quotes: list[str] = []
        self._literal = 0  # where the current top-level string literal starts
        self.uses: list[tuple[int, UseKind, int]] = []

    def run(self) -> None:
        text = self._text
        index = 0
        while (match := _TOP.search(text, index)) is not None:
            kind = match.lastgroup
            if kind == "quote":
                self._literal = match.start()
                index = self._string(match.end(), match["prefix"] or "", match["quote"])
            elif kind == "comment":
                end = text.find("\n", match.start())
                if end < 0:
                    return
                index = end + 1
            elif text.startswith("\n", match.end()):  # a backslash continues the line
                index = match.end() + 1
            else:
                raise _LexError

    # --- string literals ---

    def _string(self, start: int, prefix: str, quote: str) -> int:
        """Scan a string literal whose opening quote ends at ``start``; returns its end."""
        text = self._text
        flags = prefix.lower()
        formatted, raw = "f" in flags, "r" in flags
        index = start
        while True:
            match = _STRING_EVENT.search(text, index)
            if match is None:
                raise _LexError
            at = match.start()
            char = text[at]
            if char == "\\":
                if self._quotes:
                    self._use(at, "backslash")
                index = self._escape(at, formatted=formatted, raw=raw)
            elif text.startswith(quote, at):
                return at + len(quote)
            elif char == "\n":
                if len(quote) == 1:
                    raise _LexError  # unterminated single-quoted string
                self._line_break(at)
                index = at + 1
            elif char in "'\"":
                self._reused_quote(at)
                index = at + 1
            elif not formatted:
                index = at + 1
            elif text.startswith(("{{", "}}"), at):
                index = at + 2
            elif char == "{":
                index = self._field(at + 1, quote, raw=raw)
            else:
                raise _LexError  # a single '}'

    def _escape(self, at: int, *, formatted: bool, raw: bool) -> int:
        """Skip the escape sequence that starts with the backslash at ``at``."""
        text = self._text
        following = text[at + 1 : at + 2]
        if formatted and following in ("{", "}"):
            return at + 1  # the brace keeps its meaning: f"\{x}" has a field
        if formatted and not raw and following == "N":
            named = _NAMED_ESCAPE.match(text, at)
            if named is None:
                raise _LexError
            return named.end()  # \N{EM DASH}: the braces belong to the escape
        if not following:
            raise _LexError
        return at + 2

    # --- replacement fields ---

    def _field(self, start: int, quote: str, *, raw: bool) -> int:
        """Scan a replacement field after its '{'; returns the index after its '}'."""
        if len(self._quotes) >= MAX_NESTING:
            raise _LexError
        self._quotes.append(quote)
        try:
            index, stop = self._expression(start)
            if stop == "!":
                conversion = _CONVERSION.match(self._text, index + 1)
                if conversion is None:
                    raise _LexError
                index = conversion.end()
                stop = self._text[index : index + 1]
            if stop == ":":
                index = self._format_spec(index + 1, quote, raw=raw)
            elif stop != "}":
                raise _LexError
            return index + 1
        finally:
            self._quotes.pop()

    def _expression(self, start: int) -> tuple[int, str]:
        """Scan the expression of a field; returns where it ends and the character there."""
        text = self._text
        brackets: list[str] = []
        index = start
        while True:
            match = _FIELD.search(text, index)
            if match is None:
                raise _LexError
            kind, at = match.lastgroup, match.start()
            skip = _SKIPS.get(kind or "")
            if skip is not None:
                index = skip(self, match)
            elif kind == "open":
                brackets.append(text[at])
                index = at + 1
            elif brackets:  # a closing bracket, '!' or ':' inside brackets
                if kind == "close" and brackets.pop() != _PAIRS[text[at]]:
                    raise _LexError
                index = at + 1
            elif (kind == "close" and text[at] != "}") or not text[start:at].strip():
                raise _LexError  # an unmatched bracket or an empty expression
            else:
                return at, text[at]

    def _nested_string(self, match: re.Match[str]) -> int:
        self._reused_quote(match.start("quote"))
        return self._string(match.end(), match["prefix"] or "", match["quote"])

    def _comment(self, match: re.Match[str]) -> int:
        self._use(match.start(), "comment")
        end = self._text.find("\n", match.start())  # the line break is the next event
        if end < 0:
            raise _LexError
        return end

    def _continuation(self, match: re.Match[str]) -> int:
        self._use(match.start(), "backslash")
        if not self._text.startswith("\n", match.end()):
            raise _LexError  # a backslash that does not continue the line
        return match.end() + 1

    def _newline(self, match: re.Match[str]) -> int:
        self._line_break(match.start())
        return match.end()

    def _format_spec(self, start: int, quote: str, *, raw: bool) -> int:
        """Scan a format spec after its ':'; returns the index of the '}' that ends the field."""
        text = self._text
        index = start
        while True:
            match = _STRING_EVENT.search(text, index)
            if match is None:
                raise _LexError
            at = match.start()
            char = text[at]
            if char == "}":
                return at
            if char == "{":
                index = self._field(at + 1, quote, raw=raw)  # specs have no '{{' escape
            elif char == "\\":
                index = self._escape(at, formatted=True, raw=raw)
            elif text.startswith(quote, at) or (char == "\n" and len(quote) == 1):
                # The string ends inside the field, or a single-quoted spec spans lines, which
                # Python 3.12 accepted but 3.13 rejects again.
                raise _LexError
            elif char == "\n":
                self._line_break(at)
                index = at + 1
            else:
                self._reused_quote(at)
                index = at + 1

    # --- PEP 701 forms ---

    def _reused_quote(self, at: int) -> None:
        """A quote at ``at`` that would end an enclosing f-string under the old rules."""
        # A single quote character ends a single-quoted string, only all three a triple-quoted.
        if any(self._text.startswith(quote, at) for quote in self._quotes):
            self._use(at, "quote")

    def _line_break(self, at: int) -> None:
        """A line break inside a field of a single-quoted f-string."""
        if any(len(quote) == 1 for quote in self._quotes):
            self._use(at, "line-break")

    def _use(self, at: int, kind: UseKind) -> None:
        self.uses.append((at, kind, self._literal))


# What _Lexer._expression does at the events that neither nest brackets nor end the expression.
_SKIPS: Final[dict[str, Callable[[_Lexer, re.Match[str]], int]]] = {
    "quote": _Lexer._nested_string,
    "comment": _Lexer._comment,
    "backslash": _Lexer._continuation,
    "newline": _Lexer._newline,
}
