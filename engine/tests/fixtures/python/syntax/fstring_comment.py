"""A comment in a replacement field (PEP 701, Python 3.12)."""


def total(prices: list[float]) -> str:
    return f"""{
        sum(prices)  # the gross amount
    }"""
