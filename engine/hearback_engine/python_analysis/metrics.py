"""Neutral metrics of functions and the LCOM4-like parts of a class (P1-065, P1-088, ADR 013).

- complexity: McCabe's cyclomatic complexity, counted as radon counts it: 1, plus 1 for each if,
  elif, conditional expression, for, async for and while (another 1 for its else), comprehension
  (and each of its ifs), assert, and except handler (another 1 for the else of the try), the
  operands of a boolean operation beyond the first, and each case of a match except a final
  wildcard. An assert counts 1 whatever its expressions hold, as radon does not look inside it.
  Nested functions and classes count for themselves, not for the function around them.
- nesting: the deepest nesting of if, for, while, try, with and match blocks; an elif counts at
  the level of its if.
- lines: from the first decorator to the end of the last statement; sloc: those lines without
  blank and comment-only lines.
- parameters: every parameter but the receiver of an instance or class method.

components() groups a class's methods and the attributes they use into connected parts, as LCOM4
does. Constructors, static and class methods, methods that do not use their receiver and methods
with dynamic receiver access are left out: they would tie unrelated parts together or stand
alone without saying anything about cohesion.
"""

from __future__ import annotations

import ast
import re
import sys
import tokenize
from collections.abc import Iterable, Mapping, Sequence
from typing import TYPE_CHECKING, Final

from hearback_engine.python_analysis.symbols import DEFINITION_TYPES, FunctionNode, child_nodes

if TYPE_CHECKING:
    from hearback_engine.graph import Metrics, Range
    from hearback_engine.python_analysis.positions import LineIndex

if sys.version_info >= (3, 11):
    _TRY_TYPES: Final = (ast.Try, ast.TryStar)
else:
    _TRY_TYPES: Final = (ast.Try,)
_BLOCK_TYPES: Final = (
    ast.If,
    ast.For,
    ast.AsyncFor,
    ast.While,
    ast.With,
    ast.AsyncWith,
    ast.Match,
    *_TRY_TYPES,
)
# Tokens that are no code: a line holding only these is blank or a comment.
_NO_CODE: Final = frozenset(
    {
        tokenize.COMMENT,
        tokenize.NL,
        tokenize.NEWLINE,
        tokenize.INDENT,
        tokenize.DEDENT,
        tokenize.ENCODING,
        tokenize.ENDMARKER,
    }
)
# Before 3.12, tokenize is Python code that takes a tenth of a class anatomy of a 1,000-line file
# on 3.10, so code_lines() scans the strings and comments of a text that parses instead. From
# 3.12 on, tokenize runs in C and splits f-strings into tokens of their own (PEP 701).
_SCAN: Final = sys.version_info < (3, 12)
_STRING_OR_COMMENT: Final = re.compile(r"[\"'#]")
# A line that holds only a line continuation, in column 0 or after blanks (spaces, tabs or form
# feeds). CPython's parser joins it with the next line and skips both when that one is blank or a
# comment; tokenize before 3.12 takes the line's column for an indentation, so it can stop with an
# IndentationError on a text that parses, and code_lines() then falls back to its line heuristic.
# The scan leaves such a text to tokenize.
_LONE_CONTINUATION: Final = re.compile(r"^[ \t\f]*\\$", re.MULTILINE)
# The rest of a string after its opening quotes: tokenize's own patterns (Single, Double, Single3,
# Double3), on the whole text, where a backslash escapes a line break as well.
_STRING_ENDS: Final = {
    "'": re.compile(r"[^'\\]*(?:\\.[^'\\]*)*'", re.DOTALL),
    '"': re.compile(r'[^"\\]*(?:\\.[^"\\]*)*"', re.DOTALL),
    "'''": re.compile(r"[^'\\]*(?:(?:\\.|'(?!''))[^'\\]*)*'''", re.DOTALL),
    '"""': re.compile(r'[^"\\]*(?:(?:\\.|"(?!""))[^"\\]*)*"""', re.DOTALL),
}


def function_metrics(
    node: FunctionNode, span: Range, code_lines: frozenset[int], *, receiver: bool
) -> Metrics:
    """The metrics of a function whose definition covers ``span`` (from its first decorator).
    ``code_lines`` are the zero-based lines of the file that hold code (code_lines()), and
    ``receiver`` says that its first parameter is the receiver of a method."""
    first, last = span["start"]["line"], span["end"]["line"]
    arguments = node.args
    count = len(arguments.posonlyargs) + len(arguments.args) + len(arguments.kwonlyargs)
    count += (arguments.vararg is not None) + (arguments.kwarg is not None)
    positional = len(arguments.posonlyargs) + len(arguments.args)
    total, deepest = _complexity_and_nesting(node)
    return {
        "complexity": total,
        "nesting": deepest,
        "lines": last - first + 1,
        "sloc": max(1, sum(1 for line in range(first, last + 1) if line in code_lines)),
        "parameters": count - 1 if receiver and positional else count,
    }


def complexity(node: FunctionNode) -> int:
    """McCabe's cyclomatic complexity of the function's own code, as radon counts it."""
    return _complexity_and_nesting(node)[0]


def nesting(node: FunctionNode) -> int:
    """The deepest nesting of blocks in the function's own code."""
    return _complexity_and_nesting(node)[1]


