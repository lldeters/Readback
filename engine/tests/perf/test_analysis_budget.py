"""The engine's analysis budget (spec 8, P1-130, WP27; `npm run test:engine:perf`).

One run is what the requirement names for an edited file: python/classAnatomy, whose document
carries the side-effect, exception and metric overlays of every method, with the edited text as
the dirty document's overlay, plus diff/compare of the same file against its base (the Changes
view). The file is the committed 1,000-line fixtures/python/perf/perf_1000_lines.py, which
gen_module.py writes; the working text adds a method and changes a line, and every request
appends a comment of its own, so that the engine parses the working text again each time (the
parse cache keys by the text's SHA-256). Jedi is not involved: neither analysis imports it
whatever options.useJedi says (test_handlers.py,
test_only_jedi_resolution_imports_jedi_parso_or_sqlglot), and the requests turn it off as well.
After three warm-ups, the median of 15 runs must stay under 300 ms in one of up to three rounds,
as the phase 1 plan has it for the perf job and as the layout gates take theirs: a slow phase of
the machine does not fail the gate on its own, a budget missed three rounds in a row does. The
budget gates on Linux (CI's ubuntu-latest) and is only reported elsewhere (windows-latest), as in
the Node layout gate.

Each run also sends the class anatomy compared with the same base, as the host asks for it when
the edited file has a Git base (ADR 016, a base in every view); the test reports its time beside
the gate, without gating it.

The requests go to the real engine process (support.EngineProcess), started as the extension
starts it, like test_e2e.py's cold start: the sandbox's audit hook, the framing, the validation
and the serialization of the results are part of what the host waits for, and the in-process
harness would leave out the hook. Each time runs from writing the request to reading the whole
response.
"""

from __future__ import annotations

import statistics
import subprocess
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import pytest
import support

PERF_DIR: Final = support.FIXTURES_DIR / "python" / "perf"
PERF_FILE: Final = PERF_DIR / "perf_1000_lines.py"
GENERATOR: Final = PERF_DIR / "gen_module.py"
# The budget of spec 8 for the class anatomy with its overlays plus diff/compare.
BUDGET_MS: Final = 300.0
WARM_UPS: Final = 3
RUNS: Final = 15
# Rounds of RUNS runs; the first whose median is within the budget ends them.
ROUNDS: Final = 3
# The systems where the budget gates; the others report it.
ENFORCED: Final = sys.platform == "linux"
REVISION: Final = "5d41402abc4b2a76b9719d911017c592ae0f1c3b"
FOCUS: Final = "py:perf_1000_lines.OrderService4"
# The user's edit: a new method in the first service and a changed line in its load().
ADDED: Final = (
    "    @staticmethod\n    def normalize(key: str) -> str:\n",
    "    def size(self) -> int:\n        return len(self._cache)\n\n"
    "    @staticmethod\n    def normalize(key: str) -> str:\n",
)
CHANGED: Final = ("        self.count += 1\n", "        self.count += 2\n")


