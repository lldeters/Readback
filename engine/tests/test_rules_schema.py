"""The side-effect rules format (P1-084, P1-086, ADR 014): shared/side-effect-rules.schema.json, the
engine's hand-written validator, the built-in rules and the rules-file-invalid diagnostics.

The engine does not ship jsonschema, so side_effects.validate() checks the schema by hand; these
tests run both over the same documents and require the same verdict, and the same rule index
when the problem lies in one rule.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest
import support
from jsonschema import Draft202012Validator

from hearback_engine.python_analysis import side_effects
from hearback_engine.python_analysis.side_effects import Problem

RULES_SCHEMA = support.SHARED_DIR / "side-effect-rules.schema.json"
BUILTIN_IDS = support.SNAPSHOT_DIR / "rules" / "builtin-rule-ids.json"
PATH = "/w/hearback-rules.json"

JsonObject = dict[str, Any]


@pytest.fixture(scope="module")
def schema() -> JsonObject:
    loaded: JsonObject = support.load_json(RULES_SCHEMA)
    return loaded


@pytest.fixture(scope="module")
def checker(schema: JsonObject) -> Draft202012Validator:
    return Draft202012Validator(schema)


def full_rule(**changes: object) -> JsonObject:
    """A rule with every key of the schema."""
    rule: JsonObject = {
        "id": "network.internal-client",
        "category": "network",
        "calls": ["mycompany.http.send", "mycompany.rpc.*"],
        "methods": ["send", "fetch"],
        "receiverNames": ["client", "_api"],
        "confidence": "inferred",
        "description": "Calls the internal HTTP client.",
    }
    rule.update(changes)
    return rule


def full_document() -> JsonObject:
    """A document with every key of the schema; the rules are valid in every way."""
    return {
        "$schema": "./node_modules/hearback/side-effect-rules.schema.json",
        "version": 1,
        "rules": [
            full_rule(),
            {
                "id": "file.uploads",
                "category": "file",
                "calls": ["storage.save"],
                "description": "Saves an upload.",
            },
            {
                "id": "Logging_2",
                "category": "logging",
                "methods": ["emit"],
                "description": "x",
            },
        ],
        "disable": ["output.print", "argument-mutation.parameter"],
    }


# Values of every JSON type, for type mutations.
VALUES: tuple[object, ...] = (None, True, False, 0, 1, 1.5, -1, "", "x", [], ["x"], {}, {"a": 1})


def mutations() -> list[tuple[str, object]]:
    """(label, document) pairs: the full document with one change each, valid or not."""
    cases: list[tuple[str, object]] = [(f"top level {value!r}", value) for value in VALUES]
    base = full_document()

    def changed(label: str, change: Any) -> None:
        document = copy.deepcopy(base)
        change(document)
        cases.append((label, document))

    for key in ("$schema", "version", "rules", "disable"):
        changed(f"without {key}", lambda d, k=key: d.pop(k))
        for value in VALUES:
            changed(f"{key} = {value!r}", lambda d, k=key, v=value: d.__setitem__(k, v))
    changed("unknown top-level key", lambda d: d.__setitem__("extra", 1))
    changed("version 1.0", lambda d: d.__setitem__("version", 1.0))
    changed("version 2", lambda d: d.__setitem__("version", 2))
    changed("version '1'", lambda d: d.__setitem__("version", "1"))
    changed("no rules", lambda d: d.__setitem__("rules", []))
    changed("empty disable", lambda d: d.__setitem__("disable", []))
    for index in range(len(base["rules"])):
        rule_keys = [*base["rules"][index], "calls", "methods", "receiverNames", "confidence"]
        for key in dict.fromkeys(rule_keys):

            def drop(d: JsonObject, i: int = index, k: str = key) -> None:
                d["rules"][i].pop(k, None)

            def put(d: JsonObject, value: object, i: int = index, k: str = key) -> None:
                d["rules"][i][k] = value

            changed(f"rules[{index}] without {key}", drop)
            for value in VALUES:
                changed(f"rules[{index}].{key} = {value!r}", lambda d, v=value, p=put: p(d, v))
        changed(f"rules[{index}] = 1", lambda d, i=index: d["rules"].__setitem__(i, 1))
        changed(f"rules[{index}] unknown key", lambda d, i=index: d["rules"][i].__setitem__("x", 1))
    return cases


IDS = (
    ("a", True),
    ("A", True),
    ("0", True),
    ("output.print", True),
    ("my_rule-2.x", True),
    ("a" * 100, True),
    ("a" * 101, False),
    ("", False),
    ("-a", False),
    (".a", False),
    ("_a", False),
    ("a b", False),
    ("a/b", False),
    ("ä", False),
    ("a\tb", False),
)
CALLS = (
    ("print", True),
    ("builtins.print", True),
    ("a.b.c", True),
    ("_a.__setitem__", True),
    ("requests.*", True),
    ("a.b.*", True),
    ("A1._b2", True),
    ("*", False),
    (".*", False),
    ("a.", False),
    (".a", False),
    ("a..b", False),
    ("a.*.b", False),
    ("a.**", False),
    ("1a", False),
    ("a.1b", False),
    ("a b", False),
    ("a-b", False),
    ("é.f", False),
    ("", False),
)
IDENTIFIERS = (
    ("request", True),
    ("_x", True),
    ("X9", True),
    ("__call__", True),
    ("9x", False),
    ("a.b", False),
    ("a*", False),
    ("", False),
    ("naïve", False),
)


def pattern_cases() -> list[tuple[str, object]]:
    cases: list[tuple[str, object]] = []
    for value, _ in IDS:
        document = full_document()
        document["rules"][1]["id"] = value
        cases.append((f"id {value!r}", document))
        document = full_document()
        document["disable"] = ["output.print", value]
        cases.append((f"disable {value!r}", document))
    for value, _ in CALLS:
        document = full_document()
        document["rules"][0]["calls"] = ["ok.name", value]
        cases.append((f"calls {value!r}", document))
    for value, _ in IDENTIFIERS:
        for key in ("methods", "receiverNames"):
            document = full_document()
            document["rules"][0][key] = ["ok", value]
            cases.append((f"{key} {value!r}", document))
    for length in (0, 1, 500, 501):
        document = full_document()
        document["rules"][2]["description"] = "d" * length
        cases.append((f"description of {length}", document))
    for category in (*side_effects.CATEGORIES, "Output", "other", "globalState"):
        document = full_document()
        document["rules"][2]["category"] = category
        cases.append((f"category {category!r}", document))
    return cases


ALL_CASES = [*mutations(), *pattern_cases()]


def schema_rule_indexes(checker: Draft202012Validator, document: object) -> set[int | None]:
    """For each error of the schema: the index of the rule it lies in, or None."""
    found: set[int | None] = set()
    for error in checker.iter_errors(document):
        path = list(error.absolute_path)
        inside = len(path) >= 2 and path[0] == "rules" and isinstance(path[1], int)
        found.add(path[1] if inside else None)
    return found


# --- The schema ---------------------------------------------------------------------------------


def test_the_schema_is_a_valid_draft_2020_12_schema(schema: JsonObject) -> None:
    Draft202012Validator.check_schema(schema)
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert schema["$id"].endswith("/shared/side-effect-rules.schema.json")


def test_the_schema_has_the_categories_of_the_graph_schema(
    schema: JsonObject, graph_schema: JsonObject
) -> None:
    categories = graph_schema["$defs"]["SideEffectCategory"]["enum"]
    assert schema["$defs"]["Category"]["enum"] == categories
    assert list(side_effects.CATEGORIES) == categories
    confidences = graph_schema["$defs"]["FactConfidence"]["enum"]
    assert schema["$defs"]["Rule"]["properties"]["confidence"]["enum"] == confidences
    assert list(side_effects.CONFIDENCES) == confidences


def test_the_full_document_is_valid(checker: Draft202012Validator) -> None:
    document = full_document()
    assert checker.is_valid(document)
    assert side_effects.validate(document) is None


@pytest.mark.parametrize(("label", "document"), ALL_CASES, ids=[label for label, _ in ALL_CASES])
def test_the_validator_agrees_with_the_schema(
    checker: Draft202012Validator, label: str, document: object
) -> None:
    problem = side_effects.validate(document)
    valid = checker.is_valid(document)
    assert (problem is None) == valid, (label, problem)
    if problem is None:
        return
    assert problem.reason == "schemaViolation"
    assert problem.detail.endswith(".")
    # A problem in one rule names it, as the schema's errors do; any other names none.
    assert schema_rule_indexes(checker, document) == {problem.rule}, label


def test_the_cases_cover_both_verdicts(checker: Draft202012Validator) -> None:
    verdicts = [checker.is_valid(document) for _, document in ALL_CASES]
    assert verdicts.count(True) >= 40
    assert verdicts.count(False) >= 200
    for cases, location in ((IDS, "id"), (CALLS, "calls"), (IDENTIFIERS, "methods")):
        for value, expected in cases:
            document = full_document()
            if location == "id":
                document["rules"][1]["id"] = value
            else:
                document["rules"][0][location] = [value]
            assert checker.is_valid(document) == expected, (location, value)


def test_patterns_follow_ecma_262_rather_than_pythons_re_search(
    checker: Draft202012Validator,
) -> None:
    # jsonschema applies a pattern with re.search, where $ also matches before a final line
    # break; ECMA-262, which editors use, does not. The engine follows ECMA-262 (fullmatch), so
    # the agreement cases avoid strings that end in a line break.
    document = full_document()
    document["rules"][1]["id"] = "a\n"
    assert checker.is_valid(document)
    problem = side_effects.validate(document)
    assert problem is not None
    assert problem.rule == 1


def test_the_details_never_echo_the_files_contents() -> None:
    marker = "s3cr3t_value"
    documents: list[object] = [
        {"version": 1, "rules": [], marker: 1},
        {"version": marker, "rules": []},
        {"version": 1, "rules": [{"id": marker, "category": marker, "description": "d"}]},
        {"version": 1, "rules": [full_rule(calls=[f"{marker} x"])]},
        {"version": 1, "rules": [full_rule(**{marker: 1})]},
        {"version": 1, "rules": [], "disable": [f"{marker} x"]},
    ]
    for document in documents:
        problem = side_effects.validate(document)
        assert problem is not None
        assert marker not in problem.detail
    for text in (f'{{"{marker}": }}', f'{{"version": 1, "rules": [], "disable": ["{marker}"]}}'):
        result = side_effects.read(text)
        assert isinstance(result, Problem)
        assert marker not in result.detail


# --- The built-in rules -------------------------------------------------------------------------


def test_the_built_in_rules_match_the_schema(checker: Draft202012Validator) -> None:
    document = support.load_json(side_effects.DEFAULT_RULES)
    assert checker.is_valid(document), [e.message for e in checker.iter_errors(document)]
    assert side_effects.validate(document) is None
    assert "disable" not in document
    ids = [rule["id"] for rule in document["rules"]]
    assert len(ids) == len(set(ids))


def test_the_built_in_rules_are_grouped_by_category() -> None:
    rules = side_effects.builtin_rules()
    for rule in rules:
        assert rule.id.partition(".")[0] == rule.category, rule.id
    order = [side_effects.CATEGORIES.index(rule.category) for rule in rules]
    assert order == sorted(order)
    detectors = [d.id.partition(".")[0] == d.category for d in side_effects.DETECTORS]
    assert all(detectors)


def test_broken_built_in_rules_are_a_bug(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    broken = tmp_path / "side_effects.default.json"
    broken.write_text('{"version": 1, "rules": [{}]}', encoding="utf-8")
    monkeypatch.setattr(side_effects, "DEFAULT_RULES", broken)
    side_effects.builtin_rules.cache_clear()
    try:
        with pytest.raises(RuntimeError, match=r"rules\[0\]\.id is missing"):
            side_effects.builtin_rules()
    finally:
        side_effects.builtin_rules.cache_clear()


def test_each_name_belongs_to_one_built_in_rule() -> None:
    calls = [name for rule in side_effects.builtin_rules() for name in rule.calls]
    assert len(calls) == len(set(calls))
    assert all(not name.endswith(".*") for name in calls)


def test_the_built_in_ids_snapshot_is_complete(request: pytest.FixtureRequest) -> None:
    # The webview localizes every built-in id (WP20); its test reads this file.
    ids = sorted(side_effects.builtin_ids())
    assert len(ids) == len(set(ids))
    actual = support.render_snapshot(ids)
    if request.config.getoption(support.SNAPSHOT_UPDATE_OPTION):
        BUILTIN_IDS.parent.mkdir(parents=True, exist_ok=True)
        BUILTIN_IDS.write_text(actual, encoding="utf-8", newline="\n")
        return
    expected = BUILTIN_IDS.read_text(encoding="utf-8") if BUILTIN_IDS.is_file() else None
    assert expected == actual, (
        f"run pytest {support.SNAPSHOT_UPDATE_OPTION} and review {BUILTIN_IDS.name}"
    )


def test_the_requirements_rules_exist() -> None:
    rules = {rule.id: rule for rule in side_effects.builtin_rules()}
    assert rules["output.print"].calls == ("builtins.print",)
    assert rules["output.print"].description == "Writes to standard output with print()."
    # P1-152: a request() call on a receiver of unknown type.
    assert rules["network.request-methods"].methods == ("request",)
    assert rules["network.request-methods"].receiver_names is None


# --- Reading a rules file -----------------------------------------------------------------------


def rules_text(document: object) -> str:
    return json.dumps(document)


def test_a_valid_file_adds_rules_and_disables_built_in_ones() -> None:
    result = side_effects.read(rules_text(full_document()))
    assert not isinstance(result, Problem)
    rules, disabled = result
    assert [rule.id for rule in rules] == ["network.internal-client", "file.uploads", "Logging_2"]
    assert rules[0].receiver_names == frozenset({"client", "_api"})
    assert rules[0].confidence == "inferred"
    assert rules[1].confidence == "certain"
    assert rules[1].receiver_names is None
    assert disabled == frozenset({"output.print", "argument-mutation.parameter"})


def test_the_rule_set_applies_a_file() -> None:
    builtin = side_effects.rule_set(None)
    applied = side_effects.rule_set({"path": PATH, "text": rules_text(full_document())})
    ids = [rule.id for rule in applied.rules]
    assert "output.print" not in ids
    assert ids[-3:] == ["network.internal-client", "file.uploads", "Logging_2"]
    assert len(ids) == len(builtin.rules) - 1 + 3
    assert not applied.detects(side_effects.PARAMETER_MUTATION)
    assert applied.detects(side_effects.GLOBAL_ASSIGNMENT)
    assert builtin.detects(side_effects.PARAMETER_MUTATION)
    assert applied.diagnostics() == []
    assert builtin.diagnostics() == []


@pytest.mark.parametrize(
    ("text", "detail"),
    [
        ("", "Line 1, column 1: Expecting value."),
        ("{", "Line 1, column 2: Expecting property name enclosed in double quotes."),
        ('{"version": 1,\n "rules": [] ', "Line 2, column 14: Expecting ',' delimiter."),
        ('{"version": 1, "rules": []} x', "Line 1, column 29: Extra data."),
        (
            '{"version": 1, "rules": [], "a": "\x01"}',
            "Line 1, column 35: Invalid control character.",
        ),
        ('{"version": NaN, "rules": []}', "NaN is not a JSON value."),
        ('{"version": -Infinity, "rules": []}', "-Infinity is not a JSON value."),
        ("// a comment\n{}", "Line 1, column 1: Expecting value."),
    ],
)
def test_text_that_is_not_json_is_invalid_json(text: str, detail: str) -> None:
    assert side_effects.read(text) == Problem("invalidJson", detail)


def test_deeply_nested_text_is_invalid_json() -> None:
    """Up to 3.15.0 the decoder runs out of recursion on 100,000 levels; later versions with a
    stack-based limit reach the end of the text and report the missing value there."""
    problem = side_effects.read("[" * 100_000)
    assert isinstance(problem, Problem)
    assert problem.reason == "invalidJson"
    assert problem.detail in {
        "It nests arrays or objects too deeply to be read.",
        "Line 1, column 100001: Expecting value.",
    }


def test_running_out_of_recursion_is_invalid_json(monkeypatch: pytest.MonkeyPatch) -> None:
    def too_deep(text: str) -> object:
        raise RecursionError("maximum recursion depth exceeded while decoding a JSON array")

    monkeypatch.setattr(side_effects, "parse", too_deep)
    assert side_effects.read("[]") == Problem(
        "invalidJson", "It nests arrays or objects too deeply to be read."
    )


def test_a_byte_order_mark_and_long_numbers_are_read() -> None:
    assert not isinstance(side_effects.read('﻿{"version": 1, "rules": []}'), Problem)
    problem = side_effects.read('{"version": 1' + "0" * 5000 + ', "rules": []}')
    assert problem == Problem("schemaViolation", "version must be 1.")


@pytest.mark.parametrize(
    ("document", "expected"),
    [
        (
            {"version": 1, "rules": [full_rule(id="output.print")]},
            Problem("duplicateRule", "rules[0].id is already the id of a built-in rule.", 0),
        ),
        (
            {"version": 1, "rules": [full_rule(id="argument-mutation.parameter")]},
            Problem("duplicateRule", "rules[0].id is already the id of a built-in rule.", 0),
        ),
        (
            {"version": 1, "rules": [full_rule(), full_rule(id="x"), full_rule()]},
            Problem("duplicateRule", "rules[2].id is already the id of rules[0].", 2),
        ),
        (
            {"version": 1, "rules": [], "disable": ["output.print", "output.printf"]},
            Problem("unknownRule", "disable[1] names no built-in rule."),
        ),
        (
            {"version": 1, "rules": [full_rule()], "disable": ["network.internal-client"]},
            Problem("unknownRule", "disable[0] names no built-in rule."),
        ),
        (
            {"version": 1, "rules": [full_rule(), full_rule(category="io")]},
            Problem(
                "schemaViolation",
                "rules[1].category must be one of output, logging, file, network, subprocess, "
                "database, write, environment, global-state, argument-mutation.",
                1,
            ),
        ),
    ],
)
def test_ids_must_be_unique_and_disable_must_name_built_in_ids(
    document: JsonObject, expected: Problem
) -> None:
    assert side_effects.read(rules_text(document)) == expected


def test_a_broken_file_leaves_the_built_in_rules_in_force(graph_schema: JsonObject) -> None:
    # P1-086: the whole file is ignored, its disable list too.
    text = rules_text(
        {"version": 1, "rules": [full_rule(), {"id": "x"}], "disable": ["output.print"]}
    )
    ruleset = side_effects.rule_set({"path": PATH, "text": text})
    builtin = side_effects.rule_set(None)
    assert ruleset.rules == builtin.rules
    assert ruleset.detectors == builtin.detectors
    diagnostics = ruleset.diagnostics()
    assert diagnostics == [
        {
            "severity": "warning",
            "code": "rules-file-invalid",
            "message": (
                f"Rule 1 of the side-effect rules file {PATH} is invalid: rules[1].category is "
                "missing. The built-in rules still apply."
            ),
            "args": {
                "path": PATH,
                "detail": "rules[1].category is missing.",
                "reason": "schemaViolation",
                "rule": 1,
            },
        }
    ]
    support.assert_valid(graph_schema, "Diagnostic", diagnostics[0])
    # Each call gives new objects: a document may change its diagnostics.
    assert ruleset.diagnostics()[0] is not diagnostics[0]


def test_a_problem_outside_the_rules_has_no_index(graph_schema: JsonObject) -> None:
    ruleset = side_effects.rule_set({"path": PATH, "text": "{"})
    (diagnostic,) = ruleset.diagnostics()
    assert "rule" not in diagnostic.get("args", {})
    assert diagnostic["message"] == (
        f"The side-effect rules file {PATH} cannot be used: Line 1, column 2: Expecting property "
        "name enclosed in double quotes. The built-in rules still apply."
    )
    support.assert_valid(graph_schema, "Diagnostic", diagnostic)


def test_every_reason_is_one_of_the_graph_schema(graph_schema: JsonObject) -> None:
    def reason(text: str) -> str:
        problem = side_effects.read(text)
        assert isinstance(problem, Problem)
        return problem.reason

    found = {
        reason("{"),
        reason('{"version": 1}'),
        reason(rules_text({"version": 1, "rules": [full_rule()] * 2})),
        reason('{"version": 1, "rules": [], "disable": ["x"]}'),
    }
    assert sorted(found) == sorted(graph_schema["$defs"]["RulesFileInvalidReason"]["enum"])
