"""Syntax newer than the running Python becomes newer-syntax, everything else syntax-error
(spec 5.2, P1-026).

The fixtures in tests/fixtures/python/syntax/ use one feature each. Below its version a fixture
gives newer-syntax at the construct; from its version on the same file parses. CI runs this on
3.10, where every feature is newer, and on 3.15, where every fixture except the genuine errors
parses.
"""

from __future__ import annotations

import ast
import platform
import sys
import time
import tokenize
import warnings
from pathlib import Path
from typing import Any, cast, get_args

import pytest
import support

from hearback_engine.graph import NewerSyntaxFeature
from hearback_engine.python_analysis import fstrings, source, syntax
from hearback_engine.python_analysis.syntax import Feature

FIXTURES = support.ENGINE_DIR / "tests" / "fixtures" / "python" / "syntax"
RUNNING = sys.version_info[:2]

# Fixture -> its feature and where the construct starts (zero-based line, UTF-16 column).
NEWER: dict[str, tuple[Feature, tuple[int, int]]] = {
    "except_star.py": (syntax.EXCEPT_STAR, (7, 4)),
    "star_subscript.py": (syntax.VARIADIC_GENERICS, (7, 20)),
    "star_annotation.py": (syntax.VARIADIC_GENERICS, (7, 16)),
    "type_alias.py": (syntax.TYPE_ALIASES, (4, 0)),
    "generic_function.py": (syntax.TYPE_PARAMETERS, (3, 0)),
    "generic_class.py": (syntax.TYPE_PARAMETERS, (3, 0)),
    "fstring_quote_in_subscript.py": (syntax.FSTRINGS, (4, 25)),
    "fstring_quote_in_call.py": (syntax.FSTRINGS, (4, 31)),
    "fstring_backslash.py": (syntax.FSTRINGS, (4, 15)),
    "fstring_comment.py": (syntax.FSTRINGS, (5, 21)),
    "fstring_multiline.py": (syntax.FSTRINGS, (4, 21)),
    "fstring_nesting.py": (syntax.FSTRINGS, (2, 12)),
    "type_param_default.py": (syntax.TYPE_PARAMETER_DEFAULTS, (3, 0)),
    "except_without_parens.py": (syntax.EXCEPT_WITHOUT_PARENTHESES, (6, 4)),
    "template_string.py": (syntax.TEMPLATE_STRINGS, (4, 11)),
    "lazy_import.py": (syntax.LAZY_IMPORTS, (2, 0)),
    "comprehension_unpacking.py": (syntax.COMPREHENSION_UNPACKING, (4, 12)),
}
# Genuine errors on every version, with the line CPython reports.
ERRORS = {
    "error_missing_colon.py": 3,
    "error_unclosed_field.py": 3,
    "error_except_as.py": 6,
    "error_unclosed_bracket.py": 2,
    "error_lazy_future.py": 2,
}
VALID = ["soft_keywords.py"]


def parse_fixture(name: str) -> source.ParsedSource:
    path = FIXTURES / name
    return source.parse(str(path), path.read_text(encoding="utf-8"))


def only_diagnostic(parsed: source.ParsedSource) -> support.JsonObject:
    """The one diagnostic of a parse, as plain JSON (its args are a union of TypedDicts)."""
    [diagnostic] = parsed.diagnostics()
    return cast("support.JsonObject", diagnostic)


def test_every_fixture_is_listed_and_lf_only() -> None:
    names = {path.name for path in FIXTURES.glob("*.py")}
    assert names == set(NEWER) | set(ERRORS) | set(VALID)
    for name in names:
        assert b"\r" not in (FIXTURES / name).read_bytes(), name


def test_the_feature_table() -> None:
    versions = [feature.version for feature in syntax.FEATURES]
    assert versions == sorted(versions)
    assert {feature.version for feature in syntax.FEATURES} == {
        (3, 11),
        (3, 12),
        (3, 13),
        (3, 14),
        (3, 15),
    }
    assert syntax.EXCEPT_STAR.required == "3.11"
    assert all(f"(PEP {feature.pep})" in feature.name for feature in syntax.FEATURES)


