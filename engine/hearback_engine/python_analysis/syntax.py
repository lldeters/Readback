"""Syntax that needs a newer Python than the engine's interpreter (spec 5.2, P1-026).

ast.parse() knows only the grammar of the running interpreter, so a file written for a newer Python
fails with a SyntaxError. detect() explains such an error with a feature of the table below when a
token marker of that feature sits on the line that failed or the line before it, or when the error
message names the feature. PEP 701 f-strings on Python 3.10 and 3.11 go through fstrings.py, which
re-lexes the whole file. Any other error stays a plain syntax error. parso cannot decide this: its
grammars for 3.10 to 3.14 reject match statements, type aliases, except* and PEP 701 f-strings
(measured with parso 0.8.7).
"""

from __future__ import annotations

import functools
import keyword
import logging
import sys
import tokenize
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Final, TypeGuard

from hearback_engine.graph import NewerSyntaxFeature
from hearback_engine.python_analysis import fstrings

log = logging.getLogger("hearback.syntax")

RUNNING: Final = (sys.version_info.major, sys.version_info.minor)


@dataclass(frozen=True, slots=True)
class Feature:
    """A syntax feature with the Python version that introduced it."""

    # NewerSyntaxArgs.feature: a code of the contract's NewerSyntaxFeature, which the host's and
    # the webview's tables localize (D24). Adding or renaming one changes the contract.
    code: NewerSyntaxFeature
    # The English name, only for Diagnostic.message.
    name: str
    pep: int
    version: tuple[int, int]

    @property
    def required(self) -> str:
        """The version as NewerSyntaxArgs.requiredVersion spells it, e.g. 3.11."""
        return f"{self.version[0]}.{self.version[1]}"


EXCEPT_STAR: Final = Feature("except-star", "except* (PEP 654)", 654, (3, 11))
VARIADIC_GENERICS: Final = Feature("variadic-generics", "variadic generics (PEP 646)", 646, (3, 11))
TYPE_ALIASES: Final = Feature("type-aliases", "type aliases (PEP 695)", 695, (3, 12))
TYPE_PARAMETERS: Final = Feature("type-parameters", "type parameters (PEP 695)", 695, (3, 12))
FSTRINGS: Final = Feature("f-string-syntax", "f-strings (PEP 701)", 701, (3, 12))
TYPE_PARAMETER_DEFAULTS: Final = Feature(
    "type-parameter-defaults", "type parameter defaults (PEP 696)", 696, (3, 13)
)
EXCEPT_WITHOUT_PARENTHESES: Final = Feature(
    "except-without-parentheses", "except without parentheses (PEP 758)", 758, (3, 14)
)
TEMPLATE_STRINGS: Final = Feature("template-strings", "template strings (PEP 750)", 750, (3, 14))
LAZY_IMPORTS: Final = Feature("lazy-imports", "lazy imports (PEP 810)", 810, (3, 15))
COMPREHENSION_UNPACKING: Final = Feature(
    "comprehension-unpacking", "unpacking in comprehensions (PEP 798)", 798, (3, 15)
)

# In the order of NewerSyntaxFeature's enum (tests/test_syntax.py compares the codes with it).
FEATURES: Final[tuple[Feature, ...]] = (
    EXCEPT_STAR,
    VARIADIC_GENERICS,
    TYPE_ALIASES,
    TYPE_PARAMETERS,
    FSTRINGS,
    TYPE_PARAMETER_DEFAULTS,
    EXCEPT_WITHOUT_PARENTHESES,
    TEMPLATE_STRINGS,
    LAZY_IMPORTS,
    COMPREHENSION_UNPACKING,
)

# SyntaxError messages of older interpreters that only these features cause.
_MESSAGES: Final = {
    "iterable unpacking cannot be used in comprehension": COMPREHENSION_UNPACKING,
    "dict unpacking cannot be used in dict comprehension": COMPREHENSION_UNPACKING,
}


