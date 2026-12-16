# ADR 019: Export formats: SVG, PNG, Mermaid and JSON

- Status: Accepted (plan decisions D13 and D14, approved by the owner on 2026-11-08); the
  refinements below were confirmed by the owner on 2026-12-15, but for one of the milestone 6
  follow-ups, which is still to be reported
- Date: 2026-12-12

## Context

Phase 1 asks for exports of the shown graph (P1-111 to P1-114): SVG, PNG, Mermaid and the full
GraphDocument as JSON, saved by the host (P1-128: also in remote workspaces), with hostile labels
kept as text (P1-100). D13 decided an own SVG renderer and a Canvas 2D backend for PNG from the
same display list, so that the Content Security Policy of [ADR 008](008-webview.md) stays as it
is ([ADR 018](018-elk-layout-and-size-policy.md) keeps it), PNG scaled down to at most 16,384 px
per side and 64 M px in area, a localized error for a canvas that gives no PNG, Mermaid as
classDiagram and flowchart, and the save dialog plus `workspace.fs` in the host. D14 added "Copy as
Mermaid" to the export menu.

The research for this work package (2026-12-12, Chromium 158, VS Code 1.105 and 1.149 sources,
Mermaid 10.9.8, 11.17.2 and 12.4.1) found:

- React Flow renders only the boxes in the viewport above 300 boxes, so the DOM cannot be the
  source of an export; the layout model can (`LayoutInput`, the laid-out ELK graph,
  `toReactFlow()`).
- Under the webview's policy (`default-src 'none'`, no `img-src`), 2D drawing, `Path2D`,
  `measureText()` and `toBlob()` cause no violation; an `<img>` with a `blob:` URL violates
  `img-src`, `fetch()` of a `blob:` URL violates `connect-src`. Chromium encodes up to 65,535 px
  per side and 268 M px; beyond that `toBlob()` gives null and the context is lost.
- `getComputedStyle()` gives `color-mix()` results as `color(srgb r g b / a)`, which SVG viewers do
  not all read; colors must be resolved and rewritten.
- The webview's outer frame drops the transfer list of `postMessage()`; VS Code serializes a typed
  array's whole underlying buffer into the message for extensions whose `engines.vscode` is 1.57 or
  newer, so a `Uint8Array` arrives as one.
- Mermaid renders Markdown in class diagrams (11 and 12: `__init__` shows as a bold "init"), turns
  `#<n>;` into placeholders (`ﬂ°°<n>¶ß`) that cannot be escaped, reads `%%{` anywhere as a
  directive, refuses empty quoted labels, and refuses diagrams longer than 50,000 characters or
  flowcharts with more than 500 edges; a diagram cannot raise either limit. `click`, `link` and
  `callback` exist in both diagram types. The encoding recipe below rendered 19 hostile labels
  verbatim in all three versions.

## Decision

### The display list (webview/src/export/displayList.ts, matrix.ts)

An export is built from the finished layout of the shown graph: the laid-out ELK graph through
`toReactFlow()`, with absolute positions, and the box models of the view builders. The display
list holds primitives in flow coordinates (rect, polygon, path with lines and cubic segments,
text with its baseline and measured width, icon), the canvas color and the bounds with a 16 px
margin, in drawing order: package frames that contain other boxes, then every edge (cycle rails,
change band, line, arrowhead), then branch labels and cycle marks, then the boxes. Boxes draw what
the page draws: frames as inset outlines, the change symbol or the hidden-changes dot, the kind
icon, texts cut with an ellipsis at whole grapheme clusters (runs cut together where one element
has `text-overflow: ellipsis`, flex items shrunk as CSS does), card sections, rows, change stripes
and badges, function boxes with unresolved reasons, summary boxes with their count, module boxes
with names and toggles, the control flow's shapes (the decision as `decisionPoints()`). Arrowheads
are triangles computed from the last segment (the marker's geometry: tip 0.9 px past the end,
9 px long, 9 px wide), so SVG and Canvas draw them alike without `<marker>`. The geometry
constants come from `cardContent.ts`, `boxes.ts`, `buildControlFlow.ts`, `buildModuleGraph.ts`
and `edgeLabels.ts`, which the page uses too.

The theme is resolved when the user exports (styles.ts): hidden probe elements with the classes of
the real elements, inside an element with the canvas's classes below the body, give the computed
colors, outlines, dash patterns, stroke widths, opacities, radii and fonts; the probes are removed
in the same task. High Contrast (body classes) and forced colors (media query) apply as they do in
the page. Colors become RGBA and are written as `#rrggbb` plus an opacity; the canvas color is made
opaque. Text is measured with a 2D canvas in the resolved fonts.

