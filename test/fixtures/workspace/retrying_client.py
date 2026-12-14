class BaseClient:
    def __init__(self, session) -> None:
        self.session = session


class RetryingClient(BaseClient):
    max_retries: int = 3

    def __init__(self, session, timeout: float = 5.0) -> None:
        super().__init__(session)
        self._timeout = timeout
        self._cache: dict[str, bytes] = {}

    @property
    def timeout(self) -> float:
        return self._timeout

    def get(self, url: str) -> bytes:
        if url in self._cache:
            return self._cache[url]
        data = self._request_with_retry("GET", url)
        self._cache[url] = data
        return data

    def _request_with_retry(self, method: str, url: str) -> bytes:
        for attempt in range(self.max_retries):
            try:
                return self._send(method, url)
            except TimeoutError:
                self._log_retry(attempt)
        raise RuntimeError("retries exhausted")

    def _send(self, method: str, url: str) -> bytes:
        return self.session.request(method, url, timeout=self._timeout)

    def _log_retry(self, attempt: int) -> None:
        print(f"retry {attempt}")

    def call_by_name(self, name: str):
        return getattr(self, name)()
