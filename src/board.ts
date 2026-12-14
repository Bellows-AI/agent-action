export const NO_RESPONSE_STATUS = 0;
export const MALFORMED_RESPONSE_CODE = 'MALFORMED_RESPONSE';
const MAX_RETRIES = 3;
const BACKOFF_START_MS = 250;
const BACKOFF_MAX_MS = 5000;
const ATTEMPT_TIMEOUT_MS = 30_000;
const RETRYABLE = [408, 429, 502, 503, 504];
const RETRY_AFTER_STATUSES = [429, 503];
const PREVIEW_CHARS = 200;
const USER_AGENT = 'bellows-agent-action';

export interface InvokeBody {
    input: Record<string, unknown>;
    repo?: string;
    base_branch?: string;
    dedupe_key: string;
    reply?: Record<string, string>;
    source_url?: string;
}
export interface Invoked {
    invocationId: string;
    taskId: string;
    url: string | null;
    replayed: boolean;
    ignoredKeys: string[];
}
export interface Invocation {
    status: string;
    taskId: string | null;
    summary: string;
    prUrl: string | null;
}
export interface Board {
    invoke(agent: string, body: InvokeBody): Promise<Invoked>;
    getInvocation(agent: string, invocationId: string, signal?: AbortSignal): Promise<Invocation>;
}

export interface Clock {
    now(): number;
    /** Resolves after `ms` or as soon as `signal` aborts; never rejects. */
    sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
    now: () => Date.now(),
    sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            const done = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            signal?.addEventListener('abort', done);
        }),
};

/** An answer the board gave (status and code) or did not give (status 0). */
export class BoardError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: string | null
    ) {
        super(message);
        this.name = 'BoardError';
    }
}

/** No answer, or a retryable or 5xx status with no board error code: the caller asks again, never reports failure. */
export function isNoVerdict(error: BoardError): boolean {
    if (error.status === NO_RESPONSE_STATUS) return true;
    if (error.code !== null) return false;
    return RETRYABLE.includes(error.status) || error.status >= 500;
}

