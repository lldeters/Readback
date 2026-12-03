class Plugin:
    def __init__(self, name: str) -> None:
        self.name = name

    async def ready(self) -> None:
        return None

    def label(self) -> str:
        return self.name

    def unused_here(self) -> None:
        pass
