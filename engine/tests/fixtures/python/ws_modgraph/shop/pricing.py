"""Prices, with an optional fast JSON library."""

from .models import *

try:
    import ujson as fast_json
except ImportError:
    import json as fast_json


def total(order: Order) -> float:
    return float(fast_json.dumps(sum(item.price for item in order.items)))
