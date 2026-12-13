import { describe, expect, it, vi } from "vite-plus/test";

import {
  createMemoryStorage,
  SelfHostedApiError,
  SelfHostedAuthClient,
  testSelfHostedConnection,
} from "./index.ts";

describe("SelfHostedAuthClient", () => {
  it("isolates credentials across different self-hosted server origins", async () => {
    let clock = 1_700_000_000_000;
    const persistent = createMemoryStorage();
    const volatile = createMemoryStorage();
    const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = [];

    const fetchFn: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ url, auth: headers.get("authorization") ?? undefined });

      if (url === "https://alpha.example.com/v1/auth/login") {
        return Response.json({
          user: {
            id: "usr_alpha",
            email: "admin@alpha.example.com",
            username: "alpha",
            displayName: "Alpha Admin",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          sessionId: "ses_alpha",
          accessToken: "jwt_alpha_1",
          accessTokenExpiresAt: clock + 3_600_000,
          refreshToken: "ref_alpha_1",
          refreshTokenExpiresAt: clock + 86_400_000,
        });
      }
      if (url === "https://beta.example.com/v1/auth/login") {
        return Response.json({
          user: {
            id: "usr_beta",
            email: "admin@beta.example.com",
            username: "beta",
            displayName: "Beta Admin",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          sessionId: "ses_beta",
          accessToken: "jwt_beta_1",
          accessTokenExpiresAt: clock + 3_600_000,
          refreshToken: "ref_beta_1",
          refreshTokenExpiresAt: clock + 86_400_000,
        });
      }
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    });

    const client = new SelfHostedAuthClient({
      initialServerUrl: "https://alpha.example.com/",
      persistentStorage: persistent,
      volatileStorage: volatile,
      fetchFn,
      now: () => clock,
    });

    await client.login({
      identifier: "admin@alpha.example.com",
      password: "secret-password",
      rememberMe: true,
    });
    expect(client.getSnapshot().session?.user.id).toBe("usr_alpha");
    expect(await client.getValidAccessToken()).toBe("jwt_alpha_1");

    client.setServerUrl("https://beta.example.com/");
    expect(client.getSnapshot().session).toBeNull();
    expect(await client.getValidAccessToken()).toBeNull();

    await client.login({
      identifier: "admin@beta.example.com",
      password: "secret-password",
      rememberMe: false,
    });
    expect(client.getSnapshot().session?.user.id).toBe("usr_beta");
    expect(await client.getValidAccessToken()).toBe("jwt_beta_1");

    client.setServerUrl("https://alpha.example.com");
    expect(client.getSnapshot().session?.user.id).toBe("usr_alpha");
    expect(await client.getValidAccessToken()).toBe("jwt_alpha_1");
  });

  it("refreshes expiring access tokens once and clears session when refresh is unauthorized", async () => {
    let clock = 1_700_000_000_000;
    let refreshCount = 0;
    let rejectNextRefresh = false;

    const fetchFn: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/auth/register")) {
        return Response.json({
          user: {
            id: "usr_1",
            email: "dev@example.com",
            username: "dev",
            displayName: "Dev",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          sessionId: "ses_1",
          accessToken: "jwt_initial",
          accessTokenExpiresAt: clock + 60_000,
          refreshToken: "ref_initial",
          refreshTokenExpiresAt: clock + 86_400_000,
        });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshCount += 1;
        if (rejectNextRefresh) {
          return Response.json({ code: "unauthorized", message: "Revoked" }, { status: 401 });
        }
        return Response.json({
          user: {
            id: "usr_1",
            email: "dev@example.com",
            username: "dev",
            displayName: "Dev",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          sessionId: "ses_1",
          accessToken: `jwt_refreshed_${refreshCount}`,
          accessTokenExpiresAt: clock + 3_600_000,
          refreshToken: `ref_rotated_${refreshCount}`,
          refreshTokenExpiresAt: clock + 86_400_000,
        });
      }
      throw new SelfHostedApiError({ code: "not_found", message: "Unexpected URL" });
    });

    const client = new SelfHostedAuthClient({
      initialServerUrl: "http://127.0.0.1:8788",
      persistentStorage: createMemoryStorage(),
      volatileStorage: createMemoryStorage(),
      fetchFn,
      now: () => clock,
    });

    await client.register({
      email: "dev@example.com",
      password: "password-1234",
    });

    clock += 45_000;
    const [tokenA, tokenB] = await Promise.all([
      client.getValidAccessToken(),
      client.getValidAccessToken(),
    ]);
    expect(tokenA).toBe("jwt_refreshed_1");
    expect(tokenB).toBe("jwt_refreshed_1");
    expect(refreshCount).toBe(1);

    rejectNextRefresh = true;
    const revokedToken = await client.getValidAccessToken({ skipCache: true });
    expect(revokedToken).toBeNull();
    expect(client.getSnapshot().session).toBeNull();
  });

  it("tests connection health and reports server metadata", async () => {
    const clock = 1_700_000_000_000;
    const result = await testSelfHostedConnection("http://localhost:8788/", {
      now: () => clock,
      fetchFn: vi.fn(async () =>
        Response.json({
          ok: true,
          service: "t3-selfhosted",
          allowRegistration: true,
          serverName: "Private T3 Hub",
          version: "0.1.0",
        }),
      ),
    });

    expect(result.ok).toBe(true);
    expect(result.serverUrl).toBe("http://localhost:8788");
    expect(result.allowRegistration).toBe(true);
    expect(result.serverName).toBe("Private T3 Hub");
  });
});
