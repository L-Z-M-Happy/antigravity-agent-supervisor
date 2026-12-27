/**
 * Minimal, zero-dependency MCP Apps (2026-01-26) JSON-RPC 2.0 postMessage client.
 * Speaks the exact wire protocol of @modelcontextprotocol/ext-apps without bundling
 * ~529 KB of zod/v4 + full @modelcontextprotocol/client into the inline iframe HTML.
 */

const PROTOCOL_VERSION = '2026-01-26';

export interface AppInfo {
  name: string;
  version: string;
}

export interface ToolCallResult {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
  timeoutMs: number;
  resetOnProgress: boolean;
}

export function applyDocumentTheme(theme: 'light' | 'dark'): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export class App {
  private readonly appInfo: AppInfo;
  private readonly appCapabilities: Record<string, unknown>;
  private readonly target: Window;
  private seq = 0;
  private connected = false;
  private initialized = false;
  private hostCapabilities: Record<string, unknown> | undefined;
  private hostInfo: Record<string, unknown> | undefined;
  private hostContext: Record<string, unknown> = {};
  private pending = new Map<number | string, PendingRpc>();
  private resizeObserver: ResizeObserver | null = null;
  private resizeRafId: number | null = null;
  private emitSizeNow: (() => void) | null = null;
  private messageListener: ((ev: MessageEvent) => void) | null = null;

  ontoolinput?: (params: Record<string, unknown>) => void;
  ontoolinputpartial?: (params: Record<string, unknown>) => void;
  ontoolresult?: (params: Record<string, unknown>) => void;
  ontoolcancelled?: (params: Record<string, unknown>) => void;
  onhostcontextchanged?: (params: Record<string, unknown>) => void;
  onteardown?: (params: Record<string, unknown>) => void;

  constructor(appInfo: AppInfo, appCapabilities: Record<string, unknown> = {}) {
    this.appInfo = appInfo;
    this.appCapabilities = appCapabilities;
    this.target = window.parent;
  }

  getHostCapabilities(): Record<string, unknown> | undefined {
    return this.hostCapabilities;
  }

  getHostVersion(): Record<string, unknown> | undefined {
    return this.hostInfo;
  }

  getHostContext(): Record<string, unknown> {
    return this.hostContext;
  }

  private isTrueInlineContainer(): boolean {
    // Antigravity reports displayMode: "inline" on ALL surfaces (inline, side pane, and global view),
    // but ONLY sets containerDimensions.maxHeight on actual inline conversation cards!
    const dims = this.hostContext?.containerDimensions as { maxHeight?: unknown } | undefined;
    return this.hostContext?.displayMode === 'inline' && typeof dims?.maxHeight === 'number' && dims.maxHeight > 0;
  }

  private syncDisplayModeClass(): void {
    document.documentElement.classList.toggle('is-inline-mode', this.isTrueInlineContainer());
  }

  private post(message: Record<string, unknown>): void {
    this.target.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }

  private handleMessage(ev: MessageEvent): void {
    if (this.target !== window && ev.source !== this.target) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    const hasId = 'id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string');
    const method = typeof msg.method === 'string' ? msg.method : '';

    // 1. JSON-RPC Response to our request
    if (hasId && !method) {
      const id = msg.id as number | string;
      const entry = this.pending.get(id);
      if (!entry) return;
      window.clearTimeout(entry.timer);
      this.pending.delete(id);
      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const err = msg.error as { message?: string; code?: number };
        entry.reject(new Error(err.message || `MCP RPC error (${err.code ?? 'unknown'})`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Host -> App JSON-RPC Request
    if (hasId && method) {
      const id = msg.id as number | string;
      const reqParams = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      if (method === 'ping') {
        this.post({ id, result: {} });
      } else if (method === 'ui/resource-teardown') {
        try {
          this.onteardown?.(reqParams);
        } catch {
          // ignore teardown handler errors
        }
        this.post({ id, result: {} });
        this.close();
      } else {
        this.post({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
      return;
    }

    // 3. Host -> App Notification
    if (!method) return;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
    switch (method) {
      case 'notifications/progress': {
        const token = params.progressToken;
        if (typeof token === 'number' || typeof token === 'string') {
          const entry = this.pending.get(token);
          if (entry && entry.resetOnProgress) {
            window.clearTimeout(entry.timer);
            entry.timer = window.setTimeout(() => {
              this.pending.delete(token);
              entry.reject(new Error('MCP 请求超时'));
            }, entry.timeoutMs);
          }
        } else {
          for (const [id, entry] of this.pending) {
            if (!entry.resetOnProgress) continue;
            window.clearTimeout(entry.timer);
            entry.timer = window.setTimeout(() => {
              this.pending.delete(id);
              entry.reject(new Error('MCP 请求超时'));
            }, entry.timeoutMs);
          }
        }
        break;
      }
      case 'ui/notifications/tool-input':
        this.ontoolinput?.(params);
        break;
      case 'ui/notifications/tool-input-partial':
        this.ontoolinputpartial?.(params);
        break;
      case 'ui/notifications/tool-result':
        this.ontoolresult?.(params);
        break;
      case 'ui/notifications/tool-cancelled':
        this.ontoolcancelled?.(params);
        break;
      case 'ui/notifications/host-context-changed':
        this.hostContext = { ...this.hostContext, ...params };
        this.syncDisplayModeClass();
        this.emitSizeNow?.();
        this.onhostcontextchanged?.(params);
        break;
      default:
        break;
    }
  }

  private sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs = 60_000,
    resetOnProgress = false,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq;
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求 ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        timeoutMs,
        resetOnProgress,
      });
      const wireParams =
        resetOnProgress && params
          ? {
              ...params,
              _meta: {
                ...(params._meta && typeof params._meta === 'object' ? (params._meta as Record<string, unknown>) : {}),
                progressToken: id,
              },
            }
          : params;
      try {
        this.post(wireParams !== undefined ? { id, method, params: wireParams } : { id, method });
      } catch (err) {
        window.clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    this.post(params !== undefined ? { method, params } : { method });
  }

  private setupSizeChangedNotifications(): void {
    if (typeof ResizeObserver === 'undefined') return;
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const emit = () => {
      if (scheduled || !this.connected) return;
      scheduled = true;
      this.resizeRafId = window.requestAnimationFrame(() => {
        this.resizeRafId = null;
        scheduled = false;
        if (!this.connected) return;
        const isInline = this.isTrueInlineContainer();
        const w = Math.ceil(window.innerWidth);
        let h: number;
        if (isInline) {
          const root = document.documentElement;
          const prevH = root.style.height;
          root.style.height = 'max-content';
          h = Math.ceil(root.getBoundingClientRect().height);
          root.style.height = prevH;
        } else {
          h = Math.ceil(document.documentElement.getBoundingClientRect().height);
        }
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          this.sendNotification('ui/notifications/size-changed', { width: w, height: h });
        }
      });
    };
    this.emitSizeNow = emit;
    emit();
    this.resizeObserver = new ResizeObserver(emit);
    this.resizeObserver.observe(document.documentElement);
    if (document.body) this.resizeObserver.observe(document.body);
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.connected = true;
    this.initialized = false;
    this.messageListener = (ev: MessageEvent) => this.handleMessage(ev);
    window.addEventListener('message', this.messageListener);

    try {
      const res = (await this.sendRequest<Record<string, unknown>>(
        'ui/initialize',
        {
          appCapabilities: this.appCapabilities,
          appInfo: this.appInfo,
          protocolVersion: PROTOCOL_VERSION,
        },
        15_000,
        false,
      )) as Record<string, unknown> | undefined;

      if (!res || typeof res !== 'object') {
        throw new Error('Host returned invalid ui/initialize result');
      }
      this.hostCapabilities = res.hostCapabilities as Record<string, unknown> | undefined;
      this.hostInfo = res.hostInfo as Record<string, unknown> | undefined;
      if (res.hostContext && typeof res.hostContext === 'object') {
        this.hostContext = res.hostContext as Record<string, unknown>;
      }
      this.syncDisplayModeClass();
      this.sendNotification('ui/notifications/initialized');
      this.initialized = true;
      this.setupSizeChangedNotifications();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close(): void {
    this.connected = false;
    this.initialized = false;
    if (this.messageListener) {
      window.removeEventListener('message', this.messageListener);
      this.messageListener = null;
    }
    if (this.resizeRafId !== null) {
      window.cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.emitSizeNow = null;
    for (const [, entry] of this.pending) {
      window.clearTimeout(entry.timer);
      entry.reject(new Error('MCP App 连接已关闭'));
    }
    this.pending.clear();
  }

  async callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<ToolCallResult> {
    if (!this.initialized) {
      throw new Error('MCP App 尚未完成初始化握手');
    }
    // While an executor is starting, a compact request may wait for the native
    // operation. Keep polling independently and leave room for its 180 s deadline.
    const timeoutMs = params.name === 'compact_context' ? 240_000 : 60_000;
    return this.sendRequest<ToolCallResult>('tools/call', params, timeoutMs, true);
  }

  async request<T = unknown>(req: { method: string; params?: Record<string, unknown> }, _schema?: unknown): Promise<T> {
    if (!this.initialized && req.method !== 'ui/initialize') {
      throw new Error('MCP App 尚未完成初始化握手');
    }
    return this.sendRequest<T>(req.method, req.params, 60_000, false);
  }
}
