"""Side effects of functions (P1-084 to P1-086, ADR 014): the calls of a function, the rules and
detectors that match them, and the user's rules file.

side_effects_cases.py holds one function per category; the other cases are inline. Lines are
zero-based.
"""

from __future__ import annotations

import json
import textwrap
import time
from typing import TYPE_CHECKING, Any

import pytest
import support

from hearback_engine.cache import SourceCache
from hearback_engine.python_analysis import side_effects
from hearback_engine.python_analysis.calls import Calls, CallSite, function_of
from hearback_engine.python_analysis.modules import Module, Resolver
from hearback_engine.python_analysis.side_effects import CATEGORIES, Effects, RuleSet
from hearback_engine.workspace import Workspace

if TYPE_CHECKING:
    from hearback_engine.graph import FunctionProps, SideEffect
    from hearback_engine.python_analysis.symbols import Symbol

PYTHON = support.FIXTURES_DIR / "python"
CASES = PYTHON / "side_effects_cases.py"

# (rule, confidence, detail, lines of the evidence)
Found = tuple[str, str, str, list[int]]


def summary(effects: list[SideEffect]) -> list[Found]:
    return [
        (e["rule"], e["confidence"], e["detail"], [r["start"]["line"] for r in e["evidence"]])
        for e in effects
    ]


def symbol(module: Module, qualname: str) -> Symbol:
    found = module.symbols.get(f"{module.id}.{qualname}")
    assert found is not None, qualname
    return found


def analyzed(text: str, **others: str) -> tuple[Resolver, Module]:
    """A workspace of m.py with ``text`` and modules named by ``others``."""
    texts = {"/w/m.py": textwrap.dedent(text)}
    texts.update({f"/w/{name}.py": textwrap.dedent(source) for name, source in others.items()})
    workspace = Workspace(SourceCache(), root="/w", files=sorted(texts), texts=texts)
    resolver = Resolver.of(workspace)
    module = resolver.module_at("/w/m.py")
    assert module is not None
    return resolver, module


def effects_in(text: str, qualname: str, ruleset: RuleSet | None = None) -> list[Found]:
    resolver, module = analyzed(text)
    effects = Effects(resolver, ruleset or side_effects.rule_set(None))
    found = effects.of(module, symbol(module, qualname))
    assert found is not None
    return summary(found.side_effects)


def problems(ruleset: RuleSet) -> list[tuple[str, str, object]]:
    """(code, severity, reason) of the diagnostics of a rule set."""
    found: list[Any] = ruleset.diagnostics()
    return [(d["code"], d["severity"], d["args"].get("reason")) for d in found]


def rules_file(rules: list[dict[str, Any]], disable: list[str] | None = None) -> RuleSet:
    document: dict[str, Any] = {"version": 1, "rules": rules}
    if disable is not None:
        document["disable"] = disable
    return side_effects.rule_set({"path": "/w/rules.json", "text": json.dumps(document)})


class Cases:
    """side_effects_cases.py with the rules in force."""

    def __init__(self, ruleset: RuleSet) -> None:
        workspace = Workspace(SourceCache(), root=str(PYTHON), files=[str(CASES)], texts={})
        resolver = Resolver.of(workspace)
        module = resolver.module_at(str(CASES))
        assert module is not None
        self.module = module
        self.effects = Effects(resolver, ruleset)

    def __call__(self, qualname: str) -> list[Found]:
        found = self.effects.of(self.module, symbol(self.module, qualname))
        assert found is not None
        return summary(found.side_effects)

    def complete(self, qualname: str) -> bool:
        found = self.effects.of(self.module, symbol(self.module, qualname))
        assert found is not None
        return found.exceptions.complete

    def categories(self, qualname: str) -> list[str]:
        found = self.effects.of(self.module, symbol(self.module, qualname))
        assert found is not None
        return [effect["category"] for effect in found.side_effects]


