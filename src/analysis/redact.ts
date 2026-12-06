const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE_CANDIDATE = /(?<!\w)\+?\(?\d[\d\s().-]{7,}\d(?!\w)/g;

// Dates ("2026-12-06") and ranges ("2019-2021") have 8 digits, so phone numbers need at least 9.
const MIN_PHONE_DIGITS = 9;
const MAX_PHONE_DIGITS = 15;

export function redactPersonalData(text: string): string {
  return text.replace(EMAIL, "[EMAIL]").replace(PHONE_CANDIDATE, (match) => {
    const digits = match.replace(/\D/g, "").length;
    return digits >= MIN_PHONE_DIGITS && digits <= MAX_PHONE_DIGITS ? "[PHONE]" : match;
  });
}
