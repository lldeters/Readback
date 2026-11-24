"""A type parameter list on a function (PEP 695, Python 3.12)."""


def first[T](items: list[T]) -> T:
    return items[0]
