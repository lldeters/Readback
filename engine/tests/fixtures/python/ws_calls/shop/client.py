"""A client whose session has a type that only type-aware resolution could know."""

import json


class Client:
    def __init__(self, session):
        self.session = session

    def get(self, path):
        return self._send("GET", path)

    def _send(self, method, path):
        return self.session.request(method, path)

    def post(self, path, payload):
        return self.session.request("POST", path, data=json.dumps(payload))
