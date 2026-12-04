"""Syntax of Python 3.12 and later: type parameters and PEP 701 f-strings."""


def first[T](value: T) -> T:
    return value


class Box[T]:
    def get[S](self, other: S) -> T | S:
        return other

    class Inner[U: (int, str), *Ts, **P]:
        pass


type Alias = list[int]

QUOTED = f"{"def not_a_def(): pass"}"
MULTILINE = f"{
    'class NotAClass: pass'  # a comment in a replacement field
}"
BACKSLASH = f"{'\n'.join(['def', 'class'])}"


def after_pep701():
    return f"{f"{f"{1}"}"}"


class Last:
    pass
