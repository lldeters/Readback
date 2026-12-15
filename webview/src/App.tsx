import '@xyflow/react/dist/style.css';
import './theme.css';
import * as l10n from '@vscode/l10n';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  FailureBanner,
  HostToWebviewMessage,
  LanguageServerComparison,
  PanelView,
  WebviewBootData,
} from '../../src/shared/webviewProtocol';
import {
  BannerList,
  diagnosticBanners,
  shownBanners,
  failureBanner,
  languageServerBanner,
  progressBanner,
  sizeBanner,
  type BannerHandlers,
  type BannerModel,
} from './components/Banner';
import { DetailsPanel } from './components/DetailsPanel';
import { EmptyState } from './components/EmptyState';
import { ExportMenu } from './components/ExportMenu';
import { GraphCanvas } from './components/GraphCanvas';
import { LiveRegion, type Announcement } from './components/LiveRegion';
import { SearchBox } from './components/SearchBox';
import { Toolbar } from './components/Toolbar';
import { ViewError } from './components/ViewError';
import { Exporter } from './export/exporter';
import { EDGE_KIND_ORDER, nodeText } from './graph/aria';
import { hasClassCards } from './graph/inherited';
import { searchNodes } from './graph/search';
import type { HostApi } from './hostApi';
import { useHostConnection } from './hooks/useHostConnection';
import { useThemeKind } from './hooks/useThemeKind';
import { useViewState } from './hooks/useViewState';
import type { GraphLayoutController } from './layout/graphLayoutController';
import { bannerKeys, reportBanners, reportViewState, runTestAction } from './testHooks';
import { truncate } from './text';
import type { ViewFilters, ViewState, Viewport } from './state/viewState';
import { CallGraphView, type ViewRequest } from './views/CallGraphView';
import { ClassAnatomyView } from './views/ClassAnatomyView';
import { ControlFlowView } from './views/ControlFlowView';
import { ModuleGraphView } from './views/ModuleGraphView';
import {
  GraphInteractionContext,
  nextFocusRequest,
  prefersReducedMotion,
  type FocusRequest,
  type GraphInteraction,
  type ViewportRequest,
} from './views/interaction';

export interface AppProps {
  readonly host: HostApi;
  readonly boot: WebviewBootData;
  /** Lays out the documents the host sends (created by bootstrap with the layout worker). */
  readonly layout: GraphLayoutController;
}

const NO_MATCHES: ReadonlySet<string> = new Set();
const NONE_OMITTED: ReadonlySet<string> = new Set();

/** Whether the keyboard focus is in a field, where '/' is text. */
function inField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

/**
 * The graph view: the toolbar, the banners, the page of the shown document's view (class anatomy
 * and state matrix, call graph, control flow, module graph) with the details pane beside it, and
 * the live regions for screen readers (WP23).
 */
