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
import sys
import tokenize
from collections.abc import Iterable, Mapping, Sequence
from typing import TYPE_CHECKING, Final

from hearback_engine.python_analysis.symbols import DEFINITION_TYPES, FunctionNode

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
            for child in ast.iter_child_nodes(item):
                # elif: an if that is the whole else block of an if, at its column
                elif_ = (
                    isinstance(item, ast.If)
                    and isinstance(child, ast.If)
                    and item.orelse == [child]
                    and child.col_offset == item.col_offset
                )
                stack.append((child, depth if elif_ else inner))
        else:
            stack.extend((child, depth) for child in ast.iter_child_nodes(item))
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


def code_lines(lines: LineIndex) -> frozenset[int]:
    """The zero-based lines of a text that hold code, not only blanks and comments."""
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
