"""except* for test_control_flow.py (WP08, Python 3.11 and later). Never imported or run."""


def gather(tasks):
    results = []
    try:
        for task in tasks:
            results.append(task.result())
    except* TimeoutError as group:
        results.append(group)
    except* (KeyError, ValueError):
        results.clear()
    finally:
        tasks.clear()
    return results
