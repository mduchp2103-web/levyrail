// What proves that a request was never sent, so that it may be tried again (hard rule 5: anything else
// is an unknown outcome). One rule for the mail and the Telegram sender.

// The name does not resolve, the connection is refused or not made in time, the certificate is refused.
// A TLS error that is not about the certificate is left out: under TLS 1.3 an alert or a broken record can
// follow the request.
const NOT_CONNECTED =
  /^(ENOTFOUND$|EAI_AGAIN$|ECONNREFUSED$|UND_ERR_CONNECT_TIMEOUT$|ERR_TLS_(CERT_|HANDSHAKE_TIMEOUT)|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH)/;

const isObject = (x: unknown): x is object => typeof x === "object" && x !== null;

// `EHOSTUNREACH`, `ENETUNREACH` and `ETIMEDOUT` can also end an open connection: they count only when it is
// `connect` that failed. Several addresses of one name fail as an `AggregateError`, which names no call.
const proves = (e: object): boolean => {
  const { code, syscall } = e as { code?: unknown; syscall?: unknown };
  if (syscall === "connect") return true;
  if (e instanceof AggregateError)
    return e.errors.length > 0 && e.errors.every((x) => isObject(x) && proves(x));
  return typeof code === "string" && NOT_CONNECTED.test(code);
};

/** Whether `fetch` failed before the request was sent (name, connection, certificate). Reads at most five causes. */
export const neverConnected = (e: unknown): boolean => {
  let x = e;
  for (let i = 0; i < 5 && isObject(x); i += 1) {
    if (proves(x)) return true;
    x = (x as { cause?: unknown }).cause;
  }
  return false;
};
