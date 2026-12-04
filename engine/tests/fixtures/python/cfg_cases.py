"""Control-flow cases for test_control_flow.py (WP08). Never imported or run."""

import logging
import time

log = logging.getLogger(__name__)


class GatewayError(Exception):
    pass


def classify(value):
    if value < 0:
        sign = "negative"
    elif value == 0:
        sign = "zero"
    else:
        sign = "positive"
    return sign


def find(items, wanted):
    for index, item in enumerate(items):
        if item == wanted:
            break
    else:
        index = -1
    return index


def drain(queue):
    count = 0
    while queue:
        queue.pop()
        count += 1
    else:
        log.debug("drained %d", count)
    return count


async def collect(stream):
    found = []
    async for chunk in stream:
        found.append(chunk)
    return found


def guarded(path):
    handle = open(path)
    try:
        data = handle.read()
    except OSError as error:
        log.warning("cannot read %s: %s", path, error)
        return None
    else:
        data = data.strip()
    finally:
        handle.close()
    return data


def locked(lock, jobs):
    with lock:
        for job in jobs:
            job.run()
    log.info("done")


def dispatch(command):
    match command:
        case ["go", direction]:
            result = direction
        case {"speed": speed} if speed > 10:
            result = "fast"
        case Point(x=0) | Point(y=0):
            result = "axis"
        case _:
            result = None
    return result


def parity(number):
    match number % 2:
        case 0:
            return "even"
        case 1:
            return "odd"
    return None


class Gateway:
    def __init__(self, transport, retries=3):
        self.transport = transport
        self.retries = retries

    def _request_with_retry(self, method, url, **options):
        last_error = None
        for attempt in range(self.retries):
            try:
                return self.transport.send(method, url, **options)
            except TimeoutError as error:
                last_error = error
                self._log_retry(attempt, error)
                time.sleep(2**attempt)
        raise RuntimeError(f"{method} {url} failed after {self.retries} attempts") from last_error

    def _log_retry(self, attempt, error):
        log.warning("attempt %d failed: %s", attempt, error)

    @property
    def endpoint(self):
        return self.transport.url

    @endpoint.setter
    def endpoint(self, url):
        if not url:
            raise ValueError("empty url")
        self.transport.url = url


def serve(server):
    while True:
        request = server.accept()
        if request is None:
            break
        server.handle(request)
    server.close()


def spin():
    while True:
        pass
    print("never")


def skip_blanks(lines):
    kept = []
    for line in lines:
        if not line.strip():
            continue
        kept.append(line)
    return kept
    print("unreachable")


def release(resources):
    for resource in resources:
        try:
            if resource.busy:
                continue
            if resource.broken:
                break
            resource.free()
        finally:
            resource.unlock()
        log.debug("released %s", resource)
    return len(resources)


def labels(values):
    """The docstring is no statement of the flowchart."""
    total = sum(
        value  # a comment inside the statement
        for value in values
    )
    marker = "# not a comment"

    def helper(x,
               y=1):
        return x + y

    return helper(total, marker)


def reraise(path):
    try:
        load(path)
    except (KeyError, ValueError):
        log.error("bad data")
        raise
    except Exception as error:
        raise GatewayError(path) from error


def load(path):
    return path
