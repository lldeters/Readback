"""Hearback analysis engine.

The extension host starts it as ``python -I -S -X utf8 engine/run_engine.py`` and talks
JSON-RPC 2.0 over stdio (see shared/engine-protocol.schema.json).

Modules:
    server        process setup (stdio, sandbox, logging) and the engine/* methods
    rpc           Content-Length framing, message dispatch and cancellation
    protocol      payload types and constants, mirroring the protocol schema
    validation    checks of incoming params
    graph         graph model, mirroring shared/graph-schema.json
    analysis      registry of the analysis requests, their jobs and the shared session
    cache         bounded in-memory caches (parsed sources by path, hash, engine version)
    workspace     the bounded reader for files and the precedence of the host's texts
    logs          the stderr log format
    sandbox       audit hook against process creation, network, native code and outside code
    runtime_info  interpreter facts and vendored packages for engine/initialize
    python_analysis  positions, parsing, newer syntax, and the Python analyses
    sql_analysis  SQL and dbt analyses of later phases

Nothing here imports sqlglot or jedi at startup, and the engine starts without any analysis
code: the first analysis request loads it.
"""

__all__ = ["ENGINE_VERSION", "MIN_PYTHON", "PROTOCOL_VERSION", "SCHEMA_VERSION"]

# Must equal "version" in package.json (checked by test/repo/versions.test.ts).
ENGINE_VERSION = "0.0.1"
# Must equal PROTOCOL_VERSION in src/engine/protocol.ts.
PROTOCOL_VERSION = 2
# Must equal schemaVersion in shared/graph-schema.json (GraphDocument, ChangeSummary, IndexResult).
SCHEMA_VERSION = 2
MIN_PYTHON = (3, 10)
