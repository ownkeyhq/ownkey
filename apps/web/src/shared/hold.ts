type Source = number | " " | "Enter";
export type HoldState =
  | { kind: "idle" | "pending" | "confirmed" }
  | { kind: "holding"; source: Source };

export type HoldEvent =
  | { type: "press"; source: Source; repeat?: boolean }
  | { type: "release"; source: Source }
  | { type: "cancel" | "elapsed" | "assistive" | "confirmed" | "reset" };

export function changeHold(state: HoldState, event: HoldEvent): HoldState {
  switch (event.type) {
    case "press":
      return state.kind === "idle" && !event.repeat
        ? { kind: "holding", source: event.source }
        : state;
    case "cancel":
      return state.kind === "holding" ? { kind: "idle" } : state;
    case "release":
      return state.kind === "holding" && state.source === event.source ? { kind: "idle" } : state;
    case "elapsed":
      return state.kind === "holding" ? { kind: "pending" } : state;
    case "assistive":
      return state.kind === "idle" ? { kind: "pending" } : state;
    case "confirmed":
      return state.kind === "pending" ? { kind: "confirmed" } : state;
    case "reset":
      return state.kind === "pending" || state.kind === "confirmed" ? { kind: "idle" } : state;
  }
}
