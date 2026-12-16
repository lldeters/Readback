"""Helpers shared by the engine tests (tests/ is on pytest's pythonpath).

Framing helpers here are written independently of hearback_engine.rpc, so that the tests do not
check the engine's framing against itself.
"""

from __future__ import annotations

import difflib
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterable, Sequence
from pathlib import Path
from typing import Any, Final, cast

from jsonschema import Draft202012Validator

from hearback_engine import PROTOCOL_VERSION
from hearback_engine.analysis import ANALYSES, Analysis, Job, Session
from hearback_engine.rpc import CancelToken, RequestContext
from hearback_engine.server import Engine

ENGINE_DIR: Final = Path(__file__).resolve().parent.parent
REPO_ROOT: Final = ENGINE_DIR.parent
VENDOR_DIR: Final = ENGINE_DIR / "vendor"
BOOTSTRAP: Final = ENGINE_DIR / "run_engine.py"
SHARED_DIR: Final = REPO_ROOT / "shared"
PROTOCOL_SCHEMA: Final = SHARED_DIR / "engine-protocol.schema.json"
GRAPH_SCHEMA: Final = SHARED_DIR / "graph-schema.json"
EXAMPLES_DIR: Final = SHARED_DIR / "examples"
FIXTURES_DIR: Final = ENGINE_DIR / "tests" / "fixtures"
SNAPSHOT_DIR: Final = ENGINE_DIR / "tests" / "snapshots"
# Writes the snapshots instead of comparing with them (conftest.py registers it).
SNAPSHOT_UPDATE_OPTION: Final = "--snapshot-update"

# The record format of src/engine/stderrLog.ts, plus its continuation lines.
LOG_RECORD: Final = re.compile(r"^\[(trace|debug|info|warning|error)\] (.*)$")
CONTINUATION: Final = "    "

JsonObject = dict[str, Any]
_MISSING: Final = object()


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def validator(schema: JsonObject, definition: str | None = None) -> Draft202012Validator:
    """A validator for the whole schema, or for one of its $defs."""
    if definition is None:
        return Draft202012Validator(schema)
    return Draft202012Validator(
        {"$schema": schema["$schema"], "$defs": schema["$defs"], "$ref": f"#/$defs/{definition}"}
    )


def assert_valid(schema: JsonObject, definition: str | None, instance: object) -> None:
    errors = sorted(validator(schema, definition).iter_errors(instance), key=str)
    assert not errors, "\n".join(f"{list(e.absolute_path)}: {e.message}" for e in errors)


# --- Snapshots --------------------------------------------------------------------------------

# Which def of graph-schema.json a result matches, told apart by a key only it has.
_RESULT_DEFINITIONS: Final = (("view", None), ("hunks", "ChangeSummary"), ("parsed", "IndexResult"))
_SNAPSHOT_NAME: Final = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")


def result_definition(value: object) -> str | None:
    """The def of a result (None: the root, GraphDocument)."""
    if isinstance(value, dict):
        for key, definition in _RESULT_DEFINITIONS:
            if key in value:
                return definition
    msg = f"not an engine result: {str(value)[:80]}"
    raise AssertionError(msg)


def fixture_roots(fixtures: Path = FIXTURES_DIR) -> list[str]:
    """The spellings of the fixtures folder: native and with forward slashes, as given and
    resolved, longest first."""
    resolved = fixtures.resolve()
    spellings = {str(fixtures), fixtures.as_posix(), str(resolved), resolved.as_posix()}
    return sorted(spellings, key=len, reverse=True)


def normalize_snapshot(value: object, *, roots: Iterable[str] | None = None) -> object:
    """``value`` without what differs between runs and machines: durationMs becomes 0,
    engineVersion "<engine>", and absolute paths below the fixtures folder (``roots``), with
    either separator, "<fixtures>/" plus the rest of the path with forward slashes."""
    alternatives = "|".join(re.escape(root) for root in (roots or fixture_roots()))
    pattern = re.compile(rf"(?:{alternatives})((?:[\\/][^\s\"'<>|\\/]*)*)")

    def path(match: re.Match[str]) -> str:
        return "<fixtures>" + match.group(1).replace("\\", "/")

    def walk(item: object, key: str | None = None) -> object:
        if isinstance(item, dict):
            return {name: walk(entry, name) for name, entry in item.items()}
        if isinstance(item, list):
            return [walk(entry) for entry in item]
        if key == "durationMs":
            return 0
        if key == "engineVersion":
            return "<engine>"
        if isinstance(item, str):
            return pattern.sub(path, item)
        return item

    return walk(value)


