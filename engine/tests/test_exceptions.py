"""Exceptions of functions (P1-087, P1-149, P1-150, ADR 014): raises, handlers, propagation
along calls and completeness.

retrying_client.py is the specification's example and exc_chain.py holds the other cases; the
rest are inline. Lines are zero-based.
"""

from __future__ import annotations

import sys
import textwrap
import time
from typing import TYPE_CHECKING, Any

import pytest
import support

from hearback_engine.cache import SourceCache
from hearback_engine.python_analysis.calls import Calls, function_of
from hearback_engine.python_analysis.exceptions import Exceptions, FunctionExceptions
from hearback_engine.python_analysis.modules import Module, Resolver
from hearback_engine.rpc import CancelToken, RequestCancelledError
from hearback_engine.workspace import Workspace

if TYPE_CHECKING:
    from hearback_engine.graph import ExceptionInfo

PYTHON = support.FIXTURES_DIR / "python"


class Analyzed:
    """The exceptions of the functions of one module."""

    def __init__(self, workspace: Workspace, path: str, *, limit: int | None = None) -> None:
        resolver = Resolver.of(workspace)
        module = resolver.module_at(path)
        assert module is not None
        self.module: Module = module
        calls = Calls(resolver)
        self.exceptions = Exceptions(calls) if limit is None else Exceptions(calls, limit=limit)

    def __call__(self, qualname: str) -> FunctionExceptions:
        symbol = self.module.symbols.get(f"{self.module.id}.{qualname}")
        assert symbol is not None, qualname
        function = function_of(self.module, symbol)
        assert function is not None
        return self.exceptions.of(function)


def fixture(name: str, **options: Any) -> Analyzed:
    path = str(PYTHON / f"{name}.py")
    workspace = Workspace(SourceCache(), root=str(PYTHON), files=[path], texts={})
    return Analyzed(workspace, path, **options)


def inline(text: str, **options: Any) -> Analyzed:
    path = "/w/m.py"
    texts = {path: textwrap.dedent(text)}
    workspace = Workspace(SourceCache(), root="/w", files=[path], texts=texts)
    return Analyzed(workspace, path, **options)


# (type, confidence, via, lines of the evidence)
Info = tuple[str, str, list[str] | None, list[int]]


def infos(found: list[ExceptionInfo]) -> list[Info]:
    return [
        (
            info["type"],
            info["confidence"],
            info.get("via"),
            [where["start"]["line"] for where in info.get("evidence", [])],
        )
        for info in found
    ]


def chain(*names: str) -> list[str]:
    return [f"py:exc_chain.{name}" for name in names]


@pytest.fixture(scope="module")
def cases() -> Analyzed:
    return fixture("exc_chain")


# --- The specification's example (P1-087, P1-149, P1-150) ---------------------------------------


def test_the_retrying_client() -> None:
    client = fixture("retrying_client")
    retry = client("RetryingClient._request_with_retry")
    assert infos(retry.raises) == [("RuntimeError", "certain", None, [30])]
    assert retry.raises[0]["target"] == "py:builtins.RuntimeError"
    assert infos(retry.catches) == [("TimeoutError", "certain", None, [28])]
    assert retry.catches[0]["target"] == "py:builtins.TimeoutError"
    # get may raise RuntimeError through _request_with_retry.
    get = client("RetryingClient.get")
    assert infos(get.raises) == [
        (
            "RuntimeError",
            "inferred",
            ["py:retrying_client.RetryingClient._request_with_retry"],
            [20],
        )
    ]
    assert get.catches == []
    # _send calls self.session.request, a value of unknown type.
    for name in ("_send", "_request_with_retry", "get", "call_by_name"):
        assert not client(f"RetryingClient.{name}").complete, name
    assert client("RetryingClient._log_retry").complete


# --- Raises and handlers ------------------------------------------------------------------------


def test_own_raises(cases: Analyzed) -> None:
    found = cases("fetch")
    assert infos(found.raises) == [
        ("ValueError", "certain", None, [24]),
        ("RetryError", "certain", None, [25]),
    ]
    assert [info.get("target") for info in found.raises] == [
        "py:builtins.ValueError",
        "py:exc_chain.RetryError",
    ]
    assert found.complete
    assert found.handled == []


