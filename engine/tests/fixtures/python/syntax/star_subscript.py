"""A starred item in a subscript (PEP 646, Python 3.11)."""

from typing import Generic, TypeVarTuple

Shape = TypeVarTuple("Shape")


class Array(Generic[*Shape]):
    def __getitem__(self, key):
        return key
