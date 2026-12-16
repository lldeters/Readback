// The Visualize lenses: where they sit and what a click shows (P1-089, P1-090, D22, D23), the
// setting (P1-121), and that neither showing nor clicking them reaches anything but the scanner
// and the panel controller (D10). The scanner itself is pinned by pythonDefinitions.test.ts.
import type * as vscode from 'vscode';
import { Uri } from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_LENS_KEY, CODE_LENS_SETTING } from '../engine/settings';
import {
  CODE_LENS_SELECTOR,
  VISUALIZE_COMMAND,
  VisualizeLensProvider,
  isVisualizeArgument,
  lensesOf,
  lensView,
  registerCodeLenses,
  tooLargeForLenses,
  visualizeTarget,
  type VisualizeArgument,
} from './codeLens';
import type { GraphTarget } from './targets';

const SOURCE = [
  'import functools', // 0
  '', // 1
  '', // 2
  '@functools.total_ordering', // 3
  'class Price:', // 4
  '    def __init__(self, amount):', // 5
  '        self.amount = amount', // 6
  '', // 7
  '    @property', // 8
  '    def cents(self):', // 9
  '        return self.amount * 100', // 10
  '', // 11
  '    @cents.setter', // 12
  '    def cents(self, value):', // 13
  '        self.amount = value / 100', // 14
  '', // 15
  '    def ranked(self, others):', // 16
  '        def weight(other):', // 17
  '            return other.amount', // 18
  '        return sorted(others, key=weight)', // 19
  '', // 20
  '', // 21
  'def total(prices):', // 22
  '    class Summary:', // 23
  '        pass', // 24
  '    return sum(p.amount for p in prices)', // 25
  '',
].join('\n');

const fake = vi.hoisted(() => {
  class Emitter {
    private listeners: ((value: unknown) => void)[] = [];
    readonly event = (listener: (value: unknown) => void) => {
      this.listeners.push(listener);
      return {
        dispose: () => {
          this.listeners = this.listeners.filter((entry) => entry !== listener);
        },
      };
    };
    fire(value: unknown): void {
      for (const listener of [...this.listeners]) {
        listener(value);
      }
    }
  }
  const settings: Record<string, unknown> = {};
  return {
    Emitter,
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    providers: [] as { selector: unknown; provider: unknown }[],
    settings,
    configuration: new Emitter(),
    textDocuments: [] as object[],
    folders: [] as { uri: { scheme: string; fsPath: string } }[],
    reads: vi.fn(),
    information: vi.fn(),
  };
});

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    Range: class {
      constructor(
        readonly startLine: number,
        readonly startCharacter: number,
        readonly endLine: number,
        readonly endCharacter: number,
      ) {}
    },
    CodeLens: class {
      constructor(
        readonly range: unknown,
        readonly command?: unknown,
      ) {}
    },
    window: { ...stub.window, showInformationMessage: fake.information },
    languages: {
      registerCodeLensProvider: (selector: unknown, provider: unknown) => {
        fake.providers.push({ selector, provider });
        return new stub.Disposable(() => {
          fake.providers = fake.providers.filter((entry) => entry.provider !== provider);
        });
      },
    },
    workspace: {
      ...stub.workspace,
      get workspaceFolders() {
        return fake.folders;
      },
      get textDocuments() {
        fake.reads();
        return fake.textDocuments;
      },
      getConfiguration: (section?: string) => ({
        get: (key: string) => fake.settings[`${section ?? ''}.${key}`],
      }),
      onDidChangeConfiguration: fake.configuration.event,
    },
    commands: {
      ...stub.commands,
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        fake.commands.set(id, handler);
        return new stub.Disposable(() => {
          fake.commands.delete(id);
        });
      },
    },
  };
});

interface FakeLens {
  readonly range: { startLine: number; startCharacter: number };
  readonly command: {
    title: string;
    tooltip: string;
    command: string;
    arguments: [VisualizeArgument];
  };
}

function documentOf(file: string, text = SOURCE, scheme = 'file') {
  const uri = scheme === 'file' ? Uri.file(file) : { scheme, fsPath: file, toString: () => file };
  return { uri, getText: () => text } as unknown as vscode.TextDocument;
}