@dataclass(frozen=True, slots=True)
class Marker:
    """Where a feature appears: 1-based lines and 0-based code point columns, as tokenize counts."""

    feature: Feature
    line: int
    column: int
    end_line: int
    end_column: int


def detect(text: str, error: SyntaxError, *, running: tuple[int, int] = RUNNING) -> Marker | None:
    """The newer feature that explains ``error`` in ``text``; None for a plain syntax error.

    Never raises: a problem in the detection itself only means that the error stays a plain one.
    """
    try:
        return _detect(fstrings.normalize_newlines(text), error, running)
    except Exception:  # the detection is a heuristic, and the request must not fail
        log.warning("The check for newer syntax failed; reporting a syntax error.", exc_info=True)
        return None


def _detect(text: str, error: SyntaxError, running: tuple[int, int]) -> Marker | None:
    if error.lineno is None:  # an error without a place, such as a NUL character on 3.11+
        return None
    first = max(error.lineno, 1)
    last = max(error.end_lineno or first, first)
    if running < FSTRINGS.version and fstrings.triggered(error.msg):
        # A form in a string literal that starts after the failing line cannot explain it.
        uses = [use for use in fstrings.scan(text) or () if use.literal_line <= last]
        if uses:
            use = uses[0]
            return Marker(FSTRINGS, use.line, use.column, use.line, use.column + 1)
    feature = _MESSAGES.get(error.msg)
    if feature is not None and feature.version > running:
        column = max((error.offset or 1) - 1, 0)
        end_column = max((error.end_offset or 0) - 1, column)
        return Marker(feature, first, column, last, end_column)
    scanned = scan_markers(text, first_line=first - 1, last_line=last)
    markers = [m for m in scanned if m.feature.version > running]
    # The parser may stop on the line after the construct, e.g. when a block is missing.
    found = [m for m in markers if first <= m.line <= last] or [
        m for m in markers if m.line == first - 1
    ]
    # Several features can share a line (def f[T = int] is PEP 695 and PEP 696): the newest one
    # is the version the file needs.
    return max(found, key=lambda marker: marker.feature.version, default=None)


# --- Token markers ----------------------------------------------------------------------------

Tokens = list[tokenize.TokenInfo]
Rule = Callable[[Tokens, int], Iterator[Marker]]

_STATEMENT_START: Final = frozenset({tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT})
_LOGICAL_LINE_END: Final = frozenset({tokenize.NEWLINE, tokenize.ENDMARKER})
_OPENING: Final = frozenset({"(", "[", "{"})
_CLOSING: Final = frozenset({")", "]", "}"})
# The prefixes of template strings (PEP 750), which older tokenizers read as a name.
_TEMPLATE_PREFIXES: Final = frozenset({"t", "T", "tr", "tR", "Tr", "TR", "rt", "rT", "Rt", "RT"})


def scan_markers(
    text: str, *, first_line: int | None = None, last_line: int | None = None
) -> list[Marker]:
    """The markers of newer features in the tokens of ``text`` (LF line breaks only).

    Lenient: tokenizing stops at the first tokenizer error and keeps the tokens before it. Only
    the lines up to ``last_line`` are read, so the cost stays bounded by the place of the error,
    and the rules look only at the logical lines that reach ``first_line`` or beyond: every rule
    stays inside one logical line, so the others cannot hold a marker on those lines.
    """
    tokens = _significant_tokens(text, last_line)
    found: list[Marker] = []
    start = 0  # the first token of the current logical line
    for index, token in enumerate(tokens):
        if token.type not in _LOGICAL_LINE_END and index + 1 < len(tokens):
            continue
        if first_line is None or token.end[0] >= first_line:
            for position in range(start, index + 1):
                rule = _RULES.get(tokens[position].string)
                if rule is not None:
                    found.extend(rule(tokens, position))
        start = index + 1
    return found


