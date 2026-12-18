const CORRECTION_PATTERNS_ZH = [
  /不[是对要]/, /错了/, /不要这样/, /应该是/, /你搞错/,
  /不对/, /改一下/, /重新/, /别这样/, /换个/,
];

const CORRECTION_PATTERNS_EN = [
  /\bno[,.]?\s+(it|that|the|this|you)\b/i,
  /\bwrong\b/i,
  /\bactually\b/i,
  /\binstead\b/i,
  /\bdon'?t\s+do\b/i,
  /\bstop\s+(doing|that)\b/i,
  /\bnot\s+what\s+I\b/i,
  /\bplease\s+(fix|change|redo)\b/i,
];

const ALL_CORRECTION_PATTERNS = [...CORRECTION_PATTERNS_ZH, ...CORRECTION_PATTERNS_EN];

/**
 * Heuristic detection of user corrections in a message.
 * Returns true if the message likely contains a correction or complaint.
 * False positives are acceptable — this is a signal, not a classifier.
 */
export function detectUserCorrection(userMessage: string): boolean {
  return ALL_CORRECTION_PATTERNS.some(re => re.test(userMessage));
}
