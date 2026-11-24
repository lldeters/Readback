"""A starred annotation of *args (PEP 646, Python 3.11)."""

from typing import TypeVarTuple

Ts = TypeVarTuple("Ts")


def call(*args: *Ts) -> None:
    print(args)
