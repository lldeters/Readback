"""Pricing helpers."""


def total(prices):
    return sum(prices)


def discount(price, rate):
    return price * (1 - rate)


def tax(price):
    return price * 0.19
