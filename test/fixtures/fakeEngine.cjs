// A stand-in for engine/run_engine.py used by the unit tests (src/engine/**/*.test.ts). It speaks
// the same JSON-RPC protocol over stdio; the scenario (first argument) selects the behaviour of
// the start and of engine/ping.
//
// Analysis requests are served one at a time, like the real engine, and a request that was
// cancelled while it waited is answered with -32800 when its turn comes (rpc.py does the same).
// The name of the analyzed file selects the behaviour:
//   slow-<ms>.py  busy for <ms> ms without looking at cancellation (one long call), then a result
//   wait-<ms>.py  waits <ms> ms, but answers a cancellation at once with -32800
//   hang.py       never answers and ignores cancellation
//   crash.py      the process exits with code 7
//   error.py      an internal error (-32603)
//   syntax.py     a result with a syntax-error diagnostic
//   other names   a result right away
// A graph result holds one module node labelled with the file name. python/indexFiles applies the
// names per file, checks cancellation between files and remembers the files it indexed, so later
// batches report them as reused, also after a cancelled batch.
'use strict';
const path = require('node:path');
const rpc = require('vscode-jsonrpc/node');

const scenario = process.argv[2] ?? 'normal';

const ANALYSIS_METHODS = [
  'python/classAnatomy',
  'python/callGraph',
  'python/controlFlow',
  'python/moduleGraph',
  'python/indexFiles',
  'diff/compare',
];
const VIEWS = {
  'python/classAnatomy': 'classAnatomy',
  'python/callGraph': 'callGraph',
  'python/controlFlow': 'controlFlow',
  'python/moduleGraph': 'moduleGraph',
};

if (scenario === 'too-old') {
  process.stderr.write(
    'HEARBACK_ENGINE_FATAL {"code": "python-too-old", "version": "3.9.6", "required": "3.10"}\n',
  );
  process.exit(3);
}
if (scenario === 'bootstrap-failed') {
  process.stderr.write(
    'HEARBACK_ENGINE_FATAL {"code": "bootstrap-failed", "detail": "ImportError: no module"}\n',
  );
  process.exit(4);
}
if (scenario === 'crash-on-start') {
  process.stderr.write('Traceback (most recent call last):\n  boom\n');
  process.exit(1);
}

