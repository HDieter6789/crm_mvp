// TODO(next step): background worker that advances SequenceEnrollments.
//
// Needed to make this real:
//   - A queue (BullMQ + Redis is the natural choice given the rest of the
//     stack) with a repeatable job that, once per day, finds ACTIVE
//     enrollments whose current step's dayOffset has arrived and "sends" the
//     step (really: an email-sending provider integration for EMAIL steps;
//     LinkedIn/SMS/CALL steps would need their own providers or manual
//     task creation), then increments currentStepIndex or marks COMPLETED.
//   - Reply detection (see imapSync.ts) to set status = PAUSED with
//     pausedReason = "reply_detected", which this worker must skip over.
//
// Nothing in this file runs automatically; it exists to document the
// intended shape of the worker for the next implementation step.
export async function processDueSequenceSteps(): Promise<void> {
  throw new Error(
    "processDueSequenceSteps() is not implemented yet. See the TODO comment in this file."
  );
}
