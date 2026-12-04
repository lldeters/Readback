"""Audit-hook sandbox: the engine never starts processes, uses the network, loads native code or
runs code from outside its own folders (ADR 003, ADR 015).

Spec 5.2 says the engine only parses. The vendored libraries import socket and subprocess
transitively (sqlglot via importlib.metadata, parso via platform) without using them, so instead
of banning imports the engine refuses the operations at runtime. Together with the ruff
banned-api lint and the import test for the engine's own code this is the approved reading of
"the engine imports no network modules": it never opens sockets and never starts processes.

Jedi (resolution step 3) reads workspace files and keeps parso's pickles in the engine's storage
directory, so four further rules (ADR 015) guard what Jedi could be tricked into:

- ``pickle.find_class``: only the classes that parso's cache pickles, defined in parso.cache and
  parso.python.tree, may be unpickled; anything else (``builtins.exec``, ``os.system``) is refused.
- ``import``: while sys.path holds entries other than the ones it had when the sandbox was
  installed (the engine, its vendored packages and the standard library), only standard library
  modules may be imported, and a module whose file lies outside those folders (an extension module
  of the workspace) never is.
- ``exec``: code objects from a file outside those folders never run; pseudo file names such as
  ``<string>`` and ``<frozen os>`` pass.
- ``open``, only while files_guarded() is active (around every call into Jedi): a FIFO, a socket
  or a device, such as a FIFO named ``client.pyi``, is refused instead of blocking the engine or
  being read forever (open_refusal()).

engine/run_engine.py installs the hook before it imports the server, so the module-level code of
the server and of everything it imports already runs under it. The hook is defense in depth
against libraries that try such operations (jedi spawns an interpreter unless it is configured
not to), not a boundary against hostile code in the engine process: the engine's guarantee is that
it never imports or runs the code it analyzes. Audit hooks cannot be removed, so tests install it
in subprocesses only and test the rules through Rules and the hook object directly.
"""

from __future__ import annotations

import functools
import logging
import os
import stat
import sys
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Final

if sys.platform != "win32":
    import _posixsubprocess  # noqa: TID251 - only the sandbox may use it: install() wraps it

log = logging.getLogger("hearback.sandbox")

# _posixsubprocess.fork_exec raises it itself from Python 3.14 on; install() makes it raise the
# event on older versions too (see audited_fork_exec()).
FORK_EXEC_EVENT: Final = "_posixsubprocess.fork_exec"
PROCESS_EVENTS: Final = frozenset(
    {
        "subprocess.Popen",
        "os.system",
        "os.exec",
        "os.posix_spawn",
        "os.spawn",
        "os.fork",
        "os.forkpty",
        "os.startfile",
        "pty.spawn",
        "_winapi.CreateProcess",
        FORK_EXEC_EVENT,
    }
)
NETWORK_EVENTS: Final = frozenset(
    {
        "socket.connect",
        "socket.bind",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.gethostbyaddr",
        "socket.sendto",
        "socket.sendmsg",
        "urllib.Request",
        "webbrowser.open",
    }
)
NATIVE_CODE_EVENTS: Final = frozenset({"ctypes.dlopen"})
BLOCKED_EVENTS: Final = PROCESS_EVENTS | NETWORK_EVENTS | NATIVE_CODE_EVENTS

# The modules whose classes parso's cache pickles (parso.cache._NodeCacheItem and the tree classes).
PICKLE_MODULES: Final = frozenset({"parso.cache", "parso.python.tree"})
# Modules of the standard library: importable even while sys.path holds foreign entries.
STDLIB_MODULES: Final = frozenset(sys.stdlib_module_names) | frozenset(sys.builtin_module_names)

# Raised once after installation to prove the hook is really active (see install()).
PROBE_EVENT: Final = "hearback.sandbox.probe"
_MAX_ARGUMENT_REPR: Final = 120


