import { createContext } from "react";

export const READ_ONLY = "View only. Ask an owner or admin to make changes.";

export const RoleContext = createContext<{ canWrite: boolean }>({ canWrite: false });
