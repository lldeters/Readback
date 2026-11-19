"""Stable ids: duplicates, alternatives, overloads, properties, nesting, clashes (ADR 013)."""

import functools
import sys
from typing import overload


def helper():
    return 1


def helper():  # replaces the first helper: the plain id
    return 2


if sys.version_info >= (3, 11):

    def compat():
        return "new"

else:

    def compat():
        return "old"


def traced(function):
    return function


@traced
@functools.lru_cache(maxsize=None)
def cached(value):
    return value


class Price:
    rate = 1.0

    def __init__(self, cents: int) -> None:
        self._cents = cents
        self.format = "{:.2f}"
        self._log: list[str] = []

    @property
    def euros(self) -> float:
        return self._cents / 100

    @euros.setter
    def euros(self, value: float) -> None:
        self._cents = round(value * 100)

    @euros.deleter
    def euros(self) -> None:
        del self._cents

    @overload
    def scale(self, factor: int) -> "Price": ...

    @overload
    def scale(self, factor: float) -> "Price": ...

    def scale(self, factor):
        return Price(int(self._cents * factor))

    def format(self) -> str:
        return f"{self.euros:.2f}"

    def ranked(self, items: list[int]) -> list[int]:
        def weight(item: int) -> int:
            return item * self._cents

        self._log.append("ranked")
        return sorted(items, key=lambda item: weight(item))

    class Currency:
        def __init__(self, code: str) -> None:
            self.code = code

    def late(self) -> None:
        self.created_late = True


def outer(values):
    def inner(value):
        return value * 2

    class Local:
        def method(self):
            return inner(1)

    return [inner(v) for v in values], Local


def größe(wert):
    return wert


async def fetch(url):
    return url
