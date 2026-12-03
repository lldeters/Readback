"""Side-effect rules (P1-084 to P1-086, ADR 014): the built-in rules, the user's rules file
(hearback.sideEffects.rulesFile, which the host sends as RulesSource) and its validation.

The built-in rules are in side_effects.default.json next to this module; a few side effects that
no call names are found by detectors in code (DETECTORS), which have ids like the rules. A rules
file adds rules and switches built-in rules or detectors off by id; its format is
shared/side-effect-rules.schema.json. The engine does not ship jsonschema, so validate() checks
the schema by hand; engine/tests/test_rules_schema.py keeps the two in step.

A file with any problem is ignored as a whole, its disable list included: the built-in rules
apply, and the document gets one rules-file-invalid diagnostic whose reason the UI localizes and
whose English detail says where the problem is without echoing the file's contents.
"""

from __future__ import annotations

import functools
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Final, cast

if TYPE_CHECKING:
    from collections.abc import Mapping

    from hearback_engine.graph import (
        Diagnostic,
        FactConfidence,
        RulesFileInvalidArgs,
        RulesFileInvalidReason,
        SideEffectCategory,
    )
    from hearback_engine.protocol import RulesSource

DEFAULT_RULES: Final = Path(__file__).with_name("side_effects.default.json")
FORMAT_VERSION: Final = 1
CATEGORIES: Final[tuple[SideEffectCategory, ...]] = (
    "output",
    "logging",
    "file",
    "network",
    "subprocess",
    "database",
    "write",
    "environment",
    "global-state",
    "argument-mutation",
)
CONFIDENCES: Final[tuple[FactConfidence, ...]] = ("certain", "inferred")
MAX_ID_LENGTH: Final = 100
MAX_DESCRIPTION_LENGTH: Final = 500
# ECMA-262 semantics, as editors apply the schema: the whole string must match (re.fullmatch).
_RULE_ID: Final = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")
_IDENTIFIER: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_CALL_NAME: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\.\*)?")
_TOP_KEYS: Final = frozenset({"$schema", "version", "rules", "disable"})
_RULE_KEYS: Final = frozenset(
    {"id", "category", "calls", "methods", "receiverNames", "confidence", "description"}
)
# Integers longer than this are read as floats: no valid file has them, and converting a long
# digit string to an int takes quadratic time.
_MAX_INT_DIGITS: Final = 64
_ID_TEXT: Final = (
    "letters, digits, '_', '.' and '-', starting with a letter or a digit, "
    f"at most {MAX_ID_LENGTH} characters"
)


@dataclass(frozen=True, slots=True)
class Rule:
    """A side-effect rule: calls of the functions in ``calls`` (full dotted names; ``x.*`` matches
    every name below ``x``) and calls of the methods in ``methods`` on a receiver of unknown type,
    limited to ``receiver_names`` when given. ``confidence`` caps the confidence of a match."""

    id: str
    category: SideEffectCategory
    description: str
    calls: tuple[str, ...] = ()
    methods: tuple[str, ...] = ()
    receiver_names: frozenset[str] | None = None
    confidence: FactConfidence = "certain"


@dataclass(frozen=True, slots=True)
class Detector:
    """A side effect that the analysis finds in code rather than by a call's name."""

    id: str
    category: SideEffectCategory
    description: str


GLOBAL_ASSIGNMENT: Final = Detector(
    "global-state.global-assignment",
    "global-state",
    "Assigns a module-level variable that the function declares global.",
)
MODULE_MUTATION: Final = Detector(
    "global-state.module-mutation",
    "global-state",
    "Changes a module-level variable or an attribute of a module.",
)
PARAMETER_MUTATION: Final = Detector(
    "argument-mutation.parameter",
    "argument-mutation",
    "Changes an object that the caller passes as an argument.",
)
DETECTORS: Final = (GLOBAL_ASSIGNMENT, MODULE_MUTATION, PARAMETER_MUTATION)


@dataclass(frozen=True, slots=True)
class Problem:
    """Why a rules file cannot be used: the reason the UI localizes, the English detail (a
    sentence) and the index of the rule at fault, when one is."""

    reason: RulesFileInvalidReason
    detail: str
    rule: int | None = None


class _NotJson(ValueError):
    """The text is JSON except for a part that Python's json module accepts on its own."""


@dataclass(frozen=True)
class RuleSet:
    """The rules and detectors in force for a request; ``problem`` is why the rules file at
    ``path`` was ignored."""

    rules: tuple[Rule, ...]
    detectors: frozenset[str]
    path: str | None = None
    problem: Problem | None = None

    def detects(self, detector: Detector) -> bool:
        return detector.id in self.detectors

    def diagnostics(self) -> list[Diagnostic]:
        """The rules-file-invalid diagnostic, if the file was ignored, as a new object."""
        if self.path is None or self.problem is None:
            return []
        return [diagnostic(self.path, self.problem)]


