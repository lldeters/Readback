"""Symbols: stable ids, folding, duplicates and ranges (P1-030, P1-063, D22, ADR 013)."""

from __future__ import annotations

import ast
import random
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import support

from hearback_engine.python_analysis import source, symbols
from hearback_engine.python_analysis.modules import Module, ModuleName
from hearback_engine.python_analysis.symbols import Symbol, SymbolTable

FIXTURE = support.FIXTURES_DIR / "python" / "ids_cases.py"
FILE = "/w/m.py"

# The symbols of ids_cases.py in source order: id, kind and parent id.
FIXTURE_SYMBOLS = [
    ("py:ids_cases", "module", None),
    ("py:ids_cases.helper#1", "function", "py:ids_cases"),
    ("py:ids_cases.helper", "function", "py:ids_cases"),
    ("py:ids_cases.compat#1", "function", "py:ids_cases"),
    ("py:ids_cases.compat", "function", "py:ids_cases"),
    ("py:ids_cases.traced", "function", "py:ids_cases"),
    ("py:ids_cases.cached", "function", "py:ids_cases"),
    ("py:ids_cases.Price", "class", "py:ids_cases"),
    ("py:ids_cases.Price.__init__", "method", "py:ids_cases.Price"),
    ("py:ids_cases.Price.euros", "property", "py:ids_cases.Price"),
    ("py:ids_cases.Price.scale", "method", "py:ids_cases.Price"),
    ("py:ids_cases.Price.format", "method", "py:ids_cases.Price"),
    ("py:ids_cases.Price.ranked", "method", "py:ids_cases.Price"),
    ("py:ids_cases.Price.ranked.weight", "function", "py:ids_cases.Price.ranked"),
    ("py:ids_cases.Price.Currency", "class", "py:ids_cases.Price"),
    ("py:ids_cases.Price.Currency.__init__", "method", "py:ids_cases.Price.Currency"),
    ("py:ids_cases.Price.late", "method", "py:ids_cases.Price"),
    ("py:ids_cases.outer", "function", "py:ids_cases"),
    ("py:ids_cases.outer.inner", "function", "py:ids_cases.outer"),
    ("py:ids_cases.outer.Local", "class", "py:ids_cases.outer"),
    ("py:ids_cases.outer.Local.method", "method", "py:ids_cases.outer.Local"),
    ("py:ids_cases.größe", "function", "py:ids_cases"),
    ("py:ids_cases.fetch", "function", "py:ids_cases"),
]


def build(text: str, module: str = "m", file: str = FILE) -> SymbolTable:
    """The symbols of a text, with decorators resolved through its imports, as the analyses
    build them."""
    return Module(ModuleName(module), source.parse(file, text)).symbols


def fixture(text: str | None = None) -> SymbolTable:
    return build(FIXTURE.read_text(encoding="utf-8") if text is None else text, "ids_cases")


def outline(table: SymbolTable) -> list[tuple[str, str, str | None]]:
    return [(s.id, s.kind, None if s.parent is None else s.parent.id) for s in table]


def get(table: SymbolTable, symbol_id: str) -> Symbol:
    found = table.get(symbol_id)
    assert found is not None, f"{symbol_id} not in {[s.id for s in table]}"
    return found


def start(symbol: Symbol) -> tuple[int, int]:
    where = symbol.range["start"]
    return where["line"], where["character"]


def selection(symbol: Symbol) -> tuple[tuple[int, int], tuple[int, int]]:
    assert symbol.selection_range is not None
    first, last = symbol.selection_range["start"], symbol.selection_range["end"]
    return (first["line"], first["character"]), (last["line"], last["character"])


def line_of(text: str, fragment: str) -> int:
    """The zero-based line of the first line that contains ``fragment``."""
    return next(i for i, line in enumerate(text.splitlines()) if fragment in line)


# --- Ids --------------------------------------------------------------------------------------


def test_fixture_ids_kinds_and_parents() -> None:
    assert outline(fixture()) == FIXTURE_SYMBOLS


def test_symbol_ranges_are_schema_valid(graph_schema: dict[str, Any]) -> None:
    table = fixture()
    for symbol in table:
        support.assert_valid(graph_schema, "Range", symbol.range)
        if symbol.selection_range is not None:
            support.assert_valid(graph_schema, "Range", symbol.selection_range)
            first, last = selection(symbol)
            assert start(symbol) <= first <= last
    for diagnostic in table.diagnostics():
        support.assert_valid(graph_schema, "Diagnostic", diagnostic)


def test_ids_stay_equal_after_a_reformat() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    unparsed = ast.unparse(ast.parse(text))  # other quotes, blank lines, no comments
    reindented = "\n".join(_halve_indentation(line) for line in text.splitlines())
    assert unparsed != text
    assert outline(fixture(unparsed)) == FIXTURE_SYMBOLS
    assert outline(fixture(reindented)) == FIXTURE_SYMBOLS