def test_the_committed_file_is_what_the_generator_writes() -> None:
    """The gate measures the file gen_module.py writes, and the file has 1,000 lines."""
    result = subprocess.run(
        [sys.executable, "-I", str(GENERATOR), "perf-file", "--check"],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert len(PERF_FILE.read_text(encoding="utf-8").splitlines()) == 1000


def working_text(base: str) -> str:
    for old, new in (ADDED, CHANGED):
        assert old in base, old
        base = base.replace(old, new, 1)
    return base


# The requests of one run: (label, method, whether the budget counts it).
ANATOMY: Final = "python/classAnatomy"
COMPARE: Final = "diff/compare"
COMPARED_ANATOMY: Final = "python/classAnatomy with a base"
LABELS: Final = (ANATOMY, COMPARE, COMPARED_ANATOMY)
GATED: Final = (ANATOMY, COMPARE)


def requests(path: str, root: str, base: str, text: str, run: int) -> list[tuple[str, str, Any]]:
    """The run's requests as (label, method, params), each with a text of its own."""
    options = {"useJedi": False, "maxNodes": 300}
    based = {"revision": REVISION, "file": path, "text": base}

    def anatomy(label: str) -> dict[str, Any]:
        edited = f"{text}# run {run}, {label}: {uuid.uuid4().hex}\n"
        return {
            "source": {"file": path, "text": edited},
            "symbol": FOCUS,
            "workspace": {
                "root": root,
                "files": [path],
                "overlays": [{"file": path, "text": edited}],
            },
            "options": options,
        }

    compared = f"{text}# run {run}, {COMPARE}: {uuid.uuid4().hex}\n"
    return [
        (ANATOMY, "python/classAnatomy", anatomy(ANATOMY)),
        (
            COMPARE,
            "diff/compare",
            {
                "language": "python",
                "source": {"file": path, "text": compared},
                "base": based,
                "workspace": {"root": root},
                "options": options,
            },
        ),
        (COMPARED_ANATOMY, "python/classAnatomy", {**anatomy(COMPARED_ANATOMY), "base": based}),
    ]


def check(label: str, result: Any) -> None:
    """The results are the full analyses, not an early exit."""
    if label == COMPARE:
        assert result["baseRevision"] == REVISION
        assert result["hunks"], "the comparison found no hunks"
        assert any(node.get("change") == "modified" for node in result["symbols"])
        return
    kinds = {node["kind"] for node in result["nodes"]}
    assert {"class", "method", "attribute", "property"} <= kinds, kinds
    assert len(result["nodes"]) > 150, len(result["nodes"])
    assert not [d for d in result["diagnostics"] if d["code"] == "graph-truncated"]
    # The overlays of every method: its metrics, side effects and exceptions (load() of each
    # service opens a file, catches FileNotFoundError and raises OrderError).
    methods = [node["props"] for node in result["nodes"] if node["kind"] == "method"]
    assert all("metrics" in props and "sideEffects" in props for props in methods)
    for overlay in ("sideEffects", "raises", "catches"):
        assert any(props[overlay] for props in methods), f"no method has {overlay}"
    if label == COMPARED_ANATOMY:
        assert result["meta"]["baseRevision"] == REVISION
        assert any(node.get("change") == "added" for node in result["nodes"])


def median_ms(values: list[float]) -> float:
    return statistics.median(values) * 1000


@dataclass
class Round:
    """The seconds of a round's runs (the gated requests together) and of each request, with
    the engine's own durationMs."""

    runs: list[float] = field(default_factory=list)
    times: dict[str, list[float]] = field(default_factory=lambda: {label: [] for label in LABELS})
    engine_ms: dict[str, list[float]] = field(
        default_factory=lambda: {label: [] for label in LABELS}
    )

    @property
    def median(self) -> float:
        return median_ms(self.runs)

    def summary(self) -> str:
        return (
            f"median {self.median:.1f} ms of {len(self.runs)} runs,"
            f" min {min(self.runs) * 1000:.1f}, max {max(self.runs) * 1000:.1f}"
        )


def measure(engine: support.EngineProcess, path: Path, runs: range) -> Round:
    """Sends the requests of ``runs`` and checks each result."""
    base = path.read_text(encoding="utf-8")
    text = working_text(base)
    found = Round()
    for run in runs:
        total = 0.0
        for label, method, params in requests(str(path), str(path.parent), base, text, run):
            result, elapsed = engine.result(method, params)
            check(label, result)
            if label in GATED:
                total += elapsed
            found.times[label].append(elapsed)
            found.engine_ms[label].append(result["meta"]["durationMs"])
        found.runs.append(total)
    return found


@pytest.mark.perf
def test_class_anatomy_and_diff_compare_stay_within_the_budget(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The workspace folder holds the file as committed; the edited text is the dirty document's.
    path = tmp_path / PERF_FILE.name
    path.write_text(PERF_FILE.read_text(encoding="utf-8"), encoding="utf-8", newline="\n")
    rounds: list[Round] = []
    with support.EngineProcess() as engine:
        engine.initialize()
        measure(engine, path, range(WARM_UPS))
        while len(rounds) < ROUNDS:
            first = WARM_UPS + len(rounds) * RUNS
            measured = measure(engine, path, range(first, first + RUNS))
            rounds.append(measured)
            with capsys.disabled():
                print(
                    f"\nanalysis budget, Python {sys.version.split()[0]},"
                    f" load {support.load_average()}, round {len(rounds)}:"
                    f" {measured.summary()} (budget {BUDGET_MS:.0f} ms)"
                    + ("" if ENFORCED else f", reported only on {sys.platform}")
                )
                for label in LABELS:
                    print(
                        f"  {label}: median {median_ms(measured.times[label]):.1f} ms"
                        f" (in the engine {statistics.median(measured.engine_ms[label]):.0f} ms)"
                        + ("" if label in GATED else ", reported only")
                    )
            if measured.median < BUDGET_MS:
                break
    if ENFORCED:
        assert min(measured.median for measured in rounds) < BUDGET_MS, (
            f"no round within the budget of {BUDGET_MS:.0f} ms: "
            + "; ".join(f"round {i}: {r.summary()}" for i, r in enumerate(rounds, 1))
        )
