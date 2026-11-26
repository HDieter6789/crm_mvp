// TODO(next step): IMAP inbox sync for reply detection and auto-enrichment.
//
// Needed to make this real:
//   - IMAP credentials per mailbox (or a provider API like Gmail/Microsoft
//     Graph instead of raw IMAP) — needs IMAP_HOST/IMAP_USER/IMAP_PASSWORD
//     env vars or OAuth wiring, plus a library such as `imapflow`.
//   - A polling or IDLE-based job that matches incoming message `From`
//     addresses to Person.email, logs an EMAIL ActivityEvent, and — if that
//     person has an ACTIVE SequenceEnrollment — sets
//     status = "PAUSED", pausedReason = "reply_detected" (see
//     prisma/schema.prisma SequenceEnrollment model).
//
// Nothing in this file runs automatically; it exists to document the
// intended shape of the sync for the next implementation step.
export async function syncInboxAndDetectReplies(): Promise<void> {
  throw new Error(
    "syncInboxAndDetectReplies() is not implemented yet. See the TODO comment in this file."
  );
}
