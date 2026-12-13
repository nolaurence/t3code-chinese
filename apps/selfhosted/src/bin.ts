// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - CLI entrypoint for the standalone self-hosted server.
import * as NodePath from "node:path";

import { startSelfHostedServer } from "./server.ts";

function parseBooleanEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return defaultValue;
}

const host = process.env.T3_SELFHOSTED_HOST?.trim() || "0.0.0.0";
const port = Number(process.env.T3_SELFHOSTED_PORT ?? process.env.PORT ?? 8788);
const dataDir =
  process.env.T3_SELFHOSTED_DATA_DIR?.trim() || NodePath.resolve(process.cwd(), "data");
const databasePath =
  process.env.T3_SELFHOSTED_DB_PATH?.trim() || NodePath.join(dataDir, "t3-selfhosted.sqlite");
const mysqlUrl = process.env.T3_SELFHOSTED_MYSQL_URL?.trim();
const publicUrl = process.env.T3_SELFHOSTED_PUBLIC_URL?.trim() || undefined;
const tunnelBaseDomain = process.env.T3_SELFHOSTED_TUNNEL_BASE_DOMAIN?.trim() || undefined;
const serverName = process.env.T3_SELFHOSTED_SERVER_NAME?.trim() || "T3 Code Self-Hosted";
const allowRegistration = parseBooleanEnv(process.env.T3_SELFHOSTED_ALLOW_REGISTRATION, true);
const corsOrigin = process.env.T3_SELFHOSTED_CORS_ORIGIN?.trim() || "*";
const maxTunnelsPerUser = Number(process.env.T3_SELFHOSTED_MAX_TUNNELS_PER_USER ?? 50);

const adminEmail = process.env.T3_SELFHOSTED_ADMIN_EMAIL?.trim();
const adminPassword = process.env.T3_SELFHOSTED_ADMIN_PASSWORD;
const adminUsername = process.env.T3_SELFHOSTED_ADMIN_USERNAME?.trim();

const casdoorVariables = [
  "ISSUER",
  "APPLICATION",
  "ORGANIZATION",
  "CLIENT_ID",
  "CLIENT_SECRET",
  "CERT_BASE64",
];
function casdoorSetting(name: string) {
  const value = process.env["T3_CASDOOR_" + name]?.trim();
  if (!value) throw new Error("Missing T3_CASDOOR_" + name);
  return value;
}
const casdoor = casdoorVariables.some((name) => process.env["T3_CASDOOR_" + name])
  ? {
      issuer: casdoorSetting("ISSUER"),
      application: casdoorSetting("APPLICATION"),
      organization: casdoorSetting("ORGANIZATION"),
      clientId: casdoorSetting("CLIENT_ID"),
      clientSecret: casdoorSetting("CLIENT_SECRET"),
      certificate: Buffer.from(casdoorSetting("CERT_BASE64"), "base64").toString("utf8"),
    }
  : null;

const running = await startSelfHostedServer({
  ...(casdoor ? { casdoor } : {}),
  host,
  port,
  databasePath,
  ...(mysqlUrl ? { mysqlUrl } : {}),
  ...(publicUrl ? { publicUrl } : {}),
  ...(tunnelBaseDomain ? { tunnelBaseDomain } : {}),
  serverName,
  allowRegistration,
  corsOrigin,
  maxTunnelsPerUser,
  ...(adminEmail && adminPassword
    ? {
        bootstrapAdmin: {
          email: adminEmail,
          password: adminPassword,
          ...(adminUsername ? { username: adminUsername } : {}),
        },
      }
    : {}),
});

console.log(
  `[t3-selfhosted] listening on ${host}:${running.port} (auth=${casdoor ? "casdoor" : "local"}, storage=${mysqlUrl ? "mysql" : "sqlite"}, publicUrl=${running.publicUrl}, allowRegistration=${allowRegistration})`,
);

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void running.close().finally(() => {
    process.exitCode = 0;
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