/** Kind, lens line, view and the name's position of each lens of SOURCE. */
const EXPECTED = [
  // A decorated class: the lens on its first decorator (D22).
  ['class', 3, 'classAnatomy', 'Price', 4, 6],
  ['method', 5, 'classAnatomy', 'Price.__init__', 5, 8],
  // A property and its setter fold into one property, on the getter's decorator.
  ['property', 8, 'classAnatomy', 'Price.cents', 9, 8],
  ['method', 16, 'classAnatomy', 'Price.ranked', 16, 8],
  // A function nested in a method: its own control flow (D23).
  ['function', 17, 'controlFlow', 'Price.ranked.weight', 17, 12],
  ['function', 22, 'controlFlow', 'total', 22, 4],
  // A class nested in a function: its class anatomy.
  ['class', 23, 'classAnatomy', 'total.Summary', 23, 10],
] as const;

describe('lensesOf', () => {
  it('puts one lens on the first line of every definition, nested ones included (P1-089)', () => {
    const lenses = lensesOf('/work/price.py', SOURCE);
    expect(
      lenses.map((lens) => [
        lens.kind,
        lens.line,
        lens.argument.view,
        lens.argument.localId,
        lens.argument.position.line,
        lens.argument.position.character,
      ]),
    ).toEqual(EXPECTED);
    for (const lens of lenses) {
      expect(lens.argument.file).toBe('/work/price.py');
      expect(isVisualizeArgument(lens.argument)).toBe(true);
    }
  });

  it('opens the class anatomy for classes, methods and properties, the control flow for functions', () => {
    expect(lensView('class')).toBe('classAnatomy');
    expect(lensView('method')).toBe('classAnatomy');
    expect(lensView('property')).toBe('classAnatomy');
    expect(lensView('function')).toBe('controlFlow');
  });

  it('keeps the lenses below an unfinished line while the user types', () => {
    const broken = SOURCE.replace('    def ranked(self, others):', '    def ranked(self, others');
    const lines = lensesOf('/work/price.py', broken).map((lens) => lens.line);
    expect(lines).toContain(22);
    expect(lines).toContain(23);
  });

  it('gives no lenses to a text the engine would not accept (above 1 MiB in UTF-8)', () => {
    const filler = `# ${'x'.repeat(1024)}\n`;
    const large = `${filler.repeat(1024)}def f():\n    pass\n`;
    expect(tooLargeForLenses(large)).toBe(true);
    expect(lensesOf('/work/large.py', large)).toEqual([]);
    // Bytes count, not UTF-16 code units: 'ä' takes two bytes.
    const wide = `# ${'ä'.repeat(530_000)}\ndef f():\n    pass\n`;
    expect(wide.length).toBeLessThan(1024 * 1024);
    expect(tooLargeForLenses(wide)).toBe(true);
    expect(tooLargeForLenses(SOURCE)).toBe(false);
  });
});

