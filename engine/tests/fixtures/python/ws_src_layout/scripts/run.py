"""A script at the folder root that uses the src-layout package."""

from nsroot.plugins import csv_export
from shop import OrderService as Service
from shop.orders import OrderService


def main():
    OrderService().place_order(None)
    Service()
    csv_export.export([])
