"""Reached through 'from .sub import f as g' and a deferred 'import pkg.sub'."""


def f():
    return 2
