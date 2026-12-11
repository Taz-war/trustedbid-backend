export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly fieldErrors?: Record<string, string[]>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string[]>
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

export const Errors = {
  unauthorized: (message = "Authentication required") =>
    new AppError(401, "UNAUTHORIZED", message),
  invalidCredentials: () =>
    new AppError(401, "INVALID_CREDENTIALS", "Invalid email, password, or portal role"),
  forbidden: (message = "You do not have permission to perform this action") =>
    new AppError(403, "FORBIDDEN", message),
  tenantSuspended: () =>
    new AppError(
      403,
      "TENANT_SUSPENDED",
      "Your chapter subscription is currently suspended. Please contact your BOMA administrator."
    ),
  notFound: (resource = "Resource") =>
    new AppError(404, "NOT_FOUND", `${resource} not found`),
  conflict: (message: string) => new AppError(409, "CONFLICT", message),
  badRequest: (message: string, fieldErrors?: Record<string, string[]>) =>
    new AppError(400, "BAD_REQUEST", message, fieldErrors),
  rateLimited: (message = "Too many requests. Please try again later.") =>
    new AppError(429, "RATE_LIMITED", message),
};