def render_snapshot(value: object) -> str:
    """JSON with indent 2, sorted keys, non-ASCII text as is and a final line break."""
    return json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


class Snapshot:
    """Compares engine results with JSON files, or writes them with --snapshot-update.

    Every result is validated against shared/graph-schema.json first, in both modes. CI never
    passes the option, so a snapshot changes only in a reviewed commit.
    """

    def __init__(self, directory: Path, *, schema: JsonObject, update: bool) -> None:
        self.directory = directory
        self.schema = schema
        self.update = update

    def path(self, name: str) -> Path:
        if not _SNAPSHOT_NAME.fullmatch(name):
            msg = f"invalid snapshot name {name!r}"
            raise ValueError(msg)
        return self.directory / f"{name}.json"

    def __call__(self, name: str, value: object, *, definition: str | None = None) -> None:
        path = self.path(name)
        assert_valid(self.schema, definition or result_definition(value), value)
        actual = render_snapshot(normalize_snapshot(value))
        if self.update:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(actual, encoding="utf-8", newline="\n")
            return
        if not path.is_file():
            msg = f"snapshot {path} is missing; run pytest {SNAPSHOT_UPDATE_OPTION} to write it"
            raise AssertionError(msg)
        expected = path.read_text(encoding="utf-8")
        if expected != actual:
            diff = "".join(
                difflib.unified_diff(
                    expected.splitlines(keepends=True),
                    actual.splitlines(keepends=True),
                    f"snapshot {name}",
                    "engine result",
                )
            )
            msg = f"snapshot {name} differs (pytest {SNAPSHOT_UPDATE_OPTION} accepts it):\n{diff}"
            raise AssertionError(msg)


# --- Framing ----------------------------------------------------------------------------------


def encode_frame(message: object) -> bytes:
    body = message if isinstance(message, bytes) else json.dumps(message).encode("utf-8")
    return b"Content-Length: " + str(len(body)).encode("ascii") + b"\r\n\r\n" + body


def split_frames(data: bytes) -> list[JsonObject]:
    """Parse a complete byte stream that must consist of frames only (nothing else)."""
    messages: list[JsonObject] = []
    rest = data
    while rest:
        match = re.match(rb"Content-Length: (\d+)\r\n\r\n", rest)
        assert match, f"not a frame header: {rest[:80]!r}"
        start = match.end()
        end = start + int(match.group(1))
        assert len(rest) >= end, "truncated frame"
        messages.append(json.loads(rest[start:end].decode("utf-8")))
        rest = rest[end:]
    return messages


def read_frame(stream: Any) -> JsonObject | None:
    """Read one frame from a blocking binary stream; None at end of stream."""
    header = b""
    while not header.endswith(b"\r\n\r\n"):
        byte = stream.read(1)
        if not byte:
            assert not header, f"stream ended inside a header: {header!r}"
            return None
        header += byte
    match = re.fullmatch(rb"Content-Length: (\d+)\r\n\r\n", header)
    assert match, f"unexpected header {header!r}"
    length = int(match.group(1))
    body = b""
    while len(body) < length:
        chunk = stream.read(length - len(body))
        assert chunk, "stream ended inside a body"
        body += chunk
    return cast("JsonObject", json.loads(body.decode("utf-8")))


def request(method: str, params: object = _MISSING, *, id: int | str = 1) -> JsonObject:
    message: JsonObject = {"jsonrpc": "2.0", "id": id, "method": method}
    if params is not _MISSING:
        message["params"] = params
    return message


def notification(method: str, params: object = _MISSING) -> JsonObject:
    message: JsonObject = {"jsonrpc": "2.0", "method": method}
    if params is not _MISSING:
        message["params"] = params
    return message


