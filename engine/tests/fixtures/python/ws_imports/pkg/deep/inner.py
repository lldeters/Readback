"""Relative imports two levels up, and one beyond the top-level package."""

from ..mod import func
from ...beyond import nothing


def call():
    return func(), nothing
