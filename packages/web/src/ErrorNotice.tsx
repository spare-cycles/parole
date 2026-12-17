import { type ApiError, describeApiError } from "./api.js";

export function ErrorNotice({ error }: { error: ApiError }) {
  return (
    <p className="notice error" role="alert">
      {describeApiError(error)}
    </p>
  );
}
