"""parse() never raises for bad input: problems become diagnostics with a range (P1-025)."""

from __future__ import annotations

import ast
import builtins
import hashlib
import random
import subprocess
import sys
import threading
from typing import Any, cast

import pytest
import support

from hearback_engine.python_analysis import source, syntax
from hearback_engine.python_analysis.positions import BOM
from hearback_engine.workspace import FileProblem

FILE = "/w/shop/orders.py"


def only_diagnostic(parsed: source.ParsedSource, **kwargs: Any) -> support.JsonObject:
    [diagnostic] = parsed.diagnostics(**kwargs)
    return cast("support.JsonObject", diagnostic)


def test_a_valid_file() -> None:
    parsed = source.parse(FILE, "class Order:\n    total = 0\n")
    assert isinstance(parsed.tree, ast.Module)
    assert parsed.problem is None
    assert parsed.diagnostics() == []
    assert parsed.file == FILE
    assert parsed.digest == hashlib.sha256(b"class Order:\n    total = 0\n").hexdigest()
    assert parsed.lines.line(1) == "    total = 0"


def test_a_syntax_error_has_a_range(graph_schema: dict[str, Any]) -> None:
    parsed = source.parse(FILE, "x = 1\n\ndef place(order)\n    return order\n")
    assert parsed.tree is None
    diagnostic = only_diagnostic(parsed)
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic == {
        "severity": "error",
        "code": "syntax-error",
        "message": "Syntax error: expected ':'",
        "args": {"detail": "expected ':'"},
        "range": {
            "file": FILE,
            "start": {"line": 2, "character": 16},
            "end": {"line": 2, "character": 16},
        },
    }


def test_syntax_error_columns_are_utf16() -> None:
    diagnostic = only_diagnostic(source.parse(FILE, 's = "Größe 😀"; y = = 2\n'))
    # CPython reports the second '=' at code point 19; in UTF-16 units that is 20.
    assert diagnostic["range"]["start"] == {"line": 0, "character": 20}


@pytest.mark.parametrize("separator", ["\r\n", "\r"])
def test_syntax_errors_in_crlf_and_cr_sources(separator: str) -> None:
    """Built from an LF source here, because .gitattributes keeps every file LF."""
    text = "x = 1\n\ndef place(order)\n    return order\n".replace("\n", separator)
    assert "\r" in text
    diagnostic = only_diagnostic(source.parse(FILE, text))
    assert diagnostic["range"]["start"] == {"line": 2, "character": 16}


# Errors in the expression of a replacement field, with the range that Python 3.12 and later
# report. 3.10 and 3.11 count those columns from the field; the parse moves them to the same place.
FIELD_ERRORS = {
    "after non-ASCII text": ('s = "😀"; y = f"{a b}"\n', (0, 17), (0, 20)),
    "in a later field": ('x = 1; y = f"{c} and {a b}"\n', (0, 22), (0, 25)),
    "in a later f-string": ('x = f"{c}"; y = f"{a b}"\n', (0, 19), (0, 22)),
    "in a call": ('x = 1; y = f"{g(a b)}"\n', (0, 16), (0, 19)),
    "after blanks": ('x = 1; y = f"{ a b }"\n', (0, 15), (0, 18)),
    "in a format spec": ('x = 1; y = f"{v:{a b}}"\n', (0, 17), (0, 20)),
    "in a triple-quoted f-string": ('x = 1\ny = f"""\nabc {a b}\n"""\n', (2, 5), (2, 8)),
}


@pytest.mark.parametrize(("text", "start", "end"), FIELD_ERRORS.values(), ids=FIELD_ERRORS)
def test_errors_in_a_replacement_field_point_into_the_field(
    text: str, start: tuple[int, int], end: tuple[int, int]
) -> None:
    for variant in (text, text.replace("\n", "\r\n")):
        where = only_diagnostic(source.parse(FILE, variant))["range"]
        assert (where["start"]["line"], where["start"]["character"]) == start, variant
        assert (where["end"]["line"], where["end"]["character"]) == end, variant


@pytest.mark.skipif(sys.version_info >= (3, 12), reason="3.12 reports the columns in the file")
def test_errors_on_further_lines_of_a_field_point_at_their_line() -> None:
    """3.10 and 3.11 shift the columns there by an amount the error does not tell."""
    text = 'y = f"""abc\n   {\n  b c}"""\n'
    where = only_diagnostic(source.parse(FILE, text))["range"]
    assert where["start"] == where["end"] == {"line": 2, "character": 0}


