"""The definitions that pkg/__init__.py re-exports."""


class Engine:
    def run(self):
        return "running"


def run():
    return Engine().run()
