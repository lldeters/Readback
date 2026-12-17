"""Side effects of functions (P1-084 to P1-086, ADR 014): the rules, the user's rules file
(hearback.sideEffects.rulesFile, which the host sends as RulesSource), its validation, and what
the rules and detectors find in a function's own code.

The built-in rules are in side_effects.default.json next to this module; a few side effects that
no call names are found by detectors in code (DETECTORS), which have ids like the rules. A rules
file adds rules and switches built-in rules or detectors off by id; its format is
shared/side-effect-rules.schema.json. The engine does not ship jsonschema, so validate() checks
the schema by hand; engine/tests/test_rules_schema.py keeps the two in step.

A file with any problem is ignored as a whole, its disable list included: the built-in rules
apply, and the document gets one rules-file-invalid diagnostic whose reason the UI localizes and
whose English detail says where the problem is without echoing the file's contents.

Matching (side_effects()), on the calls of calls.py:

- calls: the full dotted name that a call's callee resolves to (builtins.print, requests.post, a
  workspace function's module.qualname); ``x.*`` matches every name below ``x``. An assignment to
  or deletion of an item of a resolved name counts as a call of its ``__setitem__`` or
  ``__delitem__`` (``os.environ["X"] = v`` is os.environ.__setitem__). The match has the
  confidence of the resolution: certain unless an import is guarded.
- methods: ``<receiver>.<method>()`` on a receiver whose type is unknown (CallSite.
  unknown_receiver), limited to receivers whose last name is in receiverNames; always inferred.
- A rule's confidence caps its matches.
- Detectors: an assignment to a name declared global (certain); a change of module-level state,
  that is of a module-level variable, of an attribute of a module, or of a module- or class-level
  class or function: assigning or deleting an item or attribute is certain, a call of a
  container's mutating method (append, update, ...) inferred; a change of a parameter's object
  (not the receiver's): assigning or deleting an item or attribute is certain, a mutating method
  is certain when the annotation names a container that it changes, inferred otherwise or when
  the function rebinds the parameter.

Side effects are a function's own: those of the functions it calls are on their nodes. Each
(rule, detail) pair gives one SideEffect with every place as evidence, ordered by the first.
"""

from __future__ import annotations

import ast
import functools
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Final, cast

from hearback_engine.python_analysis.calls import Calls, function_of
from hearback_engine.python_analysis.exceptions import Exceptions, FunctionExceptions
from hearback_engine.python_analysis.facts import (
    MUTATING_METHODS,
    known_type,
    mutation_confidence,
    written,
)
from hearback_engine.python_analysis.symbols import bound_names

if TYPE_CHECKING:
    from collections.abc import Mapping

    from hearback_engine.analysis import Job
    from hearback_engine.graph import (
        Diagnostic,
        FactConfidence,
        FunctionProps,
        Range,
        RulesFileInvalidArgs,
        RulesFileInvalidReason,
        SideEffect,
        SideEffectCategory,
    )
    from hearback_engine.protocol import RulesSource
    from hearback_engine.python_analysis.calls import CallSite, Function
    from hearback_engine.python_analysis.modules import Module, Resolver, Target
    from hearback_engine.python_analysis.symbols import InnerScopes, Symbol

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


# --- Functions ----------------------------------------------------------------------------------


@dataclass
class FunctionEffects:
    """What one function does besides returning a value: its side effects and its exceptions."""

    side_effects: list[SideEffect]
    exceptions: FunctionExceptions

    def add_to(self, props: FunctionProps) -> None:
        """Set sideEffects, sideEffectsComplete, raises and catches of a function's props."""
        props["sideEffects"] = self.side_effects
        props["sideEffectsComplete"] = self.exceptions.complete
        props["raises"] = self.exceptions.raises
        props["catches"] = self.exceptions.catches


class Effects:
    """The side effects and exceptions of the functions of one request, with the rules in force
    (rule_set()); calls and exceptions are kept for the request."""

    def __init__(self, resolver: Resolver, ruleset: RuleSet, job: Job | None = None) -> None:
        self.calls = Calls(resolver)
        self.matcher = Matcher.of(ruleset)
        self.exceptions = Exceptions(self.calls, job)

    def of(self, module: Module, symbol: Symbol) -> FunctionEffects | None:
        """The effects of a function or method of ``module``; None for any other symbol."""
        function = function_of(module, symbol)
        if function is None:
            return None
        return FunctionEffects(
            side_effects(self.calls, self.matcher, function), self.exceptions.of(function)
        )


