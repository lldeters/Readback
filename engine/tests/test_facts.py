"""Facts about the code of a class (P1-054, P1-060, P1-061, ADR 013)."""

from __future__ import annotations

import ast
import textwrap

import pytest

from hearback_engine.cache import SourceCache
from hearback_engine.python_analysis import facts
from hearback_engine.python_analysis.facts import ClassContext, FunctionFacts
from hearback_engine.python_analysis.modules import Module, Resolver
from hearback_engine.python_analysis.symbols import FUNCTION_TYPES, Symbol
from hearback_engine.workspace import Workspace


def analyzed(text: str) -> tuple[Resolver, Module]:
    path = "/w/m.py"
    workspace = Workspace(
        SourceCache(), root="/w", files=[path], texts={path: textwrap.dedent(text)}
    )
    resolver = Resolver.of(workspace)
    module = resolver.module_at(path)
    assert module is not None
    return resolver, module


def symbol(module: Module, qualname: str) -> Symbol:
    found = module.symbols.get(f"py:m.{qualname}")
    assert found is not None, qualname
    return found


def method_facts(text: str, qualname: str) -> FunctionFacts:
    resolver, module = analyzed(text)
    member = symbol(module, qualname)
    cls = member.parent
    assert cls is not None
    node = member.node
    assert isinstance(node, FUNCTION_TYPES)
    receiver = facts.receiver_of(member, node)
    context = ClassContext(resolver, module, cls)
    return facts.function_facts(context, member, node, receiver, method=True)


def sites(found: FunctionFacts) -> list[tuple[str, str, int]]:
    """(kind, target, zero-based line); the target is its id, or its name when it has none."""
    return [
        (site.kind, site.target.id or site.target.name, site.node.lineno - 1)
        for site in found.sites
    ]


ACCESSES = """\
    class C:
        def __init__(self):
            self.x = 0
            self.items: list[int] = []
            self.a, self.b = 1, 2
            for self.i in range(3):
                pass
            with open("f") as self.f:
                pass
            del self.f

        def change(self):
            self.x += 1
            self.items[0] = 1
            self.items.append(2)
            self.a.value = 3
            del self.items[0]
            self.items.copy()
            return self.b
    """


def test_assignments_are_writes() -> None:
    found = method_facts(ACCESSES, "C.__init__")
    assert sites(found) == [
        ("writes", "py:m.C.x", 2),
        ("writes", "py:m.C.items", 3),
        ("writes", "py:m.C.a", 4),
        ("writes", "py:m.C.b", 4),
        ("writes", "py:m.C.i", 5),
        ("writes", "py:m.C.f", 7),
        ("writes", "py:m.C.f", 9),
    ]
    assert found.uses_receiver
    assert found.builtin_calls == {"range", "open"}


def test_augmented_assignments_read_and_write_and_mutations_are_no_reads() -> None:
    found = method_facts(ACCESSES, "C.change")
    assert sites(found) == [
        ("reads", "py:m.C.x", 12),
        ("writes", "py:m.C.x", 12),
        ("mutates", "py:m.C.items", 13),
        ("mutates", "py:m.C.items", 14),
        ("mutates", "py:m.C.a", 15),
        ("mutates", "py:m.C.items", 16),
        ("reads", "py:m.C.items", 17),
        ("reads", "py:m.C.b", 18),
    ]
    mutations = [(s.mutation, s.method) for s in found.sites if s.kind == "mutates"]
    assert mutations == [
        ("subscript", None),
        ("method", "append"),
        ("attribute", None),
        ("delete", None),
    ]
    evidence = [ast.unparse(s.node) for s in found.sites if s.kind == "mutates"]
    assert evidence == ["self.items[0]", "self.items.append(2)", "self.a.value", "self.items[0]"]
    subjects = [ast.unparse(s.subject) for s in found.sites if s.subject is not None]
    assert subjects == ["self.items"] * 2 + ["self.a", "self.items"]


def test_annotations_without_a_value_declare_and_assign_nothing() -> None:
    """``self.conn: Connection`` evaluates the receiver but assigns nothing (PEP 526): no write,
    a declared place, and a subscript target is a read, not a mutation."""
    text = """\
        class C:
            def __init__(self):
                self.conn: int
                self.items: list[int] = []
                self.items[0]: int

            def open(self):
                self.conn = 1
        """
    assert sites(method_facts(text, "C.__init__")) == [
        ("writes", "py:m.C.items", 3),
        ("reads", "py:m.C.items", 4),
    ]
    _, module = analyzed(text)
    places = facts.class_assignments(symbol(module, "C"))["conn"]
    assert [(p.member is not None, p.declaration) for p in places] == [(True, True), (True, False)]