The state matrix view exports its table, not the class cards: for the class the details pane
shows (the selection's class, else the anchor's, else the first class), a heading
"Attribute accesses of <class>", the independent parts, the table of methods and properties ×
attributes with R, W or RW, change marks and the self badge, and the line that explains the
letters.

### SVG (svg.ts)

A string builder writes one element per primitive: `<?xml …?>`, an `<svg>` with `viewBox`,
`role="img"` and a `<title>`, a background rect, rects, polygons, paths, texts with
`xml:space="preserve"`, icons as a `<g>` with a transform. Presentation attributes only: no
`<style>`, `<script>`, `<foreignObject>`, `<image>`, `<a>`, `href`, `on*` attribute, `url()` or
DOCTYPE. Text and attribute values are XML-escaped after characters XML 1.0 forbids (C0 controls
but tab, line feed and carriage return; U+FFFE, U+FFFF; unpaired surrogates) became U+FFFD. A cut
text carries the full text as its `<title>`. Fonts are named, not embedded. Numbers have at most
two decimals; the output is deterministic.

### PNG (png.ts)

The same display list is drawn on an `HTMLCanvasElement` with the 2D context (`Path2D` for the
icons) at twice its size, scaled down so that no side exceeds 16,384 px and the area stays within
64 Mi px (64 × 2²⁰, a 256 MiB bitmap). Where that scale falls below 1, so that the PNG is smaller
than the graph on the page, the PNG is saved all the same and the status says so, with the scale in
whole percent, and suggests SVG or a smaller graph (`pngScaleWarning()`). `toBlob()` giving null
(or no 2D context) is a `PngError`, which the page shows as a localized error. The bytes travel in
a `Uint8Array` of their own inside the `exportFile` message.

### Mermaid (mermaid.ts)

`classDiagram` for the class anatomy, `flowchart LR` for the call graph and the module graph,
`flowchart TD` for the control flow; none for the state matrix. Ids are generated (`c0`, `n0`, … in
the order of the boxes). Every text goes through `mermaidText()`: letters, digits and ` .,-+/'!?@=^`
stay, everything else becomes `#<code point>;`, an underscore only at a word boundary, a leading `+`
or `-` too, and Mermaid's placeholder characters are broken with a zero-width space. Empty labels
become `#32;`. Class members: methods with a signature in Mermaid's method syntax (the name, the
parameters between literal parentheses, the return annotation), inherited methods too, with the
class that defines them after the return annotation (Mermaid shows `unit() : str (Shape)`, and
`build(cls) : (Shape)` without an annotation), everything else as encoded text; a member line that
would start with a statement word gets its first letter as an entity. Classes keep inheritance
(`Base <|-- Child`); other edges between two classes become one dependency per class pair, kind,
change status and line style, labelled with the kind; edges within a class are left out. Lines are
solid where the edge is certain and dotted where it is inferred or unresolved (`<|..`, `..>`), as in
the flowcharts. Boxes of a class diagram that are no classes (functions, unresolved targets, summary
boxes) carry their kind as an annotation (`<<Function>>`, shown as «Function»). Flowcharts use
Mermaid's shapes for the control flow (hexagon, rounded, stadium, subroutine), subgraphs for package
boxes, dotted links for inferred, unresolved and exception edges, and labels for branches, edge
kinds other than the view's own, import cycles (`↻ <number>`; a cycle through deferred or
type-only imports, which the page draws with dashed rails, `↻ <number> (deferred or type-only)`)
and, in a call graph compared with the language server (WP24), its disagreements with the page's
flags: "language server only" for a call only the language server reports and "not in language
server" for one it does not report.
The texts the page draws beside or below a label follow it after a middle dot (`label · note`): an
unresolved target's reason (in full, where the page cuts it to three lines, `MAX_REASON_LINES`), a
control-flow node's removed lines, an expanded external package's names, and the change notes in a
class card's title.
Changes show as the symbols + ~ − in labels, not as colors; a collapsed group that hides changes
shows the dot • where the page draws it (D-M4-8): before a summary box's label, before a collapsed
card's "N hidden members" and before a collapsed method, unless the group's own change symbol takes
that place. The text starts with the diagram keyword and has no comment, front matter, directive,
`click`, `link`, `callback`, `style` or `classDef`. A diagram above 50,000 characters, or a
flowchart above 500 edges, is still saved, with a warning that renderers may refuse it. Files end in
`.mmd`.

