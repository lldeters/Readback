// The page side of the export (WP25, D13, D14, ADR 019): builds SVG, PNG, Mermaid or JSON from the
// shown graph, checks the size limits of the protocol before it posts anything (the host drops an
// oversized message without a reply), and sends exportFile or, for "Copy as Mermaid", copyText.
// The host saves the file through its save dialog and workspace.fs, or writes the clipboard, and
// answers with exportDone. The exporter keeps the last outcome as a short status text, which the
// export menu shows and announces; a warning about an export (a Mermaid diagram that renderers may
// refuse, a PNG scaled down below the graph's size) stays in it with the host's answer.
import * as l10n from '@vscode/l10n';
import type { ViewKind } from '../../../src/shared/generated/graph';
import {
  MAX_COPY_TEXT_LENGTH,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_TEXT_LENGTH,
  type ExportDoneMessage,
  type ExportFileMessage,
  type ExportFormat,
} from '../../../src/shared/webviewProtocol';
import { FLOW_NODE_KINDS } from '../graph/aria';
import { hasKind } from '../graph/documentIndex';
import type { HostApi } from '../hostApi';
import type { GraphLayoutSnapshot } from '../layout/graphLayoutController';
import { describeError, truncate } from '../text';
import { buildDisplayList, type DisplayList } from './displayList';
import { buildMatrixDisplayList, matrixClassOf } from './matrix';
import {
  MERMAID_MAX_EDGES,
  MERMAID_MAX_TEXT_LENGTH,
  exceedsMermaidLimits,
  hasMermaid,
  toMermaid,
} from './mermaid';
import { toJson } from './json';
import { PngError, domPngOptions, pngSize, renderPng, type PngOptions } from './png';
import { renderSvg } from './svg';
import { domStyleSource, type StyleSource } from './styles';
import { canvasTextMeasure, clustersOf, type TextMeasure } from './textFit';

/** What the export menu offers: a file in a format, or the Mermaid text on the clipboard. */
export type ExportAction = ExportFormat | 'copyMermaid';

export const EXPORT_ACTIONS: readonly ExportAction[] = [
  'svg',
  'png',
  'mermaid',
  'json',
  'copyMermaid',
];

/** The file extension of each format (Mermaid's own .mmd). */
export const EXPORT_EXTENSIONS: Readonly<Record<ExportFormat, string>> = {
  svg: 'svg',
  png: 'png',
  mermaid: 'mmd',
  json: 'json',
};

/** The names of the formats, which are not translated. */
const FORMAT_NAMES: Readonly<Record<ExportFormat, string>> = {
  svg: 'SVG',
  png: 'PNG',
  mermaid: 'Mermaid',
  json: 'JSON',
};

/** The names of the views (the view switcher's words), for the picture's title. */
const VIEW_NAMES: Readonly<Partial<Record<ViewKind, () => string>>> = {
  classAnatomy: () => l10n.t('Class anatomy'),
  stateMatrix: () => l10n.t('State matrix'),
  callGraph: () => l10n.t('Call graph'),
  controlFlow: () => l10n.t('Control flow'),
  moduleGraph: () => l10n.t('Module graph'),
};

/** The views in file names: ASCII words, the same in every language. */
const VIEW_SLUGS: Readonly<Partial<Record<ViewKind, string>>> = {
  classAnatomy: 'class-anatomy',
  stateMatrix: 'state-matrix',
  callGraph: 'call-graph',
  controlFlow: 'control-flow',
  moduleGraph: 'module-graph',
};

/** Longest label in a suggested file name, in grapheme clusters. */
const MAX_NAME_LABEL = 80;

/** A shown snapshot with a document. */
type WithDocument = Exclude<GraphLayoutSnapshot, { status: 'empty' }>;
type Done = Extract<GraphLayoutSnapshot, { status: 'done' }>;

/** The last outcome, as the menu shows it; the sequence makes the same text announce again. */
export interface ExportStatus {
  readonly text: string;
  readonly error: boolean;
  readonly sequence: number;
}

