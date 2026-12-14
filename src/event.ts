import type { Env, ReplyMode } from './inputs.js';
import { UsageError } from './inputs.js';

/** The board cuts untrusted text at its declared maxLength, at most 4096, marker included. */
export const MAX_TEXT_CHARS = 4096;
const TRUNCATED = '\n[truncated]';
const GITHUB = 'https://github.com';
type Payload = Record<string, unknown>;
export type Target = { kind: 'pr' | 'issue'; number: number } | null;

const obj = (value: unknown): Payload =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Payload) : {};
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const text = (value: unknown): string | undefined => {
    const s = str(value);
    return s !== undefined && s.length > MAX_TEXT_CHARS
        ? `${s.slice(0, MAX_TEXT_CHARS - TRUNCATED.length)}${TRUNCATED}`
        : s;
};
const drop = (o: Payload): Payload => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const isPullRequestEvent = (name: string): boolean => name === 'pull_request' || name === 'pull_request_target';

export function eventTarget(eventName: string, payload: Payload): Target {
    if (isPullRequestEvent(eventName)) {
        const number = obj(payload.pull_request).number;
        return typeof number === 'number' ? { kind: 'pr', number } : null;
    }
    if (eventName === 'issues' || eventName === 'issue_comment') {
        const issue = obj(payload.issue);
        if (typeof issue.number !== 'number') return null;
        return { kind: issue.pull_request === undefined ? 'issue' : 'pr', number: issue.number };
    }
    return null;
}

function subject(eventName: string, payload: Payload, target: Target): Payload {
    if (isPullRequestEvent(eventName) && target) {
        const pr = obj(payload.pull_request);
        const head = obj(pr.head);
        return {
            'pr-number': target.number,
            'pr-title': text(pr.title),
            'pr-body': text(pr.body),
            'pr-url': str(pr.html_url),
            'base-ref': str(obj(pr.base).ref),
            'head-ref': str(head.ref),
            'head-sha': str(head.sha),
            'head-repo': str(obj(head.repo).full_name),
        };
    }
    if ((eventName === 'issues' || eventName === 'issue_comment') && target) {
        const issue = obj(payload.issue);
        const prefix = target.kind;
        const labels = Array.isArray(issue.labels)
            ? issue.labels.map((label) => str(obj(label).name)).filter((name) => name !== undefined)
            : undefined;
        const comment = obj(payload.comment);
        return {
            [`${prefix}-number`]: target.number,
            [`${prefix}-title`]: text(issue.title),
            [`${prefix}-body`]: text(issue.body),
            [`${prefix}-url`]: str(issue.html_url),
            ...(prefix === 'issue' ? { 'issue-labels': labels } : {}),
            ...(eventName === 'issue_comment'
                ? {
                      'comment-id': comment.id,
                      'comment-body': text(comment.body),
                      'comment-author': str(obj(comment.user).login),
                  }
                : {}),
        };
    }
    if (eventName === 'workflow_dispatch' && payload.inputs !== undefined) {
        return { 'dispatch-inputs': obj(payload.inputs) };
    }
    return {};
}

export function runUrl(env: Env): string | undefined {
    const repository = env.GITHUB_REPOSITORY;
    return repository && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL ?? GITHUB}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
        : undefined;
}

/** The run link the board validates and stores as the invocation's source reference; it accepts github.com run links only. */
export function sourceUrl(env: Env): string | null {
    const url = runUrl(env);
    if (!url?.startsWith(`${GITHUB}/`)) return null;
    return env.GITHUB_RUN_ATTEMPT ? `${url}/attempts/${env.GITHUB_RUN_ATTEMPT}` : url;
}

export function defaultInput(eventName: string, payload: Payload, env: Env): Payload {
    const common = {
        repository: env.GITHUB_REPOSITORY,
        event: eventName,
        actor: env.GITHUB_ACTOR,
        ref: env.GITHUB_REF,
        sha: env.GITHUB_SHA,
        'run-url': runUrl(env),
    };
    return drop({ ...common, ...subject(eventName, payload, eventTarget(eventName, payload)) });
}

export const mergeInput = (defaults: Payload, user: Payload): Payload => ({ ...defaults, ...user });

export function replyTarget(
    mode: ReplyMode,
    eventName: string,
    payload: Payload,
    repository: string
): Record<string, string> | null {
    const target = eventTarget(eventName, payload);
    const kind = mode === 'none' ? null : mode === 'auto' ? (target?.kind === 'issue' ? 'issue' : null) : mode;
    if (kind === null) return null;
    if (target?.kind !== kind) {
        throw new UsageError(
            `reply: ${kind} needs a ${kind === 'pr' ? 'pull request' : 'plain issue'} event, got ${eventName}`
        );
    }
    return { [kind === 'pr' ? 'github_pr' : 'github_issue']: `${repository}#${target.number}` };
}
