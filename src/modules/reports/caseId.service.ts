import Counter from '@/modules/reports/counter.model';
import Report from '@/modules/reports/report.model';
import { generateCaseId, parseCaseId } from '@/shared/lib/caseId';

/**
 * Atomic case-ID allocation.
 *
 * The old `countDocuments() + 1` raced: two simultaneous submissions got
 * the same caseId and one failed on the unique index, and deleting a
 * report reused its number. Now a Counter document is incremented with
 * an atomic $inc, so concurrent callers always receive distinct values.
 *
 * Bootstrap: the first allocation on an existing database seeds the
 * counter past the highest existing caseId (Bengali or legacy SHI-####)
 * using $setOnInsert, which is itself race-safe.
 */

export const CASE_ID_COUNTER_KEY = 'case_id';

async function ensureCounterBootstrapped(): Promise<void> {
	const existing = await Counter.findOne({ key: CASE_ID_COUNTER_KEY })
		.select('_id')
		.lean();
	if (existing) return;

	// Highest existing numeric caseId (bounded scan of the caseId field;
	// only ever runs once, before the counter document exists).
	const rows = await Report.find().select('caseId').lean();
	const maxExisting = rows.reduce(
		(max, row) => Math.max(max, parseCaseId(row.caseId ?? '')),
		0,
	);
	try {
		await Counter.updateOne(
			{ key: CASE_ID_COUNTER_KEY },
			{ $setOnInsert: { seq: maxExisting } },
			{ upsert: true },
		);
	} catch (err) {
		// A concurrent bootstrap inserted first — that is fine.
		if ((err as { code?: number }).code !== 11000) throw err;
	}
}

/** Allocate the next unique caseId, e.g. শি-০০৪২. */
export async function nextCaseId(): Promise<string> {
	await ensureCounterBootstrapped();
	const counter = await Counter.findOneAndUpdate(
		{ key: CASE_ID_COUNTER_KEY },
		{ $inc: { seq: 1 } },
		{ new: true, upsert: true },
	);
	return generateCaseId(counter.seq);
}