def _significant_tokens(text: str, last_line: int | None) -> Tokens:
    pieces = text.split("\n")
    lines = [f"{piece}\n" for piece in pieces[:-1]]
    if pieces[-1]:
        lines.append(pieces[-1])
    readline = functools.partial(next, iter(lines[:last_line]), "")
    tokens: Tokens = []
    try:
        for token in tokenize.generate_tokens(readline):
            if token.type not in (tokenize.COMMENT, tokenize.NL):
                tokens.append(token)
    except (tokenize.TokenError, SyntaxError, ValueError):
        pass  # keep the tokens before the error
    return tokens


def _at(tokens: Tokens, index: int) -> tokenize.TokenInfo | None:
    return tokens[index] if 0 <= index < len(tokens) else None


def _marker(feature: Feature, first: tokenize.TokenInfo, last: tokenize.TokenInfo) -> Marker:
    return Marker(feature, first.start[0], first.start[1], last.end[0], last.end[1])


def _is_op(token: tokenize.TokenInfo | None, *strings: str) -> TypeGuard[tokenize.TokenInfo]:
    return token is not None and token.type == tokenize.OP and token.string in strings


def _is_name(token: tokenize.TokenInfo | None) -> TypeGuard[tokenize.TokenInfo]:
    return token is not None and token.type == tokenize.NAME


def _starts_statement(tokens: Tokens, index: int) -> bool:
    previous = _at(tokens, index - 1)
    return previous is None or previous.type in _STATEMENT_START or _is_op(previous, ";", ":")


def _brackets_hold(tokens: Tokens, start: int, wanted: str) -> bool:
    """True if the bracket opened at ``start`` holds ``wanted`` at its own level."""
    depth = 0
    for position in range(start, len(tokens)):  # no slice: a copy per rule would be quadratic
        token = tokens[position]
        if _is_op(token, *_OPENING):
            depth += 1
        elif _is_op(token, *_CLOSING):
            depth -= 1
            if depth == 0:
                return False
        elif depth == 1 and _is_op(token, wanted):
            return True
        elif token.type in _LOGICAL_LINE_END:
            return False
    return False


def _except(tokens: Tokens, index: int) -> Iterator[Marker]:
    """except* E (PEP 654), and except A, B: without parentheses and without 'as' (PEP 758)."""
    token, following = tokens[index], _at(tokens, index + 1)
    if _is_op(following, "*"):
        yield _marker(EXCEPT_STAR, token, following)
    depth, comma = 0, False
    for position in range(index + 1, len(tokens)):
        current = tokens[position]
        if _is_op(current, *_OPENING):
            depth += 1
        elif _is_op(current, *_CLOSING):
            depth -= 1
        elif depth == 0 and _is_op(current, ","):
            comma = True
        elif depth == 0 and (current.string == "as" or current.type in _LOGICAL_LINE_END):
            return  # 'except A, B as e:' still needs parentheses in 3.14
        elif depth == 0 and _is_op(current, ":"):
            if comma:
                yield _marker(EXCEPT_WITHOUT_PARENTHESES, token, current)
            return


def _type_alias(tokens: Tokens, index: int) -> Iterator[Marker]:
    """type X = ... and type X[T] = ... at the start of a statement (PEP 695, PEP 696)."""
    token, name, after = tokens[index], _at(tokens, index + 1), _at(tokens, index + 2)
    if not (_is_name(name) and _starts_statement(tokens, index)):
        return
    if _is_op(after, "=", "["):
        yield _marker(TYPE_ALIASES, token, name)
        if _is_op(after, "[") and _brackets_hold(tokens, index + 2, "="):
            yield _marker(TYPE_PARAMETER_DEFAULTS, token, name)


def _type_parameters(tokens: Tokens, index: int) -> Iterator[Marker]:
    """def f[T]() and class C[T] (PEP 695), with defaults def f[T = int]() (PEP 696)."""
    token, name, bracket = tokens[index], _at(tokens, index + 1), _at(tokens, index + 2)
    if _is_name(name) and _is_op(bracket, "["):
        yield _marker(TYPE_PARAMETERS, token, bracket)
        if _brackets_hold(tokens, index + 2, "="):
            yield _marker(TYPE_PARAMETER_DEFAULTS, token, bracket)


