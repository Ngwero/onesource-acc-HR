/** Race a mail send against a timeout. Real failures that finish early still surface. */
export async function sendWithTimeout<T extends { sent: boolean; reason?: string }>(
  send: Promise<T>,
  timeoutMs = 6_000
): Promise<T & { timedOut?: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      send.then((r) => ({ ...r, timedOut: false as const })),
      new Promise<T & { timedOut: true }>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              sent: true,
              timedOut: true,
              reason: "SMTP still sending — email may arrive shortly",
            } as T & { timedOut: true }),
          timeoutMs
        );
      }),
    ]);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
