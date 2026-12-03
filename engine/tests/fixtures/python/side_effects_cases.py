"""Side effects (P1-084): one function per category, the detectors, and code that has none.

The engine never runs this file; its imports need not resolve.
"""

import logging
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import requests

logger = logging.getLogger(__name__)
REGISTRY = []
counter = 0


def output_print(message):
    print(message)
    print(message, file=sys.stderr)


def logging_logger(value):
    logger.info("value %s", value)
    logging.warning("module function")


def file_open(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def file_path(path: Path):
    path.write_text("x", encoding="utf-8")


def network_request(url):
    return requests.get(url, timeout=5)


def network_session(session, url):
    return session.post(url)


def subprocess_run(command):
    subprocess.run(command, check=True)


def database_query(path):
    connection = sqlite3.connect(path)
    connection.execute("select 1")
    connection.commit()


def write_stream(stream, text):
    stream.write(text)


def environment_change(value):
    os.environ["HEARBACK_EXAMPLE"] = value
    del os.environ["HEARBACK_OTHER"]
    os.chdir("/")


def global_state(plugin):
    global counter
    counter += 1
    REGISTRY.append(plugin)
    sys.path.insert(0, "/plugins")
    sys.excepthook = None
    Service.instances += 1


def argument_mutation(items: list, options, numbers: tuple, values, *rest, **named):
    items.append(1)
    options["debug"] = True
    numbers.append(2)
    values = list(values)
    values.sort()
    rest.append(3)
    named["x"] = 1


def audit(event):
    """A workspace function that a custom rule names."""
    return event


def audited(event):
    audit(event)


def pure(numbers, print_):
    total = sum(numbers)
    text = ", ".join(str(n) for n in numbers)
    local = []
    local.append(total)
    local[0] = 1
    print_(text)
    return text, local


def shadowed(print):
    print("not the builtin")


def unknown_callees(handlers, name):
    handlers[name]()
    make_handler()()
    return Path(name).read_text(encoding="utf-8")


class Service:
    instances = 0

    def __init__(self, client):
        self.client = client
        self._log = logging.getLogger("service")
        self.cache = {}

    def fetch(self, url):
        self._log.debug("fetching")
        self.cache[url] = None
        return self.client.request("GET", url)

    def fetch_twice(self, url):
        print(url)
        self.fetch(url)
        print(url)

    @staticmethod
    def static(items):
        items.clear()

    def nested(self, url):
        def inner():
            self.client.request("GET", url)

        inner()
