import { describe, expect, it } from 'vitest';
import { type Clock, realClock } from '../src/board.js';
import { annotation } from '../src/github-io.js';
import type { Env } from '../src/inputs.js';
import { run } from '../src/run.js';
import { AGENT_ID, BOARD_URL, fakeBoard, fakeClock, json, type Sent } from './fake-board.js';

type Respond = (sent: Sent, index: number) => Response | Promise<Response>;

const TASK_URL = 'https://board.test/tasks/t1';
const created = (extra: Record<string, unknown> = {}) =>
    json({ invocation_id: 'i1', task_id: 't1', url: TASK_URL, ...extra }, 202);
const running = () => json({ status: 'running' });
const settled = (status: string, summary = '') => json({ status, task_id: 't1', summary, pr_url: null });

/** The invoke answers 202, then each poll answers with the next entry (the last one repeats). */
const script =
    (...polls: Array<() => Response | Promise<Response>>): Respond =>
    (_sent, index) =>
        index === 0 ? created() : (polls[Math.min(index - 1, polls.length - 1)] as () => Response)();

const baseEnv: Env = {
    'INPUT_BOARD-URL': BOARD_URL,
    INPUT_AGENT: AGENT_ID,
    INPUT_TOKEN: 'agt_secret',
    INPUT_WAIT: 'true',
    GITHUB_REPOSITORY: 'acme/notes-api',
    GITHUB_WORKFLOW: 'Agent',
    GITHUB_JOB: 'review',
    GITHUB_RUN_ID: '55',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_EVENT_PATH: 'event.json',
    GITHUB_OUTPUT: 'out',
    GITHUB_STEP_SUMMARY: 'summary',
};

async function runWith(options: { env?: Env; respond: Respond; signal?: AbortSignal; clock?: Clock }) {
    const { fetch, sent } = fakeBoard(options.respond);
    const clock = options.clock ?? fakeClock();
    const lines: string[] = [];
    const files = new Map<string, string>();
    const code = await run({
        env: { ...baseEnv, ...options.env },
        fetch,
        clock,
        readFile: (path) => (path === 'event.json' ? '{}' : ''),
        appendFile: (path, text) => void files.set(path, (files.get(path) ?? '') + text),
        write: (line) => void lines.push(line),
        signal: options.signal ?? new AbortController().signal,
        delimiter: 'D',
    });
    return { code, lines, files, sent, clock };
}

const block = (name: string, value: string) => `${name}<<D\n${value}\nD\n`;

