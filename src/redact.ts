const TOKEN_PATTERN = /anova-[A-Za-z0-9._~+/=-]+/gi;
const TOKEN_QUERY_PATTERN = /([?&]token=)[^&\s]+/gi;

/**
 * Strip Anova personal access tokens from any string that might be logged,
 * returned to a client, or written to disk.
 */
export function redactSecrets(value: string, token?: string): string {
  let result = value.replace(TOKEN_QUERY_PATTERN, "$1[REDACTED]");
  result = result.replace(TOKEN_PATTERN, "anova-[REDACTED]");
  if (token && token.length > 0) {
    result = result.split(token).join("[REDACTED]");
  }
  return result;
}

export function redactUnknown(value: unknown, token?: string): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, token);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, token));
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (/token/i.test(key)) {
        output[key] = "[REDACTED]";
        continue;
      }
      output[key] = redactUnknown(nested, token);
    }
    return output;
  }
  return value;
}

export function safeErrorMessage(error: unknown, token?: string): string {
  if (error instanceof Error) {
    return redactSecrets(error.message, token);
  }
  return redactSecrets(String(error), token);
}
