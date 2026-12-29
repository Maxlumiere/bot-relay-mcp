// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PLANTED effect sites for the effect-site scanner's own legs (tests/adr-0056-gc1-effect-sites.test.ts). Never run,
 * never compiled by the build (tsc excludes tests/): read by the checker only. Each function plants one form the
 * scanner must see, or one it must leave out (named in its name).
 */
import express, { type Response } from "express";
import http from "http";
import net from "net";
import fs from "fs";
import util from "util";
import type { Duplex, Writable } from "stream";
import { spawn } from "child_process";
import { WebSocket } from "ws";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { toNodeHandler } from "@modelcontextprotocol/node";

// A library's handler bound to a const of OURS: by its name it is ours, by its resolved signature it is the library's.
declare const libraryHandler: Parameters<typeof toNodeHandler>[0];
const boundServe = toNodeHandler(libraryHandler);
function ownHelper(res: http.ServerResponse): void {
  res.end("x");
}
// An overload of ours: the call resolves to a bodiless overload signature, but the implementation below is ours.
function ownOverloaded(res: http.ServerResponse): void;
function ownOverloaded(res: http.ServerResponse, code: number): void;
function ownOverloaded(res: http.ServerResponse, code?: number): void {
  res.statusCode = code ?? 200;
}
/** A type of ours with no body behind it: a library can implement it. */
interface Runner {
  run(res: http.ServerResponse): void;
}

export function plantedJson(res: Response): void {
  res.status(200).json({ ok: true });
}
export function plantedAlias(res: Response): void {
  const end = res.end;
  void end;
}
export function plantedNodeResponse(res: http.ServerResponse): void {
  res.writeHead(200);
  res.end("x");
}
export function plantedRoute(): void {
  const app = express();
  app.post("/api/planted", (_req, res) => {
    res.json({ ok: true });
  });
}
export function plantedSocket(s: net.Socket): void {
  s.write("x");
}
export function plantedWebSocket(ws: WebSocket): void {
  ws.send("x");
}
export async function plantedPush(server: Server): Promise<void> {
  await server.sendResourceUpdated({ uri: "relay://inbox/x" });
}
export function plantedRequest(): void {
  http.request("http://127.0.0.1:1/").end();
}
export async function plantedFetch(): Promise<void> {
  await fetch("http://127.0.0.1:1/");
}
export function plantedChild(): void {
  spawn("/bin/true", []);
}
export function plantedFileWrites(): void {
  fs.writeFileSync("/nonexistent/x", "x");
  fs.renameSync("/nonexistent/x", "/nonexistent/y");
  fs.utimesSync("/nonexistent/y", 0, 0);
}
export function plantedDuplex(s: Duplex): void {
  s.end("x");
}
export function plantedWritable(w: Writable): void {
  w.write("x");
}
export async function plantedOwnTransport(t: { send(message: unknown): Promise<void> }): Promise<void> {
  await t.send({});
}
export async function plantedHandoff(t: StreamableHTTPServerTransport, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  await t.handleRequest(req, res);
}
export async function plantedBoundHandoff(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  await boundServe(req, res);
}
export function plantedPipe(res: http.ServerResponse): void {
  fs.createReadStream("/nonexistent/x").pipe(res);
}
export function plantedOwnInterface(o: Runner, res: http.ServerResponse): void {
  o.run(res);
}
export function plantedFunctionType(f: (r: http.ServerResponse) => void, res: http.ServerResponse): void {
  f(res);
}
export function plantedObjectLiteral(res: http.ServerResponse): void {
  util.inspect({ res });
  util.inspect({ inner: res });
}
export function plantedAnyCallee(f: any, res: Response): void { // eslint-disable-line @typescript-eslint/no-explicit-any
  f(res);
}
export function leftOutLanguageStore(res: Response): void {
  new Set<Response>().add(res);
}
export function leftOutOwnCallee(res: http.ServerResponse): void {
  ownHelper(res);
}
export function leftOutOwnOverload(res: http.ServerResponse): void {
  ownOverloaded(res);
}
export function leftOutStderr(): void {
  process.stderr.write("a log line, not a caller's channel\n");
}
export function leftOutRead(): void {
  fs.readFileSync("/nonexistent/x");
}
export function leftOutStatusAlone(res: Response): void {
  res.status(204);
}
