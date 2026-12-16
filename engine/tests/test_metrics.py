"""Metrics of functions and the parts of a class (P1-065, P1-088, ADR 013)."""

from __future__ import annotations

import ast
import io
import sys
import textwrap
import tokenize
from pathlib import Path
from typing import Final, cast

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


# Strings that span lines (a backslash continues a short one), comments and strings that hold
# each other's characters, empty and adjacent strings, escaped quotes and backslashes, lone line
# continuations, form feeds, and the line breaks CRLF and CR.
_SCANNED: Final = [
    'x = "abc\\\ndef"\ny = 1\n',
    'x = """abc\\\n"def"""\n# "\n',
    "# it's a \"comment\n'''x\n# not a comment\n\n'''\ny = 1  # '\n",
    'f\'{x["a"]}\'\nf"""\n{x}\n"""\n',
    'x = """"""\ny = ""\nz = "" ""\nw = """a""" """\n\nb"""\n',
    "x = 1 + \\\n    \\\n    2\n\\\ny = 3\n",
    "\x0c\nx = 1\n\x0c# c\ny = 2\n",
    'x = """a\r\n\r\nb"""\r\n# c\r\ny = 1\r\n',
    'x = """a\r\rb"""\r# c\ry = 1\r',
    'x = """a\n\nb"""',
    "x = rb'\\''\ny = br'''a\\'''' + b\"\"\"\n\"\"\"\n",
    'x = ("a"\n     # c "\n     "b"\n     """c\n"""\n     \'d\')\n',
    'def f():\n    """Doc.\n\n    # not a comment\n    """\n    return """\n"""\n',
    "x = '\\\\'\ny = \"\\\\\\\"\"\nz = '''\\''''\n",
    "x = '#'\ny = \"#\" # 'c'\n# '''\nz = 1\n",
]
# Texts that parse although tokenize stops in them with an IndentationError before 3.12: a line
# that holds only a line continuation, before a comment line, a blank line or another such line,
# at blanks that match no block (which may start with a form feed or a tab) or in column 0, from
# where a later line indents again to a block that tokenize then no longer knows.
_LONE_CONTINUATIONS: Final = [
    (
        "class Account:\n"
        "    def deposit(self, amount):\n"
        '        """Add money.\n'
        "\n"
        "        # not a comment\n"
        '        """\n'
        "        if amount > 0:\n"
        "            # a comment that ends with a comma,\n"
        "    \\\n"
        "            # and goes on\n"
        "            self.balance = amount\n"
        "\n"
        "        return self.balance\n"
    ),
    "if x:\n    a = 1\n  \\\n\n    b = 2\n",
    "if x:\n    a = 1\n  \\\n      \n    b = 2\n",
    "if x:\n    a = 1\n\x0c  \\\n        \\\n# c\n    b = 2\n",
    "if x:\n    a = 1\n\x0c  \\\n# c\n    b = 2\n",
    "if x:\n            a = 1\n\t\\\n# c\n            b = 2\n",
    "if x:\n    if y:\n        a = 1\n\\\n# c\n        b = 2\n    c = 3\n",
]


@pytest.mark.skipif(sys.version_info >= (3, 12), reason="tokenize runs in C from Python 3.12 on")
def test_a_parsed_text_is_scanned_for_the_lines_that_tokenize_finds() -> None:
    """Before Python 3.12, code_lines() scans the strings and comments of a text that parses
    rather than tokenizing it: the same lines, on these cases, the fixtures and the engine's
    code (and on 3,139 files of Python 3.10's library and the packages beside it when it was
    written). A string that does not end, which a text that parses never has, is tokenized, and
    so is a text with a line that holds only a line continuation: tokenize may stop in it with
    an IndentationError, and code_lines() then takes the lines of its heuristic, as before."""
    engine = Path(metrics.__file__).parents[1]
    paths = [*sorted(FIXTURES.rglob("*.py")), *sorted(engine.rglob("*.py"))]
    texts = [
        *_SCANNED,
        *_LONE_CONTINUATIONS,
        *(path.read_bytes().decode("utf-8") for path in paths),
    ]
    scanned = 0
    for text in texts:
        try:
            ast.parse(text)
        except (SyntaxError, ValueError):
            continue  # syntax newer than the running Python, or a fixture of bad input
        lines = LineIndex(text)
        assert metrics.code_lines(lines, parsed=True) == metrics.code_lines(lines), text[:200]
        scanned += 1
    assert scanned > 100
    for text in _LONE_CONTINUATIONS:
        ast.parse(text)
        with pytest.raises(IndentationError):
            list(tokenize.generate_tokens(io.StringIO(text).readline))
        assert metrics._scanned_code_lines(LineIndex(text)) is None
    broken = LineIndex('x = """a\n\n')
    assert metrics._scanned_code_lines(broken) is None
    assert metrics.code_lines(broken, parsed=True) == metrics.code_lines(broken)


@pytest.mark.skipif(sys.version_info >= (3, 12), reason="tokenize runs in C from Python 3.12 on")
def test_a_parsed_text_is_not_tokenized_before_python_3_12(monkeypatch: pytest.MonkeyPatch) -> None:
    """The scan replaces tokenize for a text that parses, so code_lines() finds its lines with
    tokenize refused; a text with a lone line continuation still goes to tokenize."""
    texts = [text for text in _SCANNED if metrics._LONE_CONTINUATION.search(text) is None]
    assert len(texts) == len(_SCANNED) - 1
    expected = [metrics.code_lines(LineIndex(text)) for text in texts]

    def refused(*_: object) -> None:
        raise AssertionError("tokenized")

    monkeypatch.setattr(tokenize, "generate_tokens", refused)
    for text, lines in zip(texts, expected, strict=True):
        assert metrics.code_lines(LineIndex(text), parsed=True) == lines, text
    for text in [*_LONE_CONTINUATIONS, *(case for case in _SCANNED if case not in texts)]:
        with pytest.raises(AssertionError, match="tokenized"):
            metrics.code_lines(LineIndex(text), parsed=True)


@pytest.mark.skipif(sys.version_info < (3, 12), reason="f-strings span lines from Python 3.12 on")
def test_a_parsed_text_is_tokenized_from_python_3_12_on() -> None:
    """From Python 3.12 on an f-string's replacement field may hold comments and line breaks
    (PEP 701), which the scan would count as lines of a string: code_lines() tokenizes every
    text there."""
    text = 'x = f"{\n# only a comment\na}"\ny = 1\n'
    ast.parse(text)
    lines = LineIndex(text)
    assert metrics._scanned_code_lines(lines) == frozenset({0, 1, 2, 3})
    assert metrics.code_lines(lines, parsed=True) == metrics.code_lines(lines) == {0, 2, 3}
