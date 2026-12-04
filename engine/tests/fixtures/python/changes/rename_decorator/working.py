import functools


def sum_values(values):
    result = 0
    for value in values:
        result += value
    return result


class Report:
    @functools.lru_cache(maxsize=None)
    def rows(self):
        return [1, 2, 3]