def _halve_indentation(line: str) -> str:
    stripped = line.lstrip(" ")
    return " " * ((len(line) - len(stripped)) // 2) + stripped


def test_ids_stay_equal_after_reordering_members() -> None:
    tree = ast.parse(FIXTURE.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef)):
            node.body = [statement for unit in reversed(_units(node.body)) for statement in unit]
    reordered = fixture(ast.unparse(tree))
    assert [s.id for s in reordered] != [s.id for s in fixture()]
    assert sorted(outline(reordered), key=str) == sorted(FIXTURE_SYMBOLS, key=str)


def _units(body: list[ast.stmt]) -> list[list[ast.stmt]]:
    """Members as units: consecutive definitions of one name (duplicates, overloads, property
    accessors) stay together and in order."""
    units: list[list[ast.stmt]] = []
    for statement in body:
        name = getattr(statement, "name", None)
        if units and name is not None and getattr(units[-1][-1], "name", None) == name:
            units[-1].append(statement)
        else:
            units.append([statement])
    return units


def test_ids_stay_equal_with_lines_inserted_above() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    inserted = "# a new comment\n\nimport os\n\nLIMIT = 3\n\n\n"
    shifted = fixture(
        inserted + text.replace("    rate = 1.0\n", "    # a member\n    rate = 1.0\n")
    )
    assert outline(shifted) == FIXTURE_SYMBOLS
    original = fixture()
    lines = inserted.count("\n")
    for before, after in zip(original, shifted, strict=True):
        if before.kind != "module":
            assert start(after)[0] - start(before)[0] in (lines, lines + 1)


def test_ids_depend_on_the_module_name() -> None:
    table = build("class Order:\n    def total(self):\n        pass\n", "shop.orders")
    assert [s.id for s in table] == [
        "py:shop.orders",
        "py:shop.orders.Order",
        "py:shop.orders.Order.total",
    ]
    assert get(table, "py:shop.orders.Order.total").qualname == "Order.total"


# --- Duplicates -------------------------------------------------------------------------------


def test_duplicates_get_numbered_ids_and_a_diagnostic(graph_schema: dict[str, Any]) -> None:
    table = fixture()
    text = FIXTURE.read_text(encoding="utf-8")
    first, live = get(table, "py:ids_cases.helper#1"), get(table, "py:ids_cases.helper")
    assert (first.duplicate, first.shadowed, live.duplicate, live.shadowed) == (1, True, 0, False)
    assert start(first)[0] == line_of(text, "def helper():")
    assert start(live)[0] == line_of(text, "def helper():  # replaces")
    by_node = {d["nodeId"]: d for d in table.diagnostics()}
    assert set(by_node) == {"py:ids_cases.helper#1", "py:ids_cases.compat#1"}
    diagnostic = by_node["py:ids_cases.helper#1"]
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)
    assert diagnostic == {
        "severity": "warning",
        "code": "duplicate-definition",
        "message": "helper is defined more than once in this scope.",
        "args": {"name": "helper"},
        "range": first.selection_range,
        "nodeId": "py:ids_cases.helper#1",
    }


def test_alternative_definitions_are_only_information() -> None:
    severities = {d["nodeId"]: d["severity"] for d in fixture().diagnostics()}
    assert severities["py:ids_cases.compat#1"] == "information"


def test_three_definitions_and_the_throwaway_name() -> None:
    table = build(
        "def f(): pass\ndef f(): pass\ndef f(): pass\n"
        "@register\ndef _(x: int): pass\n@register\ndef _(x: str): pass\n"
    )
    assert [s.id for s in table][1:] == ["py:m.f#1", "py:m.f#2", "py:m.f", "py:m._#1", "py:m._"]
    severities = {d["nodeId"]: d["severity"] for d in table.diagnostics()}
    assert severities == {"py:m.f#1": "warning", "py:m.f#2": "warning", "py:m._#1": "information"}


def test_a_conditional_redefinition_is_a_warning() -> None:
    table = build("def f(): pass\nif fast:\n    def f(): pass\n")
    [diagnostic] = table.diagnostics()
    assert (diagnostic["nodeId"], diagnostic["severity"]) == ("py:m.f#1", "warning")


def test_a_class_and_a_function_of_one_name_are_duplicates() -> None:
    table = build("class Item: pass\ndef Item(): pass\n")
    assert outline(table)[1:] == [
        ("py:m.Item#1", "class", "py:m"),
        ("py:m.Item", "function", "py:m"),
    ]


def test_definitions_in_compound_statements_belong_to_the_scope() -> None:
    text = (
        "with open('x') as f:\n    def a(): pass\n"
        "for i in range(2):\n    def b(): pass\nelse:\n    def c(): pass\n"
        "while False:\n    def d(): pass\n"
        "try:\n    def e(): pass\nexcept ValueError:\n    def e2(): pass\nfinally:\n"
        "    def g(): pass\n"
        "match x:\n    case 1:\n        def h(): pass\n    case _:\n        class K: pass\n"
    )
    names = [(s.id, s.kind) for s in build(text)][1:]
    assert names == [
        ("py:m.a", "function"),
        ("py:m.b", "function"),
        ("py:m.c", "function"),
        ("py:m.d", "function"),
        ("py:m.e", "function"),
        ("py:m.e2", "function"),
        ("py:m.g", "function"),
        ("py:m.h", "function"),
        ("py:m.K", "class"),
    ]


