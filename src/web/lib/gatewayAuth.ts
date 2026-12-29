import { ApiError } from "../api_error.ts";

export const GATEWAY_AUTH_RELOAD_RESET_MS = 5_000;

let reloading = false;
let reloadResetTimer: ReturnType<typeof setTimeout> | null = null;

export function isGatewayAuthResponse(res: Response): boolean {
  return res.status === 401 && res.headers.get("x-mgs-gateway-auth")?.trim().toLowerCase() === "required";
}

export function gatewayAuthRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === "gateway_auth_required";
}

export function reloadForGatewayAuth(): void {
  if (typeof window === "undefined") return;
  if (reloading) return;
  reloading = true;
  if (reloadResetTimer !== null) {
    clearTimeout(reloadResetTimer);
  }
  reloadResetTimer = setTimeout(() => {
    reloading = false;
    reloadResetTimer = null;
  }, GATEWAY_AUTH_RELOAD_RESET_MS);
  if (
    typeof reloadResetTimer === "object" &&
    reloadResetTimer !== null &&
    "unref" in reloadResetTimer &&
    typeof (reloadResetTimer as { unref?: () => void }).unref === "function"
  ) {
    (reloadResetTimer as { unref: () => void }).unref();
  }
  try {
    window.location.reload();
  } catch {
    // Keep the single-shot guard armed briefly so concurrent error handlers
    // do not trigger reload loops; the reset timer releases it if navigation
    // did not proceed.
  }
}

export function __resetGatewayAuthReloadForTest(): void {
  reloading = false;
  if (reloadResetTimer !== null) {
    clearTimeout(reloadResetTimer);
    reloadResetTimer = null;
  }
}
