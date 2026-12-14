import {
    type Board,
    BoardError,
    type Clock,
    createBoard,
    describeFailure,
    isNoVerdict,
    MALFORMED_RESPONSE_CODE,
} from './board.js';
import { defaultInput, mergeInput, replyTarget, sourceUrl } from './event.js';
import { annotation, type Level, maskLine, outputBlock } from './github-io.js';
import { defaultDedupeKey, type Env, readInputs, UsageError } from './inputs.js';

export const POLL_INTERVAL_MS = 10_000;
/** The board's settled invocation statuses; any other status keeps the wait going. */
const TERMINAL = new Set(['succeeded', 'failed', 'blocked', 'question', 'canceled']);
const STATUS_INVOKED = 'invoked';
const STATUS_TIMEOUT = 'timeout';
const STATUS_INTERRUPTED = 'interrupted';
const MASK = '***';
const PULL_REQUEST_TARGET_WARNING =
    'pull_request_target runs with secrets: never check out or run code from the pull request head in the same job';

export interface RunDeps {
    env: Env;
    fetch: typeof globalThis.fetch;
    clock: Clock;
    readFile(path: string): string;
    appendFile(path: string, text: string): void;
    write(line: string): void;
    signal: AbortSignal;
    delimiter?: string;
}

/** No verdict: no answer, a malformed answer, a 5xx or a 4xx with no board error code. Only a coded 4xx refusal is a verdict. */
const inconclusive = (error: unknown): error is BoardError =>
    error instanceof BoardError &&
    (isNoVerdict(error) ||
        error.code === MALFORMED_RESPONSE_CODE ||
        error.status >= 500 ||
        (error.status >= 400 && error.code === null));

async function waitFor(
    board: Board,
    agent: string,
    id: string,
    o: { timeoutSeconds: number; clock: Clock; signal: AbortSignal; warn(message: string): void }
) {
    const deadline = o.clock.now() + o.timeoutSeconds * 1000;
    let last = { status: 'queued', summary: '' };
    for (;;) {
        if (o.signal.aborted) return { ...last, status: STATUS_INTERRUPTED };
        const remaining = deadline - o.clock.now();
        const cutoff = new AbortController();
        const timer = setTimeout(() => cutoff.abort(), Math.max(1, remaining));
        try {
            const invocation = await board.getInvocation(agent, id, cutoff.signal);
            last = { status: invocation.status, summary: invocation.summary };
            if (TERMINAL.has(invocation.status)) return last;
        } catch (error) {
            if (o.signal.aborted) return { ...last, status: STATUS_INTERRUPTED };
            if (cutoff.signal.aborted) return { ...last, status: STATUS_TIMEOUT };
            if (!inconclusive(error)) throw error;
            o.warn(`the board gave no answer; asking again: ${error.message}`);
        } finally {
            clearTimeout(timer);
        }
        const left = deadline - o.clock.now();
        if (left <= 0) return { ...last, status: STATUS_TIMEOUT };
        await o.clock.sleep(Math.min(POLL_INTERVAL_MS, left), o.signal);
    }
}

/** Runs the Action and returns the exit code; never throws. */
export async function run(deps: RunDeps): Promise<number> {
    const { env } = deps;
    const token = (env.INPUT_TOKEN ?? '').trim();
    const scrub = (text: string): string => (token === '' ? text : text.split(token).join(MASK));
    const print = (level: Level, message: string): void => deps.write(annotation(level, scrub(message)));
    const append = (path: string | undefined, text: string): void => {
        if (path) deps.appendFile(path, scrub(text));
    };
    const output = (name: string, value: string): void =>
        append(env.GITHUB_OUTPUT, outputBlock(name, value, deps.delimiter));

    try {
        if (token !== '') deps.write(maskLine(token));
        if (env.GITHUB_EVENT_NAME === 'pull_request_target') print('warning', PULL_REQUEST_TARGET_WARNING);
        const inputs = readInputs(env);
        const eventName = env.GITHUB_EVENT_NAME ?? '';
        const payload = env.GITHUB_EVENT_PATH
            ? (JSON.parse(deps.readFile(env.GITHUB_EVENT_PATH)) as Record<string, unknown>)
            : {};

        const reply = replyTarget(inputs.reply, eventName, payload, env.GITHUB_REPOSITORY ?? '');
        const source = sourceUrl(env);
        const board = createBoard({
            url: inputs.boardUrl,
            token,
            fetch: deps.fetch,
            clock: deps.clock,
            signal: deps.signal,
        });
        const invoked = await board.invoke(inputs.agent, {
            input: mergeInput(defaultInput(eventName, payload, env), inputs.input),
            dedupe_key: inputs.dedupeKey ?? defaultDedupeKey(env, inputs.matrix),
            ...(inputs.repo ? { repo: inputs.repo } : {}),
            ...(inputs.baseBranch ? { base_branch: inputs.baseBranch } : {}),
            ...(reply ? { reply } : {}),
            ...(source ? { source_url: source } : {}),
        });
        print(
            'notice',
            `invoked ${invoked.invocationId} (task ${invoked.taskId}${invoked.replayed ? ', replayed' : ''})`
        );
        output('invocation-id', invoked.invocationId);
        output('task-id', invoked.taskId);
        output('task-url', invoked.url ?? '');
        if (invoked.ignoredKeys.length > 0) {
            print(
                'notice',
                `the agent does not declare these input keys, the board ignored them: ${invoked.ignoredKeys.join(', ')}`
            );
        }

        if (!inputs.wait) {
            output('status', STATUS_INVOKED);
            output('summary', '');
            return 0;
        }

        const { status, summary } = await waitFor(board, inputs.agent, invoked.invocationId, {
            timeoutSeconds: inputs.timeoutSeconds,
            clock: deps.clock,
            signal: deps.signal,
            warn: (message) => print('warning', message),
        });
        output('status', status);
        output('summary', summary);
        append(
            env.GITHUB_STEP_SUMMARY,
            `### Bellows agent\n\n- status: ${status}\n${invoked.url ? `- task: ${invoked.url}\n` : ''}\n${summary}\n`
        );
        const failing = inputs.failOn.has(status) || status === STATUS_TIMEOUT || status === STATUS_INTERRUPTED;
        const level: Level = failing ? 'error' : 'notice';
        if (status === STATUS_TIMEOUT) {
            print(
                level,
                `the agent task did not settle within ${inputs.timeoutSeconds}s; it keeps running on the board`
            );
        } else if (status === STATUS_INTERRUPTED) {
            print(level, 'interrupted; the agent task keeps running on the board');
        } else {
            print(level, `the agent task ended ${status}${summary ? `: ${summary}` : ''}`);
        }
        return failing ? 1 : 0;
    } catch (error) {
        if (error instanceof BoardError) print('error', describeFailure(error));
        else if (error instanceof UsageError) print('error', error.message);
        else print('error', `unexpected: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
    }
}
