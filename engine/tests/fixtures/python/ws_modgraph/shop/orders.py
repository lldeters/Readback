"""Orders: the prices at import time, the model for type checkers only, the audit log only when an
order is placed."""

from typing import TYPE_CHECKING

from . import pricing

if TYPE_CHECKING:
    from .models import Order


def place_order(order: "Order") -> float:
    from . import audit

    audit.record(order)
    return pricing.total(order)
