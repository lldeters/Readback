"""except A, B as e needs parentheses on every Python, 3.14 included."""


def parse_number(text):
    try:
        return int(text)
    except ValueError, TypeError as error:
        return error
