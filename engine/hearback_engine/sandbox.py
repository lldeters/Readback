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
  installed (the engine, its vendored packages and the standard library), only the standard library
  modules that those folders hold (or that are built in) may be imported, and a module whose file
  lies outside those folders (an extension module of the workspace) never is.
- ``exec``: code objects from a file outside those folders never run; pseudo file names such as
  ``<string>`` and ``<frozen os>`` pass.
- ``open``, only while files_guarded() is active (around every call into Jedi): a FIFO, a socket
  or a device, such as a FIFO named ``client.pyi``, is refused instead of blocking the engine or
  being read forever (open_refusal()); with FileLimits, so is a file outside the folders Jedi may
  read (as spelled or with its links resolved), a file the host withholds and a file above the
  engine's size limit (FileLimits.place_refusal() and size_refusal()).

Every refusal is logged as a warning, its paths shortened in the middle when they are long
(shown()), with one exception: settle_uname() computes platform.uname() before Jedi is imported,
and on Windows platform tries the ``ver`` command for the system's version; the hook refuses that
process like every other, but logs it at debug level.

engine/run_engine.py installs the hook before it imports the server, so the module-level code of
the server and of everything it imports already runs under it. The hook is defense in depth
against libraries that try such operations (jedi spawns an interpreter unless it is configured
not to), not a boundary against hostile code in the engine process: the engine's guarantee is that
it never imports or runs the code it analyzes. Audit hooks cannot be removed, so tests install it
in subprocesses only and test the rules through Rules and the hook object directly.
"""

from __future__ import annotations

import functools
import importlib.machinery
import logging
import os
import platform
import stat
import sys
import threading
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

# Raised once after installation to prove the hook is really active (see install()).
PROBE_EVENT: Final = "hearback.sandbox.probe"
# A log line shows at most this many characters of a path, module or program (shown()): of a
# longer one, its first _SHOWN_HEAD characters, _ELISION and its end.
_MAX_ARGUMENT_REPR: Final = 120
_SHOWN_HEAD: Final = 40
_ELISION: Final = "..."


@dataclass(frozen=True)
class Rules:
    """The rules for imports, code and pickles (ADR 015), relative to the folders the engine
    trusts: the sys.path entries when the sandbox was installed, which run_engine.py has made
    engine/, engine/vendor/ and the standard library (``-I -S``: no site-packages)."""

    # The trusted sys.path entries, normalized (normal_path()).
    entries: frozenset[str]
    # The same folders with a trailing separator, for prefix tests.
    prefixes: tuple[str, ...]
    # The top-level standard library modules that may be imported while sys.path holds foreign
    # entries: those the trusted folders hold, the built-in ones and those already loaded.
    stdlib: frozenset[str]

    @classmethod
    def of(cls, paths: Iterable[object], *, stdlib: Iterable[str] | None = None) -> Rules:
        """The rules for the sys.path entries ``paths``; entries that are not text are ignored,
        as the import system ignores them. ``stdlib`` defaults to available_stdlib() of the
        entries."""
        texts = [path for path in paths if isinstance(path, str)]
        entries = frozenset(normal_path(path) for path in texts)
        prefixes = tuple(sorted(e if e.endswith(os.sep) else e + os.sep for e in entries))
        names = available_stdlib(texts) if stdlib is None else frozenset(stdlib)
        return cls(entries, prefixes, names)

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
            return f"{module!r} from {shown(filename)}, outside the engine's folders"
        if not isinstance(path, list) or not isinstance(module, str):
            return None
        if module.partition(".")[0] in self.stdlib:
            return None
        foreign = [entry for entry in path if not self._trusted_entry(entry)]
        if foreign:
            return f"{module!r} while sys.path holds {shown(foreign[0])}"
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
        return f"code from {shown(filename)}, outside the engine's folders"

    def _trusted_entry(self, entry: object) -> bool:
        try:
            return isinstance(entry, str) and normal_path(entry) in self.entries
        except ValueError:  # an embedded NUL character
            return False


def available_stdlib(paths: Iterable[str]) -> frozenset[str]:
    """The names of sys.stdlib_module_names that this interpreter can import from ``paths`` (the
    trusted folders), are built in or are already loaded. sys.stdlib_module_names also names the
    modules of other platforms (winreg and msvcrt on POSIX, pwd and grp on Windows): exempting
    those would let a sourceless .pyc of such a name in a foreign sys.path entry, whose code
    object claims a file in the standard library, pass both the import and the exec rule. The
    search runs before the hook is added and raises no import event."""
    folders = list(paths)
    found = set(sys.builtin_module_names)
    for name in sys.stdlib_module_names:
        if name in found or name in sys.modules:
            found.add(name)
            continue
        try:
            spec = importlib.machinery.PathFinder.find_spec(name, folders)
        except (ImportError, OSError, ValueError):
            spec = None
        if spec is not None:
            found.add(name)
    return frozenset(found)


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
    return f"{shown(module)}.{shown(name)}, which parso's cache never pickles"


def open_refusal(args: tuple[object, ...], limits: FileLimits | None = None) -> str | None:
    """Why an ``open`` event (path, mode, flags) is refused while files are guarded, or None:
    a FIFO, a socket or a block device, whose open() can block the engine forever, and a
    character device opened as a file object (a module that is a link to /dev/zero would be read
    forever); with ``limits``, also what FileLimits refuses. Descriptors that C code opens with
    mode None, such as os.urandom()'s /dev/urandom, pass. os.stat() raises no audit event; a path
    that cannot be checked is left to open()."""
    path = args[0] if args else None
    if path is None or isinstance(path, int):
        return None
    mode = args[1] if len(args) > 1 else None
    checked = limits if mode is not None else None
    refusal = None if checked is None else checked.place_refusal(path)
    if refusal is not None:
        return refusal
    try:
        # os.stat() takes the str, bytes and path-like paths of the event; anything else raises.
        status = os.stat(path)  # type: ignore[arg-type]  # noqa: PTH116
    except (OSError, TypeError, ValueError):
        return None
    if stat.S_ISREG(status.st_mode):
        return None if checked is None else checked.size_refusal(path, status.st_size)
    if stat.S_ISDIR(status.st_mode) or (stat.S_ISCHR(status.st_mode) and mode is None):
        return None
    return f"{shown(path)}, which is not a regular file"


@dataclass(frozen=True)
class FileLimits:
    """What files_guarded() lets Jedi open besides open_refusal()'s checks (ADR 015): files below
    ``folders`` only (the standard library, the vendored packages, Jedi's cache folder and the
    request's source roots), never a file the host withholds, and outside ``unlimited`` (the
    standard library, the vendored packages and the cache folder) no file above ``max_bytes``,
    the engine's own limit: the engine cannot use a module it cannot read, and parsing a large
    one would cost Jedi seconds. Jedi takes the refusal for a module or stub that does not
    exist. A path must lie below the folders both as spelled and with its links resolved
    (real_path()): parso pickles the text of every file Jedi parses into the cache folder, so a
    workspace file that links to a file elsewhere (a credentials file, /proc/self/environ, which
    stat() reports as an empty regular file) would otherwise be copied to disk."""

    # Normalized folders with a trailing separator (normal_path()).
    folders: tuple[str, ...]
    unlimited: tuple[str, ...]
    max_bytes: int
    # Normalized paths, as given and with their links resolved.
    refused: frozenset[str]
    # The folders with their links resolved (real_path()), with a trailing separator.
    real_folders: tuple[str, ...]

    @classmethod
    def of(
        cls,
        *,
        folders: Iterable[str],
        unlimited: Iterable[str],
        max_bytes: int,
        refused: Iterable[str] = (),
    ) -> FileLimits:
        folders = list(folders)
        refused = list(refused)
        return cls(
            _prefixes(folders),
            _prefixes(unlimited),
            max_bytes,
            frozenset(
                [*(normal_path(path) for path in refused), *(real_path(path) for path in refused)]
            ),
            _prefixes(folders, resolve=True),
        )

    def place_refusal(self, path: object) -> str | None:
        """Why opening ``path`` is refused before its size counts, or None."""
        try:
            normal = normal_path(path)
        except (TypeError, ValueError):
            return f"{shown(path)}, which is no file path"
        # A folder itself counts too: an entry such as python310.zip is a file.
        if not (normal + os.sep).startswith(self.folders):
            return f"{shown(path)}, outside the folders Jedi may read"
        real = real_path(path)
        if not (real + os.sep).startswith(self.real_folders):
            return f"{shown(path)}, a link to {shown(real)} outside the folders Jedi may read"
        if normal in self.refused or real in self.refused:
            return f"{shown(path)}, which the host withholds"
        return None

    def size_refusal(self, path: object, size: int) -> str | None:
        """Why opening the regular file ``path`` of ``size`` bytes is refused, or None."""
        if size <= self.max_bytes or (normal_path(path) + os.sep).startswith(self.unlimited):
            return None
        return f"{shown(path)}, which has {size} bytes, more than {self.max_bytes}"


def _prefixes(folders: Iterable[str], *, resolve: bool = False) -> tuple[str, ...]:
    found = {(real_path if resolve else normal_path)(folder) for folder in folders}
    return tuple(sorted(f if f.endswith(os.sep) else f + os.sep for f in found))


def normal_path(path: object) -> str:
    """``path`` absolute, normalized and in the platform's case, as the rules compare paths."""
    # Links are not resolved: an import finds a module under the entry as it is spelled.
    text = os.fsdecode(path)  # type: ignore[arg-type]  # str, bytes or path-like, else TypeError
    return os.path.normcase(os.path.abspath(text))  # noqa: PTH100


