import functools


def compute_total(values):
    result = 0
    for value in values:
        result += value
    return result


class Report:
    def rows(self):
        return [1, 2, 3]
