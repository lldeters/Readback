"""Shipping rules."""


def weight(parcel):
    # grams
    return parcel.grams


def label(parcel):
    """The label of a parcel."""
    return f"{parcel.id}: {parcel.grams} g"


def cost(parcel):
    return weight(parcel) * 0.01