def test_diagnostics_are_new_copies() -> None:
    table = fixture()
    first = table.diagnostics()
    first[0]["nodeId"] = "changed"
    first[0]["args"]["name"] = "changed"  # type: ignore[typeddict-unknown-key]
    assert table.diagnostics()[0]["nodeId"] != "changed"
    assert table.diagnostics()[0].get("args") == {"name": "helper"}


# --- Folding ----------------------------------------------------------------------------------


def test_overload_stubs_fold_into_the_implementation() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    scale = get(fixture(), "py:ids_cases.Price.scale")
    assert isinstance(scale.node, ast.FunctionDef)
    assert scale.node.decorator_list == []
    assert [stub.lineno - 1 for stub in scale.overloads] == [
        line_of(text, "def scale(self, factor: int)"),
        line_of(text, "def scale(self, factor: float)"),
    ]
    assert start(scale) == (line_of(text, "def scale(self, factor: int)") - 1, 4)
    assert scale.range["end"]["line"] == line_of(text, "return Price(int(")
    assert selection(scale)[0] == (line_of(text, "def scale(self, factor):"), 8)
    assert len(scale.nodes) == 3


@pytest.mark.parametrize(
    ("header", "decorator"),
    [
        ("from typing import overload", "overload"),
        ("import typing", "typing.overload"),
        ("import typing as t", "t.overload"),
        ("from typing import overload as variant", "variant"),
        ("from typing_extensions import overload", "overload"),
    ],
)
def test_overloads_are_recognized_through_imports(header: str, decorator: str) -> None:
    table = build(
        f"{header}\n@{decorator}\ndef f(x: int) -> int: ...\n@{decorator}\n"
        "def f(x: str) -> str: ...\ndef f(x): return x\n"
    )
    [function] = [s for s in table if s.kind == "function"]
    assert (function.id, len(function.overloads), table.diagnostics()) == ("py:m.f", 2, [])


def test_overload_stubs_without_an_implementation() -> None:
    table = build(
        "from typing import overload\n@overload\ndef f(x: int) -> int: ...\n"
        "@overload\ndef f(x: str) -> str: ...\n"
    )
    [function] = [s for s in table if s.kind == "function"]
    assert len(function.overloads) == 1
    assert function.decorators == ("typing.overload",)


def test_an_own_decorator_named_overload_does_not_fold() -> None:
    table = build("def overload(f): return f\n@overload\ndef f(): ...\n@overload\ndef f(): ...\n")
    assert [s.id for s in table][1:] == ["py:m.overload", "py:m.f#1", "py:m.f"]


def test_property_accessors_fold_into_one_property() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    euros = get(fixture(), "py:ids_cases.Price.euros")
    assert euros.kind == "property"
    assert sorted(euros.accessors) == ["delete", "get", "set"]
    assert euros.accessors["get"] is euros.node
    assert start(euros) == (line_of(text, "@property"), 4)
    assert euros.range["end"]["line"] == line_of(text, "del self._cents")
    assert selection(euros)[0] == (line_of(text, "@property") + 1, 8)
    accessors = sorted(node.lineno for node in euros.accessors.values())
    assert [getattr(node, "lineno", 0) for node in euros.nodes] == accessors


@pytest.mark.parametrize(
    ("header", "decorator"),
    [
        ("", "property"),
        ("import functools", "functools.cached_property"),
        ("from functools import cached_property", "cached_property"),
        ("import abc", "abc.abstractproperty"),
    ],
)
def test_property_decorators(header: str, decorator: str) -> None:
    table = build(f"{header}\nclass C:\n    @{decorator}\n    def value(self):\n        return 1\n")
    assert get(table, "py:m.C.value").kind == "property"


def test_nested_definitions_of_two_accessors_are_separate() -> None:
    table = build(
        "class C:\n    @property\n    def x(self):\n        def helper(): pass\n        return 1\n"
        "    @x.setter\n    def x(self, value):\n        def helper(): pass\n"
    )
    first, second = get(table, "py:m.C.x.helper#1"), get(table, "py:m.C.x.helper")
    assert first.enclosing is not second.enclosing
    assert table.diagnostics() == []
    x = get(table, "py:m.C.x")
    assert x.child("helper", enclosing=x.accessors["get"]) is first
    assert x.child("helper", enclosing=x.accessors["set"]) is second


def test_a_setter_without_a_property_is_a_method() -> None:
    table = build("class C:\n    def x(self): pass\n    @x.setter\n    def x(self, v): pass\n")
    assert [(s.id, s.kind) for s in table][2:] == [("py:m.C.x#1", "method"), ("py:m.C.x", "method")]


# --- Nesting (P1-063) -------------------------------------------------------------------------


