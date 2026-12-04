"""Module names, the import table and resolution (P1-031, P1-063, P1-069, ADR 013)."""

from __future__ import annotations

import ast
import importlib.util
import itertools
import os
import sys
import textwrap
from pathlib import Path
from typing import Any

import pytest
import support

from hearback_engine import graph
from hearback_engine.cache import SourceCache
from hearback_engine.python_analysis import modules, source, symbols
from hearback_engine.python_analysis.modules import (
    ModuleMap,
    ModuleName,
    Resolver,
    SourceRoots,
    Target,
)
from hearback_engine.workspace import MAX_FILE_BYTES, FileProblem, Workspace

PYTHON = support.FIXTURES_DIR / "python"
SRC_LAYOUT = PYTHON / "ws_src_layout"
IMPORTS = PYTHON / "ws_imports"


def files(root: Path) -> list[str]:
    return sorted(str(path) for path in root.rglob("*.py"))


def resolver(root: Path, *, texts: dict[str, str | None] | None = None) -> Resolver:
    workspace = Workspace(SourceCache(), root=str(root), files=files(root), texts=texts)
    return Resolver.of(workspace)


def loaded(found: Resolver, name: str) -> modules.Module:
    module = found.module(name)
    assert module is not None, f"{name} not in {list(found.modules)}"
    return module


def resolve(found: Resolver, module: str, name: str, scope: str | None = None) -> Target:
    """``name`` (dotted) used in the symbol ``scope`` of ``module``, by default at module level."""
    analyzed = loaded(found, module)
    symbol = analyzed.symbols.module if scope is None else analyzed.symbols.get(scope)
    assert symbol is not None, scope
    return found.resolve_dotted(analyzed, symbol, name)


def summary(target: Target) -> tuple[str, str | None, str]:
    return target.kind, target.id, target.confidence


def reason(target: Target) -> tuple[str, Any] | None:
    return None if target.reason is None else (target.reason.code, target.reason.args)


def write(root: Path, *paths: str) -> list[str]:
    for path in paths:
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text("", encoding="utf-8")
    return [str(root / path) for path in paths]


# --- Module names (P1-031) --------------------------------------------------------------------


def test_module_names_in_a_src_layout() -> None:
    roots = SourceRoots(str(SRC_LAYOUT))
    names = {
        Path(path).relative_to(SRC_LAYOUT).as_posix(): roots.locate(path)
        for path in files(SRC_LAYOUT)
    }
    assert names == {
        "src/shop/__init__.py": (ModuleName("shop", is_package=True), 0),
        "src/shop/models.py": (ModuleName("shop.models"), 0),
        "src/shop/orders.py": (ModuleName("shop.orders"), 0),
        "src/nsroot/plugins/csv_export.py": (ModuleName("nsroot.plugins.csv_export"), 0),
        "scripts/run.py": (ModuleName("scripts.run"), 1),
        "tool.py": (ModuleName("tool"), 1),
    }


def test_a_loose_file_uses_its_stem() -> None:
    loose = str(PYTHON / "ids_cases.py")
    assert SourceRoots(str(SRC_LAYOUT)).locate(loose) == (ModuleName("ids_cases"), 2)
    assert SourceRoots(None).module_name(loose) == ModuleName("ids_cases")


def test_a_file_outside_every_root_gets_its_package_chain(tmp_path: Path) -> None:
    deep, init, loose = write(tmp_path, "pkg/sub/deep.py", "pkg/sub/__init__.py", "loose.py")
    write(tmp_path, "pkg/__init__.py")
    roots = SourceRoots(None)
    assert roots.module_name(deep) == ModuleName("pkg.sub.deep")
    assert roots.module_name(init) == ModuleName("pkg.sub", is_package=True)
    assert roots.module_name(loose) == ModuleName("loose")


def test_a_root_that_is_a_package_contributes_its_chain(tmp_path: Path) -> None:
    init, core, sub = write(
        tmp_path, "outer/mypkg/__init__.py", "outer/mypkg/core.py", "outer/mypkg/a/b.py"
    )
    write(tmp_path, "outer/__init__.py")
    roots = SourceRoots(str(tmp_path / "outer" / "mypkg"))
    assert roots.module_name(init) == ModuleName("outer.mypkg", is_package=True)
    assert roots.module_name(core) == ModuleName("outer.mypkg.core")
    assert roots.module_name(sub) == ModuleName("outer.mypkg.a.b")


def test_src_with_an_init_file_is_an_ordinary_package(tmp_path: Path) -> None:
    app, init, other = write(tmp_path, "src/app.py", "src/__init__.py", "other.py")
    roots = SourceRoots(str(tmp_path))
    assert roots.locate(app) == (ModuleName("src.app"), 0)
    assert roots.module_name(init) == ModuleName("src", is_package=True)
    assert roots.module_name(other) == ModuleName("other")


def test_directories_below_a_root_need_no_init_file() -> None:
    mapped = ModuleMap(SourceRoots(str(SRC_LAYOUT)), files(SRC_LAYOUT))
    assert mapped.namespace("nsroot")
    assert mapped.namespace("nsroot.plugins")
    assert not mapped.namespace("shop")
    assert mapped.is_package("shop")
    assert not mapped.is_package("shop.orders")
    assert mapped.owns("nsroot.anything")
    assert not mapped.owns("json")
    assert list(mapped) == [
        "nsroot.plugins.csv_export",
        "scripts.run",
        "shop",
        "shop.models",
        "shop.orders",
        "tool",
    ]


def test_module_names_are_nfkc_normalized(tmp_path: Path) -> None:
    roots = SourceRoots(str(tmp_path))
    assert roots.module_name(str(tmp_path / "\ufb01le.py")) == ModuleName("file")  # 'fi' ligature
    assert roots.module_name(str(tmp_path / "größe.py")) == ModuleName("größe")


def test_suffixes_and_odd_names(tmp_path: Path) -> None:
    roots = SourceRoots(str(tmp_path))
    assert roots.module_name(str(tmp_path / "tool.pyw")) == ModuleName("tool")
    assert roots.module_name(str(tmp_path / "Script.PY")) == ModuleName("Script")
    assert roots.module_name(str(tmp_path / "my-scripts" / "run.py")) == ModuleName(
        "my-scripts.run"
    )
    assert roots.module_name(str(tmp_path / "__init__.py")) == ModuleName("__init__")
    assert roots.module_name(str(tmp_path / "a" / ".." / "b.py")) == ModuleName("b")


def test_paths_compare_like_the_host(tmp_path: Path) -> None:
    roots = SourceRoots(str(tmp_path / "Folder"))
    other_case = str(tmp_path / "folder" / "shop" / "orders.py")
    expected = ModuleName("shop.orders") if modules._FOLD_CASE else ModuleName("orders")
    assert roots.module_name(other_case) == expected


def test_a_module_map_prefers_packages_then_the_deeper_root(tmp_path: Path) -> None:
    module_file, package_init, src_init, root_init = write(
        tmp_path, "shop.py", "shop/__init__.py", "src/lib/__init__.py", "lib/__init__.py"
    )
    mapped = ModuleMap(SourceRoots(str(tmp_path)), [module_file, root_init, package_init, src_init])
    assert mapped.file("shop") == package_init
    assert mapped.file("lib") == src_init
    assert mapped.name_of(module_file) == ModuleName("shop")
    assert mapped.name_of(str(tmp_path / "elsewhere.py")) == ModuleName("elsewhere")


def test_files_that_imports_cannot_reach(tmp_path: Path) -> None:
    """Their ids equal those of the file or the external node that imports reach (ADR 013), so
    the call graph and the module graph have to know them."""
    paths = write(
        tmp_path,
        "shop.py",
        "shop/__init__.py",
        "sys.py",
        "sys_tools/run.py",
        "types/models.py",
        "google/portion.py",
        "app.py",
    )
    module_file, package_init, builtin, *_ = paths
    mapped = ModuleMap(SourceRoots(str(tmp_path)), paths)
    reached = {
        Path(path).relative_to(tmp_path).as_posix(): mapped.reachable(path) for path in paths
    }
    assert reached == {
        "shop.py": False,  # the package wins
        "shop/__init__.py": True,
        "sys.py": False,  # the builtin module wins
        "sys_tools/run.py": True,
        "types/models.py": False,  # the standard library's types wins over the directory
        "google/portion.py": True,
        "app.py": True,
    }
    assert mapped.name_of(module_file).id == mapped.name_of(package_init).id == "py:shop"
    found = Resolver(mapped, lambda path: None)
    assert found.resolve_module("sys").id == mapped.name_of(builtin).id == "py:sys"
    assert not mapped.reachable(str(tmp_path / "elsewhere.py"))  # not in the file set


