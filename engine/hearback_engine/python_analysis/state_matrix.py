"""The state matrix of a class (P1-064, ADR 013): its methods and properties against the
attributes they use, with R, W or RW in each cell that is not empty.

A read gives R; a write and a mutation give W (``self.items.append(x)`` changes the attribute's
state as much as ``self.items = []`` does); both give RW. What nested functions and lambdas inside
a method do counts for the method's row. The columns are the class's own attributes in the order
of their first assignment, then the inherited attributes its rows use, in the order of their first
use; the webview shows the matrix as it comes, so the engine fixes the order.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Sequence
from typing import TYPE_CHECKING, Final, Literal

if TYPE_CHECKING:
    from hearback_engine.graph import StateAccess, StateCell, StateMatrix

AccessKind = Literal["reads", "writes", "mutates"]
_READ: Final = 1
_WRITE: Final = 2
_ACCESS: Final[dict[int, StateAccess]] = {_READ: "R", _WRITE: "W", _READ | _WRITE: "RW"}


def state_matrix(
    rows: Sequence[str],
    own: Sequence[str],
    accesses: Iterable[tuple[str, str, AccessKind]],
    *,
    inherited: Collection[str] = (),
) -> StateMatrix:
    """The matrix of ``rows`` (method and property ids, in display order) against ``own``
    (the class's attribute ids, in display order) and the ``inherited`` attribute ids that the
    rows use. ``accesses`` are (row, attribute, kind) in source order; others are ignored."""
    known_rows = set(rows)
    columns = list(own)
    known = set(own)
    found: dict[tuple[str, str], int] = {}
    for row, column, kind in accesses:
        if row not in known_rows:
            continue
        if column not in known:
            if column not in inherited:
                continue
            known.add(column)
            columns.append(column)
        bit = _READ if kind == "reads" else _WRITE
        found[row, column] = found.get((row, column), 0) | bit
    order = {column: index for index, column in enumerate(columns)}
    by_row: dict[str, list[tuple[str, int]]] = {}
    for (row, column), bits in found.items():
        by_row.setdefault(row, []).append((column, bits))
    cells: list[StateCell] = []
    for row in dict.fromkeys(rows):
        for column, bits in sorted(by_row.get(row, ()), key=lambda item: order[item[0]]):
            cells.append({"row": row, "column": column, "access": _ACCESS[bits]})
    return {"rows": list(rows), "columns": columns, "cells": cells}
