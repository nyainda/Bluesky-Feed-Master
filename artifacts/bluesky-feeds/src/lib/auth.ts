const STORAGE_KEY = "feedforge_admin_api_key";

export function getStoredApiKey(): string | null {
  try {
    const val = localStorage.getItem(STORAGE_KEY)?.trim();
    return val || null;
  } catch {
    return null;
  }
}

export function setStoredApiKey(key: string): void {
  try {
    const trimmed = key.trim();
    if (trimmed) {
      localStorage.setItem(STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in sandboxed frames
  }
}

export function clearStoredApiKey(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Convenience wrapper over `fetch` for Worker endpoints not wrapped by Orval hooks,
 * automatically resolving VITE_API_BASE_URL in production and attaching the stored API key.
 */
export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const base = import.meta.env.PROD && import.meta.env.VITE_API_BASE_URL
    ? String(import.meta.env.VITE_API_BASE_URL).replace(/\/+$/, "")
    : "";
  return `${base}${normalized}`;
}

export function buildApiHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const key = getStoredApiKey();
  if (key && !headers.has("Authorization") && !headers.has("X-API-Key")) {
    headers.set("Authorization", `Bearer ${key}`);
  }
  return headers;
}

export async function apiJson<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = buildApiHeaders(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(resolveApiUrl(path), { ...init, headers });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { message: text };
  }
  if (!res.ok) {
    const errObj = (parsed && typeof parsed === "object" ? parsed : {}) as {
      error?: string;
      message?: string;
    };
    throw new Error(errObj.message || errObj.error || `HTTP ${res.status}`);
  }
  return parsed as T;
}
