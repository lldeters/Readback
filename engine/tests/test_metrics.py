"""Metrics of functions and the parts of a class (P1-065, P1-088, ADR 013)."""

from __future__ import annotations

import ast
import sys
import textwrap
from pathlib import Path
from typing import cast

import pytest
import support

from hearback_engine.graph import position, text_range
from hearback_engine.python_analysis import metrics
from hearback_engine.python_analysis.positions import LineIndex
from hearback_engine.python_analysis.symbols import FunctionNode

FIXTURES = support.FIXTURES_DIR / "python"


def function(code: str) -> FunctionNode:
    node = ast.parse(textwrap.dedent(code)).body[0]
    assert isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    return node


def measured(code: str, *, receiver: bool = False) -> dict[str, int]:
    text = textwrap.dedent(code)
    node = function(text)
    lines = LineIndex(text)
    first = node.decorator_list[0].lineno if node.decorator_list else node.lineno
    end = node.end_lineno or node.lineno
    span = text_range("/w/m.py", position(first - 1, 0), position(end - 1, 0))
    found = metrics.function_metrics(node, span, metrics.code_lines(lines), receiver=receiver)
    return cast("dict[str, int]", found)


def test_the_fixtures_metrics() -> None:
    """P1-088: get has complexity 2 and nesting 1, _request_with_retry 3 with nesting 2."""
    get = """\
        def get(self, url: str) -> bytes:
            if url in self._cache:
                return self._cache[url]
            data = self._request_with_retry("GET", url)
            self._cache[url] = data
            return data
        """
    assert measured(get, receiver=True) == {
        "complexity": 2,
        "nesting": 1,
        "lines": 6,
        "sloc": 6,
        "parameters": 1,
    }
    retry = """\
        def _request_with_retry(self, method: str, url: str) -> bytes:
            for attempt in range(self.max_retries):
                try:
                    return self._send(method, url)
                except TimeoutError:
                    self._log_retry(attempt)
            raise RuntimeError("retries exhausted")
        """
    assert measured(retry, receiver=True) == {
        "complexity": 3,
        "nesting": 2,
        "lines": 7,
        "sloc": 7,
        "parameters": 2,
    }


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("def f():\n    return 1\n", 1),
        (
            "def f(a):\n    if a:\n        pass\n    elif a > 1:\n        pass\n    else:\n"
            "        pass\n",
            3,
        ),
        ("def f(a):\n    return 1 if a else 2\n", 2),
        ("def f(a, b, c):\n    return a and b or c\n", 3),
        ("def f(a):\n    assert a\n", 2),
        # radon does not look inside an assert (asyncio/coroutines.py: radon 2).
        ("def f(a, b):\n    assert a or b, [x for x in a if x] if b else a\n", 2),
        ("def f(xs):\n    for x in xs:\n        pass\n    else:\n        pass\n", 3),
        ("def f(a):\n    while a:\n        a -= 1\n", 2),
        ("def f(xs):\n    return [x for x in xs if x if x > 1]\n", 4),
        (
            "def f():\n    try:\n        pass\n    except A:\n        pass\n"
            "    except B:\n        pass\n    else:\n        pass\n    finally:\n        pass\n",
            4,
        ),
        (
            "def f(a):\n    match a:\n        case 1:\n            pass\n        case 2:\n"
            "            pass\n        case _:\n            pass\n",
            3,
        ),
        (
            "def f(a):\n    match a:\n        case 1:\n            pass\n"
            "        case _ if a:\n            pass\n",
            3,
        ),
        ("def f(a):\n    def g():\n        if a:\n            pass\n    return g\n", 1),
        ("async def f(xs):\n    async for x in xs:\n        pass\n", 2),
    ],
)
def test_complexity_counts_like_radon(code: str, expected: int) -> None:
    assert metrics.complexity(function(code)) == expected


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("def f():\n    return 1\n", 0),
        (
            "def f(a):\n    if a:\n        pass\n    elif a > 1:\n        if a:\n            pass\n",
            2,
        ),
        ("def f(a):\n    if a:\n        pass\n    else:\n        if a:\n            pass\n", 2),
        (
            "def f(a):\n    with a:\n        for x in a:\n            while x:\n                pass\n",
            3,
        ),
        (
            "def f(a):\n    def g():\n        if a:\n            if a:\n                pass\n"
            "    return g\n",
            0,
        ),
        ("def f(a):\n    match a:\n        case 1:\n            if a:\n                pass\n", 2),
    ],
)
def test_nesting_counts_blocks_and_elif_at_its_if(code: str, expected: int) -> None:
    assert metrics.nesting(function(code)) == expected


