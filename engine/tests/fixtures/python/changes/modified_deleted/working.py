"""Pricing helpers."""


def total(prices):
    return round(sum(prices), 2)


def tax(price):
    return price * 0.19
