/**
 * @spec-handoff
 * @interface replyQuestion(client: unknown, args: { requestID: string; answers: string[][]; directory: string }): Promise<void>
 * @interface rejectQuestion(client: unknown, args: { requestID: string; directory: string }): Promise<void>
 * @behavior
 *   - Shape guard FIRST, before touching `answers`/`directory`: both functions
 *     check `typeof (client as any)?._client?.post === 'function'`. If false,
 *     reject with `new Error("opencode-telegram-bot: SDK internal client shape
 *     changed, question reply unsupported")` (EXACT message — assert equality,
 *     not substring) and MUST NOT invoke `_client.post`.
 *   - On guard pass, call `client._client.post({ url, path, query, body? })`
 *     mirroring the hand-written internal-escape-hatch pattern used by the
 *     SDK's own generated `postSessionIdPermissionsPermissionId` (there is no
 *     generated typed method for question reply/reject — verified absent from
 *     `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.d.ts` in this install,
 *     @opencode-ai/sdk 1.2.27 — hence the raw `_client.post` escape hatch):
 *       replyQuestion:  post({ url: "/question/{requestID}/reply",
 *                              path: { requestID }, query: { directory },
 *                              body: { answers } })
 *       rejectQuestion: post({ url: "/question/{requestID}/reject",
 *                              path: { requestID }, query: { directory } })
 *                       — NO `body` key (mirrors generated `body?: never`
 *                       endpoints, e.g. `CommandListData` in types.gen.d.ts).
 *     ASSUMPTION (undocumented endpoint — no generated types exist for it):
 *     the `{requestID}` path-param name mirrors the function's own arg name,
 *     by analogy with `permissions/{permissionID}`. Not confirmed against a
 *     real OpenAPI spec — flag to Kou/Taku if the live server disagrees.
 *   - `client._client.post(...)` NEVER rejects on HTTP-level failure by
 *     default (verified in `node_modules/@opencode-ai/sdk/dist/gen/client/
 *     client.gen.js` lines 107-133: no `throwOnError` is passed by this
 *     plugin, so a non-2xx response resolves `{ error, request, response }`,
 *     no `data` key). Both functions MUST check the resolved value for a
 *     defined `.error` and `throw result.error` AS-IS (no wrapping) so the
 *     returned `Promise<void>` rejects. A genuine network-level failure
 *     (`_client.post` itself rejects, e.g. `fetch` throws) must propagate
 *     unmodified — no try/catch swallowing.
 *   - On success, `client._client.post(...)` resolves `{ data, request,
 *     response }` (no `error` key — verified same file). Both functions
 *     discard `data` and resolve `void`.
 * @edge-cases
 *   - `client._client` undefined -> guard rejects, `post` never called.
 *   - `client._client.post` present but not a function (e.g. a string) ->
 *     guard rejects with the exact message, no TypeError from a bad call.
 *   - `_client.post` rejects (network failure) -> same Error propagates
 *     (identity-preserving, `.rejects.toBe`).
 *   - `_client.post` resolves `{ error }` (HTTP failure, real client
 *     contract) -> rejects with that same `error` value (identity-preserving).
 * @see ../../node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.js (line ~851-860,
 *   postSessionIdPermissionsPermissionId — the `_client.post({url, ...})`
 *   pattern this module mirrors for an endpoint absent from generated types)
 * @see ../../node_modules/@opencode-ai/sdk/dist/gen/client/client.gen.js
 *   (lines 62-133 — the `{data}` / `{error}` resolved-value contract; never
 *   throws on HTTP error unless `throwOnError` is passed)
 * @see ../../node_modules/@opencode-ai/sdk/dist/gen/types.gen.d.ts (line 2507,
 *   `PostSessionIdPermissionsPermissionIdData` — sibling endpoint's
 *   `path`/`query`/`body` shape used as the analogy basis above)
 * @see ../index.ts (existing `ctx.client.postSessionIdPermissionsPermissionId`
 *   usage — the officially-typed sibling call this module's raw `_client.post`
 *   escape hatch stands in for)
 */
import { describe, it, expect, vi } from 'vitest';
import { replyQuestion, rejectQuestion } from '../question-client.js';

const GUARD_MESSAGE =
  'opencode-telegram-bot: SDK internal client shape changed, question reply unsupported';

function fakeClientWithPost(postImpl: (options: unknown) => Promise<unknown>) {
  return { _client: { post: vi.fn(postImpl) } };
}

