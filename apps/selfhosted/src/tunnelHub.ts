// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - reverse tunnel hub bridges Node HTTP/Upgrade streams over WebSocket.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import {
  decodeT3RelayConnectorToken,
  type T3RelayHeaderMap,
  type T3RelayTunnelClientFrame,
  type T3RelayTunnelServerFrame,
} from "@t3tools/shared/t3RelayTunnel";
import { type RawData, WebSocket, WebSocketServer } from "ws";

import { type SelfHostedDatabase, sha256Hex } from "./db.ts";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const WS_STRIP_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
]);

const HEARTBEAT_INTERVAL_MS = 25_000;
const WS_OPEN_TIMEOUT_MS = 10_000;

interface ActiveHttpStream {
  readonly kind: "http";
  onStart: (frame: Extract<T3RelayTunnelClientFrame, { type: "http.response.start" }>) => void;
  onBody: (chunk: Buffer) => void;
  onEnd: () => void;
  onError: (message: string) => void;
}

interface ActiveWsStream {
  readonly kind: "ws";
  onOpened: (protocol: string) => void;
  onRejected: (status: number, message: string) => void;
  onFrame: (data: Buffer, isBinary: boolean) => void;
  onClose: (code?: number, reason?: string) => void;
}

type ActiveTunnelStream = ActiveHttpStream | ActiveWsStream;

interface ConnectedHostTunnel {
  readonly tunnelId: string;
  readonly socket: WebSocket;
  readonly streams: Map<string, ActiveTunnelStream>;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

export type InternalTunnelJsonResult =
  | { readonly _tag: "Response"; readonly status: number; readonly bodyText: string }
  | { readonly _tag: "TunnelDown" }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "TransportError"; readonly message: string };

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sanitizeHttpHeaders(
  incoming: NodeHttp.IncomingHttpHeaders,
  overrides: Readonly<Record<string, string | undefined>>,
): T3RelayHeaderMap {
  const result: Record<string, string | ReadonlyArray<string>> = {};
  for (const [rawName, value] of Object.entries(incoming)) {
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name) || value === undefined) continue;
    result[name] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      result[key.toLowerCase()] = value;
    }
  }
  return result;
}

function writeRawHttpReject(
  socket: NodeStream.Duplex,
  status: number,
  statusText: string,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      "Content-Type: application/json; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      "Connection: close\r\n\r\n" +
      payload,
  );
  socket.destroy();
}

function timingSafeHexEquals(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
}

export class SelfHostedTunnelHub {
  private readonly db: SelfHostedDatabase;
  private readonly hostWss = new WebSocketServer({ noServer: true });
  private readonly tunnels = new Map<string, ConnectedHostTunnel>();

  constructor(db: SelfHostedDatabase) {
    this.db = db;
  }

  hasConnectedTunnel(tunnelId: string): boolean {
    const entry = this.tunnels.get(tunnelId);
    return entry !== undefined && entry.socket.readyState === WebSocket.OPEN;
  }

  closeAll(): void {
    for (const tunnelId of this.tunnels.keys()) {
      this.disconnectTunnel(tunnelId);
    }
    this.hostWss.close();
  }

  disconnectTunnel(tunnelId: string): void {
    const active = this.tunnels.get(tunnelId);
    if (!active) return;
    this.tunnels.delete(tunnelId);
    clearInterval(active.heartbeat);
    for (const stream of active.streams.values()) {
      if (stream.kind === "http") {
        stream.onError("Tunnel disconnected.");
      } else {
        stream.onClose(1012, "Tunnel disconnected");
      }
    }
    active.streams.clear();
    try {
      active.socket.close(1000, "Tunnel closed");
    } catch {}
  }

  async handleHostConnectUpgrade(
    req: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ): Promise<void> {
    const authHeader = req.headers.authorization ?? "";
    const bearerMatch = /^Bearer\s+(.+)$/iu.exec(authHeader);
    const rawToken =
      bearerMatch?.[1]?.trim() ??
      new URL(req.url ?? "/", "http://localhost").searchParams.get("token") ??
      "";
    const parsed = decodeT3RelayConnectorToken(rawToken);
    if (!parsed) {
      writeRawHttpReject(socket, 401, "Unauthorized", {
        code: "invalid_connector_token",
        message: "Invalid tunnel connector token.",
      });
      return;
    }

    const allocation = await this.db.getTunnelAllocationById(parsed.tunnelId);
    if (
      !allocation ||
      allocation.releasedAt !== null ||
      !timingSafeHexEquals(sha256Hex(parsed.secret), allocation.connectorSecretHash)
    ) {
      writeRawHttpReject(socket, 401, "Unauthorized", {
        code: "unauthorized_connector",
        message: "Tunnel allocation is missing, released, or unauthorized.",
      });
      return;
    }

    if (socket.destroyed) return;
    this.hostWss.handleUpgrade(req, socket, head, (ws) => {
      this.attachHostSocket(allocation.tunnelId, ws);
    });
  }