def test_a_base_version_reports_base_syntax_error(graph_schema: dict[str, Any]) -> None:
    parsed = source.parse(FILE, "def f(:\n    pass\n")
    diagnostic = only_diagnostic(parsed, revision="3f2c1d9e")
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic["code"] == "base-syntax-error"
    assert diagnostic["message"].startswith("Syntax error in the base version: ")
    assert diagnostic["range"]["revision"] == "3f2c1d9e"
    assert only_diagnostic(parsed)["code"] == "syntax-error"


def test_newer_syntax_in_a_base_version_keeps_its_code() -> None:
    parsed = source.parse(FILE, "x = 1\n")
    problem = source.SyntaxProblem("invalid syntax", (0, 0), (0, 4), syntax.LAZY_IMPORTS)
    ghost = source.ParsedSource(FILE, "x\n", parsed.lines, None, "", problem)
    diagnostic = only_diagnostic(ghost, revision="3f2c1d9e")
    assert diagnostic["code"] == "newer-syntax"
    assert diagnostic["range"]["revision"] == "3f2c1d9e"


def test_a_byte_order_mark_is_stripped() -> None:
    parsed = source.parse(FILE, BOM + "größe = 1\nx = = 2\n")
    assert parsed.text == "größe = 1\nx = = 2\n"
    assert parsed.digest == source.text_digest(parsed.text)
    assert only_diagnostic(parsed)["range"]["start"] == {"line": 1, "character": 4}


@pytest.mark.parametrize("text", ["x = 1\ny = 'a\0b'\n", "x = 1\0\n"])
def test_a_nul_character(text: str) -> None:
    """3.10 raises ValueError, 3.11 and later a SyntaxError without a position."""
    diagnostic = only_diagnostic(source.parse(FILE, text))
    assert diagnostic["code"] == "syntax-error"
    assert "null bytes" in diagnostic["args"]["detail"]
    offset = text.index("\0")
    line = text.count("\n", 0, offset)
    character = offset - (text.rfind("\n", 0, offset) + 1)
    assert diagnostic["range"]["start"] == {"line": line, "character": character}


def test_a_lone_surrogate() -> None:
    diagnostic = only_diagnostic(source.parse(FILE, "x = 1\ny = '\ud800'\n"))
    assert diagnostic["code"] == "syntax-error"
    assert diagnostic["range"]["start"] == {"line": 1, "character": 5}
    assert source.text_digest("\ud800")  # hashable despite having no UTF-8 form


def test_a_file_too_deep_for_the_parser() -> None:
    diagnostic = only_diagnostic(source.parse(FILE, "x = " + "-" * 200_000 + "1\n"))
    assert diagnostic["code"] == "syntax-error"
    assert diagnostic["args"]["detail"]
    assert diagnostic["range"]["start"] == {"line": 0, "character": 0}


@pytest.mark.parametrize(
    "chain",
    ["+".join(["a"] * 150_000), "a" + ".b" * 200_000, "a" + "()" * 200_000, "a" + "[0]" * 200_000],
    ids=["operators", "attributes", "calls", "subscripts"],
)
def test_a_long_chain_never_kills_the_process(chain: str) -> None:
    """3.10 and 3.11 overflowed the C stack here; they now parse on a thread with a deep stack,
    and 3.12 and later report the depth as a syntax error. Run in a subprocess, which a crash
    would kill instead of pytest."""
    code = (
        "import sys; sys.path[0:0] = [sys.argv[1]];"
        "from hearback_engine.python_analysis import source;"
        "parsed = source.parse('/w/big.py', 'x = ' + sys.stdin.read() + chr(10));"
        "print('tree' if parsed.tree is not None else parsed.diagnostics()[0]['code'])"
    )
    result = subprocess.run(
        [*support.isolated_python(code), str(support.ENGINE_DIR)],
        input=chain,
        capture_output=True,
        check=False,
        text=True,
        env=support.sanitized_env(),
        timeout=120,
    )
    assert result.returncode == 0, result.stderr
    expected = {"tree"} if sys.version_info < (3, 12) else {"tree", "syntax-error"}
    assert result.stdout.strip() in expected


def test_the_parse_thread_hands_back_errors() -> None:
    if not source._PARSE_IN_THREAD:
        pytest.skip("Python 3.12 and later parse on the calling thread")
    with pytest.raises(SyntaxError):
        source._ast_parse("x = (\n")
    assert isinstance(source._ast_parse("x = 1\n"), ast.Module)


