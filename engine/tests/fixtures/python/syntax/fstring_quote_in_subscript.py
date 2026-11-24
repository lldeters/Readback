"""A subscript that reuses the enclosing quotes in a replacement field (PEP 701, Python 3.12)."""


def greet(user: dict[str, str]) -> str:
    return f"Hello {user["name"]}!"
