/**
 * Raw `_client.post` escape hatch for the `/question/{requestID}/reply` and
 * `/question/{requestID}/reject` endpoints, which have no generated typed
 * method in the installed `@opencode-ai/sdk` (verified absent from
 * `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.d.ts`). Mirrors the
 * `path`/`query`/`body` option shape used internally by the SDK's own
 * generated `postSessionIdPermissionsPermissionId` (see
 * `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.js`).
 *
 * `_client.post` never throws on HTTP-level failure (no `throwOnError` is
 * passed here) — a non-2xx response resolves `{ error, request, response }`
 * instead of rejecting. Both functions below explicitly check for a resolved
 * `.error` and re-throw it so the returned `Promise<void>` rejects as callers
 * expect.
 */

const GUARD_MESSAGE =
  'opencode-telegram-bot: SDK internal client shape changed, question reply unsupported';

interface PostResult {
  error?: unknown;
}

function assertClientShape(client: unknown): { post: (options: unknown) => Promise<PostResult> } {
  const post = (client as { _client?: { post?: unknown } } | undefined)?._client?.post;
  if (typeof post !== 'function') {
    throw new Error(GUARD_MESSAGE);
  }
  return { post: post as (options: unknown) => Promise<PostResult> };
}

export async function replyQuestion(
  client: unknown,
  args: { requestID: string; answers: string[][]; directory: string }
): Promise<void> {
  const { post } = assertClientShape(client);

  const result = await post({
    url: '/question/{requestID}/reply',
    path: { requestID: args.requestID },
    query: { directory: args.directory },
    body: { answers: args.answers },
  });

  if (result.error) {
    throw result.error;
  }
}

export async function rejectQuestion(
  client: unknown,
  args: { requestID: string; directory: string }
): Promise<void> {
  const { post } = assertClientShape(client);

  const result = await post({
    url: '/question/{requestID}/reject',
    path: { requestID: args.requestID },
    query: { directory: args.directory },
  });

  if (result.error) {
    throw result.error;
  }
}