describe('wait', () => {
    it('wait polls until succeeded and sets status, summary and exit 0', async () => {
        const result = await runWith({
            respond: script(running, running, () => settled('succeeded', 'done')),
        });
        expect(result.code).toBe(0);
        const out = result.files.get('out');
        expect(out).toContain(block('invocation-id', 'i1'));
        expect(out).toContain(block('task-id', 't1'));
        expect(out).toContain(block('task-url', TASK_URL));
        expect(out).toContain(block('status', 'succeeded'));
        expect(out).toContain(block('summary', 'done'));
        expect((result.clock as ReturnType<typeof fakeClock>).sleeps).toEqual([10000, 10000]);
    });

    it('a failed task exits 1 and still sets the outputs', async () => {
        const result = await runWith({ respond: script(() => settled('failed', 'tests red')) });
        expect(result.code).toBe(1);
        expect(result.lines.filter((line) => line.startsWith('::error::'))).toEqual([
            '::error::the agent task ended failed: tests red',
        ]);
        expect(result.files.get('out')).toContain(block('status', 'failed'));
    });

    it('fail-on without blocked lets a blocked task exit 0', async () => {
        const result = await runWith({
            env: { 'INPUT_FAIL-ON': 'failed' },
            respond: script(() => settled('blocked')),
        });
        expect(result.code).toBe(0);
        expect(result.files.get('out')).toContain(block('status', 'blocked'));
    });

    it('a task still running at the deadline ends as timeout with exit 1', async () => {
        const result = await runWith({ env: { INPUT_TIMEOUT: '25' }, respond: script(running) });
        expect(result.code).toBe(1);
        expect((result.clock as ReturnType<typeof fakeClock>).sleeps).toEqual([10000, 10000, 5000]);
        expect(result.sent.filter((sent) => sent.method === 'GET')).toHaveLength(4);
        expect(result.files.get('out')).toContain(block('status', 'timeout'));
        expect(result.lines.filter((line) => line.startsWith('::error::'))).toEqual([
            '::error::the agent task did not settle within 25s; it keeps running on the board',
        ]);
    });

    it('polls with no answer, a malformed answer or a 5xx are asked again until the board is back', async () => {
        const down = () => Promise.reject(new Error('ECONNREFUSED'));
        const result = await runWith({
            respond: script(
                running,
                down,
                down,
                down,
                down,
                () => new Response('<html>', { status: 200 }),
                () => json({ error: 'boom', code: 'INTERNAL' }, 500),
                running,
                () => settled('succeeded', 'done')
            ),
        });
        expect(result.code).toBe(0);
        expect(result.files.get('out')).toContain(block('status', 'succeeded'));
        const warnings = result.lines.filter((line) =>
            line.startsWith('::warning::the board gave no answer; asking again')
        );
        expect(warnings).toHaveLength(3);
        expect(result.lines.some((line) => line.startsWith('::error::'))).toBe(false);
    });

    it('a 404 on a poll ends the wait at once', async () => {
        const result = await runWith({
            respond: script(() => json({ error: 'gone', code: 'NOT_FOUND' }, 404)),
        });
        expect(result.code).toBe(1);
        expect(result.sent.filter((sent) => sent.method === 'GET')).toHaveLength(1);
        const errors = result.lines.filter((line) => line.startsWith('::error::'));
        expect(errors).toHaveLength(1);
        expect(errors[0]?.startsWith('::error::agent or invocation not found (404)')).toBe(true);
    });

    it('an unanswered poll with an uncoded 4xx from a proxy is asked again', async () => {
        const result = await runWith({
            respond: script(
                () => new Response('<html>not found</html>', { status: 404 }),
                () => settled('succeeded', 'done')
            ),
        });
        expect(result.code).toBe(0);
        expect(
            result.lines.filter((line) => line.startsWith('::warning::the board gave no answer; asking again'))
        ).toHaveLength(1);
        expect(result.files.get('out')).toContain(block('status', 'succeeded'));
    });

    it('repo, base-branch and matrix reach the invoke body', async () => {
        const result = await runWith({
            env: {
                INPUT_WAIT: 'false',
                INPUT_REPO: 'acme/notes-api',
                'INPUT_BASE-BRANCH': 'main',
                INPUT_MATRIX: '{"os":"linux"}',
            },
            respond: script(running),
        });
        const body = result.sent[0]?.body as { dedupe_key: string };
        expect(body).toMatchObject({ repo: 'acme/notes-api', base_branch: 'main' });
        expect(body.dedupe_key).toMatch(/^acme\/notes-api\/Agent\/review\/55\/1\/[0-9a-f]{12}$/);
    });

    it('wait false sets invoked and never polls', async () => {
        const result = await runWith({ env: { INPUT_WAIT: 'false' }, respond: script(running) });
        expect(result.code).toBe(0);
        expect(result.sent).toHaveLength(1);
        expect(result.sent[0]?.body).toMatchObject({
            source_url: 'https://github.com/acme/notes-api/actions/runs/55/attempts/1',
        });
        expect(result.files.get('out')).toContain(block('status', 'invoked'));
        expect(result.files.get('out')).toContain(block('summary', ''));
    });

    it('an interrupt ends the wait as interrupted without another request', async () => {
        const controller = new AbortController();
        const base = fakeClock();
        const clock: Clock = {
            now: base.now,
            async sleep(ms) {
                await base.sleep(ms);
                controller.abort();
            },
        };
        const result = await runWith({ respond: script(running), signal: controller.signal, clock });
        expect(result.code).toBe(1);
        expect(result.sent).toHaveLength(2);
        expect(result.files.get('out')).toContain(block('status', 'interrupted'));
        expect(result.lines).toContain('::error::interrupted; the agent task keeps running on the board');
    });

    it('a poll that outlives the deadline ends the wait as timeout', async () => {
        const started = Date.now();
        const result = await runWith({
            env: { INPUT_TIMEOUT: '1' },
            clock: realClock,
            respond: (sent, index) =>
                index === 0
                    ? created()
                    : new Promise<Response>((_, reject) =>
                          sent.signal?.addEventListener('abort', () => reject(new Error('aborted')))
                      ),
        });
        expect(result.code).toBe(1);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(result.files.get('out')).toContain(block('status', 'timeout'));
        expect(result.lines).toContain(
            '::error::the agent task did not settle within 1s; it keeps running on the board'
        );
    });

    it('a retry pause never outlives the deadline and no request follows it', async () => {
        const started = Date.now();
        const result = await runWith({
            env: { INPUT_TIMEOUT: '1' },
            clock: realClock,
            respond: (_sent, index) => (index === 0 ? created() : json({}, 503, { 'retry-after': '30' })),
        });
        expect(result.code).toBe(1);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(result.files.get('out')).toContain(block('status', 'timeout'));
        expect(result.sent.filter((sent) => sent.method === 'GET')).toHaveLength(1);
    });

    it('ignored input keys are reported as a notice', async () => {
        const result = await runWith({
            env: { INPUT_WAIT: 'false' },
            respond: () => created({ ignored_keys: ['pr-title', 'extra'] }),
        });
        expect(result.code).toBe(0);
        expect(result.lines).toContain(
            '::notice::the agent does not declare these input keys, the board ignored them: pr-title, extra'
        );
    });
});