def test_the_receiver_is_the_first_parameter_whatever_its_name() -> None:
    text = """\
        class C:
            def __init__(this):
                this.x = 1

            def run(this, self):
                return this.x, self.y

            @classmethod
            def make(klass):
                return klass.build()

            @classmethod
            def build(klass):
                return klass()

            @staticmethod
            def tool(self):
                return self.x
        """
    assert sites(method_facts(text, "C.run")) == [("reads", "py:m.C.x", 5)]
    assert sites(method_facts(text, "C.make")) == [("calls", "py:m.C.build", 9)]
    static = method_facts(text, "C.tool")
    assert (sites(static), static.uses_receiver) == ([], False)


def test_super_and_class_names_resolve_along_the_mro() -> None:
    text = """\
        class A:
            def run(self):
                return 1

        class B(A):
            def run(self):
                return super().run() + super(B, self).run() + A.run(self)

            def other(self):
                def inner():
                    return super().run()
                return inner
        """
    found = method_facts(text, "B.run")
    assert sites(found) == [
        ("calls", "py:m.A.run", 6),
        ("calls", "py:m.A.run", 6),
        ("calls", "py:m.A.run", 6),
    ]
    assert "super" in found.builtin_calls
    assert sites(method_facts(text, "B.other")) == []


def test_nested_functions_and_lambdas_see_the_receiver_unless_they_rebind_it() -> None:
    text = """\
        class C:
            def __init__(self):
                self.x = 1

            def run(self):
                def inner():
                    return self.x
                shadow = lambda self: self.x
                return inner(), shadow, [self.x for self in range(3)]
        """
    resolver, module = analyzed(text)
    cls = symbol(module, "C")
    inner = symbol(module, "C.run.inner")
    node = inner.node
    assert isinstance(node, FUNCTION_TYPES)
    found = facts.function_facts(
        ClassContext(resolver, module, cls), inner, node, "self", method=False
    )
    assert sites(found) == [("reads", "py:m.C.x", 6)]
    assert sites(method_facts(text, "C.run")) == [("calls", "py:m.C.run.inner", 8)]


def test_dynamic_access_and_unresolved_receivers() -> None:
    text = """\
        import json

        class C(json.JSONEncoder):
            def __init__(self):
                self.handler = None

            def run(self, name):
                getattr(self, name)()
                getattr(self, "handler")
                setattr(self, "handler", 1)
                hasattr(self, name)
                self.handler()
                return self.indent

            def raw(self):
                return self.__dict__

            def everything(self):
                return vars(self)
        """
    found = method_facts(text, "C.run")
    assert sites(found) == [
        ("calls", "getattr(self, name)()", 7),
        ("reads", "py:m.C.handler", 8),
        ("writes", "py:m.C.handler", 9),
        ("reads", "py:m.C.handler", 11),
        ("calls", "self.handler", 11),
        ("reads", "indent", 12),
    ]
    reasons = [s.target.reason.code for s in found.sites if s.target.reason is not None]
    assert reasons == ["dynamic-call", "local-value", "external-base"]
    assert found.dynamic_self_access
    assert method_facts(text, "C.raw").dynamic_self_access
    assert method_facts(text, "C.everything").dynamic_self_access


def test_properties_are_calls_and_never_assigned_names_are_unresolved() -> None:
    text = """\
        class C:
            @property
            def value(self):
                return 1

            def run(self):
                self.value = self.value + 1
                return self.missing
        """
    found = method_facts(text, "C.run")
    assert sites(found) == [
        ("calls", "py:m.C.value", 6),
        ("calls", "py:m.C.value", 6),
        ("reads", "missing", 7),
    ]
    reason = found.sites[-1].target.reason
    assert reason is not None
    assert (reason.code, reason.args) == ("never-assigned", {"attribute": "missing"})


def test_bare_name_calls_of_classes_and_values_are_no_call_sites() -> None:
    text = """\
        LIMIT = 3

        def helper():
            return 1

        class Other:
            pass

        class C:
            def run(self):
                Other()
                LIMIT()
                return helper()
        """
    assert sites(method_facts(text, "C.run")) == [("calls", "py:m.helper", 12)]


def parse_expression(text: str | None) -> ast.expr | None:
    return None if text is None else ast.parse(text, mode="eval").body


