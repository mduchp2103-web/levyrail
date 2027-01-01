/**
 * What the listening server does with an error of its own after it has started: one line with its
 * code. Without a listener Node would end the process, and every open request with it.
 */
export const serverErrorLog =
  (logger: { error: (message: string) => void }) =>
  (e: NodeJS.ErrnoException): void => {
    logger.error(`http server (${e.code ?? "no code"})`);
  };
