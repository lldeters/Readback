"""The entry point: the standard library, a third-party package and the shop (P1-081, P1-083)."""

import json
import os.path

import requests

from shop import place_order


def main(path):
    with open(os.path.join(path, "order.json")) as stream:
        order = json.load(stream)
    requests.post("https://example.invalid/orders", json=order)
    return place_order(order)