def test_the_feature_codes_are_the_schema_enum(graph_schema: dict[str, Any]) -> None:
    """NewerSyntaxArgs.feature: the codes of NewerSyntaxFeature, in its order, which the host's and
    the webview's tables localize (D24, ADR 013); adding one needs the schema and both tables."""
    codes = [feature.code for feature in syntax.FEATURES]
    assert codes == graph_schema["$defs"]["NewerSyntaxFeature"]["enum"]
    assert codes == list(get_args(NewerSyntaxFeature))


def test_the_feature_names_are_the_english_texts() -> None:
    """The English names, only for Diagnostic.message; the host's table has the same texts."""
    assert [feature.name for feature in syntax.FEATURES] == [
        "except* (PEP 654)",
        "variadic generics (PEP 646)",
        "type aliases (PEP 695)",
        "type parameters (PEP 695)",
        "f-strings (PEP 701)",
        "type parameter defaults (PEP 696)",
        "except without parentheses (PEP 758)",
        "template strings (PEP 750)",
        "lazy imports (PEP 810)",
        "unpacking in comprehensions (PEP 798)",
    ]
    assert len({feature.name for feature in syntax.FEATURES}) == len(syntax.FEATURES)


@pytest.mark.parametrize("name", NEWER)
def test_newer_syntax_fixtures(name: str, graph_schema: dict[str, Any]) -> None:
    feature, (line, character) = NEWER[name]
    parsed = parse_fixture(name)
    if feature.version <= RUNNING:
        assert parsed.tree is not None, parsed.diagnostics()
        assert parsed.diagnostics() == []
        return
    assert parsed.tree is None
    diagnostic = only_diagnostic(parsed)
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic["code"] == "newer-syntax"
    assert diagnostic["args"] == {
        "feature": feature.code,
        "requiredVersion": feature.required,
        "runningVersion": platform.python_version(),
    }
    assert diagnostic["range"]["file"] == str(FIXTURES / name)
    assert diagnostic["range"]["start"] == {"line": line, "character": character}
    assert feature.name in diagnostic["message"]


@pytest.mark.skipif(RUNNING >= (3, 11), reason="these features parse from Python 3.11 on")
@pytest.mark.parametrize("name", ["except_star.py", "star_subscript.py", "star_annotation.py"])
def test_python_3_11_features_on_3_10(name: str) -> None:
    diagnostic = only_diagnostic(parse_fixture(name))
    assert diagnostic["code"] == "newer-syntax"
    assert diagnostic["args"]["requiredVersion"] == "3.11"


@pytest.mark.skipif(RUNNING >= (3, 12), reason="these features parse from Python 3.12 on")
@pytest.mark.parametrize(
    "name",
    [name for name, (feature, _) in NEWER.items() if feature.version == (3, 12)],
)
def test_type_aliases_pep_695_and_pep_701_below_3_12(name: str) -> None:
    diagnostic = only_diagnostic(parse_fixture(name))
    assert diagnostic["code"] == "newer-syntax"
    assert diagnostic["args"]["requiredVersion"] == "3.12"


# What Python 3.10 and 3.11 report for each PEP 701 fixture (the same on both). Only these
# messages start the PEP 701 check, so if a patch release changed one, its fixture would turn
# into a plain syntax error without any other test noticing on the two CI versions.
PEP_701_MESSAGES = {
    "fstring_backslash.py": "f-string expression part cannot include a backslash",
    "fstring_comment.py": "f-string expression part cannot include '#'",
    "fstring_multiline.py": "unterminated string literal (detected at line 5)",
    "fstring_nesting.py": "f-string: expecting '}'",
    "fstring_quote_in_call.py": "f-string: unmatched '('",
    "fstring_quote_in_subscript.py": "f-string: unmatched '['",
}


def test_every_pep_701_fixture_has_its_message() -> None:
    assert set(PEP_701_MESSAGES) == {
        name for name, (feature, _) in NEWER.items() if feature is syntax.FSTRINGS
    }


