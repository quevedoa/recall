import type { MiddlewareHandler } from "hono";

export interface AuthPolicy {
  authenticate(request: Request): Promise<boolean> | boolean;
}

export const tailnetOnly: AuthPolicy = {
  authenticate: () => true,
};

export function authMiddleware(policy: AuthPolicy): MiddlewareHandler {
  return async (c, next) => {
    if (!(await policy.authenticate(c.req.raw))) return c.json({ error: "unauthorized", message: "Not signed in" }, 401);
    await next();
  };
}
