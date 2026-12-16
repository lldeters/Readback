"""The analysis requests: their registry, the job of a running request and the shared session.

Every analysis package adds one Analysis to ANALYSES, in the order of ADR 012, in the same commit
as its Method entry on both sides. Its loader imports the analysis module on the first request,
so the engine starts without any analysis code, and Jedi or sqlglot load only when an analysis
needs them. The handler checks the params (invalid params: -32602), loads the analysis, runs it
with a Job and sets meta.durationMs of the result to the time the request took. Analyses call
Job.checkpoint() between files and between functions, so a cancelled request ends with -32800
after at most one unit of work. Problems of the analyzed code are diagnostics in the result,
never JSON-RPC errors (ADR 012).
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final, Generic, Protocol, TypeVar

from . import graph, validation
from .graph import ChangeSummary, GraphDocument, IndexResult, Meta
from .protocol import Method

if TYPE_CHECKING:
    from .cache import SourceCache
    from .protocol import (
        CallGraphParams,
        ClassAnatomyParams,
        ControlFlowParams,
        DiffCompareParams,
        FileOverlay,
        IndexFilesParams,
        ModuleGraphParams,
        SourceFile,
        WithheldFile,
    )
    from .python_analysis.changes import BaseModules, ComparisonCache
    from .python_analysis.jedi_support import JediState
    from .python_analysis.workspace_index import WorkspaceIndex
    from .rpc import MethodTable, RequestContext, RequestHandler
    from .workspace import Workspace

P = TypeVar("P")
R = TypeVar("R", GraphDocument, ChangeSummary, IndexResult)
T = TypeVar("T")

# The analysis requests in the order of ADR 012: Methods, capabilities and ANALYSES follow it.
ORDER: Final = (
    "python/classAnatomy",
    "python/callGraph",
    "python/controlFlow",
    "python/moduleGraph",
    "python/indexFiles",
    "diff/compare",
)


class Settings(Protocol):
    """What the analyses read from engine/initialize; server.Engine provides it."""

    @property
    def workspace_trusted(self) -> bool: ...

    @property
    def locale(self) -> str | None: ...

    @property
    def storage_directory(self) -> str | None: ...


class Session:
    """The state that the analyses of one engine process share."""

    def __init__(self, settings: Settings, *, sources: SourceCache | None = None) -> None:
        self.settings = settings
        self._sources = sources
        self._index: WorkspaceIndex | None = None
        self._jedi: JediState | None = None
        self._comparisons: ComparisonCache | None = None
        self._bases: BaseModules | None = None

    @property
    def sources(self) -> SourceCache:
        """The parse cache; the first analysis request creates it."""
        if self._sources is None:
            from .cache import SourceCache  # noqa: PLC0415 - analysis code loads on first use

            self._sources = SourceCache()
        return self._sources

    @property
    def index(self) -> WorkspaceIndex:
        """The workspace index (python/indexFiles); the first request that needs it creates it."""
        if self._index is None:
            from .python_analysis.workspace_index import (  # noqa: PLC0415 - loaded on first use
                WorkspaceIndex,
            )

            self._index = WorkspaceIndex(self.sources)
        return self._index

    @property
    def jedi(self) -> JediState:
        """Jedi's answers (resolution step 3); the first call graph that asks creates them. Jedi
        itself loads only with the first call site that needs it."""
        if self._jedi is None:
            from .python_analysis.jedi_support import (  # noqa: PLC0415 - loaded on first use
                JediState,
            )

            self._jedi = JediState()
        return self._jedi

    @property
    def comparisons(self) -> ComparisonCache:
        """The comparisons with a base kept between requests (ADR 016); the first request that
        compares creates them."""
        if self._comparisons is None:
            from .python_analysis.changes import (  # noqa: PLC0415 - loaded on first use
                ComparisonCache,
            )

            self._comparisons = ComparisonCache()
        return self._comparisons

    @property
    def bases(self) -> BaseModules:
        """The base versions' modules and digests kept between requests (diff/compare); the
        first request that compares with a base text creates them."""
        if self._bases is None:
            from .python_analysis.changes import (  # noqa: PLC0415 - loaded on first use
                BaseModules,
            )

            self._bases = BaseModules()
        return self._bases


class Job:
    """One analysis request while it runs."""

    def __init__(
        self,
        context: RequestContext,
        session: Session,
        *,
        clock: Callable[[], float] = time.perf_counter,
    ) -> None:
        self.context = context
        self.session = session
        self._clock = clock
        self._started = clock()

    @property
    def sources(self) -> SourceCache:
        return self.session.sources

    @property
    def index(self) -> WorkspaceIndex:
        return self.session.index

    def checkpoint(self) -> None:
        """Stop with RequestCancelledError, answered with -32800, if the host cancelled."""
        self.context.check_cancelled()

    def each(self, items: Iterable[T]) -> Iterator[T]:
        """``items`` with a checkpoint before each one, for files and functions."""
        for item in items:
            self.checkpoint()
            yield item

    def elapsed_ms(self) -> float:
        """Milliseconds since the request started."""
        return round((self._clock() - self._started) * 1000, 3)

    def meta(self, *, base_revision: str | None = None) -> Meta:
        """The meta block of the result; the handler sets the final durationMs."""
        return graph.meta(duration_ms=self.elapsed_ms(), base_revision=base_revision)

    def workspace(
        self,
        *,
        source: SourceFile | None = None,
        root: str | None = None,
        files: Sequence[str] = (),
        overlays: Iterable[FileOverlay] = (),
        withheld: Iterable[WithheldFile] = (),
    ) -> Workspace:
        """The files of this request, the host's texts first (ADR 012). Pass every part of
        WorkspaceFiles: a withheld document left out would be read from disk."""
        from .workspace import Workspace  # noqa: PLC0415 - analysis code loads on first use

        return Workspace.of(
            self.sources,
            source=source,
            root=root,
            files=files,
            overlays=overlays,
            withheld=withheld,
        )


@dataclass(frozen=True)
class Analysis(Generic[P, R]):
    """One analysis request: its method, the check of its params and the loader of its code.

    ``load`` imports the analysis module and returns its entry point; _class_anatomy() below is
    an example.
    """

    method: str
    params: Callable[[object], P]
    load: Callable[[], Callable[[P, Job], R]]


def _class_anatomy() -> Callable[[ClassAnatomyParams, Job], GraphDocument]:
    from .python_analysis import class_anatomy  # noqa: PLC0415 - loaded on the first request

    return class_anatomy.analyze


def _call_graph() -> Callable[[CallGraphParams, Job], GraphDocument]:
    from .python_analysis import call_graph  # noqa: PLC0415 - loaded on the first request

    return call_graph.analyze


def _control_flow() -> Callable[[ControlFlowParams, Job], GraphDocument]:
    from .python_analysis import control_flow  # noqa: PLC0415 - loaded on the first request

    return control_flow.analyze


def _module_graph() -> Callable[[ModuleGraphParams, Job], GraphDocument]:
    from .python_analysis import module_graph  # noqa: PLC0415 - loaded on the first request

    return module_graph.analyze


def _index_files() -> Callable[[IndexFilesParams, Job], IndexResult]:
    from .python_analysis import workspace_index  # noqa: PLC0415 - loaded on the first request

    return workspace_index.analyze


def _diff_compare() -> Callable[[DiffCompareParams, Job], ChangeSummary]:
    from .python_analysis import changes  # noqa: PLC0415 - loaded on the first request

    return changes.analyze


# One entry per implemented analysis request, in the order of ORDER.
ANALYSES: Final[tuple[Analysis[Any, Any], ...]] = (
    Analysis(Method.CLASS_ANATOMY, validation.class_anatomy_params, _class_anatomy),
    Analysis(Method.CALL_GRAPH, validation.call_graph_params, _call_graph),
    Analysis(Method.CONTROL_FLOW, validation.control_flow_params, _control_flow),
    Analysis(Method.MODULE_GRAPH, validation.module_graph_params, _module_graph),
    Analysis(Method.INDEX_FILES, validation.index_files_params, _index_files),
    Analysis(Method.DIFF_COMPARE, validation.diff_compare_params, _diff_compare),
)


def register(
    methods: MethodTable,
    session: Session,
    analyses: Sequence[Analysis[Any, Any]] = ANALYSES,
) -> None:
    """Add a handler for each analysis to ``methods``; they must follow ORDER."""
    positions = [ORDER.index(a.method) if a.method in ORDER else -1 for a in analyses]
    if -1 in positions or positions != sorted(set(positions)):
        names = ", ".join(analysis.method for analysis in analyses)
        msg = f"analysis requests must be a subset of ORDER in its order, got: {names}"
        raise ValueError(msg)
    for analysis in analyses:
        methods.add_request(analysis.method, _handler(analysis, session))


def _handler(analysis: Analysis[P, R], session: Session) -> RequestHandler:
    runner: Callable[[P, Job], R] | None = None

    def handle(params: object, context: RequestContext) -> R:
        nonlocal runner
        job = Job(context, session)
        request = analysis.params(params)
        if runner is None:
            runner = analysis.load()
        job.checkpoint()
        result = runner(request, job)
        result["meta"]["durationMs"] = job.elapsed_ms()
        return result

    return handle
