const noCache = { "Cache-Control": "no-store" };

export function trustedOrigin(request: Request): string | null {
  const host = request.headers.get("host")?.toLowerCase();
  if (!host) return null;

  const configured = URL.parse(process.env.APP_ORIGIN || "");
  if (configured && ["http:", "https:"].includes(configured.protocol) && host === configured.host) {
    return configured.origin;
  }
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)) return null;
  return URL.parse(`http://${host}`)?.origin ?? null;
}

export function apiError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: noCache });
}

export async function forwardToBackend(
  path: "/api/state" | "/api/runs",
  method: "GET" | "POST",
  search = "",
): Promise<Response> {
  try {
    const backend = process.env.BACKEND_URL || "http://127.0.0.1:3001";
    const url = new URL(path, backend);
    url.search = search;
    const upstream = await fetch(url, {
      method,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        ...noCache,
        "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      },
    });
  } catch {
    return apiError(502, "Не удалось связаться с сервисом дайджеста.");
  }
}
