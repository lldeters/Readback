"""A backslash in a replacement field (PEP 701, Python 3.12)."""


def lines(items: list[str]) -> str:
    return f"{'\n'.join(items)}"