def test_the_fixtures_hold_no_modules_that_share_ids() -> None:
    """The fixtures avoid files that imports cannot reach, and the names of the standard library
    and the builtin modules, which differ between Python versions and builds."""
    reserved = modules.STDLIB_MODULES | modules.BUILTIN_MODULES
    for folder in sorted(path for path in PYTHON.iterdir() if path.is_dir()):
        paths = files(folder)
        mapped = ModuleMap(SourceRoots(str(folder)), paths)
        for path in paths:
            assert mapped.reachable(path), path
            assert modules.top_level(mapped.name_of(path).name) not in reserved, path
    assert not {path.stem for path in PYTHON.glob("*.py")} & reserved


def test_the_workspace_paths_leave_out_deleted_files() -> None:
    workspace = Workspace(
        SourceCache(),
        root="/w",
        files=["/w/a.py", "/w/gone.py"],
        texts={"/w/gone.py": None, "/w/new.py": "x = 1\n", "/w/a.py": "y = 2\n"},
    )
    assert workspace.paths == ("/w/a.py", "/w/new.py")


def test_the_source_file_is_part_of_the_file_set() -> None:
    sources = SourceCache()
    view = Workspace.of(sources, source={"file": "/w/main.py"}, root="/w", files=["/w/a.py"])
    assert view.paths == ("/w/a.py", "/w/main.py")
    deleted = Workspace.of(sources, source={"file": "/w/a.py", "text": None}, files=["/w/a.py"])
    assert deleted.paths == ()


# --- Relative imports -------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("package", "level", "name"),
    list(itertools.product(["", "a", "a.b", "a.b.c"], [1, 2, 3, 4], [None, "x", "x.y"])),
)
def test_relative_imports_resolve_like_importlib(
    package: str, level: int, name: str | None
) -> None:
    try:
        expected: str | None = importlib.util.resolve_name("." * level + (name or ""), package)
    except (ImportError, ValueError):
        expected = None
    assert modules.resolve_relative(package, level, name) == expected


def test_a_package_is_its_own_package() -> None:
    assert ModuleName("shop", is_package=True).package == "shop"
    assert ModuleName("shop.orders").package == "shop"
    assert ModuleName("tool").package == ""
    assert ModuleName("shop.orders").id == "py:shop.orders"


# --- The import table -------------------------------------------------------------------------


def bindings(module: modules.Module) -> list[tuple[Any, ...]]:
    return [
        (b.name, b.module, b.member, b.bound, b.written, sorted(b.flags))
        for b in module.imports.bindings
    ]


def test_the_import_table_of_every_form() -> None:
    user = loaded(resolver(IMPORTS), "pkg.user")
    assert bindings(user) == [
        ("json", "json", None, "json", "json", []),
        ("os", "os.path", None, "os", "os.path", []),
        ("TYPE_CHECKING", "typing", "TYPE_CHECKING", None, "typing", []),
        ("requests", "requests", None, "requests", "requests", []),
        ("m", "pkg.mod", None, "pkg.mod", "pkg.mod", []),
        ("Engine", "pkg", "Engine", None, "pkg", []),
        ("start", "pkg", "start", None, "pkg", []),
        ("x", "pkg", "x", None, ".", []),
        ("loop", "pkg.cycle_a", "loop", None, ".cycle_a", []),
        ("*", "pkg.helpers", "*", None, ".helpers", ["star"]),
        ("g", "pkg.sub", "f", None, ".sub", []),
        ("EngineType", "pkg.core", "Engine", None, ".core", ["typeOnly"]),
        ("speedup", "pkg.fast", "speedup", None, ".fast", ["conditional"]),
        ("speedup", "pkg.slow", "speedup", None, ".slow", ["conditional"]),
        ("pkg", "pkg.sub", None, "pkg", "pkg.sub", ["deferred"]),
    ]
    main = user.symbols.get("py:pkg.user.main")
    assert main is not None
    assert [b.name for b in user.imports.named(main.node, "pkg")] == ["pkg"]
    assert [b.written for b in user.imports.stars(user.tree)] == [".helpers"]


def module_of(text: str, name: str = "m", *, package: bool = False) -> modules.Module:
    return modules.Module(ModuleName(name, is_package=package), source.parse("/w/m.py", text))


def flags(text: str) -> dict[str, list[str]]:
    return {b.name: sorted(b.flags) for b in module_of(text).imports.bindings}


def test_import_flags() -> None:
    assert flags(
        "import typing\n"
        "if typing.TYPE_CHECKING:\n    import a\nelse:\n    import b\n"
        "try:\n    import c\nexcept ImportError:\n    import d\nelse:\n    import e\n"
        "finally:\n    import f\n"
        "with ctx:\n    import g\n"
        "for i in x:\n    import h\n"
        "match v:\n    case 1:\n        import i\n"
        "def run():\n    if x:\n        import j\n    if TYPE_CHECKING:\n        import k\n"
        "class C:\n    if x:\n        import l\n"
    ) == {
        "typing": [],
        "a": ["typeOnly"],
        "b": ["conditional"],
        "c": ["conditional"],
        "d": ["conditional"],
        "e": ["conditional"],
        "f": [],
        "g": [],
        "h": [],
        "i": ["conditional"],
        "j": ["deferred"],
        "k": ["deferred", "typeOnly"],
        "l": ["conditional"],
    }


# Branches of an elif chain that every supported Python parses inside pytest (3.11 stops near
# 2,990 at the top of the stack) and that still nest deeper than the recursion limit of 1,000.
LONG_CHAIN = 2_500


def test_an_elif_chain_in_a_function_needs_no_recursion() -> None:
    text = (
        "def f(x):\n    if x == 0:\n        return 0\n"
        + "".join(f"    elif x == {i}:\n        return {i}\n" for i in range(1, LONG_CHAIN))
        + "    import os\nimport json\n"
    )
    module = module_of(text)
    assert [s.id for s in module.symbols] == ["py:m", "py:m.f"]
    assert flags(text) == {"os": ["deferred"], "json": []}


def test_an_elif_chain_of_imports_needs_no_recursion() -> None:
    text = (
        "if x == 0:\n    import a0\n"
        + "".join(f"elif x == {i}:\n    import a{i}\n" for i in range(1, LONG_CHAIN))
        + "else:\n    __all__ = ['a0']\n"
    )
    module = module_of(text)
    names = [binding.name for binding in module.imports.bindings]
    assert names == [f"a{i}" for i in range(LONG_CHAIN)]
    assert all(binding.conditional for binding in module.imports.bindings)
    deepest = module.imports.bindings[-1].branch
    assert deepest is not None
    assert (deepest.key, deepest.depth) == ("body", LONG_CHAIN)
    assert module.imports.all_names == ("a0",)  # found in the innermost else block


@pytest.mark.skipif(sys.version_info < (3, 15), reason="lazy imports need Python 3.15")
def test_lazy_imports() -> None:
    assert flags("lazy import json\nlazy from os import path\n") == {
        "json": ["lazy"],
        "path": ["lazy"],
    }


def dynamic(text: str, name: str = "pkg.m") -> list[tuple[Any, ...]]:
    """The dynamic imports of a module: line, flags, the name as written and the module."""
    module = module_of(text, name)
    return [
        (entry.call.lineno - 1, sorted(entry.flags), entry.written, entry.module)
        for entry in module.imports.dynamic
    ]


def test_dynamic_imports() -> None:
    """importlib.import_module() and __import__() with a constant name, as importlib resolves it;
    any other name is computed (None)."""
    assert dynamic(
        "import importlib\n"
        "from importlib import import_module as load\n"
        "CSV = importlib.import_module('plugins.csv_export')\n"
        "def f(name):\n"
        "    import importlib as il\n"
        "    il.import_module(f'plugins.{name}')\n"
        "    return load('.sub', __package__)\n"
        "lazy_loader = lambda: __import__('a.b')\n"
        "if flag:\n"
        "    __import__('q', globals(), locals(), [], 1)\n"
        "importlib.import_module('..up', package='pkg.deep')\n"
        "importlib.import_module('.z')\n"
        "importlib.import_module('.z', package=None)\n"
        "importlib.import_module('.z', package=anchor)\n"
        "importlib.import_module(*args)\n"
        "importlib.import_module(name='kw')\n"
        "importlib.import_module('not a name')\n"
        "__import__('x', level=level)\n"
        "__import__('', level=2)\n"
        "importlib.__import__('legacy')\n"
    ) == [
        (2, ["dynamic"], "plugins.csv_export", "plugins.csv_export"),
        (5, ["deferred", "dynamic"], None, None),
        (6, ["deferred", "dynamic"], ".sub", "pkg.sub"),
        (7, ["deferred", "dynamic"], "a.b", "a.b"),
        (9, ["conditional", "dynamic"], ".q", "pkg.q"),
        (10, ["dynamic"], "..up", "pkg.up"),
        (11, ["dynamic"], ".z", None),  # a relative name needs a package (TypeError)
        (12, ["dynamic"], ".z", None),
        (13, ["dynamic"], None, None),
        (14, ["dynamic"], None, None),
        (15, ["dynamic"], "kw", "kw"),
        (16, ["dynamic"], "not a name", None),
        (17, ["dynamic"], None, None),
        (18, ["dynamic"], "..", None),  # beyond the top-level package
        (19, ["dynamic"], "legacy", "legacy"),
    ]


