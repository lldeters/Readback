// @ts-check
// Checks the GitHub environments that guard publishing (ADR 020, refinement 20; docs/releasing.md).
// The release workflow runs it before any publish job can start:
//   node scripts/check-environments.mjs [--report-only] [--repository <owner/repo>] <name>...
// GitHub creates an environment that a job names when it does not exist, without reviewers or tag
// rule, and that job then runs unapproved. So each environment must, as GitHub's REST API reports
// it to $GITHUB_TOKEN (the job's token, which needs actions: read for both endpoints):
//   - exist: GET /repos/{owner}/{repo}/environments/{name} answers 200;
//   - have a required_reviewers protection rule with at least one reviewer;
//   - admit deployments only through custom policies (deployment_branch_policy with
//     custom_branch_policies true and protected_branches false, the two booleans the API
//     description has as opposites), and of those only through the tag policy v*
//     (GET /repos/{owner}/{repo}/environments/{name}/deployment-branch-policies, type tag): any
//     other branch or tag policy would let other refs deploy to the environment;
//   - not let administrators bypass its protection rules: can_admins_bypass true is a problem. The
//     API description documents no such field, but client libraries read it from this answer, so
//     an answer without it is only a warning, which leaves the setting to the owner.
// Every other answer, a missing token or an unreachable API included, is a problem: the check fails
// closed. A tag run fails on any problem. --report-only, for the dry run, reports the problems as
// warnings and passes. Warnings never fail. The repository comes from --repository or
// $GITHUB_REPOSITORY, the API from $GITHUB_API_URL (default https://api.github.com).
// Exit codes: 0 every environment passes, or --report-only; 1 a check fails; 2 usage error.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** The deployment tag policy that admits release tags only. */
export const TAG_POLICY = 'v*';
/** The REST API version the response shapes were checked against. */
export const API_VERSION = '2022-11-28';
const DEFAULT_API = 'https://api.github.com';
/** The largest page the API serves. */
const PAGE_SIZE = 100;
/** Far more policies than an environment holds; it bounds the paging. */
const MAX_PAGES = 10;
/** A slower request fails, so that a dry run reports it before the job's timeout ends it. */
const REQUEST_TIMEOUT_MS = 30_000;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const USAGE =
  'Usage: node scripts/check-environments.mjs [--report-only] [--repository <owner/repo>] <environment>...';

class UsageError extends Error {}

/**
 * @typedef {(url: string,
 *   init: { headers: Record<string, string>, signal?: AbortSignal }) =>
 *   Promise<{ status: number, json(): Promise<unknown> }>} Fetch
 * @typedef {{ api: string, repository: string, token: string, fetch: Fetch }} Context
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function list(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * The reviewers of an environment's required_reviewers rules, as GET .../environments/{name}
 * returns it; only entries that name a user or a team count.
 * @param {Record<string, unknown>} environment
 * @returns {number}
 */
export function reviewerCount(environment) {
  return list(environment.protection_rules)
    .filter((rule) => isRecord(rule) && rule.type === 'required_reviewers')
    .flatMap((rule) => list(isRecord(rule) ? rule.reviewers : undefined))
    .filter((entry) => isRecord(entry) && isRecord(entry.reviewer)).length;
}

/**
 * Problems with an environment, from the answer of GET /repos/{owner}/{repo}/environments/{name}.
 * @param {string} name
 * @param {unknown} environment
 * @returns {string[]}
 */