describe('replyQuestion', () => {
  it('posts to the reply endpoint with path/query/body built from args, and resolves on success', async () => {
    const post = vi.fn().mockResolvedValue({
      data: true,
      request: {} as Request,
      response: {} as Response,
    });
    const client = { _client: { post } };

    await expect(
      replyQuestion(client, {
        requestID: 'req-1',
        answers: [['yes'], ['option-b', 'option-c']],
        directory: '/workspace/project',
      })
    ).resolves.toBeUndefined();

    expect(post).toHaveBeenCalledTimes(1);
    const [options] = post.mock.calls[0] as [Record<string, unknown>];
    expect(options['url']).toBe('/question/{requestID}/reply');
    expect(options['path']).toEqual({ requestID: 'req-1' });
    expect(options['query']).toEqual({ directory: '/workspace/project' });
    expect(options['body']).toEqual({
      answers: [['yes'], ['option-b', 'option-c']],
    });
  });

  it('propagates a network-level rejection from _client.post unmodified (same Error, not swallowed or wrapped)', async () => {
    const networkError = new Error('fetch failed: ECONNREFUSED');
    const client = fakeClientWithPost(() => Promise.reject(networkError));

    await expect(
      replyQuestion(client, { requestID: 'req-1', answers: [['a']], directory: '/d' })
    ).rejects.toBe(networkError);
  });

  it('propagates an HTTP-level error (resolved {error} contract, per real client.gen.js) by rejecting with that same error value', async () => {
    const httpError = { message: 'Bad request', data: { requestID: 'unknown' } };
    const client = fakeClientWithPost(() =>
      Promise.resolve({ error: httpError, request: {} as Request, response: {} as Response })
    );

    await expect(
      replyQuestion(client, { requestID: 'req-1', answers: [['a']], directory: '/d' })
    ).rejects.toBe(httpError);
  });

  it('rejects with the exact shape-guard message when client._client is undefined, without calling post', async () => {
    const client = { _client: undefined };

    const err = await replyQuestion(client, {
      requestID: 'req-1',
      answers: [['a']],
      directory: '/d',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(GUARD_MESSAGE);
  });

  it('rejects with the exact shape-guard message when client._client.post is not a function', async () => {
    const client = { _client: { post: 'not-a-function' } };

    const err = await replyQuestion(client, {
      requestID: 'req-1',
      answers: [['a']],
      directory: '/d',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(GUARD_MESSAGE);
  });
});

describe('rejectQuestion', () => {
  it('posts to the reject endpoint with path/query built from args and NO body key, and resolves on success', async () => {
    const post = vi.fn().mockResolvedValue({
      data: true,
      request: {} as Request,
      response: {} as Response,
    });
    const client = { _client: { post } };

    await expect(
      rejectQuestion(client, { requestID: 'req-2', directory: '/workspace/project' })
    ).resolves.toBeUndefined();

    expect(post).toHaveBeenCalledTimes(1);
    const [options] = post.mock.calls[0] as [Record<string, unknown>];
    expect(options['url']).toBe('/question/{requestID}/reject');
    expect(options['path']).toEqual({ requestID: 'req-2' });
    expect(options['query']).toEqual({ directory: '/workspace/project' });
    expect(options).not.toHaveProperty('body');
  });

  it('propagates a network-level rejection from _client.post unmodified (same Error, not swallowed or wrapped)', async () => {
    const networkError = new Error('fetch failed: ECONNREFUSED');
    const client = fakeClientWithPost(() => Promise.reject(networkError));

    await expect(
      rejectQuestion(client, { requestID: 'req-2', directory: '/d' })
    ).rejects.toBe(networkError);
  });

  it('propagates an HTTP-level error (resolved {error} contract, per real client.gen.js) by rejecting with that same error value', async () => {
    const httpError = { message: 'Not found', data: { requestID: 'unknown' } };
    const client = fakeClientWithPost(() =>
      Promise.resolve({ error: httpError, request: {} as Request, response: {} as Response })
    );

    await expect(
      rejectQuestion(client, { requestID: 'req-2', directory: '/d' })
    ).rejects.toBe(httpError);
  });

  it('rejects with the exact shape-guard message when client._client is undefined, without calling post', async () => {
    const client = { _client: undefined };

    const err = await rejectQuestion(client, { requestID: 'req-2', directory: '/d' }).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(GUARD_MESSAGE);
  });

  it('rejects with the exact shape-guard message when client._client.post is not a function', async () => {
    const client = { _client: { post: 42 } };

    const err = await rejectQuestion(client, { requestID: 'req-2', directory: '/d' }).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(GUARD_MESSAGE);
  });
});
