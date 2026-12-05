"""The audit-hook sandbox. Audit hooks cannot be removed, so the real one runs in subprocesses."""

from __future__ import annotations

import json
import logging
import os
import platform
import re
import stat
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import pytest
import support

from hearback_engine import sandbox

FORK_EXEC_REFUSED = f"Hearback engine sandbox: {sandbox.FORK_EXEC_EVENT} is not allowed"

# Runs inside the sandboxed subprocess; prints one JSON report on stdout.
PROBE = r"""
import json, os, sys
engine, vendor = sys.argv[1], sys.argv[2]
sys.path[0:0] = [engine, vendor]
from hearback_engine import sandbox
report = {"installed": sandbox.install()}

def attempt(name, action):
    try:
        action()
    except Exception as error:
        # Libraries may wrap the sandbox's PermissionError: on Windows, importing ctypes loads
        # kernel32 and ctypes turns the refusal into AttributeError('kernel32').
        cause = error
        while cause is not None and not isinstance(cause, PermissionError):
            cause = cause.__cause__ or cause.__context__
        if cause is not None:
            report[name] = "blocked: " + str(cause)
        else:
            report[name] = "failed differently: %r" % (error,)
    else:
        report[name] = "allowed"

import socket, subprocess
attempt("popen", lambda: subprocess.Popen([sys.executable, "-c", "pass"]))
attempt("os.system", lambda: os.system("exit 0"))
def fork():
    if os.fork() == 0:  # only reached if the sandbox failed: never run the rest twice
        os._exit(0)
if hasattr(os, "fork"):
    attempt("fork", fork)
def connect():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.connect(("127.0.0.1", 9))
attempt("socket.connect", connect)
attempt("getaddrinfo", lambda: socket.getaddrinfo("localhost", 80))
def load_native():
    import ctypes  # POSIX: dlopens the interpreter; Windows: loads kernel32 (both audited)
    ctypes.CDLL("kernel32" if os.name == "nt" else None)
attempt("ctypes", load_native)

# multiprocessing outside subprocess.Popen: on POSIX through _posixsubprocess.fork_exec, which
# raises no audit event of its own before Python 3.14, on Windows through _winapi.CreateProcess.
import multiprocessing
from concurrent.futures import ProcessPoolExecutor
spawn = multiprocessing.get_context("spawn")
attempt("spawn", lambda: spawn.Process(target=os.getpid).start())
def process_pool():
    with ProcessPoolExecutor(max_workers=1, mp_context=spawn) as pool:
        pool.submit(os.getpid).result(timeout=30)
attempt("process pool", process_pool)
if os.name == "posix":  # a named semaphore starts the resource tracker; Windows has none
    attempt("resource tracker", spawn.Lock)
if "forkserver" in multiprocessing.get_all_start_methods():
    # Its resource tracker starts before socket.bind would refuse the fork server's socket.
    forkserver = multiprocessing.get_context("forkserver")
    attempt("forkserver", lambda: forkserver.Process(target=os.getpid).start())

def vendored():
    import sqlglot, parso, jedi
    assert sqlglot.parse_one("SELECT a FROM t", read="spark").sql() == "SELECT a FROM t"
    assert parso.parse("def f(x):\n    return x\n").get_code() == "def f(x):\n    return x\n"
    jedi.settings.cache_directory = sys.argv[3]
    script = jedi.Script("import json\njson.dum", environment=jedi.InterpreterEnvironment())
    assert [c.name for c in script.complete()] == ["dump", "dumps"]
    report["versions"] = [sqlglot.__version__, parso.__version__, jedi.__version__]
attempt("vendored", vendored)

def read_files():
    with open(os.path.join(engine, "hearback_engine", "__init__.py"), encoding="utf-8") as f:
        assert "ENGINE_VERSION" in f.read()
    os.listdir(vendor)
attempt("files", read_files)

# The rules of ADR 015, against code in a folder outside the engine's (argv[4]).
work = sys.argv[4]
leave_marker = "import os\nopen(os.path.join(%r, 'MARKER'), 'w').close()\n" % work
def foreign_import():
    with open(os.path.join(work, "foreignmod.py"), "w", encoding="utf-8") as f:
        f.write(leave_marker)
    sys.path.insert(0, work)
    try:
        import foreignmod
    finally:
        sys.path.remove(work)
attempt("foreign import", foreign_import)
attempt("outside code", lambda: exec(compile(leave_marker, os.path.join(work, "x.py"), "exec")))
def evil_pickle():
    import pickle
    pickle.loads(b"cbuiltins\nexec\n(S'open(\"MARKER\", \"w\")'\ntR.")
attempt("pickle", evil_pickle)
if hasattr(os, "mkfifo"):
    def fifo():
        path = os.path.join(work, "pipe.py")
        os.mkfifo(path)
        with sandbox.files_guarded():
            open(path, "rb").close()
    attempt("fifo", fifo)
def absent_stdlib():
    # A standard library name that this platform lacks, as a sourceless .pyc whose code claims
    # to be the standard library's json: only the import rule can stop it.
    import py_compile
    name = "pwd" if os.name == "nt" else "winreg"
    source = os.path.join(work, "absent_source.py")
    with open(source, "w", encoding="utf-8") as f:
        f.write(leave_marker)
    target = os.path.join(work, name + ".pyc")
    py_compile.compile(source, cfile=target, dfile=json.__file__, doraise=True)
    os.remove(source)
    sys.path.insert(0, work)
    try:
        __import__(name)
    finally:
        sys.path.remove(work)
        os.remove(target)
attempt("absent stdlib", absent_stdlib)
def stdlib_import():
    sys.path.insert(0, work)
    try:
        import colorsys  # a standard library module while sys.path holds a foreign entry
    finally:
        sys.path.remove(work)
attempt("stdlib import", stdlib_import)
attempt("random", lambda: __import__("random").random())
report["marker"] = os.path.exists(os.path.join(work, "MARKER"))
print(json.dumps(report))
"""