@pytest.mark.skipif(RUNNING >= (3, 12), reason="Python 3.12 parses PEP 701 f-strings")
@pytest.mark.parametrize("name", sorted(PEP_701_MESSAGES))
def test_the_messages_that_start_the_pep_701_check(name: str) -> None:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with pytest.raises(SyntaxError) as raised:
            ast.parse((FIXTURES / name).read_text(encoding="utf-8"))
    assert raised.value.msg == PEP_701_MESSAGES[name]
    assert fstrings.triggered(raised.value.msg)
    problem = parse_fixture(name).problem
    assert isinstance(problem, source.SyntaxProblem)
    assert (problem.detail, problem.feature) == (PEP_701_MESSAGES[name], syntax.FSTRINGS)


@pytest.mark.skipif(RUNNING >= (3, 14), reason="these features parse from Python 3.14 on")
@pytest.mark.parametrize("name", ["except_without_parens.py", "template_string.py"])
def test_python_3_14_features_below_3_14(name: str) -> None:
    diagnostic = only_diagnostic(parse_fixture(name))
    assert diagnostic["code"] == "newer-syntax"
    assert diagnostic["args"]["requiredVersion"] == "3.14"


@pytest.mark.parametrize("name", ERRORS)
def test_genuine_errors_stay_syntax_errors(name: str, graph_schema: dict[str, Any]) -> None:
    parsed = parse_fixture(name)
    assert parsed.tree is None
    diagnostic = only_diagnostic(parsed)
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic["code"] == "syntax-error"
    assert diagnostic["range"]["start"]["line"] == ERRORS[name]
    assert diagnostic["args"]["detail"]
    assert diagnostic["message"] == f"Syntax error: {diagnostic['args']['detail']}"


@pytest.mark.parametrize("name", VALID)
def test_soft_keywords_stay_names(name: str) -> None:
    parsed = parse_fixture(name)
    assert parsed.tree is not None
    assert parsed.diagnostics() == []


# --- Token markers (independent of the running version) ---------------------------------------


def features(text: str) -> list[str]:
    return [marker.feature.code for marker in syntax.scan_markers(text)]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("try:\n    pass\nexcept* E:\n    pass\n", [syntax.EXCEPT_STAR]),
        ("except* A, B:\n", [syntax.EXCEPT_STAR, syntax.EXCEPT_WITHOUT_PARENTHESES]),
        ("except A, B:\n", [syntax.EXCEPT_WITHOUT_PARENTHESES]),
        ("except (A, B):\n", []),
        ("except A, B as e:\n", []),
        ("except f(a, b):\n", []),
        ("x = a[*b]\n", [syntax.VARIADIC_GENERICS]),
        ("x = a[1, *b]\n", [syntax.VARIADIC_GENERICS]),
        ("x = tuple[int, *Ts]\n", [syntax.VARIADIC_GENERICS]),
        ("x = [*a, *b]\n", []),
        ("x = a[f(*b)]\n", []),
        ("x = a[b * c]\n", []),
        ("for x in [*a]:\n", []),
        ("def f(*args: *Ts): pass\n", [syntax.VARIADIC_GENERICS]),
        ("lambda *args: *x\n", []),
        ("def f(a=(1, 2), *args: *Ts): pass\n", [syntax.VARIADIC_GENERICS]),
        ("f(*args: *x)\n", []),
        ("x = 1\n*args: *Ts\n", []),
        ("def f[T\n", [syntax.TYPE_PARAMETERS]),
        ("type X = int\n", [syntax.TYPE_ALIASES]),
        ("type X[T] = list[T]\n", [syntax.TYPE_ALIASES]),
        ("type X[T = int] = list[T]\n", [syntax.TYPE_ALIASES, syntax.TYPE_PARAMETER_DEFAULTS]),
        ("x = 1; type X = int\n", [syntax.TYPE_ALIASES]),
        ("if a: type X = int\n", [syntax.TYPE_ALIASES]),
        ("type = 3\n", []),
        ("type(x)\n", []),
        ("x = type X\n", []),
        ("def f[T](x: T): pass\n", [syntax.TYPE_PARAMETERS]),
        ("async def f[T](): pass\n", [syntax.TYPE_PARAMETERS]),
        ("class C[T]: pass\n", [syntax.TYPE_PARAMETERS]),
        (
            "class C[T: (int, str) = int]: pass\n",
            [syntax.TYPE_PARAMETERS, syntax.TYPE_PARAMETER_DEFAULTS],
        ),
        ("def f[T](x=1): pass\n", [syntax.TYPE_PARAMETERS]),
        ("def f(x=a[1]): pass\n", []),
        ("lazy import json\n", [syntax.LAZY_IMPORTS]),
        ("lazy from os import path\n", [syntax.LAZY_IMPORTS]),
        ("def f():\n    lazy import json\n", [syntax.LAZY_IMPORTS]),
        ("lazy from __future__ import annotations\n", []),
        ("lazy = 1\nlazy(2)\n", []),
        ("x = lazy import\n", []),
    ],
)
def test_markers(text: str, expected: list[Feature]) -> None:
    assert features(text) == [feature.code for feature in expected]