# --- Loading ------------------------------------------------------------------------------------


@functools.cache
def builtin_rules() -> tuple[Rule, ...]:
    """The built-in rules from side_effects.default.json."""
    data = parse(DEFAULT_RULES.read_text(encoding="utf-8"))
    problem = validate(data)
    if problem is not None:
        message = f"The built-in side-effect rules are invalid: {problem.detail}"
        raise RuntimeError(message)
    return _rules(cast("dict[str, object]", data))


def builtin_ids() -> tuple[str, ...]:
    """The ids of the built-in rules and detectors, in order; a rules file can disable each."""
    return (*(rule.id for rule in builtin_rules()), *(detector.id for detector in DETECTORS))


def rule_set(source: RulesSource | None) -> RuleSet:
    """The rules in force with the rules file ``source`` (None: the built-in rules only)."""
    if source is None:
        return _builtin_set()
    return _rule_set(source["path"], source["text"])


@functools.cache
def _builtin_set() -> RuleSet:
    return RuleSet(builtin_rules(), frozenset(detector.id for detector in DETECTORS))


@functools.lru_cache(maxsize=4)
def _rule_set(path: str, text: str) -> RuleSet:
    builtin = _builtin_set()
    result = read(text)
    if isinstance(result, Problem):
        return RuleSet(builtin.rules, builtin.detectors, path, result)
    rules, disabled = result
    kept = tuple(rule for rule in builtin.rules if rule.id not in disabled)
    return RuleSet((*kept, *rules), builtin.detectors - disabled)


def read(text: str) -> tuple[tuple[Rule, ...], frozenset[str]] | Problem:
    """The rules and the disabled built-in ids of a rules file, or why it cannot be used."""
    try:
        data = parse(text)
    except _NotJson as error:
        return Problem("invalidJson", str(error))
    except json.JSONDecodeError as error:
        # The messages never quote the text: "Expecting ',' delimiter", "Invalid control
        # character at", ...
        detail = f"Line {error.lineno}, column {error.colno}: {error.msg.removesuffix(' at')}."
        return Problem("invalidJson", detail)
    except RecursionError:
        return Problem("invalidJson", "It nests arrays or objects too deeply to be read.")
    problem = validate(data) or _check_ids(cast("dict[str, object]", data))
    if problem is not None:
        return problem
    document = cast("dict[str, object]", data)
    disabled = frozenset(cast("list[str]", document.get("disable", [])))
    return _rules(document), disabled


def parse(text: str) -> object:
    """The JSON value of ``text`` (RFC 8259: no NaN or Infinity); a leading byte order mark is
    ignored, as editors do. Raises json.JSONDecodeError, _NotJson or RecursionError."""
    return json.loads(
        text.removeprefix("﻿"),
        parse_constant=_reject_constant,
        parse_int=_parse_int,
    )


def _reject_constant(name: str) -> object:
    raise _NotJson(f"{name} is not a JSON value.")


def _parse_int(digits: str) -> int | float:
    return int(digits) if len(digits) <= _MAX_INT_DIGITS else float(digits)


def diagnostic(path: str, problem: Problem) -> Diagnostic:
    """The rules-file-invalid diagnostic of ``problem`` in the rules file ``path``."""
    args: RulesFileInvalidArgs = {"path": path, "detail": problem.detail, "reason": problem.reason}
    if problem.rule is None:
        message = (
            f"The side-effect rules file {path} cannot be used: {problem.detail} "
            "The built-in rules still apply."
        )
    else:
        args["rule"] = problem.rule
        message = (
            f"Rule {problem.rule} of the side-effect rules file {path} is invalid: "
            f"{problem.detail} The built-in rules still apply."
        )
    return {"severity": "warning", "code": "rules-file-invalid", "message": message, "args": args}


def _rules(document: Mapping[str, object]) -> tuple[Rule, ...]:
    """The rules of a document that validate() accepted."""
    rules: list[Rule] = []
    for item in cast("list[dict[str, object]]", document["rules"]):
        names = item.get("receiverNames")
        rules.append(
            Rule(
                id=cast("str", item["id"]),
                category=cast("SideEffectCategory", item["category"]),
                description=cast("str", item["description"]),
                calls=tuple(cast("list[str]", item.get("calls", []))),
                methods=tuple(cast("list[str]", item.get("methods", []))),
                receiver_names=None if names is None else frozenset(cast("list[str]", names)),
                confidence=cast("FactConfidence", item.get("confidence", "certain")),
            )
        )
    return tuple(rules)


