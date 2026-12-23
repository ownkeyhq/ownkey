import { createContext } from "react";

export const READ_ONLY = "View only. Ask an owner or admin to make changes.";

export type Role = { canWrite: boolean; confirmed: boolean };

/**
 * `canWrite` is what the role allows, and decides what a screen shows. `confirmed` is false while
 * the role is only remembered from the last visit: controls that write stay disabled until then.
 */
export const RoleContext = createContext<Role>({ canWrite: false, confirmed: false });