def initialize_params(**overrides: object) -> JsonObject:
    params: JsonObject = {
        "protocolVersion": PROTOCOL_VERSION,
        "client": {"name": "pytest", "version": "1.0"},
        "logLevel": "info",
        "workspaceTrusted": True,
        "locale": "en",
    }
    params.update(overrides)
    return params


# --- Params of the analysis requests ----------------------------------------------------------

_REVISION: Final = "3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"
_POSITION: Final = {"line": 17, "character": 8}
_SYMBOL: Final = "py:retrying_client.RetryingClient.get"
_SOURCE: Final = {"file": "/w/retrying_client.py", "text": "class A:\n    pass\n"}
_BASE: Final = {"revision": _REVISION, "file": "/w/old_client.py", "text": "class A:\n    x = 1\n"}
_OVERLAY: Final = {"file": "/w/b.py", "text": "import a\n"}
# A dirty document above the engine's limit: in files, without an overlay, its base omitted.
_WITHHELD: Final = {"file": "/w/a.py", "size": 2_000_000}
_FILE_BASE: Final = {"file": "/w/b.py", "base": {"revision": _REVISION, "text": None}}
_RULES: Final = {"path": "/w/hearback-rules.json", "text": '{"version": 1, "rules": []}'}
_OPTIONS: Final = {"useJedi": False, "maxNodes": 300, "sideEffectRules": _RULES}
_ROOT: Final = {"root": "/w"}
_FILES: Final = {
    "root": "/w",
    "files": ["/w/a.py", "/w/b.py"],
    "overlays": [_OVERLAY],
    "withheld": [_WITHHELD],
    "baseRevision": _REVISION,
    "bases": [_FILE_BASE],
    "omittedBases": ["/w/a.py"],
}
_BATCH: Final = {"root": "/w", "files": ["/w/a.py", "/w/b.py"], "overlays": [_OVERLAY]}

# One valid instance, with every optional key, of each params def of the analysis requests.
PARAMS_EXAMPLES: Final[dict[str, JsonObject]] = {
    "TextPosition": _POSITION,
    "SourceFile": _SOURCE,
    "BaseVersion": _BASE,
    "FileOverlay": _OVERLAY,
    "WithheldFile": _WITHHELD,
    "FileBase": _FILE_BASE,
    "RulesSource": _RULES,
    "AnalysisOptions": _OPTIONS,
    "WorkspaceRoot": _ROOT,
    "WorkspaceFiles": _FILES,
    "WorkspaceBatch": _BATCH,
    "ClassAnatomyParams": {
        "source": _SOURCE,
        "position": _POSITION,
        "symbol": _SYMBOL,
        "base": _BASE,
        "workspace": _FILES,
        "options": _OPTIONS,
    },
    "CallGraphParams": {
        "source": _SOURCE,
        "position": _POSITION,
        "symbol": _SYMBOL,
        "hops": 2,
        "direction": "both",
        "workspace": _FILES,
        "base": _BASE,
        "options": _OPTIONS,
    },
    "ControlFlowParams": {
        "source": _SOURCE,
        "position": _POSITION,
        "symbol": _SYMBOL,
        "base": _BASE,
        "workspace": _ROOT,
        "options": _OPTIONS,
    },
    "ModuleGraphParams": {
        "workspace": _FILES,
        "scopes": ["/w/shop"],
        "focusFile": "/w/a.py",
        "options": _OPTIONS,
    },
    "IndexFilesParams": {"workspace": _BATCH, "options": _OPTIONS},
    "DiffCompareParams": {
        "language": "python",
        "source": _SOURCE,
        "base": _BASE,
        "workspace": _ROOT,
        "options": _OPTIONS,
    },
}


# --- Analyses ---------------------------------------------------------------------------------


class AnalysisSettings:
    """What the analyses read from engine/initialize, for a Job outside the engine."""

    workspace_trusted = True
    locale: str | None = None

    def __init__(self, storage_directory: str | None = None) -> None:
        self.storage_directory = storage_directory