def test_nested_classes_and_functions_have_parents() -> None:
    table = fixture()
    weight = get(table, "py:ids_cases.Price.ranked.weight")
    assert (weight.qualname, weight.kind) == ("Price.ranked.weight", "function")
    assert weight.parent is get(table, "py:ids_cases.Price.ranked")
    assert weight.enclosing is get(table, "py:ids_cases.Price.ranked").node
    local = get(table, "py:ids_cases.outer.Local")
    assert local.parent is get(table, "py:ids_cases.outer")
    assert get(table, "py:ids_cases.outer.Local.method").parent is local
    assert get(table, "py:ids_cases.Price.Currency").qualname == "Price.Currency"


def test_lambdas_and_comprehensions_are_no_symbols() -> None:
    table = build("handler = lambda x: x\nvalues = [lambda: 1 for _ in range(3)]\n")
    assert [s.id for s in table] == ["py:m"]


# --- Ranges (D22) -----------------------------------------------------------------------------


def test_a_decorated_def_starts_at_its_first_decorator() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    cached = get(fixture(), "py:ids_cases.cached")
    assert start(cached) == (line_of(text, "@traced"), 0)
    assert selection(cached) == (
        (line_of(text, "def cached"), 4),
        (line_of(text, "def cached"), 10),
    )
    assert cached.range["end"]["line"] == line_of(text, "return value")
    assert cached.decorators == ("traced", "functools.lru_cache")


@pytest.mark.parametrize(
    "decorator",
    ["@decorate", "@ decorate", "@(decorate)", "@(\n    decorate\n)", "@  (  decorate  )"],
)
def test_the_range_starts_at_the_at_sign(decorator: str) -> None:
    table = build(f"x = 1\n\n    \n{decorator}\ndef f():\n    pass\n")
    assert start(get(table, "py:m.f")) == (3, 0)


def test_an_indented_method_starts_at_its_decorator() -> None:
    table = build("class C:\n    @staticmethod\n    @cache\n    def m():\n        pass\n")
    method = get(table, "py:m.C.m")
    assert start(method) == (1, 4)
    assert selection(method) == ((3, 8), (3, 9))
    assert method.decorators == ("builtins.staticmethod", "cache")


def test_selection_ranges_count_utf16_units() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    unicode = get(fixture(), "py:ids_cases.größe")
    assert selection(unicode) == ((line_of(text, "def größe"), 4), (line_of(text, "def größe"), 9))
    # Mathematical bold letters: NFKC makes the name 'foo'; each letter is two UTF-16 units.
    table = build("def \U0001d41f\U0001d428\U0001d428(): pass\n")
    [function] = [s for s in table if s.kind == "function"]
    assert function.id == "py:m.foo"
    assert selection(function) == ((0, 4), (0, 10))


def test_async_defs_and_classes_select_their_names() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    fetch = get(fixture(), "py:ids_cases.fetch")
    assert selection(fetch) == (
        (line_of(text, "async def fetch"), 10),
        (line_of(text, "async def fetch"), 15),
    )
    table = build("async  def \\\n  go(): pass\nclass  Box : pass\n")
    assert selection(get(table, "py:m.go")) == ((1, 2), (1, 4))
    assert selection(get(table, "py:m.Box")) == ((2, 7), (2, 10))


def test_crlf_and_cr_sources_have_the_same_ranges() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    expected = [(s.id, s.range, s.selection_range) for s in fixture()]
    for separator in ("\r\n", "\r"):
        variant = text.replace("\n", separator)
        assert "\r" in variant
        assert [(s.id, s.range, s.selection_range) for s in fixture(variant)] == expected


def test_the_module_covers_the_whole_text() -> None:
    table = build("x = 1\n\ndef f():\n    pass\n")
    assert table.module.range == {
        "file": FILE,
        "start": {"line": 0, "character": 0},
        "end": {"line": 4, "character": 0},
    }
    assert table.module.selection_range is None


def test_a_file_without_a_tree_has_only_its_module() -> None:
    table = build("def broken(:\n    pass\n")
    assert [s.id for s in table] == ["py:m"]
    assert table.diagnostics() == []
    assert len(table) == 1


# --- Lookups ----------------------------------------------------------------------------------


def test_innermost_symbol_at_a_position() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    table = fixture()

    def at(fragment: str, column: int = 8, **kwargs: Any) -> str | None:
        found = table.innermost(line_of(text, fragment), column, **kwargs)
        return None if found is None else found.id

    assert at("return item * self._cents", 12) == "py:ids_cases.Price.ranked.weight"
    assert at("@traced", 0) == "py:ids_cases.cached"
    assert at("rate = 1.0", 4) == "py:ids_cases.Price"
    assert at("del self._cents") == "py:ids_cases.Price.euros"
    assert at("import functools", 0) == "py:ids_cases"
    assert at("import functools", 0, kinds={"function", "method"}) is None
    assert at("return item * self._cents", 12, kinds={"class"}) == "py:ids_cases.Price"


def test_symbols_walk_in_source_order() -> None:
    table = fixture()
    assert [s.id for s in table.module.walk()] == [entry[0] for entry in FIXTURE_SYMBOLS]
    assert get(table, "py:ids_cases.Price").child("euros") is get(table, "py:ids_cases.Price.euros")
    assert table.module.child("helper") is get(table, "py:ids_cases.helper")
    assert table.module.child("missing") is None