def test_exceptions_propagate_along_calls(cases: Analyzed) -> None:
    assert infos(cases("load").raises) == [
        ("RetryError", "inferred", chain("fetch"), [29]),
        ("ValueError", "inferred", chain("fetch"), [29]),
    ]


def test_a_handler_catches_subclasses(cases: Analyzed) -> None:
    found = cases("guarded")
    assert infos(found.raises) == [("ValueError", "inferred", chain("load", "fetch"), [34])]
    assert infos(found.handled) == [("RetryError", "inferred", chain("load", "fetch"), [34])]
    assert infos(found.catches) == [("ChainError", "certain", None, [35])]
    assert found.catches[0]["target"] == "py:exc_chain.ChainError"


def test_a_handler_that_raises_another_class(cases: Analyzed) -> None:
    found = cases("partly_guarded")
    assert infos(found.raises) == [
        ("ValueError", "inferred", chain("load", "fetch"), [41]),
        ("RuntimeError", "certain", None, [43]),
    ]
    assert infos(found.handled) == [("RetryError", "inferred", chain("load", "fetch"), [41])]


def test_a_bare_raise_re_raises_the_handler_classes(cases: Analyzed) -> None:
    found = cases("logged")
    assert infos(found.raises) == [
        ("RetryError", "inferred", chain("load", "fetch"), [48]),
        ("ValueError", "inferred", chain("load", "fetch"), [48]),
        ("Exception", "certain", None, [51]),
    ]
    assert found.handled == []


def test_a_bare_except_catches_everything(cases: Analyzed) -> None:
    found = cases("catch_all")
    assert found.raises == []
    assert infos(found.handled) == [
        ("RetryError", "inferred", chain("fetch"), [56]),
        ("ValueError", "inferred", chain("fetch"), [56]),
    ]
    assert found.catches == [
        {
            "type": "BaseException",
            "confidence": "certain",
            "target": "py:builtins.BaseException",
            "evidence": [
                {
                    "file": str(PYTHON / "exc_chain.py"),
                    "start": {"line": 57, "character": 4},
                    "end": {"line": 57, "character": 10},
                }
            ],
        }
    ]


def test_a_tuple_of_classes(cases: Analyzed) -> None:
    found = cases("tuple_handler")
    assert infos(found.raises) == [
        ("KeyError", "certain", None, [65]),
        ("ValueError", "certain", None, [65]),
    ]
    assert infos(found.catches) == [
        ("ValueError", "certain", None, [64]),
        ("KeyError", "certain", None, [64]),
        ("json.JSONDecodeError", "certain", None, [66]),
    ]
    assert found.catches[2]["target"] == "py:json.JSONDecodeError"


def test_raising_the_bound_name_re_raises(cases: Analyzed) -> None:
    # The own raise of ValueError wins over the one propagated from fetch.
    assert infos(cases("reraise_name").raises) == [
        ("RetryError", "inferred", chain("fetch"), [72]),
        ("ValueError", "certain", None, [74]),
    ]


def test_nested_try_statements(cases: Analyzed) -> None:
    found = cases("nested_try")
    assert infos(found.raises) == [("ValueError", "inferred", chain("fetch"), [80])]
    assert infos(found.handled) == [("RetryError", "inferred", chain("fetch"), [80])]
    assert infos(found.catches) == [
        ("KeyError", "certain", None, [81]),
        ("ChainError", "certain", None, [83]),
    ]


def test_a_call_in_a_handler_is_not_protected_by_it(cases: Analyzed) -> None:
    found = cases("in_handler")
    # via is the shortest chain.
    assert infos(found.raises) == [
        ("ValueError", "inferred", chain("fetch"), [90, 92]),
        ("RetryError", "inferred", chain("fetch"), [92]),
    ]
    assert found.handled == []


def test_a_lambda_may_run_outside_the_try(cases: Analyzed) -> None:
    assert infos(cases("lambda_boundary").raises) == [
        ("RetryError", "inferred", chain("fetch"), [129]),
        ("ValueError", "inferred", chain("fetch"), [129]),
    ]


