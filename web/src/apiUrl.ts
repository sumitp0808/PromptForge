declare const __API_BASE_URL__: string;

export function apiUrl(path: `/${string}`): string {
  return __API_BASE_URL__ + path;
}
