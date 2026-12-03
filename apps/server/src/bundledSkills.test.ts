import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";

import {
  initializeCodexAppServerWithBundledSkills,
  registerBundledSkillsExtraRoot,
  resolveAsarUnpackedPath,
  resolveBundledPiMcpExtensionPath,
  resolveBundledSkillsRoot,
} from "./bundledSkills.ts";

type CodexInitializationClient = Pick<
  CodexClient.CodexAppServerClient["Service"],
  "notify" | "request"
>;

const initializeParams = {
  clientInfo: {
    name: "t3code_desktop",
    title: "T3 Code Desktop",
    version: "0.1.0",
  },
  capabilities: {
    experimentalApi: true,
  },
} as const;

describe("bundled Skills", () => {
  it.effect("resolves the source or distribution sibling in regular filesystem layouts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = "/opt/t3/apps/server/dist";
      assert.equal(yield* resolveBundledSkillsRoot(root), path.join(root, "bundled-skills"));
      assert.equal(
        yield* resolveBundledPiMcpExtensionPath(root),
        path.join(root, "bundled-pi-extension", "index.mjs"),
      );
      assert.equal(
        yield* resolveBundledPiMcpExtensionPath("/opt/t3/apps/server/src"),
        path.join("/opt/t3/apps/server/src", "bundled-pi-extension", "index.ts"),
      );
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it("keeps ASAR unpacking available for bundled files that require it", () => {
    assert.equal(
      resolveAsarUnpackedPath(
        "/Applications/T3 Code.app/Contents/Resources/app.asar/apps/server/dist/bundled-skills",
      ),
      "/Applications/T3 Code.app/Contents/Resources/app.asar.unpacked/apps/server/dist/bundled-skills",
    );
    assert.equal(
      resolveAsarUnpackedPath(
        String.raw`C:\Program Files\T3 Code\resources\app.asar\apps\server\dist\bundled-skills`,
      ),
      String.raw`C:\Program Files\T3 Code\resources\app.asar.unpacked\apps\server\dist\bundled-skills`,
    );
  });

  it.effect("maps packaged macOS Skills to the external resources directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const appRoot = "/Applications/T3 Code.app/Contents/Resources";
      assert.equal(
        yield* resolveBundledSkillsRoot(`${appRoot}/app.asar/apps/server/dist`),
        path.join(appRoot, "bundled-skills"),
      );
      assert.equal(
        yield* resolveBundledPiMcpExtensionPath(`${appRoot}/app.asar/apps/server/dist`),
        path.join(appRoot, "bundled-pi-extension", "index.mjs"),
      );
    }).pipe(Effect.provide(NodePath.layer)),
  );

  it.effect("maps packaged Windows Skills outside app.asar and server.asar", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* resolveBundledSkillsRoot(
          String.raw`C:\Program Files\T3 Code\resources\app.asar\apps\server\dist`,
        ),
        String.raw`C:\Program Files\T3 Code\resources\bundled-skills`,
      );
      assert.equal(
        yield* resolveBundledSkillsRoot(
          String.raw`C:\Program Files\T3 Code\resources\server.asar\apps\server\dist`,
        ),
        String.raw`C:\Program Files\T3 Code\resources\bundled-skills`,
      );
      assert.equal(
        yield* resolveBundledPiMcpExtensionPath(
          String.raw`C:\Program Files\T3 Code\resources\app.asar\apps\server\dist`,
        ),
        String.raw`C:\Program Files\T3 Code\resources\bundled-pi-extension\index.mjs`,
      );
      assert.equal(
        yield* resolveBundledPiMcpExtensionPath(
          String.raw`C:\Program Files\T3 Code\resources\server.asar\apps\server\dist`,
        ),
        String.raw`C:\Program Files\T3 Code\resources\bundled-pi-extension\index.mjs`,
      );
    }).pipe(Effect.provide(NodePath.layerWin32)),
  );

  it.effect("registers the bundled root after the initialized notification", () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly kind: "notify" | "request";
        readonly method: string;
        readonly payload: unknown;
      }> = [];
      const client = {
        request: (method: string, payload: unknown) => {
          calls.push({ kind: "request", method, payload });
          return Effect.succeed(
            method === "initialize"
              ? {
                  userAgent: "codex/1.0.0",
                  codexHome: "/tmp/codex",
                  platformFamily: "unix",
                  platformOs: "macos",
                }
              : {},
          );
        },
        notify: (method: string, payload: unknown) => {
          calls.push({ kind: "notify", method, payload });
          return Effect.void;
        },
      } as unknown as CodexInitializationClient;

      const initialized = yield* initializeCodexAppServerWithBundledSkills(
        client,
        initializeParams,
        "/opt/t3/bundled-skills",
      );

      assert.equal(initialized.userAgent, "codex/1.0.0");
      assert.deepStrictEqual(calls, [
        { kind: "request", method: "initialize", payload: initializeParams },
        { kind: "notify", method: "initialized", payload: undefined },
        {
          kind: "request",
          method: "skills/extraRoots/set",
          payload: { extraRoots: ["/opt/t3/bundled-skills"] },
        },
      ]);
    }),
  );

  it.effect("continues when an older Codex does not implement extra roots", () =>
    Effect.gen(function* () {
      const client = {
        request: () =>
          Effect.fail(
            new CodexErrors.CodexAppServerRequestError({
              code: -32601,
              errorMessage: "Method not found: skills/extraRoots/set",
            }),
          ),
      } as unknown as Pick<CodexInitializationClient, "request">;

      yield* registerBundledSkillsExtraRoot(client, "/opt/t3/bundled-skills");
    }),
  );

  it.effect("propagates every extra-roots failure except method-not-found", () =>
    Effect.gen(function* () {
      const failure = new CodexErrors.CodexAppServerRequestError({
        code: -32602,
        errorMessage: "Invalid skills root",
      });
      const client = {
        request: () => Effect.fail(failure),
      } as unknown as Pick<CodexInitializationClient, "request">;

      const error = yield* registerBundledSkillsExtraRoot(client, "/opt/t3/bundled-skills").pipe(
        Effect.flip,
      );

      assert.strictEqual(error, failure);
    }),
  );
});
