export function parseRecipient(value: unknown): string | null {
  // Check the raw value before trim can silently remove header controls.
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return null;
  const email = value.trim();

  // Accept one plain mailbox, not Nodemailer's display-name/group/list syntax.
  // In particular, a comma-separated recipient with only one @ must not pass.
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    /[<>,;:"\\()[\]]/.test(email)
  ) {
    return null;
  }
  return email;
}
