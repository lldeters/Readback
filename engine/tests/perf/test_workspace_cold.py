"""A cold engine on a generated 2,000-file workspace (WP27; a report, not a gate).

gen_module.py writes 2,000 modules in packages of 50 into a temporary folder, each importing
service classes of earlier modules. A fresh engine process (support.EngineProcess, started as the
extension starts it) then gets what the host sends for the first workspace-wide view: the
python/indexFiles batches of the host's indexer (src/engine/analysis/workspaceIndexer.ts, at most
250 files each), the module graph, a call graph without Jedi and the first call graph with it
(which imports Jedi, P1-129), then the batches once more, which reuse every cached summary. The
test prints each time and checks only that the requests succeed and the batches cover every file.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Any, Final

import pytest
import support

GENERATOR: Final = support.FIXTURES_DIR / "python" / "perf" / "gen_module.py"
FILES: Final = 2000
# MAX_BATCH_FILES of the host's workspace indexer.
BATCH: Final = 250


def generate(folder: Path) -> list[str]:
    result = subprocess.run(
        [sys.executable, "-I", str(GENERATOR), "workspace", str(folder), "--files", str(FILES)],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    return sorted(str(path) for path in folder.rglob("*.py"))


def focus(root: Path, files: list[str]) -> tuple[Path, str]:
    """A module-level function from the middle of the workspace that calls a service of another
    module, with its file, as a call graph symbol."""
    for file in files[len(files) // 2 :]:
        path = Path(file)
        name = None
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("def "):
                name = line[4:].split("(", 1)[0]
            elif name is not None and line.startswith("    helper = "):
                module = ".".join(path.relative_to(root).with_suffix("").parts)
                return path, f"py:{module}.{name}"
    msg = "no module-level function calls a service of another module"
    raise AssertionError(msg)


def call_graph(
    root: str, files: list[str], source: Path, symbol: str, use_jedi: bool
) -> dict[str, Any]:
    return {
        "source": {"file": str(source)},
        "symbol": symbol,
        "hops": 2,
        "direction": "both",
        "workspace": {"root": root, "files": files},
        "options": {"useJedi": use_jedi, "maxNodes": 300},
    }


@pytest.mark.perf
def test_a_cold_engine_on_a_generated_workspace(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "workspace"
    files = generate(root)
    storage = tmp_path / "storage"
    storage.mkdir()
    source, symbol = focus(root, files)
    lines = sum(len(Path(file).read_text(encoding="utf-8").splitlines()) for file in files)
    times: list[tuple[str, float]] = []
    with support.EngineProcess() as engine:
        _result, startup = engine.initialize(storageDirectory=str(storage))
        times.append(("spawn to initialize", startup))
        for label in ("indexFiles, cold", "indexFiles, cached"):
            total = 0.0
            parsed = reused = 0
            for start in range(0, len(files), BATCH):
                batch = {"root": str(root), "files": files[start : start + BATCH]}
                result, elapsed = engine.result("python/indexFiles", {"workspace": batch})
                assert not result["diagnostics"], result["diagnostics"][:3]
                total += elapsed
                parsed += result["parsed"]
                reused += result["reused"]
            assert parsed + reused == len(files)
            times.append((f"{label} ({parsed} parsed, {reused} reused)", total))
            if label.endswith("cold"):
                workspace = {"root": str(root), "files": files}
                document, elapsed = engine.result(
                    "python/moduleGraph", {"workspace": workspace, "options": {"maxNodes": 300}}
                )
                times.append((f"moduleGraph ({len(document['nodes'])} nodes)", elapsed))
                for use_jedi in (False, True):
                    document, elapsed = engine.result(
                        "python/callGraph", call_graph(str(root), files, source, symbol, use_jedi)
                    )
                    codes = sorted({diagnostic["code"] for diagnostic in document["diagnostics"]})
                    jedi = "with Jedi, the first import" if use_jedi else "without Jedi"
                    times.append(
                        (f"callGraph {jedi} ({len(document['nodes'])} nodes, {codes})", elapsed)
                    )
    with capsys.disabled():
        print(
            f"\ncold workspace, Python {sys.version.split()[0]}, load {support.load_average()}:"
            f" {len(files)} files, {lines} lines"
        )
        for label, elapsed in times:
            print(f"  {label}: {elapsed * 1000:.0f} ms")