@pytest.fixture(scope="module")
def cases() -> Cases:
    return Cases(side_effects.rule_set(None))


# --- One function per category (P1-084) ---------------------------------------------------------

CATEGORY_CASES: dict[str, list[Found]] = {
    "output_print": [("output.print", "certain", "print", [20, 21])],
    "logging_logger": [
        ("logging.logger-methods", "inferred", "logger.info", [25]),
        ("logging.module-functions", "certain", "logging.warning", [26]),
    ],
    "file_open": [("file.open", "certain", "open", [30])],
    "file_path": [("file.path-methods", "inferred", "path.write_text", [35])],
    "network_request": [("network.http-functions", "certain", "requests.get", [39])],
    "network_session": [("network.http-verbs", "inferred", "session.post", [43])],
    "subprocess_run": [("subprocess.module-functions", "certain", "subprocess.run", [47])],
    "database_query": [
        ("database.connect", "certain", "sqlite3.connect", [51]),
        ("database.execute-methods", "inferred", "connection.execute", [52]),
        ("database.transaction-methods", "inferred", "connection.commit", [53]),
    ],
    "write_stream": [("write.write-methods", "inferred", "stream.write", [57])],
    "environment_change": [
        ("environment.variables", "certain", "os.environ", [61, 62]),
        ("environment.working-directory", "certain", "os.chdir", [63]),
    ],
    "global_state": [
        ("global-state.global-assignment", "certain", "counter", [68]),
        ("global-state.module-mutation", "inferred", "REGISTRY", [69]),
        ("global-state.interpreter", "certain", "sys.path.insert", [70]),
        ("global-state.module-mutation", "certain", "sys.excepthook", [71]),
        ("global-state.module-mutation", "certain", "Service.instances", [72]),
    ],
    "argument_mutation": [
        ("argument-mutation.parameter", "certain", "items", [76]),
        ("argument-mutation.parameter", "certain", "options", [77]),
        ("argument-mutation.parameter", "inferred", "numbers", [78]),
        ("argument-mutation.parameter", "inferred", "values", [80]),
    ],
}


@pytest.mark.parametrize(("qualname", "expected"), CATEGORY_CASES.items())
def test_one_function_per_category(cases: Cases, qualname: str, expected: list[Found]) -> None:
    assert cases(qualname) == expected


def test_the_cases_cover_every_category(cases: Cases) -> None:
    found = {category for name in CATEGORY_CASES for category in cases.categories(name)}
    assert found == set(CATEGORIES)


def test_a_side_effect_carries_its_rule() -> None:
    resolver, module = analyzed("def f():\n    print('x')\n")
    found = Effects(resolver, side_effects.rule_set(None)).of(module, symbol(module, "f"))
    assert found is not None
    assert found.side_effects == [
        {
            "category": "output",
            "rule": "output.print",
            "description": "Writes to standard output with print().",
            "confidence": "certain",
            "detail": "print",
            "evidence": [
                {
                    "file": "/w/m.py",
                    "start": {"line": 1, "character": 4},
                    "end": {"line": 1, "character": 14},
                }
            ],
        }
    ]


@pytest.mark.parametrize(
    "qualname", ["audit", "audited", "pure", "shadowed", "Service.__init__", "Service.nested"]
)
def test_code_without_side_effects(cases: Cases, qualname: str) -> None:
    assert cases(qualname) == []


def test_methods_and_nested_functions(cases: Cases) -> None:
    assert cases("Service.fetch") == [
        ("logging.logger-methods", "inferred", "self._log.debug", [123]),
        ("network.request-methods", "inferred", "self.client.request", [125]),
    ]
    assert cases("Service.fetch_twice") == [("output.print", "certain", "print", [128, 130])]
    assert cases("Service.static") == [("argument-mutation.parameter", "inferred", "items", [134])]
    assert cases("Service.nested.inner") == [
        ("network.request-methods", "inferred", "self.client.request", [138])
    ]