def test_calls_that_are_no_dynamic_imports() -> None:
    assert (
        dynamic(
            "from mylib import import_module\n"
            "import_module('a')\n"
            "importlib.import_module('b')\n"  # importlib is not imported
            "def import_module(name):\n    pass\n"
            "__import__()\n"  # no name: a TypeError, nothing imported
            "__import__('')\n"  # an empty name: a ValueError
            "loader.import_module('c')\n"
        )
        == []
    )
    # A module whose text names no importer is not walked at all.
    assert dynamic("import importlib\nload = importlib.util.find_spec\nload('a')\n") == []


def test_the_import_of_a_function_scope_names_the_importer() -> None:
    assert dynamic(
        "import_module = None\n"
        "def f():\n"
        "    from importlib import import_module\n"
        "    return import_module('a')\n"
        "class C:\n"
        "    from importlib import import_module as load\n"
        "    plugin = load('b')\n"
        "    def g(self):\n"
        "        return load('c')\n"  # the class scope is invisible to its methods
    ) == [(3, ["deferred", "dynamic"], "a", "a"), (6, ["dynamic"], "b", "b")]


def test_dynamic_imports_in_deep_expressions_need_no_recursion() -> None:
    text = "import importlib\n"
    text += "y = " + " + ".join(["importlib.import_module('m')"] * 3_000) + "\n"
    found = dynamic(text)
    assert len(found) == 3_000
    assert found[0] == (1, ["dynamic"], "m", "m")


@pytest.mark.parametrize(
    ("text", "names"),
    [
        ("x = 1\n", None),
        ("__all__ = ['a', 'b']\n", ("a", "b")),
        ("__all__: list[str] = ('a',)\n__all__ += ['b']\n", ("a", "b")),
        ("__all__ = []\n__all__.append('a')\n__all__.extend(['b', 'c'])\n", ("a", "b", "c")),
        ("__all__ = ['a']\nif x:\n    __all__ += ['b']\n", ("a", "b")),
        ("__all__ = base.__all__ + ['a']\n", None),
        ("__all__ = ['a', name]\n", None),
        ("__all__ = ['a']\n__all__.remove('a')\n", None),
        ("__all__ += ['a']\n", None),
        ("__all__ = ['a']\n__all__.append(name)\n", None),
        ("__all__ = ['a']\n__all__ -= ['a']\n", None),
    ],
)
def test_a_static_all(text: str, names: tuple[str, ...] | None) -> None:
    assert module_of(text).imports.all_names == names


def test_exports_of_a_star_import() -> None:
    assert module_of("__all__ = ['a']\ndef a(): pass\ndef b(): pass\n").exports() == {"a"}
    module = module_of("import os\nfrom x import y as _z\ndef a(): pass\n_b = 1\nc = 2\n")
    assert module.exports() == {"os", "a", "c"}


@pytest.mark.parametrize(
    ("header", "name", "canonical"),
    [
        ("from typing import overload", "overload", "typing.overload"),
        ("import typing as t", "t.overload", "typing.overload"),
        ("import os.path", "os.path.join", "os.path.join"),
        ("from .deco import traced", "traced", "pkg.deco.traced"),
        ("from functools import cached_property as cp", "cp", "functools.cached_property"),
        ("", "property", "builtins.property"),
        ("", "staticmethod", "builtins.staticmethod"),
        ("", "own_decorator", "own_decorator"),
        ("from ... import beyond", "beyond", "beyond"),
    ],
)
def test_canonical_names_through_the_module_imports(header: str, name: str, canonical: str) -> None:
    module = module_of(f"{header}\n", "pkg.mod")
    assert module.imports.canonical(name) == canonical


# --- Resolution in a src layout (P1-031) ------------------------------------------------------


def test_from_shop_orders_import_order_service_resolves_into_src() -> None:
    found = resolver(SRC_LAYOUT)
    target = resolve(found, "scripts.run", "OrderService")
    assert summary(target) == ("symbol", "py:shop.orders.OrderService", "certain")
    assert target.name == "shop.orders.OrderService"
    assert target.module is not None
    assert target.module.file == str(SRC_LAYOUT / "src" / "shop" / "orders.py")
    # The same class through the package's re-export and an alias.
    assert summary(resolve(found, "scripts.run", "Service")) == summary(target)


def test_namespace_packages_resolve() -> None:
    found = resolver(SRC_LAYOUT)
    module = resolve(found, "scripts.run", "csv_export")
    assert summary(module) == ("module", "py:nsroot.plugins.csv_export", "certain")
    assert summary(resolve(found, "scripts.run", "csv_export.export")) == (
        "symbol",
        "py:nsroot.plugins.csv_export.export",
        "certain",
    )
    package = found.resolve_module("nsroot.plugins")
    assert summary(package) == ("package", "py:nsroot.plugins", "certain")
    assert summary(found.member(package, "csv_export")) == summary(module)
    # Another portion of the namespace outside the workspace may provide it.
    missing = found.member(package, "missing")
    assert summary(missing) == ("external", "py:nsroot", "inferred")
    assert (missing.name, missing.group) == ("nsroot.plugins.missing", "thirdParty")


def test_namespace_directories_lose_to_the_standard_library(tmp_path: Path) -> None:
    """A directory without __init__.py is a namespace portion, which loses to every regular
    module of its name wherever it lies on sys.path (PEP 420), the standard library's too."""
    write(tmp_path, "types/models.py", "code/x.py", "calendar/y.py")
    (tmp_path / "app.py").write_text(
        "import types\nimport code\nimport types.models\nfrom types import SimpleNamespace\n"
        "from calendar import *\n",
        encoding="utf-8",
    )
    found = resolver(tmp_path)
    assert not found.modules.owns("types")
    for name in ("types", "types.SimpleNamespace", "SimpleNamespace", "code.interact"):
        target = resolve(found, "app", name)
        assert (target.kind, target.group, target.confidence) == ("external", "stdlib", "certain")
    assert resolve(found, "app", "types").id == "py:types"
    # Python finds the standard library's types module, which has no submodule models.
    assert resolve(found, "app", "types.models").id == "py:types"
    monthrange = resolve(found, "app", "monthrange")
    assert summary(monthrange) == ("external", "py:calendar", "inferred")


def test_modules_below_a_namespace_package_may_come_from_other_portions(tmp_path: Path) -> None:
    write(tmp_path, "google/myapp/x.py", "pkg/__init__.py", "pkg/ns/y.py")
    (tmp_path / "app.py").write_text(
        "import google.protobuf\nfrom google.protobuf import message\nimport google.myapp.x\n"
        "from google.protobuf.text_format import *\nimport pkg.ns.gone\n",
        encoding="utf-8",
    )
    found = resolver(tmp_path)
    for name in ("google.protobuf", "message", "Parse"):
        target = resolve(found, "app", name)
        assert summary(target) == ("external", "py:google", "inferred"), name
        assert target.group == "thirdParty"
    assert summary(resolve(found, "app", "google.myapp.x")) == (
        "module",
        "py:google.myapp.x",
        "certain",
    )
    # Below a regular package nothing else adds modules.
    assert reason(found.resolve_module("pkg.ns.gone")) == (
        "module-not-found",
        {"module": "pkg.ns.gone"},
    )


def test_where_an_import_leads(tmp_path: Path) -> None:
    """ModuleMap.locate(), on which resolve_module() and the module graph build."""
    write(tmp_path, "google/myapp/x.py", "pkg/__init__.py", "pkg/ns/y.py", "types/z.py", "app.py")
    mapped = ModuleMap(SourceRoots(str(tmp_path)), files(tmp_path))
    assert {
        name: mapped.locate(name)
        for name in (
            "app",
            "pkg",
            "pkg.ns.y",
            "pkg.ns",
            "google",
            "google.myapp",
            "pkg.gone",
            "pkg.ns.gone",
            "google.protobuf",
            "json",
            "sys",
            "types",
            "types.z",
            "requests",
        )
    } == {
        "app": "module",
        "pkg": "module",
        "pkg.ns.y": "module",
        "pkg.ns": "package",
        "google": "package",
        "google.myapp": "package",
        "pkg.gone": "missing",
        "pkg.ns.gone": "missing",
        "google.protobuf": "portion",
        "json": "external",
        "sys": "external",
        "types": "external",  # the standard library wins over a namespace directory
        "types.z": "external",
        "requests": "external",
    }


def test_path_keys_compare_like_the_host(monkeypatch: pytest.MonkeyPatch) -> None:
    folder = modules.path_key(str(Path("/w", "shop")))
    assert modules.path_key(str(Path("/w", "shop")) + os.sep) == folder
    assert modules.path_key(str(Path("/w", "x", "..", "shop"))) == folder
    # Linux compares case-sensitively; Windows and macOS fold the case.
    assert (modules.path_key(str(Path("/W", "Shop"))) == folder) is modules._FOLD_CASE
    monkeypatch.setattr(modules, "_FOLD_CASE", True)
    assert modules.path_key(str(Path("/W", "Shop"))) == folder


