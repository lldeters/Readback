"""Exceptions (P1-087): raises, handlers, propagation along calls, and what stays unknown.

The engine never runs this file; its imports need not resolve.
"""

import json

import requests


class ChainError(Exception):
    pass


class RetryError(ChainError):
    pass


class ExternalBased(requests.RequestException):
    pass


def fetch(url):
    if not url:
        raise ValueError("no url")
    raise RetryError(url)


def load(url):
    return fetch(url)


def guarded(url):
    try:
        return load(url)
    except ChainError:
        return None


def partly_guarded(url):
    try:
        return load(url)
    except RetryError as error:
        raise RuntimeError("gave up") from error


def logged(url):
    try:
        return load(url)
    except Exception:
        print("failed")
        raise


def catch_all(url):
    try:
        fetch(url)
    except:  # noqa: E722
        pass


def tuple_handler(text):
    try:
        return json.loads(text)
    except (ValueError, KeyError):
        raise
    except json.JSONDecodeError:
        return None


def reraise_name(url):
    try:
        fetch(url)
    except ValueError as problem:
        raise problem


def nested_try(url):
    try:
        try:
            fetch(url)
        except KeyError:
            pass
    except ChainError:
        return None
    return url


def in_handler(url):
    try:
        return load(url)
    except ChainError:
        fetch(url)
    return None


def recursive(depth):
    if depth:
        return mutual(depth - 1)
    raise LookupError(depth)


def mutual(depth):
    return recursive(depth)


def external_error(url):
    raise requests.HTTPError(url)


def external_based(url):
    try:
        raise ExternalBased(url)
    except requests.RequestException:
        return None


def computed(factory, error):
    if error:
        raise error
    raise factory()


def undefined():
    raise MissingError("x")


def lambda_boundary(url):
    try:
        return lambda: fetch(url)
    except ChainError:
        return None


def calls_unknown(callback):
    callback()


def reaches_unknown(callback):
    calls_unknown(callback)


class Resource:
    def __init__(self, path):
        if not path:
            raise ValueError(path)
        self.path = path

    def reopen(self):
        return Resource(self.path)


def open_resource(path):
    return Resource(path)