def real_path(path: object) -> str:
    """normal_path() of ``path`` with its links resolved, where the file really is. Resolving
    raises no audit event (os.lstat(), os.readlink())."""
    text = os.fsdecode(path)  # type: ignore[arg-type]  # str, bytes or path-like, else TypeError
    return os.path.normcase(os.path.realpath(text))


class _Guard:
    """How many files_guarded() blocks are active, and the limits of the innermost."""

    depth = 0
    limits: FileLimits | None = None


_GUARD: Final = _Guard()


class _Probe:
    """The thread on which settle_uname() runs platform.uname(), None outside the call."""

    thread: int | None = None


_PROBE: Final = _Probe()


@contextmanager
def files_guarded(limits: FileLimits | None = None) -> Iterator[None]:
    """While active, the installed hook refuses to open what is neither a regular file nor a
    directory, and with ``limits`` what they refuse (open_refusal()). jedi_support wraps every
    call into Jedi in it: Jedi opens workspace files and stub candidates itself, without the
    engine's bounded reader."""
    previous = _GUARD.limits
    _GUARD.depth += 1
    _GUARD.limits = limits
    try:
        yield
    finally:
        _GUARD.depth -= 1
        _GUARD.limits = previous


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
            subject = _subject(event, args)
            if event in PROCESS_EVENTS and _PROBE.thread == threading.get_ident():
                log.debug(
                    "Sandbox blocked %s (%s) while platform.uname() probed the system, "
                    "as expected.",
                    event,
                    subject,
                )
            else:
                log.warning("Sandbox blocked %s (%s).", event, subject)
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
    return open_refusal(args, _GUARD.limits) if _GUARD.depth else None