# --- Matching -----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Matcher:
    """The rules of a RuleSet, indexed by name and by method.

    ``prefixes`` maps the prefix of an ``x.*`` name (``x.``) to its rules, each with its place in
    the order of all prefix names, so a call's name is looked up once per dot in it rather than
    compared with every prefix of a rules file that may hold tens of thousands.
    """

    ruleset: RuleSet
    names: dict[str, list[Rule]] = field(default_factory=dict)
    prefixes: dict[str, list[tuple[int, Rule]]] = field(default_factory=dict)
    methods: dict[str, list[Rule]] = field(default_factory=dict)

    @classmethod
    def of(cls, ruleset: RuleSet) -> Matcher:
        matcher = cls(ruleset)
        count = 0
        for rule in ruleset.rules:
            for name in rule.calls:
                if name.endswith(".*"):
                    matcher.prefixes.setdefault(name[:-1], []).append((count, rule))
                    count += 1
                else:
                    matcher.names.setdefault(name, []).append(rule)
            for method in rule.methods:
                matcher.methods.setdefault(method, []).append(rule)
        return matcher

    def by_name(self, name: str) -> list[Rule]:
        """The rules whose calls name ``name``, in rule order, each once."""
        found = list(self.names.get(name, ()))
        if self.prefixes:
            matches: list[tuple[int, Rule]] = []
            dot = name.find(".")
            while dot != -1:
                matches.extend(self.prefixes.get(name[: dot + 1], ()))
                dot = name.find(".", dot + 1)
            found += [rule for _, rule in sorted(matches, key=lambda match: match[0])]
        return list(dict.fromkeys(found)) if len(found) > 1 else found

    def by_method(self, method: str, receiver: str | None) -> list[Rule]:
        """The rules whose methods name ``method`` and whose receiverNames, if any, name
        ``receiver``, the receiver's last name."""
        return [
            rule
            for rule in self.methods.get(method, ())
            if rule.receiver_names is None or receiver in rule.receiver_names
        ]


@dataclass
class _Effect:
    rule: str
    category: SideEffectCategory
    description: str
    detail: str
    confidence: FactConfidence
    evidence: list[Range]


_NAMED_KINDS: Final = frozenset({"symbol", "attribute", "external", "builtin"})
# What the root of a changed expression resolves to when the change is one of module-level state.
_MODULE_KINDS: Final = frozenset({"module", "package", "external"})


def side_effects(calls: Calls, matcher: Matcher, function: Function) -> list[SideEffect]:
    """The side effects of the code of ``function`` (its own, not those of its callees)."""
    return _Finder(calls, matcher, function).run()


