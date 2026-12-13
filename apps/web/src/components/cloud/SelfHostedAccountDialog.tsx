import { useCloudAuth, useSelfHostedAuth } from "@t3tools/auth-provider";
import { SelfHostedApiError, type SelfHostedSessionDevice } from "@t3tools/selfhosted-client";
import { LaptopIcon, LogOutIcon, ServerIcon, ShieldCheckIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type FormEvent, useEffect, useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import type { MessageResolver } from "~/i18n/messages";
import { T3ConnectUserProfilePage } from "../clerk/T3ConnectUserProfilePage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";

export function formatSelfHostedAuthError(error: unknown, resolve: MessageResolver): string {
  if (error instanceof SelfHostedApiError) {
    switch (error.code) {
      case "invalid_credentials":
        return resolve(msg("Incorrect username, email, or password."));
      case "account_exists":
        return resolve(msg("An account with that email or username already exists."));
      case "registration_disabled":
        return resolve(msg("Account registration is disabled on this server."));
      case "invalid_server_url":
        return resolve(msg("Enter a valid http:// or https:// server URL."));
      default:
        return error.message || resolve(msg("Self-hosted server request failed."));
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return resolve(msg("Could not reach the self-hosted server. Check the URL and try again."));
}

export function defaultClientDeviceName(fallbackLabel: string): string {
  if (typeof navigator === "undefined") return fallbackLabel;
  const platform = navigator.platform?.trim();
  return platform ? `${fallbackLabel} (${platform})` : fallbackLabel;
}

function formatDeviceTimestamp(
  value: string,
  locale: string | undefined,
  resolve: MessageResolver,
): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return resolve(msg("Unknown date"));
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(parsed);
}

type ProfileTab = "account" | "t3-connect";

export function SelfHostedAccountDialog() {
  const selfHosted = useSelfHostedAuth();
  const cloudAuth = useCloudAuth();
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();

  const [identifier, setIdentifier] = useState("");
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [profileTab, setProfileTab] = useState<ProfileTab>("account");
  const [devices, setDevices] = useState<ReadonlyArray<SelfHostedSessionDevice>>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devicesLoadedKey, setDevicesLoadedKey] = useState<string | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [lastDialogKey, setLastDialogKey] = useState("closed:");

  const dialogView = selfHosted?.dialogView ?? "closed";
  const dialogInitialTab = selfHosted?.dialogInitialTab ?? null;
  const open = selfHosted !== null && dialogView !== "closed";
  const dialogKey = `${dialogView}:${dialogInitialTab ?? ""}`;
  if (dialogKey !== lastDialogKey) {
    setLastDialogKey(dialogKey);
    setFormError(null);
    if (dialogView === "profile") {
      setProfileTab(dialogInitialTab === "t3-connect" ? "t3-connect" : "account");
    }
  }

  const shouldLoadDevices =
    dialogView === "profile" &&
    profileTab === "account" &&
    selfHosted !== null &&
    cloudAuth.isSignedIn;
  const activeDevicesKey = shouldLoadDevices ? `${cloudAuth.accountId ?? ""}:${dialogKey}` : null;
  const isDevicesPending =
    devicesLoading || (activeDevicesKey !== null && devicesLoadedKey !== activeDevicesKey);

  const loadDevices = async () => {
    if (!selfHosted || !cloudAuth.isSignedIn) return;
    setDevicesLoading(true);
    setDevicesError(null);
    try {
      const listed = await selfHosted.listDevices();
      setDevices(listed);
      if (activeDevicesKey !== null) setDevicesLoadedKey(activeDevicesKey);
    } catch (error) {
      setDevicesError(formatSelfHostedAuthError(error, m));
      if (activeDevicesKey !== null) setDevicesLoadedKey(activeDevicesKey);
    } finally {
      setDevicesLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads active device sessions from the self-hosted server when the profile dialog opens
  useEffect(() => {
    if (!selfHosted || activeDevicesKey === null || devicesLoadedKey === activeDevicesKey) {
      return;
    }
    let cancelled = false;
    void selfHosted
      .listDevices()
      .then((listed) => {
        if (!cancelled) {
          setDevices(listed);
          setDevicesError(null);
          setDevicesLoadedKey(activeDevicesKey);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDevicesError(formatSelfHostedAuthError(error, m));
          setDevicesLoadedKey(activeDevicesKey);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeDevicesKey, devicesLoadedKey, m, selfHosted]);

  if (!selfHosted) return null;

  const handleAuthSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setFormError(null);
    setSubmitting(true);
    try {
      if (dialogView === "register") {
        await selfHosted.register({
          email: email.trim(),
          ...(username.trim() ? { username: username.trim() } : {}),
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          password,
          rememberMe,
          deviceLabel: defaultClientDeviceName(gt`T3 Code client`),
        });
        toastManager.add({
          type: "success",
          title: gt`Account created`,
          description: gt`Signed in to your self-hosted server.`,
        });
      } else {
        await selfHosted.login({
          identifier: identifier.trim(),
          password,
          rememberMe,
          deviceLabel: defaultClientDeviceName(gt`T3 Code client`),
        });
        toastManager.add({
          type: "success",
          title: gt`Signed in`,
          description: gt`Connected to your self-hosted server.`,
        });
      }
      setPassword("");
      selfHosted.closeDialog();
    } catch (error) {
      setFormError(formatSelfHostedAuthError(error, m));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevokeDevice = async (sessionId: string) => {
    if (revokingId !== null) return;
    setRevokingId(sessionId);
    try {
      await selfHosted.revokeDevice(sessionId);
      setDevices((current) => current.filter((device) => device.sessionId !== sessionId));
      toastManager.add({
        type: "success",
        title: gt`Device session revoked`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke session`,
        description: formatSelfHostedAuthError(error, m),
      });
    } finally {
      setRevokingId(null);
    }
  };

  const handleSignOut = async () => {
    setSubmitting(true);
    try {
      await selfHosted.logout();
      selfHosted.closeDialog();
      toastManager.add({
        type: "success",
        title: gt`Signed out`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) selfHosted.closeDialog();
      }}
    >
      {dialogView === "profile" ? (
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-3 pr-6">
              <div>
                <DialogTitle>
                  <T>Self-hosted account</T>
                </DialogTitle>
                {selfHosted.serverUrl ? (
                  <DialogDescription>{selfHosted.serverUrl}</DialogDescription>
                ) : null}
              </div>
              <ToggleGroup
                aria-label={gt`Self-hosted account sections`}
                value={[profileTab]}
                onValueChange={(next) => {
                  const picked = next[0];
                  if (picked === "account" || picked === "t3-connect") {
                    setProfileTab(picked);
                  }
                }}
              >
                <Toggle value="account">
                  <T>Account & devices</T>
                </Toggle>
                <Toggle value="t3-connect">
                  <T>Environments</T>
                </Toggle>
              </ToggleGroup>
            </div>
          </DialogHeader>
          <DialogPanel>
            {profileTab === "t3-connect" ? (
              <T3ConnectUserProfilePage />
            ) : (
              <div className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/24 px-4 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <ShieldCheckIcon className="size-4 shrink-0 text-success-foreground" />
                      <p className="truncate text-sm font-semibold text-foreground">
                        {cloudAuth.user?.displayName ??
                          cloudAuth.user?.username ??
                          cloudAuth.user?.email ??
                          gt`Signed-in user`}
                      </p>
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      {[
                        cloudAuth.user?.email,
                        cloudAuth.user?.username ? `@${cloudAuth.user.username}` : null,
                      ]
                        .filter((part): part is string => Boolean(part))
                        .join(" · ")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => void handleSignOut()}
                  >
                    <LogOutIcon className="size-3.5" />
                    <T>Sign out</T>
                  </Button>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 pb-2">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">
                        <T>Signed-in devices</T>
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        <T>Active client sessions authenticated against this server.</T>
                      </p>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isDevicesPending}
                      onClick={() => void loadDevices()}
                    >
                      <T>Refresh</T>
                    </Button>
                  </div>

                  {devicesError ? (
                    <p className="py-2 text-xs text-destructive-foreground" role="alert">
                      {devicesError}
                    </p>
                  ) : null}

                  {isDevicesPending && devices.length === 0 ? (
                    <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                      <Spinner size="sm" tone="muted" />
                      <T>Loading devices…</T>
                    </div>
                  ) : devices.length === 0 ? (
                    <p className="py-3 text-xs text-muted-foreground">
                      <T>No active device sessions found.</T>
                    </p>
                  ) : (
                    <ul className="divide-y divide-border rounded-lg border border-border">
                      {devices.map((device) => (
                        <li
                          key={device.sessionId}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="flex min-w-0 items-start gap-2.5">
                            <LaptopIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="truncate text-sm font-medium text-foreground">
                                  {device.label || gt`T3 Code client`}
                                </span>
                                {device.current ? (
                                  <Badge variant="success" size="sm">
                                    <T>Current</T>
                                  </Badge>
                                ) : null}
                              </div>
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                <T>
                                  Last active{" "}
                                  <Var>{formatDeviceTimestamp(device.lastUsedAt, locale, m)}</Var>
                                </T>
                              </p>
                            </div>
                          </div>
                          {device.current ? null : (
                            <Button
                              size="xs"
                              variant="destructive-outline"
                              disabled={revokingId !== null}
                              onClick={() => void handleRevokeDevice(device.sessionId)}
                            >
                              {revokingId === device.sessionId ? gt`Revoking…` : gt`Revoke`}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Close</T>
            </DialogClose>
          </DialogFooter>
        </DialogPopup>
      ) : (
        <DialogPopup className="max-w-md">
          <form onSubmit={(event) => void handleAuthSubmit(event)}>
            <DialogHeader>
              <DialogTitle>
                {dialogView === "register" ? (
                  <T>Create self-hosted account</T>
                ) : (
                  <T>Sign in to self-hosted server</T>
                )}
              </DialogTitle>
              <DialogDescription>
                {selfHosted.serverUrl ? (
                  <span className="inline-flex items-center gap-1.5">
                    <ServerIcon className="size-3.5 shrink-0" />
                    <span>{selfHosted.serverUrl}</span>
                  </span>
                ) : (
                  <T>Configure your self-hosted server URL in Settings first.</T>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3.5">
                {dialogView === "register" ? (
                  <>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground">
                        <T>Email</T>
                      </span>
                      <Input
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(event) => setEmail(event.currentTarget.value)}
                        placeholder={gt`admin@example.com`}
                        disabled={submitting}
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground">
                        <T>Username (optional)</T>
                      </span>
                      <Input
                        type="text"
                        autoComplete="username"
                        value={username}
                        onChange={(event) => setUsername(event.currentTarget.value)}
                        placeholder={gt`admin`}
                        disabled={submitting}
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground">
                        <T>Display name (optional)</T>
                      </span>
                      <Input
                        type="text"
                        autoComplete="name"
                        value={displayName}
                        onChange={(event) => setDisplayName(event.currentTarget.value)}
                        placeholder={gt`Admin`}
                        disabled={submitting}
                      />
                    </label>
                  </>
                ) : (
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-foreground">
                      <T>Username or email</T>
                    </span>
                    <Input
                      type="text"
                      autoComplete="username"
                      required
                      value={identifier}
                      onChange={(event) => setIdentifier(event.currentTarget.value)}
                      placeholder={gt`admin@example.com`}
                      disabled={submitting}
                    />
                  </label>
                )}

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-foreground">
                    <T>Password</T>
                  </span>
                  <Input
                    type="password"
                    autoComplete={dialogView === "register" ? "new-password" : "current-password"}
                    required
                    minLength={dialogView === "register" ? 8 : 1}
                    value={password}
                    onChange={(event) => setPassword(event.currentTarget.value)}
                    disabled={submitting}
                  />
                </label>

                <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={rememberMe}
                    onCheckedChange={(checked) => setRememberMe(checked === true)}
                    disabled={submitting}
                  />
                  <T>Keep me signed in</T>
                </label>

                {formError ? (
                  <p className="text-xs text-destructive-foreground" role="alert">
                    {formError}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={submitting}
                onClick={() =>
                  selfHosted.openDialog(dialogView === "register" ? "sign-in" : "register")
                }
              >
                {dialogView === "register" ? (
                  <T>Have an account? Sign in</T>
                ) : (
                  <T>Create account</T>
                )}
              </Button>
              <Button type="submit" disabled={submitting || !selfHosted.serverUrl}>
                {submitting ? (
                  <>
                    <Spinner size="sm" />
                    {dialogView === "register" ? gt`Creating…` : gt`Signing in…`}
                  </>
                ) : dialogView === "register" ? (
                  gt`Create account`
                ) : (
                  gt`Sign in`
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      )}
    </Dialog>
  );
}