Left out of the Mermaid text, since a diagram has no place for them that would not misread: the
difference between inferred and unresolved edges (both dotted); a collapsed method's number of
hidden nested functions (`+N`; after its parentheses it would read as the return type); a class
card's bases and decorators lines (bases inside the graph show as inheritance), its mark for a
class of another file, and the badges and notes of member rows (async, accessors, effects,
complexity, a member's change notes, places).

The texts of every export are in the display language, as on the page: the picture's title,
section titles and the state matrix's texts in SVG and PNG, and the edge kinds, branch labels,
"N hidden members", kind annotations and notes in Mermaid. Ids and texts from analyzed code are
never translated, so the same document gives the same file in every language except for these
texts.

### JSON (json.ts)

The full GraphDocument the page shows, as received, whatever the filters hide: two-space
indentation and a final line feed.

### The page (exporter.ts, ExportMenu.tsx)

The toolbar's Export menu follows the filters: Save as SVG…, PNG…, Mermaid…, JSON… and Copy as
Mermaid. JSON is available whenever a document is shown, the others once its layout is done; Mermaid
not for the state matrix. The exporter suggests `<symbol>-<view>.<ext>` (the anchor's label; for a
control flow the function's name; for the state matrix its class), checks the protocol's limits
before it posts (text up to 32 Mi UTF-16 code units, PNG up to 64 MiB, Copy as Mermaid up to 1 Mi
code units), since the host's guard refuses a larger message and can only answer that it failed, and
posts `exportFile` or `copyText`. Its status beside the button (a `role="status"` element) shows the
host's `exportDone` (saved, copied, failed; nothing for cancelled) and the page's own errors (a PNG
the canvas cannot encode, a size above the limit), until the next document is shown (`setGraph`), so
that it never stands beside a graph it does not belong to. A warning about a posted export (the
Mermaid warning, the note on a scaled-down PNG) shows when the page posts it and again after the
host's `saved` or `copied`, after the outcome. The page keeps the warning with each export the host
has not answered yet. Since the host answers an export posted while a save dialog is open at once
(`cancelled`), an answer belongs to the oldest such later file export of its format, and to the one
in the dialog only when there is none; a failed Mermaid answer belongs to a copy while one waits, as
the clipboard answers at once. So a second export of the same format can neither take the waiting
export's warning nor hand it its own. An unexpected exception also goes to the host's log as an
`error` message.

### The host (src/views/exportPolicy.ts, exportFile.ts)

`exportPolicy.ts` (no `vscode`) checks the format and the data again where the bytes are written:
PNG as a `Uint8Array` up to 64 MiB that starts with the PNG signature, text up to 32 Mi UTF-16 code
units written as UTF-8 (a file of at most 96 MiB), the clipboard text up to 1 Mi code units. The
limits count code units, as the protocol does, not bytes. It makes the suggested name valid on every
platform: the characters Windows, macOS or Linux forbid, controls and bidirectional controls become
`_`, dots and spaces at either end go, Windows device names get a leading `_`, the name ends in the
format's extension and is at most 255 UTF-8 bytes. `exportFile.ts` shows `showSaveDialog` with the
default `<folder>/<name>`, a filter for the format, and writes the chosen file with
`workspace.fs.writeFile` (P1-128); Copy as Mermaid uses `env.clipboard.writeText`. The folder is the
workspace folder of the shown graph (`SetGraphMessage.target.root`); for a file outside every folder
it is the file's own folder, and without either (a document of `hearback._test.showDocument`) the
dialog starts where VS Code starts it. Both answer with `exportDone`; `copyText` is answered with
the format `mermaid`. One save dialog runs at a time: an export while one is open is answered
`cancelled`. A file that cannot be written is answered `failed`, logged, and shown as an error
notification, since the user started the export. Its reason names the target in the workspace
folder, so the notification goes through `notificationText()` like every other one with a name from
the workspace ([ADR 017](017-host-integration.md), "No links in notifications"). The VS Code calls
sit behind `ExportPorts`, so that the unit tests stand in for them. For `hearback._test.exportTo`,
`ExportFiles.expect(format, uri, timeoutMs)` directs the next export of the format to the given file
without a dialog; the protocol's test action `{kind: 'export', format}` makes the page export as the
menu does (test mode only).

The graph panel's VS Code adapter (`src/views/graphPanel.ts`) owns one `ExportFiles` and routes the
page's `exportFile` and `copyText` to it; the other requests go to the panel controller
([ADR 017](017-host-integration.md)), which stays free of `vscode`. The `exportDone` answer goes
only to the page of the panel that asked: a panel the user closed while its save dialog was open
gets none, and a new panel does not get the old one's. An `exportFile` or `copyText` that the
protocol's guard refuses (a page that skipped its own checks) writes nothing and is answered at once
with a failed `exportDone` when it names a known format (a copy is always `mermaid`), which also
ends a waiting `hearback._test.exportTo` for a file of that format (a refused copy does not) instead
of letting it time out; without a format no answer could reach the export that waits, so it only
gets the guard's warning in the log (milestone 6 follow-ups, to be reported).

`hearback._test.exportTo(format, path, timeoutMs?)` is registered in ExtensionMode.Test only (D19,
`src/testing/testCommands.ts`). It takes `svg`, `png`, `mermaid` or `json`, an absolute path and a
timeout above 0 and at most 300,000 ms (30,000 by default), and throws on anything else. With a page
that is ready it expects the export, sends the page the test action and resolves with
`{outcome, bytes?, reason?}`: `saved` with the bytes written to exactly that path (no extension
appended, no dialog), else `failed` with the reason (no page ready, nothing within the timeout,
data the policy refused, a failed write, the panel closed). `test/integration/export.test.ts`
exports the engine's class anatomy of `retrying_client.py`, with a function whose label is markup,
into a folder of `os.tmpdir()` as SVG, PNG, Mermaid and JSON, and checks the SVG (inert, the label
escaped), the PNG (signature, an IHDR of twice the SVG's size), the class diagram, the JSON (the
shown document) and that the page reported no CSP violation and no error.

### Refinements of the approved plan (confirmed by the owner on 2026-12-15)

1. The state matrix exports its table (heading, independent parts, table, legend) for the class
   the details pane shows, not the class cards of the canvas; it has no Mermaid.
2. "Sent to the host as a Uint8Array transfer": VS Code ignores a webview's transfer list and
   copies a typed array's whole buffer, so the page sends a `Uint8Array` whose buffer is exactly
   the PNG inside the message, without a transfer list.
3. The page checks the size limits before posting and says why it does not export; the host
   checks again (`exportPolicy.ts`) and also requires the PNG signature.
4. Copy as Mermaid is limited to 1 Mi UTF-16 code units (the protocol's `MAX_COPY_TEXT_LENGTH`),
   not 32 Mi.
5. Mermaid, beyond the plan's rules: no comments, front matter, `link`, `callback`, `style` or
   `classDef`; no empty labels; `*` and a leading `+` or `-` encoded; Mermaid's placeholders broken
   with a zero-width space; member lines that read as statements start with an entity; a warning
   above 50,000 characters or 500 flowchart edges; changes as symbols, no colors, and the
   hidden-changes dot where the page draws it; soft import cycles with the note "(deferred or
   type-only)"; the notes the page draws beside or below labels after a middle dot; the extension
   `.mmd`. Left out: the inferred/unresolved difference, a collapsed method's `+N`, a card's bases,
   decorators and context mark, and the badges and notes of member rows.
6. The class diagram keeps inheritance and one dependency per class pair, edge kind, change status
   and line style (solid where certain, dotted otherwise); edges between members of one class are
   left out, since a class diagram cannot connect members. Boxes that are no classes carry their
   kind as an annotation; inherited methods use the method syntax with the defining class after
   the return annotation.
7. Interaction state is not exported: selection, highlight, search matches, focus outlines; nor the
   dot background, the zoom controls, the panels on the canvas, the toolbar, the banners, the
   details pane and the legend.
8. The theme comes from probe elements, so High Contrast and forced colors are exported as the
   user sees them. The SVG names its fonts without embedding them; on another machine its text may
   render in another font, and a cut text carries the full text in its `<title>`.
9. PNG is drawn at a fixed scale of 2, not at `devicePixelRatio`, which depends on the machine and
   VS Code's zoom; 64 M px is read as 64 × 2²⁰ px (16,384 × 4,096).
10. File names: the page suggests `<symbol>-<view>.<ext>`; the host makes the name valid on every
    platform and appends the extension. What the user chooses in the dialog is kept as chosen.
11. One save dialog at a time; an export while one is open is answered `cancelled`. A failed write
    shows an error notification.
12. The protocol gains the test action `{kind: 'export', format}`; `copyText` is answered with
    `exportDone {format: 'mermaid'}`.
13. The icons' path data are copied into `webview/src/export/icons.ts`; a test renders the React
    icons and checks that the copies match them, so the icon components stay as they are.
14. JSON can be exported whenever a document is shown, also while it is laid out or after its
    layout failed; SVG, PNG and Mermaid once the layout is done.
15. The save dialog's folder ("the default `<folder>/<label>.<ext>`"): the workspace folder of the
    shown graph; for a file outside every folder, which has none, the file's own folder; without
    either, no default location, so VS Code chooses one (and the dialog shows no file name).
16. The exports are handled by the panel's VS Code adapter (`graphPanel.ts`), not by the panel
    controller, which stays free of `vscode`; `exportDone` goes only to the page of the panel that
    asked.
17. `hearback._test.exportTo` takes `(format, path, timeoutMs?)`: an absolute path, written exactly
    as given without a dialog; a timeout of 30 s by default and at most 300 s; it resolves with
    `{outcome, bytes?, reason?}`, and `failed` without a ready page or once the panel closes.
18. Warnings stay with the outcome: the Mermaid warning and the note on a PNG drawn below the
    graph's size (scale under 1, in whole percent) show again after "Saved …" or "Copied …", so that
    a copy, which the host answers within milliseconds, keeps its warning. A PNG below that scale
    is still saved (D13 clamps; it does not refuse). Each answer shows the warning of the export it
    belongs to, also when a second export of the same format is posted while the first waits in
    its save dialog (review nit of milestone 5).
19. The exports' texts follow the display language (titles, section titles, the state matrix's
    texts, Mermaid's edge kinds, branch labels, hidden-members counts, kind annotations and
    notes); ids and texts from analyzed code are never translated.
20. Mermaid carries the language-server comparison's flags (integration review of milestone 6): the
    exporter did not read WP24's edge props, so a call only the language server reports read like an
    inferred engine call and a call it does not report like a confirmed one. The flagged call edges
    now carry the page's flag as their label (`-.->|"language server only"|`,
    `-->|"not in language server"|`); confirmed and resolved calls and Jedi's calls carry none, as
    on the page. SVG and PNG drew the flags already.