@pytest.mark.skipif(sys.version_info < (3, 11), reason="except* needs Python 3.11")
def test_try_star_counts_like_try() -> None:
    code = "def f():\n    try:\n        pass\n    except* A:\n        pass\n"
    assert (metrics.complexity(function(code)), metrics.nesting(function(code))) == (2, 1)


def test_lines_start_at_the_first_decorator_and_sloc_skips_blanks_and_comments() -> None:
    code = """\
        @decorator
        def f(a, /, b, *args, c, **kwargs):
            # a comment

            x = (
                a
            )  # trailing
            '''a string
            with a blank line inside

            '''
            return x
        """
    found = measured(code)
    # The blank line inside the string is part of a token, so it counts.
    assert (found["lines"], found["sloc"], found["parameters"]) == (12, 10, 5)


def test_the_receiver_does_not_count_as_a_parameter() -> None:
    assert measured("def f(self, a):\n    pass\n", receiver=True)["parameters"] == 1
    assert measured("def f(*args):\n    pass\n", receiver=True)["parameters"] == 1
    assert measured("def f(self, a):\n    pass\n")["parameters"] == 2


def test_code_lines_without_tokens_fall_back_to_the_text() -> None:
    lines = LineIndex("x = (\n# comment\n\ny = 1\n")
    assert metrics.code_lines(lines) == frozenset({0, 3})


def test_components_join_members_through_attributes_and_calls() -> None:
    uses = {"a": ["x"], "b": ["x", "y"], "c": ["z"], "d": []}
    assert metrics.components(["a", "b", "c", "d"], uses, {}) == [
        ["a", "b", "x", "y"],
        ["c", "z"],
        ["d"],
    ]
    calls = {"d": ["c", "elsewhere"]}
    assert metrics.components(["a", "b", "c", "d"], uses, calls) == [
        ["a", "b", "x", "y"],
        ["c", "d", "z"],
    ]
    assert metrics.components([], {}, {}) == []


def _two_walks(node: FunctionNode) -> tuple[int, int]:
    """complexity() and nesting() as two walks computed them before they shared one."""
    total = 1
    stack: list[ast.AST] = [*node.body]
    while stack:
        item = stack.pop()
        if isinstance(item, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        total += metrics._decisions(item)
        if not isinstance(item, ast.Assert):
            stack.extend(ast.iter_child_nodes(item))
    deepest = 0
    pending: list[tuple[ast.AST, int]] = [(item, 0) for item in node.body]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if isinstance(item, metrics._BLOCK_TYPES):
            deepest = max(deepest, depth + 1)
            for child in ast.iter_child_nodes(item):
                elif_ = (
                    isinstance(item, ast.If)
                    and isinstance(child, ast.If)
                    and item.orelse == [child]
                    and child.col_offset == item.col_offset
                )
                pending.append((child, depth if elif_ else depth + 1))
        else:
            pending.extend((child, depth) for child in ast.iter_child_nodes(item))
    return total, deepest


def test_one_walk_measures_what_two_walks_did() -> None:
    """function_metrics() takes the complexity and the nesting from one walk; for every function
    of the fixtures and of the engine's code they are those of the two walks it replaces, asserts
    holding blocks of lambdas and comprehensions included."""
    paths = [*sorted(FIXTURES.rglob("*.py")), *sorted(Path(metrics.__file__).parent.glob("*.py"))]
    texts = [path.read_text(encoding="utf-8") for path in paths]
    texts.append("def f(a):\n    assert all(x for x in a if x), [y for y in a if y]\n")
    measured = 0
    for text in texts:
        try:
            tree = ast.parse(text)
        except SyntaxError:
            continue  # syntax newer than the running Python
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                expected = _two_walks(node)
                assert (metrics.complexity(node), metrics.nesting(node)) == expected
                measured += 1
    assert measured > 1_000
