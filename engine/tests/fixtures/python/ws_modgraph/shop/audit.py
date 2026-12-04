"""The audit log imports the orders at import time, which import it only when an order is placed:
a soft cycle."""

from shop.orders import place_order


def record(order):
    return place_order, order