21. The status beside the Export button goes when the next document is shown (integration review
    of milestone 6): it stood beside every later graph until the next export.

### Refinements of the milestone 6 follow-ups (to be reported to the owner for confirmation)

1. A refused export is answered: the host's guard dropped an `exportFile` or `copyText` it refused
   without a reply, so the page's status and a waiting `hearback._test.exportTo` waited until their
   timeout. Now the host answers it at once with a failed `exportDone` when the message names a
   known format, and the page shows its usual failure status; a waiting test export of a file of
   that format fails with "an invalid message" (see "The host" above).

## Consequences

- No new dependency and no change of the Content Security Policy. In Chromium 158 with the
  webview's policy, exporting the four views and the state matrix as SVG, PNG, Mermaid and JSON
  in a dark theme, VS Code's Dark High Contrast theme and forced colors caused no violation, no
  page error and no console error; each export took 31 to 106 ms, the PNGs started with the PNG
  signature and had the size of the display list at scale 2. In VS Code (1.150.0 and 1.105.1,
  `test/integration/export.test.ts`) the four formats are written through `workspace.fs` with no
  CSP violation.
- The pictures follow the page: a new element or style in the canvas needs its counterpart in the
  display list. The geometry constants are shared; the icons are checked by a test; the colors come
  from the theme at export time.
- Exports of large graphs are bounded: PNG is scaled down, with a note where it becomes smaller
  than the graph; Mermaid warns where renderers would refuse; text exports above 32 Mi UTF-16 code
  units and PNGs above 64 MiB are refused with a message.
- SVG text depends on the fonts of the machine that shows it.

## Alternatives considered

- `img-src blob:` plus an `<img>` and a canvas to rasterize the SVG: needs a CSP change (D13).
- html-to-image: needs `img-src data:`, is slow, and drops edges (D13).
- Serializing the DOM of the canvas: React Flow renders only the visible boxes above 300.
- A clamp at Chromium's 268 M px: a 1 GiB RGBA bitmap in the webview (D13).
- The device pixel ratio as scale: exports would depend on the machine and the zoom.
- Mermaid colors through `classDef`: Mermaid strips the `;` after a color, and the colors of a
  theme mean little in another renderer; symbols say the same in every theme.
- Embedding fonts in the SVG: needs `font-src`, font files and their licenses.
