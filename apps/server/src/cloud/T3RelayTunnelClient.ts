// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - host-side reverse tunnel connector forwards to local Node HTTP/WS sockets.
import * as NodeHttp from "node:http";

import type {
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import {
  decodeT3RelayConnectorToken,
  type T3RelayHeaderMap,
  type T3RelayTunnelClientFrame,
  type T3RelayTunnelServerFrame,
} from "@t3tools/shared/t3RelayTunnel";
import { type RawData, WebSocket } from "ws";

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;
const AUTH_REJECTIONS_BEFORE_RECOVERY = 2;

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

function formatHostForUrl(host: string): string {
  const trimmed = host.trim().replace(/^\[(.*)\]$/u, "$1");
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sanitizeResponseHeaders(headers: NodeHttp.IncomingHttpHeaders): T3RelayHeaderMap {
  const out: Record<string, string | ReadonlyArray<string>> = {};
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name) || value === undefined) continue;
    out[name] = value;
  }
  return out;
}

export interface T3RelayTunnelClientHandle {
  readonly tunnelId: string;
  readonly endpointUrl: string | null;
  readonly hostname: string | null;
  readonly localOriginUrl: string;
  readonly isConnected: () => boolean;
  readonly restart: () => void;
  readonly stop: () => void;
}

export interface StartT3RelayTunnelClientInput {
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly origin: RelayManagedEndpointOrigin;
  readonly onConnected: () => void;
  readonly onReadinessChanged: () => void;
  readonly onRecoveryNeeded: () => void;
}