@pytest.mark.parametrize(
    ("annotation", "value", "expected"),
    [
        ("list[int]", None, "list"),
        ("typing.Dict[str, int]", "{}", "dict"),
        ("Counter", None, "Counter"),
        ("str", None, facts.OTHER_TYPE),
        ("'Thing'", None, None),
        (None, "{}", "dict"),
        (None, "[x for x in y]", "list"),
        (None, "{1}", "set"),
        (None, "collections.deque()", "deque"),
        (None, "make()", facts.OTHER_TYPE),
        (None, "make()()", facts.OTHER_TYPE),
        (None, "None", None),
    ],
)
def test_known_types(annotation: str | None, value: str | None, expected: str | None) -> None:
    assert facts.known_type(parse_expression(annotation), parse_expression(value)) == expected


@pytest.mark.parametrize(
    ("container", "mutation", "method", "expected"),
    [
        (None, "method", "append", "inferred"),
        ("list", "method", "append", "certain"),
        ("list", "method", "update", None),
        (facts.OTHER_TYPE, "method", "append", "inferred"),
        ("dict", "subscript", None, "certain"),
        ("set", "subscript", None, "inferred"),
        ("list", "delete", None, "certain"),
        ("list", "attribute", None, "inferred"),
        (facts.OTHER_TYPE, "attribute", None, "certain"),
    ],
)
def test_mutation_confidence(
    container: str | None, mutation: str, method: str | None, expected: str | None
) -> None:
    assert facts.mutation_confidence(container, mutation, method) == expected  # type: ignore[arg-type]


def test_method_kinds() -> None:
    text = """\
        import abc

        class C:
            def a(self): pass
            @classmethod
            def b(cls): pass
            @staticmethod
            def c(): pass
            def __new__(cls): pass
            def __init_subclass__(cls): pass
            @abc.abstractclassmethod
            def d(cls): pass
            @staticmethod
            @classmethod
            def e(cls): pass
        """
    _, module = analyzed(text)
    kinds = {name: facts.method_kind(symbol(module, f"C.{name}")) for name in "abcde"}
    assert kinds == {"a": "instance", "b": "class", "c": "static", "d": "class", "e": "static"}
    assert facts.method_kind(symbol(module, "C.__new__")) == "static"
    assert facts.method_kind(symbol(module, "C.__init_subclass__")) == "class"
    new = symbol(module, "C.__new__")
    assert isinstance(new.node, FUNCTION_TYPES)
    assert facts.receiver_of(new, new.node) == "cls"


def test_class_assignments_in_source_order() -> None:
    text = """\
        class C:
            limit = 3
            name: str
            values = [v for v in range(3)]

            def __init__(self):
                self.x = 1
                def later():
                    self.y = 2
                self.limit += 1

            @classmethod
            def configure(cls):
                cls.shared = {}

            @staticmethod
            def tool(self):
                self.z = 1
        """
    _, module = analyzed(text)
    found = facts.class_assignments(symbol(module, "C"))
    assert list(found) == ["limit", "name", "values", "x", "y", "shared"]
    limit = found["limit"]
    assert [(a.member is None, a.class_level, a.declaration) for a in limit] == [
        (True, True, False),
        (False, False, False),
    ]
    assert found["name"][0].declaration
    assert found["shared"][0].class_level
    later = found["y"][0]
    assert later.function is not None and later.function.id == "py:m.C.__init__.later"
    statement = facts.assignment_range_node(found["x"][0])
    assert isinstance(statement, ast.Assign)


def test_receiver_calls_skip_functions_that_rebind_the_receiver() -> None:
    node = ast.parse(
        "def f(self):\n    self.a()\n    def g(self):\n        self.b()\n"
        "    def h():\n        self.c()\n    return self.d.e()\n"
    ).body[0]
    assert isinstance(node, ast.FunctionDef)
    assert sorted(facts.receiver_calls(node, "self")) == ["a", "c"]
    assert list(facts.receiver_calls(node, None)) == []


def test_written_keeps_one_line() -> None:
    _, module = analyzed("x = call(\n    a,\n    b,\n)\ny = {'k':   1}\n")
    tree = module.source.tree
    assert tree is not None
    first, second = (statement.value for statement in tree.body)  # type: ignore[attr-defined]
    lines = module.source.lines
    assert facts.written(lines, first) == "call(a, b)"
    assert facts.written(lines, second) == "{'k':   1}"
