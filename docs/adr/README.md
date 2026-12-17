# Architecture decision records

Each record states one decision: its context, the decision itself, the consequences and the
alternatives that were considered. A record is not edited once it is accepted; a later record
supersedes or amends it instead, and both are marked accordingly: the amended record's status line
says "Accepted, amended by ADR NNN", and the amending record says what it changes. Editorial
updates that leave the decision unchanged, such as the new names after the rename in
[ADR 010](010-product-name.md), are one exception. The other is a refinement found while
implementing an accepted record: it goes into a marked block of that record ("to be reported to the
owner for confirmation", later "confirmed by the owner on <date>", or "decided by the owner on
<date>" where the block asked the owner to choose), and an accepted record's Decision section
changes only together with such a block. The owner confirmed this rule on 2026-12-04.
[`docs/architecture.md`](../architecture.md) describes the resulting design.

| ADR                                              | Decision                                                    | Status                                                                                                        |
| ------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [001](001-architecture.md)                       | Extension host, Python analysis engine and React webview    | Accepted                                                                                                      |
| [002](002-toolchain.md)                          | TypeScript 6, ESLint 10, esbuild targets, Vitest, Node 24   | Accepted                                                                                                      |
| [003](003-engine-sandbox.md)                     | Engine process isolation and sandbox                        | Accepted, amended by [015](015-jedi-and-sandbox-rules.md)                                                     |
| [004](004-interpreter-discovery.md)              | Interpreter discovery and Restricted Mode                   | Accepted, amended by [011](011-workspace-interpreter-confirmation.md)                                         |
| [005](005-engine-protocol.md)                    | JSON-RPC 2.0 over stdio between extension and engine        | Accepted, amended by [012](012-contract-v2-and-analysis-requests.md) and [015](015-jedi-and-sandbox-rules.md) |
| [006](006-graph-schema.md)                       | Graph schema, positions and types on both sides             | Accepted, amended by [012](012-contract-v2-and-analysis-requests.md)                                          |
| [007](007-vendoring.md)                          | Vendoring the engine's Python dependencies                  | Accepted                                                                                                      |
| [008](008-webview.md)                            | Webview: CSP, workers, theme and localization               | Accepted, amended by [018](018-elk-layout-and-size-policy.md)                                                 |
| [009](009-license-policy.md)                     | License policy and the license gate                         | Accepted                                                                                                      |
| [010](010-product-name.md)                       | Product name Hearback                                       | Accepted, amended by [020](020-release-and-publishing.md)                                                     |
| [011](011-workspace-interpreter-confirmation.md) | Confirming workspace interpreters from the Python extension | Accepted                                                                                                      |
| [012](012-contract-v2-and-analysis-requests.md)  | Contract v2: graph schema, protocol, analysis requests      | Accepted, amended by [016](016-change-detection.md)                                                           |
| [013](013-python-analysis-model.md)              | Python analysis model: ids, module names, resolution        | Accepted                                                                                                      |
| [014](014-side-effect-rules.md)                  | Side-effect rules and exceptions                            | Accepted                                                                                                      |
| [015](015-jedi-and-sandbox-rules.md)             | Jedi as resolution step 3, its configuration and sandbox    | Accepted                                                                                                      |
| [016](016-change-detection.md)                   | Change detection: modified, Git access, a base in each view | Accepted                                                                                                      |
| [017](017-host-integration.md)                   | Graph panel, commands, editor sync, CodeLens, Changes view  | Accepted                                                                                                      |
| [018](018-elk-layout-and-size-policy.md)         | ELK packaging, layout worker and graph size policy          | Accepted                                                                                                      |
| [019](019-export-formats.md)                     | Export formats: SVG, PNG, Mermaid and JSON                  | Accepted                                                                                                      |
| [020](020-release-and-publishing.md)             | Release and publishing: one VSIX, Trusted Publishing        | Accepted                                                                                                      |

ADRs 012 to 019 record the decisions of the Phase 1 plan
([`docs/plans/phase-1-plan.md`](../plans/phase-1-plan.md)), which the owner approved on 2026-11-08,
and the refinements found while implementing them. ADR 020 (release and publishing, plan decision
D18) was written with the release preparation (WP29). No block marked "to be reported to the owner
for confirmation" is open. The owner confirmed the blocks on 2026-12-03, 2026-12-04, 2026-12-06,
2026-12-15 and 2026-12-16, the last ones being the milestone 6 follow-ups of ADR 017 and ADR 019,
ADR 020's refinement 20 (how strict the check of the release environments is, and that it runs in a
job of its own), and the engine's speed-up: the decisions of ADR 020's performance step (making the
engine faster, option (b), and what came with it), and in ADR 013 and ADR 016 "The engine's speed-up
(milestone 7)", which records the base modules the engine keeps between requests. ADR 016 also
records a gap of the change digests that was closed before the first release (a None in a list of
the syntax tree), and the owner's decisions of 2026-12-16 and 2026-12-17 on a limit of the compared
control flow that its review found ("A statement moved across the end of a block", the second for
`else` blocks). ADR 017's block also records the owner's decisions of 2026-12-16 to add keys that
zoom in, zoom out and fit the graph into the view at every panel size, and to keep for 0.1.0 the
padding with which they fit.

New records use the next number and this outline:

```markdown
# ADR NNN: Title

- Status: Proposed | Accepted | Accepted, amended by ADR NNN | Superseded by ADR NNN
- Date: YYYY-MM-DD

## Context

## Decision

## Consequences

## Alternatives considered
```