class _Finder:
    def __init__(self, calls: Calls, matcher: Matcher, function: Function) -> None:
        self.calls = calls
        self.matcher = matcher
        self.ruleset = matcher.ruleset
        self.function = function
        self.lines = function.module.source.lines
        self.file = function.module.file
        self.names = function.module.names(function.node)
        node = function.node
        arguments = (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs)
        own = function.receiver if function.method else None
        self.parameters = {a.arg: a.annotation for a in arguments if a.arg != own}
        self.rebound = frozenset(bound_names(node.body))
        self.found: dict[tuple[str, str], _Effect] = {}

    def run(self) -> list[SideEffect]:
        sites = {id(site.node): site for site in self.calls.of(self.function)}
        for item, inner in self.function.module.code(self.function.node):
            if isinstance(item, ast.Call):
                site = sites[id(item)]
                if not self._call(site):
                    self._mutating_call(site)
            elif isinstance(item, ast.Name) and isinstance(item.ctx, (ast.Store, ast.Del)):
                self._global(item, inner)
            elif (
                isinstance(item, (ast.Subscript, ast.Attribute))
                and isinstance(item.ctx, (ast.Store, ast.Del))
                and not self._item_change(item, inner)
            ):
                self._change(item, inner)
        effects = sorted(self.found.values(), key=lambda e: (_start(e.evidence[0]), e.rule))
        return [_side_effect(effect) for effect in effects]

    # -- rules ------------------------------------------------------------------------------

    def _call(self, site: CallSite) -> bool:
        """Apply the rules to a call; True when one matched."""
        node = site.node
        target = site.target
        matched = False
        if target is not None and target.kind in _NAMED_KINDS:
            for rule in self.matcher.by_name(target.name):
                self._add(rule, written(self.lines, node.func), target.confidence, node)
                matched = True
        if site.method is not None and site.unknown_receiver:
            receiver = _last_name(site.receiver)
            for rule in self.matcher.by_method(site.method, receiver):
                self._add(rule, written(self.lines, node.func), "inferred", node)
                matched = True
        return matched

    def _item_change(self, item: ast.Subscript | ast.Attribute, inner: InnerScopes) -> bool:
        """``x[k] = v`` and ``del x[k]`` as calls of ``x.__setitem__`` and ``x.__delitem__``."""
        if not isinstance(item, ast.Subscript):
            return False
        owner = self.calls.resolve(self.function, item.value, inner)
        if owner is None or owner.kind not in _NAMED_KINDS:
            return False
        method = "__delitem__" if isinstance(item.ctx, ast.Del) else "__setitem__"
        name = f"{owner.name}.{method}"
        rules = self.matcher.by_name(name)
        for rule in rules:
            self._add(rule, written(self.lines, item.value), owner.confidence, item)
        return bool(rules)

    # -- detectors --------------------------------------------------------------------------

    def _global(self, name: ast.Name, inner: InnerScopes) -> None:
        if not self.ruleset.detects(GLOBAL_ASSIGNMENT) or name.id not in self.names.globals:
            return
        if any(name.id in self.function.module.inner_names(scope) for scope in inner):
            return
        self._add(GLOBAL_ASSIGNMENT, name.id, "certain", name)

    def _change(self, item: ast.Subscript | ast.Attribute, inner: InnerScopes) -> None:
        """An item or attribute assigned or deleted: of module-level state or of a parameter."""
        root = _root(item)
        if root is None:
            return
        parameter = self._parameter(root, inner)
        if parameter is not None:
            if self.ruleset.detects(PARAMETER_MUTATION):
                confidence: FactConfidence = "inferred" if root.id in self.rebound else "certain"
                self._add(PARAMETER_MUTATION, root.id, confidence, item)
            return
        if not self.ruleset.detects(MODULE_MUTATION):
            return
        target = self.calls.resolve(self.function, root, inner)
        if target is not None and _module_state(target, direct=item.value is root):
            changed = item.value if isinstance(item, ast.Subscript) else item
            self._add(MODULE_MUTATION, written(self.lines, changed), "certain", item)

    def _mutating_call(self, site: CallSite) -> None:
        """``x.append(v)`` and the like, on module-level state or on a parameter's object."""
        method, receiver = site.method, site.receiver
        if method not in MUTATING_METHODS or receiver is None or site.kind == "workspace":
            return
        root = _root(receiver)
        if root is None:
            return
        parameter = self._parameter(root, site.inner)
        if parameter is not None:
            if not self.ruleset.detects(PARAMETER_MUTATION):
                return
            confidence: FactConfidence | None = "inferred"
            if receiver is root:
                kind = known_type(self.parameters[root.id], None)
                confidence = cast(
                    "FactConfidence | None", mutation_confidence(kind, "method", method)
                )
            if confidence is None:
                return
            if root.id in self.rebound:
                confidence = "inferred"
            self._add(PARAMETER_MUTATION, root.id, confidence, site.node)
            return
        if not self.ruleset.detects(MODULE_MUTATION):
            return
        target = self.calls.resolve(self.function, root, site.inner)
        if target is not None and _module_state(target, direct=receiver is root, call=True):
            self._add(MODULE_MUTATION, written(self.lines, receiver), "inferred", site.node)

    def _parameter(self, root: ast.Name, inner: InnerScopes) -> str | None:
        """The parameter that ``root`` names, if it does."""
        name = root.id
        if name not in self.parameters or not self.names.local(name):
            return None
        if any(name in self.function.module.inner_names(scope) for scope in inner):
            return None
        return name

    # -- results ----------------------------------------------------------------------------

    def _add(
        self, source: Rule | Detector, detail: str, confidence: FactConfidence, node: ast.expr
    ) -> None:
        if isinstance(source, Rule) and source.confidence == "inferred":
            confidence = "inferred"  # the rule's cap
        key = (source.id, detail)
        where = self.lines.range(self.file, node)
        effect = self.found.get(key)
        if effect is None:
            self.found[key] = _Effect(
                source.id, source.category, source.description, detail, confidence, [where]
            )
            return
        if where not in effect.evidence:
            effect.evidence.append(where)
        if confidence == "certain":
            effect.confidence = "certain"


def _module_state(target: Target, *, direct: bool, call: bool = False) -> bool:
    """``target``, the root of a changed expression, is module-level state: a module-level
    variable, or an attribute of a module or of a module- or class-level class or function.
    ``direct`` says that the root itself is changed (``x.a = v``, ``x.append(v)``); a mutating
    call directly on a module, class or function is a call of one of its functions."""
    if target.kind == "value":
        return "." in target.name  # module.name; a local variable has no module
    if target.kind in _MODULE_KINDS:
        return not (direct and call)
    symbol = target.symbol
    if target.kind != "symbol" or symbol is None or symbol.parent is None:
        return False
    return symbol.parent.kind in ("module", "class") and not (direct and call)


def _root(expression: ast.expr) -> ast.Name | None:
    """The name an expression of items and attributes starts from: ``x`` in ``x.a[k].b``."""
    while isinstance(expression, (ast.Attribute, ast.Subscript)):
        expression = expression.value
    return expression if isinstance(expression, ast.Name) else None


def _last_name(expression: ast.expr | None) -> str | None:
    """The last name of a receiver as written: ``logger`` in ``self.logger``."""
    if isinstance(expression, ast.Attribute):
        return expression.attr
    if isinstance(expression, ast.Name):
        return expression.id
    return None


def _start(where: Range) -> tuple[int, int]:
    return where["start"]["line"], where["start"]["character"]


def _side_effect(effect: _Effect) -> SideEffect:
    return {
        "category": effect.category,
        "rule": effect.rule,
        "description": effect.description,
        "confidence": effect.confidence,
        "detail": effect.detail,
        "evidence": sorted(effect.evidence, key=_start),
    }
