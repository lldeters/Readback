"""Parsing Python sources without running them (spec 5.2, P1-025).

parse() turns a text into an ast.Module and never raises for bad input. A syntax error, syntax that
needs a newer Python (syntax.py), a NUL character, a lone surrogate or a file nested too deeply for
the parser becomes a problem that ParsedSource.diagnostics() reports with a range, so a broken file
never fails a request with an internal error. Nothing here compiles code: ast.parse() builds only
the tree (compile() with PyCF_ONLY_AST), and the engine never imports or runs what it parses.

Python 3.10 and 3.11 convert the parser's tree to ast objects recursively in C without a depth
check, so a long chain of operators, attributes, calls or subscripts (150,000 ``+`` in 300 KB)
overflows the main thread's stack and kills the process; 3.12 and later raise RecursionError
instead. Every file of the workspace may be parsed for a request about another one (imports, the
callers of a function, the index), so on those versions parse() runs ast.parse() in a thread whose
stack holds the deepest chain a file within the engine's 1 MiB limit can have.
"""

from __future__ import annotations

import ast
import hashlib
import platform
import sys
import threading
import warnings
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, TypeVar

from hearback_engine.graph import Diagnostic, position, text_range
from hearback_engine.python_analysis import fstrings, syntax
from hearback_engine.python_analysis.positions import LineIndex, strip_bom
from hearback_engine.workspace import FileProblem

# Shown when a deeply nested file exhausts the parser without a message of its own (3.10, 3.11).
_TOO_DEEP: Final = "the source is nested too deeply to parse"
# Python 3.10 and 3.11 parse the expression of a replacement field on its own and count the
# columns of an error in it from the field (fstrings.field_column()).
_FIELD_COLUMNS: Final = sys.version_info < (3, 12)
# Python 3.10 and 3.11 build the tree without a depth check (see the module docstring). A level of
# nesting takes about 64 bytes of C stack there, and a 1 MiB file holds at most about 520,000;
# measured on 3.10, 32 MiB parse that, so 255 MiB leave room for compilers with larger frames.
# Windows accepts sizes below 256 MiB only (THREAD_MAX_STACKSIZE in CPython's thread_nt.h), and a
# refused size would make parse() fall back to the main thread's stack. On POSIX the stack is
# reserved address space, of which a parse touches only what it needs.
_PARSE_IN_THREAD: Final = sys.version_info < (3, 12)
_PARSE_STACK_BYTES: Final = 255 * 1024 * 1024

T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class SyntaxProblem:
    """Why a text has no tree: CPython's message and the zero-based UTF-16 range it points to."""

    detail: str
    start: tuple[int, int]
    end: tuple[int, int]
    # Set when the text needs a newer Python than the engine's interpreter.
    feature: syntax.Feature | None = None


@dataclass(frozen=True, slots=True, eq=False)
class ParsedSource:
    """One parsed text. Shared through the cache, so callers never change it or its tree."""

    file: str
    # The text without a byte order mark; all positions refer to it.
    text: str
    lines: LineIndex
    tree: ast.Module | None
    # The SHA-256 of the text's UTF-8 form; empty when the file could not be read.
    digest: str
    problem: SyntaxProblem | FileProblem | None = None

    def diagnostics(self, *, revision: str | None = None) -> list[Diagnostic]:
        """New diagnostics for the problem, if any; ``revision`` marks a base version's text."""
        problem = self.problem
        if problem is None:
            return []
        if isinstance(problem, FileProblem):
            return [problem.diagnostic(self.file)]
        start, end = position(*problem.start), position(*problem.end)
        where = text_range(self.file, start, end, revision=revision)
        if problem.feature is not None:
            feature, running = problem.feature, platform.python_version()
            # A base version's text (``revision``): its changes cannot be shown, while the open
            # file parses (ADR 016).
            subject, after = (
                ("This file", "")
                if revision is None
                else ("The base version", ", so its changes cannot be shown")
            )
            return [
                {
                    "severity": "error",
                    "code": "newer-syntax",
                    "message": (
                        f"{subject} uses {feature.name}, which needs Python {feature.required} "
                        f"or newer, but the engine runs on Python {running}{after}. Select a "
                        "newer interpreter."
                    ),
                    "args": {
                        "feature": feature.code,
                        "requiredVersion": feature.required,
                        "runningVersion": running,
                    },
                    "range": where,
                }
            ]
        if revision is not None:
            return [
                {
                    "severity": "error",
                    "code": "base-syntax-error",
                    "message": f"Syntax error in the base version: {problem.detail}",
                    "args": {"detail": problem.detail},
                    "range": where,
                }
            ]
        return [
            {
                "severity": "error",
                "code": "syntax-error",
                "message": f"Syntax error: {problem.detail}",
                "args": {"detail": problem.detail},
                "range": where,
            }
        ]


def text_digest(text: str) -> str:
    """The SHA-256 of a text's UTF-8 form, lone surrogates included."""
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def parse(file: str, text: str, *, digest: str | None = None) -> ParsedSource:
    """Parse ``text``, the content of ``file``; never raises for bad input."""
    text = strip_bom(text)
    lines = LineIndex(text)
    result = _parse(text, lines)
    tree, problem = (result, None) if isinstance(result, ast.Module) else (None, result)
    return ParsedSource(
        file=file,
        text=text,
        lines=lines,
        tree=tree,
        digest=text_digest(text) if digest is None else digest,
        problem=problem,
    )


