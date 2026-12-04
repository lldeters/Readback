"""Shipping rules."""


def weight(parcel):
    # The weight in grams, as the scale reports it.
    return parcel.grams


def label(parcel):
    """The printed label of a parcel: its id and weight."""
    return f"{parcel.id}: {parcel.grams} g"


def cost(parcel):
    return weight(parcel) * 0.01
