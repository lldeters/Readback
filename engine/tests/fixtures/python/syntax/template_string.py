"""A template string (PEP 750, Python 3.14)."""


def render(name: str):
    return t"Hello {name!r:>10}"
