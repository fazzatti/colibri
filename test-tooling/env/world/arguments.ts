import * as ERROR from "@/env/error.ts";

/** Normalize native SDK argument failures at the owned adapter boundary. @internal */
export function argument<T>(action: () => T): T {
  try {
    return action();
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument("Invalid HostEnv argument", cause);
  }
}

/** Preserve promise rejection behavior for synchronous native construction. @internal */
export function asPromise<T>(action: () => T): Promise<T> {
  try {
    return Promise.resolve(argument(action));
  } catch (cause) {
    return Promise.reject(cause);
  }
}
