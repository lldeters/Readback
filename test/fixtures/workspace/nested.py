"""Nested definitions for the Visualize lenses (WP18, WP26)."""


def outer(values: list[int]) -> list[int]:
    def weight(value: int) -> int:
        if value < 0:
            return -value
        return value

    return sorted(values, key=weight)


class Ranking:
    def ranked(self, values: list[int]) -> list[int]:
        def weight(value: int) -> int:
            return value * 2

        return sorted(values, key=weight)

    def best(self, values: list[int]) -> int:
        return self.ranked(values)[-1]
