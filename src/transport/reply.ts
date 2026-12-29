// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 §1b, addition 1 and 4; ruling adcc0f46): a REST answer leaves only after its save.
 *
 * - THE STORE. `requestStore` opens one request store per response, `{ transport: "http", sourceIp }` (never
 *   pureLoopback), and runs the rest of the chain INSIDE it (`requestContext.run(store, next)`), so the commit
 *   accounting marks that very object. It is kept for the response: reply / replyRaw / replySealed wait on the KEPT
 *   store, never on whatever store is current when they run. The response's close (before it finished) is the wait's
 *   cancel signal: a cancelled wait writes nothing.
 * - THE ANSWERS. reply (JSON), replyRaw (a body of the route's own type, or none: the snapshot's 200 and 304, the door's
 *   unsealed refusals) and replySealed (the owner door: sealed, or the connection is cut) first wait for the save. A
 *   save that is not confirmed answers 503 SAVE_NOT_CONFIRMED (sealed on the door), with NO Retry-After: that header
 *   stands only beside "nothing was stored", and this operation MAY have taken effect.
 * - NO STORE at a reply (a route outside the store's mounts) counts as touched: it waits, and logs one line
 *   (answerAfterSave).
 * - THE LINE. On the response's close, an answer that went out (headers sent) from a store that touched, NOT through
 *   reply*, and not one of the fixed 500s (which mark themselves with markFixedAnswer), logs one error line per method
 *   and route pattern per process: "[durable] <METHOD> <route>: a statement ran in a request whose answer did not wait
 *   for its save". It names what was seen at close (a statement ran), not that it ran before the answer. The route is
 *   the route's own pattern, or "(no route)", never the caller's path.
 */
import type { NextFunction, Request, Response } from "express";
import { answerAfterSave, saveNotConfirmedBody, SaveNotConfirmedError } from "../answer-after-save.js";
import { log } from "../logger.js";
import { internalErrorMessage } from "../public-error.js";
import { requestContext, type RequestContext } from "../request-context.js";

interface Kept {
  store: RequestContext;
  signal: AbortSignal;
  /** The answer was sent by reply / replyRaw / replySealed. */
  answered: boolean;
  /** A fixed 500 (it can follow a statement; it claims nothing) marked itself. */
  exempt: boolean;
}
const kept = new WeakMap<Response, Kept>();
const reported = new Set<string>();

/** The route's own pattern, never the caller's text. */
function routeOf(req: Request): string {
  const p = (req as Request & { route?: { path?: unknown } }).route?.path;
  return typeof p === "string" ? p : "(no route)";
}
const whereOf = (res: Response): string => (res.req ? `${res.req.method} ${routeOf(res.req)}` : "(no request)");

/** The per-response request store (mount it where its routes answer through reply*). */
export function requestStore(sourceIpOf: (req: Request) => string | null | undefined) {
  return function requestStoreMiddleware(req: Request, res: Response, next: NextFunction): void {
    const sourceIp = sourceIpOf(req) ?? undefined;
    const store: RequestContext = { transport: "http", ...(sourceIp !== undefined ? { sourceIp } : {}) };
    const ac = new AbortController();
    const k: Kept = { store, signal: ac.signal, answered: false, exempt: false };
    kept.set(res, k);
    res.on("close", () => {
      if (!res.writableFinished) ac.abort();
      if (res.headersSent && store.touched === true && !k.answered && !k.exempt) {
        const key = `${req.method} ${routeOf(req)}`;
        if (!reported.has(key)) {
          reported.add(key);
          log.error(`[durable] ${key}: a statement ran in a request whose answer did not wait for its save`);
        }
      }
    });
    requestContext.run(store, next);
  };
}

/**
 * Ruling 7c99584c B1: a signal aborted once `res` closed before it finished (the caller is gone), for a request input
 * (`answerGone`). Already closed: aborted now.
 */
export function answerGoneSignal(res: Response): AbortSignal {
  const ac = new AbortController();
  if (res.destroyed && !res.writableFinished) ac.abort();
  else
    res.once("close", () => {
      if (!res.writableFinished) ac.abort();
    });
  return ac.signal;
}

/** A fixed 500 marks itself: it can follow a statement, and it claims nothing (sendFixedInternalError, cutStartedReply, the last error handler). */
export function markFixedAnswer(res: Response): void {
  const k = kept.get(res);
  if (k) k.exempt = true;
}

const gone = (res: Response): boolean => res.writableEnded || res.destroyed;

/** Wait for this response's save: "ok", "gone" (cancelled, or the response already closed), or the refusal. */
async function saved(res: Response, k: Kept | undefined): Promise<"ok" | "gone" | SaveNotConfirmedError> {
  try {
    await answerAfterSave(k?.store, { where: whereOf(res), signal: k?.signal });
  } catch (e) {
    if (!(e instanceof SaveNotConfirmedError)) throw e;
    return e.code === "cancelled" || gone(res) ? "gone" : e;
  }
  return gone(res) ? "gone" : "ok";
}

function sendNotConfirmed(res: Response, e: SaveNotConfirmedError): void {
  res.removeHeader("Retry-After");
  res.status(503).json(saveNotConfirmedBody(e));
}

/**
 * Ruling ff85f056 point 12: a route's own effect that no refusal can take back (focus-terminal's window raise) waits for
 * this response's save BEFORE it runs. true: the save is confirmed; run the effect, then answer with reply(). false:
 * run nothing; the refusal (503 SAVE_NOT_CONFIRMED) is already answered, or the caller is gone.
 * Ruling fd9c222c A: once confirmed, everything this request ran so far is saved, so its store is marked untouched. The
 * reply() after the effect then waits only for a statement the route runs AFTER this point; a commit by another
 * process during the effect no longer turns a done effect into a 503. A caller who has gone still gets nothing.
 */
export async function savedBeforeEffect(res: Response): Promise<boolean> {
  const k = kept.get(res);
  const v = await saved(res, k);
  if (v === "ok") {
    if (k) k.store.touched = false;
    return true;
  }
  if (v !== "gone") {
    if (k) k.answered = true;
    sendNotConfirmed(res, v);
  }
  return false;
}

/** A JSON answer, after the save. */
export async function reply(res: Response, status: number, body: unknown): Promise<void> {
  const k = kept.get(res);
  const v = await saved(res, k);
  if (v === "gone") return;
  if (k) k.answered = true;
  if (v !== "ok") return sendNotConfirmed(res, v);
  res.status(status).json(body);
}

/** An answer with the route's own headers and body (a string), or none (a 304), after the save. */
export async function replyRaw(res: Response, status: number, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<void> {
  const k = kept.get(res);
  const v = await saved(res, k);
  if (v === "gone") return;
  if (k) k.answered = true;
  if (v !== "ok") return sendNotConfirmed(res, v);
  for (const [h, value] of Object.entries(opts.headers ?? {})) res.setHeader(h, value);
  res.status(status);
  if (opts.body === undefined) res.end();
  else res.send(opts.body);
}

/**
 * The owner door's answer, after the save: sealed, or the connection is CUT when sealing fails (an authenticated
 * exchange is never answered in plaintext). A failed seal is logged once (a ref, no payload). Never throws past the wait.
 */
export async function replySealed(res: Response, status: number, payload: unknown, seal: (status: number, payload: unknown) => string, where: string): Promise<void> {
  try {
    const k = kept.get(res);
    const v = await saved(res, k);
    if (v === "gone") return;
    if (k) k.answered = true;
    const st = v === "ok" ? status : 503;
    const pl = v === "ok" ? payload : { ok: false, ...saveNotConfirmedBody(v) };
    let sealedBody: string;
    try {
      sealedBody = seal(st, pl);
    } catch (sealErr) {
      return cut(res, sealErr, `${where}: the ${st} reply could not be sealed; the connection is cut`);
    }
    res.status(st).type("text/plain").send(sealedBody);
  } catch (err) {
    // Ruling 7c99584c A: ANY failure of its own (the wait, the send) cuts the connection: an authenticated exchange
    // never ends in plaintext (Express's error handler would answer in plaintext).
    cut(res, err, `${where}: the sealed reply failed; the connection is cut`);
  }
}

/** Log once (a ref, no payload) and cut the connection. Never throws. */
function cut(res: Response, err: unknown, where: string): void {
  try {
    internalErrorMessage(err, where, "http");
  } catch {
    /* the logger itself failed: the cut below is all that is left */
  }
  try {
    res.destroy();
  } catch {
    /* nothing more can be done for this response */
  }
}
