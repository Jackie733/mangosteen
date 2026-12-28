import { ApiError } from "../api_error.ts";

export function gatewayAuthRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === "gateway_auth_required";
}

export function reloadForGatewayAuth(): void {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}
