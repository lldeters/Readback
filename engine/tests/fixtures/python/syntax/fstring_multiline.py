"""A replacement field that spans lines in a single-quoted f-string (PEP 701, Python 3.12)."""


def label(first: str, last: str) -> str:
    return f"{first +
        ' ' + last}"
