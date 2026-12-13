import { normalizeSelfHostedServerUrl } from "@t3tools/selfhosted-client";
import {
  createMemoryStorage,
  type KeyValueStorage,
  SelfHostedAuthClient,
  type SelfHostedAuthSession,
  type SelfHostedConnectionTestResult,
  type SelfHostedLoginInput,
  type SelfHostedRegisterInput,
  type SelfHostedSessionDevice,
} from "@t3tools/selfhosted-client";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

export type ConnectionMode = "official" | "selfhosted" | "local";

export interface ConnectionModeSettings {
  readonly mode: ConnectionMode;
  readonly selfHostedServerUrl: string;
}

export interface ConnectionModeStoreOptions {
  readonly officialAvailable: boolean | (() => boolean);
  readonly defaultSelfHostedServerUrl?: string;
  readonly storage?: KeyValueStorage;
}

const CONNECTION_MODE_STORAGE_KEY = "t3code:connection-mode:v1";

function defaultStorage(): KeyValueStorage {
  if (typeof window !== "undefined") {
    try {
      if (window.localStorage) return window.localStorage;
    } catch {}
  }
  return createMemoryStorage();
}

function isConnectionMode(value: unknown): value is ConnectionMode {
  return value === "official" || value === "selfhosted" || value === "local";
}

export class ConnectionModeStore {
  private readonly readOfficialAvailable: () => boolean;
  private readonly storage: KeyValueStorage;
  private readonly listeners = new Set<() => void>();
  private explicitMode: ConnectionMode | null = null;
  private state: ConnectionModeSettings;

  constructor(options: ConnectionModeStoreOptions) {
    this.readOfficialAvailable =
      typeof options.officialAvailable === "function"
        ? options.officialAvailable
        : () => options.officialAvailable === true;
    this.storage = options.storage ?? defaultStorage();
    this.state = this.loadInitialState(options.defaultSelfHostedServerUrl ?? "");
  }

  get officialAvailable(): boolean {
    return this.readOfficialAvailable();
  }

  get hasExplicitModeSelection(): boolean {
    return this.explicitMode !== null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ConnectionModeSettings => this.state;

  setMode(mode: ConnectionMode): void {
    const resolvedMode = mode === "official" && !this.officialAvailable ? "local" : mode;
    this.explicitMode = resolvedMode;
    if (this.state.mode === resolvedMode) {
      this.persist();
      return;
    }
    this.state = { ...this.state, mode: resolvedMode };
    this.persist();
    this.emit();
  }

  setSelfHostedServerUrl(rawServerUrl: string): void {
    const trimmed = rawServerUrl.trim();
    const normalized = normalizeSelfHostedServerUrl(trimmed) ?? trimmed;
    if (this.state.selfHostedServerUrl === normalized) return;
    this.state = { ...this.state, selfHostedServerUrl: normalized };
    this.persist();
    this.emit();
  }

  update(next: Partial<ConnectionModeSettings>): void {
    const nextMode =
      next.mode !== undefined
        ? next.mode === "official" && !this.officialAvailable
          ? "local"
          : next.mode
        : this.state.mode;
    if (next.mode !== undefined) {
      this.explicitMode = nextMode;
    }
    const rawUrl = next.selfHostedServerUrl ?? this.state.selfHostedServerUrl;
    const trimmedUrl = rawUrl.trim();
    const nextUrl = normalizeSelfHostedServerUrl(trimmedUrl) ?? trimmedUrl;
    if (this.state.mode === nextMode && this.state.selfHostedServerUrl === nextUrl) {
      return;
    }
    this.state = {
      mode: nextMode,
      selfHostedServerUrl: nextUrl,
    };
    this.persist();
    this.emit();
  }

  private loadInitialState(defaultSelfHostedServerUrl: string): ConnectionModeSettings {
    const defaultMode: ConnectionMode = this.officialAvailable ? "official" : "local";
    const raw = this.storage.getItem(CONNECTION_MODE_STORAGE_KEY);
    if (!raw) {
      return {
        mode: defaultMode,
        selfHostedServerUrl: defaultSelfHostedServerUrl,
      };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) {
        return { mode: defaultMode, selfHostedServerUrl: defaultSelfHostedServerUrl };
      }
      const record = parsed as Record<string, unknown>;
      if (isConnectionMode(record.mode)) {
        this.explicitMode =
          record.mode === "official" && !this.officialAvailable ? "local" : record.mode;
      }
      const mode = this.explicitMode ?? defaultMode;
      const selfHostedServerUrl =
        typeof record.selfHostedServerUrl === "string"
          ? record.selfHostedServerUrl
          : defaultSelfHostedServerUrl;
      return { mode, selfHostedServerUrl };
    } catch {
      return {
        mode: defaultMode,
        selfHostedServerUrl: defaultSelfHostedServerUrl,
      };
    }
  }

