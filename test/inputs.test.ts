import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defaultInput, mergeInput, replyTarget, sourceUrl } from '../src/event.js';
import { defaultDedupeKey, type Env, readInputs, UsageError } from '../src/inputs.js';

const AGENT = '11111111-1111-4111-8111-111111111111';
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const required: Env = { 'INPUT_BOARD-URL': 'https://board.test', INPUT_AGENT: AGENT, INPUT_TOKEN: 'agt_x' };
const withInputs = (extra: Env): Env => ({ ...required, ...extra });

const runEnv: Env = {
    GITHUB_REPOSITORY: 'acme/notes-api',
    GITHUB_WORKFLOW: 'Agent',
    GITHUB_JOB: 'review',
    GITHUB_ACTOR: 'alex-doe',
    GITHUB_REF: 'refs/pull/7/merge',
    GITHUB_SHA: 'def',
    GITHUB_RUN_ID: '55',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
};

describe('readInputs', () => {
    it('defaults: only the required inputs give wait false, timeout 3600, reply auto and every failing status', () => {
        const inputs = readInputs(required);
        expect(inputs.wait).toBe(false);
        expect(inputs.timeoutSeconds).toBe(3600);
        expect(inputs.reply).toBe('auto');
        expect([...inputs.failOn]).toEqual(['failed', 'blocked', 'question', 'canceled']);
        expect(inputs.input).toEqual({});
        expect(inputs.repo).toBeNull();
        expect(inputs.baseBranch).toBeNull();
        expect(inputs.dedupeKey).toBeNull();
        expect(inputs.matrix).toBe('');
    });

    it('an empty token names fork pull requests', () => {
        expect(() => readInputs({ ...required, INPUT_TOKEN: '' })).toThrow(
            new UsageError('token is empty; secrets are not passed to workflows triggered by pull requests from forks')
        );
    });

    it('board-url must be https except for localhost, and loses trailing slashes', () => {
        expect(() => readInputs(withInputs({ 'INPUT_BOARD-URL': 'http://board.test' }))).toThrow(
            new UsageError('board-url must be https (http is accepted only for localhost)')
        );
        expect(readInputs(withInputs({ 'INPUT_BOARD-URL': 'http://localhost:8080/' })).boardUrl).toBe(
            'http://localhost:8080'
        );
        expect(readInputs(withInputs({ 'INPUT_BOARD-URL': 'https://board.test///' })).boardUrl).toBe(
            'https://board.test'
        );
        expect(() => readInputs(withInputs({ 'INPUT_BOARD-URL': 'board.test' }))).toThrow(
            new UsageError('board-url must be an absolute URL')
        );
    });

    it('input must be a JSON object', () => {
        expect(readInputs(withInputs({ INPUT_INPUT: '{"a":1}' })).input).toEqual({ a: 1 });
        for (const bad of ['[1]', 'null']) {
            expect(() => readInputs(withInputs({ INPUT_INPUT: bad }))).toThrow(
                new UsageError('input must be a JSON object')
            );
        }
        expect(() => readInputs(withInputs({ INPUT_INPUT: 'not json' }))).toThrow(/^input is not valid JSON:/);
    });

    it('repo, wait, timeout and fail-on reject malformed values', () => {
        expect(() => readInputs(withInputs({ INPUT_REPO: 'acme' }))).toThrow(new UsageError('repo must be owner/name'));
        expect(() => readInputs(withInputs({ INPUT_WAIT: 'yes' }))).toThrow(
            new UsageError('wait must be true or false')
        );
        const range = new UsageError('timeout must be an integer from 1 to 21600');
        expect(() => readInputs(withInputs({ INPUT_TIMEOUT: '0' }))).toThrow(range);
        expect(() => readInputs(withInputs({ INPUT_TIMEOUT: '99999' }))).toThrow(range);
        expect(() => readInputs(withInputs({ 'INPUT_FAIL-ON': 'failed,exploded' }))).toThrow(
            new UsageError('fail-on accepts failed, blocked, question, canceled; got exploded')
        );
        expect(readInputs(withInputs({ 'INPUT_FAIL-ON': '' })).failOn.size).toBe(0);
    });

    it('repo, base-branch and reply are read when valid and reply is refused when unknown', () => {
        const inputs = readInputs(
            withInputs({ INPUT_REPO: 'acme/notes-api', 'INPUT_BASE-BRANCH': ' main ', INPUT_REPLY: 'issue' })
        );
        expect(inputs.repo).toBe('acme/notes-api');
        expect(inputs.baseBranch).toBe('main');
        expect(inputs.reply).toBe('issue');
        expect(() => readInputs(withInputs({ INPUT_REPLY: 'shout' }))).toThrow(
            new UsageError('reply must be auto, none, pr or issue')
        );
    });

    it('agent must be the agent uuid, not a slug', () => {
        expect(() => readInputs(withInputs({ INPUT_AGENT: 'lane-agent' }))).toThrow(
            new UsageError("agent must be the agent's id (a uuid), not its slug")
        );
        expect(readInputs(withInputs({ INPUT_AGENT: AGENT })).agent).toBe(AGENT);
        const upper = AGENT.toUpperCase();
        expect(readInputs(withInputs({ INPUT_AGENT: upper })).agent).toBe(upper);
    });
});

