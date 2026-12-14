export const BOARD_URL = 'https://board.test';
export const AGENT_ID = '11111111-1111-4111-8111-111111111111';

export interface Sent {
    method: string;
    path: string;
    headers: Headers;
    body: unknown;
    signal: AbortSignal | null;
}

export const json = (payload: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A board answering each request with `respond`; `sent` records what arrived. A rejecting `respond` is a dead board. */
export function fakeBoard(respond: (sent: Sent, index: number) => Response | Promise<Response>) {
    const sent: Sent[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const entry: Sent = {
            method: init?.method ?? 'GET',
            path: String(url).replace(BOARD_URL, ''),
            headers: new Headers(init?.headers),
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
            signal: init?.signal ?? null,
        };
        sent.push(entry);
        return respond(entry, sent.length - 1);
    }) as typeof globalThis.fetch;
    return { fetch, sent };
}

/** A clock whose sleep advances time and records the pause, so no test spends real time. */
export function fakeClock(start = 0) {
    let now = start;
    const sleeps: number[] = [];
    return {
        now: () => now,
        sleeps,
        async sleep(ms: number) {
            sleeps.push(ms);
            now += ms;
        },
    };
}