export function environmentProblems(name, environment) {
  if (!isRecord(environment)) {
    return [`${name}: the API's answer is not an environment`];
  }
  const problems = [];
  if (reviewerCount(environment) === 0) {
    problems.push(
      `${name}: no required reviewer, so its publish job would run without approval; add the owner under "Required reviewers"`,
    );
  }
  const policy = environment.deployment_branch_policy;
  // The API description has exactly one of the two true; any other shape fails.
  if (
    !isRecord(policy) ||
    policy.custom_branch_policies !== true ||
    policy.protected_branches !== false
  ) {
    problems.push(
      `${name}: deployments are not limited to selected branches and tags (deployment_branch_policy ${JSON.stringify(policy ?? null)}); select "Selected branches and tags" with only the tag rule ${TAG_POLICY}`,
    );
  }
  if (environment.can_admins_bypass === true) {
    problems.push(
      `${name}: administrators may bypass its protection rules (can_admins_bypass true), and with them its required reviewer; clear "Allow administrators to bypass configured protection rules"`,
    );
  }
  return problems;
}

/**
 * Warnings about an environment, which never stop a run: an answer that does not report the
 * administrator bypass as true or false. GitHub's REST API description documents no field for it,
 * but client libraries (google/go-github, GitHub's Terraform provider) read can_admins_bypass from
 * the answer of GET /repos/{owner}/{repo}/environments/{name}.
 * @param {string} name
 * @param {unknown} environment
 * @returns {string[]}
 */
export function environmentWarnings(name, environment) {
  if (!isRecord(environment) || typeof environment.can_admins_bypass === 'boolean') {
    return [];
  }
  const value =
    'can_admins_bypass' in environment
      ? `can_admins_bypass ${String(JSON.stringify(environment.can_admins_bypass))}`
      : 'no can_admins_bypass';
  return [
    `${name}: the API's answer does not report the administrator bypass (${value}); check yourself that "Allow administrators to bypass configured protection rules" is off`,
  ];
}

/** @param {unknown} policy */
function isTagPolicy(policy) {
  return isRecord(policy) && policy.type === 'tag' && policy.name === TAG_POLICY;
}

/** @param {unknown} policy */
function describePolicy(policy) {
  return isRecord(policy)
    ? `${String(policy.type)} ${JSON.stringify(policy.name)}`
    : String(JSON.stringify(policy));
}

/**
 * Problems with an environment's deployment policies, the branch_policies of every page of
 * GET /repos/{owner}/{repo}/environments/{name}/deployment-branch-policies: the tag policy v* and
 * no other, as the setup in docs/releasing.md has it. Any other policy, an entry of another shape
 * included, would let other refs deploy to the environment.
 * @param {string} name
 * @param {readonly unknown[]} policies
 * @returns {string[]}
 */
export function policyProblems(name, policies) {
  const others = policies.filter((policy) => !isTagPolicy(policy)).map(describePolicy);
  if (!policies.some(isTagPolicy)) {
    return [
      others.length > 0
        ? `${name}: no deployment tag rule ${TAG_POLICY} (it has ${others.join(', ')}); replace ${others.length === 1 ? 'it' : 'them'} with the tag rule ${TAG_POLICY}`
        : `${name}: no deployment tag rule ${TAG_POLICY}; add the tag rule ${TAG_POLICY}`,
    ];
  }
  if (others.length > 0) {
    return [
      `${name}: besides the tag rule ${TAG_POLICY}, it admits deployments through ${others.join(', ')}; delete every rule but the tag rule ${TAG_POLICY}`,
    ];
  }
  return [];
}

/**
 * GETs a path of the REST API.
 * @param {Context} context
 * @param {string} path
 * @returns {Promise<{ status: number, body: unknown } | { problem: string }>}
 */
