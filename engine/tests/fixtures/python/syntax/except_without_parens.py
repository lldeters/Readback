"""except with several exception types and no parentheses (PEP 758, Python 3.14)."""


def parse_number(text: str) -> int | None:
    try:
        return int(text)
    except ValueError, TypeError:
        return None