export function startT3RelayTunnelClient(
  input: StartT3RelayTunnelClientInput,
): T3RelayTunnelClientHandle | { readonly error: string } {
  const parsedToken = decodeT3RelayConnectorToken(input.config.connectorToken);
  if (!parsedToken) {
    return { error: "Invalid t3_relay connector token." };
  }

  const localHostFormatted = formatHostForUrl(input.origin.localHttpHost);
  const localOriginUrl = `http://${localHostFormatted}:${input.origin.localHttpPort}`;
  const localWsOrigin = `ws://${localHostFormatted}:${input.origin.localHttpPort}`;
  const endpointUrl = parsedToken.endpointUrl ?? null;
  const hostname = (() => {
    if (!endpointUrl) return null;
    try {
      return new URL(endpointUrl).host;
    } catch {
      return null;
    }
  })();

  let stopped = false;
  let connected = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelayMs = RECONNECT_BASE_MS;
  let authRejections = 0;

  const activeHttpRequests = new Map<string, NodeHttp.ClientRequest>();
  const activeWsStreams = new Map<
    string,
    {
      readonly ws: WebSocket;
      opened: boolean;
      readonly pendingFrames: Array<{ readonly data: Buffer; readonly isBinary: boolean }>;
    }
  >();

  const clearLocalStreams = () => {
    for (const req of activeHttpRequests.values()) {
      req.destroy();
    }
    activeHttpRequests.clear();
    for (const entry of activeWsStreams.values()) {
      try {
        entry.ws.terminate();
      } catch {}
    }
    activeWsStreams.clear();
  };

  const sendFrame = (ws: WebSocket, frame: T3RelayTunnelClientFrame) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {}
  };

  const handleServerFrame = (ws: WebSocket, frame: T3RelayTunnelServerFrame) => {
    switch (frame.type) {
      case "tunnel.ready": {
        authRejections = 0;
        reconnectDelayMs = RECONNECT_BASE_MS;
        if (!connected) {
          connected = true;
          input.onConnected();
          input.onReadinessChanged();
        }
        return;
      }

      case "http.request.start": {
        const outHeaders: NodeHttp.OutgoingHttpHeaders = {};
        for (const [rawName, value] of Object.entries(frame.headers)) {
          const name = rawName.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(name)) continue;
          outHeaders[name] = value as string | Array<string>;
        }
        const localReq = NodeHttp.request(
          {
            host: input.origin.localHttpHost,
            port: input.origin.localHttpPort,
            method: frame.method,
            path: frame.path,
            headers: outHeaders,
          },
          (localRes) => {
            sendFrame(ws, {
              type: "http.response.start",
              streamId: frame.streamId,
              status: localRes.statusCode ?? 502,
              statusMessage: localRes.statusMessage ?? "",
              headers: sanitizeResponseHeaders(localRes.headers),
            });
            localRes.on("data", (chunk: Buffer) => {
              sendFrame(ws, {
                type: "http.response.body",
                streamId: frame.streamId,
                chunkBase64: chunk.toString("base64"),
              });
            });
            localRes.on("end", () => {
              activeHttpRequests.delete(frame.streamId);
              sendFrame(ws, {
                type: "http.response.end",
                streamId: frame.streamId,
              });
            });
            localRes.on("error", (error) => {
              activeHttpRequests.delete(frame.streamId);
              sendFrame(ws, {
                type: "http.response.error",
                streamId: frame.streamId,
                message: error.message,
              });
            });
          },
        );
        localReq.on("error", (error) => {
          if (activeHttpRequests.delete(frame.streamId)) {
            sendFrame(ws, {
              type: "http.response.error",
              streamId: frame.streamId,
              message: error.message,
            });
          }
        });
        activeHttpRequests.set(frame.streamId, localReq);
        return;
      }

      case "http.request.body": {
        const localReq = activeHttpRequests.get(frame.streamId);
        if (localReq) {
          localReq.write(Buffer.from(frame.chunkBase64, "base64"));
        }
        return;
      }

      case "http.request.end": {
        const localReq = activeHttpRequests.get(frame.streamId);
        if (localReq) {
          localReq.end();
        }
        return;
      }

      case "http.request.abort": {
        const localReq = activeHttpRequests.get(frame.streamId);
        if (localReq) {
          activeHttpRequests.delete(frame.streamId);
          localReq.destroy();
        }
        return;
      }

      case "ws.open": {
        const targetUrl = `${localWsOrigin}${frame.path.startsWith("/") ? frame.path : `/${frame.path}`}`;
        const localWs = new WebSocket(
          targetUrl,
          frame.protocols.length > 0 ? [...frame.protocols] : undefined,
          { headers: { ...frame.headers } },
        );
        const entry = {
          ws: localWs,
          opened: false,
          pendingFrames: [] as Array<{ readonly data: Buffer; readonly isBinary: boolean }>,
        };
        activeWsStreams.set(frame.streamId, entry);
        let rejected = false;

        localWs.on("unexpected-response", (_req, res) => {
          rejected = true;
          activeWsStreams.delete(frame.streamId);
          sendFrame(ws, {
            type: "ws.reject",
            streamId: frame.streamId,
            status: res.statusCode ?? 502,
            message: res.statusMessage ?? "WebSocket upgrade rejected",
          });
          res.resume();
        });

        localWs.on("open", () => {
          entry.opened = true;
          sendFrame(ws, {
            type: "ws.opened",
            streamId: frame.streamId,
            protocol: localWs.protocol ?? "",
          });
          for (const queued of entry.pendingFrames.splice(0)) {
            if (localWs.readyState === WebSocket.OPEN) {
              localWs.send(queued.data, { binary: queued.isBinary });
            }
          }
        });

        localWs.on("message", (data, isBinary) => {
          sendFrame(ws, {
            type: "ws.frame",
            streamId: frame.streamId,
            dataBase64: rawDataToBuffer(data).toString("base64"),
            isBinary,
          });
        });

        localWs.on("close", (code, reasonBuffer) => {
          if (rejected) return;
          if (activeWsStreams.delete(frame.streamId)) {
            const safeCode =
              typeof code === "number" && code >= 1000 && code !== 1005 && code !== 1006
                ? code
                : undefined;
            sendFrame(ws, {
              type: "ws.close",
              streamId: frame.streamId,
              ...(safeCode !== undefined ? { code: safeCode } : {}),
              reason: reasonBuffer.toString("utf8"),
            });
          }
        });

        localWs.on("error", () => {
          if (rejected) return;
          if (activeWsStreams.delete(frame.streamId)) {
            sendFrame(ws, {
              type: "ws.close",
              streamId: frame.streamId,
            });
          }
        });
        return;
      }

      case "ws.frame": {
        const entry = activeWsStreams.get(frame.streamId);
        if (!entry) return;
        const data = Buffer.from(frame.dataBase64, "base64");
        if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.send(data, { binary: frame.isBinary });
        } else if (!entry.opened) {
          entry.pendingFrames.push({ data, isBinary: frame.isBinary });
        }
        return;
      }

      case "ws.close": {
        const entry = activeWsStreams.get(frame.streamId);
        if (!entry) return;
        activeWsStreams.delete(frame.streamId);
        const safeCode =
          typeof frame.code === "number" &&
          frame.code >= 1000 &&
          frame.code !== 1005 &&
          frame.code !== 1006
            ? frame.code
            : 1000;
        try {
          if (entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.close(safeCode, frame.reason);
          } else {
            entry.ws.terminate();
          }
        } catch {
          entry.ws.terminate();
        }
        return;
      }
    }
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== null) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(parsedToken.connectUrl, {
      headers: {
        authorization: `Bearer ${input.config.connectorToken}`,
      },
    });
    socket = ws;

    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      if (res.statusCode === 401 || res.statusCode === 403) {
        authRejections += 1;
        if (authRejections >= AUTH_REJECTIONS_BEFORE_RECOVERY) {
          authRejections = 0;
          input.onRecoveryNeeded();
        }
      }
      if (socket === ws) {
        socket = null;
        if (connected) {
          connected = false;
          input.onReadinessChanged();
        }
        clearLocalStreams();
        scheduleReconnect();
      }
    });

    ws.on("message", (raw) => {
      if (socket !== ws) return;
      try {
        const parsed = JSON.parse(
          rawDataToBuffer(raw).toString("utf8"),
        ) as T3RelayTunnelServerFrame;
        handleServerFrame(ws, parsed);
      } catch {}
    });

    const onDisconnect = () => {
      if (socket !== ws) return;
      socket = null;
      const wasConnected = connected;
      connected = false;
      clearLocalStreams();
      if (wasConnected) {
        input.onReadinessChanged();
      }
      scheduleReconnect();
    };

    ws.on("close", onDisconnect);
    ws.on("error", () => {});
  };

  connect();

  return {
    tunnelId: parsedToken.tunnelId,
    endpointUrl,
    hostname,
    localOriginUrl,
    isConnected: () => connected && socket?.readyState === WebSocket.OPEN,
    restart: () => {
      if (stopped) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      connected = false;
      clearLocalStreams();
      try {
        current?.terminate();
      } catch {}
      reconnectDelayMs = RECONNECT_BASE_MS;
      connect();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      connected = false;
      clearLocalStreams();
      try {
        current?.close(1000, "Connector stopped");
      } catch {}
    },
  };
}
