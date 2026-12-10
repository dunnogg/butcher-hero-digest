import { apiError, forwardToBackend, trustedOrigin } from "../backend";

export function GET(request: Request) {
  if (!trustedOrigin(request)) return apiError(403, "Доступ разрешён по доверенному адресу.");
  return forwardToBackend("/api/state", "GET", new URL(request.url).search);
}
