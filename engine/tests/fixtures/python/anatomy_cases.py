import abc
import json
from dataclasses import dataclass, field
from typing import ClassVar, overload

from anatomy_bases import Plugin


@dataclass(frozen=True)
class Point:
    x: int
    y: int = 0
    tags: list[str] = field(default_factory=list)
    registry: ClassVar[dict[str, int]] = {}

    def norm(self) -> int:
        return abs(self.x) + abs(self.y)


class Temperature:
    def __init__(self) -> None:
        self._celsius = 0.0

    @property
    def celsius(self) -> float:
        return self._celsius

    @celsius.setter
    def celsius(self, value: float) -> None:
        self._celsius = value

    @celsius.deleter
    def celsius(self) -> None:
        del self._celsius

    def warm(self) -> None:
        self.celsius = self.celsius + 1


class Shape(abc.ABC):
    sides = 0

    @abc.abstractmethod
    def area(self) -> float: ...

    @staticmethod
    def unit() -> str:
        return "cm"

    @classmethod
    def create(cls) -> "Shape":
        cls.sides += 1
        return cls.build()

    @classmethod
    def build(cls):
        return cls()

    def describe(self, prefix="shape", /, *rest, verbose: bool = False, **extra) -> str:
        return f"{prefix} {self.unit()}"


class Square(Shape):
    def __init__(self, side: float) -> None:
        self.side = side

    def area(self) -> float:
        return self.side**2


class Outer:
    class Inner:
        def ping(self) -> int:
            return 1

    def __init__(self) -> None:
        self.count = 0

    def run(self) -> int:
        def helper(step: int) -> int:
            self.count += step
            return self.count

        return helper(1)


class Session:
    def __init__(self) -> None:
        self.opened = False
        self._reset()

    def _reset(self) -> None:
        self.buffer = []

    def open(self) -> None:
        self.opened = True
        self.late = 1


class Base:
    def hello(self) -> str:
        return "base"


class Left(Base):
    def hello(self) -> str:
        return "left " + super().hello()


class Right(Base):
    def hello(self) -> str:
        return "right"


class Diamond(Left, Right):
    pass


class Broken(Base, Left):
    pass


class Halves:
    def __init__(self) -> None:
        self.left = 0
        self.right = 0

    def push_left(self) -> None:
        self.left += 1

    def read_left(self) -> int:
        return self.left

    def push_right(self) -> None:
        self.right += 1

    def read_right(self) -> int:
        return self.right


class Fetcher(Plugin):
    async def fetch(self, url: str) -> str:
        await self.ready()
        return url + self.name

    def label(self) -> str:
        return "fetcher"


class Store:
    def __init__(self) -> None:
        self.items: list[int] = []
        self.index = {}
        self.cache = None

    def add(self, item: int) -> None:
        self.items.append(item)
        self.index[item] = len(self.items)
        self.cache.update(self.index)
        del self.index[item]


class Encoder(json.JSONEncoder):
    def default(self, o):
        return self.encode_extra(o)


class Dynamic:
    def __init__(self) -> None:
        self.handlers = {}

    def dispatch(self, name: str):
        return getattr(self, name)()

    def snapshot(self) -> dict:
        return vars(self)

    def broken(self):
        return self.missing

    def notify(self):
        return self.handlers()


class Utility:
    def helper(self, value: int) -> int:
        return value * 2

    def __repr__(self) -> str:
        return "Utility"

    def nothing(self):
        pass


class Parser:
    @overload
    def parse(self, text: str) -> str: ...

    @overload
    def parse(self, text: bytes) -> bytes: ...

    def parse(self, text):
        return self.clean(text)

    def clean(self, text):
        return text