# --- Attributes -------------------------------------------------------------------------------


def test_attribute_ids_get_a_suffix_on_a_clash() -> None:
    price = get(fixture(), "py:ids_cases.Price")
    assert symbols.attribute_id(price, "format") == "py:ids_cases.Price.format~attr"
    assert symbols.attribute_id(price, "_cents") == "py:ids_cases.Price._cents"
    assert symbols.attribute_id(price, "Currency") == "py:ids_cases.Price.Currency~attr"


def test_the_names_a_class_assigns() -> None:
    table = fixture()
    assert symbols.assigned_names(get(table, "py:ids_cases.Price")) == {
        "rate",
        "_cents",
        "format",
        "_log",
        "created_late",
    }
    assert symbols.assigned_names(get(table, "py:ids_cases.Price.Currency")) == {"code"}


def test_receivers_of_static_class_and_nested_functions() -> None:
    table = build(
        "class C:\n"
        "    limit: int\n"
        "    @staticmethod\n    def s(x):\n        x.a = 1\n"
        "    @classmethod\n    def c(cls):\n        cls.b = 2\n"
        "    def m(this):\n        this.c = 3\n"
        "        def inner():\n            this.d = 4\n"
        "        def own(this):\n            this.e = 5\n"
        "        (lambda: setattr(this, 'f', 6))()\n"
        "        this.g, [this.h] = 7, [8]\n"
    )
    assert symbols.assigned_names(get(table, "py:m.C")) == {"limit", "b", "c", "d", "g", "h"}
    method = get(table, "py:m.C.s")
    assert isinstance(method.node, ast.FunctionDef)
    assert symbols.receiver(method, method.node) is None


def test_attributes_belong_to_the_first_class_along_the_mro_that_assigns_them() -> None:
    table = build(
        "class Base:\n    def __init__(self):\n        self.session = None\n"
        "class Sub(Base):\n    def __init__(self):\n        super().__init__()\n"
        "        self.retries = 3\n"
        "class Own(Base):\n    def reset(self):\n        self.session = 1\n"
    )
    base, sub, own = get(table, "py:m.Base"), get(table, "py:m.Sub"), get(table, "py:m.Own")
    assert symbols.attribute_owner([sub, base], "session") is base
    assert symbols.attribute_id(base, "session") == "py:m.Base.session"
    assert symbols.attribute_owner([sub, base], "retries") is sub
    assert symbols.attribute_owner([own, base], "session") is own
    assert symbols.attribute_owner([sub, base], "missing") is None
    assert symbols.attribute_owner([sub, base], "session", lambda cls: ()) is None


# --- Other ids --------------------------------------------------------------------------------


def expression(text: str) -> ast.expr:
    statement = ast.parse(text).body[0]
    assert isinstance(statement, ast.Expr)
    return statement.value


def test_unresolved_ids_ignore_formatting() -> None:
    plain = symbols.expression_text(expression("getattr(self, name)()"))
    spaced = symbols.expression_text(expression("getattr( self ,\n name )()"))
    quoted = symbols.expression_text(expression('handlers["get"]()'))
    assert plain == spaced == "getattr(self, name)()"
    assert quoted == "handlers['get']()"
    assert symbols.unresolved_id("py:m.f", plain) == "unresolved:py:m.f/getattr(self, name)()"


def test_long_unresolved_ids_end_in_a_hash() -> None:
    long = "f(" + "x + " * 100 + "y)()"
    other = "f(" + "x + " * 100 + "z)()"
    first, second = symbols.unresolved_id("py:m.f", long), symbols.unresolved_id("py:m.f", other)
    assert first != second
    assert first.startswith("unresolved:py:m.f/f(x + x")
    assert len(first) == len("unresolved:py:m.f/") + symbols.MAX_ID_EXPRESSION + 3 + 12
    assert symbols.unresolved_id("py:m.f", long) == first


def test_expression_text_falls_back_to_the_source(monkeypatch: pytest.MonkeyPatch) -> None:
    text = "x = handlers[\n    kind ](  1 )\n"
    tree = ast.parse(text)
    statement = tree.body[0]
    assert isinstance(statement, ast.Assign)
    node = statement.value
    lines = source.parse(FILE, text).lines
    assert symbols.source_segment(lines, node) == "handlers[\n    kind ](  1 )"

    def too_deep(_: ast.AST) -> str:
        raise RecursionError

    monkeypatch.setattr(ast, "unparse", too_deep)
    assert symbols.expression_text(node, lines) == "handlers[ kind ]( 1 )"
    assert symbols.expression_text(node) == "Call"


