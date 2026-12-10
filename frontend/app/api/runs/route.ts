import { apiError, forwardToBackend, trustedOrigin } from "../backend";

function isSameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return false;

  const allowed = trustedOrigin(request);
  const origin = request.headers.get("origin");
  return allowed !== null && (origin === null || origin === allowed);
}

export function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return apiError(403, "Запустите обновление со страницы дайджеста.");
  }
  return forwardToBackend("/api/runs", "POST");
}