def test_the_platform_accepts_the_parse_stack() -> None:
    """A refused size would parse deep files on the main thread's stack; Windows refuses 256 MiB."""
    if not source._PARSE_IN_THREAD:
        pytest.skip("Python 3.12 and later parse on the calling thread")
    previous = threading.stack_size(source._PARSE_STACK_BYTES)
    assert threading.stack_size(previous) == source._PARSE_STACK_BYTES


@pytest.mark.parametrize(
    "failure",
    [RecursionError("maximum recursion depth exceeded"), MemoryError(), SystemError("bug")],
)
def test_parser_failures_become_syntax_errors(
    monkeypatch: pytest.MonkeyPatch, failure: BaseException
) -> None:
    def failing(*args: object, **kwargs: object) -> ast.Module:
        raise failure

    monkeypatch.setattr(ast, "parse", failing)
    diagnostic = only_diagnostic(source.parse(FILE, "x = 1\n"))
    assert diagnostic["code"] == "syntax-error"
    assert diagnostic["args"]["detail"]


def test_positions_without_an_end_or_before_the_start() -> None:
    # TabError reports end_offset 0, before its offset.
    text = "if x:\n\ty = 1\n        z = 2\n"
    diagnostic = only_diagnostic(source.parse(FILE, text))
    assert diagnostic["range"]["start"] == diagnostic["range"]["end"]
    # The integer digit limit reports offset 0.
    diagnostic = only_diagnostic(source.parse(FILE, "x = 1" + "0" * 5000 + "\n"))
    assert diagnostic["range"]["start"] == {"line": 0, "character": 0}


def test_warnings_stay_inside(recwarn: pytest.WarningsRecorder) -> None:
    """Invalid escapes warn while parsing; the warnings must neither escape nor fail."""
    parsed = source.parse(FILE, "pattern = '\\d+'\nif x is 1:\n    pass\n")
    assert parsed.tree is not None
    assert len(recwarn) == 0


def test_parse_builds_trees_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """compile() runs only as ast.parse()'s PyCF_ONLY_AST call, never to build code."""
    flags: list[int] = []
    original = builtins.compile

    def recording(*args: Any, **kwargs: Any) -> Any:
        flags.append(kwargs.get("flags", args[3] if len(args) > 3 else 0))
        return original(*args, **kwargs)

    monkeypatch.setattr(builtins, "compile", recording)
    source.parse(FILE, "def f():\n    return 1\n")
    source.parse(FILE, "def f(:\n")
    assert flags
    assert all(flag & ast.PyCF_ONLY_AST for flag in flags)


def test_unreadable_files() -> None:
    parsed = source.unreadable(FILE, FileProblem("file-unreadable", "notRegular"))
    assert (parsed.tree, parsed.text, parsed.digest) == (None, "", "")
    assert parsed.diagnostics() == [
        {
            "severity": "error",
            "code": "file-unreadable",
            "message": "The file cannot be read: it is not a regular file.",
            "args": {"reason": "notRegular"},
            "file": FILE,
        }
    ]


def test_diagnostics_are_fresh_copies() -> None:
    parsed = source.parse(FILE, "x = = 1\n")
    first = parsed.diagnostics()
    first[0]["nodeId"] = "py:shop.orders"
    first[0]["range"]["start"]["line"] = 99
    assert "nodeId" not in parsed.diagnostics()[0]
    assert only_diagnostic(parsed)["range"]["start"]["line"] == 0


PIECES = ["x", " ", "=", "(", ")", "[", "]", "{", "}", "'", '"', "'''", 'f"', "\\", "#", ":"]
PIECES += ["\n", "\r", "\r\n", "\t", "\0", "\ud800", "ä", "😀", "if", "def", "except*", "type"]
PIECES += ["lazy", "t'", "{x!r}", "1", "-", "*", "\x0c", BOM, "match", "case", "async"]


def test_random_input_never_raises(graph_schema: dict[str, Any]) -> None:
    rng = random.Random(25)  # noqa: S311 - reproducible test data, not secrets
    codes = set()
    for _ in range(2000):
        text = "".join(rng.choice(PIECES) for _ in range(rng.randint(0, 40)))
        parsed = source.parse(FILE, text)
        for diagnostic in parsed.diagnostics():
            support.assert_valid(graph_schema, "Diagnostic", diagnostic)
            codes.add(diagnostic["code"])
    assert "syntax-error" in codes
