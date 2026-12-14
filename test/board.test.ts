import { describe, expect, it } from 'vitest';
import { BoardError, createBoard, describeFailure, type InvokeBody, isNoVerdict } from '../src/board.js';
import { AGENT_ID, BOARD_URL, fakeBoard, fakeClock, json } from './fake-board.js';

const BODY: InvokeBody = {
    input: { a: 1 },
    repo: 'acme/notes-api',
    dedupe_key: 'k',
    reply: { github_issue: 'acme/notes-api#4' },
    source_url: 'https://github.com/acme/notes-api/actions/runs/55/attempts/1',
};
const CREATED = { invocation_id: 'i1', task_id: 't1', url: 'https://board.test/tasks/t1' };

function boardFor(respond: Parameters<typeof fakeBoard>[0]) {
    const { fetch, sent } = fakeBoard(respond);
    const clock = fakeClock();
    return { board: createBoard({ url: BOARD_URL, token: 'agt_x', fetch, clock }), sent, clock };
}

describe('board client', () => {
    it('invoke posts the documented request', async () => {
        const { board, sent } = boardFor(() => json(CREATED, 202));
        await board.invoke(AGENT_ID, BODY);
        expect(sent).toHaveLength(1);
        const [request] = sent;
        expect(request?.method).toBe('POST');
        expect(request?.path).toBe(`/api/agents/${AGENT_ID}/invoke`);
        expect(request?.headers.get('authorization')).toBe('Bearer agt_x');
        expect(request?.headers.get('content-type')).toBe('application/json');
        expect(request?.headers.get('accept')).toBe('application/json');
        expect(request?.headers.has('idempotency-key')).toBe(false);
        expect(request?.body).toEqual(BODY);
        expect(Object.keys(request?.body as object).sort()).toEqual(
            ['dedupe_key', 'input', 'reply', 'repo', 'source_url'].sort()
        );

        await board.invoke('a b', BODY);
        expect(sent[1]?.path).toBe('/api/agents/a%20b/invoke');
    });

    it('202, 200 and a null url all map to the invocation, with replayed and ignored_keys carried', async () => {
        const answers = [
            json({ ...CREATED, ignored_keys: ['pr-title'] }, 202),
            json({ ...CREATED, replayed: true }, 200),
            json({ ...CREATED, url: null }, 202),
        ];
        const { board } = boardFor((_sent, index) => answers[index] as Response);
        expect(await board.invoke(AGENT_ID, BODY)).toEqual({
            invocationId: 'i1',
            taskId: 't1',
            url: 'https://board.test/tasks/t1',
            replayed: false,
            ignoredKeys: ['pr-title'],
        });
        expect(await board.invoke(AGENT_ID, BODY)).toEqual({
            invocationId: 'i1',
            taskId: 't1',
            url: 'https://board.test/tasks/t1',
            replayed: true,
            ignoredKeys: [],
        });
        expect(await board.invoke(AGENT_ID, BODY)).toEqual({
            invocationId: 'i1',
            taskId: 't1',
            url: null,
            replayed: false,
            ignoredKeys: [],
        });
    });

    it('a 503 is retried with the same body and a 422 is not', async () => {
        const retried = boardFor((_sent, index) =>
            index === 0 ? json({}, 503, { 'retry-after': '2' }) : json(CREATED, 202)
        );
        await expect(retried.board.invoke(AGENT_ID, BODY)).resolves.toMatchObject({ invocationId: 'i1' });
        expect(retried.sent).toHaveLength(2);
        expect(retried.sent[1]?.body).toEqual(retried.sent[0]?.body);
        expect(retried.clock.sleeps).toEqual([2000]);

        const refused = boardFor(() => json({ error: 'bad', code: 'INVALID_INPUT' }, 422));
        await expect(refused.board.invoke(AGENT_ID, BODY)).rejects.toBeInstanceOf(BoardError);
        expect(refused.sent).toHaveLength(1);
    });

    it('each refusal maps to an actionable message', () => {
        const messages = [
            [
                new BoardError('E', 401, 'C'),
                'the board rejected the token (401): check the agt_ token and that it belongs to this agent [C]',
            ],
            [new BoardError('E', 403, 'C'), 'the token may not invoke this agent (403) [C]'],
            [new BoardError('E', 404, 'C'), 'agent or invocation not found (404): check board-url and agent [C]'],
            [new BoardError('E', 422, 'C'), 'the board refused the input (422): E [C]'],
            [
                new BoardError('E', 409, 'DEDUPE_KEY_REUSED'),
                'the board refused a changed payload for this dedupe key (409): change dedupe-key or the input [DEDUPE_KEY_REUSED]',
            ],
            [
                new BoardError('The agent is disabled', 409, 'AGENT_DISABLED'),
                'the board refused the invocation (409): The agent is disabled [AGENT_DISABLED]',
            ],
        ] as const;
        for (const [error, message] of messages) expect(describeFailure(error)).toBe(message);
    });

    it('no answer after the retries is reported as unreachable', async () => {
        const { board, sent } = boardFor(() => Promise.reject(new Error('ECONNREFUSED')));
        const error = await board.invoke(AGENT_ID, BODY).catch((caught: unknown) => caught);
        expect(sent).toHaveLength(4);
        expect(error).toBeInstanceOf(BoardError);
        const boardError = error as BoardError;
        expect(boardError.status).toBe(0);
        expect(boardError.message.startsWith('cannot reach https://board.test')).toBe(true);
        expect(boardError.message.endsWith('; the request may have been applied')).toBe(true);
        expect(isNoVerdict(boardError)).toBe(true);
    });

    it('a 2xx that is not the documented shape is MALFORMED_RESPONSE', async () => {
        const { board, sent } = boardFor(() => json({ ok: true }, 202));
        await expect(board.invoke(AGENT_ID, BODY)).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' });
        expect(sent).toHaveLength(1);
    });

    it('the invocation read tolerates extra fields and needs only a status', async () => {
        const answers = [
            json({
                invocation_id: 'i1',
                status: 'succeeded',
                task_id: 't1',
                summary: 'done',
                pr_url: null,
                source: 'github_action',
                created_at: '2026-12-13T10:00:00Z',
            }),
            json({ ok: true }),
        ];
        const { board, sent } = boardFor((_sent, index) => answers[index] as Response);
        expect(await board.getInvocation(AGENT_ID, 'i1')).toEqual({
            status: 'succeeded',
            taskId: 't1',
            summary: 'done',
            prUrl: null,
        });
        expect(sent[0]?.method).toBe('GET');
        expect(sent[0]?.path).toBe(`/api/agents/${AGENT_ID}/invocations/i1`);
        await expect(board.getInvocation(AGENT_ID, 'i1')).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' });
    });
});
