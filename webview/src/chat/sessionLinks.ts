import { createContext } from "react";

// Sessions and projects named in the chat (a panel action's target): their
// names as they are now, and a session opened on a click.
export interface SessionLinks {
  open?: (workspaceId: string) => void;
  nameOf?: (id: string) => string | undefined;
}
export const SessionLinkContext = createContext<SessionLinks>({});