def test_a_method_of_an_expression_matches(cases: Cases) -> None:
    assert cases("unknown_callees") == [
        ("file.path-methods", "inferred", "Path(name).read_text", [111])
    ]


def test_completeness_follows_the_calls(cases: Cases) -> None:
    # Builtins, packages and workspace functions whose code is complete are known callees.
    for name in ("output_print", "network_request", "audited", "Service.__init__"):
        assert cases.complete(name), name
    # A parameter, a value of unknown type or an expression may call anything, and so may a
    # workspace function that calls one.
    for name in ("pure", "shadowed", "unknown_callees", "network_session", "Service.nested"):
        assert not cases.complete(name), name


def test_add_to_sets_the_four_props(cases: Cases) -> None:
    found = cases.effects.of(cases.module, symbol(cases.module, "output_print"))
    assert found is not None
    props: FunctionProps = {"async": False, "decorators": []}
    found.add_to(props)
    assert props["sideEffects"] == found.side_effects
    assert props["sideEffectsComplete"] is True
    assert props["raises"] == []
    assert props["catches"] == []


def test_only_functions_have_effects(cases: Cases) -> None:
    assert cases.effects.of(cases.module, symbol(cases.module, "Service")) is None


# --- The rules file (P1-084, P1-086) ------------------------------------------------------------


def test_a_custom_file_adds_a_rule_and_disables_a_built_in_one() -> None:
    ruleset = rules_file(
        [
            {
                "id": "team.audit-log",
                "category": "logging",
                "description": "Writes the audit log.",
                "calls": ["side_effects_cases.audit"],
            }
        ],
        disable=["output.print"],
    )
    assert problems(ruleset) == []
    custom = Cases(ruleset)
    assert custom("audited") == [("team.audit-log", "certain", "audit", [91])]
    assert custom("output_print") == []
    assert custom("Service.fetch_twice") == []
    # The other built-in rules still apply.
    assert custom("file_open") == [("file.open", "certain", "open", [30])]


def test_broken_json_keeps_the_built_in_rules() -> None:
    ruleset = side_effects.rule_set({"path": "/w/rules.json", "text": '{"version": 1, "rules": ['})
    assert problems(ruleset) == [("rules-file-invalid", "warning", "invalidJson")]
    assert Cases(ruleset)("output_print") == [("output.print", "certain", "print", [20, 21])]


def test_an_invalid_file_is_ignored_as_a_whole() -> None:
    ruleset = rules_file(
        [{"id": "team.x", "category": "nothing", "description": "x", "calls": ["x"]}],
        disable=["output.print"],
    )
    assert problems(ruleset) == [("rules-file-invalid", "warning", "schemaViolation")]
    assert Cases(ruleset)("output_print") == [("output.print", "certain", "print", [20, 21])]


def test_detectors_can_be_disabled(cases: Cases) -> None:
    ruleset = rules_file(
        [],
        disable=[
            "global-state.global-assignment",
            "global-state.module-mutation",
            "argument-mutation.parameter",
        ],
    )
    custom = Cases(ruleset)
    assert custom("global_state") == [
        ("global-state.interpreter", "certain", "sys.path.insert", [70])
    ]
    assert custom("argument_mutation") == []
    assert custom("Service.static") == []
    assert cases("argument_mutation") != []


def test_a_rule_caps_the_confidence() -> None:
    ruleset = rules_file(
        [
            {
                "id": "team.print",
                "category": "output",
                "description": "Prints.",
                "calls": ["builtins.print"],
                "confidence": "inferred",
            }
        ],
        disable=["output.print"],
    )
    assert effects_in("def f():\n    print(1)\n", "f", ruleset) == [
        ("team.print", "inferred", "print", [1])
    ]