def unreadable(file: str, problem: FileProblem) -> ParsedSource:
    """The stand-in for a file without a text, such as a FIFO or a file of 2 MiB."""
    return ParsedSource(
        file=file, text="", lines=LineIndex(""), tree=None, digest="", problem=problem
    )


def _parse(text: str, lines: LineIndex) -> ast.Module | SyntaxProblem:
    try:
        with warnings.catch_warnings():
            # Invalid escape sequences warn while parsing (DeprecationWarning on 3.10 and 3.11,
            # SyntaxWarning from 3.12 on); the engine reports facts, and the warnings must reach
            # neither stderr nor the protocol.
            warnings.simplefilter("ignore")
            return _ast_parse(text) if _PARSE_IN_THREAD else ast.parse(text)
    except SyntaxError as error:  # IndentationError and TabError included
        return _syntax_problem(text, lines, error)
    except ValueError as error:
        # A NUL character on 3.10 ("source code string cannot contain null bytes") and lone
        # surrogates, which have no UTF-8 form (UnicodeEncodeError).
        offset = error.start if isinstance(error, UnicodeEncodeError) else text.find("\0")
        return _problem_at(lines, str(error), max(offset, 0))
    except (MemoryError, RecursionError) as error:
        # "Parser stack overflowed" or an AST built too deep (3.12 and later raise these).
        return _problem_at(lines, str(error) or _TOO_DEEP, 0)
    except Exception as error:  # noqa: BLE001 - the parser's own bugs are bad input as well
        # For example SystemError "Negative size passed to PyUnicode_New" from 3.11.17 on an
        # unusual nesting of f-strings.
        return _problem_at(lines, f"{type(error).__name__}: {error}", 0)


def _ast_parse(text: str) -> ast.Module:
    """ast.parse() on a thread with a stack deep enough for any file within the size limit."""

    def run() -> ast.Module:
        return ast.parse(text)

    return on_deep_stack(run)


def on_deep_stack(function: Callable[[], T]) -> T:
    """``function()`` on a thread with a stack of _PARSE_STACK_BYTES, for work whose recursion in C
    can overflow the main thread's stack on Python 3.10 and 3.11 (ast.parse(), Jedi). It runs on
    the calling thread when the platform refuses such a thread; its exceptions come back there."""
    outcome: list[tuple[T] | BaseException] = []

    def run() -> None:
        try:
            outcome.append((function(),))
        except BaseException as error:  # noqa: BLE001 - raised again on the calling thread
            outcome.append(error)

    worker = threading.Thread(target=run, name="hearback-deep-stack", daemon=True)
    try:
        previous = threading.stack_size(_PARSE_STACK_BYTES)
    except (ValueError, RuntimeError):  # the platform cannot set a thread's stack size
        return function()
    try:
        worker.start()
    except RuntimeError:  # no thread with such a stack: run on this one
        started = False
    else:
        started = True
    finally:
        threading.stack_size(previous)
    if not started:
        return function()
    worker.join()
    [result] = outcome
    if isinstance(result, BaseException):
        raise result
    return result[0]


def _syntax_problem(text: str, lines: LineIndex, error: SyntaxError) -> SyntaxProblem:
    if error.lineno is None:  # a NUL character on 3.11 and later carries no position
        return _problem_at(lines, error.msg, max(text.find("\0"), 0))
    # SyntaxError columns are 1-based code points; the end is exclusive and may be missing or
    # lie before the start (TabError reports 0).
    column, end_column = (error.offset or 1) - 1, (error.end_offset or 0) - 1
    end_lineno = error.end_lineno or error.lineno
    if _FIELD_COLUMNS and error.msg.startswith("f-string"):
        line = lines.line(error.lineno - 1)
        brace = fstrings.field_column(line, error)
        if brace is not None:
            column += brace
            end_column = end_column + brace if end_lineno == error.lineno else 0
        elif (error.text or "").rstrip("\r\n") != line:
            # A further line of a field, whose columns the error does not tell: its start.
            column, end_lineno, end_column = 0, error.lineno, 0
    start = lines.from_codepoint(error.lineno, column)
    end = lines.from_codepoint(end_lineno, end_column)
    if (end["line"], end["character"]) < (start["line"], start["character"]):
        end = start
    marker = syntax.detect(text, error)
    if marker is None:
        return SyntaxProblem(
            error.msg, (start["line"], start["character"]), (end["line"], end["character"])
        )
    first = lines.from_codepoint(marker.line, marker.column)
    last = lines.from_codepoint(marker.end_line, marker.end_column)
    return SyntaxProblem(
        error.msg,
        (first["line"], first["character"]),
        (last["line"], last["character"]),
        marker.feature,
    )


def _problem_at(lines: LineIndex, detail: str, offset: int) -> SyntaxProblem:
    where = lines.from_offset(offset)
    point = (where["line"], where["character"])
    return SyntaxProblem(detail, point, point)
