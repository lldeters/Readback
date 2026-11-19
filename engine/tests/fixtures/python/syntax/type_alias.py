"""The type statement (PEP 695, Python 3.12)."""

from collections.abc import Callable

type Handler = Callable[[str], None]
type Pair[T] = tuple[T, T]