  private attachHostSocket(tunnelId: string, ws: WebSocket): void {
    this.disconnectTunnel(tunnelId);
    const streams = new Map<string, ActiveTunnelStream>();
    const heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const entry: ConnectedHostTunnel = {
      tunnelId,
      socket: ws,
      streams,
      heartbeat,
    };
    this.tunnels.set(tunnelId, entry);

    ws.on("message", (raw) => {
      this.handleHostMessage(entry, raw);
    });

    const cleanup = () => {
      if (this.tunnels.get(tunnelId) === entry) {
        this.disconnectTunnel(tunnelId);
      } else {
        clearInterval(heartbeat);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    this.sendFrame(ws, { type: "tunnel.ready", tunnelId });
  }

  private sendFrame(ws: WebSocket, frame: T3RelayTunnelServerFrame): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private handleHostMessage(tunnel: ConnectedHostTunnel, raw: RawData): void {
    let parsed: T3RelayTunnelClientFrame;
    try {
      parsed = JSON.parse(rawDataToBuffer(raw).toString("utf8")) as T3RelayTunnelClientFrame;
    } catch {
      return;
    }
    const stream = tunnel.streams.get(parsed.streamId);
    if (!stream) return;

    switch (parsed.type) {
      case "http.response.start":
        if (stream.kind === "http") stream.onStart(parsed);
        break;
      case "http.response.body":
        if (stream.kind === "http") {
          stream.onBody(Buffer.from(parsed.chunkBase64, "base64"));
        }
        break;
      case "http.response.end":
        if (stream.kind === "http") {
          tunnel.streams.delete(parsed.streamId);
          stream.onEnd();
        }
        break;
      case "http.response.error":
        if (stream.kind === "http") {
          tunnel.streams.delete(parsed.streamId);
          stream.onError(parsed.message);
        }
        break;
      case "ws.opened":
        if (stream.kind === "ws") stream.onOpened(parsed.protocol);
        break;
      case "ws.reject":
        if (stream.kind === "ws") {
          tunnel.streams.delete(parsed.streamId);
          stream.onRejected(parsed.status, parsed.message);
        }
        break;
      case "ws.frame":
        if (stream.kind === "ws") {
          stream.onFrame(Buffer.from(parsed.dataBase64, "base64"), parsed.isBinary);
        }
        break;
      case "ws.close":
        if (stream.kind === "ws") {
          tunnel.streams.delete(parsed.streamId);
          stream.onClose(parsed.code, parsed.reason);
        }
        break;
    }
  }

  async invokeInternalJson(input: {
    readonly tunnelId: string;
    readonly path: string;
    readonly payload: unknown;
    readonly publicProtocol: "http" | "https";
    readonly publicHost: string;
    readonly prefix: string | null;
    readonly timeoutMs: number;
  }): Promise<InternalTunnelJsonResult> {
    const tunnel = this.tunnels.get(input.tunnelId);
    if (!tunnel || tunnel.socket.readyState !== WebSocket.OPEN) {
      return { _tag: "TunnelDown" };
    }
    const streamId = NodeCrypto.randomUUID();
    const bodyBuffer = Buffer.from(JSON.stringify(input.payload), "utf8");

    return await new Promise<InternalTunnelJsonResult>((resolve) => {
      let status = 502;
      const chunks: Array<Buffer> = [];
      let settled = false;

      const finish = (result: InternalTunnelJsonResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tunnel.streams.delete(streamId);
        resolve(result);
      };

      const timer = setTimeout(() => {
        this.sendFrame(tunnel.socket, { type: "http.request.abort", streamId });
        finish({ _tag: "TimedOut" });
      }, input.timeoutMs);

      tunnel.streams.set(streamId, {
        kind: "http",
        onStart: (frame) => {
          status = frame.status;
        },
        onBody: (chunk) => {
          chunks.push(chunk);
        },
        onEnd: () => {
          finish({
            _tag: "Response",
            status,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        },
        onError: (message) => {
          finish({ _tag: "TransportError", message });
        },
      });

      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/json",
        "content-length": String(bodyBuffer.byteLength),
        host: input.publicHost,
        "x-forwarded-host": input.publicHost,
        "x-forwarded-proto": input.publicProtocol,
        ...(input.prefix ? { "x-forwarded-prefix": input.prefix } : {}),
      };

      const started =
        this.sendFrame(tunnel.socket, {
          type: "http.request.start",
          streamId,
          method: "POST",
          path: input.path,
          headers,
        }) &&
        this.sendFrame(tunnel.socket, {
          type: "http.request.body",
          streamId,
          chunkBase64: bodyBuffer.toString("base64"),
        }) &&
        this.sendFrame(tunnel.socket, {
          type: "http.request.end",
          streamId,
        });

      if (!started) {
        finish({ _tag: "TunnelDown" });
      }
    });
  }

  proxyHttpRequest(input: {
    readonly tunnelId: string;
    readonly targetPath: string;
    readonly prefix: string | null;
    readonly publicProtocol: "http" | "https";
    readonly publicHost: string;
    readonly req: NodeHttp.IncomingMessage;
    readonly res: NodeHttp.ServerResponse;
  }): void {
    const tunnel = this.tunnels.get(input.tunnelId);
    if (!tunnel || tunnel.socket.readyState !== WebSocket.OPEN) {
      input.res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      input.res.end(
        JSON.stringify({
          code: "tunnel_down",
          message: "Managed T3 Relay tunnel is offline.",
        }),
      );
      return;
    }

    const streamId = NodeCrypto.randomUUID();
    let headersSent = false;
    let finished = false;

    tunnel.streams.set(streamId, {
      kind: "http",
      onStart: (frame) => {
        if (finished) return;
        headersSent = true;
        const outHeaders: NodeHttp.OutgoingHttpHeaders = {};
        for (const [rawName, value] of Object.entries(frame.headers)) {
          const name = rawName.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(name)) continue;
          outHeaders[name] = value as string | Array<string>;
        }
        input.res.writeHead(frame.status, frame.statusMessage || undefined, outHeaders);
      },
      onBody: (chunk) => {
        if (finished) return;
        if (!headersSent) {
          headersSent = true;
          input.res.writeHead(200);
        }
        input.res.write(chunk);
      },
      onEnd: () => {
        if (finished) return;
        finished = true;
        if (!headersSent) {
          input.res.writeHead(204);
        }
        input.res.end();
      },
      onError: (message) => {
        if (finished) return;
        finished = true;
        if (!headersSent) {
          input.res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
          input.res.end(JSON.stringify({ code: "origin_unreachable", message }));
        } else {
          input.res.destroy();
        }
      },
    });

    const forwardedHeaders = sanitizeHttpHeaders(input.req.headers, {
      host: input.publicHost,
      "x-forwarded-host": input.publicHost,
      "x-forwarded-proto": input.publicProtocol,
      "x-forwarded-prefix": input.prefix ?? undefined,
    });

    if (
      !this.sendFrame(tunnel.socket, {
        type: "http.request.start",
        streamId,
        method: input.req.method ?? "GET",
        path: input.targetPath,
        headers: forwardedHeaders,
      })
    ) {
      tunnel.streams.delete(streamId);
      input.res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      input.res.end(JSON.stringify({ code: "tunnel_down", message: "Tunnel disconnected." }));
      return;
    }

    input.req.on("data", (chunk: Buffer) => {
      this.sendFrame(tunnel.socket, {
        type: "http.request.body",
        streamId,
        chunkBase64: chunk.toString("base64"),
      });
    });

    input.req.on("end", () => {
      this.sendFrame(tunnel.socket, {
        type: "http.request.end",
        streamId,
      });
    });

    input.res.on("close", () => {
      if (!finished) {
        finished = true;
        tunnel.streams.delete(streamId);
        this.sendFrame(tunnel.socket, {
          type: "http.request.abort",
          streamId,
        });
      }
    });
  }

  proxyWebSocketUpgrade(input: {
    readonly tunnelId: string;
    readonly targetPath: string;
    readonly prefix: string | null;
    readonly publicProtocol: "http" | "https";
    readonly publicHost: string;
    readonly req: NodeHttp.IncomingMessage;
    readonly socket: NodeStream.Duplex;
    readonly head: Buffer;
  }): void {
    const tunnel = this.tunnels.get(input.tunnelId);
    if (!tunnel || tunnel.socket.readyState !== WebSocket.OPEN) {
      writeRawHttpReject(input.socket, 502, "Bad Gateway", {
        code: "tunnel_down",
        message: "Managed T3 Relay tunnel is offline.",
      });
      return;
    }

    const streamId = NodeCrypto.randomUUID();
    const rawProtocols = input.req.headers["sec-websocket-protocol"];
    const protocols = (Array.isArray(rawProtocols) ? rawProtocols.join(",") : (rawProtocols ?? ""))
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    const forwardHeaders: Record<string, string> = {};
    for (const [rawName, value] of Object.entries(input.req.headers)) {
      const name = rawName.toLowerCase();
      if (WS_STRIP_HEADERS.has(name) || value === undefined) continue;
      forwardHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    forwardHeaders.host = input.publicHost;
    forwardHeaders["x-forwarded-host"] = input.publicHost;
    forwardHeaders["x-forwarded-proto"] = input.publicProtocol;
    if (input.prefix) {
      forwardHeaders["x-forwarded-prefix"] = input.prefix;
    }

    let clientWs: WebSocket | null = null;
    let opened = false;
    const bufferedFromHost: Array<{ readonly data: Buffer; readonly isBinary: boolean }> = [];

    const openTimer = setTimeout(() => {
      if (opened) return;
      tunnel.streams.delete(streamId);
      this.sendFrame(tunnel.socket, { type: "ws.close", streamId, code: 1001, reason: "Timeout" });
      writeRawHttpReject(input.socket, 504, "Gateway Timeout", {
        code: "tunnel_ws_timeout",
        message: "Timed out opening WebSocket tunnel to host environment.",
      });
    }, WS_OPEN_TIMEOUT_MS);

    tunnel.streams.set(streamId, {
      kind: "ws",
      onOpened: (selectedProtocol) => {
        if (opened) return;
        opened = true;
        clearTimeout(openTimer);
        const upgradeServer = new WebSocketServer({
          noServer: true,
          ...(selectedProtocol
            ? {
                handleProtocols: (offered) =>
                  offered.has(selectedProtocol) ? selectedProtocol : false,
              }
            : {}),
        });
        upgradeServer.handleUpgrade(input.req, input.socket, input.head, (ws) => {
          clientWs = ws;
          for (const queued of bufferedFromHost.splice(0)) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(queued.data, { binary: queued.isBinary });
            }
          }
          ws.on("message", (data, isBinary) => {
            this.sendFrame(tunnel.socket, {
              type: "ws.frame",
              streamId,
              dataBase64: rawDataToBuffer(data).toString("base64"),
              isBinary,
            });
          });
          ws.on("close", (code, reasonBuffer) => {
            if (tunnel.streams.delete(streamId)) {
              const safeCode =
                typeof code === "number" && code >= 1000 && code !== 1005 && code !== 1006
                  ? code
                  : undefined;
              this.sendFrame(tunnel.socket, {
                type: "ws.close",
                streamId,
                ...(safeCode !== undefined ? { code: safeCode } : {}),
                reason: reasonBuffer.toString("utf8"),
              });
            }
          });
          ws.on("error", () => {
            if (tunnel.streams.delete(streamId)) {
              this.sendFrame(tunnel.socket, { type: "ws.close", streamId });
            }
          });
        });
      },
      onRejected: (status, message) => {
        clearTimeout(openTimer);
        if (!opened) {
          writeRawHttpReject(input.socket, status || 502, "Rejected", {
            code: "ws_upgrade_rejected",
            message,
          });
        }
      },
      onFrame: (data, isBinary) => {
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        } else if (!opened) {
          bufferedFromHost.push({ data, isBinary });
        }
      },
      onClose: (code, reason) => {
        clearTimeout(openTimer);
        if (!opened) {
          writeRawHttpReject(input.socket, 502, "Bad Gateway", {
            code: "ws_closed_before_open",
            message: reason ?? "Host closed WebSocket during handshake.",
          });
          return;
        }
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          const safeCode =
            typeof code === "number" && code >= 1000 && code !== 1005 && code !== 1006
              ? code
              : 1000;
          try {
            clientWs.close(safeCode, reason);
          } catch {
            clientWs.terminate();
          }
        }
      },
    });

    if (
      !this.sendFrame(tunnel.socket, {
        type: "ws.open",
        streamId,
        path: input.targetPath,
        headers: forwardHeaders,
        protocols,
      })
    ) {
      clearTimeout(openTimer);
      tunnel.streams.delete(streamId);
      writeRawHttpReject(input.socket, 502, "Bad Gateway", {
        code: "tunnel_down",
        message: "Tunnel disconnected.",
      });
    }
  }
}
