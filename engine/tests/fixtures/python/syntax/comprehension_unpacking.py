"""Unpacking in a comprehension (PEP 798, Python 3.15)."""


def flatten(nested: list[list[int]]) -> list[int]:
    return [*row for row in nested]