describe('defaultDedupeKey', () => {
    it('the default dedupe key joins repository, workflow, job, run id and run attempt', () => {
        expect(defaultDedupeKey(runEnv, '')).toBe('acme/notes-api/Agent/review/55/1');
    });

    it('a new run attempt changes the key and a retried call does not', () => {
        const second = { ...runEnv, GITHUB_RUN_ATTEMPT: '2' };
        expect(defaultDedupeKey(second, '')).toBe('acme/notes-api/Agent/review/55/2');
        expect(defaultDedupeKey(second, '')).toBe('acme/notes-api/Agent/review/55/2');
        expect(() => defaultDedupeKey({ ...runEnv, GITHUB_RUN_ID: undefined }, '')).toThrow(
            new UsageError('GITHUB_RUN_ID is not set; dedupe-key is required outside GitHub Actions')
        );
    });

    it('a matrix value adds a twelve-character hash segment', () => {
        const linux = defaultDedupeKey(runEnv, '{"os":"linux"}');
        const mac = defaultDedupeKey(runEnv, '{"os":"mac"}');
        expect(linux).toBe(`acme/notes-api/Agent/review/55/1/${sha256('{"os":"linux"}').slice(0, 12)}`);
        expect(mac).toBe(`acme/notes-api/Agent/review/55/1/${sha256('{"os":"mac"}').slice(0, 12)}`);
        expect(linux).not.toBe(mac);
    });

    it('an explicit dedupe-key is used verbatim and refused above 256 characters or with control characters', () => {
        expect(readInputs(withInputs({ 'INPUT_DEDUPE-KEY': ' release-42 ' })).dedupeKey).toBe('release-42');
        expect(() => readInputs(withInputs({ 'INPUT_DEDUPE-KEY': 'k'.repeat(257) }))).toThrow(
            new UsageError('dedupe-key must be at most 256 characters')
        );
        expect(() => readInputs(withInputs({ 'INPUT_DEDUPE-KEY': 'a\tb' }))).toThrow(
            new UsageError('dedupe-key must not contain control characters')
        );
    });

    it('a composed key over 256 characters or with control characters is hashed', () => {
        for (const workflow of ['w'.repeat(300), 'a\u0007b']) {
            const env = { ...runEnv, GITHUB_WORKFLOW: workflow };
            const composed = `acme/notes-api/${workflow}/review/55/1`;
            const key = defaultDedupeKey(env, '');
            expect(key).toBe(`sha256:${sha256(composed)}`);
            expect(key).toHaveLength(71);
            expect(defaultDedupeKey(env, '')).toBe(key);
            expect(defaultDedupeKey({ ...env, GITHUB_RUN_ID: '56' }, '')).not.toBe(key);
        }
    });
});