async function get(context, path) {
  // Called unbound: a fetch() of the platform refuses another `this`.
  const { fetch } = context;
  let response;
  try {
    response = await fetch(`${context.api}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${context.token}`,
        'x-github-api-version': API_VERSION,
        'user-agent': 'hearback-release-check',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      problem: `GET ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/**
 * What an answer other than 200 means, with a hint where the status and GitHub's message tell the
 * cause: a token without actions: read, which a re-run cannot repair, a refused token or a rate
 * limit, which a re-run can.
 * @param {string} name
 * @param {string} path
 * @param {number} status
 * @param {unknown} body
 */
function statusProblem(name, path, status, body) {
  const text = isRecord(body) && typeof body.message === 'string' ? body.message : '';
  let hint = '';
  if (status === 403 && /resource not accessible by integration/i.test(text)) {
    hint =
      "; the job's token lacks actions: read, which a re-run does not change: release.yml of the tagged commit grants it (docs/releasing.md, Fallbacks)";
  } else if (status === 429 || (status === 403 && /rate limit/i.test(text))) {
    hint = '; a rate limit of the API: wait a few minutes, then use "Re-run failed jobs"';
  } else if (status === 401) {
    hint = '; the API refused the job\'s token: "Re-run failed jobs" runs the job with a new one';
  }
  return `${name}: GET ${path} answered HTTP ${String(status)}${text === '' ? '' : `: ${text}`}${hint}`;
}

/**
 * Reads one environment and its deployment policies.
 * @param {string} name
 * @param {Context} context
 * @returns {Promise<{ problems: string[], warnings: string[], summary: string }>}
 */
export async function checkEnvironment(name, context) {
  const path = `/repos/${context.repository}/environments/${encodeURIComponent(name)}`;
  const answer = await get(context, path);
  if ('problem' in answer) {
    return { problems: [`${name}: ${answer.problem}`], warnings: [], summary: '' };
  }
  if (answer.status === 404) {
    return {
      problems: [
        `${name}: the environment does not exist (HTTP 404); a publish job that names it would create it without reviewers or tag rule and run unapproved`,
      ],
      warnings: [],
      summary: '',
    };
  }
  if (answer.status !== 200) {
    return {
      problems: [statusProblem(name, path, answer.status, answer.body)],
      warnings: [],
      summary: '',
    };
  }
  const problems = environmentProblems(name, answer.body);
  const warnings = environmentWarnings(name, answer.body);
  if (problems.length > 0) {
    return { problems, warnings, summary: '' };
  }
  /** @type {unknown[]} */
  const policies = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const policyPath = `${path}/deployment-branch-policies?per_page=${String(PAGE_SIZE)}&page=${String(page)}`;
    const policyAnswer = await get(context, policyPath);
    if ('problem' in policyAnswer) {
      return { problems: [`${name}: ${policyAnswer.problem}`], warnings, summary: '' };
    }
    if (policyAnswer.status !== 200) {
      return {
        problems: [statusProblem(name, policyPath, policyAnswer.status, policyAnswer.body)],
        warnings,
        summary: '',
      };
    }
    const body = policyAnswer.body;
    if (
      !isRecord(body) ||
      !Array.isArray(body.branch_policies) ||
      typeof body.total_count !== 'number'
    ) {
      return {
        problems: [`${name}: the API's answer is not a list of policies`],
        warnings,
        summary: '',
      };
    }
    policies.push(...body.branch_policies);
    if (body.branch_policies.length < PAGE_SIZE || policies.length >= body.total_count) {
      break;
    }
  }
  const environment = /** @type {Record<string, unknown>} */ (answer.body);
  const reviewers = reviewerCount(environment);
  const bypass =
    environment.can_admins_bypass === false
      ? 'no administrator bypass'
      : 'administrator bypass not reported';
  return {
    problems: policyProblems(name, policies),
    warnings,
    summary: `${name}: exists, ${String(reviewers)} required reviewer${reviewers === 1 ? '' : 's'}, ${bypass}, deployments only through the tag rule ${TAG_POLICY}`,
  };
}

/**
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} environment
 * @returns {{ reportOnly: boolean, repository: string, api: string, names: string[] }}
 */
