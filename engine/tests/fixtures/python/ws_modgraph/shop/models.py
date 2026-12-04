"""The data model; a future statement draws no edge."""

from __future__ import annotations

__all__ = ["Order"]


class Order:
    items: tuple[object, ...] = ()