def test_a_prefix_matches_every_name_below_it() -> None:
    ruleset = rules_file(
        [
            {
                "id": "team.metrics",
                "category": "network",
                "description": "Sends metrics.",
                "calls": ["metrics.*"],
            }
        ]
    )
    text = """\
        import metrics
        import metricsx

        def f():
            metrics.emit("a")
            metrics.client.send("b")
            metricsx.emit("c")
            metrics("d")
        """
    assert effects_in(text, "f", ruleset) == [
        ("team.metrics", "certain", "metrics.emit", [4]),
        ("team.metrics", "certain", "metrics.client.send", [5]),
    ]


def test_names_match_many_prefixes_in_rule_order() -> None:
    """A rules file of 1 MiB holds about 90,000 prefixes; comparing every call's name with each
    made a request ten times slower. The matcher looks each dotted prefix of the name up."""
    many = [f"p{i}.*" for i in range(50_000)]
    ruleset = rules_file(
        [
            {"id": "team.b", "category": "network", "description": "B.", "calls": ["a.b.*"]},
            {"id": "team.many", "category": "file", "description": "M.", "calls": many},
            {"id": "team.a", "category": "output", "description": "A.", "calls": ["a.*", "a.b.c"]},
        ]
    )
    matcher = side_effects.Matcher.of(ruleset)
    assert [rule.id for rule in matcher.by_name("a.b.c")] == ["team.a", "team.b"]
    assert [rule.id for rule in matcher.by_name("a.b")] == ["team.a"]
    assert [rule.id for rule in matcher.by_name("p49999.x")] == ["team.many"]
    assert matcher.by_name("p1") == []
    started = time.perf_counter()
    for index in range(20_000):
        matcher.by_name(f"q{index}.module.function")
    assert time.perf_counter() - started < 2  # about 100 s before


def test_rules_that_name_the_same_call_match_once_each() -> None:
    ruleset = rules_file(
        [
            {
                "id": "team.both",
                "category": "network",
                "description": "Sends.",
                "calls": ["metrics.emit", "metrics.*"],
            }
        ]
    )
    text = "import metrics\n\ndef f():\n    metrics.emit()\n"
    assert effects_in(text, "f", ruleset) == [("team.both", "certain", "metrics.emit", [3])]


# --- Rules on calls -----------------------------------------------------------------------------


def test_imports_and_aliases_resolve() -> None:
    text = """\
        import os as system
        from subprocess import run as execute
        from builtins import print as show

        def f():
            system.remove("x")
            execute(["ls"])
            show("y")
        """
    assert effects_in(text, "f") == [
        ("file.os-changes", "certain", "system.remove", [5]),
        ("subprocess.module-functions", "certain", "execute", [6]),
        ("output.print", "certain", "show", [7]),
    ]


def test_a_guarded_import_is_inferred() -> None:
    text = """\
        try:
            import httpx as http
        except ImportError:
            import requests as http

        def f(url):
            http.get(url)
        """
    assert effects_in(text, "f") == [("network.http-functions", "inferred", "http.get", [6])]


def test_a_name_that_shadows_a_builtin_does_not_match() -> None:
    text = """\
        def print(*args):
            return args

        def f(make):
            print("x")
            open = make()
            open("y")
        """
    assert effects_in(text, "f") == []


def test_a_workspace_function_is_not_matched_by_its_effects() -> None:
    text = """\
        def log(message):
            print(message)

        def f():
            log("x")
        """
    assert effects_in(text, "f") == []
    assert effects_in(text, "log") == [("output.print", "certain", "print", [1])]


def test_receiver_names_limit_method_rules() -> None:
    text = """\
        class C:
            def __init__(self, logger, printer, session):
                self.logger = logger
                self.printer = printer
                self.session = session

            def f(self, handler):
                self.logger.info("a")
                self.printer.info("b")
                handler.get("c")
                self.session.get("d")
                self.session.commit()
        """
    assert effects_in(text, "C.f") == [
        ("logging.logger-methods", "inferred", "self.logger.info", [7]),
        ("network.http-verbs", "inferred", "self.session.get", [10]),
        ("database.transaction-methods", "inferred", "self.session.commit", [11]),
    ]