@pytest.mark.skipif(RUNNING >= (3, 14), reason="3.14 tokenizes t-strings as such")
@pytest.mark.parametrize(
    ("text", "found"),
    [
        ("x = t'Hello {name}'\n", True),
        ("x = rt'{a}'\n", True),
        ('x = Tr"""{a}"""\n', True),
        ("x = t 'a'\n", False),
        ("x = f(t)'a'\n", False),
    ],
)
def test_template_string_markers(text: str, found: bool) -> None:
    assert features(text) == ([syntax.TEMPLATE_STRINGS.code] if found else [])


def test_markers_have_tokenize_positions() -> None:
    [marker] = syntax.scan_markers("x = 1\ntry:\n    pass\nexcept* E:\n    pass\n")
    assert (marker.line, marker.column, marker.end_line, marker.end_column) == (4, 0, 4, 7)


def test_marker_scan_is_lenient_and_bounded() -> None:
    # A tokenizer error later in the file keeps the markers before it.
    assert features("type X = int\nx = 'unterminated\n") == [syntax.TYPE_ALIASES.code]
    assert features("if a:\n        x\n    type X = int\n") == []
    # Only the lines up to the failing one are read.
    text = "x = 1\ntype X = int\n"
    assert syntax.scan_markers(text, last_line=1) == []
    assert len(syntax.scan_markers(text, last_line=2)) == 1


# The subscript's logical line starts on line 2, its starred item is on line 4.
SPLIT_SUBSCRIPT = "type X = int\nx = a[\n    1,\n    *b\n]\ny = 2\n"


def test_the_rules_look_only_at_logical_lines_that_reach_the_first_line() -> None:
    assert features(SPLIT_SUBSCRIPT) == [syntax.TYPE_ALIASES.code, syntax.VARIADIC_GENERICS.code]
    found = syntax.scan_markers(SPLIT_SUBSCRIPT, first_line=4)
    assert [(m.feature, m.line) for m in found] == [(syntax.VARIADIC_GENERICS, 4)]
    assert syntax.scan_markers(SPLIT_SUBSCRIPT, first_line=6) == []


def test_detect_finds_a_marker_whose_logical_line_starts_earlier() -> None:
    found = syntax.detect(SPLIT_SUBSCRIPT, error("invalid syntax", 4, 5, 4, 6), running=(3, 10))
    assert found is not None
    assert (found.feature, found.line) == (syntax.VARIADIC_GENERICS, 4)


def broken_handlers(functions: int) -> str:
    """A file with a try statement every 6 lines and a syntax error at its end."""
    block = "def f{i}(x):\n    try:\n        return g(x)\n    except ValueError:\n        return None\n\n"
    return "".join(block.format(i=i) for i in range(functions)) + "def broken(:\n    pass\n"


@pytest.mark.perf
def test_the_marker_scan_of_a_large_broken_file_is_linear() -> None:
    """Four times the text takes about four times as long; copying the remaining tokens for each
    except clause took 16 times as long (338 KiB: 1.85 s against 0.12 s for a valid parse)."""

    def seconds(text: str) -> float:
        best = float("inf")
        for _ in range(3):
            started = time.perf_counter()
            parsed = source.parse("/w/a.py", text)
            best = min(best, time.perf_counter() - started)
            assert only_diagnostic(parsed)["code"] == "syntax-error"
        return best

    small, large = seconds(broken_handlers(2_000)), seconds(broken_handlers(8_000))
    assert large < 8 * small, (small, large)