def analysis_job(
    method: str,
    token: CancelToken | None = None,
    *,
    session: Session | None = None,
    clock: Callable[[], float] | None = None,
) -> Job:
    """A Job for calling an analysis directly, without the engine around it; ``session`` keeps
    state across jobs (the default is a new session without a storage directory), and
    ``clock`` (seconds) stands in for time.perf_counter."""
    context = RequestContext(1, method, token or CancelToken())
    if clock is None:
        return Job(context, session or Session(AnalysisSettings()))
    return Job(context, session or Session(AnalysisSettings()), clock=clock)


# --- Processes --------------------------------------------------------------------------------

_DROPPED_VARIABLES: Final = {
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "CONDA_DEFAULT_ENV",
    "CONDA_SHLVL",
    "__PYVENV_LAUNCHER__",
}


def sanitized_env() -> dict[str, str]:
    """The environment the extension gives the engine (src/engine/interpreter/policy.ts)."""
    return {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PYTHON") and key.upper() not in _DROPPED_VARIABLES
    }


def engine_command(script: Path = BOOTSTRAP) -> list[str]:
    return [sys.executable, "-I", "-S", "-X", "utf8", str(script)]


def long_folder(base: Path, length: int = 130) -> Path:
    """A new folder below ``base`` whose path has at least ``length`` characters, as the folders
    below macOS's temporary folder have, whose paths the sandbox's log shortens (sandbox.shown());
    short enough for Windows' 260 characters."""
    name = ("long-folder-" * 22)[: max(8, length - len(str(base)) - 1)]
    folder = base / name
    folder.mkdir()
    return folder


def isolated_python(code: str) -> list[str]:
    """Run ``code`` like the engine runs: isolated, without site, in UTF-8 mode."""
    return [sys.executable, "-I", "-S", "-X", "utf8", "-c", code]


def run_isolated(code: str, *args: str, timeout: float = 120) -> subprocess.CompletedProcess[str]:
    """Run ``code`` with ``args`` like the engine runs (isolated_python()); it must succeed."""
    result = subprocess.run(
        [*isolated_python(code), *args],
        capture_output=True,
        check=False,
        text=True,
        env=sanitized_env(),
        timeout=timeout,
    )
    assert result.returncode == 0, result.stderr
    return result


def assert_log_lines(stderr: str) -> list[str]:
    """Every stderr line is a log record or a continuation line; returns the records."""
    records: list[str] = []
    for line in stderr.splitlines():
        if line.startswith(CONTINUATION) and records:
            continue
        assert LOG_RECORD.match(line), f"not a log line: {line!r}"
        records.append(line)
    return records


# The engine in a fresh process, as run_engine.py starts it but fed from a file: argv is engine/,
# engine/vendor/, the requests, the file for the responses, "sandbox" or "plain", code that runs
# before the engine is imported (with the log installed), and the names of the top-level modules
# to report. Prints one JSON report on stdout.
_SESSION_SCRIPT: Final = r"""
import sys
engine, vendor = sys.argv[1], sys.argv[2]
sys.path[0:0] = [engine, vendor]
from hearback_engine import sandbox
installed = sandbox.install() if sys.argv[5] == "sandbox" else False
finds = [0]
def count(event, args):
    if event == "pickle.find_class":
        finds[0] += 1
sys.addaudithook(count)
import io, json
from pathlib import Path
from hearback_engine import logs
logs.install(sys.stderr)
exec(sys.argv[6])
from hearback_engine.server import Engine
output = io.BytesIO()
with open(sys.argv[3], "rb") as requests:
    code = Engine(requests, output, sandboxed=installed, vendor_dir=Path(vendor)).serve()
Path(sys.argv[4]).write_bytes(output.getvalue())
names = set(sys.argv[7:])
loaded = sorted(name for name in sys.modules if name.split(".")[0] in names)
print(json.dumps({"code": code, "sandboxed": installed, "findClass": finds[0], "modules": loaded}))
"""


