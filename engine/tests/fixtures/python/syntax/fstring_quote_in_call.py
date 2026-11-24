"""A call that reuses the enclosing quotes in a replacement field (PEP 701, Python 3.12)."""


def describe(config: dict[str, str]) -> str:
    return f"mode: {config.get("mode", "default")}"