@pytest.fixture(scope="module")
def report(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    if not (support.VENDOR_DIR / "VENDOR.json").is_file():
        pytest.fail("engine/vendor/ is missing; run: python scripts/vendor_engine.py")
    cache = tmp_path_factory.mktemp("jedi-cache")
    work = tmp_path_factory.mktemp("outside")
    result = subprocess.run(
        [
            *support.isolated_python(PROBE),
            str(support.ENGINE_DIR),
            str(support.VENDOR_DIR),
            str(cache),
            str(work),
        ],
        capture_output=True,
        text=True,
        timeout=120,
        env=support.sanitized_env(),
        check=False,
    )
    assert result.returncode == 0, result.stderr
    outcome: dict[str, Any] = json.loads(result.stdout)
    return outcome


def test_the_hook_is_verified_active(report: dict[str, Any]) -> None:
    assert report["installed"] is True


MULTIPROCESSING_ATTEMPTS = ["spawn", "process pool", "resource tracker", "forkserver"]
DANGEROUS_ATTEMPTS = [
    "popen",
    "os.system",
    "fork",
    "socket.connect",
    "getaddrinfo",
    "ctypes",
    *MULTIPROCESSING_ATTEMPTS,
]


@pytest.mark.parametrize("attempt", DANGEROUS_ATTEMPTS)
def test_dangerous_operations_are_blocked(report: dict[str, Any], attempt: str) -> None:
    if attempt not in report:
        pytest.skip(f"{attempt} does not exist on this platform")
    assert report[attempt].startswith("blocked: Hearback engine sandbox: "), report[attempt]


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no _posixsubprocess")
@pytest.mark.parametrize("attempt", MULTIPROCESSING_ATTEMPTS)
def test_multiprocessing_is_stopped_at_fork_exec(report: dict[str, Any], attempt: str) -> None:
    """Before any process starts: for forkserver this also means before its resource tracker."""
    if attempt not in report:
        pytest.skip(f"{attempt} does not exist on this platform")
    assert report[attempt] == f"blocked: {FORK_EXEC_REFUSED}", report[attempt]


def test_vendored_packages_and_files_still_work(report: dict[str, Any], vendored: Path) -> None:
    assert report["vendored"] == "allowed"
    assert report["files"] == "allowed"
    locked = {
        package["name"]: package["version"]
        for package in support.load_json(vendored / "VENDOR.json")["packages"]
    }
    assert report["versions"] == [locked["sqlglot"], locked["parso"], locked["jedi"]]


RULE_ATTEMPTS = ["foreign import", "absent stdlib", "outside code", "pickle", "fifo"]


@pytest.mark.parametrize("attempt", RULE_ATTEMPTS)
def test_the_rules_of_adr_015_refuse_outside_code(report: dict[str, Any], attempt: str) -> None:
    if attempt not in report:
        pytest.skip(f"{attempt} does not exist on this platform")
    event = {"foreign import": "import", "absent stdlib": "import", "outside code": "exec"}.get(
        attempt, attempt
    )
    event = {"pickle": "pickle.find_class", "fifo": "open"}.get(event, event)
    assert report[attempt].startswith(f"blocked: Hearback engine sandbox: {event} refused: "), (
        report[attempt]
    )
    assert report["marker"] is False


def test_the_standard_library_stays_importable(report: dict[str, Any]) -> None:
    """traceback imports _colorize lazily on 3.15, also while Jedi has swapped sys.path."""
    assert report["stdlib import"] == "allowed"
    assert report["random"] == "allowed"


# install() twice under an earlier hook that counts (and with "veto" refuses) new hooks.
INSTALL_TWICE = r"""
import json, sys
sys.path[0:0] = [sys.argv[1]]
added = []
def earlier_hook(event, args):
    if event == "sys.addaudithook":
        added.append(event)
        if sys.argv[2] == "veto":
            raise RuntimeError("no more hooks")  # sys.addaudithook() then skips the new hook
sys.addaudithook(earlier_hook)
from hearback_engine import sandbox
print(json.dumps([sandbox.install(), sandbox.install(), len(added)]))
"""


@pytest.mark.parametrize(("mode", "installed"), [("allow", True), ("veto", False)])
def test_a_second_install_adds_no_hook_and_reports_the_same_state(
    mode: str, installed: bool
) -> None:
    result = subprocess.run(
        [*support.isolated_python(INSTALL_TWICE), str(support.ENGINE_DIR), mode],
        capture_output=True,
        text=True,
        timeout=60,
        env=support.sanitized_env(),
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == [installed, installed, 1]


# --- the hook itself, without installing it ---


@pytest.mark.parametrize("event", sorted(sandbox.BLOCKED_EVENTS))
def test_hook_refuses_blocked_events(event: str, caplog: pytest.LogCaptureFixture) -> None:
    hook = sandbox.SandboxHook()
    with pytest.raises(PermissionError, match=re.escape(f"sandbox: {event} is not allowed")):
        hook(event, ("x" * 500,))
    assert f"Sandbox blocked {event} ('xxx" in caplog.text
    assert len(caplog.records[-1].getMessage()) < 200


def test_the_log_never_shows_the_environment(caplog: pytest.LogCaptureFixture) -> None:
    hook = sandbox.SandboxHook()
    with pytest.raises(PermissionError):
        hook("subprocess.Popen", ("/usr/bin/git", ["git"], None, {"API_KEY": "secret"}))
    with pytest.raises(PermissionError):
        hook("subprocess.Popen", (None, ["python3", "--token=x"], "/w", {"API_KEY": "secret"}))
    with pytest.raises(PermissionError):
        hook("os.exec", ())
    with pytest.raises(PermissionError):
        hook(sandbox.FORK_EXEC_EVENT, ([b"/usr/bin/git"], ["git"], [b"API_KEY=secret"]))
    messages = [record.getMessage() for record in caplog.records]
    assert messages == [
        "Sandbox blocked subprocess.Popen ('/usr/bin/git').",
        "Sandbox blocked subprocess.Popen ('python3').",
        "Sandbox blocked os.exec (no arguments).",
        "Sandbox blocked _posixsubprocess.fork_exec ([b'/usr/bin/git']).",
    ]


@pytest.mark.parametrize(
    "event", ["open", "import", "compile", "exec", "os.listdir", "socket.__new__", "os.chdir"]
)
def test_hook_allows_everything_else(event: str) -> None:
    hook = sandbox.SandboxHook()
    hook(event, ())
    assert hook.active is False


def test_probe_event_marks_the_hook_active() -> None:
    hook = sandbox.SandboxHook()
    hook(sandbox.PROBE_EVENT, ())
    assert hook.active is True


# --- settle_uname(), with platform.uname() replaced and the hook not installed ---

SHELL_PROBE = ("/bin/sh", ["/bin/sh", "-c", "ver"], None, {"API_KEY": "secret"})


def outcome(hook: sandbox.SandboxHook, event: str, args: tuple[object, ...]) -> str:
    try:
        hook(event, args)
    except PermissionError:
        return "refused"
    return "allowed"


def test_settle_uname_refuses_the_probe_of_platform_without_a_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """While settle_uname() runs platform.uname(), a process start on its thread is refused as
    always but logged at debug level; a socket in the same call, a process on another thread and a
    process after the call keep their warning."""
    hook = sandbox.SandboxHook()
    outcomes: list[str] = []

    def probe() -> None:
        outcomes.append(outcome(hook, "subprocess.Popen", SHELL_PROBE))

    def uname() -> None:
        probe()
        outcomes.append(outcome(hook, "socket.connect", ("example.org",)))
        other = threading.Thread(target=probe)
        other.start()
        other.join()

    monkeypatch.setattr(platform, "uname", uname)
    caplog.set_level(logging.DEBUG, logger="hearback.sandbox")
    sandbox.settle_uname()
    probe()
    assert outcomes == ["refused"] * 4
    logged = [
        (record.levelname, record.getMessage())
        for record in caplog.records
        if record.name == "hearback.sandbox"
    ]
    assert logged == [
        (
            "DEBUG",
            "Sandbox blocked subprocess.Popen ('/bin/sh') while platform.uname() probed the "
            "system, as expected.",
        ),
        ("WARNING", "Sandbox blocked socket.connect ('example.org')."),
        ("WARNING", "Sandbox blocked subprocess.Popen ('/bin/sh')."),
        ("WARNING", "Sandbox blocked subprocess.Popen ('/bin/sh')."),
    ]


def test_settle_uname_ends_its_quiet_window_when_platform_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def broken() -> None:
        msg = "no uname"
        raise RuntimeError(msg)

    monkeypatch.setattr(platform, "uname", broken)
    with pytest.raises(RuntimeError, match="no uname"):
        sandbox.settle_uname()
    assert sandbox._PROBE.thread is None


# --- the fork_exec wrapper, with sys.audit replaced instead of a real hook ---

# fork_exec(args, executable_list, close_fds, pass_fds, cwd, env, ...), shortened.
FORK_EXEC_ARGUMENTS = (["git", "status"], [b"/usr/bin/git"], True, (), None, [b"API_KEY=x"], -1)


def test_fork_exec_raises_the_native_event_before_it_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[object, ...]] = []
    monkeypatch.setattr(sys, "audit", lambda *event: calls.append(event))

    def original(*args: object) -> int:
        calls.append(("fork_exec", *args))
        return 4242

    assert sandbox.audited_fork_exec(original)(*FORK_EXEC_ARGUMENTS) == 4242
    # The arguments of the event that Python 3.14 and later raise: executable_list, args, env.
    assert calls == [
        (sandbox.FORK_EXEC_EVENT, [b"/usr/bin/git"], ["git", "status"], [b"API_KEY=x"]),
        ("fork_exec", *FORK_EXEC_ARGUMENTS),
    ]


def test_a_refused_fork_exec_never_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    hook = sandbox.SandboxHook()
    monkeypatch.setattr(sys, "audit", lambda event, *args: hook(event, args))

    def original(*args: object) -> int:
        pytest.fail("fork_exec ran although the hook refused it")

    with pytest.raises(PermissionError, match=re.escape(FORK_EXEC_REFUSED)):
        sandbox.audited_fork_exec(original)(*FORK_EXEC_ARGUMENTS)


def test_event_groups() -> None:
    assert {"subprocess.Popen", "os.posix_spawn", "_winapi.CreateProcess"} <= sandbox.PROCESS_EVENTS
    assert sandbox.FORK_EXEC_EVENT == "_posixsubprocess.fork_exec"
    assert sandbox.FORK_EXEC_EVENT in sandbox.PROCESS_EVENTS
    assert {"socket.connect", "urllib.Request", "webbrowser.open"} <= sandbox.NETWORK_EVENTS
    assert {"ctypes.dlopen"} == sandbox.NATIVE_CODE_EVENTS


# --- the rules of ADR 015, without installing the hook ---


# A standard library module name that this platform does not have.
ABSENT_STDLIB = "pwd" if os.name == "nt" else "winreg"


def interpreter_folders() -> list[str]:
    """This interpreter's sys.path entries without site-packages: its standard library."""
    return [entry for entry in sys.path if entry and "site-packages" not in Path(entry).parts]


@pytest.fixture
def rules(tmp_path: Path) -> sandbox.Rules:
    """Rules that trust the engine's folders and a standard library folder of the test, with the
    standard library names of this interpreter."""
    stdlib = tmp_path / "lib" / "python3"
    stdlib.mkdir(parents=True)
    return sandbox.Rules.of(
        [str(support.ENGINE_DIR), str(support.VENDOR_DIR), str(stdlib), 1],
        stdlib=sandbox.available_stdlib(interpreter_folders()),
    )


def import_event(name: str, filename: str | None, path: object) -> tuple[object, ...]:
    return (name, filename, path, [], [])


def test_imports_with_the_engines_sys_path_pass(rules: sandbox.Rules) -> None:
    own = [str(support.ENGINE_DIR), str(support.VENDOR_DIR)]
    assert rules.import_refusal(import_event("jedi.inference", None, own)) is None
    assert rules.import_refusal(import_event("anything", None, None)) is None
    assert rules.import_refusal(("short",)) is None
    native = str(support.VENDOR_DIR / "ext.so")
    assert rules.import_refusal(import_event("ext", native, None)) is None


def test_imports_with_a_foreign_sys_path_are_refused(rules: sandbox.Rules, tmp_path: Path) -> None:
    """Only standard library modules, which come first on Jedi's path, may load then."""
    foreign = [str(support.ENGINE_DIR), str(tmp_path / "ws")]
    refusal = rules.import_refusal(import_event("pycmod", None, foreign))
    assert refusal is not None
    assert refusal.startswith("'pycmod' while sys.path holds ")
    assert rules.import_refusal(import_event("linecache", None, foreign)) is None
    assert rules.import_refusal(import_event("json.decoder", None, foreign)) is None
    absent = rules.import_refusal(import_event(ABSENT_STDLIB, None, foreign))
    assert absent == f"{ABSENT_STDLIB!r} while sys.path holds {sandbox.shown(foreign[1])}"
    assert rules.import_refusal(import_event("evil", None, [b"/bytes"])) is not None
    assert rules.import_refusal(import_event("evil", None, ["a\0b"])) is not None


def test_only_the_standard_library_the_interpreter_has_is_exempt(tmp_path: Path) -> None:
    """sys.stdlib_module_names also names other platforms' modules; only those the trusted
    folders hold, the built-in ones and the loaded ones may be imported past a foreign entry."""
    found = sandbox.available_stdlib(interpreter_folders())
    assert {"json", "linecache", "colorsys", "sys", "builtins"} <= found
    if sys.version_info >= (3, 13):
        assert "_colorize" in found, "traceback imports it lazily"
    assert ABSENT_STDLIB not in found
    assert found <= set(sys.stdlib_module_names) | set(sys.builtin_module_names)
    bare = sandbox.available_stdlib([str(tmp_path)])
    assert "sys" in bare
    assert "colorsys" not in bare or "colorsys" in sys.modules
    assert ABSENT_STDLIB not in bare
    rules = sandbox.Rules.of([str(tmp_path)], stdlib=["json"])
    assert rules.stdlib == {"json"}


def test_extension_modules_from_outside_are_refused(rules: sandbox.Rules, tmp_path: Path) -> None:
    """The second import event of an extension module carries its file and no sys.path."""
    refusal = rules.import_refusal(import_event("nativemod", str(tmp_path / "nativemod.so"), None))
    assert refusal is not None
    assert "outside the engine's folders" in refusal


def test_code_from_outside_never_runs(rules: sandbox.Rules, tmp_path: Path) -> None:
    outside = compile("x = 1", str(tmp_path / "x.py"), "exec")
    refusal = rules.exec_refusal((outside,))
    assert refusal is not None
    assert refusal.startswith("code from ")
    inside = compile("x = 1", str(support.ENGINE_DIR / "hearback_engine" / "x.py"), "exec")
    assert rules.exec_refusal((inside,)) is None
    for name in ("<string>", "<frozen os>", "relative.py"):
        assert rules.exec_refusal((compile("x = 1", name, "exec"),)) is None
    assert rules.exec_refusal(("x = 1",)) is None
    assert rules.exec_refusal(()) is None


def test_only_parsos_tree_classes_unpickle() -> None:
    # The modules are loaded when parso unpickles, and must be here.
    import parso.cache  # noqa: PLC0415
    from parso.python import tree  # noqa: PLC0415

    assert isinstance(tree.PythonErrorNode, type)
    assert isinstance(parso.cache._NodeCacheItem, type)
    assert sandbox.pickle_refusal(("parso.cache", "_NodeCacheItem")) is None
    assert sandbox.pickle_refusal(("parso.python.tree", "PythonErrorNode")) is None
    for args in [
        ("builtins", "exec"),
        ("os", "system"),
        ("parso.python.tree", "split_lines"),  # a function the module imports
        ("parso.python.tree", "re"),  # a module it imports
        ("parso.python.tree", "Mapping"),  # a class defined elsewhere
        ("parso.python.tree", "Name.__init__"),
        ("parso.cache", 1),
        (["parso.cache"], "_NodeCacheItem"),
        ("parso.cache",),
    ]:
        assert sandbox.pickle_refusal(args) is not None, args
    assert sandbox.pickle_refusal(("builtins", "exec")) == (
        "builtins.exec, which parso's cache never pickles"
    )


def test_opening_what_is_no_regular_file_is_refused(tmp_path: Path) -> None:
    regular = tmp_path / "client.py"
    regular.write_text("x = 1\n", encoding="utf-8")
    assert sandbox.open_refusal((str(regular), "rb", 0)) is None
    assert sandbox.open_refusal((bytes(regular), "rb", 0)) is None
    assert sandbox.open_refusal((tmp_path, "r", 0)) is None
    assert sandbox.open_refusal((str(tmp_path / "missing.py"), "r", 0)) is None
    assert sandbox.open_refusal((3, "r", 0)) is None
    assert sandbox.open_refusal(()) is None
    assert sandbox.open_refusal((object(), "r", 0)) is None
    if hasattr(os, "mkfifo"):
        fifo = str(tmp_path / "client.pyi")
        os.mkfifo(fifo)
        refusal = sandbox.open_refusal((fifo, "rb", 0))
        assert refusal == f"{sandbox.shown(fifo)}, which is not a regular file"
    device = character_device()
    assert sandbox.open_refusal((device, "rb", 0)) is not None, "read forever as a file"
    assert sandbox.open_refusal((device, None, 0)) is None, "a descriptor C code opens"


def test_file_limits_keep_jedi_inside_its_folders(tmp_path: Path) -> None:
    """While Jedi runs: files below its folders only, never a withheld one, and outside the
    unlimited folders none above the size limit."""
    workspace, cache, outside = tmp_path / "ws", tmp_path / "cache", tmp_path / "outside"
    for folder in (workspace, cache, outside):
        folder.mkdir()
    small, large, withheld = workspace / "small.py", workspace / "large.py", workspace / "w.py"
    small.write_text("x = 1\n", encoding="utf-8")
    large.write_text("#" * 101, encoding="utf-8")
    withheld.write_text("y = 2\n", encoding="utf-8")
    pickle_file = cache / "tree.pkl"
    pickle_file.write_bytes(b"0" * 500)
    secret = outside / "secret.py"
    secret.write_text("s = 3\n", encoding="utf-8")
    limits = sandbox.FileLimits.of(
        folders=[str(workspace), str(cache)],
        unlimited=[str(cache)],
        max_bytes=100,
        refused=[str(withheld)],
    )

    def refusal(path: object, mode: str | None = "rb") -> str | None:
        return sandbox.open_refusal((path, mode, 0), limits)

    assert refusal(str(small)) is None
    assert refusal(bytes(small)) is None
    assert refusal(pickle_file) is None, "the cache folder has no size limit"
    assert refusal(str(cache / "new.pkl"), "wb") is None, "parso writes its pickles there"
    shown = sandbox.shown
    assert refusal(str(large)) == f"{shown(str(large))}, which has 101 bytes, more than 100"
    assert refusal(str(withheld)) == f"{shown(str(withheld))}, which the host withholds"
    assert refusal(str(secret)) == f"{shown(str(secret))}, outside the folders Jedi may read"
    assert refusal(str(outside / "missing.py"), "wb") is not None
    assert refusal(str(workspace)) is None, "a folder entry itself (a zip file on sys.path)"
    assert refusal(object()) is not None, "no file path"
    assert refusal(str(secret), None) is None, "descriptors that C code opens pass"
    assert refusal(3) is None
    assert sandbox.open_refusal((str(secret), "rb", 0)) is None, "only with limits"


@pytest.mark.skipif(not hasattr(os, "symlink") or sys.platform == "win32", reason="POSIX links")
def test_file_limits_resolve_links(tmp_path: Path) -> None:
    """A path below Jedi's folders that links to a file outside them is refused: parso would
    pickle its text into the cache folder. Links inside the folders, and folders reached through
    a link, stay readable; a link to a withheld file is withheld too. Below a long folder, so that
    the log shortens both paths of a refusal (sandbox.shown()), as macOS's temporary folder does."""
    base = support.long_folder(tmp_path)
    real_workspace, outside = base / "real-ws", base / "outside"
    for folder in (real_workspace, outside):
        folder.mkdir()
    workspace = base / "ws"
    workspace.symlink_to(real_workspace, target_is_directory=True)
    secret = outside / "credentials.py"
    secret.write_text("TOKEN = 1\n", encoding="utf-8")
    module = real_workspace / "module.py"
    module.write_text("x = 1\n", encoding="utf-8")
    withheld = real_workspace / "withheld.py"
    withheld.write_text("y = 2\n", encoding="utf-8")
    (real_workspace / "creds.py").symlink_to(secret)
    (real_workspace / "alias.py").symlink_to(module)
    (real_workspace / "other.py").symlink_to(withheld)
    limits = sandbox.FileLimits.of(
        folders=[str(workspace)], unlimited=[], max_bytes=100, refused=[str(withheld)]
    )

    def refusal(path: Path) -> str | None:
        return sandbox.open_refusal((str(path), "rb", 0), limits)

    assert refusal(workspace / "module.py") is None, "a folder reached through a link"
    assert refusal(workspace / "alias.py") is None, "a link inside the folders"
    shown = sandbox.shown
    link = str(workspace / "creds.py")
    assert refusal(workspace / "creds.py") == (
        f"{shown(link)}, a link to {shown(sandbox.real_path(secret))} outside the folders"
        " Jedi may read"
    )
    assert refusal(workspace / "other.py") == (
        f"{shown(str(workspace / 'other.py'))}, which the host withholds"
    )
    environ = Path("/proc/self/environ")
    if environ.exists():
        (real_workspace / "env.py").symlink_to(environ)
        found = refusal(workspace / "env.py")
        assert found is not None
        assert "outside the folders Jedi may read" in found


def test_a_refusal_names_the_file_of_a_long_path(tmp_path: Path) -> None:
    """A log line names at most 120 characters of a path: its start and its end, with the file
    name, as for the files below macOS's temporary folder."""
    folder = support.long_folder(tmp_path)
    inside = folder / "inside"
    inside.mkdir()
    large, withheld = inside / "large_module.py", inside / "withheld_module.py"
    large.write_text("#" * 101, encoding="utf-8")
    withheld.write_text("y = 2\n", encoding="utf-8")
    secret = folder / "secret.py"
    secret.write_text("s = 3\n", encoding="utf-8")
    limits = sandbox.FileLimits.of(
        folders=[str(inside)], unlimited=[], max_bytes=100, refused=[str(withheld)]
    )
    cases: list[tuple[Path, sandbox.FileLimits | None, str]] = [
        (large, limits, "which has 101 bytes, more than 100"),
        (withheld, limits, "which the host withholds"),
        (secret, limits, "outside the folders Jedi may read"),
    ]
    if sys.platform != "win32":
        os.mkfifo(inside / "client.pyi")
        cases.append((inside / "client.pyi", None, "which is not a regular file"))
    for path, file_limits, reason in cases:
        refusal = sandbox.open_refusal((str(path), "rb", 0), file_limits)
        assert len(str(path)) > 120
        assert refusal == f"{sandbox.shown(str(path))}, {reason}"
        assert refusal.startswith(str(path)[:40])
        assert refusal.endswith(f"{os.sep}{path.name}, {reason}"), "the file's name is kept"
        assert len(refusal) == 120 + len(f", {reason}")


def test_values_in_the_log_are_shortened_in_the_middle() -> None:
    assert sandbox.shown("x" * 120) == "x" * 120
    assert sandbox.shown(b"abc") == "b'abc'"
    text = "a" * 40 + "b" * 100 + "c" * 77
    assert sandbox.shown(text) == "a" * 40 + "..." + "c" * 77


def character_device() -> str:
    """os.devnull, where os.stat() reports it as a character device (not on every Windows)."""
    try:
        is_device = stat.S_ISCHR(Path(os.devnull).stat().st_mode)
    except OSError:
        is_device = False
    if not is_device:
        pytest.skip(f"os.stat() does not report {os.devnull} as a character device here")
    return os.devnull


def test_the_hook_applies_the_rules(
    rules: sandbox.Rules, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    hook = sandbox.SandboxHook(rules)
    with pytest.raises(PermissionError, match=re.escape("sandbox: import refused: 'evil'")):
        hook("import", import_event("evil", str(tmp_path / "evil.so"), None))
    with pytest.raises(PermissionError, match=re.escape("pickle.find_class refused: os.system")):
        hook("pickle.find_class", ("os", "system"))
    with pytest.raises(PermissionError, match="exec refused: code from "):
        hook("exec", (compile("x = 1", str(tmp_path / "x.py"), "exec"),))
    assert "Sandbox refused pickle.find_class: os.system" in caplog.text
    hook("compile", (b"x = 1", "<unknown>"))
    hook("import", import_event("json", None, None))


def test_files_are_guarded_only_around_jedi(rules: sandbox.Rules, tmp_path: Path) -> None:
    hook = sandbox.SandboxHook(rules)
    device = (character_device(), "rb", 0)
    outside = (str(tmp_path / "x.py"), "rb", 0)
    limits = sandbox.FileLimits.of(folders=[str(support.ENGINE_DIR)], unlimited=[], max_bytes=1)
    hook("open", device)
    with sandbox.files_guarded():
        with (
            sandbox.files_guarded(limits),
            pytest.raises(PermissionError, match="outside the folders Jedi may read"),
        ):
            hook("open", outside)
        hook("open", outside)
        with pytest.raises(PermissionError, match="open refused: "):
            hook("open", device)
    hook("open", device)
    hook("open", outside)
    assert sandbox._GUARD.depth == 0
    assert sandbox._GUARD.limits is None


def test_the_installed_hook_trusts_the_sys_path_it_found(monkeypatch: pytest.MonkeyPatch) -> None:
    """install() builds Rules from sys.path; checked on the rules, the hook stays uninstalled."""
    found = sandbox.Rules.of(["/w/engine", "/w/engine/vendor/", "", 7])
    assert sandbox.normal_path("/w/engine") in found.entries
    assert ABSENT_STDLIB not in found.stdlib
    assert found.inside("/w/engine/vendor/jedi/__init__.py")
    assert found.inside(str(Path.cwd() / "x.py")), "the empty entry is the working directory"
    assert not found.inside("/elsewhere/x.py")
    assert not found.inside(None)
    assert not found.inside("/elsewhere/a\0b")
