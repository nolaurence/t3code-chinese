import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

const T3_RELAY_CONNECTOR_TOKEN_PREFIX = "t3rt1.";

export interface T3RelayConnectorTokenPayload {
  readonly v: 1;
  readonly tunnelId: string;
  readonly secret: string;
  readonly connectUrl: string;
  readonly endpointUrl?: string;
}

export type T3RelayHeaderValue = string | ReadonlyArray<string>;
export type T3RelayHeaderMap = Readonly<Record<string, T3RelayHeaderValue>>;

export type T3RelayTunnelServerFrame =
  | {
      readonly type: "tunnel.ready";
      readonly tunnelId: string;
    }
  | {
      readonly type: "http.request.start";
      readonly streamId: string;
      readonly method: string;
      readonly path: string;
      readonly headers: T3RelayHeaderMap;
    }
  | {
      readonly type: "http.request.body";
      readonly streamId: string;
      readonly chunkBase64: string;
    }
  | {
      readonly type: "http.request.end";
      readonly streamId: string;
    }
  | {
      readonly type: "http.request.abort";
      readonly streamId: string;
    }
  | {
      readonly type: "ws.open";
      readonly streamId: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly protocols: ReadonlyArray<string>;
    }
  | {
      readonly type: "ws.frame";
      readonly streamId: string;
      readonly dataBase64: string;
      readonly isBinary: boolean;
    }
  | {
      readonly type: "ws.close";
      readonly streamId: string;
      readonly code?: number;
      readonly reason?: string;
    };

export type T3RelayTunnelClientFrame =
  | {
      readonly type: "http.response.start";
      readonly streamId: string;
      readonly status: number;
      readonly statusMessage: string;
      readonly headers: T3RelayHeaderMap;
    }
  | {
      readonly type: "http.response.body";
      readonly streamId: string;
      readonly chunkBase64: string;
    }
  | {
      readonly type: "http.response.end";
      readonly streamId: string;
    }
  | {
      readonly type: "http.response.error";
      readonly streamId: string;
      readonly message: string;
    }
  | {
      readonly type: "ws.opened";
      readonly streamId: string;
      readonly protocol: string;
    }
  | {
      readonly type: "ws.reject";
      readonly streamId: string;
      readonly status: number;
      readonly message: string;
    }
  | {
      readonly type: "ws.frame";
      readonly streamId: string;
      readonly dataBase64: string;
      readonly isBinary: boolean;
    }
  | {
      readonly type: "ws.close";
      readonly streamId: string;
      readonly code?: number;
      readonly reason?: string;
    };

export function encodeT3RelayConnectorToken(payload: T3RelayConnectorTokenPayload): string {
  const encoded = Base64Url.encode(new TextEncoder().encode(JSON.stringify(payload)));
  return `${T3_RELAY_CONNECTOR_TOKEN_PREFIX}${encoded}`;
}

export function decodeT3RelayConnectorToken(rawToken: string): T3RelayConnectorTokenPayload | null {
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith(T3_RELAY_CONNECTOR_TOKEN_PREFIX)) {
    return null;
  }
  const encoded = trimmed.slice(T3_RELAY_CONNECTOR_TOKEN_PREFIX.length);
  const decodedResult = Base64Url.decodeString(encoded);
  if (Result.isFailure(decodedResult)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(decodedResult.success);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.v !== 1 ||
      typeof record.tunnelId !== "string" ||
      record.tunnelId.length === 0 ||
      typeof record.secret !== "string" ||
      record.secret.length === 0 ||
      typeof record.connectUrl !== "string" ||
      record.connectUrl.length === 0
    ) {
      return null;
    }
    const url = new URL(record.connectUrl);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") {
      return null;
    }
    return {
      v: 1,
      tunnelId: record.tunnelId,
      secret: record.secret,
      connectUrl: url.toString(),
      ...(typeof record.endpointUrl === "string" && record.endpointUrl.length > 0
        ? { endpointUrl: record.endpointUrl }
        : {}),
    };
  } catch {
    return null;
  }
}
