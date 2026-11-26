/**
 * TODO(next step): real WebRTC/Twilio call leg.
 *
 * This is intentionally a stub, NOT a fake "call connected" UI state. A real
 * implementation needs:
 *   1. `@twilio/voice-sdk` on the client.
 *   2. A server endpoint (e.g. app/api/twilio/token/route.ts) that mints a
 *      short-lived Twilio Voice access token using TWILIO_ACCOUNT_SID,
 *      TWILIO_API_KEY, TWILIO_API_SECRET and TWILIO_TWIML_APP_SID.
 *   3. A TwiML application configured in the Twilio console that bridges the
 *      browser leg to the lead's phone number.
 *   4. Wiring Twilio's call-status and recording-status webhooks back to
 *      Call.recordingUrl, and a follow-up job that sends the recording to
 *      OpenAI for transcript/summary (Call.transcript / Call.summary).
 *
 * None of this exists yet. Calling this function only logs a warning; it
 * does not open an audio connection.
 */
export async function initiateTwilioCall(phoneNumber: string): Promise<void> {
  console.warn(
    `[dialer] initiateTwilioCall(${phoneNumber}) called — this is a stub. ` +
      "No real call is placed. See the TODO comment in initiateTwilioCall.ts for what's needed."
  );
}
