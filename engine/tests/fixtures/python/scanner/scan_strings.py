"""Text that looks like definitions but is none.

def not_a_function():
    pass

class NotAClass:
    pass
"""

TEMPLATE = '''
def also_not_a_function():
    return 1
'''

# def commented_out():
#     pass

RAW = r"""
@decorator
def raw_not_a_function():
    pass
\"""
class RawStillInside:
"""

BYTES = b"""
class NotBytesClass: pass
"""

CONTINUED = "def not_continued(): \
pass"

ESCAPED = """def \""" class still_inside: \""" """

PREFIXES = Rb"x" + BR'y' + rB"""
def prefixed():
""" + u'''
class Unicode:
'''


def real_after_strings():
    """Docstring with
def inside_docstring():
    pass
    """
    text = "class Inline: pass"
    return text


FORMATTED = f"""
{RAW!r:>{10}}
def not_in_fstring():
    pass
"""

NESTED = f"{'def'} {TEMPLATE + 'class'} {RAW:{'>'}{10}}"
RAW_FORMATTED = rf"\{TEMPLATE}" + Rf'''
class RawFormatted: {TEMPLATE!s}
''' + f"\N{BULLET} {{class Escaped}}"


def after_fstrings():
    return f"{{def braces(): pass}}"


def brackets_open(
    first="def",
    second=(
        1,
        2,
    ),
):
    return [
        "class InBrackets:",
        """
def inside_brackets_string():
    pass
""",
    ]


def continued_lines():
    value = 1 + \
        2
    return value


def string_last():
    return """
def in_the_last_string():
    pass
"""


class AfterAll:
    pass