def settle_uname() -> None:
    """Let platform.uname() find the system's name and version, which platform keeps for the
    process, while the hook refuses the processes it tries to start without a warning (ADR 015).

    On Windows, platform.uname() asks win32_ver(), which on Python 3.10 and 3.11, and on later
    versions when WMI fails, first runs the ``ver`` command through a shell (three spellings of
    it); the hook refuses it like every process, and platform takes the version from
    sys.getwindowsversion() and still answers ``Windows``. That refusal is expected, so the hook
    logs it at debug level, but only for process events, only on the calling thread and only
    during this call: everything else it blocks keeps its warning. jedi_support calls it before
    it imports Jedi, whose import asks platform.system() (parso.cache, jedi.settings). Never call
    it before install(): the command would run."""
    previous = _PROBE.thread
    _PROBE.thread = threading.get_ident()
    try:
        platform.uname()
    finally:
        _PROBE.thread = previous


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


def shown(value: object) -> str:
    """``value`` as a refusal or a block names it in the log: its text (repr() unless it is a str)
    of at most _MAX_ARGUMENT_REPR characters, so that a log line stays bounded. A longer text keeps
    its start and its end, where a path has its file name: a file below macOS's temporary folder
    (/private/var/folders/...) easily has a longer path."""
    text = value if isinstance(value, str) else repr(value)
    if len(text) <= _MAX_ARGUMENT_REPR:
        return text
    tail = _MAX_ARGUMENT_REPR - _SHOWN_HEAD - len(_ELISION)
    return f"{text[:_SHOWN_HEAD]}{_ELISION}{text[-tail:]}"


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
    return shown(repr(subject))