def test_long_expressions_are_spelled_from_their_source() -> None:
    """Above MAX_ID_EXPRESSION code points, expression_text() collapses the source's whitespace
    instead of unparsing; above twice that, it spells the start and a hash, so every level of a
    long chain stays cheap and keeps a text of its own."""
    text = "x = f(\n    " + "a +  " * 60 + "b)\n"
    lines = source.parse(FILE, text).lines
    statement = ast.parse(text).body[0]
    assert isinstance(statement, ast.Assign)
    assert symbols.expression_text(statement.value, lines) == "f( " + "a + " * 60 + "b)"
    text = "x = a" + "()" * 2000 + "\n"
    lines = source.parse(FILE, text).lines
    statement = ast.parse(text).body[0]
    assert isinstance(statement, ast.Assign)
    levels: list[ast.expr] = []
    node: ast.expr = statement.value
    while isinstance(node, ast.Call):
        levels.append(node)
        node = node.func
    texts = [symbols.expression_text(level, lines) for level in levels[:300]]
    assert len(set(texts)) == len(texts)
    assert all(len(text) <= 2 * symbols.MAX_ID_EXPRESSION + 15 for text in texts)
    assert texts[0].startswith("a()()") and texts[0][-15:-12] == "..."


def test_long_chains_are_no_dotted_names() -> None:
    longest = "a" + ".b" * (symbols.MAX_DOTTED_PARTS - 1)
    assert symbols.dotted(expression(longest)) == longest
    assert symbols.dotted(expression(longest + ".c")) is None


def test_edge_flow_and_dotted_ids() -> None:
    assert symbols.edge_id("calls", "py:m.f", "py:m.g") == "e:calls:py:m.f->py:m.g"
    assert symbols.flow_id("py:m.f", "body/0") == "py:m.f@body/0"
    assert symbols.module_id("shop") == "py:shop"
    assert symbols.dotted_id("builtins.TimeoutError") == "py:builtins.TimeoutError"
    assert symbols.dotted(expression("a.b.c")) == "a.b.c"
    assert symbols.dotted(expression("a().b")) is None
    assert symbols.decorator_name(expression("lru_cache(maxsize=1)")) == "lru_cache"


# --- Scopes and branches ----------------------------------------------------------------------


def function(text: str) -> ast.FunctionDef:
    node = ast.parse(text).body[0]
    assert isinstance(node, ast.FunctionDef)
    return node


def test_scope_names_follow_the_compiler() -> None:
    names = symbols.scope_names(
        function(
            "def f(a, /, b, *args, c, **kw):\n"
            "    x = y = 1\n    z += 1\n    w: int\n    for i, (j, *k) in []: pass\n"
            "    with open() as (h, g): pass\n    try: pass\n    except E as err: pass\n"
            "    import os.path, json as js\n    from m import n as o\n"
            "    def inner(): q = 1\n    class Local: r = 1\n"
            "    values = [v for v in [] if (seen := v)]\n    lam = lambda p: p\n"
            "    global top\n    nonlocal up\n    del gone\n"
            "    match s:\n        case [first, *rest]: pass\n        case {'k': val, **others}: pass\n"
            "        case Point(x=px) as point: pass\n"
        )
    )
    assert names.parameters == {"a", "b", "args", "c", "kw"}
    assert names.bound >= {"x", "y", "z", "w", "i", "j", "k", "h", "g", "err", "os", "js", "o"}
    assert names.bound >= {"inner", "Local", "values", "seen", "lam", "gone"}
    assert names.bound >= {"first", "rest", "val", "others", "px", "point"}
    assert names.bound.isdisjoint({"q", "r", "v", "p", "n", "top", "up"})
    assert names.globals == frozenset({"top"})
    assert names.nonlocals == frozenset({"up"})
    assert names.local("x")
    assert not names.local("top")


def test_bound_names_of_a_class_body() -> None:
    node = ast.parse(
        "class C:\n    a = 1\n    b: int\n    if x:\n        c = 2\n    def m(self): d = 3\n"
        "    e = [f for f in []]\n"
    ).body[0]
    assert isinstance(node, ast.ClassDef)
    assert set(symbols.bound_names(node.body)) == {"a", "b", "c", "e"}


@pytest.mark.skipif(sys.version_info < (3, 12), reason="type parameters need Python 3.12")
def test_type_parameters_are_names_of_the_scope() -> None:
    node = function("def f[T](x: T) -> T:\n    return x\n")
    assert symbols.scope_names(node).parameters == {"T", "x"}


def branches(text: str) -> dict[str, symbols.Branch]:
    return {s.name: s.branch for s in build(text) if s.kind == "function"}


