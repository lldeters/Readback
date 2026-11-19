"""Python analyses (CPython ast and symtable, optionally Jedi).

The foundations: positions (UTF-16 columns), source (parsing that never raises for bad input),
syntax (syntax newer than the running Python) and fstrings (PEP 701 f-strings on 3.10 and 3.11).
Phase 1 builds class anatomy, state matrix, call graph, control flow, module graph and the
side-effect, exception and metric overlays on them (spec 6.1).
"""
