"""Explicit lazy imports (PEP 810, Python 3.15)."""

lazy import json
lazy from os import path


def dump(value) -> str:
    return json.dumps(value) + path.sep