def test_methods_of_known_types_do_not_match_method_rules() -> None:
    text = """\
        import requests

        def f(parts, path):
            ", ".join(parts).write("x")
            [].append(1)
            requests.session().get(path)
            requests.get(path)
            "text".write("y")
        """
    # A method on an expression (a call's result) has an unknown receiver; a literal's does not.
    assert effects_in(text, "f") == [
        ("write.write-methods", "inferred", '", ".join(parts).write', [3]),
        ("network.http-functions", "certain", "requests.get", [6]),
    ]


def test_a_method_rule_skips_workspace_methods() -> None:
    text = """\
        class Store:
            def write(self, data):
                return data

            def save(self, data):
                self.write(data)
        """
    assert effects_in(text, "Store.save") == []


def test_items_of_named_objects_are_calls_of_setitem() -> None:
    text = """\
        import os
        import sys
        from os import environ

        def f(value):
            environ["A"] = value
            del os.environ["B"]
            sys.modules["fake"] = value
            os.environ.update(C=value)
            os.environ.get("D")
            value["E"] = 1
        """
    # The detail of an item is the container; that of a call is the callee as written.
    assert effects_in(text, "f") == [
        ("environment.variables", "certain", "environ", [5]),
        ("environment.variables", "certain", "os.environ", [6]),
        ("global-state.interpreter", "certain", "sys.modules", [7]),
        ("environment.variables", "certain", "os.environ.update", [8]),
        ("argument-mutation.parameter", "certain", "value", [10]),
    ]


def test_lambdas_and_comprehensions_count_nested_functions_do_not() -> None:
    text = """\
        def f(items):
            handler = lambda item: print(item)
            [print(item) for item in items]

            def inner():
                open("x")

            return handler
        """
    assert effects_in(text, "f") == [("output.print", "certain", "print", [1, 2])]


# --- Detectors ----------------------------------------------------------------------------------


def test_global_assignments() -> None:
    text = """\
        total = 0
        names = []

        def f(value):
            global total, names
            total = value
            total += 1
            names = [n for n in [total]]
            del names

        def g():
            total = 1
            return total

        def h():
            global total
            return [total for total in range(3)]
        """
    assert effects_in(text, "f") == [
        ("global-state.global-assignment", "certain", "total", [5, 6]),
        ("global-state.global-assignment", "certain", "names", [7, 8]),
    ]
    assert effects_in(text, "g") == []
    assert effects_in(text, "h") == []


def test_module_state_changes() -> None:
    text = """\
        import config
        import json

        CACHE = {}
        SETTINGS = {"a": {}}

        class Registry:
            items = []

            @classmethod
            def add(cls, item):
                cls.items.append(item)

        def helper():
            pass

        def f(key):
            CACHE[key] = 1
            CACHE.clear()
            SETTINGS["a"]["b"] = 2
            SETTINGS["a"].update(c=3)
            config.DEBUG = True
            config.flags.append(key)
            json.dumps(key)
            Registry.items.append(key)
            Registry.add(key)
            helper.calls = 1
            del CACHE[key]
        """
    # Assigning or deleting is certain, a mutating method inferred; the places of one changed
    # object are one side effect, certain when one of them is. A call of a module's, a class's
    # or a function's own function is not a change of it.
    assert effects_in(text, "f") == [
        ("global-state.module-mutation", "certain", "CACHE", [17, 18, 27]),
        ("global-state.module-mutation", "certain", 'SETTINGS["a"]', [19, 20]),
        ("global-state.module-mutation", "certain", "config.DEBUG", [21]),
        ("global-state.module-mutation", "inferred", "config.flags", [22]),
        ("global-state.module-mutation", "inferred", "Registry.items", [24]),
        ("global-state.module-mutation", "certain", "helper.calls", [26]),
    ]
    assert effects_in(text, "Registry.add") == []