def test_an_absolute_import_inside_the_package() -> None:
    found = resolver(SRC_LAYOUT)
    target = resolve(found, "shop.orders", "Order")
    assert summary(target) == ("symbol", "py:shop.models.Order", "certain")
    method = resolve(found, "shop.orders", "Order.total")
    assert summary(method) == ("symbol", "py:shop.models.Order.total", "certain")


# --- The import forms of P1-069 ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("expression", "expected"),
    [
        ("m.func", "py:pkg.mod.func"),  # import pkg.mod as m
        ("g", "py:pkg.sub.f"),  # from .sub import f as g
        ("x.helper", "py:pkg.x.helper"),  # from . import x
        ("Engine", "py:pkg.core.Engine"),  # re-exported by pkg/__init__.py
        ("start", "py:pkg.core.run"),  # re-exported under another name
        ("Engine.run", "py:pkg.core.Engine.run"),
        ("pkg.sub.f", "py:pkg.sub.f"),  # a deferred import pkg.sub inside main()
    ],
)
def test_import_forms_resolve_to_the_right_functions(expression: str, expected: str) -> None:
    target = resolve(resolver(IMPORTS), "pkg.user", expression, "py:pkg.user.main")
    assert summary(target) == ("symbol", expected, "certain")


def test_from_dot_import_x_is_the_submodule() -> None:
    found = resolver(IMPORTS)
    assert summary(resolve(found, "pkg.user", "x")) == ("module", "py:pkg.x", "certain")
    assert summary(resolve(found, "pkg", "x")) == ("module", "py:pkg.x", "certain")
    assert summary(resolve(found, "pkg.user", "m")) == ("module", "py:pkg.mod", "certain")


def test_a_deferred_import_binds_only_inside_its_function() -> None:
    found = resolver(IMPORTS)
    assert reason(resolve(found, "pkg.user", "pkg")) == ("undefined-name", {"name": "pkg"})
    assert summary(resolve(found, "pkg.user", "pkg", "py:pkg.user.main")) == (
        "module",
        "py:pkg",
        "certain",
    )


def test_star_imports_are_inferred() -> None:
    found = resolver(IMPORTS)
    target = resolve(found, "pkg.user", "fmt", "py:pkg.user.main")
    assert summary(target) == ("symbol", "py:pkg.helpers.fmt", "inferred")
    hidden = resolve(found, "pkg.user", "hidden", "py:pkg.user.main")
    assert reason(hidden) == ("undefined-name", {"name": "hidden"})


def test_alternative_imports_prefer_workspace_code_and_are_inferred() -> None:
    target = resolve(resolver(IMPORTS), "pkg.user", "speedup", "py:pkg.user.main")
    assert summary(target) == ("symbol", "py:pkg.slow.speedup", "inferred")


ALTERNATIVES = (
    "try:\n    from ._speedups import impl\nexcept ImportError:\n    from ._pure import impl\n"
)


def test_alternative_imports_in_a_function_resolve_as_at_module_level(tmp_path: Path) -> None:
    write(tmp_path, "pkg/__init__.py")
    (tmp_path / "pkg" / "_speedups.py").write_text("def impl(): pass\n", encoding="utf-8")
    (tmp_path / "pkg" / "_pure.py").write_text("def impl(): pass\n", encoding="utf-8")
    nested = "".join(f"    {line}\n" for line in ALTERNATIVES.splitlines())
    (tmp_path / "pkg" / "use.py").write_text(
        ALTERNATIVES
        + f"def run():\n{nested}    impl()\n"
        + "def plain():\n    from ._pure import impl\n    impl()\n"
        + "def maybe():\n    if fast:\n        from ._pure import impl\n    return impl\n"
        + "def typed():\n    if TYPE_CHECKING:\n        from ._pure import impl\n    return impl\n",
        encoding="utf-8",
    )
    found = resolver(tmp_path)
    alternative = ("symbol", "py:pkg._speedups.impl", "inferred")
    assert summary(resolve(found, "pkg.use", "impl")) == alternative
    assert summary(resolve(found, "pkg.use", "impl", "py:pkg.use.run")) == alternative
    pure = "py:pkg._pure.impl"
    assert summary(resolve(found, "pkg.use", "impl", "py:pkg.use.plain")) == (
        "symbol",
        pure,
        "certain",
    )
    # The only binding may not run, so the name may be unbound: inferred.
    assert summary(resolve(found, "pkg.use", "impl", "py:pkg.use.maybe")) == (
        "symbol",
        pure,
        "inferred",
    )
    assert summary(resolve(found, "pkg.use", "impl", "py:pkg.use.typed")) == (
        "symbol",
        pure,
        "certain",
    )


def test_guarded_imports_in_every_scope() -> None:
    blocks = (
        "if a:\n    import a1\nelse:\n    import a2\n"
        "try:\n    import b1\nexcept E:\n    import b2\nelse:\n    import b3\n"
        "finally:\n    import b4\n"
        "match v:\n    case 1:\n        import c1\n"
        "for x in y:\n    import d1\nwith c:\n    import d2\n"
        "if TYPE_CHECKING:\n    import e1\nelse:\n    import e2\n"
        "if a:\n    for x in y:\n        import f1\n"
    )
    names = ["a1", "a2", "b1", "b2", "b3", "b4", "c1", "d1", "d2", "e1", "e2", "f1"]
    expected = {name: name in {"a1", "a2", "b1", "b2", "b3", "c1", "e2", "f1"} for name in names}
    text = (
        blocks
        + "def f():\n"
        + textwrap.indent(blocks, "    ")
        + "class C:\n"
        + textwrap.indent(blocks, "    ")
        + "if a:\n    class D:\n"
        + textwrap.indent(blocks, "        ")
    )
    module = module_of(text)
    by_scope: dict[str, dict[str, bool]] = {}
    for binding in module.imports.bindings:
        scope = getattr(binding.scope, "name", "module")
        by_scope.setdefault(scope, {})[binding.name] = binding.guarded
    # A class body is a scope of its own: the if around class D guards none of its imports.
    assert by_scope == {"module": expected, "f": expected, "C": expected, "D": expected}
    # The flag conditional keeps its meaning of the schema: outside functions only.
    in_f = [
        binding for binding in module.imports.bindings if getattr(binding.scope, "name", "") == "f"
    ]
    assert not any(binding.conditional for binding in in_f)


def test_type_checking_imports_are_certain() -> None:
    target = resolve(resolver(IMPORTS), "pkg.user", "EngineType", "py:pkg.user.main")
    assert summary(target) == ("symbol", "py:pkg.core.Engine", "certain")


def test_a_re_export_cycle_ends_unresolved() -> None:
    target = resolve(resolver(IMPORTS), "pkg.user", "loop", "py:pkg.user.main")
    assert target.kind == "unresolved"
    assert reason(target) == ("undefined-name", {"name": "loop", "module": "pkg.cycle_a"})


def test_relative_imports_beyond_the_top_level_package() -> None:
    found = resolver(IMPORTS)
    assert summary(resolve(found, "pkg.deep.inner", "func")) == (
        "symbol",
        "py:pkg.mod.func",
        "certain",
    )
    assert reason(resolve(found, "pkg.deep.inner", "nothing")) == (
        "module-not-found",
        {"module": "...beyond"},
    )
    assert reason(resolve(found, "loose", "nothing")) == ("module-not-found", {"module": "."})


def test_a_missing_workspace_module_is_not_found(tmp_path: Path) -> None:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("from .gone import thing\n", encoding="utf-8")
    (tmp_path / "use.py").write_text(
        "import pkg.absent\nfrom pkg import nothing\n", encoding="utf-8"
    )
    found = resolver(tmp_path)
    assert reason(resolve(found, "pkg", "thing")) == ("module-not-found", {"module": ".gone"})
    assert reason(resolve(found, "use", "pkg.absent")) == (
        "undefined-name",
        {"name": "absent", "module": "pkg"},
    )
    assert reason(resolve(found, "use", "nothing")) == (
        "undefined-name",
        {"name": "nothing", "module": "pkg"},
    )
    assert reason(found.resolve_module("pkg.absent")) == (
        "module-not-found",
        {"module": "pkg.absent"},
    )


