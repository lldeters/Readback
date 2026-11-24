"""A default for a type parameter (PEP 696, Python 3.13)."""


class Box[T = int]:
    def __init__(self, item: T) -> None:
        self.item = item