# --- detect() with a given error, independent of the running version ---------------------------


def error(message: str, line: int, offset: int, end_line: int, end_offset: int) -> SyntaxError:
    return SyntaxError(message, ("<unknown>", line, offset, "", end_line, end_offset))


def test_detect_uses_the_failing_line_or_the_line_before() -> None:
    text = "x = 1\ntype X = int\ny = 2\n"
    found = syntax.detect(text, error("invalid syntax", 2, 6, 2, 7), running=(3, 10))
    assert found is not None
    assert found.feature is syntax.TYPE_ALIASES
    assert syntax.detect(text, error("invalid syntax", 3, 1, 3, 2), running=(3, 10)) is not None
    assert syntax.detect(text, error("invalid syntax", 1, 1, 1, 2), running=(3, 10)) is None
    assert syntax.detect(text, error("invalid syntax", 2, 6, 2, 7), running=(3, 12)) is None


def test_detect_reports_the_newest_feature_of_a_line() -> None:
    found = syntax.detect("def f[T = int](): pass\n", error("x", 1, 6, 1, 7), running=(3, 10))
    assert found is not None
    assert found.feature is syntax.TYPE_PARAMETER_DEFAULTS
    found = syntax.detect("def f[T = int](): pass\n", error("x", 1, 6, 1, 7), running=(3, 12))
    assert found is not None
    assert found.feature is syntax.TYPE_PARAMETER_DEFAULTS


def test_detect_by_message() -> None:
    text = "x = [*a for a in b]\n"
    message = "iterable unpacking cannot be used in comprehension"
    found = syntax.detect(text, error(message, 1, 6, 1, 8), running=(3, 14))
    assert found == syntax.Marker(syntax.COMPREHENSION_UNPACKING, 1, 5, 1, 7)
    assert syntax.detect(text, error(message, 1, 6, 1, 8), running=(3, 15)) is None


def test_detect_pep_701_only_below_3_12() -> None:
    text = 'x = 1\ny = f"{d["k"]}"\n'
    message = "f-string: unmatched '['"
    found = syntax.detect(text, error(message, 2, 11, 2, 12), running=(3, 11))
    assert found == syntax.Marker(syntax.FSTRINGS, 2, 9, 2, 10)
    assert syntax.detect(text, error(message, 2, 11, 2, 12), running=(3, 12)) is None
    # Another message does not start the re-lexing.
    assert syntax.detect(text, error("invalid syntax", 2, 11, 2, 12), running=(3, 11)) is None
    # A form in a literal after the failing line cannot explain the error.
    assert syntax.detect(text, error(message, 1, 1, 1, 2), running=(3, 11)) is None


def test_detect_needs_a_place() -> None:
    no_place = SyntaxError("source code string cannot contain null bytes")
    assert syntax.detect("type X = int\n", no_place, running=(3, 10)) is None


def test_detect_never_raises(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def broken(text: str, error: SyntaxError, running: tuple[int, int]) -> None:
        raise IndexError("a bug in the detection")

    monkeypatch.setattr(syntax, "_detect", broken)
    assert syntax.detect("type X = int\n", error("invalid syntax", 1, 6, 1, 7)) is None
    assert "newer syntax failed" in caplog.text


def test_tokenizer_errors_are_swallowed(monkeypatch: pytest.MonkeyPatch) -> None:
    def failing(readline: Any) -> Any:
        raise tokenize.TokenError("EOF in multi-line statement", (1, 0))

    monkeypatch.setattr(tokenize, "generate_tokens", failing)
    assert syntax.scan_markers("type X = int\n") == []


def test_fixture_folder_is_not_collected(pytestconfig: pytest.Config) -> None:
    """pytest must never import the fixtures (some are not valid on this Python) or run a
    conftest.py among them."""
    assert {"fixtures", "snapshots"} <= set(pytestconfig.getini("norecursedirs"))
    assert Path(FIXTURES).is_dir()
