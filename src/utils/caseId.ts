/**
 * Case IDs use the Bengali format শি-০০৪২ everywhere (API, seed, docs).
 * Legacy seed rows used SHI-0001; parseCaseId understands both so the
 * atomic counter can bootstrap past existing rows.
 */

const BENGALI_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

export function generateCaseId(sequence: number): string {
	const padded = Math.max(1, Math.floor(sequence)).toString().padStart(4, '0');
	const bengaliNumber = padded
		.split('')
		.map((digit) => BENGALI_DIGITS[Number.parseInt(digit, 10)])
		.join('');
	return `শি-${bengaliNumber}`;
}

const BENGALI_DIGIT_VALUES: Record<string, string> = Object.fromEntries(
	BENGALI_DIGITS.map((digit, index) => [digit, String(index)]),
);

/**
 * Normalise a user-typed case ID to the canonical শি-০০৪২ form.
 * Accepts শি-০০৪২, শি-0042, SHI-0042, SG-2026-0042 (the placeholder the
 * appeal form has long shown), and a bare number (42 / ৪২). Returns null
 * when the input carries no recognisable case number.
 */
export function normaliseCaseId(input: string): string | null {
	const cleaned = input
		.trim()
		.replace(/[০-৯]/g, (digit) => BENGALI_DIGIT_VALUES[digit] ?? digit);
	const match =
		cleaned.match(/^(?:শি|SHI|SG(?:-\d{4})?)?-?(\d{1,10})$/i) ??
		cleaned.match(/^শি-(\d{1,10})$/);
	if (!match) return null;
	const sequence = Number.parseInt(match[1], 10);
	if (!Number.isFinite(sequence) || sequence <= 0) return null;
	return generateCaseId(sequence);
}

/**
 * All stored spellings a lookup must try: the raw input, the canonical
 * Bengali form, and the legacy SHI-#### seed form.
 */
export function caseIdLookupValues(input: string): string[] {
	const values = new Set<string>([input.trim()]);
	const canonical = normaliseCaseId(input);
	if (canonical) {
		values.add(canonical);
		const sequence = parseCaseId(canonical);
		if (sequence > 0) {
			values.add(`SHI-${String(sequence).padStart(4, '0')}`);
		}
	}
	return [...values].filter(Boolean);
}

/** Numeric part of শি-০০৪২ or legacy SHI-0042; 0 when unrecognised. */
export function parseCaseId(caseId: string): number {
	const bengali = caseId.match(/^শি-([০-৯]+)$/);
	if (bengali) {
		const arabic = bengali[1]
			.split('')
			.map((digit) => BENGALI_DIGITS.indexOf(digit).toString())
			.join('');
		return Number.parseInt(arabic, 10) || 0;
	}
	const legacy = caseId.match(/^SHI-(\d+)$/i);
	if (legacy) return Number.parseInt(legacy[1], 10) || 0;
	return 0;
}