def _lazy_import(tokens: Tokens, index: int) -> Iterator[Marker]:
    """lazy import m and lazy from m import x (PEP 810); 3.15 rejects lazy from __future__."""
    token, following, module = tokens[index], _at(tokens, index + 1), _at(tokens, index + 2)
    if not (_is_name(following) and _starts_statement(tokens, index)):
        return
    future = module is not None and module.string == "__future__"
    if following.string == "import" or (following.string == "from" and not future):
        yield _marker(LAZY_IMPORTS, token, following)


def _template_string(tokens: Tokens, index: int) -> Iterator[Marker]:
    """t'...' (PEP 750): a prefix that older tokenizers read as a name right before a string."""
    token, following = tokens[index], _at(tokens, index + 1)
    if following is not None and following.type == tokenize.STRING and following.start == token.end:
        yield _marker(TEMPLATE_STRINGS, token, following)


def _star_subscript(tokens: Tokens, index: int) -> Iterator[Marker]:
    """a[*b] and tuple[int, *Ts] (PEP 646): a starred item in a subscript."""
    previous = _at(tokens, index - 1)
    if previous is None or not _ends_expression(previous):
        return
    depth = 0
    for position in range(index, len(tokens)):
        current = tokens[position]
        if _is_op(current, *_OPENING):
            depth += 1
        elif _is_op(current, *_CLOSING):
            depth -= 1
            if depth == 0:
                return
        elif depth == 1 and _is_op(current, "*") and _is_op(tokens[position - 1], "[", ","):
            yield _marker(VARIADIC_GENERICS, current, current)
            return
        elif current.type in _LOGICAL_LINE_END:
            return


def _star_annotation(tokens: Tokens, index: int) -> Iterator[Marker]:
    """def f(*args: *Ts) (PEP 646): a starred annotation of *args."""
    star, name, following = _at(tokens, index - 2), _at(tokens, index - 1), _at(tokens, index + 1)
    if (
        _is_op(star, "*")
        and _is_name(name)
        and _is_op(following, "*")
        and _in_def_parameters(tokens, index)
    ):
        yield _marker(VARIADIC_GENERICS, following, following)


def _ends_expression(token: tokenize.TokenInfo) -> bool:
    if token.type == tokenize.NAME:
        return not keyword.iskeyword(token.string)
    return token.type == tokenize.STRING or _is_op(token, ")", "]", "}")


def _in_def_parameters(tokens: Tokens, index: int) -> bool:
    """True if ``index`` lies directly inside the parentheses of a def's parameters."""
    depth = 0
    for position in range(index - 1, -1, -1):
        token = tokens[position]
        if token.type in _STATEMENT_START:
            return False
        if _is_op(token, *_CLOSING):
            depth += 1
        elif _is_op(token, *_OPENING) and depth > 0:
            depth -= 1
        elif _is_op(token, *_OPENING):
            return token.string == "(" and _statement_starts_with_def(tokens, position)
    return False


def _statement_starts_with_def(tokens: Tokens, index: int) -> bool:
    for position in range(index - 1, -1, -1):
        token = tokens[position]
        if token.type in _STATEMENT_START:
            return False
        if token.type == tokenize.NAME and token.string == "def":
            return True
    return False


# Which rule looks at which token: the names and operators that start a marker never share a
# spelling, and nothing else tokenizes to them.
_RULES: Final[dict[str, Rule]] = {
    "except": _except,
    "type": _type_alias,
    "def": _type_parameters,
    "class": _type_parameters,
    "lazy": _lazy_import,
    "[": _star_subscript,
    ":": _star_annotation,
    **dict.fromkeys(_TEMPLATE_PREFIXES, _template_string),
}