describe('isVisualizeArgument', () => {
  const valid: VisualizeArgument = {
    file: '/work/price.py',
    view: 'classAnatomy',
    localId: 'Price',
    position: { line: 4, character: 6 },
  };

  it('accepts a lens argument and rejects anything else', () => {
    expect(isVisualizeArgument(valid)).toBe(true);
    for (const invalid of [
      undefined,
      null,
      'price.py',
      Uri.file('/work/price.py'),
      { ...valid, file: '' },
      { ...valid, view: 'callGraph' },
      { ...valid, view: 'moduleGraph' },
      { ...valid, localId: 3 },
      { ...valid, position: undefined },
      { ...valid, position: { line: -1, character: 0 } },
      { ...valid, position: { line: 1.5, character: 0 } },
      { ...valid, position: { line: 1, character: '0' } },
    ]) {
      expect(isVisualizeArgument(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe('visualizeTarget', () => {
  const method: VisualizeArgument = {
    file: '/work/shop/price.py',
    view: 'classAnatomy',
    localId: 'Price.ranked',
    position: { line: 16, character: 8 },
  };

  it('shows the view of the definition in its workspace folder (P1-090)', () => {
    expect(visualizeTarget(method, SOURCE, ['/work', '/work/shop', '/other'], 'linux')).toEqual({
      view: 'classAnatomy',
      root: '/work/shop',
      file: '/work/shop/price.py',
      position: { line: 16, character: 8 },
    } satisfies GraphTarget);
    // Outside every folder: analyzed on its own.
    expect(visualizeTarget(method, undefined, ['/elsewhere'], 'linux').root).toBe('');
  });

  it('finds the definition again where edits moved it', () => {
    const edited = `import os\n\n${SOURCE.replace('    def ranked(self, others):', '    def  ranked(self, others):')}`;
    expect(visualizeTarget(method, edited, ['/work'], 'linux').position).toEqual({
      line: 18,
      character: 9,
    });
  });

  it('keeps the lens position when the definition is gone or now opens another view', () => {
    const renamed = SOURCE.replace('def ranked(', 'def sorted_by(');
    expect(visualizeTarget(method, renamed, ['/work'], 'linux').position).toEqual(method.position);
    // The definition with this local id is a function now, which opens the control flow.
    const weight: VisualizeArgument = {
      ...method,
      view: 'classAnatomy',
      localId: 'Price.ranked.weight',
      position: { line: 1, character: 1 },
    };
    expect(visualizeTarget(weight, SOURCE, ['/work'], 'linux').position).toEqual({
      line: 1,
      character: 1,
    });
  });
});

describe('VisualizeLensProvider', () => {
  it('makes Visualize lenses with the hidden command and a tooltip per kind', () => {
    const provider = new VisualizeLensProvider(() => true);
    const lenses = provider.provideCodeLenses(
      documentOf('/work/price.py'),
    ) as unknown as FakeLens[];
    expect(lenses.map((lens) => [lens.range.startLine, lens.range.startCharacter])).toEqual(
      EXPECTED.map(([, line]) => [line, 0]),
    );
    for (const lens of lenses) {
      expect(lens.command.title).toBe('Visualize');
      expect(lens.command.command).toBe(VISUALIZE_COMMAND);
      expect(lens.command.arguments).toHaveLength(1);
    }
    expect(lenses.map((lens) => lens.command.tooltip)).toEqual([
      'Show the class anatomy of this class',
      'Show this method in the class anatomy of its class',
      'Show this property in the class anatomy of its class',
      'Show this method in the class anatomy of its class',
      'Show the control flow of this function',
      'Show the control flow of this function',
      'Show the class anatomy of this class',
    ]);
    // The tooltips name no identifier of the analyzed code.
    for (const lens of lenses) {
      expect(lens.command.tooltip).not.toMatch(/Price|ranked|total|weight/);
    }
  });

  it('gives no lenses while the setting is off, and none to documents not on disk (D20)', () => {
    let enabled = false;
    const provider = new VisualizeLensProvider(() => enabled);
    expect(provider.provideCodeLenses(documentOf('/work/price.py'))).toEqual([]);
    enabled = true;
    expect(provider.provideCodeLenses(documentOf('/work/price.py'))).toHaveLength(EXPECTED.length);
    for (const scheme of ['untitled', 'vscode-notebook-cell', 'git']) {
      expect(provider.provideCodeLenses(documentOf('/work/price.py', SOURCE, scheme))).toEqual([]);
    }
    const cancelled = { isCancellationRequested: true } as vscode.CancellationToken;
    expect(provider.provideCodeLenses(documentOf('/work/price.py'), cancelled)).toEqual([]);
  });

  it('gives no lenses to stub files (.pyi), which VS Code opens as Python too (D20)', () => {
    const provider = new VisualizeLensProvider(() => true);
    for (const file of ['/work/price.pyi', '/work/PRICE.PYI']) {
      expect(provider.provideCodeLenses(documentOf(file)), file).toEqual([]);
    }
    expect(provider.provideCodeLenses(documentOf('/work/price.pyw'))).toHaveLength(EXPECTED.length);
  });

  it('asks VS Code for the lenses again when the setting changes', () => {
    const provider = new VisualizeLensProvider(() => true);
    const fired = vi.fn();
    provider.onDidChangeCodeLenses(fired);
    provider.settingChanged();
    expect(fired).toHaveBeenCalledTimes(1);
  });
});

describe('registerCodeLenses', () => {
  let controller: { show: ReturnType<typeof vi.fn<(target: GraphTarget) => void>> };
  let log: {
    debug: ReturnType<typeof vi.fn<(message: string) => void>>;
    error: ReturnType<typeof vi.fn<(message: string) => void>>;
  };
  let registration: vscode.Disposable;

  beforeEach(() => {
    fake.commands.clear();
    fake.providers = [];
    fake.settings = {};
    fake.textDocuments = [];
    fake.folders = [{ uri: Uri.file('/work') }];
    fake.reads.mockReset();
    fake.information.mockReset();
    controller = { show: vi.fn<(target: GraphTarget) => void>() };
    log = { debug: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
    registration = registerCodeLenses(controller, log);
  });

  afterEach(() => {
    registration.dispose();
  });

  function provider(): VisualizeLensProvider {
    expect(fake.providers).toHaveLength(1);
    return fake.providers[0]?.provider as VisualizeLensProvider;
  }

  async function visualize(...args: unknown[]): Promise<void> {
    const handler = fake.commands.get(VISUALIZE_COMMAND);
    expect(handler).toBeDefined();
    await handler?.(...args);
  }

  it('registers the provider for Python files on disk and the hidden command', () => {
    expect(CODE_LENS_SELECTOR).toEqual({ language: 'python', scheme: 'file' });
    expect(fake.providers[0]?.selector).toBe(CODE_LENS_SELECTOR);
    expect([...fake.commands.keys()]).toEqual([VISUALIZE_COMMAND]);
    registration.dispose();
    expect(fake.providers).toEqual([]);
    expect(fake.commands.size).toBe(0);
    registration = registerCodeLenses(controller, log);
  });

  it('reads hearback.codeLens.enabled live and refreshes when it changes (P1-121)', () => {
    const document = documentOf('/work/price.py');
    expect(provider().provideCodeLenses(document)).toHaveLength(EXPECTED.length);
    const fired = vi.fn();
    provider().onDidChangeCodeLenses(fired);
    fake.settings[CODE_LENS_SETTING] = false;
    expect(provider().provideCodeLenses(document)).toEqual([]);
    fake.configuration.fire({ affectsConfiguration: (key: string) => key === CODE_LENS_SETTING });
    expect(fired).toHaveBeenCalledTimes(1);
    // Other settings do not refresh the lenses.
    fake.configuration.fire({ affectsConfiguration: (key: string) => key === 'hearback.graph' });
    expect(fired).toHaveBeenCalledTimes(1);
    fake.settings[CODE_LENS_SETTING] = true;
    expect(provider().provideCodeLenses(document)).toHaveLength(EXPECTED.length);
    expect(CODE_LENS_SETTING).toBe(`hearback.${CODE_LENS_KEY}`);
  });

  it('never shows anything while VS Code asks for lenses (D10)', () => {
    provider().provideCodeLenses(documentOf('/work/price.py'));
    expect(controller.show).not.toHaveBeenCalled();
    expect(fake.reads).not.toHaveBeenCalled();
  });

  it('shows the target of a clicked lens in the panel (P1-090)', async () => {
    const document = documentOf('/work/price.py');
    fake.textDocuments = [document];
    const lenses = provider().provideCodeLenses(document) as unknown as FakeLens[];
    for (const lens of lenses) {
      await visualize(...lens.command.arguments);
    }
    expect(controller.show.mock.calls.map(([target]) => target)).toEqual(
      EXPECTED.map(([, , view, , line, character]) => ({
        view,
        root: '/work',
        file: '/work/price.py',
        position: { line, character },
      })),
    );
  });

  it('takes the position from the open document as it is now', async () => {
    const [lens] = provider().provideCodeLenses(documentOf('/work/price.py')) as unknown as [
      FakeLens,
    ];
    fake.textDocuments = [documentOf('/work/price.py', `\n\n${SOURCE}`)];
    await visualize(...lens.command.arguments);
    expect(controller.show).toHaveBeenCalledWith({
      view: 'classAnatomy',
      root: '/work',
      file: '/work/price.py',
      position: { line: 6, character: 6 },
    });
  });

  it('shows no stub file (.pyi), and says so (D20)', async () => {
    // No lens leads there, but anyone can run the command.
    await visualize({
      file: '/work/price.pyi',
      view: 'classAnatomy',
      localId: 'Price',
      position: { line: 4, character: 6 },
    } satisfies VisualizeArgument);
    expect(controller.show).not.toHaveBeenCalled();
    expect(fake.information).toHaveBeenCalledWith(
      'Hearback does not support stub files (.pyi) in this version.',
    );
  });

  it('ignores a call without a lens argument', async () => {
    await visualize();
    await visualize(Uri.file('/work/price.py'));
    await visualize({ file: '/work/price.py', view: 'moduleGraph', localId: 'x', position: {} });
    expect(controller.show).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalled();
  });

  it('logs a failure instead of throwing', async () => {
    controller.show.mockImplementation(() => {
      throw new Error('boom');
    });
    const [lens] = provider().provideCodeLenses(documentOf('/work/price.py')) as unknown as [
      FakeLens,
    ];
    await visualize(...lens.command.arguments);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});