describe('event defaults', () => {
    const pullRequest = {
        pull_request: {
            number: 7,
            title: 'T',
            body: 'B',
            html_url: 'U',
            base: { ref: 'main' },
            head: { ref: 'fix', sha: 'abc', repo: { full_name: 'fork/notes' } },
        },
    };

    it('pull_request carries the pull request fields', () => {
        expect(defaultInput('pull_request', pullRequest, runEnv)).toEqual({
            repository: 'acme/notes-api',
            event: 'pull_request',
            actor: 'alex-doe',
            ref: 'refs/pull/7/merge',
            sha: 'def',
            'run-url': 'https://github.com/acme/notes-api/actions/runs/55',
            'pr-number': 7,
            'pr-title': 'T',
            'pr-body': 'B',
            'pr-url': 'U',
            'base-ref': 'main',
            'head-ref': 'fix',
            'head-sha': 'abc',
            'head-repo': 'fork/notes',
        });
    });

    it('issues carries number, title, body, url and label names', () => {
        const payload = {
            issue: {
                number: 4,
                title: 'Crash',
                body: 'It crashes',
                html_url: 'https://github.com/acme/notes-api/issues/4',
                labels: [{ name: 'bug' }, { name: 'p1' }],
            },
        };
        const input = defaultInput('issues', payload, runEnv);
        expect(input).toMatchObject({
            'issue-number': 4,
            'issue-title': 'Crash',
            'issue-body': 'It crashes',
            'issue-url': 'https://github.com/acme/notes-api/issues/4',
            'issue-labels': ['bug', 'p1'],
        });
        expect(Object.keys(input).filter((key) => key.startsWith('pr-'))).toEqual([]);
    });

    it('issue_comment on a pull request carries pr fields and the comment', () => {
        const payload = {
            issue: { number: 9, title: 'PT', body: 'PB', html_url: 'PU', pull_request: { url: 'x' } },
            comment: { id: 31, body: 'go', user: { login: 'sam-roe' } },
        };
        const input = defaultInput('issue_comment', payload, runEnv);
        expect(input).toMatchObject({
            'pr-number': 9,
            'pr-title': 'PT',
            'pr-body': 'PB',
            'pr-url': 'PU',
            'comment-id': 31,
            'comment-body': 'go',
            'comment-author': 'sam-roe',
        });
        expect(Object.keys(input).filter((key) => key.startsWith('issue-'))).toEqual([]);
    });

    it('issue_comment on a plain issue carries issue fields and the comment', () => {
        const payload = {
            issue: { number: 12, title: 'IT', body: 'IB', html_url: 'IU', labels: [{ name: 'bug' }] },
            comment: { id: 32, body: 'please look', user: { login: 'sam-roe' } },
        };
        const input = defaultInput('issue_comment', payload, runEnv);
        expect(input).toMatchObject({
            'issue-number': 12,
            'issue-title': 'IT',
            'issue-body': 'IB',
            'issue-url': 'IU',
            'issue-labels': ['bug'],
            'comment-id': 32,
            'comment-body': 'please look',
            'comment-author': 'sam-roe',
        });
        expect(Object.keys(input).filter((key) => key.startsWith('pr-'))).toEqual([]);
    });

    it('workflow_dispatch carries the dispatch inputs', () => {
        const input = defaultInput('workflow_dispatch', { inputs: { env: 'stage' } }, runEnv);
        expect(input['dispatch-inputs']).toEqual({ env: 'stage' });
        expect(Object.keys(input).sort()).toEqual(
            ['actor', 'dispatch-inputs', 'event', 'ref', 'repository', 'run-url', 'sha'].sort()
        );
    });

    it('user input wins over defaults and event text is capped at 4096 characters', () => {
        const payload = { pull_request: { number: 7, title: 'A', body: 'x'.repeat(20000) } };
        const merged = mergeInput(defaultInput('pull_request', payload, runEnv), { 'pr-title': 'B', extra: 1 });
        expect(merged['pr-title']).toBe('B');
        expect(merged.extra).toBe(1);
        expect(merged['pr-body']).toBe(`${'x'.repeat(4084)}\n[truncated]`);
        expect((merged['pr-body'] as string).length).toBe(4096);
    });

    it('source_url is the github.com run link with its attempt, and null elsewhere', () => {
        const env = { ...runEnv, GITHUB_RUN_ATTEMPT: '2' };
        expect(sourceUrl(env)).toBe('https://github.com/acme/notes-api/actions/runs/55/attempts/2');
        expect(sourceUrl({ ...env, GITHUB_SERVER_URL: 'https://ghe.example.com' })).toBeNull();
        expect(sourceUrl({ ...env, GITHUB_RUN_ID: undefined })).toBeNull();
    });
});

describe('replyTarget', () => {
    const issue = { issue: { number: 4 } };
    const plainComment = { issue: { number: 4 }, comment: { id: 1 } };
    const repository = 'acme/notes-api';

    it('auto replies to the issue thread on issue events only', () => {
        expect(replyTarget('auto', 'issues', issue, repository)).toEqual({ github_issue: 'acme/notes-api#4' });
        expect(replyTarget('auto', 'issue_comment', plainComment, repository)).toEqual({
            github_issue: 'acme/notes-api#4',
        });
    });

    it('auto sends no reply on a pull request event', () => {
        expect(replyTarget('auto', 'pull_request', { pull_request: { number: 7 } }, repository)).toBeNull();
        expect(replyTarget('auto', 'workflow_dispatch', {}, repository)).toBeNull();
    });

    it('reply pr on an issue event is refused', () => {
        expect(() => replyTarget('pr', 'issues', issue, repository)).toThrow(
            new UsageError('reply: pr needs a pull request event, got issues')
        );
        expect(() => replyTarget('issue', 'pull_request', { pull_request: { number: 7 } }, repository)).toThrow(
            new UsageError('reply: issue needs a plain issue event, got pull_request')
        );
        expect(replyTarget('pr', 'pull_request', { pull_request: { number: 7 } }, repository)).toEqual({
            github_pr: 'acme/notes-api#7',
        });
    });

    it('reply none sends no reply', () => {
        expect(replyTarget('none', 'issues', issue, repository)).toBeNull();
    });
});