def test_a_withheld_module_stays_a_workspace_module(tmp_path: Path) -> None:
    """A dirty document above the engine's limit (WorkspaceFiles.withheld) resolves like a saved
    file above it: a workspace module without a text, not an external node or module-not-found
    as if its file did not exist (ADR 012)."""
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("", encoding="utf-8")
    # The saved versions, which the engine never reads for a withheld document.
    (tmp_path / "pkg" / "big.py").write_text("def saved():\n    pass\n", encoding="utf-8")
    (tmp_path / "helpers.py").write_text("def saved():\n    pass\n", encoding="utf-8")
    (tmp_path / "huge.py").write_bytes(b"#" * (MAX_FILE_BYTES + 1))
    (tmp_path / "use.py").write_text(
        "import helpers\nimport huge\nfrom pkg import big\n", encoding="utf-8"
    )
    paths = files(tmp_path)
    sizes = {str(tmp_path / "helpers.py"): 2_000_000, str(tmp_path / "pkg" / "big.py"): 2_000_000}
    found = Resolver.of(Workspace(SourceCache(), root=str(tmp_path), files=paths, withheld=sizes))
    assert found.modules.file("helpers") == str(tmp_path / "helpers.py")
    for name in ("helpers", "huge", "pkg.big"):
        assert summary(found.resolve_module(name)) == ("module", f"py:{name}", "certain")
    assert summary(resolve(found, "use", "big")) == ("module", "py:pkg.big", "certain")
    big = loaded(found, "pkg.big")
    assert big.source.problem == FileProblem("file-too-large", size=2_000_000)
    # Names in it resolve as in the saved file above the limit, whose text the engine lacks too:
    # the module may define them (inferred), it does not surely lack them.
    for name in ("helpers", "huge"):
        target = resolve(found, "use", f"{name}.saved")
        assert (target.confidence, reason(target)) == (
            "inferred",
            ("module-unavailable", {"module": name, "name": "saved"}),
        )
    assert [d["file"] for d in found.file_problems()] == [
        str(tmp_path / "helpers.py"),
        str(tmp_path / "huge.py"),
        str(tmp_path / "pkg" / "big.py"),
    ]
    assert found.file_problems(besides=str(tmp_path / "huge.py"))[1]["file"] == str(
        tmp_path / "pkg" / "big.py"
    )
    # Left out of the files, both would resolve as if their files did not exist.
    kept = [path for path in paths if path not in sizes]
    dropped = Resolver.of(Workspace(SourceCache(), root=str(tmp_path), files=kept))
    assert dropped.resolve_module("helpers").kind == "external"
    assert reason(dropped.resolve_module("pkg.big")) == (
        "module-not-found",
        {"module": "pkg.big"},
    )


# --- Targets outside the workspace ------------------------------------------------------------


def test_external_targets_collapse_into_their_top_level_package() -> None:
    found = resolver(IMPORTS)
    scope = "py:pkg.user.main"
    dumps = resolve(found, "pkg.user", "json.dumps", scope)
    assert (dumps.kind, dumps.id, dumps.name, dumps.group) == (
        "external",
        "py:json",
        "json.dumps",
        "stdlib",
    )
    join = resolve(found, "pkg.user", "os.path.join", scope)
    assert (join.id, join.name, join.group) == ("py:os", "os.path.join", "stdlib")
    get = resolve(found, "pkg.user", "requests.get", scope)
    assert (get.id, get.name, get.group) == ("py:requests", "requests.get", "thirdParty")
    assert modules.external_group("sys") == "stdlib"
    assert modules.external_group("numpy.linalg") == "thirdParty"


def test_workspace_modules_shadow_the_standard_library_but_not_builtin_modules(
    tmp_path: Path,
) -> None:
    (tmp_path / "json.py").write_text("def dumps(value): return value\n", encoding="utf-8")
    (tmp_path / "sys.py").write_text("path = []\n", encoding="utf-8")
    (tmp_path / "use.py").write_text("import json\nimport sys\n", encoding="utf-8")
    found = resolver(tmp_path)
    assert summary(resolve(found, "use", "json.dumps")) == ("symbol", "py:json.dumps", "certain")
    assert resolve(found, "use", "sys.path").kind == "external"


def test_builtins() -> None:
    found = resolver(IMPORTS)
    printed = resolve(found, "pkg.user", "print", "py:pkg.user.main")
    assert (printed.kind, printed.id, printed.name) == (
        "builtin",
        "py:builtins.print",
        "builtins.print",
    )
    assert resolve(found, "pkg.user", "exit").kind == "builtin"  # added by the site module
    assert resolve(found, "pkg.user", "TimeoutError").name == "builtins.TimeoutError"
    assert resolve(found, "pkg.user", "str.join").name == "builtins.str.join"


def test_a_star_import_from_outside_the_workspace_is_inferred(tmp_path: Path) -> None:
    (tmp_path / "use.py").write_text("from os.path import *\n", encoding="utf-8")
    found = resolver(tmp_path)
    join = resolve(found, "use", "join")
    assert (join.kind, join.id, join.name, join.confidence) == (
        "external",
        "py:os",
        "os.path.join",
        "inferred",
    )
    assert resolve(found, "use", "len").kind == "builtin"


# --- Local scopes (step 1, P1-063) ------------------------------------------------------------


def single(text: str, name: str = "m") -> tuple[Resolver, modules.Module]:
    path = f"/w/{name.replace('.', '/')}.py"
    workspace = Workspace(SourceCache(), root="/w", files=[path], texts={path: text})
    found = Resolver.of(workspace)
    return found, loaded(found, name)


def at(found: Resolver, module: modules.Module, scope: str, name: str) -> Target:
    symbol = module.symbols.get(scope)
    assert symbol is not None, scope
    return found.resolve_dotted(module, symbol, name)


def test_the_call_to_a_closure_is_certain() -> None:
    found = resolver(PYTHON)
    module = loaded(found, "ids_cases")
    assert summary(at(found, module, "py:ids_cases.outer", "inner")) == (
        "symbol",
        "py:ids_cases.outer.inner",
        "certain",
    )
    # From a method of a class nested in the function: the class scope is skipped.
    assert summary(at(found, module, "py:ids_cases.outer.Local.method", "inner")) == (
        "symbol",
        "py:ids_cases.outer.inner",
        "certain",
    )
    assert summary(at(found, module, "py:ids_cases.Price.ranked", "weight")) == (
        "symbol",
        "py:ids_cases.Price.ranked.weight",
        "certain",
    )
    assert summary(at(found, module, "py:ids_cases.Price.ranked.weight", "Price.Currency")) == (
        "symbol",
        "py:ids_cases.Price.Currency",
        "certain",
    )


def test_parameters_and_locals_shadow_module_names() -> None:
    found, module = single(
        "def helper(): pass\n"
        "def run(helper):\n    helper()\n"
        "def other():\n    helper = make()\n    helper()\n"
        "def caller():\n    helper()\n"
    )
    for scope in ("py:m.run", "py:m.other"):
        target = at(found, module, scope, "helper")
        assert (target.kind, reason(target)) == ("value", ("local-value", {"name": "helper"}))
    assert summary(at(found, module, "py:m.caller", "helper")) == (
        "symbol",
        "py:m.helper",
        "certain",
    )


def test_class_scopes_are_visible_only_in_their_body() -> None:
    found = resolver(IMPORTS)
    in_method = resolve(found, "pkg.user", "engine", "py:pkg.user.Service.run")
    assert reason(in_method) == ("undefined-name", {"name": "engine"})
    in_body = resolve(found, "pkg.user", "engine", "py:pkg.user.Service")
    assert summary(in_body) == ("attribute", "py:pkg.user.Service.engine", "certain")


def test_global_and_nonlocal_declarations() -> None:
    found, module = single(
        "def tool(): pass\n"
        "def outer():\n    def tool(): pass\n"
        "    def uses_global():\n        global tool\n        tool = 1\n"
        "    def uses_nonlocal():\n        nonlocal tool\n        tool = 2\n"
    )
    assert at(found, module, "py:m.outer.uses_global", "tool").id == "py:m.tool"
    assert at(found, module, "py:m.outer.uses_nonlocal", "tool").id == "py:m.outer.tool"


def test_the_later_of_a_definition_and_an_import_wins() -> None:
    found, module = single("from json import dumps\ndef dumps(): pass\n")
    assert at(found, module, "py:m", "dumps").id == "py:m.dumps"
    found, module = single("def dumps(): pass\nfrom json import dumps\n")
    assert at(found, module, "py:m", "dumps").id == "py:json"


def test_module_variables_and_module_globals_are_values() -> None:
    found, module = single("handlers = {}\ndef run():\n    return __name__\n")
    assert at(found, module, "py:m.run", "handlers").kind == "value"
    assert at(found, module, "py:m.run", "handlers.get").kind == "value"
    assert at(found, module, "py:m.run", "__name__").name == "m.__name__"
    assert reason(at(found, module, "py:m.run", "missing")) == (
        "undefined-name",
        {"name": "missing"},
    )


def test_names_in_property_accessors_use_their_own_scope() -> None:
    found, module = single(
        "class C:\n    @property\n    def x(self):\n        def helper(): pass\n        return helper\n"
        "    @x.setter\n    def x(self, value):\n        def helper(): pass\n        helper()\n"
    )
    prop = module.symbols.get("py:m.C.x")
    assert prop is not None
    getter = found.resolve_name(module, prop, "helper", node=prop.accessors["get"])
    setter = found.resolve_name(module, prop, "helper", node=prop.accessors["set"])
    assert (getter.id, setter.id) == ("py:m.C.x.helper#1", "py:m.C.x.helper")


