"""f-strings nested three deep with the same quotes (PEP 701, Python 3.12)."""

depth = f"{f"{f"{1 + 1}"}"}"