def _check_ids(document: Mapping[str, object]) -> Problem | None:
    """What the schema cannot say: rule ids are unique and differ from the built-in ids, and
    disable names built-in ids only."""
    builtin = set(builtin_ids())
    seen: dict[str, int] = {}
    for index, item in enumerate(cast("list[dict[str, object]]", document["rules"])):
        rule_id = cast("str", item["id"])
        if rule_id in builtin:
            detail = f"rules[{index}].id is already the id of a built-in rule."
            return Problem("duplicateRule", detail, index)
        if rule_id in seen:
            detail = f"rules[{index}].id is already the id of rules[{seen[rule_id]}]."
            return Problem("duplicateRule", detail, index)
        seen[rule_id] = index
    for index, disabled in enumerate(cast("list[str]", document.get("disable", []))):
        if disabled not in builtin:
            return Problem("unknownRule", f"disable[{index}] names no built-in rule.")
    return None


# --- The schema, by hand ------------------------------------------------------------------------


def validate(data: object) -> Problem | None:  # noqa: PLR0911, PLR0912 - one check per keyword
    """The first way in which ``data`` breaks shared/side-effect-rules.schema.json, or None when
    it matches. Every problem has reason schemaViolation, and the index of the rule when it lies
    in one; the detail names keys of the schema and indexes, never values from the file."""
    if not isinstance(data, dict):
        return _violation("The top level must be an object.")
    if any(key not in _TOP_KEYS for key in data):
        return _violation("The top level has a property that the schema does not allow.")
    if "$schema" in data and not isinstance(data["$schema"], str):
        return _violation("$schema must be a string.")
    if "version" not in data:
        return _violation("version is missing.")
    if not _is_number(data["version"], FORMAT_VERSION):
        return _violation(f"version must be {FORMAT_VERSION}.")
    if "rules" not in data:
        return _violation("rules is missing.")
    rules = data["rules"]
    if not isinstance(rules, list):
        return _violation("rules must be an array.")
    for index, rule in enumerate(rules):
        problem = _rule_problem(rule, f"rules[{index}]")
        if problem is not None:
            return _violation(problem, index)
    if "disable" in data:
        disable = data["disable"]
        if not isinstance(disable, list):
            return _violation("disable must be an array.")
        for index, item in enumerate(disable):
            if not _is_rule_id(item):
                return _violation(f"disable[{index}] must be a rule id: {_ID_TEXT}.")
    return None


def _violation(detail: str, rule: int | None = None) -> Problem:
    return Problem("schemaViolation", detail, rule)


def _rule_problem(rule: object, where: str) -> str | None:  # noqa: PLR0911 - one check per keyword
    if not isinstance(rule, dict):
        return f"{where} must be an object."
    if any(key not in _RULE_KEYS for key in rule):
        return f"{where} has a property that the schema does not allow."
    for key in ("id", "category", "description"):
        if key not in rule:
            return f"{where}.{key} is missing."
    if not _is_rule_id(rule["id"]):
        return f"{where}.id must be {_ID_TEXT}."
    if not isinstance(rule["category"], str) or rule["category"] not in CATEGORIES:
        return f"{where}.category must be one of {', '.join(CATEGORIES)}."
    description = rule["description"]
    if not isinstance(description, str) or not 1 <= len(description) <= MAX_DESCRIPTION_LENGTH:
        return f"{where}.description must be a string of 1 to {MAX_DESCRIPTION_LENGTH} characters."
    if "calls" not in rule and "methods" not in rule:
        return f"{where} needs calls, methods or both."
    if "receiverNames" in rule and "methods" not in rule:
        return f"{where}.receiverNames needs methods."
    for key, pattern, text in (
        ("calls", _CALL_NAME, "a dotted name such as requests.post, optionally ending in .*"),
        ("methods", _IDENTIFIER, "a Python identifier (ASCII letters, digits and '_')"),
        ("receiverNames", _IDENTIFIER, "a Python identifier (ASCII letters, digits and '_')"),
    ):
        problem = _names_problem(rule, key, pattern, text, where)
        if problem is not None:
            return problem
    if "confidence" in rule and rule["confidence"] not in CONFIDENCES:
        return f"{where}.confidence must be certain or inferred."
    return None


def _names_problem(
    rule: Mapping[str, object], key: str, pattern: re.Pattern[str], text: str, where: str
) -> str | None:
    if key not in rule:
        return None
    names = rule[key]
    if not isinstance(names, list) or not names:
        return f"{where}.{key} must be a non-empty array."
    for index, name in enumerate(names):
        if not isinstance(name, str) or pattern.fullmatch(name) is None:
            return f"{where}.{key}[{index}] must be {text}."
    return None


def _is_rule_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) <= MAX_ID_LENGTH
        and _RULE_ID.fullmatch(value) is not None
    )


def _is_number(value: object, expected: int) -> bool:
    """JSON Schema's const for a number: 1 and 1.0 are equal, true is not a number."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == expected