@dataclass(frozen=True)
class Rules:
    """The rules for imports, code and pickles (ADR 015), relative to the folders the engine
    trusts: the sys.path entries when the sandbox was installed, which run_engine.py has made
    engine/, engine/vendor/ and the standard library (``-I -S``: no site-packages)."""

    # The trusted sys.path entries, normalized (normal_path()).
    entries: frozenset[str]
    # The same folders with a trailing separator, for prefix tests.
    prefixes: tuple[str, ...]

    @classmethod
    def of(cls, paths: Iterable[object]) -> Rules:
        """The rules for the sys.path entries ``paths``; entries that are not text are ignored,
        as the import system ignores them."""
        entries = frozenset(normal_path(path) for path in paths if isinstance(path, str))
        prefixes = tuple(sorted(e if e.endswith(os.sep) else e + os.sep for e in entries))
        return cls(entries, prefixes)

    def inside(self, path: object) -> bool:
        """``path`` is one of the trusted folders or lies below one."""
        try:
            normal = normal_path(path)
        except (TypeError, ValueError):
            return False
        return normal in self.entries or normal.startswith(self.prefixes)

    def import_refusal(self, args: tuple[object, ...]) -> str | None:
        """Why an ``import`` event (module, filename, sys.path, sys.meta_path, sys.path_hooks) is
        refused, or None. The second event of an extension module carries its file name and
        None for sys.path."""
        if len(args) < 3:  # noqa: PLR2004 - module, filename, sys.path
            return None
        module, filename, path = args[0], args[1], args[2]
        if filename is not None and not self.inside(filename):
            return f"{module!r} from {_shown(filename)}, outside the engine's folders"
        if not isinstance(path, list) or not isinstance(module, str):
            return None
        if module.partition(".")[0] in STDLIB_MODULES:
            return None
        foreign = [entry for entry in path if not self._trusted_entry(entry)]
        if foreign:
            return f"{module!r} while sys.path holds {_shown(foreign[0])}"
        return None

    def exec_refusal(self, args: tuple[object, ...]) -> str | None:
        """Why an ``exec`` event is refused, or None: code compiled from a file outside the
        trusted folders. Pseudo file names (``<string>``, ``<frozen os>``) and relative names
        pass; a sourceless .pyc can claim any name, so the import rule is the second line."""
        filename = getattr(args[0], "co_filename", None) if args else None
        if not isinstance(filename, str) or self.inside(filename):
            return None
        if not os.path.isabs(filename):  # noqa: PTH117 - a str test, no Path per event
            return None
        return f"code from {_shown(filename)}, outside the engine's folders"

    def _trusted_entry(self, entry: object) -> bool:
        try:
            return isinstance(entry, str) and normal_path(entry) in self.entries
        except ValueError:  # an embedded NUL character
            return False


def pickle_refusal(args: tuple[object, ...]) -> str | None:
    """Why a ``pickle.find_class`` event (module, name) is refused, or None: only a class that is
    defined in one of PICKLE_MODULES, which are imported by then, may be loaded."""
    if len(args) < 2:  # noqa: PLR2004 - module, name
        return "a malformed lookup"
    module, name = args[0], args[1]
    if isinstance(module, str) and module in PICKLE_MODULES and isinstance(name, str):
        loaded = sys.modules.get(module) if name.isidentifier() else None
        found = None if loaded is None else vars(loaded).get(name)
        if isinstance(found, type) and found.__module__ == module:
            return None
    return f"{_shown(module)}.{_shown(name)}, which parso's cache never pickles"


def open_refusal(args: tuple[object, ...]) -> str | None:
    """Why an ``open`` event (path, mode, flags) is refused while files are guarded, or None:
    a FIFO, a socket or a block device, whose open() can block the engine forever, and a
    character device opened as a file object (a module that is a link to /dev/zero would be read
    forever). Descriptors that C code opens with mode None, such as os.urandom()'s /dev/urandom,
    pass. os.stat() raises no audit event; a path that cannot be checked is left to open()."""
    path = args[0] if args else None
    if path is None or isinstance(path, int):
        return None
    try:
        # os.stat() takes the str, bytes and path-like paths of the event; anything else raises.
        mode = os.stat(path).st_mode  # type: ignore[arg-type]  # noqa: PTH116
    except (OSError, TypeError, ValueError):
        return None
    if stat.S_ISREG(mode) or stat.S_ISDIR(mode):
        return None
    if stat.S_ISCHR(mode) and (len(args) < 2 or args[1] is None):  # noqa: PLR2004 - path, mode
        return None
    return f"{_shown(path)}, which is not a regular file"


def normal_path(path: object) -> str:
    """``path`` absolute, normalized and in the platform's case, as the rules compare paths."""
    # Links are not resolved: an import finds a module under the entry as it is spelled.
    text = os.fsdecode(path)  # type: ignore[arg-type]  # str, bytes or path-like, else TypeError
    return os.path.normcase(os.path.abspath(text))  # noqa: PTH100


class _Guard:
    """How many files_guarded() blocks are active."""

    depth = 0


_GUARD: Final = _Guard()


@contextmanager
def files_guarded() -> Iterator[None]:
    """While active, the installed hook refuses to open what is neither a regular file nor a
    directory (open_refusal()). jedi_support wraps every call into Jedi in it: Jedi opens workspace
    files and stub candidates itself, without the engine's bounded reader."""
    _GUARD.depth += 1
    try:
        yield
    finally:
        _GUARD.depth -= 1