export function describeFailure(error: BoardError): string {
    const tag = error.code ? ` [${error.code}]` : '';
    switch (error.status) {
        case 401:
            return `the board rejected the token (401): check the agt_ token and that it belongs to this agent${tag}`;
        case 403:
            return `the token may not invoke this agent (403)${tag}`;
        case 404:
            return `agent or invocation not found (404): check board-url and agent${tag}`;
        case 409:
            return error.code === 'DEDUPE_KEY_REUSED'
                ? `the board refused a changed payload for this dedupe key (409): change dedupe-key or the input${tag}`
                : `the board refused the invocation (409): ${error.message}${tag}`;
        case 400:
        case 422:
            return `the board refused the input (${error.status}): ${error.message}${tag}`;
        default:
            return `${error.message}${error.status === NO_RESPONSE_STATUS ? '' : ` (${error.status})`}${tag}`;
    }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/** The board's refusal envelope is { error, code }; other bodies keep the status line, with a preview unless HTML. */
function refusalFrom(path: string, status: number, contentType: string, text: string): BoardError {
    const line = `${path} answered ${status}`;
    const parsed = parseJson(text);
    if (isRecord(parsed) && typeof parsed.error === 'string') {
        return new BoardError(parsed.error, status, typeof parsed.code === 'string' ? parsed.code : null);
    }
    const code = isRecord(parsed) && typeof parsed.code === 'string' ? parsed.code : null;
    const html = contentType.includes('html') || /^\s*</.test(text);
    const preview = text.trim().slice(0, PREVIEW_CHARS);
    return new BoardError(html || preview === '' || parsed !== undefined ? line : `${line}: ${preview}`, status, code);
}

function retryAfterMs(value: string | null): number | null {
    if (value === null) return null;
    const seconds = Number(value);
    if (value.trim() !== '' && Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

const malformed = (what: string, status: number): BoardError =>
    new BoardError(`the board answered ${status} ${what}`, status, MALFORMED_RESPONSE_CODE);

/** The Retry-After header of the response a refusal came from. */
const retryAfterOf = new WeakMap<BoardError, string>();

export function createBoard(options: {
    url: string;
    token: string;
    fetch: typeof globalThis.fetch;
    clock: Clock;
    signal?: AbortSignal;
}): Board {
    const { url, token, clock } = options;

    async function attempt(
        method: string,
        path: string,
        body: string | undefined,
        signal: AbortSignal | undefined
    ): Promise<{ status: number; payload: unknown }> {
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), ATTEMPT_TIMEOUT_MS);
        const signals = [timeout.signal, options.signal, signal].filter((s): s is AbortSignal => s !== undefined);
        let response: Response;
        let text: string;
        try {
            response = await options.fetch(`${url}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                    accept: 'application/json',
                    'user-agent': USER_AGENT,
                },
                ...(body === undefined ? {} : { body }),
                signal: AbortSignal.any(signals),
            });
            text = await response.text();
        } catch (error) {
            const reason = timeout.signal.aborted ? 'timed out' : (error as Error).message;
            throw new BoardError(
                `cannot reach ${url}: ${reason}; the request may have been applied`,
                NO_RESPONSE_STATUS,
                null
            );
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok) {
            const refusal = refusalFrom(path, response.status, response.headers.get('content-type') ?? '', text);
            const advice = response.headers.get('retry-after');
            if (advice !== null) retryAfterOf.set(refusal, advice);
            throw refusal;
        }
        return { status: response.status, payload: parseJson(text) };
    }

    /** Every request is retried for a lost answer or a retryable status; the invoke is safe because it carries dedupe_key. */
    async function request(method: string, path: string, body?: unknown, signal?: AbortSignal) {
        const encoded = body === undefined ? undefined : JSON.stringify(body);
        for (let tries = 0; ; tries++) {
            try {
                return await attempt(method, path, encoded, signal);
            } catch (error) {
                const retryable =
                    error instanceof BoardError &&
                    (error.status === NO_RESPONSE_STATUS || RETRYABLE.includes(error.status));
                const stop = AbortSignal.any([options.signal, signal].filter((s): s is AbortSignal => s !== undefined));
                const stopped = stop.aborted;
                if (!retryable || stopped || tries >= MAX_RETRIES) throw error;
                const advised = RETRY_AFTER_STATUSES.includes((error as BoardError).status)
                    ? retryAfterMs(retryAfterOf.get(error as BoardError) ?? null)
                    : null;
                await clock.sleep(advised ?? Math.min(BACKOFF_START_MS * 2 ** tries, BACKOFF_MAX_MS), stop);
                if (stop.aborted) throw error;
            }
        }
    }

    return {
        async invoke(agent, body) {
            const { status, payload } = await request('POST', `/api/agents/${encodeURIComponent(agent)}/invoke`, body);
            if (
                !isRecord(payload) ||
                typeof payload.invocation_id !== 'string' ||
                typeof payload.task_id !== 'string'
            ) {
                throw malformed('without an invocation_id and a task_id', status);
            }
            if (payload.url !== undefined && payload.url !== null && typeof payload.url !== 'string') {
                throw malformed('with a url that is not a string', status);
            }
            return {
                invocationId: payload.invocation_id,
                taskId: payload.task_id,
                url: payload.url ?? null,
                replayed: status === 200 || payload.replayed === true,
                ignoredKeys: Array.isArray(payload.ignored_keys)
                    ? payload.ignored_keys.filter((key): key is string => typeof key === 'string')
                    : [],
            };
        },
        async getInvocation(agent, invocationId, signal) {
            const path = `/api/agents/${encodeURIComponent(agent)}/invocations/${encodeURIComponent(invocationId)}`;
            const { status, payload } = await request('GET', path, undefined, signal);
            if (!isRecord(payload) || typeof payload.status !== 'string') {
                throw malformed('without a status', status);
            }
            return {
                status: payload.status,
                taskId: typeof payload.task_id === 'string' ? payload.task_id : null,
                summary: typeof payload.summary === 'string' ? payload.summary : '',
                prUrl: typeof payload.pr_url === 'string' ? payload.pr_url : null,
            };
        },
    };
}
