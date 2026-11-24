"""A star import binds only the names of __all__."""

__all__ = ["fmt"]


def fmt(value):
    return str(value)


def hidden():
    return "not exported"