@pytest.mark.skipif(sys.version_info < (3, 12), reason="type parameters need Python 3.12")
def test_type_parameters_of_a_generic_class_are_values_in_its_methods() -> None:
    found, module = single("class Box[T]:\n    def get(self) -> T:\n        return T\n")
    assert at(found, module, "py:m.Box.get", "T").kind == "value"


def calls(found: Resolver, module: modules.Module, scope: str) -> dict[str, tuple[Any, ...]]:
    """The calls in the code of ``scope``, as WP06 finds them: each callee as written, with its
    target's kind and id, its confidence and its reason code."""
    symbol = module.symbols.get(scope)
    assert symbol is not None, scope
    found_calls: dict[str, tuple[Any, ...]] = {}
    for part in symbol.nodes:
        for node, inner in symbols.scope_code(part):
            if isinstance(node, ast.Call) and (name := symbols.dotted(node.func)) is not None:
                target = found.resolve_dotted(module, symbol, name, node=part, inner=inner)
                code = None if target.reason is None else target.reason.code
                found_calls[name] = (target.kind, target.id, target.confidence, code)
    return found_calls


LOCAL = ("value", None, "certain", "local-value")
HELPER = ("symbol", "py:m.helper", "certain", None)


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("return [helper() for helper in items]", {"helper": LOCAL}),
        ("return {helper() for helper in items}", {"helper": LOCAL}),
        ("return {helper: helper() for helper in items}", {"helper": LOCAL}),
        ("return list(helper() for helper in items)", {"list": ("builtin",), "helper": LOCAL}),
        (
            "return list(map(lambda helper: helper(), items))",
            {"list": ("builtin",), "map": ("builtin",), "helper": LOCAL},
        ),
        ("return [[cell() for cell in row] for row in items]", {"cell": LOCAL}),
        ("return [row() for row in items for cell in row]", {"row": LOCAL}),
        ("return [(a, b)() for a, (b, *c) in items]", {}),
        # The first iterable and a lambda's defaults run outside them.
        ("return [x for x in helper()]", {"helper": HELPER}),
        ("return [x for helper in items for x in helper()]", {"helper": LOCAL}),
        ("return lambda f=helper(): f()", {"helper": HELPER, "f": LOCAL}),
        ("return lambda: [(helper := g) for g in items] and helper()", {"helper": LOCAL}),
        # A loop variable that shadows nothing is a value too, not an undefined name.
        ("return [fn() for fn in items]", {"fn": LOCAL}),
    ],
)
def test_lambdas_and_comprehensions_bind_their_own_names(
    body: str, expected: dict[str, tuple[Any, ...]]
) -> None:
    found, module = single(f"def helper(): pass\ndef run(items):\n    {body}\n")
    found_calls = calls(found, module, "py:m.run")
    assert {name: found_calls[name][: len(value)] for name, value in expected.items()} == expected
    assert set(found_calls) == set(expected)


def test_a_comprehension_variable_shadows_an_import() -> None:
    found, module = single(
        "import json\ndef run(rows):\n    return [json.dumps(r) for json in rows], json.dumps(rows)\n"
    )
    symbol = module.symbols.get("py:m.run")
    assert symbol is not None
    targets = [
        found.resolve_dotted(module, symbol, "json.dumps", inner=inner)
        for node, inner in symbols.scope_code(symbol.node)
        if isinstance(node, ast.Call)
    ]
    assert [(t.kind, t.name, t.id) for t in targets] == [
        ("value", "json.dumps", None),
        ("external", "json.dumps", "py:json"),
    ]


def test_code_inside_a_class_body_lambda_or_comprehension_skips_the_class() -> None:
    found, module = single(
        "def helper(): pass\n"
        "class C:\n    helper = staticmethod(print)\n    items = [1]\n"
        "    first = [x for x in items]\n    copied = [helper() for _ in items]\n"
        "    later = lambda: helper()\n    own = helper()\n"
    )
    cls = module.symbols.get("py:m.C")
    assert cls is not None
    seen: dict[str, list[tuple[str, str | None, bool]]] = {}
    for node, inner in symbols.scope_code(cls.node):
        if isinstance(node, ast.Name) and node.id in ("items", "helper"):
            target = found.resolve_name(module, cls, node.id, inner=inner)
            seen.setdefault(node.id, []).append((target.kind, target.id, bool(inner)))
    attribute = ("attribute", "py:m.C.helper", False)
    assert seen["helper"][0] == attribute  # helper = staticmethod(print), the assignment
    assert seen["helper"][1:] == [("symbol", "py:m.helper", True)] * 2 + [attribute]
    assert seen["items"] == [("attribute", "py:m.C.items", False)] * 3


@pytest.mark.skipif(sys.version_info < (3, 12), reason="type parameters need Python 3.12")
def test_the_bases_of_a_generic_class_see_its_type_parameters() -> None:
    found, module = single("class Base: pass\nclass Box[T](Base, meta=T): pass\n")
    bases = [
        (node.id, found.resolve_name(module, module.symbols.module, node.id, inner=inner).kind)
        for node, inner in symbols.scope_code(module.tree)
        if isinstance(node, ast.Name) and node.id in ("Base", "T")
    ]
    assert bases == [("Base", "symbol"), ("T", "value")]


def test_the_code_of_a_scope_and_its_inner_scopes() -> None:
    tree = ast.parse(
        "@deco(a)\ndef f(x: ann = default, *, y=kw) -> ret:\n    hidden()\n"
        "class K(base, metaclass=meta):\n    inside()\n"
        "v: annotation = value\n"
        "w = [elt for t in first if cond for u in second]\n"
        "z = lambda p=d: body\n"
    )
    found = {
        node.id: [type(scope).__name__ for scope in inner]
        for node, inner in symbols.scope_code(tree)
        if isinstance(node, ast.Name)
    }
    assert found == {
        "deco": [],
        "a": [],
        "default": [],
        "kw": [],
        "base": [],
        "meta": [],
        "v": [],
        "value": [],
        "w": [],
        "elt": ["ListComp"],
        "t": ["ListComp"],
        "first": [],
        "cond": ["ListComp"],
        "u": ["ListComp"],
        "second": ["ListComp"],
        "z": [],
        "d": [],
        "body": ["Lambda"],
    }


def test_the_code_of_a_scope_needs_no_recursion() -> None:
    text = "def f(a):\n    x = [" + " + ".join(["a"] * 2_500) + " for a in b]\n"
    tree = source.parse("/w/m.py", text).tree
    assert tree is not None
    function = tree.body[0]
    assert isinstance(function, ast.FunctionDef)
    names = [node for node, inner in symbols.scope_code(function) if isinstance(node, ast.Name)]
    assert len(names) == 2_500 + 3  # a x 2,500, the target a, the iterable b and x


@pytest.mark.skipif(sys.version_info < (3, 15), reason="unpacking in comprehensions needs 3.15")
def test_a_dict_comprehension_that_unpacks() -> None:
    tree = source.parse("/w/m.py", "x = {**d for d in ds}\n").tree
    assert tree is not None
    names = [
        (node.id, len(inner))
        for node, inner in symbols.scope_code(tree)
        if isinstance(node, ast.Name)
    ]
    assert names == [("x", 0), ("d", 1), ("d", 1), ("ds", 0)]


def test_walrus_targets_in_a_lambda_bind_in_the_lambda() -> None:
    names = symbols.scope_names(
        function_node("def f():\n    [(lambda: (y := 1)) for _ in z]\n    [(w := 2) for _ in z]\n")
    )
    assert "w" in names.bound
    assert "y" not in names.bound


def function_node(text: str) -> ast.FunctionDef:
    node = ast.parse(text).body[0]
    assert isinstance(node, ast.FunctionDef)
    return node


# --- Class members ----------------------------------------------------------------------------


def test_class_members_in_the_class_body() -> None:
    found, module = single(
        "class C:\n    limit = 3\n    def run(self): pass\n    class Inner: pass\n"
        "class D(C): pass\n"
    )
    assert at(found, module, "py:m", "C.run").id == "py:m.C.run"
    assert at(found, module, "py:m", "C.Inner").id == "py:m.C.Inner"
    limit = at(found, module, "py:m", "C.limit")
    assert (limit.kind, limit.id, limit.name) == ("attribute", "py:m.C.limit", "m.C.limit")
    assert reason(at(found, module, "py:m", "C.missing")) == ("undefined-name", {"name": "missing"})
    # Inherited members follow the MRO.
    assert at(found, module, "py:m", "D.run").id == "py:m.C.run"
    assert at(found, module, "py:m", "D.limit").id == "py:m.C.limit"
    assert reason(at(found, module, "py:m", "D.missing")) == ("undefined-name", {"name": "missing"})
    assert at(found, module, "py:m", "D.__init__").kind == "builtin"
    assert at(found, module, "py:m", "C.run.__name__").kind == "value"


