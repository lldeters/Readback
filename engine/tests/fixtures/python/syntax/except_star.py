"""except* handles exception groups (PEP 654, Python 3.11)."""


def run_all(tasks):
    try:
        for task in tasks:
            task()
    except* ValueError as group:
        return [str(error) for error in group.exceptions]
    return []
