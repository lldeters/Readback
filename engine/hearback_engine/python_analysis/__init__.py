"""Python analyses (CPython ast, optionally Jedi).

The foundations: positions (UTF-16 columns), source (parsing that never raises for bad input),
syntax (syntax newer than the running Python), fstrings (PEP 701 f-strings on 3.10 and 3.11),
symbols (stable ids and ranges of definitions) and modules (module names, imports and the
resolution of names across workspace files); ADR 013 records the model.
Phase 1 builds class anatomy, state matrix, call graph, control flow, module graph and the
side-effect, exception and metric overlays on them (spec 6.1); jedi_support adds Jedi to the call
graph as resolution step 3 (ADR 015).
"""