describe('secrecy', () => {
    it('the token is masked before anything else is printed', async () => {
        const result = await runWith({ env: { INPUT_WAIT: 'false' }, respond: script(running) });
        expect(result.lines[0]).toBe('::add-mask::agt_secret');
    });

    it('the token never appears in the output, annotations or summary even when the board echoes it', async () => {
        const result = await runWith({
            respond: () => json({ error: 'bad token agt_secret supplied', code: 'INVALID_INPUT' }, 422),
        });
        expect(result.code).toBe(1);
        const printed = result.lines.slice(1).join('\n');
        expect(printed).not.toContain('agt_secret');
        expect(printed).toContain('***');
        for (const text of result.files.values()) expect(text).not.toContain('agt_secret');

        const echoed = await runWith({ respond: script(() => settled('failed', 'saw agt_secret in the log')) });
        expect(echoed.lines.slice(1).join('\n')).not.toContain('agt_secret');
        for (const text of echoed.files.values()) expect(text).not.toContain('agt_secret');
    });

    it('pull_request_target gets a warning', async () => {
        const result = await runWith({
            env: { GITHUB_EVENT_NAME: 'pull_request_target', INPUT_WAIT: 'false' },
            respond: script(running),
        });
        expect(result.code).toBe(0);
        expect(result.lines).toContain(
            '::warning::pull_request_target runs with secrets: never check out or run code from the pull request head in the same job'
        );
    });

    it('a usage error prints one error annotation, sets no output and exits 1', async () => {
        const result = await runWith({ env: { INPUT_TOKEN: '' }, respond: script(running) });
        expect(result.code).toBe(1);
        expect(result.lines).toEqual([
            '::error::token is empty; secrets are not passed to workflows triggered by pull requests from forks',
        ]);
        expect(result.files.size).toBe(0);
        expect(result.sent).toHaveLength(0);
    });
});

describe('github file commands', () => {
    it('outputs are written as delimited blocks so a multi-line summary survives', async () => {
        const result = await runWith({ respond: script(() => settled('succeeded', 'line1\nline2')) });
        expect(result.files.get('out')).toContain('summary<<D\nline1\nline2\nD\n');
        const summary = result.files.get('summary') ?? '';
        expect(summary).toContain('succeeded');
        expect(summary).toContain(TASK_URL);
        expect(summary).toContain('line1\nline2');
    });

    it('annotation text escapes percent, carriage return and newline', () => {
        expect(annotation('error', '50% done\r\nnext')).toBe('::error::50%25 done%0D%0Anext');
    });
});