def engine_session(
    messages: Sequence[JsonObject],
    work: Path,
    *,
    sandboxed: bool,
    modules: Sequence[str] = ("jedi", "parso", "sqlglot"),
    prelude: str = "",
    timeout: float = 120,
) -> tuple[JsonObject, dict[object, JsonObject], str]:
    """Serve ``messages`` with the engine in a fresh isolated process, with the real sandbox when
    ``sandboxed`` (audit hooks cannot be removed, so never in the test process) and after the code
    ``prelude``. Returns the process's report (code, sandboxed, findClass: the pickle.find_class
    events, modules: which of the top-level ``modules`` it loaded), the responses by id, and its
    stderr."""
    requests = work / "requests.bin"
    responses = work / "responses.bin"
    requests.write_bytes(b"".join(encode_frame(message) for message in messages))
    result = subprocess.run(
        [
            *isolated_python(_SESSION_SCRIPT),
            str(ENGINE_DIR),
            str(VENDOR_DIR),
            str(requests),
            str(responses),
            "sandbox" if sandboxed else "plain",
            prelude,
            *modules,
        ],
        capture_output=True,
        check=False,
        text=True,
        env=sanitized_env(),
        timeout=timeout,
    )
    assert result.returncode == 0, result.stderr
    report: JsonObject = json.loads(result.stdout)
    answers = {frame.get("id"): frame for frame in split_frames(responses.read_bytes())}
    return report, answers, result.stderr


def load_average() -> str:
    """The 1-minute load average for the performance reports, where the system has one. Windows
    has none, and the platform check lets mypy skip ``os.getloadavg`` when it checks for Windows."""
    if sys.platform == "win32":
        return "n/a"
    try:
        return f"{os.getloadavg()[0]:.2f}"
    except (AttributeError, OSError):
        return "n/a"