def test_recursion_reaches_a_fixed_point(cases: Analyzed) -> None:
    assert infos(cases("recursive").raises) == [("LookupError", "certain", None, [99])]
    assert infos(cases("mutual").raises) == [("LookupError", "inferred", chain("recursive"), [103])]


def test_a_long_call_chain_is_solved_in_linear_work() -> None:
    """Rounds over every function in the order of their ids moved a change one call per round:
    2,000 functions that call the next took 10 s."""
    count = 1_900  # below the 2,000 functions one request solves
    text = "".join(f"def f{i}():\n    return f{i + 1}()\n\n" for i in range(count))
    text += f"def f{count}():\n    raise KeyError\n"
    analyzed = inline(text)
    started = time.perf_counter()
    found = analyzed("f0")
    assert time.perf_counter() - started < 5  # 10 s before; a quarter second on a laptop
    assert [info["type"] for info in found.raises] == ["KeyError"]
    assert found.complete


def test_the_order_of_requests_does_not_matter() -> None:
    first, second = fixture("exc_chain"), fixture("exc_chain")
    names = ("mutual", "recursive", "guarded", "load", "fetch", "in_handler")
    results = {name: first(name) for name in names}
    for name in reversed(names):
        assert second(name) == results[name], name


def test_classes_from_outside_the_workspace(cases: Analyzed) -> None:
    found = cases("external_error")
    assert infos(found.raises) == [("requests.HTTPError", "certain", None, [107])]
    assert found.raises[0]["target"] == "py:requests.HTTPError"
    # A workspace class whose base comes from outside is caught by a handler of that base.
    based = cases("external_based")
    assert based.raises == []
    assert infos(based.handled) == [("ExternalBased", "certain", None, [112])]


def test_computed_and_undefined_classes(cases: Analyzed) -> None:
    found = cases("computed")
    assert infos(found.raises) == [
        ("error", "certain", None, [119]),
        ("factory()", "certain", None, [120]),
    ]
    assert all("target" not in info for info in found.raises)
    assert {text: reason.code for text, reason in found.unresolved.items()} == {
        "error": "computed-class",
        "factory()": "computed-class",
    }
    undefined = cases("undefined")
    assert infos(undefined.raises) == [("MissingError", "certain", None, [124])]
    assert {text: reason.code for text, reason in undefined.unresolved.items()} == {
        "MissingError": "undefined-name"
    }


def test_completeness_is_transitive(cases: Analyzed) -> None:
    assert not cases("calls_unknown").complete
    assert not cases("reaches_unknown").complete
    assert cases("guarded").complete
    assert cases("recursive").complete


def test_a_constructor_runs_init(cases: Analyzed) -> None:
    assert infos(cases("Resource.__init__").raises) == [("ValueError", "certain", None, [145])]
    for name, line in (("Resource.reopen", 149), ("open_resource", 153)):
        assert infos(cases(name).raises) == [
            ("ValueError", "inferred", chain("Resource.__init__"), [line])
        ], name


def test_the_limit_leaves_functions_unknown() -> None:
    limited = fixture("exc_chain", limit=1)
    found = limited("load")
    assert found.raises == []
    assert not found.complete
    # A later request solves the functions beyond the limit on their own.
    assert len(limited("fetch").raises) == 2
    assert limited("fetch").complete


def test_a_cancelled_request_stops() -> None:
    path = str(PYTHON / "exc_chain.py")
    workspace = Workspace(SourceCache(), root=str(PYTHON), files=[path], texts={})
    resolver = Resolver.of(workspace)
    module = resolver.module_at(path)
    assert module is not None
    symbol = module.symbols.get("py:exc_chain.load")
    assert symbol is not None
    function = function_of(module, symbol)
    assert function is not None
    token = CancelToken()
    token.cancel()
    exceptions = Exceptions(Calls(resolver), support.analysis_job("python/classAnatomy", token))
    with pytest.raises(RequestCancelledError):
        exceptions.of(function)


# --- Matching handlers --------------------------------------------------------------------------