def test_exclusive_branches() -> None:
    found = branches(
        "if a:\n    def if_body(): pass\n    if b:\n        def nested(): pass\n"
        "else:\n    def if_else(): pass\n"
        "for i in x:\n    def loop_body(): pass\nelse:\n    def loop_else(): pass\n"
        "try:\n    def try_body(): pass\nexcept A:\n    def handler_a(): pass\n"
        "except B:\n    def handler_b(): pass\nelse:\n    def try_else(): pass\n"
        "finally:\n    def try_finally(): pass\n"
        "match v:\n    case 1:\n        def case_one(): pass\n    case _:\n"
        "        def case_other(): pass\n"
        "def top(): pass\n"
    )

    def exclusive(first: str, second: str) -> bool:
        result = symbols.exclusive(found[first], found[second])
        assert result == symbols.exclusive(found[second], found[first])
        return result

    assert exclusive("if_body", "if_else")
    assert exclusive("nested", "if_else")
    assert not exclusive("if_body", "nested")
    assert not exclusive("loop_body", "loop_else")
    assert exclusive("try_body", "handler_a")
    assert exclusive("handler_a", "handler_b")
    assert exclusive("try_else", "handler_b")
    assert not exclusive("try_body", "try_else")
    assert not exclusive("try_body", "try_finally")
    assert not exclusive("handler_a", "try_finally")
    assert exclusive("case_one", "case_other")
    assert not exclusive("top", "if_body")
    assert not exclusive("if_body", "try_body")


def test_places_from_different_walks_compare_by_their_statements() -> None:
    module = Module(
        ModuleName("m"),
        source.parse(FILE, "try:\n    from x import f\nexcept ImportError:\n    def f(): pass\n"),
    )
    [binding] = module.imports.bindings
    assert symbols.exclusive(binding.branch, get(module.symbols, "py:m.f").branch)


def _random_block(rng: random.Random, depth: int, indent: str) -> list[str]:
    """Statements with definitions of f in randomly nested compound statements."""
    lines: list[str] = []
    for _ in range(rng.randint(1, 3)):
        if depth >= 4 or rng.random() < 0.35:
            lines.append(f"{indent}def f(): pass")
        else:
            compound = rng.choice(_COMPOUND)
            lines += compound(rng, lambda: _random_block(rng, depth + 1, indent + "    "), indent)
    return lines


_Nested = Callable[[], list[str]]


def _random_if(rng: random.Random, block: _Nested, indent: str) -> list[str]:
    lines = [f"{indent}if a:", *block()]
    for _ in range(rng.randint(0, 2)):
        lines += [f"{indent}elif b:", *block()]
    return lines + ([f"{indent}else:", *block()] if rng.random() < 0.5 else [])


def _random_try(rng: random.Random, block: _Nested, indent: str) -> list[str]:
    lines = [f"{indent}try:", *block()]
    for _ in range(rng.randint(1, 3)):
        lines += [f"{indent}except E:", *block()]
    if rng.random() < 0.4:
        lines += [f"{indent}else:", *block()]
    return lines + ([f"{indent}finally:", *block()] if rng.random() < 0.4 else [])


def _random_loop(rng: random.Random, block: _Nested, indent: str) -> list[str]:
    lines = [f"{indent}for x in y:", *block()]
    return lines + ([f"{indent}else:", *block()] if rng.random() < 0.5 else [])


def _random_match(rng: random.Random, block: _Nested, indent: str) -> list[str]:
    lines = [f"{indent}match v:"]
    for case in range(rng.randint(1, 3)):
        # The case bodies are indented twice: re-indent the block one level deeper.
        lines += [f"{indent}    case {case}:", *(f"    {line}" for line in block())]
    return lines


def _random_with(_: random.Random, block: _Nested, indent: str) -> list[str]:
    return [f"{indent}with c:", *block()]


_COMPOUND = (_random_if, _random_try, _random_loop, _random_match, _random_with)


@pytest.mark.parametrize("seed", range(200))
def test_alternatives_to_later_definitions_agree_with_pairwise_checks(seed: int) -> None:
    rng = random.Random(seed)  # noqa: S311 - reproducible test data, not secrets
    text = "\n".join(_random_block(rng, 0, "")) + "\n"
    group = [symbol for symbol in build(text) if symbol.name == "f"]
    places = [symbol.branch for symbol in group]
    expected = [
        all(symbols.exclusive(place, later) for later in places[index + 1 :])
        for index, place in enumerate(places)
    ]
    assert symbols.alternatives_to_later(places) == expected, text


def test_an_elif_chain_of_definitions_takes_linear_work() -> None:
    """2,500 branches with one definition each: pairwise checks would take about 2.6e9 steps."""
    branches = 2_500
    text = "if x == 0:\n    def handler(): pass\n" + "".join(
        f"elif x == {i}:\n    def handler(): pass\n" for i in range(1, branches)
    )
    table = build(text)
    diagnostics = table.diagnostics()
    assert len(diagnostics) == branches - 1
    assert {d["severity"] for d in diagnostics} == {"information"}
    # The places share the blocks around them instead of copying the whole path.
    second, third = get(table, "py:m.handler#2").branch, get(table, "py:m.handler#3").branch
    assert second is not None and third is not None and third.parent is not None
    assert (second.depth, third.depth) == (2, 3)
    assert third.parent.parent is second.parent
    live = get(table, "py:m.handler").branch
    assert live is not None
    assert live.depth == branches


def test_a_plain_redefinition_replaces_a_property() -> None:
    table = build("class C:\n    @property\n    def x(self): pass\n    def x(self): pass\n")
    assert [(s.id, s.kind) for s in table][2:] == [
        ("py:m.C.x#1", "property"),
        ("py:m.C.x", "method"),
    ]