export interface ExporterOptions {
  readonly host: Pick<HostApi, 'postMessage'>;
  /** The page's window: its theme, its canvas and its fonts. */
  readonly view?: Window;
  /** The theme of one export; the page reads its computed styles (domStyleSource). */
  readonly styles?: () => StyleSource;
  readonly measure?: TextMeasure;
  readonly png?: PngOptions;
}

/** The last name of a symbol id: py:m.C.f@entry and py:m.C.f~path give f. */
function lastName(id: string): string | undefined {
  const symbol = id.split('@')[0]?.split('~')[0] ?? id;
  return symbol.split(/[.:/]/).at(-1);
}

/**
 * The name of the symbol the shown view stands for: the label of the panel target's node, else
 * of the document's focus; for a control flow, whose anchor is its entry with the def line as its
 * label, the function's name.
 */
function anchorLabel(snapshot: WithDocument): string | undefined {
  if (snapshot.status === 'failed') {
    const focus = snapshot.document.focus;
    return focus === undefined ? undefined : lastName(focus);
  }
  const { anchor, index } = snapshot.derived;
  if (anchor === undefined) {
    return undefined;
  }
  const node = index.node(anchor);
  return node === undefined || hasKind(node, ...FLOW_NODE_KINDS) ? lastName(anchor) : node.label;
}

/**
 * A file name for an export: the label of the shown symbol and the view, e.g.
 * "RetryingClient-class-anatomy.svg", without path separators, control characters or the
 * characters Windows does not allow. The host checks it again.
 */