export function App({ host, boot, layout }: AppProps) {
  const { colorMode } = useThemeKind();
  const shown = useSyncExternalStore(layout.subscribe, layout.getSnapshot);
  const viewState = useViewState(layout);
  const [selected, setSelected] = useState<string | undefined>();
  const [highlighted, setHighlighted] = useState<string | undefined>();
  const [focusRequest, setFocusRequest] = useState<FocusRequest | undefined>();
  const [query, setQuery] = useState('');
  const [searchSignal, setSearchSignal] = useState(0);
  const [failure, setFailure] = useState<FailureBanner | null>(null);
  // The language-server comparison of the shown call graph (WP24), until the next document.
  const [comparison, setComparison] = useState<LanguageServerComparison | undefined>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | undefined>();
  const [announcement, setAnnouncement] = useState<Announcement | undefined>();
  const [viewportRequest, setViewportRequest] = useState<ViewportRequest | undefined>();
  const [exporter] = useState(() => new Exporter({ host }));
  // The document whose diagnostics the user asked to see in full ('Show N more messages').
  const [allOf, setAllOf] = useState<object | undefined>();
  const detailsId = useId();

  const graph = shown.status === 'pending' || shown.status === 'done' ? shown : undefined;
  const derived = graph?.derived;
  // The nodes the view's builder leaves out (the control flow's unused exits).
  const omitted = graph?.input.omitted ?? NONE_OMITTED;
  // The nodes of a document whose layout failed: their diagnostics stay off the banners.
  const failedNodes = useMemo(
    () =>
      shown.status === 'failed'
        ? new Set(
            (shown.document.nodes as readonly unknown[]).map(
              (node) => (node as { readonly id?: unknown } | null)?.id,
            ),
          )
        : undefined,
    [shown],
  );

  const announce = useCallback((text: string) => {
    setAnnouncement((last) => ({ text, sequence: (last?.sequence ?? 0) + 1 }));
  }, []);

  /**
   * Selects a node and moves to it: the groups that hide it expand first, so that the next layout
   * draws it, and the canvas moves the viewport (and with `moveFocus` the keyboard focus) there.
   */
  const reveal = useCallback(
    (nodeId: string, moveFocus: boolean) => {
      const current = layout.getSnapshot();
      if (current.status !== 'pending' && current.status !== 'done') {
        return;
      }
      const { index, shownAs, choices } = current.derived;
      const node = index.node(nodeId);
      if (node === undefined) {
        return;
      }
      const shownBy = shownAs.get(nodeId);
      if (shownBy === undefined) {
        announce(
          l10n.t('{name} is hidden by the filters or the focus mode.', { name: nodeText(node) }),
        );
        return;
      }
      if (current.input.omitted?.has(shownBy) === true) {
        announce(l10n.t('{name} is not drawn in this view.', { name: nodeText(node) }));
        return;
      }
      if (shownBy !== nodeId) {
        const open: Record<string, boolean> = { ...choices };
        for (const group of [shownBy, ...index.ancestors(shownBy), ...index.ancestors(nodeId)]) {
          open[group] = false;
        }
        layout.updateViewState({ collapsed: open });
      }
      setSelected(nodeId);
      // Read now: an updater runs when React renders, after the focus may have moved on.
      const from = document.activeElement;
      setFocusRequest((last) => nextFocusRequest(last, nodeId, moveFocus, from));
    },
    [layout, announce],
  );
  const focusBox = useCallback((boxId: string) => {
    const from = document.activeElement;
    setFocusRequest((last) => nextFocusRequest(last, boxId, true, from));
  }, []);

  useHostConnection(host, (message: HostToWebviewMessage, receivedAt: number) => {
    switch (message.type) {
      case 'setGraph':
        layout.show(message, receivedAt);
        setComparison(undefined);
        exporter.documentShown();
        return;
      case 'settings':
        // maxNodes and defaultHops apply to the shown graph at once (P1-123).
        layout.updateSettings(message.settings, receivedAt);
        return;
      case 'setBusy':
        setBusy(message.busy);
        setProgress(message.busy ? message.progress : undefined);
        // Start the layout worker while the engine analyses.
        if (message.busy) {
          layout.prewarm();
        }
        return;
      case 'setBanner':
        setFailure(message.banner);
        return;
      case 'languageServer':
        setComparison(message.comparison);
        return;
      case 'highlight':
        setHighlighted(message.nodeId ?? undefined);
        return;
      case 'focusNode':
        reveal(message.nodeId, false);
        return;
      case 'focusSearch':
        setSearchSignal((signal) => signal + 1);
        return;
      case 'test':
        if (boot.testMode) {
          runTestAction(
            message.action,
            layout,
            host,
            (viewport) => {
              setViewportRequest((last) => ({ viewport, sequence: (last?.sequence ?? 0) + 1 }));
            },
            (format) => {
              void exporter.run(format, layout.getSnapshot(), undefined);
            },
          );
        }
        return;
      case 'exportDone':
        exporter.done(message);
        return;
    }
  });

  // Test mode: the page reports its filters and the viewport its canvas shows after it loaded and
  // after each change of either.
  const shownViewport = useRef<Viewport | undefined>(undefined);
  useEffect(() => {
    if (!boot.testMode) {
      return undefined;
    }
    const report = (): void => {
      reportViewState(layout.getViewState(), shownViewport.current, host);
    };
    report();
    return layout.subscribeViewState(report);
  }, [boot.testMode, layout, host]);
  const viewportShown = useMemo(
    () =>
      boot.testMode
        ? (viewport: Viewport) => {
            shownViewport.current = viewport;
            reportViewState(layout.getViewState(), viewport, host);
          }
        : undefined,
    [boot.testMode, layout, host],
  );

  // '/' and Ctrl+F (Cmd+F) focus the search; VS Code also sends Ctrl+F to the workbench, whose
  // keybinding answers with focusSearch, so focusing is idempotent.
  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      const find = (event.ctrlKey || event.metaKey) && !event.altKey && event.key === 'f';
      if (find || (event.key === '/' && !inField(event.target))) {
        event.preventDefault();
        setSearchSignal((signal) => signal + 1);
      }
    };
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', listener);
    };
  }, []);

  const reportFlowError = useCallback(
    (message: string) => {
      host.postMessage({ type: 'error', message: truncate(message) });
    },
    [host],
  );
  const changeViewState = useCallback(
    (change: Partial<ViewState>) => {
      layout.updateViewState(change);
    },
    [layout],
  );
  const requestView = useCallback(
    (request: ViewRequest) => {
      host.postMessage({ type: 'requestView', ...request });
    },
    [host],
  );
  const compareWithLanguageServer = useCallback(() => {
    host.postMessage({ type: 'compareWithLanguageServer' });
  }, [host]);
  const open = useCallback(
    (nodeId: string, focusEditor: boolean) => {
      host.postMessage({ type: 'openNode', nodeId, focusEditor });
    },
    [host],
  );
  const leaveFocusMode = useCallback(() => {
    if (layout.getViewState().focus !== undefined) {
      layout.updateViewState({ focus: undefined });
      announce(l10n.t('The focus mode is off.'));
    }
  }, [layout, announce]);
  const viewportChanged = useCallback(
    (viewport: Viewport) => {
      layout.updateViewState({ viewport });
    },
    [layout],
  );

  // Matches among the nodes the view can show: the filters may hide them, the builder must not.
  const search = useCallback(
    (text: string) =>
      derived === undefined
        ? []
        : searchNodes(derived.index, text).filter((match) => {
            const shownBy = derived.shownAs.get(match.nodeId);
            return shownBy === undefined || !omitted.has(shownBy);
          }),
    [derived, omitted],
  );
  const matches = useMemo(() => search(query), [search, query]);
  const matchedBoxes = useMemo(() => {
    if (derived === undefined || matches.length === 0) {
      return NO_MATCHES;
    }
    const ids = new Set<string>();
    for (const match of matches) {
      const shownBy = derived.shownAs.get(match.nodeId);
      if (shownBy !== undefined) {
        ids.add(shownBy);
      }
    }
    return ids;
  }, [derived, matches]);
  const changeQuery = useCallback(
    (next: string) => {
      setQuery(next);
      if (derived === undefined || next.trim() === '') {
        return;
      }
      const count = search(next).length;
      announce(
        count === 0
          ? l10n.t('No matches')
          : count === 1
            ? l10n.t('1 match')
            : l10n.t('{count} matches', { count: String(count) }),
      );
    },
    [derived, search, announce],
  );

  const validSelected =
    selected !== undefined && derived?.index.has(selected) === true ? selected : undefined;
  const reduceMotion = prefersReducedMotion();
  const interaction = useMemo<GraphInteraction>(
    () => ({
      selected: validSelected,
      highlighted: highlighted === undefined ? undefined : derived?.shownAs.get(highlighted),
      matches: matchedBoxes,
      focusRequest,
      viewportRequest,
      savedViewport: viewState.viewport,
      reduceMotion,
      defaultNode: derived?.anchor,
      select: setSelected,
      moveTo: (nodeId) => {
        reveal(nodeId, true);
      },
      focusBox,
      open,
      escape: leaveFocusMode,
      viewportChanged,
      viewportShown,
    }),
    [
      validSelected,
      highlighted,
      derived,
      matchedBoxes,
      focusRequest,
      viewportRequest,
      viewState.viewport,
      reduceMotion,
      reveal,
      focusBox,
      open,
      leaveFocusMode,
      viewportChanged,
      viewportShown,
    ],
  );

  const bannerHandlers = useMemo<BannerHandlers>(
    () => ({
      retry: () => {
        host.postMessage({ type: 'retry' });
      },
      selectInterpreter: () => {
        host.postMessage({ type: 'selectInterpreter' });
      },
      openDiagnostic: (index) => {
        host.postMessage({ type: 'openDiagnostic', index });
      },
    }),
    [host],
  );
  const banners: BannerModel[] = [];
  if (failure !== null) {
    banners.push(failureBanner(failure, bannerHandlers));
  }
  if (busy && progress !== undefined && progress.total > 0) {
    banners.push(progressBanner(progress));
  }
  if (comparison !== undefined) {
    banners.push(languageServerBanner(comparison));
  }
  const size =
    derived === undefined ? undefined : sizeBanner(derived.size, hasClassCards(derived.view));
  if (size !== undefined) {
    banners.push(size);
  }
  // A document the engine could not parse shows its error over the last graph (P1-025).
  const diagnosticsOf = graph?.broken ?? (shown.status === 'empty' ? undefined : shown.document);
  const anchorNode = derived?.anchor === undefined ? undefined : derived.index.node(derived.anchor);
  const diagnostics =
    diagnosticsOf === undefined
      ? []
      : diagnosticBanners(diagnosticsOf.diagnostics, bannerHandlers, {
          // A node's diagnostic shows in its details; one of a broken document has no node.
          hasNode: (nodeId) =>
            graph === undefined
              ? (failedNodes?.has(nodeId) ?? false)
              : graph.broken === undefined && graph.derived.index.has(nodeId),
          root: layout.getTarget()?.root ?? '',
          shownFile: anchorNode?.range?.file,
        });

  const visible = shownBanners(
    banners,
    diagnostics,
    allOf !== undefined && allOf === diagnosticsOf,
  );

  // Test mode: the page reports the banners it shows after each change (P1-025), and how many
  // the 'Show N more messages' button hides.
  const bannerReport = boot.testMode
    ? JSON.stringify(bannerKeys(visible.shown, diagnosticsOf, visible.more))
    : undefined;
  useEffect(() => {
    if (bannerReport !== undefined) {
      reportBanners(JSON.parse(bannerReport) as string[], host);
    }
  }, [bannerReport, host]);

  let content: ReactNode;
  if (graph !== undefined) {
    const common = {
      snapshot: graph,
      colorMode,
      onFlowError: reportFlowError,
      onViewStateChange: changeViewState,
    };
    switch (graph.document.view) {
      case 'classAnatomy':
      case 'stateMatrix':
        content = <ClassAnatomyView {...common} />;
        break;
      case 'callGraph':
        content = (
          <CallGraphView
            {...common}
            onRequestView={requestView}
            onCompareWithLanguageServer={compareWithLanguageServer}
          />
        );
        break;
      case 'controlFlow':
        content = <ControlFlowView {...common} />;
        break;
      case 'moduleGraph':
        content = <ModuleGraphView {...common} />;
        break;
      default:
        // The SQL views follow with Phase 2; until then their canvas stays empty.
        content = <GraphCanvas colorMode={colorMode} onFlowError={reportFlowError} />;
    }
  } else {
    content = <GraphCanvas colorMode={colorMode} onFlowError={reportFlowError} />;
  }

  const view = shown.status === 'empty' ? undefined : shown.document.view;
  const filters = derived?.filters ?? viewState.filters;
  const edgeKinds =
    derived === undefined
      ? []
      : EDGE_KIND_ORDER.filter((kind) => derived.index.edges.some((edge) => edge.kind === kind));
  const focusActive = viewState.focus !== undefined;
  const toolbar = (
    <Toolbar
      view={view}
      search={
        <SearchBox
          query={query}
          matches={matches}
          index={derived?.index}
          focusSignal={searchSignal}
          onQueryChange={changeQuery}
          onAccept={(nodeId) => {
            reveal(nodeId, true);
          }}
          onLeave={() => {
            const target = validSelected ?? derived?.anchor ?? derived?.nodes[0]?.id;
            if (target !== undefined) {
              reveal(target, true);
            }
          }}
        />
      }
      filters={filters}
      edgeKinds={edgeKinds}
      compared={derived?.index.compared ?? false}
      hops={derived?.hops ?? 1}
      showHops={view !== 'callGraph' && (focusActive || (derived?.changedOnly ?? false))}
      focusActive={focusActive}
      canFocus={validSelected !== undefined}
      nested={view === 'moduleGraph' ? viewState.nested : undefined}
      nestedBoxes={derived?.nodes.length ?? 0}
      detailsOpen={viewState.showDetails}
      detailsId={detailsId}
      busy={busy}
      onNavigate={(direction) => {
        host.postMessage({ type: 'navigate', direction });
      }}
      onRequestView={(next: PanelView) => {
        const anchor = derived?.anchor;
        requestView({
          view: next,
          ...(anchor === undefined ? {} : { nodeId: anchor }),
          ...(next === 'callGraph' && derived !== undefined ? { hops: derived.hops } : {}),
        });
      }}
      onFilters={(next: ViewFilters) => {
        layout.updateViewState({ filters: next });
      }}
      onHops={(hops) => {
        layout.updateViewState({ hops });
      }}
      onToggleFocus={() => {
        if (focusActive) {
          leaveFocusMode();
        } else if (validSelected !== undefined && derived !== undefined) {
          const node = derived.index.node(validSelected);
          layout.updateViewState({ focus: validSelected });
          announce(
            l10n.t('Focus mode: {name} and its neighbors within {hops} hops.', {
              name: node === undefined ? validSelected : nodeText(node),
              hops: String(derived.hops),
            }),
          );
        }
      }}
      onToggleNested={() => {
        layout.updateViewState({ nested: !viewState.nested });
      }}
      onToggleDetails={() => {
        layout.updateViewState({ showDetails: !viewState.showDetails });
      }}
      exportMenu={<ExportMenu exporter={exporter} snapshot={shown} selected={validSelected} />}
    />
  );

  return (
    <GraphInteractionContext.Provider value={interaction}>
      <main className="graph-view">
        {toolbar}
        <BannerList
          shown={visible.shown}
          more={visible.more}
          onShowMore={() => {
            setAllOf(diagnosticsOf);
          }}
        />
        <div className="graph-view__body">
          <div className="graph-view__canvas">
            {content}
            {shown.status === 'empty' ? <EmptyState /> : null}
            {shown.status === 'failed' ? (
              <ViewError reason={shown.reason} lowerMaxNodes={shown.lowerMaxNodes} />
            ) : null}
          </div>
          {graph === undefined ? null : (
            <DetailsPanel
              id={detailsId}
              snapshot={graph}
              selected={validSelected}
              hidden={!viewState.showDetails}
              onSelect={setSelected}
              onMoveTo={(nodeId) => {
                reveal(nodeId, true);
              }}
              onOpen={open}
              onDiff={(nodeId) => {
                host.postMessage({ type: 'openDiff', nodeId });
              }}
              onExpand={(nodeId) => {
                layout.updateViewState({
                  collapsed: { ...graph.derived.choices, [nodeId]: false },
                });
              }}
            />
          )}
        </div>
        <LiveRegion message={announcement} />
        <div className="visually-hidden" role="status" aria-live="polite">
          {shown.status === 'done'
            ? l10n.t('{nodes} nodes and {edges} edges shown.', {
                nodes: String(shown.derived.nodes.filter((node) => !omitted.has(node.id)).length),
                edges: String(shown.input.edges.length),
              })
            : null}
        </div>
      </main>
    </GraphInteractionContext.Provider>
  );
}
