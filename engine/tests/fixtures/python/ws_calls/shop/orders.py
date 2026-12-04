"""Orders: calls across modules through every import form, and calls without a target."""

import json

from . import pricing
from .client import Client
from .pricing import total as order_total


def place_order(items, session):
    pricing.validate(items)
    amount = order_total(items)
    client = Client(session)
    client.post("/orders", {"amount": amount})
    return json.dumps({"amount": amount})


def dispatch(kind, order):
    handlers = {"refund": refund, "cancel": cancel}
    return handlers[kind](order)


def by_name(order, name):
    return getattr(order, name)()


def notify(callback, order):
    callback(order)


def status():
    c = Client(None)
    return c.get("/status")


def refund(order):
    return order


def cancel(order):
    return order
