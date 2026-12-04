"""Scopes: nesting, conditional definitions, duplicates and kinds (ADR 013)."""

import contextlib
import sys


def plain():
    return 1


async def fetch(url):
    return url


class Account:
    """An account."""

    limit = 100

    def __init__(self, owner):
        self.owner = owner

    def deposit(self, amount):
        def check(value):
            def deeper():
                return value

            return deeper()

        class Receipt:
            def show(self):
                return "receipt"

        return check(amount), Receipt

    async def sync(self):
        return None

    class Ledger:
        class Entry:
            def total(self):
                return 0

        def entries(self):
            return []

    if sys.version_info >= (3, 11):

        def modern(self):
            return True

    else:

        def modern(self):
            return False

    limit_reached = False


def helper():
    return 1


def helper():
    return 2


def helper():
    def inner():
        return 3

    return inner


try:
    import json

    def load(text):
        return json.loads(text)

except ImportError:

    def load(text):
        return text

finally:

    def cleanup():
        return None


with contextlib.suppress(OSError):

    def from_with():
        return None


for index in range(1):

    def from_for():
        return index

else:

    def from_for_else():
        return None


while False:

    def from_while():
        return None


match sys.platform:
    case "linux":

        def platform_name():
            return "linux"

    case _:

        def platform_name():
            return "other"


class Account:
    pass


def outer():
    def inner():
        pass

    def inner():
        def leaf():
            pass

        return leaf

    if True:
        class Local:
            def method(self):
                return inner

    return inner, Local


def match():
    return "a soft keyword as a name"


class case:
    def type(self):
        return "soft keywords"


def one_liner(): return 1
class OneLine: x = 1; y = 2
def semicolons(): x = 1; return x;
async def async_one_liner(): return None


def trailing_semicolon():
    x = 1;  # the semicolon ends the body, the comment does not


def last():
    if True:
        return [
            1,
            2,
        ]
    # a trailing comment does not end the body