class SandboxHook:
    """The audit hook. Raising from it aborts the audited operation in the caller.

    Without ``rules`` it refuses only BLOCKED_EVENTS; install() passes the rules of the sys.path it
    finds.
    """

    def __init__(self, rules: Rules | None = None) -> None:
        self.active = False
        self.rules = rules
        self._checks: dict[str, Callable[[tuple[object, ...]], str | None]] = {}
        if rules is not None:
            self._checks = {
                "import": rules.import_refusal,
                "exec": rules.exec_refusal,
                "pickle.find_class": pickle_refusal,
                "open": _guarded_open_refusal,
            }

    def __call__(self, event: str, args: tuple[object, ...]) -> None:
        if event in BLOCKED_EVENTS:
            log.warning("Sandbox blocked %s (%s).", event, _subject(event, args))
            msg = f"Hearback engine sandbox: {event} is not allowed"
            raise PermissionError(msg)
        check = self._checks.get(event)
        if check is not None:
            refusal = check(args)
            if refusal is not None:
                log.warning("Sandbox refused %s: %s.", event, refusal)
                msg = f"Hearback engine sandbox: {event} refused: {refusal}"
                raise PermissionError(msg)
        if event == PROBE_EVENT:
            self.active = True


def _guarded_open_refusal(args: tuple[object, ...]) -> str | None:
    return open_refusal(args) if _GUARD.depth else None


def install() -> bool:
    """Install the hook process-wide; True if it is verified to be active.

    sys.addaudithook() silently skips the new hook when an existing hook vetoes it, so a probe
    event checks that ours really runs. initialize reports the outcome as ``sandboxed``.
    engine/run_engine.py installs the hook before it imports the server; the call in
    server.main() then adds no second hook and returns the state verified the first time.
    """
    return _installed_hook().active


@functools.cache
def _installed_hook() -> SandboxHook:
    """The hook, added and verified on the first call only, so that the second install()
    neither adds a second hook nor wraps fork_exec twice."""
    hook = SandboxHook(Rules.of(sys.path))
    sys.addaudithook(hook)
    sys.audit(PROBE_EVENT)
    if sys.platform != "win32":
        # Also if the probe failed: the wrapper only raises the event, the hooks decide.
        _posixsubprocess.fork_exec = audited_fork_exec(_posixsubprocess.fork_exec)
    return hook


def audited_fork_exec(original: Callable[..., int]) -> Callable[..., int]:
    """_posixsubprocess.fork_exec that raises FORK_EXEC_EVENT before every call.

    multiprocessing (and so ProcessPoolExecutor) starts spawn children, the fork server and the
    resource tracker through multiprocessing.util.spawnv_passfds, which calls fork_exec directly
    instead of going through subprocess.Popen. Python 3.10 to 3.13 raise no audit event on that
    path; 3.14 and later raise FORK_EXEC_EVENT in C. The wrapper raises it first, with the same
    arguments, so the hook decides and logs on every version. spawnv_passfds looks fork_exec up
    at each call. subprocess.Popen raises its own event before it calls fork_exec, so its
    behavior does not change.
    """

    def fork_exec(*args: Any) -> int:
        # fork_exec(args, executable_list, close_fds, pass_fds, cwd, env, ...); the native event
        # carries executable_list, args and env.
        sys.audit(FORK_EXEC_EVENT, args[1], args[0], args[5])
        return original(*args)

    return fork_exec


def _shown(value: object) -> str:
    """``value`` for the log, cut to _MAX_ARGUMENT_REPR characters."""
    text = value if isinstance(value, str) else repr(value)
    return text if len(text) <= _MAX_ARGUMENT_REPR else f"{text[:_MAX_ARGUMENT_REPR]}..."


def _subject(event: str, args: tuple[object, ...]) -> str:
    """The program, command or address for the log, and nothing else: the arguments of
    subprocess.Popen and _posixsubprocess.fork_exec include the environment, which may hold
    secrets."""
    if not args:
        return "no arguments"
    subject = args[0]
    if event == "subprocess.Popen" and subject is None and len(args) > 1:
        argv = args[1]  # (executable, args, cwd, env); executable is None unless given
        subject = argv[0] if isinstance(argv, list | tuple) and argv else argv
    text = repr(subject)
    return text if len(text) <= _MAX_ARGUMENT_REPR else f"{text[:_MAX_ARGUMENT_REPR]}..."
