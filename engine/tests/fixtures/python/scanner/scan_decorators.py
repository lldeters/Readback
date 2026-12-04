"""Decorators: anchors, overloads and properties folded through imports (ADR 013, D22)."""

import functools
import typing as t
from abc import abstractproperty
from functools import cached_property as cached
from typing import overload


def traced(*arguments):
    return arguments[0] if arguments else traced


@traced
def decorated():
    return 1


@traced
@functools.lru_cache(maxsize=None)
def stacked(value):
    return value


@functools.lru_cache(
    maxsize=128,
    typed=False,
)
def multi_line_arguments(value):
    return value


@(
    traced
)
def parenthesized():
    return 1


@ traced
def spaced():
    return 1


@  (  traced  )
def spaced_parentheses():
    return 1


@traced  # a comment after the decorator

# a comment line between the decorators
@traced
def commented():
    return 1


@\
traced
def continued_decorator():
    return 1


@traced(
    # lines between the '@' and the expression
    "argument"
)
def call_on_next_line():
    return 1


@traced
class Decorated:
    @staticmethod
    def static():
        return 1

    @classmethod
    def build(cls):
        return cls()

    @property
    def value(self):
        return 1

    @value.setter
    def value(self, new):
        pass

    @value.deleter
    def value(self):
        pass

    @cached
    def expensive(self):
        def compute():
            return 2

        return compute()

    @abstractproperty
    def legacy(self):
        return None

    @functools.cached_property
    def other(self):
        return 3

    @t.overload
    def convert(self, value: int) -> int: ...

    @t.overload
    def convert(self, value: str) -> str: ...

    def convert(self, value):
        return value

    @overload
    def parse(self, value: int) -> int: ...
    @overload
    def parse(self, value: str) -> str: ...
    def parse(self, value):
        return value

    def parse(self, value):  # a second implementation: the first one gets #1
        return value

    @property
    def getter_only(self):
        def nested_in_getter():
            return 1

        return nested_in_getter()

    @getter_only.getter
    def getter_only(self):
        def nested_in_getter():
            return 2

        return nested_in_getter()

    def plain(self):
        pass

    @plain.setter  # no property: a method of the same name
    def plain(self, value):
        pass

    @traced
    @property
    def wrapped(self):
        return 1

    @wrapped.setter
    def wrapped(self, value):
        pass


@overload
def overloaded(value: int) -> int: ...


@overload
def overloaded(value: str) -> str: ...


def overloaded(value):
    return value


@property
def module_property():  # a property decorator outside a class: a function
    return 1


@functools.singledispatch
def handle(value):
    return value


@handle.register
def _(value: int):
    return value


@handle.register
def _(value: str):
    return value


@traced()()
@traced[0]
@(traced if True else None)
@traced.attribute.chain
def unusual_expressions():
    return 1


@(
    # 1
    # 2
    # 3
    # 4
    # 5
    # 6
    # 7
    # 8
    # 9
    # 10
    # 11
    # 12
    # 13
    # 14
    # 15
    # 16
    # 17
    # 18
    traced
)
def decorator_19_lines_below():
    return 1


@(
    # 1
    # 2
    # 3
    # 4
    # 5
    # 6
    # 7
    # 8
    # 9
    # 10
    # 11
    # 12
    # 13
    # 14
    # 15
    # 16
    # 17
    # 18
    # 19
    traced
)
def decorator_20_lines_below():
    return 1