function log(message) {
  process.stderr.write(`[info] ${message}\n`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves true when the token is cancelled, false after ms. */
function waitOrCancel(ms, token) {
  return new Promise((resolve) => {
    if (token.isCancellationRequested) {
      resolve(true);
      return;
    }
    const subscription = token.onCancellationRequested(() => {
      clearTimeout(timer);
      subscription.dispose();
      resolve(true);
    });
    const timer = setTimeout(() => {
      subscription.dispose();
      resolve(false);
    }, ms);
  });
}

function behaviour(file) {
  const name = path.basename(file ?? '');
  const timed = /^(slow|wait)-(\d+)\.py$/.exec(name);
  if (timed) {
    return { kind: timed[1], ms: Number(timed[2]) };
  }
  const named = {
    'hang.py': 'hang',
    'crash.py': 'crash',
    'error.py': 'error',
    'syntax.py': 'syntax',
  };
  return { kind: named[name] ?? 'ok', ms: 0 };
}

/** Runs a file's behaviour: 'ok', 'syntax', 'error' or 'cancelled'. */
async function perform(file, token) {
  const { kind, ms } = behaviour(file);
  switch (kind) {
    case 'slow':
      await sleep(ms);
      return 'ok';
    case 'wait':
      return (await waitOrCancel(ms, token)) ? 'cancelled' : 'ok';
    case 'hang':
      return new Promise(() => undefined);
    case 'crash':
      process.exit(7);
      return 'ok';
    default:
      return kind;
  }
}

const meta = () => ({ engineVersion: '0.0.1', durationMs: 1 });
const cancelled = (method) =>
  new rpc.ResponseError(-32800, `${method} was cancelled.`, { kind: 'cancelled' });
const internalError = () =>
  new rpc.ResponseError(-32603, 'boom', { kind: 'internal', detail: 'boom' });

function syntaxError(file) {
  const position = { line: 2, character: 4 };
  return {
    severity: 'error',
    code: 'syntax-error',
    message: "Syntax error: expected ':'",
    args: { detail: "expected ':'" },
    range: { file, start: position, end: position },
  };
}

function result(method, params, file, diagnostics) {
  if (method === 'diff/compare') {
    return {
      schemaVersion: 2,
      file,
      module: path.basename(file, '.py'),
      symbols: [],
      hunks: [],
      diagnostics,
      meta: meta(),
    };
  }
  const name = path.basename(file ?? params.workspace?.root ?? 'workspace');
  return {
    schemaVersion: 2,
    view: VIEWS[method],
    nodes: [{ id: `py:${name}`, kind: 'module', label: name }],
    edges: [],
    diagnostics,
    meta: meta(),
  };
}

/** The files the fake has summaries of; they survive cancelled batches, not a crash. */
const indexed = new Set();

async function indexFiles(params, token) {
  let parsed = 0;
  let reused = 0;
  const overlays = params.workspace.overlays ?? [];
  log(`batch ${params.workspace.files.length} files ${overlays.length} overlays`);
  for (const file of params.workspace.files) {
    if (token.isCancellationRequested) {
      log('cancelled python/indexFiles');
      return cancelled('python/indexFiles');
    }
    if (indexed.has(file)) {
      reused += 1;
      continue;
    }
    const outcome = await perform(file, token);
    if (outcome === 'cancelled') {
      log('cancelled python/indexFiles');
      return cancelled('python/indexFiles');
    }
    if (outcome === 'error') {
      return internalError();
    }
    indexed.add(file);
    parsed += 1;
  }
  return {
    schemaVersion: 2,
    root: params.workspace.root,
    files: params.workspace.files.length,
    parsed,
    reused,
    diagnostics: [],
    meta: meta(),
  };
}

let queue = Promise.resolve();
/** One analysis at a time, in arrival order. */
function serial(task) {
  const run = queue.then(task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function describeOptions(options) {
  if (!options) {
    return 'none';
  }
  const rules = options.sideEffectRules ? options.sideEffectRules.path : 'none';
  return `useJedi=${String(options.useJedi)} maxNodes=${String(options.maxNodes)} rules=${rules}`;
}

if (scenario === 'silent') {
  // Never answers initialize.
  setInterval(() => undefined, 1000);
} else {
  const connection = rpc.createMessageConnection(
    new rpc.StreamMessageReader(process.stdin),
    new rpc.StreamMessageWriter(process.stdout),
  );
  let shutdown = false;

  connection.onRequest('engine/initialize', (params) => {
    process.stderr.write(`[info] initialize from ${params.client.name}\n`);
    process.stderr.write('[warning] two-line message\n    continued\n');
    if (params.storageDirectory !== undefined) {
      log(`storage ${params.storageDirectory}`);
    }
    return {
      engineVersion: '0.0.1',
      protocolVersion: scenario === 'wrong-protocol' ? 99 : params.protocolVersion,
      schemaVersion: scenario === 'wrong-schema' ? 1 : 2,
      python: {
        version: '3.12.3',
        versionInfo: { major: 3, minor: 12, micro: 3, releaseLevel: 'final', serial: 0 },
        implementation: 'cpython',
        executable: '/usr/bin/python3.12',
        platform: 'linux',
      },
      vendored: [],
      capabilities: {
        methods: ['engine/initialize', 'engine/ping', 'engine/shutdown', ...ANALYSIS_METHODS],
      },
      pid: process.pid,
      sandboxed: true,
    };
  });

  connection.onRequest('engine/ping', async (token) => {
    if (scenario === 'hang') {
      // Ignores cancellation, like a single long-running call in the real engine.
      await new Promise(() => undefined);
    }
    if (scenario === 'slow') {
      // Cooperative: answers the cancellation with RequestCancelled.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        token.onCancellationRequested(() => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
      if (token.isCancellationRequested) {
        return new rpc.ResponseError(-32800, 'cancelled');
      }
    }
    if (scenario === 'crash-on-ping') {
      process.exit(7);
    }
    if (scenario === 'error') {
      return new rpc.ResponseError(-32603, 'boom', { kind: 'internal', detail: 'boom' });
    }
    if (scenario === 'not-initialized') {
      // The engine's answer to a request before engine/initialize, in vscode-jsonrpc's own range.
      return new rpc.ResponseError(
        -32002,
        'engine/ping was rejected: engine/initialize must be the first request.',
        { kind: 'not-initialized' },
      );
    }
    return { pong: true };
  });

  for (const method of ANALYSIS_METHODS) {
    connection.onRequest(method, (params, token) => {
      const file =
        method === 'python/indexFiles' ? undefined : (params.source?.file ?? params.focusFile);
      const name = path.basename(file ?? params.workspace?.root ?? '');
      log(`request ${method} ${name}`);
      return serial(async () => {
        if (token.isCancellationRequested) {
          log(`cancelled ${method} ${name}`);
          return cancelled(method);
        }
        log(`start ${method} ${name} options ${describeOptions(params.options)}`);
        if (method === 'python/indexFiles') {
          return indexFiles(params, token);
        }
        const outcome = await perform(file, token);
        if (outcome === 'cancelled') {
          log(`cancelled ${method} ${name}`);
          return cancelled(method);
        }
        if (outcome === 'error') {
          return internalError();
        }
        return result(method, params, file, outcome === 'syntax' ? [syntaxError(file)] : []);
      });
    });
  }

  connection.onRequest('engine/shutdown', () => {
    shutdown = true;
    // Like the real engine: logs while the extension host may already be closing its channel.
    process.stderr.write('[info] Shutdown requested.\n');
    return null;
  });
  connection.onNotification('engine/exit', () => {
    process.stderr.write('[info] Engine stopped: exit.');
    process.exit(shutdown ? 0 : 1);
  });
  connection.onNotification('engine/setLogLevel', (params) => {
    process.stderr.write(`[info] level ${params.level}\n`);
  });
  connection.onClose(() => {
    process.exit(shutdown ? 0 : 1);
  });
  connection.listen();
}