def test_python_classes_match_by_issubclass() -> None:
    analyzed = inline(
        """\
        def f(key):
            try:
                raise KeyError(key)
            except LookupError:
                pass

        def g(key):
            try:
                raise KeyError(key)
            except ValueError:
                pass

        def h(key):
            try:
                raise TimeoutError(key)
            except OSError:
                pass
        """
    )
    assert analyzed("f").raises == []
    assert infos(analyzed("f").handled) == [("KeyError", "certain", None, [2])]
    assert infos(analyzed("g").raises) == [("KeyError", "certain", None, [8])]
    assert analyzed("h").raises == []


def test_the_first_matching_handler_decides() -> None:
    analyzed = inline(
        """\
        def f():
            try:
                raise KeyError("a")
            except LookupError:
                raise
            except KeyError:
                pass

        def g():
            try:
                raise KeyError("a")
            except ValueError:
                raise
            except Exception:
                pass
        """
    )
    # The bare raise re-raises the handler's class.
    assert infos(analyzed("f").raises) == [
        ("KeyError", "certain", None, [2]),
        ("LookupError", "certain", None, [4]),
    ]
    assert infos(analyzed("g").raises) == [("ValueError", "certain", None, [12])]
    assert infos(analyzed("g").handled) == [("KeyError", "certain", None, [10])]


def test_workspace_hierarchies_match_through_the_mro() -> None:
    analyzed = inline(
        """\
        import vendor

        class AppError(Exception):
            pass

        class NotFound(AppError, KeyError):
            pass

        class Unrelated(Exception):
            pass

        class Strange(vendor.Base):
            pass

        def f():
            try:
                raise NotFound()
            except KeyError:
                pass

        def g():
            try:
                raise NotFound()
            except Unrelated:
                raise
            except AppError:
                pass

        def h():
            try:
                raise Strange()
            except vendor.Base:
                pass

        def k():
            try:
                raise vendor.Problem()
            except AppError:
                raise
            except vendor.Problem:
                pass
        """
    )
    assert analyzed("f").raises == []
    assert infos(analyzed("f").handled) == [("NotFound", "certain", None, [16])]
    # NotFound's hierarchy is known and lacks Unrelated: the next handler decides.
    assert infos(analyzed("g").raises) == [("Unrelated", "certain", None, [24])]
    assert infos(analyzed("g").handled) == [("NotFound", "certain", None, [22])]
    assert analyzed("h").raises == []
    # A class from outside is no workspace class, and it matches its own name.
    assert infos(analyzed("k").raises) == [("AppError", "certain", None, [38])]
    assert infos(analyzed("k").handled) == [("vendor.Problem", "certain", None, [36])]


def test_classes_from_outside_maybe_match_other_classes() -> None:
    analyzed = inline(
        """\
        import vendor

        class AppError(OSError):
            pass

        class Strange(vendor.Base):
            pass

        def f():
            try:
                raise OSError()
            except vendor.Error:
                raise
            except Exception:
                pass

        def g():
            try:
                raise AppError()
            except vendor.Error:
                raise
            except Exception:
                pass

        def h():
            try:
                raise Strange()
            except KeyError:
                raise
            except Exception:
                pass

        def k():
            try:
                raise vendor.Error()
            except ValueError:
                raise
            except BaseException:
                pass
        """
    )
    # vendor.Error may be an alias of OSError, Strange's bases are unknown, and vendor.Error
    # may derive from ValueError: a handler that maybe matches and re-raises lets them out.
    assert infos(analyzed("f").raises) == [
        ("OSError", "certain", None, [10]),
        ("vendor.Error", "certain", None, [12]),
    ]
    assert infos(analyzed("g").raises) == [
        ("AppError", "certain", None, [18]),
        ("vendor.Error", "certain", None, [20]),
    ]
    assert infos(analyzed("h").raises) == [
        ("Strange", "certain", None, [26]),
        ("KeyError", "certain", None, [28]),
    ]
    assert infos(analyzed("k").raises) == [
        ("vendor.Error", "certain", None, [34]),
        ("ValueError", "certain", None, [36]),
    ]


