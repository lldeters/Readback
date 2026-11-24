"""Every import form of P1-069, and names resolved through them."""

import json
import os.path
from typing import TYPE_CHECKING

import requests

import pkg.mod as m
from pkg import Engine, start

from . import x
from .cycle_a import loop
from .helpers import *
from .sub import f as g

if TYPE_CHECKING:
    from .core import Engine as EngineType

try:
    from .fast import speedup
except ImportError:
    from .slow import speedup


def main(handler):
    import pkg.sub

    m.func()
    g()
    x.helper()
    Engine().run()
    start()
    fmt(1)
    speedup()
    json.dumps({})
    os.path.join("a", "b")
    pkg.sub.f()
    requests.get("https://example.invalid")
    handler()
    loop()
    return EngineType


class Service:
    engine = Engine

    def run(self):
        return engine