def test_local_names_are_not_module_state() -> None:
    text = """\
        CACHE = {}

        def make():
            return {}

        def f(rows):
            CACHE = {}
            CACHE["a"] = 1
            local = []
            local.append(1)
            local[0] = 2
            for row in rows:
                pass
            [cache.clear() for cache in [CACHE]]
            make().items.append(1)
            make().value = 2

            def inner():
                pass

            inner.calls = 1
            missing.value = 3
            return CACHE, local
        """
    # Neither a local variable, nor what a call returns, nor a nested function, nor a name that
    # nothing defines is module state.
    assert effects_in(text, "f") == []


def test_parameter_changes() -> None:
    text = """\
        from typing import Any

        def f(items: list[int], mapping: dict, text: str, other: Any, plain, /, *, key):
            items.append(1)
            mapping.update(a=1)
            text.upper()
            other.append(1)
            plain.data.append(1)
            plain.value = 2
            del key.attribute
            items.copy()
            [plain.append(1) for plain in [[]]]
            items.update(2)

        class C:
            def m(self, items):
                self.items = items
                self.items.append(1)
                items.extend([1])
        """
    # upper() changes nothing, and a list has no update method: those calls only read.
    assert effects_in(text, "f") == [
        ("argument-mutation.parameter", "certain", "items", [3]),
        ("argument-mutation.parameter", "certain", "mapping", [4]),
        ("argument-mutation.parameter", "inferred", "other", [6]),
        ("argument-mutation.parameter", "certain", "plain", [7, 8]),
        ("argument-mutation.parameter", "certain", "key", [9]),
    ]
    # The receiver's attributes are not a parameter's object.
    assert effects_in(text, "C.m") == [("argument-mutation.parameter", "inferred", "items", [18])]


def test_a_rebound_parameter_is_inferred() -> None:
    text = """\
        def f(items, mapping):
            if not items:
                items = []
            items.append(1)
            mapping["a"] = 1
            for mapping in [{}]:
                pass
        """
    assert effects_in(text, "f") == [
        ("argument-mutation.parameter", "inferred", "items", [3]),
        ("argument-mutation.parameter", "inferred", "mapping", [4]),
    ]


def test_a_nested_function_changes_its_own_parameters_only() -> None:
    text = """\
        def f(items):
            def inner(values):
                items.append(1)
                values.append(2)

            return inner
        """
    assert effects_in(text, "f.inner") == [
        ("argument-mutation.parameter", "inferred", "values", [3])
    ]


# --- Calls --------------------------------------------------------------------------------------


def sites_in(text: str, qualname: str) -> list[CallSite]:
    resolver, module = analyzed(text)
    function = function_of(module, symbol(module, qualname))
    assert function is not None
    return Calls(resolver).of(function)


def kinds(found: list[CallSite]) -> list[tuple[str, str | None, bool]]:
    """(kind, id of the workspace function that runs, unknown_receiver)."""
    return [
        (site.kind, site.function.id if site.function else None, site.unknown_receiver)
        for site in found
    ]


def test_function_of_methods_and_nested_functions() -> None:
    text = """\
        class C:
            def m(self):
                def inner():
                    def deeper():
                        pass

                def rebinds(self):
                    pass

                return inner, rebinds

            @classmethod
            def k(cls):
                pass

            @staticmethod
            def s():
                pass

            @property
            def p(self):
                def getter():
                    pass

                return getter

        def top():
            def inner():
                pass
        """
    _, module = analyzed(text)

    def of(qualname: str) -> tuple[str | None, str | None, bool] | None:
        function = function_of(module, symbol(module, qualname))
        if function is None:
            return None
        cls = function.cls.id if function.cls else None
        return cls, function.receiver, function.method

    assert of("C.m") == ("py:m.C", "self", True)
    assert of("C.m.inner") == ("py:m.C", "self", False)
    assert of("C.m.inner.deeper") == ("py:m.C", "self", False)
    assert of("C.m.rebinds") == ("py:m.C", None, False)
    assert of("C.k") == ("py:m.C", "cls", True)
    assert of("C.s") == ("py:m.C", None, True)
    assert of("C.p") is None
    assert of("C.p.getter") == ("py:m.C", "self", False)
    assert of("top") == (None, None, False)
    assert of("top.inner") == (None, None, False)
    assert of("C") is None