def test_the_default_canonical_names_know_only_builtins() -> None:
    parsed = source.parse(
        FILE, "class C:\n    @property\n    def x(self): pass\n    @typed\n    def y(self): pass\n"
    )
    table = SymbolTable.build(parsed, "m")
    assert get(table, "py:m.C.x").decorators == ("builtins.property",)
    assert get(table, "py:m.C.y").decorators == ("typed",)
    assert symbols.builtins_only("print.x") == "builtins.print.x"


def test_definition_and_name_ranges_of_single_nodes() -> None:
    text = "class C:\n    @cache\n    def m(self):\n        pass\n"
    parsed = source.parse(FILE, text)
    assert parsed.tree is not None
    cls = parsed.tree.body[0]
    assert isinstance(cls, ast.ClassDef)
    method = cls.body[0]
    assert isinstance(method, ast.FunctionDef)
    assert symbols.definition_range(FILE, parsed.lines, method) == {
        "file": FILE,
        "start": {"line": 1, "character": 4},
        "end": {"line": 3, "character": 12},
    }
    assert symbols.name_range(FILE, parsed.lines, method)["start"] == {"line": 2, "character": 8}


def test_a_decorator_far_below_its_at_sign_starts_at_its_expression() -> None:
    text = "@(\n" + "\n" * 25 + "    decorate\n)\ndef f():\n    pass\n"
    table = build(text)
    assert start(get(table, "py:m.f")) == (26, 4)


def test_folded_symbols_keep_the_range_of_each_part() -> None:
    text = FIXTURE.read_text(encoding="utf-8")
    table = fixture()
    euros = get(table, "py:ids_cases.Price.euros")
    assert [part.node for part in euros.parts] == euros.nodes
    assert [part.range["start"]["line"] for part in euros.parts] == [
        line_of(text, "@property"),
        line_of(text, "@euros.setter"),
        line_of(text, "@euros.deleter"),
    ]
    assert euros.parts[0].selection_range == euros.selection_range
    setter = euros.part_at(line_of(text, "self._cents = round("), 8)
    assert setter is not None
    assert setter.node is euros.accessors["set"]
    assert euros.part_at(0, 0) is None
    scale = get(table, "py:ids_cases.Price.scale")
    assert len(scale.parts) == 3
    assert scale.parts[-1].node is scale.node
    helper = get(table, "py:ids_cases.helper")
    [part] = helper.parts
    assert (part.range, part.selection_range) == (helper.range, helper.selection_range)
    assert table.module.parts == ()


def test_deep_expressions_do_not_break_the_scope_walks() -> None:
    """A sum of 2,500 terms nests deeper than the recursion limit of 1,000, so recursive walks
    would fail, and every supported Python parses it inside pytest: 3.11 builds no tree beyond
    about 2,990 terms, 3.12 and 3.13 none beyond about 9,990."""
    text = "def f(a):\n    x = " + " + ".join(["a"] * 2_500) + "\n    return x\n"
    parsed = source.parse(FILE, text)
    assert parsed.tree is not None, parsed.diagnostics()
    module = Module(ModuleName("m"), parsed)
    function = get(module.symbols, "py:m.f")
    assert module.names(function.node).bound == {"a", "x"}
    assert isinstance(function.node, ast.FunctionDef)
    statement = function.node.body[0]
    assert isinstance(statement, ast.Assign)
    expression_text = symbols.expression_text(statement.value, module.source.lines)
    assert expression_text.startswith("a + a")


def test_only_the_binders_bind_names() -> None:
    """scope_names() and bound_names() look for names only in the nodes of _BINDERS: no other
    node of the fixtures, those of newer syntax included, binds a name for _bound_by()."""
    looked = 0
    for path in sorted(support.FIXTURES_DIR.rglob("*.py")):
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except (SyntaxError, ValueError):
            continue  # syntax newer than the running Python, or a fixture of bad input
        for node in ast.walk(tree):
            if not isinstance(node, symbols._BINDERS):
                assert list(symbols._bound_by(node)) == [], ast.dump(node)
                looked += 1
    assert looked > 10_000


def test_child_nodes_are_those_of_ast() -> None:
    """child_nodes() lists what ast.iter_child_nodes() yields, in its order, for every node of
    the fixtures and of the engine's code, and for nodes that lack fields."""
    engine = Path(symbols.__file__).parents[1]
    paths = [*sorted(support.FIXTURES_DIR.rglob("*.py")), *sorted(engine.rglob("*.py"))]
    compared = 0
    for path in paths:
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except (SyntaxError, ValueError):
            continue  # syntax newer than the running Python, or a fixture of bad input
        for node in ast.walk(tree):
            assert symbols.child_nodes(node) == list(ast.iter_child_nodes(node))
            compared += 1
    assert compared > 50_000
    partial = ast.Call(func=ast.Name(id="f", ctx=ast.Load()), args=[ast.Constant(1)], keywords=[])
    del partial.func
    assert symbols.child_nodes(partial) == list(ast.iter_child_nodes(partial)) == partial.args