def test_the_inherited_member_hook() -> None:
    class Inheriting(Resolver):
        def inherited_member(self, target: Target, attribute: str) -> Target | None:
            module = self.module("m")
            assert module is not None
            base = module.symbols.get("py:m.C")
            assert base is not None
            return self.class_member(
                Target("symbol", "m.C", "py:m.C", symbol=base, module=module), attribute
            )

    path = "/w/m.py"
    workspace = Workspace(
        SourceCache(),
        root="/w",
        files=[path],
        texts={path: "class C:\n    def run(self): pass\nclass D(C): pass\n"},
    )
    found = Inheriting(ModuleMap.of(workspace), workspace.load)
    module = loaded(found, "m")
    assert at(found, module, "py:m", "D.run").id == "py:m.C.run"


# --- The MRO (P1-062) -------------------------------------------------------------------------


def mro_of(text: str, cls: str) -> modules.Mro:
    found, module = single(text)
    symbol = module.symbols.get(f"py:m.{cls}")
    assert symbol is not None, cls
    return found.mro(module, symbol)


def ids(mro: modules.Mro) -> list[str]:
    return [ref.id for ref in mro.classes]


def test_the_mro_of_a_diamond_is_c3() -> None:
    text = "class A: pass\nclass B(A): pass\nclass C(A): pass\nclass D(B, C): pass\n"
    mro = mro_of(text, "D")
    assert ids(mro) == ["py:m.D", "py:m.B", "py:m.C", "py:m.A", "py:builtins.object"]
    assert mro.error is None
    assert ids(mro_of(text, "A")) == ["py:m.A", "py:builtins.object"]


def test_an_inconsistent_mro_stops_with_cpythons_message() -> None:
    mro = mro_of("class X: pass\nclass Y(X): pass\nclass Z(X, Y): pass\n", "Z")
    assert ids(mro) == ["py:m.Z"]
    assert mro.error == "Cannot create a consistent method resolution order (MRO) for bases X, Y"
    duplicate = mro_of("class X: pass\nclass W(X, X): pass\n", "W")
    assert (ids(duplicate), duplicate.error) == (["py:m.W"], "duplicate base class X")


def test_a_cycle_of_bases_ends_the_mro() -> None:
    # Only modules that import each other can build a cycle: one module's later class is not yet
    # bound when an earlier class statement evaluates its bases.
    texts: dict[str, str | None] = {
        "/w/p.py": "from q import Q\nclass P(Q): pass\n",
        "/w/q.py": "from p import P\nclass Q(P): pass\n",
    }
    workspace = Workspace(SourceCache(), root="/w", files=sorted(texts), texts=texts)
    found = Resolver.of(workspace)
    for name in ("P", "Q"):
        module = loaded(found, name.lower())
        symbol = module.symbols.get(f"py:{name.lower()}.{name}")
        assert symbol is not None
        mro = found.mro(module, symbol)
        assert (ids(mro), mro.error) == (
            [f"py:{name.lower()}.{name}"],
            f"The bases of {name} form a cycle",
        )


def test_a_base_resolves_to_the_binding_before_the_class_statement() -> None:
    # Python evaluates the bases before it binds the class's name.
    texts: dict[str, str | None] = {
        "/w/a.py": "from b import Base\nclass Base(Base):\n    pass\n",
        "/w/b.py": "class Base:\n    pass\n",
    }
    workspace = Workspace(SourceCache(), root="/w", files=sorted(texts), texts=texts)
    found = Resolver.of(workspace)
    module = loaded(found, "a")
    symbol = module.symbols.get("py:a.Base")
    assert symbol is not None
    mro = found.mro(module, symbol)
    assert (ids(mro), mro.error) == (["py:a.Base", "py:b.Base", "py:builtins.object"], None)
    # A redefinition names the definition before it (#1), at module level and in a function.
    found, module = single(
        "class A: pass\nclass A(A): pass\n"
        "def make():\n    class L: pass\n    class L(L): pass\n    return L\n"
    )
    for scope, name in (("py:m", "A"), ("py:m.make", "L")):
        symbol = module.symbols.get(f"{scope}.{name}")
        assert symbol is not None
        assert ids(found.mro(module, symbol))[:2] == [f"{scope}.{name}", f"{scope}.{name}#1"]
    # A class statement before every binding of the name does not see the later ones: a builtin,
    # a value assigned before it, an attribute of an enclosing class body, or nothing.
    found, module = single(
        "class Exception(Exception): pass\n"
        "class Early(Late): pass\n"
        "class Late: pass\n"
        "Made = make()\n"
        "class Made(Made): pass\n"
        "class Outer:\n    Inner = object\n    class Inner(Inner): pass\n"
        "def build():\n    class Local(Local): pass\n    class Local: pass\n"
    )
    bases = {
        name: found.bases(module, symbol)[0].ref
        for name in ("Exception", "Early", "Made", "Outer.Inner", "build.Local#1")
        if (symbol := module.symbols.get(f"py:m.{name}")) is not None
    }
    assert {name: (ref.id, ref.reason and ref.reason.code) for name, ref in bases.items()} == {
        "Exception": ("py:builtins.Exception", None),
        "Early": ("unresolved:py:m.Early/Late", "undefined-name"),
        "Made": ("unresolved:py:m.Made/Made", "local-value"),
        "Outer.Inner": ("unresolved:py:m.Outer.Inner/Inner", "computed-class"),
        "build.Local#1": ("unresolved:py:m.build.Local#1/Local", "undefined-name"),
    }


def test_a_base_sees_only_the_star_imports_before_its_class_statement() -> None:
    texts: dict[str, str | None] = {
        "/w/a.py": (
            "from c import *\nclass A(Base): pass\nfrom b import *\nBase = 1\n"
            "class E(Thing): pass\nfrom json import *\nThing = 1\n"
        ),
        "/w/b.py": "class Base: pass\n",
        "/w/c.py": "class Base: pass\n",
    }
    workspace = Workspace(SourceCache(), root="/w", files=sorted(texts), texts=texts)
    found = Resolver.of(workspace)
    module = loaded(found, "a")
    refs = {
        name: found.bases(module, symbol)[0].ref
        for name in ("A", "E")
        if (symbol := module.symbols.get(f"py:a.{name}")) is not None
    }
    assert {name: (ref.id, ref.confidence) for name, ref in refs.items()} == {
        "A": ("py:c.Base", "inferred"),
        "E": ("unresolved:py:a.E/Thing", "certain"),
    }
    reason = refs["E"].reason
    assert reason is not None and reason.code == "undefined-name"
    # A base that is only inferred makes the rest of the MRO inferred.
    symbol = module.symbols.get("py:a.A")
    assert symbol is not None
    mro = found.mro(module, symbol)
    assert [(ref.id, ref.confidence) for ref in mro.classes] == [
        ("py:a.A", "certain"),
        ("py:c.Base", "inferred"),
        ("py:builtins.object", "inferred"),
    ]


@pytest.mark.skipif(sys.version_info < (3, 12), reason="type parameters need Python 3.12")
def test_a_type_parameter_named_like_a_class_hides_it_from_the_bases() -> None:
    found, module = single(
        "class Base: pass\nclass Box[Base](Base): pass\nclass Bag[T](Base[T]): pass\n"
    )
    refs = {
        name: found.bases(module, symbol)[0].ref
        for name in ("Box", "Bag")
        if (symbol := module.symbols.get(f"py:m.{name}")) is not None
    }
    assert {name: ref.id for name, ref in refs.items()} == {
        "Box": "unresolved:py:m.Box/Base",
        "Bag": "py:m.Base",
    }


def test_bases_outside_the_workspace_and_unresolved_bases() -> None:
    found, module = single(
        "import json\nclass E(json.JSONEncoder): pass\nclass U(make_base()): pass\n"
        "class G(list[int], object): pass\n"
    )
    external = module.symbols.get("py:m.E")
    computed = module.symbols.get("py:m.U")
    generic = module.symbols.get("py:m.G")
    assert external is not None and computed is not None and generic is not None
    assert ids(found.mro(module, external)) == [
        "py:m.E",
        "py:json.JSONEncoder",
        "py:builtins.object",
    ]
    (base,) = found.bases(module, computed)
    assert (base.ref.kind, base.ref.id, base.ref.name) == (
        "unresolved",
        "unresolved:py:m.U/make_base()",
        "make_base()",
    )
    assert base.ref.reason is not None and base.ref.reason.code == "computed-class"
    assert ids(found.mro(module, computed)) == [
        "py:m.U",
        "unresolved:py:m.U/make_base()",
        "py:builtins.object",
    ]
    assert ids(found.mro(module, generic)) == [
        "py:m.G",
        "py:builtins.list",
        "py:builtins.object",
    ]


