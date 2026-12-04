"""Prices: total calls subtotal, which calls _price."""

TAX_RATE = 0.2


def total(items):
    return round(subtotal(items) * (1 + TAX_RATE), 2)


def subtotal(items):
    return sum(_price(item) for item in items)


def _price(item):
    return item.price


def validate(items):
    if not items:
        raise ValueError("no items")