def _complexity_and_nesting(node: FunctionNode) -> tuple[int, int]:
    """complexity() and nesting() of a function in one walk over its own code. The walk stops at
    an assert, which radon counts as 1 and does not look into; that leaves the nesting as it is,
    as an assert holds expressions only, never a block."""
    total = 1
    deepest = 0
    stack: list[tuple[ast.AST, int]] = [(item, 0) for item in node.body]
    while stack:
        item, depth = stack.pop()
        if isinstance(item, DEFINITION_TYPES):
            continue
        total += _decisions(item)
        if isinstance(item, ast.Assert):
            continue
        if isinstance(item, _BLOCK_TYPES):
            inner = depth + 1
            deepest = max(deepest, inner)
            for child in child_nodes(item):
                # elif: an if that is the whole else block of an if, at its column
                elif_ = (
                    isinstance(item, ast.If)
                    and isinstance(child, ast.If)
                    and item.orelse == [child]
                    and child.col_offset == item.col_offset
                )
                stack.append((child, depth if elif_ else inner))
        else:
            stack.extend((child, depth) for child in child_nodes(item))
    return total, deepest


def _decisions(item: ast.AST) -> int:
    count = 0
    if isinstance(item, (ast.If, ast.IfExp, ast.Assert)):
        count = 1
    elif isinstance(item, (ast.For, ast.AsyncFor, ast.While)):
        count = 1 + bool(item.orelse)
    elif isinstance(item, _TRY_TYPES):
        count = len(item.handlers) + bool(item.orelse)
    elif isinstance(item, ast.BoolOp):
        count = len(item.values) - 1
    elif isinstance(item, ast.comprehension):
        count = 1 + len(item.ifs)
    elif isinstance(item, ast.Match):
        cases = item.cases
        wildcard = bool(cases) and _wildcard(cases[-1])
        count = len(cases) - wildcard
    return count


def _wildcard(case: ast.match_case) -> bool:
    """``case _:`` without a guard, which matches whatever the earlier cases leave."""
    pattern = case.pattern
    return isinstance(pattern, ast.MatchAs) and pattern.pattern is None and case.guard is None


def code_lines(lines: LineIndex, *, parsed: bool = False) -> frozenset[int]:
    """The zero-based lines of a text that hold code, not only blanks and comments: the lines of
    its tokens other than comments, line breaks and indentation. ``parsed`` says that the text
    has a syntax tree; before Python 3.12 such a text is scanned (_scanned_code_lines()) rather
    than tokenized."""
    if parsed and _SCAN:
        scanned = _scanned_code_lines(lines)
        if scanned is not None:
            return scanned
    found: set[int] = set()
    physical = iter([*(f"{lines.line(i)}\n" for i in range(lines.line_count)), ""])
    try:
        for token in tokenize.generate_tokens(lambda: next(physical)):
            if token.type not in _NO_CODE:
                found.update(range(token.start[0] - 1, token.end[0]))
    except (tokenize.TokenError, SyntaxError, StopIteration):
        found = {
            index
            for index in range(lines.line_count)
            if (text := lines.line(index).strip()) and not text.startswith("#")
        }
    return frozenset(found)


def _scanned_code_lines(lines: LineIndex) -> frozenset[int] | None:
    """code_lines() of a text that parses, as tokenize finds them before Python 3.12, where only
    a string spans lines: every line from a string's first to its last, and every other line
    whose first character besides blanks starts no comment and no line continuation. The scan
    skips comments and strings, which it ends as tokenize does. None, for code_lines() to
    tokenize the text, when a string does not end, which a text that parses never has, and when
    a line holds only a line continuation, where tokenize may fail (_LONE_CONTINUATION)."""
    texts = [lines.line(index) for index in range(lines.line_count)]
    text = "\n".join(texts)
    if _LONE_CONTINUATION.search(text) is not None:
        return None
    found: set[int] = set()
    position = line = counted = 0
    while (match := _STRING_OR_COMMENT.search(text, position)) is not None:
        start = match.start()
        char = text[start]
        if char == "#":
            position = text.find("\n", start)
            if position < 0:
                break
            continue
        quote = char * 3 if text.startswith(char * 3, start) else char
        rest = _STRING_ENDS[quote].match(text, start + len(quote))
        if rest is None:
            return None
        position = rest.end()
        line += text.count("\n", counted, start)
        last = line + text.count("\n", start, position)
        found.update(range(line + 1, last + 1))
        counted, line = position, last
    for index, physical in enumerate(texts):
        content = physical.lstrip(" \t\f")
        if content and content[0] not in "#\\":
            found.add(index)
    return frozenset(found)


def components(
    members: Sequence[str], uses: Mapping[str, Sequence[str]], calls: Mapping[str, Iterable[str]]
) -> list[list[str]]:
    """The connected parts of a class (LCOM4): ``members`` are the ids of the methods that count,
    in display order, ``uses`` the attribute ids each of them uses, in the order it first uses
    them, and ``calls`` the members each calls. Each part lists its methods in the order of
    ``members``, then its attributes in the order the methods first use them; the parts follow
    the order of their first method."""
    order: dict[str, int] = {}
    for member in members:
        order.setdefault(member, len(order))
    for member in members:
        for attribute in uses.get(member, ()):
            order.setdefault(attribute, len(order))
    parent = {item: item for item in order}

    def find(item: str) -> str:
        while parent[item] != item:
            parent[item] = parent[parent[item]]
            item = parent[item]
        return item

    def union(first: str, second: str) -> None:
        roots = sorted((find(first), find(second)), key=order.__getitem__)
        parent[roots[1]] = roots[0]

    known = set(members)
    for member in members:
        for attribute in uses.get(member, ()):
            union(member, attribute)
        for callee in calls.get(member, ()):
            if callee in known:
                union(member, callee)
    parts: dict[str, list[str]] = {}
    for item in order:
        parts.setdefault(find(item), []).append(item)
    return list(parts.values())