def test_callee_kinds() -> None:
    text = """\
        import json

        class Plain:
            pass

        class Built:
            def __init__(self):
                pass

        class Derived(Built):
            pass

        class Outside(json.JSONEncoder):
            pass

        def helper():
            pass

        def f(callback, handlers, key):
            helper()
            Plain()
            Built()
            Derived()
            Outside()
            json.dumps(key)
            len(key)
            callback()
            handlers[key]()
            missing()
            "-".join(key)
            key.strip()
        """
    assert kinds(sites_in(text, "f")) == [
        ("workspace", "py:m.helper", False),
        ("named", None, False),
        ("workspace", "py:m.Built.__init__", False),
        ("workspace", "py:m.Built.__init__", False),
        ("named", None, False),
        ("named", None, False),
        ("named", None, False),
        ("unknown", None, False),
        ("unknown", None, False),
        ("unknown", None, False),
        ("named", None, False),
        ("unknown", None, True),
    ]


def test_receiver_calls_follow_the_mro() -> None:
    text = """\
        import json

        class Base:
            def save(self):
                pass

        class Child(Base):
            def save(self):
                super().save()
                super(Child, self).save()
                self.save()
                self.missing()
                super(Base, self).save()
                self.name()

            @property
            def name(self):
                return "child"

            def odd(self, other, super):
                super().save()

            def wrong(self, other):
                super(Child).save()
                super(Child, other).save()

            @staticmethod
            def static(self):
                self.save()
                super().save()

            def nested(self):
                def inner():
                    super().save()
                    self.save()

                return inner

        class Encoder(json.JSONEncoder):
            def default(self, value):
                self.encode(value)
                return super().default(value)
        """
    # Each super() is a call of the builtin, after the call of its member.
    assert kinds(sites_in(text, "Child.save")) == [
        ("workspace", "py:m.Base.save", False),
        ("named", None, False),
        ("workspace", "py:m.Base.save", False),
        ("named", None, False),
        ("workspace", "py:m.Child.save", False),
        ("unknown", None, True),
        ("unknown", None, True),
        ("named", None, False),
        # Calling a property calls what it returns.
        ("unknown", None, False),
    ]
    # A super that is no builtin, or super() with arguments other than the class and the
    # receiver, is an unknown callee.
    assert kinds(sites_in(text, "Child.odd")) == [("unknown", None, True), ("unknown", None, False)]
    assert kinds(sites_in(text, "Child.wrong")) == [
        ("unknown", None, True),
        ("named", None, False),
        ("unknown", None, True),
        ("named", None, False),
    ]
    # A static method has no receiver; super() works in the method itself only.
    assert kinds(sites_in(text, "Child.static")) == [
        ("unknown", None, True),
        ("unknown", None, True),
        ("named", None, False),
    ]
    assert kinds(sites_in(text, "Child.nested.inner")) == [
        ("unknown", None, True),
        ("named", None, False),
        ("workspace", "py:m.Child.save", False),
    ]
    # A method that a class outside the workspace provides is named, and method rules apply.
    assert kinds(sites_in(text, "Encoder.default")) == [
        ("named", None, True),
        ("named", None, True),
        ("named", None, False),
    ]


def test_calls_are_kept_for_the_request() -> None:
    resolver, module = analyzed("def f():\n    print(1)\n")
    function = function_of(module, symbol(module, "f"))
    assert function is not None
    calls = Calls(resolver)
    assert calls.of(function) is calls.of(function)
