import { errorText } from "../../../shared/errors.ts";
import { Button } from "../../kit/index.ts";

export function LoadFailure({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="ok-error wrap-anywhere" role="alert">
        {errorText(error)}
      </p>
      <Button size="sm" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
