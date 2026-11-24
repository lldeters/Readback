"""A type parameter list on a class (PEP 695, Python 3.12)."""


class Box[T: (int, str), *Ts, **P]:
    def __init__(self, item: T) -> None:
        self.item = item
