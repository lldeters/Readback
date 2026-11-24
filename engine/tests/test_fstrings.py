"""The PEP 701 scanner re-lexes a file under Python 3.12's f-string rules (P1-026).

The scanner is pure Python and behaves alike on every version; test_syntax.py covers how the
parser uses it on 3.10 and 3.11.
"""

from __future__ import annotations

import ast
import warnings
from pathlib import Path

import pytest

from hearback_engine.python_analysis import fstrings
from hearback_engine.python_analysis.fstrings import MAX_NESTING, Pep701Use

# The 13 cases of the prototype (scratchpad/phase1-plan/plan-revise/fstring701.py) and the kind
# of the first PEP 701 form; None for a file without one, "invalid" for one that does not lex.
PROTOTYPE_CASES = {
    "nested same quotes in a subscript": ('x = f"{d["k"]}"\n', "quote"),
    "nested same quotes in a call": ('x = f"Hello {user.get("name")}!"\n', "quote"),
    "nested single quotes": ("x = f'{a['b']}'\n", "quote"),
    "backslash": ("x = f\"{'\\n'.join(xs)}\"\n", "backslash"),
    "comment": ('x = f"{a # c\n}"\n', "comment"),
    "multi-line field": ('x = f"{a +\n b}"\n', "line-break"),
    "triple nesting": ('x = f"{f"{f"{1}"}"}"\n', "quote"),
    "same quotes inside a triple-quoted f-string": ('x = f"""{d["k"]}"""\n', None),
    "an unclosed field": ('x = f"{a"\n', "invalid"),
    "a single '}'": ('x = f"a}"\n', "invalid"),
    "valid f-strings": (
        'x = f"{a!r:>{w}} {{lit}} {b:%Y-%m-%d}"\ny = rb"\\d" + f\'{d["k"]}\'\n',
        None,
    ),
    "a dict display in a field": ("x = f\"{ {'a': 1}['a'] }\"\n", None),
    "a comparison and a walrus": ('x = f"{a != b} {(y:=3)}"\n', None),
}

MORE_CASES = {
    "non-ASCII names": ('größe = 1\nx = f"{größe}"\n', None),
    "non-ASCII names with nested quotes": ('x = f"{größe["k"]}"\n', "quote"),
    "an enclosing quote inside a nested string": ('x = f"{\'say "hi"\'}"\n', "quote"),
    "a triple-quoted string spanning lines in a single-quoted field": (
        "x = f\"{'''a\nb'''}\"\n",
        "line-break",
    ),
    "a comment in a triple-quoted field": ("x = f'''{a # c\n}'''\n", "comment"),
    "a backslash continuation in a field": ('x = f"{a \\\n+ b}"\n', "backslash"),
    "a named escape": ('x = f"\\N{EM DASH} {y}"\n', None),
    "a backslash before a field": ('x = f"\\{6}"\n', None),
    "a raw f-string with \\N": ('x = rf"\\N{y}"\n', None),
    "an escaped quote": ('x = f"\\" {y}"\n', None),
    "a debug field with conversion and spec": ('x = f"{y=!r:>10}"\n', None),
    "nested fields in a spec": ('x = f"{y:{w}.{p}}"\n', None),
    "a triple-quoted spec over lines": ("x = f'''{y:\n}'''\n", None),
    "a single-quoted spec over lines (3.12 only, rejected again by 3.13)": (
        "x = f'{y:\n}'\n",
        "invalid",
    ),
    "the string ends inside a spec": ('x = f"{y:"}"\n', "invalid"),
    "an empty field": ('x = f"{}"\n', "invalid"),
    "an unmatched bracket": ('x = f"{a)}"\n', "invalid"),
    "mismatched brackets": ('x = f"{a(]}"\n', "invalid"),
    "a conversion without a name": ('x = f"{a!}"\n', "invalid"),
    "a conversion before something else": ('x = f"{a!r x}"\n', "invalid"),
    "a backslash at the end of a field": ('x = f"{a \\', "invalid"),
    "a comment that never ends the field": ('x = f"{a # c', "invalid"),
    "a named escape without its name": ('x = f"\\N"\n', "invalid"),
    "a string after elif": ('if a:\n    pass\nelif"x":\n    pass\n', None),
    "quotes and braces in comments": ('# it\'s "fine" {\nx = 1  # }\n', None),
    "a docstring with quotes and braces": ('"""It\'s a "doc" {with} braces."""\n', None),
    "a line continuation": ("x = 1 + \\\n    2\n", None),
    "a stray backslash": ("x = 1 \\ 2\n", "invalid"),
    "a comment at the end of the file": ("x = 1  # done", None),
    "bytes and raw prefixes": ("x = br'\\'' + Rb\"\\\"\" + u'x'\n", None),
    "an Fr prefix": ('x = Fr"{a}\\d"\n', None),
    "a continued literal": ('x = f"abc\\\ndef{y}"\n', None),
    "an unterminated string": ("x = 'abc\n", "invalid"),
    "a backslash at the end of the text": ("x = 'abc\\", "invalid"),
    "a field at the end of the text": ('x = f"{a', "invalid"),
    "a spec at the end of the text": ('x = f"{a:>10', "invalid"),
    "a backslash in a spec": ('x = f"{a:\\n}"\n', None),
    "another quote in a spec": ('x = f"{a:\'}"\n', None),
    "an enclosing quote in an inner spec": ("x = f'{f\"{a:'}\"}'\n", "quote"),
    "an unterminated triple-quoted string": ('x = """abc\n', "invalid"),
    "an unterminated string in a field": ('x = f"{\'abc\n}"\n', "invalid"),
    "nesting beyond the limit": (
        "x = " + 'f"{' * (MAX_NESTING + 1) + "1" + '}"' * (MAX_NESTING + 1) + "\n",
        "invalid",
    ),
}