class EngineProcess:
    """The real engine process, started like the extension starts it (engine_command(), engine/
    as working directory, sanitized_env()) and spoken to over its pipes; the performance tests
    time its requests as the host sees them. A watchdog kills it after ``timeout`` seconds."""

    def __init__(self, *, timeout: float = 600) -> None:
        self.spawned = time.perf_counter()
        self.process = subprocess.Popen(
            engine_command(),
            cwd=ENGINE_DIR,
            env=sanitized_env(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._watchdog = threading.Timer(timeout, self.process.kill)
        self._watchdog.start()
        self._stderr = b""
        self._drain = threading.Thread(target=self._read_stderr, name="engine-stderr", daemon=True)
        self._drain.start()
        self._id = 0

    def _read_stderr(self) -> None:
        if self.process.stderr is not None:
            self._stderr = self.process.stderr.read()

    def call(self, method: str, params: object = _MISSING) -> tuple[JsonObject, float]:
        """Sends a request and returns its response with the seconds from writing the request to
        reading the whole response."""
        assert self.process.stdin is not None
        self._id += 1
        data = encode_frame(request(method, params, id=self._id))
        started = time.perf_counter()
        self.process.stdin.write(data)
        self.process.stdin.flush()
        response = read_frame(self.process.stdout)
        elapsed = time.perf_counter() - started
        assert response is not None, f"the engine closed stdout: {self.stderr()[-2000:]}"
        assert response.get("id") == self._id, response
        return response, elapsed

    def initialize(self, **overrides: object) -> tuple[JsonObject, float]:
        """engine/initialize: its result and the seconds from spawning the engine to the answer,
        the time the extension waits before its first request (test_e2e.py's cold start)."""
        result, _elapsed = self.result("engine/initialize", initialize_params(**overrides))
        return cast("JsonObject", result), time.perf_counter() - self.spawned

    def result(self, method: str, params: object = _MISSING) -> tuple[Any, float]:
        """call() for a request that must succeed: its result and the seconds it took."""
        response, elapsed = self.call(method, params)
        assert "result" in response, response
        return response["result"], elapsed

    def stderr(self) -> str:
        """What the engine wrote to stderr; complete only after close()."""
        return self._stderr.decode("utf-8", "replace")

    def close(self) -> int:
        """Shuts the engine down if it still runs and returns its exit code."""
        try:
            if self.process.poll() is None and self.process.stdin is not None:
                self.call("engine/shutdown")
                self.process.stdin.write(encode_frame(notification("engine/exit")))
                self.process.stdin.close()
            return self.process.wait(30)
        finally:
            self._watchdog.cancel()
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait(30)
            self._drain.join(30)
            for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
                if stream is not None and not stream.closed:
                    stream.close()

    def __enter__(self) -> EngineProcess:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


# --- In-process engine ------------------------------------------------------------------------


class EngineHarness:
    """An in-process Engine on OS pipes, served from a background thread like main() would.

    ``analyses`` are the analysis requests the engine serves (default: the built-in ANALYSES); a
    test passes its own stand-ins, or none. Tests can register their own handlers on
    ``harness.engine.methods`` before start(). close() is safe whether or not start() ran.
    """

    def __init__(
        self,
        *,
        vendor_dir: Path = VENDOR_DIR,
        analyses: Sequence[Analysis[Any, Any]] = ANALYSES,
    ) -> None:
        in_read, in_write = os.pipe()
        out_read, out_write = os.pipe()
        self._engine_in = os.fdopen(in_read, "rb")
        self._engine_out = os.fdopen(out_write, "wb", buffering=0)
        self._to_engine = os.fdopen(in_write, "wb", buffering=0)
        self._from_engine = os.fdopen(out_read, "rb")
        try:
            self.engine = Engine(
                self._engine_in,
                self._engine_out,
                sandboxed=False,
                vendor_dir=vendor_dir,
                analyses=analyses,
            )
        except BaseException:
            self._close_pipes()
            raise
        self._received: queue.Queue[JsonObject | None] = queue.Queue()
        self._collector = threading.Thread(target=self._collect, name="test-collector", daemon=True)
        self._server = threading.Thread(target=self._serve, name="test-engine", daemon=True)
        self._exit_code: int | None = None
        self._input_closed = False
        self._started = False

    def start(self) -> EngineHarness:
        self._started = True
        self._collector.start()
        self._server.start()
        return self

    def _serve(self) -> None:
        self._exit_code = self.engine.serve()

    def _collect(self) -> None:
        while True:
            message = read_frame(self._from_engine)
            self._received.put(message)
            if message is None:
                return

    # --- talking to the engine ---

    def send_raw(self, data: bytes) -> None:
        self._to_engine.write(data)

    def send(self, *messages: JsonObject) -> None:
        self.send_raw(b"".join(encode_frame(message) for message in messages))

    def receive(self, timeout: float = 10.0) -> JsonObject:
        try:
            message = self._received.get(timeout=timeout)
        except queue.Empty:
            msg = f"no message from the engine within {timeout} s"
            raise AssertionError(msg) from None
        assert message is not None, "the engine closed its output"
        return message

    def call(self, method: str, params: object = _MISSING, *, id: int | str = 1) -> JsonObject:
        self.send(request(method, params, id=id))
        response = self.receive()
        assert response.get("id") == id, response
        return response

    def initialize(self, **overrides: object) -> JsonObject:
        response = self.call("engine/initialize", initialize_params(**overrides), id="init")
        assert "result" in response, response
        return cast("JsonObject", response["result"])

    def close_input(self) -> None:
        if not self._input_closed:
            self._input_closed = True
            self._to_engine.close()

    def wait_exit(self, timeout: float = 10.0) -> int:
        self._server.join(timeout)
        assert not self._server.is_alive(), "the engine did not stop"
        assert self._exit_code is not None
        return self._exit_code

    def no_more_messages(self, timeout: float = 0.2) -> bool:
        """True if the engine sends nothing within ``timeout`` (or only closes its output)."""
        try:
            return self._received.get(timeout=timeout) is None
        except queue.Empty:
            return True

    def close(self) -> None:
        """Stop the engine if it runs and close every pipe; safe to call more than once."""
        self.close_input()
        if self._started:
            self._server.join(10)
        # The engine never closes its own output; closing it here ends the collector.
        self._engine_out.close()
        if self._started:
            self._collector.join(10)
        self._close_pipes()

    def _close_pipes(self) -> None:
        for stream in (self._to_engine, self._engine_out, self._engine_in, self._from_engine):
            stream.close()
