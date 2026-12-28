// A timeout can happen after the server accepted a job. Make one request only;
// the caller reports an ambiguous result and leaves retrying to the user.
/**
 * @param {string} apiUrl
 * @param {string} email
 * @param {number} [timeoutMs]
 */
export async function requestEmail(apiUrl, email, timeoutMs = 15_000) {
  const res = await fetch(`${apiUrl}/send-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  return { res, data };
}