export function suggestedFileName(
  label: string | undefined,
  view: ViewKind,
  format: ExportFormat,
): string {
  const slug = VIEW_SLUGS[view] ?? 'graph';
  const cleaned = clustersOf(
    (label ?? '')
      .replace(/[/\\<>:"|?*\p{Cc}\p{Cf}]/gu, '_')
      .replace(/\s+/gu, ' ')
      .trim(),
  )
    .slice(0, MAX_NAME_LABEL)
    .join('')
    .replace(/^[.\s]+|[.\s]+$/gu, '');
  const stem = cleaned === '' ? slug : `${cleaned}-${slug}`;
  return `${stem}.${EXPORT_EXTENSIONS[format]}`;
}

/** The title of a picture: the view and the shown symbol. */
export function exportTitle(view: ViewKind, label: string | undefined): string {
  const name = VIEW_NAMES[view]?.() ?? view;
  return label === undefined ? name : l10n.t('{view}: {name}', { view: name, name: label });
}

/** Which actions the shown graph allows. */
export function availableActions(snapshot: GraphLayoutSnapshot): ReadonlySet<ExportAction> {
  const actions = new Set<ExportAction>();
  if (snapshot.status === 'empty') {
    return actions;
  }
  actions.add('json');
  if (snapshot.status !== 'done') {
    return actions;
  }
  actions.add('svg');
  actions.add('png');
  if (hasMermaid(snapshot.document.view)) {
    actions.add('mermaid');
    actions.add('copyMermaid');
  }
  return actions;
}

function formatName(format: ExportFormat): string {
  return FORMAT_NAMES[format];
}

/** Why an action is not available: no laid-out graph yet, or a view without Mermaid. */
export function unavailableText(snapshot: GraphLayoutSnapshot): string {
  return snapshot.status === 'done'
    ? l10n.t('The state matrix has no Mermaid diagram.')
    : l10n.t('There is no laid-out graph to export yet.');
}

/**
 * The note on a PNG drawn smaller than the graph (pngSize() below 1 px per pixel of the graph), with
 * the scale in whole percent, or undefined at 1 and above.
 */
export function pngScaleWarning(scale: number): string | undefined {
  if (!(scale < 1)) {
    return undefined;
  }
  const percent = String(Math.max(1, Math.floor(scale * 100)));
  return l10n.t(
    'The PNG image is scaled down to {percent}% of the graph. For a readable picture, save it as SVG, or make the graph smaller with the filters or the focus mode.',
    { percent },
  );
}

export class Exporter {
  private status: ExportStatus = { text: '', error: false, sequence: 0 };
  private readonly listeners = new Set<() => void>();
  /**
   * The warnings of the file exports the page posted, by format, and of the last copy, shown again
   * with the host's answer. A post replaces the format's warning; a cancelled or failed answer
   * leaves it, since it may answer a second export while a save dialog is open (the host cancels
   * that one), whose first export is still to be saved.
   */
  private readonly fileWarnings = new Map<ExportFormat, string>();
  private copyWarning: string | undefined;

  constructor(private readonly options: ExporterOptions) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getStatus = (): ExportStatus => this.status;

  private show(text: string, error = false): void {
    this.status = { text, error, sequence: this.status.sequence + 1 };
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  /** Shows an outcome, followed by the warning of its export. */
  private showWith(text: string, warning: string | undefined): void {
    this.show(warning === undefined ? text : `${text} ${warning}`, warning !== undefined);
  }

  /** The host's answer to exportFile or copyText. */
  done(message: ExportDoneMessage): void {
    const name = formatName(message.format);
    switch (message.outcome) {
      case 'saved': {
        const warning = this.fileWarnings.get(message.format);
        this.fileWarnings.delete(message.format);
        this.showWith(l10n.t('Saved the {format} export.', { format: name }), warning);
        return;
      }
      case 'copied': {
        const warning = this.copyWarning;
        this.copyWarning = undefined;
        this.showWith(l10n.t('Copied the Mermaid diagram to the clipboard.'), warning);
        return;
      }
      case 'cancelled':
        this.show('');
        return;
      case 'failed':
        this.show(
          l10n.t('The {format} export failed. The Hearback log has the details.', {
            format: name,
          }),
          true,
        );
        return;
    }
  }

  /**
   * Exports the shown graph: posts exportFile (or copyText), or shows why it cannot. `selected`
   * is the selected node, whose class the state matrix shows.
   */
  async run(
    action: ExportAction,
    snapshot: GraphLayoutSnapshot,
    selected: string | undefined,
  ): Promise<void> {
    if (!availableActions(snapshot).has(action) || snapshot.status === 'empty') {
      this.show(unavailableText(snapshot), true);
      return;
    }
    try {
      if (action === 'copyMermaid') {
        this.copyMermaid(snapshot);
        return;
      }
      const prepared = await this.fileMessage(action, snapshot, selected);
      if (prepared === undefined) {
        return;
      }
      this.options.host.postMessage(prepared.message);
      // Saved all the same; the status says why a renderer may refuse it or why it is small, and
      // says it again with the host's answer.
      if (prepared.warning === undefined) {
        this.fileWarnings.delete(action);
      } else {
        this.fileWarnings.set(action, prepared.warning);
      }
      this.show(prepared.warning ?? '', prepared.warning !== undefined);
    } catch (error) {
      if (error instanceof PngError) {
        this.show(
          l10n.t(
            'The graph could not be drawn as a PNG image. Save it as SVG, or make it smaller with the filters or the focus mode.',
          ),
          true,
        );
        return;
      }
      this.show(l10n.t('The {format} export failed.', { format: this.actionFormat(action) }), true);
      this.options.host.postMessage({
        type: 'error',
        message: truncate(`Export as ${this.actionFormat(action)}: ${describeError(error)}`),
      });
    }
  }

  private actionFormat(action: ExportAction): string {
    return action === 'copyMermaid' ? formatName('mermaid') : formatName(action);
  }

  private copyMermaid(snapshot: WithDocument): void {
    if (snapshot.status !== 'done') {
      return;
    }
    const diagram = toMermaid(snapshot.input, snapshot.document.view);
    if (diagram === undefined) {
      return;
    }
    if (diagram.text.length > MAX_COPY_TEXT_LENGTH) {
      this.show(
        l10n.t('The Mermaid diagram is too large for the clipboard. Save it as a file instead.'),
        true,
      );
      return;
    }
    const warning = exceedsMermaidLimits(diagram) ? this.mermaidWarning() : undefined;
    this.options.host.postMessage({ type: 'copyText', text: diagram.text });
    this.copyWarning = warning;
    if (warning !== undefined) {
      this.show(warning, true);
    }
  }

  private mermaidWarning(): string {
    return l10n.t(
      'Mermaid renderers may refuse this diagram: it is longer than {length} characters or has more than {edges} edges.',
      { length: String(MERMAID_MAX_TEXT_LENGTH), edges: String(MERMAID_MAX_EDGES) },
    );
  }

  private tooLarge(format: ExportFormat): void {
    this.show(
      l10n.t('The {format} export is too large to save.', { format: formatName(format) }),
      true,
    );
  }

  /** The message to post, with a warning to show; undefined when the page showed why not. */
  private async fileMessage(
    format: ExportFormat,
    snapshot: WithDocument,
    selected: string | undefined,
  ): Promise<{ readonly message: ExportFileMessage; readonly warning?: string } | undefined> {
    const view = snapshot.document.view;
    const suggestedName = suggestedFileName(this.labelOf(snapshot, selected), view, format);
    if (format === 'json') {
      return this.textMessage(format, suggestedName, toJson(snapshot.document));
    }
    if (snapshot.status !== 'done') {
      return undefined;
    }
    if (format === 'mermaid') {
      const diagram = toMermaid(snapshot.input, view);
      if (diagram === undefined) {
        return undefined;
      }
      const prepared = this.textMessage(format, suggestedName, diagram.text);
      return prepared !== undefined && exceedsMermaidLimits(diagram)
        ? { ...prepared, warning: this.mermaidWarning() }
        : prepared;
    }
    const list = this.displayList(snapshot, selected);
    if (format === 'svg') {
      return this.textMessage(format, suggestedName, renderSvg(list));
    }
    const data = await renderPng(list, this.pngOptions());
    if (data.byteLength > MAX_EXPORT_PNG_BYTES) {
      this.tooLarge(format);
      return undefined;
    }
    const message: ExportFileMessage = { type: 'exportFile', format: 'png', suggestedName, data };
    const warning = pngScaleWarning(pngSize(list.width, list.height).scale);
    return warning === undefined ? { message } : { message, warning };
  }

  private textMessage(
    format: Exclude<ExportFormat, 'png'>,
    suggestedName: string,
    data: string,
  ): { readonly message: ExportFileMessage } | undefined {
    if (data.length > MAX_EXPORT_TEXT_LENGTH) {
      this.tooLarge(format);
      return undefined;
    }
    return { message: { type: 'exportFile', format, suggestedName, data } };
  }

  /** The label of the symbol the export stands for: the state matrix's class, else the anchor. */
  private labelOf(snapshot: WithDocument, selected: string | undefined): string | undefined {
    if (snapshot.document.view === 'stateMatrix' && snapshot.status !== 'failed') {
      const { derived } = snapshot;
      return matrixClassOf(derived.index, selected, derived.anchor)?.label;
    }
    return anchorLabel(snapshot);
  }

  /** The picture of the shown graph, or for the state matrix of its table. */
  displayList(snapshot: Done, selected: string | undefined): DisplayList {
    const styles = this.options.styles?.() ?? domStyleSource(this.window());
    const measure = this.options.measure ?? canvasTextMeasure(this.window());
    const title = exportTitle(snapshot.document.view, this.labelOf(snapshot, selected));
    if (snapshot.document.view === 'stateMatrix') {
      const { derived } = snapshot;
      return buildMatrixDisplayList(
        derived.index,
        matrixClassOf(derived.index, selected, derived.anchor),
        { styles, measure, title },
      );
    }
    return buildDisplayList(snapshot, { styles, measure, title });
  }

  private pngOptions(): PngOptions {
    return this.options.png ?? domPngOptions(this.window());
  }

  private window(): Window {
    return this.options.view ?? window;
  }
}