def test_inferred_classes_only_maybe_match() -> None:
    analyzed = inline(
        """\
        try:
            from fast import Error
        except ImportError:
            from slow import Error

        def f():
            try:
                raise Error()
            except Error:
                pass

        def g():
            try:
                raise Error()
            except BaseException:
                pass

        def h():
            try:
                raise ValueError()
            except Error:
                raise
        """
    )
    assert infos(analyzed("f").raises) == [("Error", "inferred", None, [7])]
    assert analyzed("g").raises == []
    # A handler that may match and re-raises lets the class through.
    assert infos(analyzed("h").raises) == [
        ("ValueError", "certain", None, [19]),
        ("Error", "inferred", None, [21]),
    ]


def test_unresolved_classes_only_maybe_match() -> None:
    analyzed = inline(
        """\
        def f(error):
            try:
                raise error
            except Exception:
                pass

        def g(kind):
            try:
                raise ValueError()
            except kind:
                pass

        def h(kinds):
            try:
                raise ValueError()
            except kinds[0]:
                pass
        """
    )
    assert infos(analyzed("f").raises) == [("error", "certain", None, [2])]
    assert infos(analyzed("g").raises) == [("ValueError", "certain", None, [8])]
    assert infos(analyzed("g").catches) == [("kind", "certain", None, [9])]
    assert analyzed("g").unresolved["kind"].code == "computed-class"
    assert infos(analyzed("h").raises) == [("ValueError", "certain", None, [14])]
    assert analyzed("h").unresolved["kinds[0]"].code == "computed-class"


def test_a_handled_class_raised_elsewhere_is_raised() -> None:
    analyzed = inline(
        """\
        def fetch():
            raise KeyError()

        def f():
            try:
                raise KeyError()
            except KeyError:
                pass
            raise KeyError()

        def g():
            try:
                fetch()
                fetch()
            except KeyError:
                pass
            return fetch()
        """
    )
    assert infos(analyzed("f").raises) == [("KeyError", "certain", None, [8])]
    assert analyzed("f").handled == []
    assert infos(analyzed("g").raises) == [("KeyError", "inferred", ["py:m.fetch"], [16])]
    assert analyzed("g").handled == []


def test_calls_that_are_handled_twice() -> None:
    analyzed = inline(
        """\
        def fetch():
            raise KeyError()

        def g():
            try:
                fetch()
                fetch()
            except KeyError:
                pass
        """
    )
    assert infos(analyzed("g").handled) == [("KeyError", "inferred", ["py:m.fetch"], [5, 6])]


def test_raises_outside_a_handler_and_nested_handlers() -> None:
    analyzed = inline(
        """\
        def f():
            raise

        def g():
            try:
                pass
            except KeyError as error:
                try:
                    pass
                except ValueError:
                    raise error

        def h():
            try:
                raise KeyError()
            except KeyError:
                def later():
                    raise

                return later
        """
    )
    assert analyzed("f").raises == []
    assert infos(analyzed("g").raises) == [("KeyError", "certain", None, [10])]
    # A raise in a nested function does not re-raise the handler's exception.
    assert analyzed("h").raises == []
    assert infos(analyzed("h").handled) == [("KeyError", "certain", None, [14])]
    assert analyzed("h.later").raises == []


def test_python_classes_are_those_of_the_interpreter() -> None:
    analyzed = inline(
        """\
        def f():
            try:
                raise ExceptionGroup("x", [])
            except Exception:
                pass
        """
    )
    found = analyzed("f")
    if sys.version_info >= (3, 11):
        assert found.raises == []
        assert infos(found.handled) == [("ExceptionGroup", "certain", None, [2])]
    else:
        assert infos(found.raises) == [("ExceptionGroup", "certain", None, [2])]
        assert found.unresolved["ExceptionGroup"].code == "undefined-name"


@pytest.mark.skipif(sys.version_info < (3, 11), reason="except* needs Python 3.11")
def test_except_star() -> None:
    analyzed = inline(
        """\
        def f():
            try:
                raise ValueError()
            except* ValueError:
                pass
        """
    )
    assert analyzed("f").raises == []
    assert infos(analyzed("f").catches) == [("ValueError", "certain", None, [3])]