  private persist(): void {
    try {
      this.storage.setItem(CONNECTION_MODE_STORAGE_KEY, JSON.stringify(this.state));
    } catch {}
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export interface CloudAuthUser {
  readonly id: string;
  readonly email: string | null;
  readonly username: string | null;
  readonly displayName: string | null;
  readonly imageUrl: string | null;
}

export type ManagedEndpointProviderSelection = "cloudflare_tunnel" | "t3_relay";

export interface CloudAuthState {
  readonly mode: ConnectionMode;
  readonly officialAvailable: boolean;
  readonly isConfigured: boolean;
  readonly isLoaded: boolean;
  readonly loadFailed: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly accountId: string | null;
  readonly user: CloudAuthUser | null;
  readonly relayUrl: string | null;
  readonly allowInsecureRelayUrl: boolean;
  readonly endpointProviderKind: ManagedEndpointProviderSelection;
  readonly getToken: (options?: {
    readonly skipCache?: boolean;
    readonly template?: string;
  }) => Promise<string | null>;
  readonly openSignIn: (options?: { readonly redirectUrl?: string }) => void;
  readonly openUserProfile: (page?: string) => void;
  readonly signOut: () => Promise<void>;
}

const noopAsync = async () => null;
const noopVoidAsync = async () => {};
const noop = () => {};

export const DEFAULT_LOCAL_CLOUD_AUTH_STATE: CloudAuthState = {
  mode: "local",
  officialAvailable: false,
  isConfigured: false,
  isLoaded: true,
  loadFailed: false,
  isSignedIn: false,
  userId: null,
  accountId: null,
  user: null,
  relayUrl: null,
  allowInsecureRelayUrl: false,
  endpointProviderKind: "cloudflare_tunnel",
  getToken: noopAsync,
  openSignIn: noop,
  openUserProfile: noop,
  signOut: noopVoidAsync,
};

const CloudAuthContext = createContext<CloudAuthState>(DEFAULT_LOCAL_CLOUD_AUTH_STATE);
const ConnectionModeStoreContext = createContext<ConnectionModeStore | null>(null);

export type SelfHostedDialogView = "closed" | "sign-in" | "register" | "profile";

export interface SelfHostedAuthController {
  readonly serverUrl: string | null;
  readonly isLoaded: boolean;
  readonly session: SelfHostedAuthSession | null;
  readonly dialogView: SelfHostedDialogView;
  readonly dialogInitialTab: string | null;
  readonly openDialog: (view: Exclude<SelfHostedDialogView, "closed">, tab?: string) => void;
  readonly closeDialog: () => void;
  readonly testConnection: (serverUrl?: string) => Promise<SelfHostedConnectionTestResult>;
  readonly login: (
    input: SelfHostedLoginInput & { readonly serverUrl?: string },
  ) => Promise<SelfHostedAuthSession>;
  readonly register: (
    input: SelfHostedRegisterInput & { readonly serverUrl?: string },
  ) => Promise<SelfHostedAuthSession>;
  readonly logout: () => Promise<void>;
  readonly listDevices: () => Promise<ReadonlyArray<SelfHostedSessionDevice>>;
  readonly revokeDevice: (sessionId: string) => Promise<void>;
}

const SelfHostedAuthControllerContext = createContext<SelfHostedAuthController | null>(null);

export function ConnectionModeProvider({
  store,
  children,
}: {
  readonly store: ConnectionModeStore;
  readonly children: ReactNode;
}) {
  return (
    <ConnectionModeStoreContext.Provider value={store}>
      {children}
    </ConnectionModeStoreContext.Provider>
  );
}

export function useConnectionModeStore(): ConnectionModeStore | null {
  return useContext(ConnectionModeStoreContext);
}

const FALLBACK_MODE_SETTINGS: ConnectionModeSettings = {
  mode: "local",
  selfHostedServerUrl: "",
};

const subscribeFallback = () => noop;
const getFallbackModeSettings = () => FALLBACK_MODE_SETTINGS;

export function useConnectionMode(): {
  readonly mode: ConnectionMode;
  readonly selfHostedServerUrl: string;
  readonly officialAvailable: boolean;
  readonly setMode: (mode: ConnectionMode) => void;
  readonly setSelfHostedServerUrl: (url: string) => void;
  readonly update: (next: Partial<ConnectionModeSettings>) => void;
} {
  const store = useContext(ConnectionModeStoreContext);
  const settings = useSyncExternalStore(
    store ? store.subscribe : subscribeFallback,
    store ? store.getSnapshot : getFallbackModeSettings,
    store ? store.getSnapshot : getFallbackModeSettings,
  );
  return {
    mode: settings.mode,
    selfHostedServerUrl: settings.selfHostedServerUrl,
    officialAvailable: store?.officialAvailable ?? false,
    setMode: (mode) => store?.setMode(mode),
    setSelfHostedServerUrl: (url) => store?.setSelfHostedServerUrl(url),
    update: (next) => store?.update(next),
  };
}

export function CloudAuthProvider({
  value,
  children,
}: {
  readonly value: CloudAuthState;
  readonly children: ReactNode;
}) {
  return <CloudAuthContext.Provider value={value}>{children}</CloudAuthContext.Provider>;
}

export function useCloudAuth(): CloudAuthState {
  return useContext(CloudAuthContext);
}

export function useSelfHostedAuth(): SelfHostedAuthController | null {
  return useContext(SelfHostedAuthControllerContext);
}

export function LocalModeAuthProvider({
  officialAvailable,
  onOpenSettings,
  children,
}: {
  readonly officialAvailable: boolean;
  readonly onOpenSettings?: () => void;
  readonly children: ReactNode;
}) {
  const state: CloudAuthState = {
    ...DEFAULT_LOCAL_CLOUD_AUTH_STATE,
    officialAvailable,
    openSignIn: onOpenSettings ?? noop,
    openUserProfile: onOpenSettings ? () => onOpenSettings() : noop,
  };
  return <CloudAuthProvider value={state}>{children}</CloudAuthProvider>;
}

export function scopedSelfHostedAccountId(serverUrl: string, userId: string): string {
  return `selfhosted:${serverUrl}:${userId}`;
}

export function SelfHostedModeAuthProvider({
  serverUrl: rawServerUrl,
  officialAvailable,
  client: providedClient,
  onConfigureServer,
  children,
}: {
  readonly serverUrl: string;
  readonly officialAvailable: boolean;
  readonly client?: SelfHostedAuthClient;
  readonly onConfigureServer?: () => void;
  readonly children: ReactNode;
}) {
  const normalizedUrl = normalizeSelfHostedServerUrl(rawServerUrl);
  const [defaultClient] = useState(
    () => new SelfHostedAuthClient({ initialServerUrl: normalizedUrl }),
  );
  const client = providedClient ?? defaultClient;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the external SelfHostedAuthClient pointed at the active server URL so credentials stay isolated per server
  useEffect(() => {
    client.setServerUrl(normalizedUrl);
  }, [client, normalizedUrl]);

  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const [dialogState, setDialogState] = useState<{
    readonly view: SelfHostedDialogView;
    readonly tab: string | null;
  }>({ view: "closed", tab: null });

  const session = snapshot.serverUrl === normalizedUrl ? snapshot.session : null;
  const user: CloudAuthUser | null = session
    ? {
        id: session.user.id,
        email: session.user.email,
        username: session.user.username,
        displayName: session.user.displayName,
        imageUrl: null,
      }
    : null;

  const openDialog = (view: Exclude<SelfHostedDialogView, "closed">, tab?: string) => {
    if (!normalizedUrl && onConfigureServer) {
      onConfigureServer();
      return;
    }
    setDialogState({ view, tab: tab ?? null });
  };

  const closeDialog = () => {
    setDialogState({ view: "closed", tab: null });
  };

  const controller: SelfHostedAuthController = {
    serverUrl: normalizedUrl,
    isLoaded: snapshot.isLoaded,
    session,
    dialogView: dialogState.view,
    dialogInitialTab: dialogState.tab,
    openDialog,
    closeDialog,
    testConnection: (url) => client.testConnection(url),
    login: (input) => client.login(input),
    register: (input) => client.register(input),
    logout: () => client.logout(),
    listDevices: () => client.listDevices(),
    revokeDevice: (sessionId) => client.revokeDevice(sessionId),
  };

  const authState: CloudAuthState = {
    mode: "selfhosted",
    officialAvailable,
    isConfigured: normalizedUrl !== null,
    isLoaded: snapshot.isLoaded,
    loadFailed: false,
    isSignedIn: session !== null,
    userId: session?.user.id ?? null,
    accountId:
      normalizedUrl !== null && session !== null
        ? scopedSelfHostedAccountId(normalizedUrl, session.user.id)
        : null,
    user,
    relayUrl: normalizedUrl,
    allowInsecureRelayUrl: true,
    endpointProviderKind: "t3_relay",
    getToken: (options) =>
      client.getValidAccessToken(
        options?.skipCache !== undefined ? { skipCache: options.skipCache } : undefined,
      ),
    openSignIn: () => openDialog("sign-in"),
    openUserProfile: (page) => openDialog("profile", page),
    signOut: () => client.logout(),
  };

  return (
    <SelfHostedAuthControllerContext.Provider value={controller}>
      <CloudAuthProvider value={authState}>{children}</CloudAuthProvider>
    </SelfHostedAuthControllerContext.Provider>
  );
}
