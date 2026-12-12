import type { PermissionMode } from "../config";

export function nativeAgyPermissionPolicy(mode: PermissionMode): {
  acpPolicy: PermissionMode;
  skipPermissions: boolean;
} {
  // The launch flag bypasses approval independently of the ACP mode. ACP "auto" still asks.
  return mode === "yolo"
    ? { acpPolicy: "default", skipPermissions: true }
    : { acpPolicy: mode, skipPermissions: false };
}