def member(found: Resolver, module: modules.Module, cls: str, name: str, **kw: Any) -> Target:
    symbol = module.symbols.get(f"py:m.{cls}")
    assert symbol is not None, cls
    return found.receiver_member(module, symbol, name, **kw)


def test_receiver_members_follow_the_mro() -> None:
    found, module = single(
        textwrap.dedent(
            """\
            import json
            class Base:
                limit = 1
                def __init__(self):
                    self.session = None
                    self.__secret = 1
                def run(self): pass
                @property
                def value(self): return 1
            class Child(Base):
                def __init__(self):
                    super().__init__()
                    self.value = 2
                    self.run = None
                def go(self): pass
            class Leaf(json.JSONEncoder):
                def __init__(self):
                    self.mine = 1
            """
        )
    )
    assert summary(member(found, module, "Child", "session")) == (
        "attribute",
        "py:m.Base.session",
        "certain",
    )
    # A property is a data descriptor: it wins over the instance attribute.
    assert member(found, module, "Child", "value").id == "py:m.Base.value"
    # An instance attribute wins over a method; its owner is the first class that assigns it.
    assert member(found, module, "Child", "run").id == "py:m.Child.run"
    assert member(found, module, "Child", "run", after=module.symbols.get("py:m.Child")).id == (
        "py:m.Base.run"
    )
    assert member(found, module, "Child", "limit").id == "py:m.Base.limit"
    assert member(found, module, "Child", "go").id == "py:m.Child.go"
    assert member(found, module, "Child", "__class__").kind == "builtin"
    # Mangled names belong to the class that writes them.
    assert member(found, module, "Base", "__secret").id == "py:m.Base.__secret"
    assert reason(member(found, module, "Child", "__secret")) == (
        "never-assigned",
        {"attribute": "__secret"},
    )
    assert reason(member(found, module, "Child", "missing")) == (
        "never-assigned",
        {"attribute": "missing"},
    )
    assert member(found, module, "Leaf", "mine").id == "py:m.Leaf.mine"
    assert reason(member(found, module, "Leaf", "indent")) == (
        "external-base",
        {"base": "json.JSONEncoder", "name": "indent"},
    )


# --- Placeholders and modules that cannot be read ---------------------------------------------


def test_unresolved_targets_make_valid_placeholders(graph_schema: dict[str, Any]) -> None:
    found = resolver(IMPORTS)
    for name in ("loop", "hidden", "handler"):
        target = resolve(found, "pkg.user", name, "py:pkg.user.main")
        assert target.reason is not None
        props = target.reason.props(name)
        node = graph.unresolved_node(
            f"unresolved:py:pkg.user.main/{name}", name, target.reason.text, props
        )
        support.assert_valid(graph_schema, "Node", node)
        assert props["expression"] == name
        assert "expression" not in target.reason.props()


@pytest.mark.parametrize(
    ("name", "kind", "confidence", "edge"),
    [
        ("g", "symbol", "certain", "certain"),
        ("speedup", "symbol", "inferred", "inferred"),  # alternative imports
        ("fmt", "symbol", "inferred", "inferred"),  # through a star import
        ("json.dumps", "external", "certain", "certain"),
        ("print", "builtin", "certain", "certain"),
        ("TimeoutError", "builtin", "certain", "certain"),  # raises and catches edges
        ("handler", "value", "certain", "unresolved"),  # a parameter, surely local
        ("handler.method", "value", "certain", "unresolved"),
        ("loop", "unresolved", "certain", "unresolved"),  # surely undefined
        ("Engine.missing", "unresolved", "certain", "unresolved"),
    ],
)
def test_edges_to_placeholders_are_unresolved(
    name: str, kind: str, confidence: str, edge: str
) -> None:
    """Target.confidence says how sure the lookup is; an edge to a value or an unresolved name
    leads to a placeholder, so its confidence is unresolved whatever the lookup found."""
    target = resolve(resolver(IMPORTS), "pkg.user", name, "py:pkg.user.main")
    assert (target.kind, target.confidence, target.edge_confidence) == (kind, confidence, edge)
    assert target.weaker("inferred").edge_confidence == ("inferred" if target.resolved else edge)


def test_a_deleted_module_is_not_loaded() -> None:
    workspace = Workspace(
        SourceCache(),
        root="/w",
        files=["/w/use.py"],
        texts={"/w/use.py": "from gone import x\n", "/w/gone.py": None},
    )
    found = Resolver.of(workspace)
    assert found.module_at("/w/gone.py") is None
    assert "gone" not in found.modules
    use = loaded(found, "use")
    assert resolve(found, "use", "x").kind == "external"
    assert use.root == "/w"


def test_a_module_with_a_syntax_error_defines_nothing() -> None:
    """Its symbols and imports are empty, and a name looked up in it is module-unavailable: the
    text may define it. Its syntax error is no file problem of the requests that use it."""
    texts: dict[str, str | None] = {
        "/w/use.py": (
            "import broken.sub\nfrom broken import f\nfrom broken import *\n"
            "from broken import Base\nclass C(Base):\n    def run(self):\n"
            "        return self.go()\n"
        ),
        "/w/broken/__init__.py": "def f(:\n",
        "/w/broken/sub.py": "",
    }
    workspace = Workspace(SourceCache(), root="/w", files=sorted(texts), texts=texts)
    found = Resolver.of(workspace)
    assert reason(resolve(found, "use", "f")) == (
        "module-unavailable",
        {"module": "broken", "name": "f"},
    )
    # Its submodule is still found, but the package may bind the name: inferred.
    assert summary(resolve(found, "use", "broken.sub")) == ("module", "py:broken.sub", "inferred")
    # A star import from it may bind any name but the builtins.
    use = loaded(found, "use")
    assert reason(found.resolve_name(use, use.symbols.module, "g")) == (
        "module-unavailable",
        {"module": "broken", "name": "g"},
    )
    assert found.resolve_name(use, use.symbols.module, "print").kind == "builtin"
    # A lookup along the MRO stops at a base from it, which is no class outside the workspace.
    cls = use.symbols.get("py:use.C")
    assert cls is not None
    assert reason(found.receiver_member(use, cls, "go")) == (
        "module-unavailable",
        {"module": "broken", "name": "go"},
    )
    broken = loaded(found, "broken")
    assert [s.id for s in broken.symbols] == ["py:broken"]
    assert broken.imports.bindings == ()
    assert found.file_problems() == []


def test_a_name_in_all_that_the_module_does_not_define(tmp_path: Path) -> None:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("", encoding="utf-8")
    (tmp_path / "pkg" / "names.py").write_text(
        "__all__ = ['ghost']\nprint('x')\n", encoding="utf-8"
    )
    (tmp_path / "pkg" / "use.py").write_text("from .names import *\n", encoding="utf-8")
    found = resolver(tmp_path)
    assert loaded(found, "pkg.names").imports.all_names == ("ghost",)
    assert reason(resolve(found, "pkg.use", "ghost")) == ("undefined-name", {"name": "ghost"})


def test_star_import_cycles_end(tmp_path: Path) -> None:
    (tmp_path / "a.py").write_text("from b import *\ndef here(): pass\n", encoding="utf-8")
    (tmp_path / "b.py").write_text("from a import *\n", encoding="utf-8")
    found = resolver(tmp_path)
    assert reason(resolve(found, "a", "nowhere")) == ("undefined-name", {"name": "nowhere"})
    assert summary(resolve(found, "b", "here")) == ("symbol", "py:a.here", "inferred")


def test_package_chains_are_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    [deep] = write(tmp_path, "a/b/c/d.py")
    write(tmp_path, "a/__init__.py", "a/b/__init__.py", "a/b/c/__init__.py")
    assert SourceRoots(None).module_name(deep) == ModuleName("a.b.c.d")
    monkeypatch.setattr(modules, "MAX_PACKAGE_CHAIN", 2)
    assert SourceRoots(None).module_name(deep) == ModuleName("b.c.d")


def test_a_python_file_without_a_suffix(tmp_path: Path) -> None:
    assert SourceRoots(str(tmp_path)).module_name(str(tmp_path / "bin" / "tool")) == ModuleName(
        "bin.tool"
    )


def test_expressions_and_module_properties() -> None:
    found, module = single("import json\ndef f(): pass\n")
    assert (module.id, module.file, module.root) == ("py:m", "/w/m.py", "/w")
    tree = module.symbols.module
    names = ast.parse("json.dumps\nf\nf()\n").body
    values = [n.value for n in names if isinstance(n, ast.Expr)]
    assert [
        None if t is None else t.name
        for t in (found.resolve_expression(module, tree, v) for v in values)
    ] == [
        "json.dumps",
        "m.f",
        None,
    ]


def test_a_class_target_without_its_module() -> None:
    found, module = single("class C: pass\n")
    cls = module.symbols.get("py:m.C")
    target = Target("symbol", "m.C", "py:m.C", symbol=cls)
    assert reason(found.member(target, "x")) == ("undefined-name", {"name": "x"})
