import {
  type ConnectionMode,
  useCloudAuth,
  useConnectionMode,
  useSelfHostedAuth,
} from "@t3tools/auth-provider";
import { normalizeSelfHostedServerUrl } from "@t3tools/selfhosted-client";
import {
  CheckCircle2Icon,
  LogOutIcon,
  ServerIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { type FormEvent, useState } from "react";

import { cn } from "~/lib/utils";
import {
  defaultClientDeviceName,
  formatSelfHostedAuthError,
} from "../cloud/SelfHostedAccountDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type ConnectionProbeState =
  | { readonly status: "idle" }
  | { readonly status: "testing" }
  | {
      readonly status: "ok";
      readonly serverUrl: string;
      readonly allowRegistration: boolean;
    }
  | {
      readonly status: "error";
      readonly message: string;
    };

function ModeOptionCard({
  value,
  selected,
  disabled = false,
  title,
  description,
  badge,
  onSelect,
}: {
  readonly value: ConnectionMode;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly title: string;
  readonly description: string;
  readonly badge?: string;
  readonly onSelect: (mode: ConnectionMode) => void;
}) {
  return (
    <label
      className={cn(
        "flex items-start gap-3 rounded-lg border px-3.5 py-3 transition-colors",
        disabled
          ? "cursor-not-allowed border-border/60 bg-muted/16 opacity-60"
          : "cursor-pointer hover:bg-accent/40",
        selected && !disabled ? "border-primary bg-primary/8" : "border-border",
      )}
      onClick={() => {
        if (!disabled) onSelect(value);
      }}
    >
      <Radio value={value} disabled={disabled} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">{title}</span>
          {badge ? (
            <Badge variant="outline" size="sm">
              {badge}
            </Badge>
          ) : null}
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
    </label>
  );
}

export function AccountRemoteConnectionSection() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { mode, selfHostedServerUrl, officialAvailable, setMode, setSelfHostedServerUrl } =
    useConnectionMode();
  const cloudAuth = useCloudAuth();
  const selfHosted = useSelfHostedAuth();

  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const urlInput = draftUrl ?? selfHostedServerUrl;
  const [probe, setProbe] = useState<ConnectionProbeState>({ status: "idle" });
  const [authAction, setAuthAction] = useState<"login" | "register" | null>(null);
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const commitServerUrl = (): string | null => {
    const trimmed = urlInput.trim();
    const normalized = normalizeSelfHostedServerUrl(trimmed);
    setSelfHostedServerUrl(trimmed);
    setDraftUrl(null);
    return normalized;
  };

  const handleTestConnection = async () => {
    if (!selfHosted) return;
    const normalized = commitServerUrl();
    if (!normalized) {
      setProbe({
        status: "error",
        message: gt`Enter a valid http:// or https:// server URL.`,
      });
      return;
    }
    setProbe({ status: "testing" });
    const result = await selfHosted.testConnection(normalized);
    if (result.ok) {
      setProbe({
        status: "ok",
        serverUrl: result.serverUrl ?? normalized,
        allowRegistration: result.allowRegistration,
      });
    } else {
      setProbe({
        status: "error",
        message: result.errorMessage || gt`Could not connect to this server.`,
      });
    }
  };

  const runInlineAuth = async (kind: "login" | "register") => {
    if (!selfHosted || authAction !== null) return;
    setAuthError(null);
    const normalized = commitServerUrl();
    if (!normalized) {
      setAuthError(gt`Enter a valid http:// or https:// server URL.`);
      return;
    }
    const trimmedId = identifier.trim();
    if (!trimmedId || !password) {
      setAuthError(gt`Enter your username or email and password.`);
      return;
    }
    if (kind === "register" && !trimmedId.includes("@")) {
      setAuthError(gt`Enter an email address to register a new account.`);
      return;
    }

    setAuthAction(kind);
    try {
      if (kind === "register") {
        await selfHosted.register({
          serverUrl: normalized,
          email: trimmedId,
          password,
          rememberMe,
          deviceLabel: defaultClientDeviceName(gt`T3 Code client`),
        });
        toastManager.add({
          type: "success",
          title: gt`Account created`,
          description: gt`Signed in to ${{ serverUrl: normalized }}.`,
        });
      } else {
        await selfHosted.login({
          serverUrl: normalized,
          identifier: trimmedId,
          password,
          rememberMe,
          deviceLabel: defaultClientDeviceName(gt`T3 Code client`),
        });
        toastManager.add({
          type: "success",
          title: gt`Signed in`,
          description: gt`Connected to ${{ serverUrl: normalized }}.`,
        });
      }
      setPassword("");
      setProbe({
        status: "ok",
        serverUrl: normalized,
        allowRegistration: true,
      });
    } catch (error) {
      setAuthError(formatSelfHostedAuthError(error, m));
    } finally {
      setAuthAction(null);
    }
  };

  const handleSignInFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runInlineAuth("login");
  };

  return (
    <SettingsSection
      {...searchableSetting("account-remote-connection")}
      title={gt`Account & remote connection`}
    >
      <div className="space-y-4 px-3 py-3.5 sm:px-4">
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Connection mode</T>
          </p>
          <RadioGroup
            aria-label={gt`Connection mode`}
            value={mode}
            onValueChange={(nextValue) => {
              if (nextValue === "official" || nextValue === "selfhosted" || nextValue === "local") {
                setMode(nextValue);
              }
            }}
          >
            <ModeOptionCard
              value="official"
              selected={mode === "official"}
              disabled={!officialAvailable}
              title={gt`T3 Code Official Service`}
              description={
                officialAvailable
                  ? gt`Use the official T3 Connect service.`
                  : gt`Not configured in this build. Use a self-hosted server or local-only mode.`
              }
              onSelect={setMode}
            />
            <ModeOptionCard
              value="selfhosted"
              selected={mode === "selfhosted"}
              title={gt`Self-hosted server`}
              description={gt`Use your own private server for account sign-in, device management, and remote tunnels.`}
              onSelect={setMode}
            />
            <ModeOptionCard
              value="local"
              selected={mode === "local"}
              title={gt`Local-only mode`}
              description={gt`No cloud sign-in required. Run locally and pair machines directly.`}
              onSelect={setMode}
            />
          </RadioGroup>
        </div>

        {mode === "official" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3.5 py-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">
                {cloudAuth.isSignedIn
                  ? (cloudAuth.user?.displayName ??
                    cloudAuth.user?.email ??
                    gt`Signed in to T3 Connect`)
                  : gt`T3 Connect official account`}
              </p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {cloudAuth.isSignedIn
                  ? (cloudAuth.user?.email ?? gt`Connected to official T3 Connect relay.`)
                  : gt`Sign in to sync environments across your devices.`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {cloudAuth.isSignedIn ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => cloudAuth.openUserProfile("t3-connect")}
                  >
                    <T>Manage account</T>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void cloudAuth.signOut()}>
                    <T>Sign out</T>
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  disabled={!cloudAuth.isLoaded}
                  onClick={() => cloudAuth.openSignIn()}
                >
                  <T>Sign in</T>
                </Button>
              )}
            </div>
          </div>
        ) : null}

        {mode === "selfhosted" ? (
          <div className="space-y-4 border-t border-border/70 pt-4">
            <div className="space-y-1.5">
              <label
                htmlFor="selfhosted-server-url-input"
                className="block text-xs font-medium text-foreground"
              >
                <T>Server URL</T>
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="selfhosted-server-url-input"
                  className="flex-1"
                  type="url"
                  value={urlInput}
                  onChange={(event) => {
                    setDraftUrl(event.currentTarget.value);
                    if (probe.status !== "idle") setProbe({ status: "idle" });
                  }}
                  onBlur={() => {
                    if (urlInput.trim() !== selfHostedServerUrl) {
                      commitServerUrl();
                    }
                  }}
                  placeholder={gt`https://t3.example.com`}
                  disabled={authAction !== null}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={probe.status === "testing" || authAction !== null}
                  onClick={() => void handleTestConnection()}
                >
                  {probe.status === "testing" ? (
                    <>
                      <Spinner size="sm" />
                      <T>Testing…</T>
                    </>
                  ) : (
                    <T>Test connection</T>
                  )}
                </Button>
              </div>

              {probe.status === "ok" ? (
                <p className="flex items-center gap-1.5 pt-1 text-xs text-success-foreground">
                  <CheckCircle2Icon className="size-3.5 shrink-0" />
                  <span>
                    <T>Server connection healthy</T>
                    {!probe.allowRegistration ? ` · ${gt`Registration disabled`}` : ""}
                  </span>
                </p>
              ) : probe.status === "error" ? (
                <p
                  className="flex items-center gap-1.5 pt-1 text-xs text-destructive-foreground"
                  role="alert"
                >
                  <XCircleIcon className="size-3.5 shrink-0" />
                  <span>{probe.message}</span>
                </p>
              ) : null}
            </div>

            {cloudAuth.isSignedIn ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3.5 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <ShieldCheckIcon className="size-4 shrink-0 text-success-foreground" />
                    <span className="truncate text-sm font-medium text-foreground">
                      {cloudAuth.user?.displayName ??
                        cloudAuth.user?.username ??
                        cloudAuth.user?.email ??
                        gt`Signed in`}
                    </span>
                    <Badge variant="success" size="sm">
                      <T>Connected</T>
                    </Badge>
                  </div>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {cloudAuth.relayUrl ? (
                      <T>
                        Signed in on <Var>{cloudAuth.relayUrl}</Var>
                      </T>
                    ) : null}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => cloudAuth.openUserProfile("account")}
                  >
                    <T>Account & devices</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => cloudAuth.openUserProfile("t3-connect")}
                  >
                    <ServerIcon className="size-3.5" />
                    <T>Environments</T>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void cloudAuth.signOut()}>
                    <LogOutIcon className="size-3.5" />
                    <T>Sign out</T>
                  </Button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={handleSignInFormSubmit}
                className="space-y-3 rounded-lg border border-border bg-muted/16 p-3.5"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Username or email</T>
                    </span>
                    <Input
                      type="text"
                      autoComplete="username"
                      value={identifier}
                      onChange={(event) => setIdentifier(event.currentTarget.value)}
                      placeholder={gt`admin@example.com`}
                      disabled={authAction !== null}
                    />
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Password</T>
                    </span>
                    <Input
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.currentTarget.value)}
                      disabled={authAction !== null}
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      checked={rememberMe}
                      onCheckedChange={(checked) => setRememberMe(checked === true)}
                      disabled={authAction !== null}
                    />
                    <T>Keep me signed in</T>
                  </label>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="submit" size="sm" disabled={authAction !== null}>
                      {authAction === "login" ? (
                        <>
                          <Spinner size="sm" />
                          <T>Signing in…</T>
                        </>
                      ) : (
                        <T>Sign in</T>
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={authAction !== null}
                      onClick={() => void runInlineAuth("register")}
                    >
                      {authAction === "register" ? (
                        <>
                          <Spinner size="sm" />
                          <T>Creating…</T>
                        </>
                      ) : (
                        <T>Create account</T>
                      )}
                    </Button>
                  </div>
                </div>

                {authError ? (
                  <p className="text-xs text-destructive-foreground" role="alert">
                    {authError}
                  </p>
                ) : null}
              </form>
            )}
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