def verdict(text: str) -> str | None:
    uses = fstrings.scan(text)
    if uses is None:
        return "invalid"
    return uses[0].kind if uses else None


@pytest.mark.parametrize(("text", "expected"), PROTOTYPE_CASES.values(), ids=PROTOTYPE_CASES)
def test_prototype_cases(text: str, expected: str | None) -> None:
    assert verdict(text) == expected


@pytest.mark.parametrize(("text", "expected"), MORE_CASES.values(), ids=MORE_CASES)
def test_more_cases(text: str, expected: str | None) -> None:
    assert verdict(text) == expected


def test_uses_have_positions_in_code_points() -> None:
    assert fstrings.scan('x = 1\ny = f"{größe["k"]}"\n') == [Pep701Use("quote", 2, 13, 2)]
    # Every form in file order, each with the line where its string literal starts.
    text = 'a = f"""\n{b["k"]}"""\nc = f"{d # e\n}"\n'
    assert fstrings.scan(text) == [
        Pep701Use("comment", 3, 9, 3),
        Pep701Use("line-break", 3, 12, 3),
    ]


@pytest.mark.parametrize("separator", ["\r\n", "\r"])
def test_crlf_and_cr_line_breaks(separator: str) -> None:
    text = f'x = 1{separator}y = f"{{a +{separator} b}}"{separator}'
    assert "\r" in text
    assert fstrings.scan(text) == [Pep701Use("line-break", 2, 10, 2)]


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("f-string: expecting '}'", True),
        ("f-string: unmatched '['", True),
        ("f-string expression part cannot include a backslash", True),
        ("f-string expression part cannot include '#'", True),
        ("unterminated string literal (detected at line 1)", True),
        ("invalid syntax", False),
        ("unterminated triple-quoted string literal (detected at line 3)", False),
        ("expected ':'", False),
    ],
)
def test_triggers(message: str, expected: bool) -> None:
    assert fstrings.triggered(message) is expected


def field_error(text: str, offset: int = 2) -> SyntaxError:
    return SyntaxError("f-string: invalid syntax", ("<unknown>", 1, offset, text, 1, offset + 1))


def test_the_field_an_error_of_3_10_and_3_11_lies_in() -> None:
    line = 'x = f"{c}"; y = f"{a b}"'
    assert fstrings.field_column(line, field_error("(a b)\n")) == 18
    # The field's first line of several, and an expression that ends in ")".
    assert fstrings.field_column('y = f"""{a b +', field_error("(a b +")) == 8
    assert fstrings.field_column('y = f"{g(a b)}"', field_error("(g(a b))\n")) == 6
    # The file's own line, a further line of a field and a field that is not there.
    assert fstrings.field_column(line, field_error(line + "\n")) is None
    assert fstrings.field_column("  a b}", field_error("  a b)\n")) is None
    assert fstrings.field_column(line, field_error("(x y)\n")) is None
    assert fstrings.field_column(line, field_error("()\n")) is None
    no_text = SyntaxError("f-string: invalid syntax")
    assert fstrings.field_column(line, no_text) is None


def test_normalize_newlines() -> None:
    assert fstrings.normalize_newlines("a\r\nb\rc\n") == "a\nb\nc\n"
    text = "a\nb\n"
    assert fstrings.normalize_newlines(text) is text


def test_vendored_corpus_has_no_false_positives(vendored: Path) -> None:
    """Every vendored file that parses here lexes cleanly and uses no PEP 701 form: the vendored
    packages support Python 3.10, so they cannot contain one."""
    checked, problems = 0, []
    for path in sorted([*vendored.rglob("*.py"), *vendored.rglob("*.pyi")]):
        text = path.read_text(encoding="utf-8")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                ast.parse(text)
        except SyntaxError:
            continue
        checked += 1
        uses = fstrings.scan(text)
        if uses != []:
            problems.append(f"{path.relative_to(vendored)}: {uses if uses is None else uses[:3]}")
    assert checked > 280
    assert problems == []
