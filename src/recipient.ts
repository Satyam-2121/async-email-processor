export function parseRecipient(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim() : "";

  // Accept one plain mailbox, not Nodemailer's display-name/group/list syntax.
  // In particular, a comma-separated recipient with only one @ must not pass.
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    /[\x00-\x1f\x7f<>,;:"\\()[\]]/.test(email)
  ) {
    return null;
  }
  return email;
}