export function parseArguments(argv, environment) {
  let reportOnly = false;
  let repository = environment.GITHUB_REPOSITORY ?? '';
  /** @type {string[]} */
  const names = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? '';
    if (argument === '--report-only') {
      reportOnly = true;
    } else if (argument === '--repository') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError('--repository needs a value');
      }
      repository = value;
    } else if (argument.startsWith('-') || argument.trim() === '') {
      throw new UsageError(`unknown argument ${JSON.stringify(argument)}`);
    } else {
      names.push(argument);
    }
  }
  if (names.length === 0) {
    throw new UsageError('name at least one environment');
  }
  if (!REPOSITORY.test(repository)) {
    throw new UsageError(
      `the repository ${JSON.stringify(repository)} is not owner/repo; set GITHUB_REPOSITORY or pass --repository`,
    );
  }
  const api = (environment.GITHUB_API_URL || DEFAULT_API).replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+(?:\/\S*)?$/.test(api)) {
    throw new UsageError(`GITHUB_API_URL ${JSON.stringify(api)} is not an https URL`);
  }
  return { reportOnly, repository, api, names };
}

/**
 * Runs the check. Returns the exit code and the lines for stdout and stderr.
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} environment the process environment
 * @param {Fetch} [fetchImpl]
 * @returns {Promise<{ code: number, out: string[], err: string[] }>}
 */
export async function run(argv, environment, fetchImpl = globalThis.fetch) {
  let options;
  try {
    options = parseArguments(argv, environment);
  } catch (error) {
    if (error instanceof UsageError) {
      return { code: EXIT_USAGE, out: [], err: [`check-environments: ${error.message}`, USAGE] };
    }
    throw error;
  }
  const names = options.names.join(', ');
  const out = [
    options.reportOnly
      ? `check-environments: dry run: problems with ${names} are reported as warnings; a tag run stops on them.`
      : `check-environments: tag run: a problem with ${names} stops the release before anything is published.`,
  ];
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  const token = environment.GITHUB_TOKEN ?? '';
  if (token === '') {
    problems.push(
      'no GITHUB_TOKEN: the step passes the job token, which needs actions: read, to read the environments',
    );
  } else {
    const context = {
      api: options.api,
      repository: options.repository,
      token,
      fetch: fetchImpl,
    };
    for (const name of options.names) {
      const result = await checkEnvironment(name, context);
      problems.push(...result.problems);
      warnings.push(...result.warnings);
      if (result.problems.length === 0) {
        out.push(result.summary);
      }
    }
  }
  const annotate = environment.GITHUB_ACTIONS === 'true';
  // One line each: a line break in an API message would end the annotation.
  const report = (/** @type {string} */ level, /** @type {string} */ text) => {
    const line = text.replace(/[\r\n]+/g, ' ');
    return annotate
      ? `::${level} title=Release environments::${line}`
      : `check-environments: ${level}: ${line}`;
  };
  const err = [
    ...problems.map((problem) => report(options.reportOnly ? 'warning' : 'error', problem)),
    ...warnings.map((warning) => report('warning', warning)),
  ];
  if (problems.length === 0) {
    out.push(
      `check-environments: ${names}: each exists, requires a reviewer and admits deployments only through the tag rule ${TAG_POLICY}.`,
    );
    if (warnings.length > 0) {
      out.push(
        `check-environments: ${String(warnings.length)} warning${warnings.length === 1 ? '' : 's'}: check what ${warnings.length === 1 ? 'it names' : 'they name'} yourself before you approve a deployment.`,
      );
    }
    return { code: EXIT_OK, out, err };
  }
  const count = `${String(problems.length)} problem${problems.length === 1 ? '' : 's'}`;
  if (options.reportOnly) {
    out.push(`check-environments: dry run: ${count} reported; a tag run would stop here.`);
    return { code: EXIT_OK, out, err };
  }
  out.push(`check-environments: tag run: ${count}; no publish job runs.`);
  return { code: EXIT_FAILED, out, err };
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { code, out, err } = await run(process.argv.slice(2), process.env);
  for (const line of out) {
    console.log(line);
  }
  for (const line of err) {
    console.error(line);
  }
  process.exitCode = code;
}
