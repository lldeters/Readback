"""The entry points: they reach shop.orders.place_order through the package's re-export."""

from shop import place


def main(items, session):
    return place(items, session)


def run():
    return main([], None)


def report(items):
    from shop.pricing import total

    print(total(items))
