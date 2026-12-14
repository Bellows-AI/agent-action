import { createHash } from 'node:crypto';

export type Env = Record<string, string | undefined>;
export type ReplyMode = 'auto' | 'none' | 'pr' | 'issue';

export class UsageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UsageError';
    }
}

export const FAIL_ON_STATUSES = ['failed', 'blocked', 'question', 'canceled'] as const;
const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = 21_600;
const MAX_DEDUPE_KEY = 256;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CONTROL = /\p{Cc}/u;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const REPLY_MODES: readonly string[] = ['auto', 'none', 'pr', 'issue'];

export interface Inputs {
    boardUrl: string;
    agent: string;
    token: string;
    input: Record<string, unknown>;
    repo: string | null;
    baseBranch: string | null;
    reply: ReplyMode;
    wait: boolean;
    timeoutSeconds: number;
    failOn: ReadonlySet<string>;
    dedupeKey: string | null;
    matrix: string;
}

const read = (env: Env, name: string): string => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();

function boardUrl(value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new UsageError('board-url must be an absolute URL');
    }
    const loopback = url.protocol === 'http:' && LOOPBACK.includes(url.hostname);
    if (url.protocol !== 'https:' && !loopback) {
        throw new UsageError('board-url must be https (http is accepted only for localhost)');
    }
    return value.replace(/\/+$/, '');
}

function jsonObject(value: string): Record<string, unknown> {
    if (value === '') return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch (error) {
        throw new UsageError(`input is not valid JSON: ${(error as Error).message}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new UsageError('input must be a JSON object');
    }
    return parsed as Record<string, unknown>;
}

function failOn(env: Env): ReadonlySet<string> {
    const raw = env['INPUT_FAIL-ON'];
    if (raw === undefined) return new Set(FAIL_ON_STATUSES);
    const names = raw
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
    for (const name of names) {
        if (!(FAIL_ON_STATUSES as readonly string[]).includes(name)) {
            throw new UsageError(`fail-on accepts ${FAIL_ON_STATUSES.join(', ')}; got ${name}`);
        }
    }
    return new Set(names);
}

export function defaultDedupeKey(env: Env, matrix: string): string {
    if (!env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT) {
        throw new UsageError('GITHUB_RUN_ID is not set; dedupe-key is required outside GitHub Actions');
    }
    const base = [env.GITHUB_REPOSITORY, env.GITHUB_WORKFLOW, env.GITHUB_JOB, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT]
        .map((part) => part ?? '')
        .join('/');
    const composed = matrix ? `${base}/${createHash('sha256').update(matrix).digest('hex').slice(0, 12)}` : base;
    // The board refuses a key over 256 characters or with a control character: send a hash of it instead.
    return composed.length > MAX_DEDUPE_KEY || CONTROL.test(composed)
        ? `sha256:${createHash('sha256').update(composed).digest('hex')}`
        : composed;
}

export function readInputs(env: Env): Inputs {
    const token = read(env, 'token');
    if (token === '') {
        throw new UsageError(
            'token is empty; secrets are not passed to workflows triggered by pull requests from forks'
        );
    }
    const agent = read(env, 'agent');
    if (agent === '') throw new UsageError('agent is required');
    if (!AGENT_ID.test(agent)) throw new UsageError("agent must be the agent's id (a uuid), not its slug");
    const url = boardUrl(read(env, 'board-url'));
    const input = jsonObject(read(env, 'input'));
    const repo = read(env, 'repo');
    if (repo !== '' && !REPO.test(repo)) throw new UsageError('repo must be owner/name');
    const baseBranch = read(env, 'base-branch');
    const reply = read(env, 'reply') || 'auto';
    if (!REPLY_MODES.includes(reply)) throw new UsageError('reply must be auto, none, pr or issue');
    const wait = read(env, 'wait');
    if (wait !== '' && wait !== 'true' && wait !== 'false') throw new UsageError('wait must be true or false');
    const timeout = read(env, 'timeout');
    const timeoutSeconds = timeout === '' ? DEFAULT_TIMEOUT_SECONDS : Number(timeout);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
        throw new UsageError(`timeout must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
    }
    const failing = failOn(env);
    const dedupeKey = read(env, 'dedupe-key');
    if (dedupeKey.length > MAX_DEDUPE_KEY) throw new UsageError('dedupe-key must be at most 256 characters');
    if (CONTROL.test(dedupeKey)) throw new UsageError('dedupe-key must not contain control characters');
    return {
        boardUrl: url,
        agent,
        token,
        input,
        repo: repo || null,
        baseBranch: baseBranch || null,
        reply: reply as ReplyMode,
        wait: wait === 'true',
        timeoutSeconds,
        failOn: failing,
        dedupeKey: dedupeKey || null,
        matrix: read(env, 'matrix'),
    };
}
