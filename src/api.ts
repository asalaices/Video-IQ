export interface Library {
  id: string;
  name: string;
  path: string;
  kind: string;
  demo: boolean;
  scan_status: string;
  scanned_at: string | null;
  errors: string[];
}
export interface Media {
  id: string;
  library_id: string;
  library_name: string;
  relative_path: string;
  title: string;
  kind: string;
  demo: number;
  extension: string;
  bytes: number;
  supported: number;
  seconds: number | null;
  duration: number | null;
  completed: number | null;
}
export interface Catalog {
  settings: { serverName: string; databasePath: string };
  libraries: Library[];
  media: Media[];
}
export async function api<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const content: { error?: string } = await response.json();
    throw new Error(content.error ?? `Server request failed (${response.status}).`);
  }
  return response.json() as Promise<T>;
}
