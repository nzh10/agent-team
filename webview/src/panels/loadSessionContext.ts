import type { ComponentProps, ComponentType } from "react";
import type { SessionContext } from "./SessionContext";

export type SessionContextProps = ComponentProps<typeof SessionContext>;

export function loadSessionContext(): Promise<{ default: ComponentType<SessionContextProps> }> {
  return import("./SessionContext").then((module) => ({ default: module.SessionContext }));
}
