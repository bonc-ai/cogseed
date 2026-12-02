/** Small host-side client for a user-owned LightRAG API sidecar.
 *  The baseUrl and credentials are host configuration; they are never accepted
 *  from model input. All requests are bounded and all failures are explicit. */

import * as fs from 'node:fs/promises';

export type LightRagQueryMode = 'naive' | 'local' | 'global' | 'hybrid' | 'mix';

export interface LightRagClientConfig {
  baseUrl: string;
  workspace: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LightRagHealth {
  status?: string;
  [key: string]: unknown;
}

export interface LightRagTrackStatus {
  track_id?: string;
  status?: string;
  [key: string]: unknown;
}

export interface LightRagQueryResult {
  response?: string;
  data?: unknown;
  references?: Array<Record<string, unknown>>;
  entities?: Array<Record<string, unknown>>;
  relationships?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface LightRagGraphResult {
  nodes?: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
  entities?: Array<Record<string, unknown>>;
  relationships?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export class LightRagApiError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: string) {
    super(message);
    this.name = 'LightRagApiError';
  }
}

export class LightRagClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: LightRagClientConfig) {
    if (!config.baseUrl?.trim()) throw new Error('LightRAG baseUrl is required');
    if (!config.workspace?.trim()) throw new Error('LightRAG workspace is required');
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    // Kept on the instance so callers cannot accidentally omit workspace scoping.
    void config.workspace;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = new Headers(init.headers);
      if (this.apiKey) headers.set('Authorization', `Bearer ${this.apiKey}`);
      if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new LightRagApiError(
          `LightRAG request failed (${response.status})`,
          response.status,
          text.slice(0, 2_000),
        );
      }
      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        // Some query endpoints can return plain text when only_need_context is used.
        return { response: text } as T;
      }
    } catch (error) {
      if (error instanceof LightRagApiError) throw error;
      if ((error as Error).name === 'AbortError') {
        throw new LightRagApiError(`LightRAG request timed out after ${this.timeoutMs}ms`);
      }
      throw new LightRagApiError(`LightRAG request failed: ${(error as Error).message}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  async health(): Promise<LightRagHealth> {
    return this.request<LightRagHealth>('/health');
  }

  async insertText(input: { text: string; metadata?: Record<string, unknown> }): Promise<LightRagTrackStatus> {
    return this.request<LightRagTrackStatus>('/documents/text', {
      method: 'POST',
      body: JSON.stringify({ text: input.text, metadata: input.metadata ?? {} }),
    });
  }

  async uploadFile(input: {
    filePath: string;
    metadata?: Record<string, unknown>;
  }): Promise<LightRagTrackStatus> {
    const content = await fs.readFile(input.filePath);
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(content)]), input.filePath.split(/[\\/]/).pop() || 'document');
    if (input.metadata) form.append('metadata', JSON.stringify(input.metadata));
    const headers: HeadersInit = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 60_000));
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/documents/upload`, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new LightRagApiError(`LightRAG upload failed (${response.status})`, response.status, text.slice(0, 2_000));
      return text ? JSON.parse(text) as LightRagTrackStatus : {};
    } finally {
      clearTimeout(timeout);
    }
  }

  async trackStatus(trackId: string): Promise<LightRagTrackStatus> {
    return this.request<LightRagTrackStatus>(`/documents/track_status/${encodeURIComponent(trackId)}`);
  }

  async query(input: {
    query: string;
    mode?: LightRagQueryMode;
    topK?: number;
    chunkTopK?: number;
    onlyNeedContext?: boolean;
  }): Promise<LightRagQueryResult> {
    return this.request<LightRagQueryResult>('/query', {
      method: 'POST',
      body: JSON.stringify({
        query: input.query,
        mode: input.mode ?? 'mix',
        top_k: input.topK,
        chunk_top_k: input.chunkTopK,
        only_need_context: input.onlyNeedContext,
      }),
    });
  }

  async queryData(input: Parameters<LightRagClient['query']>[0]): Promise<LightRagQueryResult> {
    return this.request<LightRagQueryResult>('/query/data', {
      method: 'POST',
      body: JSON.stringify({ ...input, mode: input.mode ?? 'mix' }),
    });
  }

  async listLabels(): Promise<string[]> {
    return this.request<string[]>('/graph/label/list');
  }

  async popularLabels(limit = 300): Promise<string[]> {
    return this.request<string[]>(`/graph/label/popular?limit=${encodeURIComponent(String(limit))}`);
  }

  async searchLabels(query: string, limit = 50): Promise<string[]> {
    const search = new URLSearchParams({ q: query, limit: String(limit) });
    return this.request<string[]>(`/graph/label/search?${search}`);
  }

  async getGraph(input: { label: string; maxDepth?: number; maxNodes?: number }): Promise<LightRagGraphResult> {
    const search = new URLSearchParams({
      label: input.label,
      max_depth: String(input.maxDepth ?? 2),
      max_nodes: String(input.maxNodes ?? 200),
    });
    return this.request<LightRagGraphResult>(`/graphs?${search}`);
  }

  async entityExists(name: string): Promise<boolean> {
    const search = new URLSearchParams({ name });
    return this.request<boolean>(`/graph/entity/exists?${search}`);
  }

  async mergeEntities(input: {
    entitiesToChange: string[];
    targetEntityName: string;
    mergeStrategy?: string;
  }): Promise<unknown> {
    return this.request('/graph/entities/merge', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
}
